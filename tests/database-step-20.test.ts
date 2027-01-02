// The newest database step, from the state just before it, and what the new rows promise.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import BetterSqlite3 from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Database, SCHEMA_VERSION } from '../src/server/state/database';
import { derToPem } from '../src/server/apple/certificate-manager';
import { withSettled } from '../src/server/services/settled-failure';
import { createEncryptionProvider } from './support/encryption';
import { JOB_ADMISSION_LIMITS } from '../src/server/pipeline/job-admission';
import { FakeApple } from './support/fake-apple';
import { noteSignIn } from './support/sign-ins';

const DAY = 86_400_000;
const inDays = (days: number) => new Date(Date.now() + days * DAY).toISOString();
const toTheMinute = (iso: string) => iso.slice(0, 16);

let root: string;
let file: string;
let db: Database;
let accountId: string;
const open = () => new Database(file, createEncryptionProvider('a made-up secret'));

beforeEach(() => {
  // No minute passes between writing a time down and looking at it.
  vi.useFakeTimers({ toFake: ['Date'] });
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-step-20-'));
  file = path.join(root, 'test.sqlite');
  db = open();
  accountId = db.upsertAppleAccount({ appleId: 'owner@example.com', teamId: 'TEAM', teamName: 'Personal', accountType: 'free', status: 'active', passwordEncrypted: 'x', cookiesJson: '[]' });
  db.saveIpa({ id: 'ipa', filename: 'a.ipa', originalName: 'a.ipa', filePath: path.join(root, 'a.ipa'), fileSize: 1, bundleId: 'com.a', bundleName: 'Notes', bundleVersion: '7', bundleShortVersion: '1.2', minOsVersion: null, iconData: null, entitlements: {}, warnings: [], extensions: [], uploadedAt: inDays(-9) });
});
afterEach(() => {
  db.close();
  vi.useRealTimers();
  fs.rmSync(root, { recursive: true, force: true });
});

const certificate = (id: string, pem: string, expiresAt: string) => ({
  id, accountId, teamId: 'TEAM', serialNumber: id, commonName: id, certificatePem: pem, privateKeyPem: `key of ${id}`,
  portalCertificateId: id, expiresAt, revokedAt: null, createdAt: inDays(-300),
});
const install = (name: string, certificateId: string, expiresAt: string) => db.upsertInstalledApp({
  ipaId: 'ipa', accountId, deviceUdid: 'phone', status: 'active', bundleId: `com.${name}`, originalBundleId: 'com.a', appName: name, appVersion: '7',
  certificateId, profileId: 'p', signedIpaPath: '', installedAt: inDays(-1), expiresAt, installRecipe: null,
});
const job = (id: string) => ({
  id, accountId, ipaId: 'ipa', deviceUdid: 'phone', includeExtensions: false, bundleIdStrategy: 'randomized' as const, customDisplayName: null, receiptAppName: 'Notes',
  operation: 'install' as const, installedAppId: null, outcomeReconciledAt: null, status: 'queued' as const, currentStep: null, steps: [], error: null, revision: 0, createdAt: inDays(0), updatedAt: inDays(0),
});

/** Puts the file back into the state of step 19. */
function backTo19(change: (old: BetterSqlite3.Database) => void): void {
  db.close();
  const old = new BetterSqlite3(file);
  old.exec(`
    ALTER TABLE certificates DROP COLUMN ended_at_apple;
    ALTER TABLE jobs DROP COLUMN failed_when_json;
    DROP TABLE certificate_requests;
    DROP TABLE certificate_presses;
    DROP TABLE app_id_creations;
    ALTER TABLE app_ids ADD COLUMN made_at TEXT;
    UPDATE settings SET value = '19' WHERE key = 'schema_version';
  `);
  change(old);
  old.close();
  db = open();
}

