// What SideLink creates, reuses and gives up at Apple, against a made-up Apple.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Database } from '../src/server/state/database';
import { ProvisioningService } from '../src/server/services/provisioning-service';
import { deleteAppleAppId, listAppleAppIdUsage, syncAndListAppleAppIds } from '../src/server/services/shared-backend';
import { createEncryptionProvider } from './support/encryption';
import type { AppleAccount } from '../src/shared/types';
import { AppleNoAnswerError } from '../src/server/utils/errors';
import { appleRefusal, FakeApple } from './support/fake-apple';

const DAY = 86_400_000;
const inDays = (days: number) => new Date(Date.now() + days * DAY).toISOString();

let root: string;
let db: Database;
let apple: FakeApple;
let account: AppleAccount;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-provisioning-'));
  db = new Database(path.join(root, 'test.sqlite'), createEncryptionProvider('a made-up secret'));
  apple = new FakeApple();
  const id = db.upsertAppleAccount({ appleId: 'owner@example.com', teamId: 'TEAM', teamName: 'Personal', accountType: 'free', status: 'active', passwordEncrypted: 'x', cookiesJson: '[]' });
  account = db.getAppleAccount(id)!;
});
afterEach(() => {
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

type Options = { phone?: string; bundleId?: string; requireExpiryAfter?: string; strategy?: 'deterministic' | 'randomized'; extensions?: string[] };
const provision = (options: Options = {}) => new ProvisioningService(db, { info: vi.fn(), warn: vi.fn() } as any).provision(
  apple.client, account, options.phone ?? 'phone-1', 'Phone', 'com.example.notes', 'Notes', options.bundleId, options.extensions ?? [],
  { bundleIdStrategy: options.strategy ?? 'randomized', requireExpiryAfter: options.requireExpiryAfter },
);
const install = (certificateId: string) => {
  if (!db.getIpa('ipa')) db.saveIpa({ id: 'ipa', filename: 'a.ipa', originalName: 'a.ipa', filePath: 'a.ipa', fileSize: 1, bundleId: 'com.a', bundleName: 'A', bundleVersion: '1', bundleShortVersion: '1', minOsVersion: null, iconData: null, entitlements: {}, warnings: [], extensions: [], uploadedAt: inDays(0) });
  return db.upsertInstalledApp({ ipaId: 'ipa', accountId: account.id, deviceUdid: 'phone-1', status: 'active', bundleId: 'com.a', originalBundleId: 'com.a', appName: 'A', appVersion: '1',
    certificateId, profileId: 'p', signedIpaPath: '', installedAt: inDays(0), expiresAt: inDays(6), installRecipe: null });
};
const serials = () => apple.certificates.map(cert => cert.serialNumber);

describe('certificates', () => {
  it('leaves other certificates alone while a slot is free', async () => {
    apple.addCertificate('AA11');
    await provision();
    expect(apple.asked('revoke')).toEqual([]);
    expect(serials()).toContain('AA11');
  });

  it('revokes nothing when Apple cannot be reached', async () => {
    apple.addCertificate('AA11');
    apple.before = call => { if (call === 'submitCSR') throw new Error('connection lost'); };
    await expect(provision()).rejects.toMatchObject({ code: 'CERT_NO_ANSWER' });
    expect(apple.asked('revoke')).toEqual([]);
  });

  it('gives up its own old certificate before one from another tool', async () => {
    const own = await provision();
    db.saveCertificate({ ...own.certificate, revokedAt: inDays(0) });
    apple.addCertificate('AA11');
    await provision();
    expect(apple.asked('revoke')).toEqual([`revoke ${own.certificate.serialNumber}`]);
    expect(serials()).toContain('AA11');
  });

  it('gives up an expired one before one that still works', async () => {
    apple.addCertificate('AA11');
    apple.addCertificate('DEAD', -1);
    await provision();
    expect(apple.asked('revoke')).toEqual(['revoke DEAD']);
  });

  it('takes one slot from other tools on a free account, not all of them', async () => {
    apple.addCertificate('AA11', 300);
    apple.addCertificate('BB22', 100);
    await provision();
    expect(apple.asked('revoke')).toEqual(['revoke BB22']);
    expect(apple.asked('submitCSR')).toHaveLength(2);
  });

  // The saved account says "free" each time, as the public version did for every team it could not classify.
  it.each([
    ['a company without membership data', () => { apple.teams[0] = { ...apple.teams[0], type: 'Company/Organization', memberships: [] }; }],
    ['a company Apple calls free', () => { apple.teams[0] = { ...apple.teams[0], type: 'Company/Organization' }; }],
    ['a person who pays', () => { apple.teams[0] = { ...apple.teams[0], memberships: [{ name: 'Apple Developer Program' }] }; }],
    ['a person without membership data', () => { apple.teams[0] = { ...apple.teams[0], memberships: [] }; }],
    ['another team only', () => { apple.teams[0] = { ...apple.teams[0], teamId: 'OTHER' }; }],
    ['no team at all', () => { apple.teams = []; }],
    ['nothing, because it cannot be reached', () => { apple.before = call => { if (call === 'listTeams') throw new Error('Apple is away'); }; }],
  ])('never takes one from other tools when Apple answers %s', async (_name, answer) => {
    apple.addCertificate('AA11');
    apple.addCertificate('BB22');
    answer();
    await expect(provision()).rejects.toThrow(/that SideLink did not make/);
    expect(apple.asked('listTeams')).toHaveLength(1);
    expect(apple.asked('revoke')).toEqual([]);
  });

  it('asks Apple about the account only when a certificate of another tool is at stake', async () => {
    await provision();
    expect(apple.asked('listTeams')).toEqual([]);
  });

  it('finds the certificate it already got when the answer was lost', async () => {
    apple.slots = 1;
    apple.after = call => { if (call === 'submitCSR') { apple.after = () => {}; throw new Error('connection lost'); } };
    const { certificate } = await provision();
    expect(apple.asked('submitCSR')).toHaveLength(1);
    expect(apple.asked('revoke')).toEqual([]);
    expect(serials()).toEqual([certificate.serialNumber]);
  });

  it.each([['the answer', 'submitCSR', 'CERT_NO_ANSWER'], ['the list after it', 'listCertificates', 'CERT_NOT_LISTED']])('uses the certificate it was given even when %s and everything after it is lost, also after a restart', async (_name, lostCall, code) => {
    apple.addCertificate('AA11');
    let submitted = false;
    const fault = (call: string) => { submitted ||= call === 'submitCSR'; if (submitted && (call === lostCall || call === 'listCertificates')) throw new Error('connection lost'); };
    apple.after = fault;
    await expect(provision()).rejects.toMatchObject({ code });
    apple.after = () => {};
    // The key is on disk, but not readable there.
    const files = fs.readdirSync(root).map(name => fs.readFileSync(path.join(root, name)));
    expect(files.some(file => file.includes('BEGIN RSA PRIVATE KEY'))).toBe(false);

    db.close();
    db = new Database(path.join(root, 'test.sqlite'), createEncryptionProvider('a made-up secret'));
    const { certificate } = await provision();
    expect(apple.asked('submitCSR')).toHaveLength(1);
    expect(apple.asked('revoke')).toEqual([]);
    expect(serials()).toEqual(['AA11', certificate.serialNumber]);
    expect(db.getCertificateRequest(account.id, 'TEAM')).toBeNull();
  });

  it('sends the same request again when the first one never arrived, but not at once', async () => {
    apple.before = call => { if (call === 'submitCSR') throw new Error('connection lost'); };
    await expect(provision()).rejects.toMatchObject({ code: 'CERT_NO_ANSWER' });
    const key = db.getCertificateRequest(account.id, 'TEAM')!.privateKeyPem;
    apple.before = () => {};
    await expect(provision()).rejects.toMatchObject({ code: 'CERT_NO_ANSWER' });
    expect(apple.asked('submitCSR')).toHaveLength(1);
    db.prepare('UPDATE certificate_requests SET sent_at = ?').run(new Date(Date.now() - 6 * 60_000).toISOString());
    expect((await provision()).certificate.privateKeyPem).toBe(key);
    expect(apple.asked('submitCSR')).toHaveLength(2);
  });

  it('saves only a certificate that belongs to its own key, however Apple names it', async () => {
    apple.addCertificate('AA11');
    // Apple can leave the ID out, and it can write a serial number with or without zeros in front.
    for (const cert of apple.certificates) cert.certificateId = '';
    const submit = apple.client.submitCSR;
    apple.client.submitCSR = async (...args: Parameters<typeof submit>) => {
      const made = await submit(...args);
      Object.assign(apple.certificates.at(-1)!, { certificateId: '', serialNumber: `00${apple.certificates.at(-1)!.serialNumber}` });
      return made;
    };
    const { certificate } = await provision();
    expect(certificate.serialNumber).toMatch(/^005E/);
    const own = new crypto.X509Certificate(certificate.certificatePem);
    expect(own.checkPrivateKey(crypto.createPrivateKey(certificate.privateKeyPem))).toBe(true);
  });

  it('saves nothing when Apple lists only certificates of others', async () => {
    apple.addCertificate('AA11');
    const submit = apple.client.submitCSR;
    apple.client.submitCSR = async (...args: Parameters<typeof submit>) => { const made = await submit(...args); apple.certificates.pop(); return made; };
    await expect(provision()).rejects.toMatchObject({ code: 'CERT_NOT_LISTED' });
    expect(db.getActiveCertificate(account.id, 'TEAM')).toBeNull();
  });

  it('replaces a saved certificate that Apple no longer lists, once', async () => {
    const first = await provision();
    apple.certificates = [];
    apple.addCertificate('AA11');
    const second = await provision({ phone: 'phone-2' });
    expect(second.certificate.serialNumber).not.toBe(first.certificate.serialNumber);
    expect(db.getCertificateById(first.certificate.id)?.revokedAt).toBeTruthy();
    expect(apple.asked('submitCSR')).toHaveLength(2);
    expect(apple.asked('revoke')).toEqual([]);
  });

  it.each([
    ['an empty list', async () => []], ['no answer', async () => { throw new Error('Apple is away'); }],
  ])('keeps the saved certificate when Apple gives %s', async (_name, listCertificates) => {
    const first = await provision();
    apple.certificates = [];
    apple.addCertificate('AA11');
    apple.client.listCertificates = listCertificates;
    await expect(provision({ phone: 'phone-2' })).rejects.toThrow(/certificate/i);
    expect(db.getCertificateById(first.certificate.id)?.revokedAt).toBeNull();
    expect(apple.asked('submitCSR')).toHaveLength(1);
  });
});

/** Moves the end of the saved certificate, as if most of its year had passed. */
const leave = (certificateId: string, days: number) => {
  const cert = apple.certificates.find(entry => entry.serialNumber === db.getCertificateById(certificateId)!.serialNumber)!;
  cert.expirationDate = inDays(days);
  db.prepare('UPDATE certificates SET expires_at = ?, created_at = ? WHERE id = ?').run(inDays(days), inDays(days - 365), certificateId);
};

describe('a certificate that is about to end', () => {
  it.each([[13, 2], [15, 1]])('with %i days left is asked for %i time(s)', async (days, times) => {
    const first = await provision();
    leave(first.certificate.id, days);
    const second = await provision({ phone: 'phone-2' });
    expect(apple.asked('submitCSR')).toHaveLength(times);
    expect(second.certificate.id === first.certificate.id).toBe(times === 1);
    expect(apple.asked('revoke')).toEqual([]);
  });

  it('gives way when the slots are full, and the apps signed with it are due at once', async () => {
    apple.slots = 1;
    const first = await provision();
    const app = install(first.certificate.id);
    leave(first.certificate.id, 13);
    expect(db.getInstalledApp(app)?.certificateEndedAt).toBeNull();
    const second = await provision({ phone: 'phone-2' });
    expect(apple.asked('revoke')).toEqual([`revoke ${first.certificate.serialNumber}`]);
    expect(second.certificate.id).not.toBe(first.certificate.id);
    expect(db.getInstalledApp(app)?.certificateEndedAt).toBeTruthy();
  });

  it('stays in use when Apple gives no other, and never costs another tool its certificate', async () => {
    const first = await provision();
    apple.addCertificate('AA11');
    leave(first.certificate.id, 13);
    apple.before = call => { if (call.startsWith('revoke')) throw appleRefusal(1234, 'Not now'); };
    expect((await provision({ phone: 'phone-2' })).certificate.id).toBe(first.certificate.id);
    expect(apple.asked('revoke')).toEqual([`revoke ${first.certificate.serialNumber}`]);
    expect(db.getCertificateById(first.certificate.id)?.revokedAt).toBeNull();
  });

  it('is not replaced again and again when Apple only gives short ones', async () => {
    apple.certificateDays = 7;
    await provision();
    await provision({ phone: 'phone-2' });
    expect(apple.asked('submitCSR')).toHaveLength(1);
  });

  it('is judged by its own end, also when Apple names no date', async () => {
    const add = apple.addCertificate.bind(apple);
    apple.addCertificate = (...args) => Object.assign(add(...args), { expirationDate: '' });
    const { certificate } = await provision();
    expect(Date.parse(certificate.expiresAt)).toBeGreaterThan(Date.now() + 360 * DAY);
    await provision({ phone: 'phone-2' });
    expect(apple.asked('submitCSR')).toHaveLength(1);
  });
});

describe('a saved profile', () => {
  const again = () => provision();
  it('is not used with a certificate Apple no longer has', async () => {
    const first = await provision();
    apple.certificates = [];
    apple.addCertificate('AA11');
    const app = install(first.certificate.id);
    const second = await again();
    expect(second.certificate.serialNumber).not.toBe(first.certificate.serialNumber);
    expect(second.profile.id).not.toBe(first.profile.id);
    expect(db.getInstalledApp(app)?.certificateEndedAt).toBeTruthy();
    expect(apple.asked('submitCSR')).toHaveLength(2);
  });

  it('is used again when Apple still lists the certificate', async () => {
    const first = await provision();
    const second = await again();
    expect([second.certificate.id, second.profile.id]).toEqual([first.certificate.id, first.profile.id]);
    expect(db.getCertificateById(first.certificate.id)?.revokedAt).toBeNull();
  });

  it.each([
    ['is empty', () => { apple.client.listCertificates = async () => []; }],
    ['does not come', () => { apple.client.listCertificates = async () => { throw new AppleNoAnswerError('no connection'); }; }],
  ])('gives way to a new one when the list %s, because that shows whether the certificate is still good', async (_name, answer) => {
    const first = await provision();
    answer();
    const second = await again();
    expect(second.certificate.id).toBe(first.certificate.id);
    expect(second.profile.id).not.toBe(first.profile.id);
    expect(db.getCertificateById(first.certificate.id)?.revokedAt).toBeNull();
    expect(apple.asked('submitCSR')).toHaveLength(1);
  });

  it('is not used when Apple answers neither, and the next try goes on', async () => {
    const first = await provision();
    apple.before = call => { if (/^(listCertificates|profile)/.test(call)) throw new AppleNoAnswerError('no connection'); };
    await expect(again()).rejects.toMatchObject({ code: 'APPLE_NO_ANSWER' });
    apple.before = () => {};
    expect((await again()).certificate.id).toBe(first.certificate.id);
  });

  it('costs one question per attempt, and so does one that Apple just made', async () => {
    await provision();
    apple.calls = [];
    await again();
    expect(apple.asked('listCertificates')).toHaveLength(1);
    apple.calls = [];
    await provision({ phone: 'phone-2' });
    // What Apple hands out can be older than the end of the certificate in it.
    expect(apple.asked('listCertificates')).toHaveLength(1);
  });
});

describe('App IDs', () => {
  it('keeps the random identifier when the answer is lost, also after a restart', async () => {
    let asked = false;
    apple.after = call => { asked ||= call.startsWith('createAppId'); if (asked) throw new Error('connection lost'); };
    await expect(provision()).rejects.toMatchObject({ code: 'APP_ID_NOT_LISTED' });
    apple.after = () => {};
    db.close();
    db = new Database(path.join(root, 'test.sqlite'), createEncryptionProvider('a made-up secret'));
    const result = await provision();
    expect(apple.appIds).toHaveLength(1);
    expect(result.effectiveBundleId).toBe(apple.appIds[0].identifier);
  });

  it('chooses another identifier when Apple says this one belongs to someone else', async () => {
    apple.before = call => { if (call.startsWith('createAppId')) { apple.before = () => {}; const error: any = new Error('is not available'); error.appleCode = 9401; throw error; } };
    await expect(provision()).rejects.toThrow(/may belong to another team/);
    await provision();
    const [first, second] = apple.asked('createAppId');
    expect(second).not.toBe(first);
  });

  it('is one row for two phones that ask together, and Apple is asked once to make it', async () => {
    const bundleId = 'com.team.shared';
    // Nothing is made until the second one has looked as well, or has had time to and was made to wait.
    apple.before = async call => {
      if (!call.startsWith('createAppId')) return;
      for (let waited = 0; apple.asked('listAppIds').length < 2 && waited < 200; waited += 10) await new Promise(resolve => setTimeout(resolve, 10));
    };
    const [one, two] = await Promise.all([provision({ bundleId }), provision({ bundleId, phone: 'phone-2' })]);
    expect(one.appId.id).toBe(two.appId.id);
    expect(apple.asked('createAppId')).toHaveLength(1);
    expect(db.listAppIds(account.id, 'TEAM')).toHaveLength(1);
    expect(db.countAppIdsCreatedSince(account.id, 'TEAM', inDays(-7))).toBe(1);
  });

  const context = (apps: unknown[] = []) => ({
    db: Object.assign(Object.create(db), { listInstalledApps: () => apps }),
    appleAccounts: { list: () => [account], get: () => account, getDevClient: async () => apple.client, withDevClient: async (_id: string, work: (client: unknown) => unknown) => work(apple.client) },
  }) as any;

  it('stays one row with its known original after a sync, also when Apple replaced it', async () => {
    const { appId } = await provision();
    apple.appIds[0].appIdId = 'replacement';
    apple.appIds.push({ appIdId: 'old-one', identifier: 'com.xcode.other', name: 'Other', prefix: 'TEAM', status: 'current' });
    await syncAndListAppleAppIds(context(), { sync: true, signIn: true });
    const rows = db.listAppIds(account.id, 'TEAM');
    expect(rows).toHaveLength(2);
    expect(rows.find(row => row.id === appId.id)).toMatchObject({ portalAppIdId: 'replacement', originalBundleId: 'com.example.notes' });
    // Only the one SideLink made counts toward the week.
    expect(listAppleAppIdUsage(context())[0]).toMatchObject({ active: 2, weeklyCreated: 1 });
  });

  const week = () => listAppleAppIdUsage(context())[0].weeklyCreated;
  const daysAgo = (days: number) => db.prepare('UPDATE app_id_creations SET asked_at = ?').run(inDays(-days));
  const open = () => db.prepare('SELECT COUNT(*) AS count FROM app_id_creations WHERE portal_app_id_id IS NULL').get().count;

  it('counts one for the week in which Apple made it, not for the one in which it was first asked for', async () => {
    apple.before = call => { if (call.startsWith('createAppId')) throw new AppleNoAnswerError('connection lost'); };
    await expect(provision()).rejects.toMatchObject({ code: 'APP_ID_NOT_LISTED' });
    daysAgo(8);
    apple.before = () => {};
    await provision();
    expect([apple.appIds.length, week(), open()]).toEqual([1, 1, 0]);
  });

  it('counts it for that week too when the answer is lost and the list shows it', async () => {
    apple.before = call => { if (call.startsWith('createAppId')) throw new AppleNoAnswerError('connection lost'); };
    await expect(provision()).rejects.toMatchObject({ code: 'APP_ID_NOT_LISTED' });
    daysAgo(8);
    apple.before = () => {};
    apple.after = call => { if (call.startsWith('createAppId')) throw new AppleNoAnswerError('connection lost'); };
    await provision();
    expect([apple.appIds.length, week(), open()]).toEqual([1, 1, 0]);
  });

  it.each([[2, 1], [8, 0]])('one that Apple made and showed late counts from when it was asked for, %i days ago', async (days, counted) => {
    let listed = false;
    apple.after = call => { if (call.startsWith('createAppId')) { listed = true; throw new AppleNoAnswerError('connection lost'); } };
    const { listAppIds } = apple.client;
    apple.client.listAppIds = async team => (listed ? [] : listAppIds(team));
    await expect(provision()).rejects.toMatchObject({ code: 'APP_ID_NOT_LISTED' });
    daysAgo(days);
    apple.client.listAppIds = listAppIds;
    expect(week()).toBe(0);
    // Somebody presses "Check with Apple".
    await syncAndListAppleAppIds(context(), { sync: true, signIn: true });
    expect([apple.asked('createAppId').length, week(), open()]).toEqual([1, counted, 0]);
  });

  it('has no limit of its own on App IDs, and says it plainly when Apple refuses', async () => {
    for (let i = 0; i < 5; i++) apple.appIds.push({ appIdId: `x${i}`, identifier: `com.other.${i}`, name: 'x', prefix: 'TEAM', status: 'current' });
    await syncAndListAppleAppIds(context(), { sync: true, signIn: true });
    await provision({ extensions: ['com.example.notes.widget'] });
    apple.appIdLimit = 0;
    await expect(provision({ bundleId: 'com.new.one' })).rejects.toMatchObject({ code: 'APP_ID_WEEKLY_LIMIT_REACHED', message: expect.stringMatching(/weekly App ID limit/) });
  });

  it('cannot be deleted while an app or its extension uses it', async () => {
    const { appId, extensionProfiles } = await provision({ extensions: ['com.example.notes.widget'] });
    const app = { accountId: account.id, status: 'active', bundleId: appId.bundleId, appName: 'Notes' };
    for (const id of [appId.id, extensionProfiles[0].appId.id]) {
      await expect(deleteAppleAppId(context([app]), id)).rejects.toThrow(/Notes uses this App ID/);
    }
    expect(apple.asked('deleteAppId')).toEqual([]);
    expect(await deleteAppleAppId(context(), appId.id)).toBe(true);
    expect(db.listAppIds(account.id, 'TEAM').map(row => row.id)).toEqual([extensionProfiles[0].appId.id]);
  });

  it('is only in use by an app that has it, when SideLink knows', async () => {
    const { appId, extensionProfiles } = await provision({ extensions: ['com.example.notes.widget'] });
    const widget = extensionProfiles[0].appId;
    const recipe = (withWidget: boolean) => ({ effectiveBundleId: appId.bundleId, extensions: withWidget ? [{ originalBundleId: 'com.example.notes.widget', effectiveBundleId: widget.bundleId }] : [] });
    const app = (appName: string, installRecipe: unknown, status = 'active') => ({ accountId: account.id, status, bundleId: appId.bundleId, appName, installRecipe });
    const usedBy = async (...apps: unknown[]) => (await syncAndListAppleAppIds(context(apps), { sync: false, signIn: false })).appIds.find(row => row.id === widget.id)!.usedBy;

    expect(await usedBy(app('Without', recipe(false)))).toBeNull();
    // Two phones have the same app. One of them has it with the widget.
    expect(await usedBy(app('Without', recipe(false)), app('With', recipe(true)))).toBe('With');
    expect(await usedBy(app('With', recipe(true), 'deactivated'))).toBeNull();
    // Nobody knows what an older version installed.
    expect(await usedBy(app('Older', null))).toBe('Older');
    expect(await usedBy(app('Older', { ...recipe(false), effectiveBundleId: 'com.something.else' }))).toBe('Older');

    await expect(deleteAppleAppId(context([app('With', recipe(true))]), widget.id)).rejects.toThrow(/With uses this App ID/);
    expect(await deleteAppleAppId(context([app('Without', recipe(false))]), widget.id)).toBe(true);
  });

  it.each([['free', 10], ['paid', null], ['unknown', null]] as const)('shows a weekly limit only for an account known to be free: %s', (accountType, weeklyLimit) => {
    const usage = listAppleAppIdUsage({ ...context(), appleAccounts: { list: () => [{ ...account, accountType }] } } as any)[0];
    // Older phone apps cannot read an answer without maxActive and maxWeekly.
    expect(usage).toMatchObject({ weeklyLimit, maxActive: 10, maxWeekly: 10 });
  });

  it('stays here when Apple refuses to delete it, and goes when Apple no longer has it', async () => {
    const { appId } = await provision();
    apple.before = call => { if (call.startsWith('deleteAppId')) throw new Error('Apple says no'); };
    await expect(deleteAppleAppId(context(), appId.id)).rejects.toThrow(/did not delete.*Apple says no/);
    expect(db.listAppIds(account.id, 'TEAM')).toHaveLength(1);
    apple.before = () => {};
    apple.appIds = [];
    expect(await deleteAppleAppId(context(), appId.id)).toBe(true);
    expect(db.listAppIds(account.id, 'TEAM')).toEqual([]);
  });
});

describe('the end date', () => {
  it('must be later than before, even when Apple first hands out the old profile again', async () => {
    apple.profileDays = 5;
    const first = await provision();
    apple.profileDays = 7;
    apple.ignoreProfileDeletes = 1;
    const second = await provision({ requireExpiryAfter: first.profile.expiresAt });
    expect(Date.parse(second.profile.expiresAt)).toBeGreaterThan(Date.parse(first.profile.expiresAt));
  });

  it('must be later without a saved profile too', async () => {
    apple.profileDays = 5;
    const first = await provision();
    db.deleteProfile(first.profile.id);
    apple.profileDays = 7;
    const second = await provision({ requireExpiryAfter: first.profile.expiresAt });
    expect(Date.parse(second.profile.expiresAt)).toBeGreaterThan(Date.parse(first.profile.expiresAt));
  });

  it('is refused with a clear reason when Apple only has the old one', async () => {
    const first = await provision();
    apple.ignoreProfileDeletes = 9;
    await expect(provision({ requireExpiryAfter: first.profile.expiresAt })).rejects.toMatchObject({ code: 'PROFILE_NOT_ADVANCED' });
  });
});

describe('the number of new App IDs, told before an install', () => {
  const ORIGINAL = 'com.example.notes';
  const count = (phones: string[], { strategy = 'randomized', extensions = [] }: Options = {}) =>
    new ProvisioningService(db, { info: vi.fn(), warn: vi.fn() } as any).countNewAppIds(account, phones, ORIGINAL, extensions, strategy);
  const made = () => apple.asked('createAppId').length;
  /** Tells the number, then installs, and gives both. */
  const compare = async (phones: string[], options: Options = {}) => {
    const told = count(phones, options);
    const before = made();
    for (const phone of phones) await provision({ ...options, phone });
    return [told, made() - before];
  };

  it.each([
    ['two fresh phones', ['phone-1', 'phone-2'], {}, 2],
    ['two fresh phones and an extension', ['phone-1', 'phone-2'], { extensions: [`${ORIGINAL}.share`] }, 4],
    ['an extension with a name of its own', ['phone-1'], { extensions: ['org.example.widget'] }, 2],
    ['two phones that share the identifier', ['phone-1', 'phone-2'], { strategy: 'deterministic' as const }, 1],
  ])('is what the install makes for %s', async (_, phones, options, expected) => {
    expect(await compare(phones, options)).toEqual([expected, expected]);
    expect(await compare(phones, options), 'the second time').toEqual([0, 0]);
  });

  it('counts only the phone that has none yet', async () => {
    await provision({ phone: 'phone-1' });
    expect(count(['phone-1'])).toBe(0);
    expect(await compare(['phone-1', 'phone-2'])).toEqual([1, 1]);
  });

  it('counts the one of a try that failed again, because Apple does not have it yet', async () => {
    apple.before = call => { if (call.startsWith('createAppId')) throw new Error('connection lost'); };
    await expect(provision()).rejects.toThrow();
    apple.before = () => {};
    expect(await compare(['phone-1'])).toEqual([1, 1]);
  });

  it('asks Apple nothing and saves nothing', async () => {
    await provision({ phone: 'phone-1' });
    const { calls } = apple;
    const before = calls.length;
    const tables = () => ['bundle_id_mappings', 'app_ids', 'app_id_creations'].map(table => (db as any).db.prepare(`SELECT * FROM ${table}`).all());
    const saved = tables();
    expect(count(['phone-1', 'phone-2', 'phone-3'], { extensions: [`${ORIGINAL}.share`] })).toBe(5);
    expect(calls).toHaveLength(before);
    expect(tables()).toEqual(saved);
  });

  it('is not known without a team', () => {
    expect(new ProvisioningService(db, {} as any).countNewAppIds({ id: account.id, teamId: '' }, ['phone-1'], ORIGINAL, [], 'randomized')).toBeNull();
  });
});