describe('step 20', () => {
  it('keeps everything, and records the real end of an app that outlasts its certificate', () => {
    const real = derToPem(new FakeApple().addCertificate('AA11', 100).certContent);
    db.saveCertificate(certificate('guessed', real, inDays(3)));
    db.saveCertificate(certificate('unreadable', 'PEM', inDays(50)));
    const long = install('long', 'guessed', inDays(300));
    const short = install('short', 'guessed', inDays(5));
    const other = install('other', 'unreadable', inDays(60));
    const unknown = install('unknown', 'gone', inDays(6));
    const before = [short, unknown].map(id => db.getInstalledApp(id));
    backTo19(() => {});

    expect(db.getSetting('schema_version')).toBe(String(SCHEMA_VERSION));
    expect(toTheMinute(db.getCertificateById('guessed')!.expiresAt)).toBe(toTheMinute(inDays(100)));
    expect(db.getCertificateById('unreadable')).toMatchObject({ privateKeyPem: 'key of unreadable' });
    expect(toTheMinute(db.getInstalledApp(long)!.expiresAt)).toBe(toTheMinute(inDays(100)));
    expect(toTheMinute(db.getInstalledApp(other)!.expiresAt)).toBe(toTheMinute(inDays(50)));
    expect([short, unknown].map(id => db.getInstalledApp(id))).toEqual(before);
    // Nobody updating is told that a certificate has ended.
    expect(db.listInstalledApps().every(app => app.certificateEndedAt === null)).toBe(true);
  });

  it('goes on knowing by the time whether an older failure is settled, and by what has changed for a new one', () => {
    db.saveCertificate(certificate('guessed', 'PEM', inDays(300)));
    const app = install('notes', 'guessed', inDays(5));
    const failed = (id: string) => ({ ...job(id), operation: 'refresh' as const, installedAppId: app, status: 'failed' as const, error: 'The phone was locked' });
    db.createJob(failed('before'));
    backTo19(() => {});
    db.createJob(failed('since'));
    db.updateJob(failed('since'));
    const settled = () => ['before', 'since'].map(id => withSettled(db, db.getJob(id)!).isSettled);
    expect(settled()).toEqual([false, false]);
    db.prepare('UPDATE installed_apps SET last_refresh_at = ?').run(inDays(1));
    expect(settled()).toEqual([true, false]);
    install('notes', 'guessed', inDays(6));
    expect(settled()[1]).toBe(true);
    // Only the server needs it.
    expect(withSettled(db, db.getJob('since')!)).not.toHaveProperty('failedWhen');
  });

  it('keeps the count of App IDs SideLink made', () => {
    for (const id of ['made', 'found']) db.saveAppId({ id, accountId, teamId: 'TEAM', portalAppIdId: `portal-${id}`, bundleId: `com.${id}`, name: id, originalBundleId: 'com.a', createdAt: inDays(-2) });
    backTo19(old => old.prepare("UPDATE app_ids SET made_at = ? WHERE id = 'made'").run(inDays(-2)));
    expect(db.listAppIds(accountId, 'TEAM')).toHaveLength(2);
    expect(db.countAppIdsCreatedSince(accountId, 'TEAM', inDays(-7))).toBe(1);
  });

  it('opens with an App ID whose account is gone, keeps it and says so', () => {
    for (const id of ['mine', 'orphan']) db.saveAppId({ id, accountId, teamId: 'TEAM', portalAppIdId: `portal-${id}`, bundleId: `com.${id}`, name: id, originalBundleId: 'com.a', createdAt: inDays(-2) });
    backTo19(old => {
      old.pragma('foreign_keys = OFF');
      old.prepare('UPDATE app_ids SET made_at = ?').run(inDays(-2));
      old.exec("UPDATE app_ids SET account_id = 'gone' WHERE id = 'orphan'");
    });
    expect(db.getSetting('schema_version')).toBe(String(SCHEMA_VERSION));
    expect(db.countAppIdsCreatedSince(accountId, 'TEAM', inDays(-7))).toBe(1);
    expect(db.listAppIds('gone', 'TEAM').map(entry => entry.bundleId)).toEqual(['com.orphan']);
    expect(db.listLogs()).toEqual([expect.objectContaining({ level: 'warn', code: 'APP_ID_WITHOUT_ACCOUNT', message: expect.stringContaining('com.orphan') })]);
  });
});

describe('step 22', () => {
  it('keeps the certificates and calls none of them "not seen", and the first time counts until Apple shows it', () => {
    db.saveCertificate(certificate('kept', 'PEM', inDays(100)));
    db.close();
    const old = new BetterSqlite3(file);
    old.exec("ALTER TABLE certificates DROP COLUMN not_seen_since; UPDATE settings SET value = '21' WHERE key = 'schema_version';");
    old.close();
    db = open();
    const since = () => db.listCertificateMetadata(accountId)[0].notSeenSince;
    expect(db.getCertificateById('kept')).toMatchObject({ privateKeyPem: 'key of kept' });
    expect(since()).toBeNull();
    db.noteCertificateNotSeen('kept');
    const first = since();
    expect(first).toBeTruthy();
    db.noteCertificateNotSeen('kept');
    expect(since()).toBe(first);
    db.noteCertificateSeen('kept');
    expect(since()).toBeNull();
  });
});

it('step 20 counts presses for a new certificate, and keeps only the newest ones of each account', () => {
  backTo19(() => {});
  expect(db.listCertificatePresses('one')).toEqual([]);
  const ids = Array.from({ length: 12 }, () => db.addCertificatePress('one'));
  db.addCertificatePress('two');
  expect([db.listCertificatePresses('one').length, db.listCertificatePresses('two').length]).toEqual([10, 1]);
  db.deleteCertificatePress(ids[11]);
  expect(db.listCertificatePresses('one')).toHaveLength(9);
});

it('step 23 keeps the certificates, and SideLink has not asked for the next one yet', () => {
  db.saveCertificate(certificate('kept', 'PEM', inDays(100)));
  db.close();
  const old = new BetterSqlite3(file);
  old.exec("DROP TABLE certificate_tries; UPDATE settings SET value = '22' WHERE key = 'schema_version';");
  old.close();
  db = open();
  expect(db.getSetting('schema_version')).toBe(String(SCHEMA_VERSION));
  expect(db.getCertificateById('kept')).toMatchObject({ privateKeyPem: 'key of kept' });
  expect(db.getCertificateTries(accountId, 'TEAM')).toBeNull();
  db.saveCertificateTries(accountId, 'TEAM', { lastAt: inDays(0), count: 1, profilesEndAt: null });
  // Worked out once: a millisecond can pass between two looks at the clock.
  const second = { lastAt: inDays(1), count: 2, profilesEndAt: inDays(2) };
  db.saveCertificateTries(accountId, 'TEAM', second);
  expect(db.getCertificateTries(accountId, 'TEAM')).toEqual(second);
  // Each team has its own, and a new certificate starts from the beginning.
  expect(db.getCertificateTries(accountId, 'OTHER')).toBeNull();
  db.saveIssuedCertificate(certificate('next', 'PEM', inDays(300)));
  expect(db.getCertificateTries(accountId, 'TEAM')).toBeNull();
});

it('step 24 blames no password for a session that had ended, and keeps every account', () => {
  db.updateAppleAccountStatus(accountId, 'session_expired');
  const working = db.upsertAppleAccount({ appleId: 'other@example.com', teamId: 'TEAM', teamName: 'Other', accountType: 'free', status: 'active', passwordEncrypted: 'y', cookiesJson: '[]' });
  db.close();
  const old = new BetterSqlite3(file);
  old.exec("DROP TABLE apple_sign_ins; ALTER TABLE apple_accounts DROP COLUMN status_reason; UPDATE settings SET value = '23' WHERE key = 'schema_version';");
  old.close();
  db = open();
  expect(db.getSetting('schema_version')).toBe(String(SCHEMA_VERSION));
  expect(db.getAppleAccount(accountId)).toMatchObject({ status: 'unauthenticated', statusReason: 'APPLE_NEW_WAY', passwordEncrypted: 'x' });
  expect(db.getAppleAccount(working)).toMatchObject({ status: 'active', passwordEncrypted: 'y' });
  expect(db.listAppleSignIns()).toEqual([]);
});

describe('a folder that is at step 24 already', () => {
  const leave = (sql: string) => {
    db.close();
    const old = new BetterSqlite3(file);
    old.exec(`${sql} UPDATE settings SET value = '24' WHERE key = 'schema_version';`);
    old.close();
  };

  it('gets the note about another file, and keeps its sign-ins', () => {
    noteSignIn(db, 'owner', { outcome: 'locked' });
    leave('ALTER TABLE installed_apps DROP COLUMN other_file_json;');
    db = open();
    expect(db.getSetting('schema_version')).toBe(String(SCHEMA_VERSION));
    expect(db.prepare('SELECT other_file_json FROM installed_apps').all()).toEqual([]);
    expect(db.listAppleSignIns()).toMatchObject([{ about: 'owner', outcome: 'locked' }]);
  });

  it('is left as it is when its step 24 was another one, without the sign-ins', () => {
    leave('DROP TABLE apple_sign_ins; ALTER TABLE apple_accounts DROP COLUMN status_reason;');
    const before = fs.readFileSync(file);
    expect(open).toThrow(/from another kind of SideLink/);
    expect(fs.readFileSync(file)).toEqual(before);
    fs.rmSync(file);
    db = open();
  });
});

describe('a certificate that ended at Apple', () => {
  it('marks the apps signed with it, and no others', () => {
    for (const id of ['old', 'new']) db.saveCertificate(certificate(id, 'PEM', inDays(100)));
    const app = install('signed-with-old', 'old', inDays(5));
    const other = install('signed-with-new', 'new', inDays(5));
    db.markCertificateEndedAtApple('old');
    expect(db.getInstalledApp(app)?.certificateEndedAt).toBeTruthy();
    expect(db.getInstalledApp(other)?.certificateEndedAt).toBeNull();
    expect(db.getActiveCertificate(accountId, 'TEAM')?.id).toBe('new');
  });
});

describe('a file or an account a job uses', () => {
  it.each([
    ['the file', () => db.deleteIpa('ipa'), 'FILE_IN_USE'],
    ['the account', () => db.deleteAppleAccount(accountId), 'ACCOUNT_IN_USE'],
  ])('%s cannot be deleted from the start of the job until it has ended', (_name, remove, code) => {
    db.admitJob(job('job'), JOB_ADMISSION_LIMITS);
    for (const status of ['queued', 'running', 'waiting_2fa'] as const) {
      db.updateJob({ ...job('job'), status });
      expect(remove).toThrow(expect.objectContaining({ code, statusCode: 409, message: expect.stringContaining('Notes') }));
    }
    expect(db.getIpa('ipa')).not.toBeNull();
    expect(db.getJob('job')).not.toBeNull();
    db.updateJob({ ...job('job'), status: 'failed' });
    expect(remove).not.toThrow();
  });

  it('cannot start a job once it is gone', () => {
    db.deleteIpa('ipa');
    expect(() => db.admitJob(job('late'), JOB_ADMISSION_LIMITS)).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }));
    expect(() => db.admitJob({ ...job('late'), ipaId: null, accountId: 'gone' }, JOB_ADMISSION_LIMITS)).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }));
  });
});
