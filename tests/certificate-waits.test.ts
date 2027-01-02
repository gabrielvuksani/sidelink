// When SideLink asks Apple for the next certificate again: one time for all apps of an
// account. The database, the certificates and the scheduler are the real ones. Apple, the
// phones and signing are made up, and the clock is moved.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import forge from 'node-forge';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const pipeline = vi.hoisted(() => ({
  startInstallPipelineWithDisposition: vi.fn(), awaitJobTerminal: vi.fn(), onPipelineUpdate: vi.fn(() => () => {}),
  findIdempotentInstallJob: vi.fn(() => null), findIdempotentOperationJob: vi.fn(() => null), bindInstallJobIdempotencyKey: vi.fn(),
}));
vi.mock('../src/server/pipeline/pipeline', () => pipeline);

import { CertificateManager } from '../src/server/apple/certificate-manager';
import { Press } from '../src/server/apple/press';
import { projectDailyOperations } from '../src/server/services/daily-operations-projector';
import { projectHelperJob } from '../src/server/services/helper-job-projector';
import { projectHelperAutoRefreshState } from '../src/server/services/helper-rest-projector';
import { notifyInstalledAppsChanged, onInstalledAppsChanged } from '../src/server/services/installed-app-events';
import { ProvisioningService } from '../src/server/services/provisioning-service';
import { SchedulerService } from '../src/server/services/scheduler-service';
import { Database } from '../src/server/state/database';
import { AppleRuntimeError, CertificateNotYetError, describeError, ProvisioningError } from '../src/server/utils/errors';
import { formatTime } from '../src/shared/format-day';
import { hasToLastLonger } from '../src/shared/renewal-due';
import type { AppleAccount, InstallJob } from '../src/shared/types';
import { createEncryptionProvider } from './support/encryption';
import { appleRefusal, FakeApple } from './support/fake-apple';
import { setClock } from './support/time';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const START = Date.parse('2026-06-01T08:00:00.000Z');
const logs = { info() {}, warn() {}, error() {}, debug() {} } as any;

const keys: forge.pki.rsa.KeyPair[] = [];
let nextKey = 0;
beforeAll(() => {
  const make = forge.pki.rsa.generateKeyPair;
  vi.spyOn(forge.pki.rsa, 'generateKeyPair').mockImplementation(((bits: any) => (keys[nextKey] ??= make.call(forge.pki.rsa, bits), keys[nextKey++])) as any);
  vi.spyOn(SchedulerService.prototype as any, 'fireWebhook').mockImplementation(async (event: any, { appName }: any) => { webhooks.push(`${event} ${appName}`); });
});
afterAll(() => { vi.restoreAllMocks(); });

let folder: string;
let db: Database;
let apple: FakeApple;
let account: AppleAccount;
let service: ProvisioningService;
let scheduler: SchedulerService;
let phones: string[];
/** The hours after the start at which a job asked Apple to change something about certificates. */
let tries: number[];
let failures: Array<{ app: string; error: string }>;
/** The apps for which a job started, in that order. */
let started: string[];
let webhooks: string[];
/** What the log of each renewal says that came too early. */
let tooEarly: string[];
/** The apps with a fault of their own, and its words. */
let broken: Map<string, string>;
let unlisten = () => {};

beforeEach(() => {
  nextKey = 0;
  vi.useFakeTimers();
  vi.setSystemTime(START);
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-certificate-waits-'));
  db = new Database(path.join(folder, 'sidelink.db'), createEncryptionProvider('a made-up secret'));
  // Nothing here has to outlive a crash of the computer.
  (db as any).db.pragma('synchronous = OFF');
  apple = new FakeApple();
  Object.assign(apple, { slots: 1, profileDays: 365, appIdLimit: 100 });
  account = db.getAppleAccount(db.upsertAppleAccount({ appleId: 'owner@example.com', teamId: 'TEAM', teamName: 'Personal', accountType: 'free', status: 'active', passwordEncrypted: 'x', cookiesJson: '[]' }))!;
  phones = ['phone-1', 'phone-2'];
  tries = [];
  failures = [];
  started = [];
  webhooks = [];
  broken = new Map();
  tooEarly = [];
  open();
});
afterEach(async () => {
  unlisten();
  scheduler.stop();
  await vi.advanceTimersByTimeAsync(MINUTE);
  db.close();
  fs.rmSync(folder, { recursive: true, force: true });
  vi.useRealTimers();
});

const changes = () => apple.calls.filter(call => call === 'submitCSR' || call.startsWith('revoke')).length;
const inUse = () => db.getActiveCertificate(account.id, 'TEAM')?.serialNumber ?? null;
const provision = (name: string, bundleId?: string, requireExpiryAfter?: string, phone = 'phone-1') => service.provision(apple.overNetwork(), account, phone, phone, `com.example.${name}`, name, bundleId, [], { bundleIdStrategy: 'randomized', requireExpiryAfter });

function open(): void {
  service = new ProvisioningService(db, logs);
  scheduler = new SchedulerService({ accounts: { get: (id: string) => db.getAppleAccount(id), withDevClient: async (_id: string, work: any) => work(apple.overNetwork()), withSavedSession: async (_id: string, work: any) => work(apple.overNetwork()) }, provisioning: service } as any, db, logs,
    { list: () => phones.map(udid => ({ udid, connection: 'online' })) } as any);
  unlisten();
  unlisten = onInstalledAppsChanged(() => scheduler.appsChanged());
  const runs = new Map<string, Promise<any>>();
  pipeline.startInstallPipelineWithDisposition.mockImplementation(async (_deps: unknown, { installedAppId }: any) => {
    const id = `job-${runs.size + 1}`;
    if (runs.size > 2000) throw new Error('SideLink runs in circles');
    const app = db.getInstalledApp(installedAppId)!;
    started.push(app.appName);
    const before = changes();
    const mustPass = hasToLastLonger(app) ? app.expiresAt : undefined;
    const fault = broken.get(app.appName);
    const run = (fault ? Promise.reject(new Error(fault)) : provision(app.appName, app.bundleId, mustPass, app.deviceUdid)).then(({ certificate, profile }) => {
      const expiresAt = new Date(Math.min(Date.parse(certificate.expiresAt), Date.parse(profile.expiresAt))).toISOString();
      if (mustPass && expiresAt <= mustPass) throw new Error('The new signature would not last longer than the one in use.');
      db.upsertInstalledApp({ ...app, ipaId: app.ipaId!, status: 'active', certificateId: certificate.id, profileId: profile.id, expiresAt, lastRefreshAt: new Date().toISOString() });
      notifyInstalledAppsChanged(db.listInstalledApps());
      return { id, status: 'completed', outcome: 'renewed', error: null };
    }).catch((error: unknown) => {
      if (error instanceof CertificateNotYetError) {
        tooEarly.push(describeError(error));
        return { id, status: 'completed', outcome: 'not_needed', outcomeReason: 'too_early', error: null };
      }
      failures.push({ app: app.appName, error: describeError(error) });
      return { id, status: 'failed', outcome: null, error: describeError(error) };
    }).finally(() => { if (changes() > before) tries.push((Date.now() - START) / HOUR); });
    runs.set(id, run);
    void run.then(() => scheduler.placeFreed());
    return { disposition: 'created', job: { id, status: 'queued', renewEarly: false } };
  });
  pipeline.awaitJobTerminal.mockImplementation((_db: unknown, id: string) => runs.get(id));
}

/** Apps signed with one certificate that has 36 hours left, and how many hours each of them lasts. */
async function install(...hours: number[]): Promise<string[]> {
  const ids: string[] = [];
  const end = new Date(START + 36 * HOUR).toISOString();
  for (const [index, left] of hours.entries()) {
    const name = `app${index}`;
    const deviceUdid = index === 1 ? 'phone-2' : 'phone-1';
    const { certificate, profile, effectiveBundleId } = await provision(name, undefined, undefined, deviceUdid);
    const filePath = path.join(folder, 'a.ipa');
    fs.writeFileSync(filePath, 'an app');
    db.saveIpa({ id: name, filename: 'a.ipa', originalName: 'a.ipa', filePath, fileSize: 1, bundleId: `com.example.${name}`, bundleName: name, bundleVersion: '1', bundleShortVersion: '1', minOsVersion: null, iconData: null, entitlements: {}, warnings: [], extensions: [], uploadedAt: new Date().toISOString() });
    ids.push(db.upsertInstalledApp({ ipaId: name, accountId: account.id, deviceUdid, status: 'active', bundleId: effectiveBundleId, originalBundleId: `com.example.${name}`, appName: name, appVersion: '1', certificateId: certificate.id, profileId: profile.id, signedIpaPath: '', installedAt: new Date().toISOString(), expiresAt: new Date(START + left * HOUR).toISOString(),
      installRecipe: { version: 1, entitlementPolicy: 'profile-constrained-v1', accountId: account.id, teamId: 'TEAM', deviceUdid, originalBundleId: `com.example.${name}`, effectiveBundleId, displayName: name, bundleIdStrategy: 'randomized', includeExtensions: false, customDisplayName: null, extensions: [], artifact: { ipaId: name, sha256: 'a'.repeat(64), bundleVersion: '1', bundleShortVersion: '1' } } } as any));
  }
  apple.certificates[0].expirationDate = end;
  db.prepare('UPDATE certificates SET expires_at = ?, created_at = ?').run(end, new Date(START - 363 * DAY).toISOString());
  apple.calls = [];
  return ids;
}

const NO = { refused: () => { throw appleRefusal(1234, 'Not now'); }, 'no answer': () => { throw new Error('connection lost'); } } as const;
const never = (kind: keyof typeof NO, ...prefixes: string[]) => { apple.before = call => { if (prefixes.some(prefix => call.startsWith(prefix))) NO[kind](); }; };
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const stateOf = (id: string) => scheduler.getAutoRefreshStates().find(state => state.installedAppId === id)!;
const today = (jobs: InstallJob[]) => projectDailyOperations({
  accounts: [], devices: [], ipas: [], jobs, settledJobIds: new Set(), installedApps: db.listInstalledApps(), scheduler: scheduler.getSnapshot(), renewals: scheduler.getAutoRefreshStates(),
  readiness: { runtimeSetupComplete: true, appleAuthReady: true, helperIpaExists: true, helperPairingStored: true },
}, new Date());
/** Renews by hand and returns what went wrong, or why it was too early. */
async function press(id: string): Promise<string | null> {
  const before = [failures.length, tooEarly.length];
  await scheduler.triggerRefresh(id);
  await pass(1);
  return failures[before[0]]?.error ?? tooEarly[before[1]] ?? null;
}

// Written out here, so a mistake in the program cannot hide itself. At once, then half an hour, 1, 2, 4, 8 and 8 hours later.
const SHARED = [0, 0.5, 1.5, 3.5, 7.5, 15.5, 23.5];
const rounded = () => tries.map(hour => Math.round(hour * 100) / 100);

describe('apps that already last as long as the certificate', () => {
  it.each([1, 3, 10].flatMap(apps => (['refused', 'no answer'] as const).flatMap(kind => (['revoke', 'submitCSR'] as const).map(what => [apps, what, kind] as const))))(
    '%i of them ask Apple together no more often than one, when %s gets: %s', async (apps, what, kind) => {
      apple.slots = what === 'revoke' ? 1 : 2;
      await install(...Array(apps).fill(36));
      never(kind, what);
      scheduler.start();
      await pass(DAY - MINUTE);
      expect(rounded()).toEqual(SHARED);
      expect(inUse()).toBe('5E0002');
      // One notice for each time Apple was asked, and none from an app that only waits.
      expect(failures).toHaveLength(SHARED.length);
    });

  it('one that Apple never answers about does not keep another one from being renewed', async () => {
    const [, bert] = await install(36, 12);
    never('no answer', 'revoke');
    phones = ['phone-1'];
    scheduler.start();
    await pass(MINUTE);
    phones = ['phone-1', 'phone-2'];
    scheduler.devicesChanged();
    await pass(20 * MINUTE);
    expect(db.getInstalledApp(bert)!.lastRefreshAt).toBeTruthy();
    expect(Date.parse(db.getInstalledApp(bert)!.expiresAt)).toBe(START + 36 * HOUR);
    await pass(DAY);
    expect(rounded().every(hour => SHARED.some(allowed => Math.abs(hour - allowed) < 0.02))).toBe(true);
  });

  // Game 50077. Another app could be renewed with this certificate, but for five minutes nobody knows whether Apple has
  // ended it. It was started all the same and failed, every time in the same minute as the one that had asked.
  it('while nobody knows whether Apple has ended the certificate, nothing starts with it, and right after that it does', async () => {
    const [, bert] = await install(36, 12);
    never('no answer', 'revoke');
    phones = ['phone-1'];
    scheduler.start();
    await pass(MINUTE);
    phones = ['phone-1', 'phone-2'];
    scheduler.devicesChanged();
    await pass(MINUTE);
    expect(started).toEqual(['app0']);
    const until = new Date(START + 5 * MINUTE).toISOString();
    expect(stateOf(bert)).toMatchObject({ waitsFor: 'apple-answer', nextTryAt: until, lastError: null,
      nextStep: `Apple did not say whether it ended a certificate. SideLink looks again at ${formatTime(until)}, and then renews this app.` });
    expect(today([]).dueNextSteps).toContainEqual(expect.stringMatching(/^Apple did not say whether it ended a certificate\. SideLink looks again at .*, and then renews app1\.$/));

    await pass(4 * MINUTE);
    expect(started).toEqual(['app0', 'app1']);
    expect(Date.parse(db.getInstalledApp(bert)!.expiresAt)).toBe(START + 36 * HOUR);
    expect(failures.map(({ app }) => app)).toEqual(['app0']);
    // That was no failure of its own, and Apple heard nothing more.
    expect(tries).toHaveLength(1);
  });

  it('says when it goes on, on the computer and on the phone, and a press waits for the same time', async () => {
    const [anna, bert] = await install(36, 36);
    never('refused', 'revoke');
    scheduler.start();
    await pass(MINUTE);
    const until = new Date(START + 30 * MINUTE).toISOString();
    for (const id of [anna, bert]) expect(stateOf(id)).toMatchObject({ waitsFor: 'certificate-retry', nextTryAt: until });

    const asked = changes();
    const time = formatTime(until);
    const message = `SideLink has no new signing certificate yet, and this app already lasts as long as the one it has. SideLink asks Apple again at ${time}. If you do not want to wait, press Replace on the page Apple Account.`;
    expect([await press(anna), await press(bert)]).toEqual([message, message]);
    expect(changes()).toBe(asked);
    expect(stateOf(anna)).toMatchObject({ waitsFor: 'certificate-retry', nextTryAt: until });

    // It is no failed renewal on the phone either, and what is said about it stays true when the time is over.
    const job = { id: 'j', status: 'completed', outcome: 'not_needed', outcomeReason: 'too_early', error: null, operation: 'refresh', accountId: account.id, installedAppId: anna, updatedAt: new Date().toISOString(), createdAt: until, steps: [], currentStep: null, revision: 1 } as unknown as InstallJob;
    expect(projectHelperJob({ db } as any, job)).toMatchObject({ status: 'completed', outcomeReason: 'too_early', detail: 'Too early to renew, so nothing was done' });

    // Replace never waits, and the apps are renewed at once.
    apple.before = () => {};
    await pass(MINUTE);
    await new CertificateManager(db, apple.overNetwork(), logs).rotate(account.id, 'TEAM');
    await pass(MINUTE);
    for (const id of [anna, bert]) expect(Date.parse(db.getInstalledApp(id)!.expiresAt)).toBeGreaterThan(START + 300 * DAY);
    expect(db.getCertificateTries(account.id, 'TEAM')).toBeNull();
  });

  it('is seen on the page Apps, on Today and on the phone, once, by the app that failed and by the one that only waits', async () => {
    const [anna, bert] = await install(36, 36);
    never('refused', 'revoke');
    scheduler.start();
    await pass(MINUTE);
    const time = formatTime(START + 30 * MINUTE);
    const sentence = (who: string) => `SideLink asks Apple for a new certificate again at ${time}, and then renews ${who}. If you do not want to wait, open Apple Account on your computer and replace the certificate.`;
    expect(started).toEqual(['app0']);

    // The type check that covers the tests knows no JSX, so it must not follow this.
    const page = '../src/client/src/components/AppLifetime';
    const { AppLifetime } = await import(page);
    const card = (id: string) => renderToStaticMarkup(createElement(AppLifetime, { app: db.getInstalledApp(id), state: stateOf(id) } as any));
    const phone = (id: string) => projectHelperAutoRefreshState(stateOf(id), true);
    const count = (text: string, part: string) => text.split(part).length - 1;
    for (const id of [anna, bert]) {
      expect(db.getInstalledApp(id)!.certificateEndedAt).toBeNull();
      expect(count(card(id), sentence('this app'))).toBe(1);
      expect(phone(id).nextStep).toBe(sentence('this app'));
      // The sentence has the time, so the reason beside it names no other one.
      expect(card(id)).not.toMatch(/minutes/);
    }
    // Why it failed stands beside it, and not when it goes on once more.
    expect(stateOf(anna).lastError).toBeTruthy();
    expect(card(anna)).toContain('text-red-400');
    expect(card(bert)).not.toContain('text-red-400');

    // Renew by hand changes nothing on the card: nothing was tried.
    const before = [anna, bert].map(card);
    for (const id of [anna, bert]) expect(await press(id)).toMatch(/SideLink asks Apple again at/);
    expect([anna, bert].map(card)).toEqual(before);
    expect(phone(bert).lastError).toBeNull();
    expect(webhooks).toEqual(['refresh.failed app0']);

    // The one that failed has an entry of its own there, because Replace would help. When SideLink goes on is said once, for both.
    const job = { id: 'j', status: 'failed', error: failures[0].error, operation: 'refresh', accountId: account.id, installedAppId: anna, deviceUdid: 'phone-1', updatedAt: new Date().toISOString(), createdAt: new Date().toISOString(), steps: [], currentStep: 'provision', revision: 1 } as unknown as InstallJob;
    expect(today([job]).dueNextSteps).toEqual([sentence('them')]);
    expect(count(JSON.stringify(today([job])), 'SideLink asks Apple')).toBe(1);
    expect(today([job]).actions.map(action => action.id)).toContain('recent-failures');
  });

  it('the shared wait does not make the next wait of the app itself longer', async () => {
    apple.slots = 2;
    const [anna] = await install(36);
    never('refused', 'submitCSR');
    scheduler.start();
    await pass(4 * HOUR);
    expect(rounded()).toEqual([0, 0.5, 1.5, 3.5]);
    // The next time it gets the certificate, and then something else goes wrong.
    never('no answer', 'profile');
    await pass(3.5 * HOUR + MINUTE);
    expect(inUse()).not.toBe('5E0002');
    expect(stateOf(anna)).toMatchObject({ waitsFor: 'retry' });
    expect(Date.parse(stateOf(anna).nextTryAt!) - Date.now()).toBeLessThanOrEqual(15 * MINUTE);
  });

  it('goes on at the next time when Apple answers again, for all of them', async () => {
    const ids = await install(36, 36, 36);
    never('no answer', 'revoke');
    scheduler.start();
    await pass(10 * MINUTE);
    apple.before = () => {};
    await pass(15 * MINUTE);
    expect(tries).toHaveLength(1);
    await pass(10 * MINUTE);
    for (const id of ids) expect(Date.parse(db.getInstalledApp(id)!.expiresAt)).toBeGreaterThan(START + 300 * DAY);
    expect(rounded()).toEqual([0, 0.5]);
  });

  it('a restart is no way around the wait', async () => {
    const [anna] = await install(36);
    never('refused', 'revoke');
    scheduler.start();
    await pass(MINUTE);
    scheduler.stop();
    open();
    scheduler.start();
    await pass(20 * MINUTE);
    expect(tries).toHaveLength(1);
    expect(stateOf(anna).waitsFor).toBe('certificate-retry');
  });

  it.each([
    ['its own helper fails', () => new AppleRuntimeError('The identity program took too long')],
    ['the session is over', () => new ProvisioningError('APPLE_SESSION_EXPIRED', 'Your Apple session has expired.')],
  ])('what Apple never heard does not count: %s', async (_name, failure) => {
    await install(36);
    apple.before = call => { if (call === 'submitCSR') throw failure(); };
    scheduler.start();
    await pass(MINUTE);
    expect(db.getCertificateTries(account.id, 'TEAM')).toBeNull();
    // Its own wait is a quarter of an hour.
    apple.before = () => {};
    await pass(15 * MINUTE);
    expect(inUse()).not.toBe('5E0002');
  });

  it('once Apple has said yes SideLink looks for the certificate without that wait, and asks for no other', async () => {
    apple.slots = 2;
    const [anna] = await install(36);
    apple.listsLateMs = 4 * MINUTE;
    scheduler.start();
    await pass(MINUTE);
    expect(failures[0].error).toContain('does not list it yet');
    await pass(15 * MINUTE);
    expect(Date.parse(db.getInstalledApp(anna)!.expiresAt)).toBeGreaterThan(START + 300 * DAY);
    expect(apple.asked('submitCSR')).toHaveLength(1);
  });

  it('Apple did end it and only the answer was lost: once its list says so, nobody waits for the half hour', async () => {
    apple.slots = 2;
    const [anna, bert] = await install(36, 36);
    apple.addCertificate('AC01', 300);
    // Its list still shows it for four minutes.
    apple.listsLateMs = 4 * MINUTE;
    apple.after = call => { if (call.startsWith('revoke')) { apple.after = () => {}; NO['no answer'](); } };
    scheduler.start();
    await pass(MINUTE);
    apple.listsLateMs = 0;
    expect(apple.certificates.map(cert => cert.serialNumber)).toEqual(['AC01']);
    await pass(5 * MINUTE);
    for (const id of [anna, bert]) expect(Date.parse(db.getInstalledApp(id)!.expiresAt)).toBeGreaterThan(START + 300 * DAY);
  });

  it('when the certificate ends nobody waits any longer', async () => {
    const [anna] = await install(36);
    never('refused', 'revoke');
    scheduler.start();
    await pass(35.9 * HOUR);
    apple.before = () => {};
    // From here on the old one is over, and its place is free.
    apple.certificates = [];
    await pass(0.2 * HOUR);
    expect(Date.parse(db.getInstalledApp(anna)!.expiresAt)).toBeGreaterThan(START + 300 * DAY);
  });
});

/** There is a new one already, and Apple ends every profile with the first certificate of the team. */
async function installWithReplaced(...hours: number[]): Promise<string[]> {
  apple.slots = 2;
  const ids = await install(...hours);
  await new CertificateManager(db, apple.overNetwork(), logs).ensureCertificate(account.id, 'TEAM');
  expect(inUse()).not.toBe('5E0002');
  apple.profilesEndWithCertificate = true;
  db.prepare('DELETE FROM provisioning_profiles').run();
  apple.profiles.clear();
  apple.calls = [];
  tries = [];
  return ids;
}

it('one that is replaced already and shortens every profile is asked to go no more often either, however many apps there are', async () => {
  await installWithReplaced(12, 12, 12);
  never('refused', 'revoke');
  scheduler.start();
  await pass(DAY - MINUTE);
  // Each app has its own wait here, so the times are not the shared ones, but no more of them.
  expect(tries.length).toBeGreaterThan(1);
  expect(tries.length).toBeLessThanOrEqual(SHARED.length);
});

it.each(['refused', 'no answer'] as const)('while Apple does not end the replaced one, the short profile is taken where it helps: %s', async (kind) => {
  const [anna, bert] = await installWithReplaced(12, 36);
  never(kind, 'revoke');
  scheduler.start();
  await pass(MINUTE);
  const until = START + 36 * HOUR;
  expect(Date.parse(db.getInstalledApp(anna)!.expiresAt)).toBe(until);
  // This one gains nothing from it, and is not signed again for that.
  expect(db.getInstalledApp(bert)!.lastRefreshAt).toBeFalsy();
  // A new app works as well, and both are renewed as soon as the old one is over.
  const { profile } = await provision('new');
  expect(Date.parse(profile.expiresAt)).toBe(until);
  await pass(35 * HOUR);
  apple.certificates = apple.certificates.filter(cert => cert.serialNumber !== '5E0002');
  apple.before = () => {};
  await pass(9 * HOUR);
  for (const id of [anna, bert]) expect(Date.parse(db.getInstalledApp(id)!.expiresAt)).toBeGreaterThan(START + 300 * DAY);
});

it('one press too many does not end the replaced one, and the short profile is taken where it helps', async () => {
  await installWithReplaced(12, 36);
  const until = new Date(START + 36 * HOUR).toISOString();
  for (let i = 0; i < 4; i++) await new Press(db, account.id).count(async () => {});
  const press = (name: string, requireExpiryAfter?: string) => service.provision(apple.overNetwork(), account, 'phone-1', 'phone-1', `com.example.${name}`, name, undefined, [], { bundleIdStrategy: 'randomized', requireExpiryAfter, press: new Press(db, account.id) });
  expect((await press('new')).profile.expiresAt).toBe(until);
  await expect(press('other', until)).rejects.toMatchObject({ code: 'CERT_PAUSED' });
  expect(apple.asked('revoke')).toEqual([]);
  expect(db.listCertificatesInDoubt()).toEqual([]);
});

describe('an app that has just taken a short profile', () => {
  const until = START + 36 * HOUR;
  const endOf = (id: string) => Date.parse(db.getInstalledApp(id)!.expiresAt);

  it.each(['refused', 'no answer'] as const)('waits with the others, and nothing fails: %s', async (kind) => {
    // The third one would still last longer with such a profile, so it does not wait.
    const [anna, bert, cleo] = await installWithReplaced(12, 36, 20);
    started = [];
    never(kind, 'revoke');
    scheduler.start();
    await pass(MINUTE);
    expect(started).toEqual(['app0', 'app2']);
    const asked = apple.calls.length;
    await pass(28 * MINUTE);
    expect(started).toEqual(['app0', 'app2']);
    expect(apple.calls.filter(call => call !== 'listCertificates')).toHaveLength(apple.calls.slice(0, asked).filter(call => call !== 'listCertificates').length);
    expect(failures).toEqual([]);
    expect(webhooks).toEqual(['refresh.success app0', 'refresh.success app2']);
    for (const id of [anna, bert, cleo]) {
      expect(endOf(id)).toBe(until);
      expect(stateOf(id)).toMatchObject({ waitsFor: 'old-certificate', nextTryAt: new Date(START + 30 * MINUTE).toISOString(), lastError: null,
        nextStep: `An older certificate at Apple keeps this app from lasting longer. SideLink tries again at ${formatTime(START + 30 * MINUTE)}.` });
    }
    // Renew by hand follows the same time, asks Apple nothing, and says why.
    const before = apple.calls.length;
    expect(await press(anna)).toBe(`An older certificate at Apple keeps this app from lasting longer. SideLink tries again at ${formatTime(START + 30 * MINUTE)}.`);
    expect(apple.calls.slice(before).filter(call => /profile|revoke|submitCSR/i.test(call))).toEqual([]);

    // Then one of them tries again, and Apple gives nothing longer. That costs nobody anything, so nobody is alarmed.
    failures = [];
    await pass(3 * MINUTE);
    expect(started).toHaveLength(4);
    // Whether Apple refused to end the old one or did not answer, the reason is the old one.
    const silence = kind === 'no answer' ? ' SideLink could not end that one, because Apple gave no clear answer.' : '';
    expect(failures.map(({ error }) => error)).toEqual([`An older certificate at Apple keeps this app from lasting longer.${silence} Nothing was installed.`]);
    expect(webhooks).toEqual(['refresh.success app0', 'refresh.success app2']);
    for (const id of [anna, bert, cleo]) expect(stateOf(id)).toMatchObject({ waitsFor: 'old-certificate', nextTryAt: expect.any(String), lastError: null });
    const quiet = db.listInstalledApps().find(app => app.appName === failures[0].app)!;
    const job = { id: `job-${started.length}`, status: 'failed', error: failures[0].error, operation: 'refresh', accountId: account.id, installedAppId: quiet.id, deviceUdid: 'phone-1', updatedAt: new Date().toISOString(), createdAt: new Date().toISOString(), steps: [], currentStep: 'provision', revision: 1 } as unknown as InstallJob;
    // The desktop app has no notice for it, and Today no entry.
    expect(scheduler.isRepeatedFailure(job)).toBe(true);
    expect(today([job]).actions.map(action => action.id)).not.toContain('recent-failures');
    await pass(DAY - 33 * MINUTE);
    expect(rounded().every(hour => SHARED.some(allowed => Math.abs(hour - allowed) < 0.02))).toBe(true);
    expect(started.length).toBeLessThanOrEqual(3 + SHARED.length);
    expect(webhooks).toEqual(['refresh.success app0', 'refresh.success app2']);
  });

  it('tells every other failure, during the wait and after it', async () => {
    const DAMAGED = 'SideLink could not sign this app. Its program is damaged.';
    const [anna, bert] = await installWithReplaced(12, 36);
    never('refused', 'revoke');
    scheduler.start();
    await pass(MINUTE);
    broken.set('app0', DAMAGED);
    expect(await press(anna)).toBe(DAMAGED);
    const job = { id: `job-${started.length}`, status: 'failed', error: DAMAGED, operation: 'refresh', accountId: account.id, installedAppId: anna, deviceUdid: 'phone-1', updatedAt: new Date().toISOString(), createdAt: new Date().toISOString(), steps: [], currentStep: 'sign', revision: 1 } as unknown as InstallJob;
    const isTold = () => {
      expect(stateOf(anna)).toMatchObject({ lastError: DAMAGED, failureReason: DAMAGED });
      expect(webhooks.filter(event => event.startsWith('refresh.failed'))).toEqual(['refresh.failed app0']);
      expect(today([job]).actions.map(action => action.id)).toContain('recent-failures');
    };
    isTold();
    expect(scheduler.isRepeatedFailure(job)).toBe(false);
    // It says besides when SideLink goes on, and the other one has nothing to tell.
    expect(stateOf(anna).waitsFor).toBe('old-certificate');
    expect(stateOf(bert)).toMatchObject({ waitsFor: 'old-certificate', failureReason: null });
    await pass(HOUR);
    isTold();
    // Somebody has to sign in as well now. That is another matter, so the reason stays.
    db.updateAppleAccountStatus(account.id, 'session_expired');
    expect(stateOf(anna).waitsFor).toBe('sign-in');
    isTold();
  });

  it('goes on at once when the old one is gone, and so do the others', async () => {
    const ids = await installWithReplaced(12, 36);
    never('refused', 'revoke');
    scheduler.start();
    await pass(10 * MINUTE);
    apple.before = () => {};
    await pass(25 * MINUTE);
    expect(failures).toEqual([]);
    for (const id of ids) expect(endOf(id)).toBeGreaterThan(START + 300 * DAY);
  });

  it.each([
    ['its list stays empty, so it only counts as ended', (call: string, answer: any) => { if (call === 'listCertificates' && apple.asked('revoke').length > 0) answer.certificates = []; }, 0],
    ['its list is some minutes late, and then it is certain', () => {}, 4 * MINUTE],
  ] as const)('goes on some minutes later when Apple did end the old one and its answer was lost: %s', async (_name, shorten, lateMs) => {
    // It is signed with the new one already, so the end of the old one does not make it due.
    const [anna] = await installWithReplaced(12);
    apple.after = call => { if (call.startsWith('revoke')) throw new Error('connection lost'); };
    Object.assign(apple, { shorten, listsLateMs: lateMs });
    scheduler.start();
    await pass(2 * MINUTE);
    expect(endOf(anna)).toBe(until);
    expect(stateOf(anna).waitsFor).toBe('old-certificate');
    await pass(8 * MINUTE);
    expect(endOf(anna)).toBeGreaterThan(START + 300 * DAY);
    expect(failures).toEqual([]);
  });

  it('an old profile that Apple hands out again says nothing about the next one, so no shared wait begins', async () => {
    apple.profileDays = 20 / 24;
    const [anna] = await install(20);
    apple.certificates[0].expirationDate = new Date(START + 310 * DAY).toISOString();
    db.prepare('UPDATE certificates SET expires_at = ?').run(apple.certificates[0].expirationDate);
    Object.assign(apple, { profileDays: 365, ignoreProfileDeletes: 99 });
    // That it was made so short was only for this test.
    db.saveCertificateTries(account.id, 'TEAM', null);
    scheduler.start();
    await pass(MINUTE);
    expect(failures).toHaveLength(1);
    expect(db.getCertificateTries(account.id, 'TEAM')).toBeNull();
    expect(stateOf(anna).waitsFor).toBe('retry');
    apple.ignoreProfileDeletes = 0;
    await pass(15 * MINUTE);
    expect(endOf(anna)).toBeGreaterThan(START + 300 * DAY);
  });

  it('also when the older certificate is one of another tool, which SideLink never asks Apple to end', async () => {
    const [anna, bert] = await installWithReplaced(12, 36);
    apple.certificates = apple.certificates.filter(cert => cert.serialNumber !== '5E0002');
    apple.addCertificate('AC01', 1.5);
    db.markCertificateEndedAtApple(db.listCertificateOwnership(account.id).find(own => own.serialNumber === '5E0002')!.id);
    db.prepare('UPDATE installed_apps SET certificate_id = ?').run(db.getActiveCertificate(account.id, 'TEAM')!.id);
    await pass(MINUTE);
    started = [];
    const over = Date.parse(apple.certificates.find(cert => cert.serialNumber === 'AC01')!.expirationDate);
    // So that the regular check is not what finds it.
    scheduler.updateConfig({ checkIntervalMs: 7 * HOUR });
    scheduler.start();
    await pass(29 * MINUTE);
    expect(started).toEqual(['app0']);
    expect(failures).toEqual([]);
    expect(endOf(anna)).toBe(over);
    expect(stateOf(bert).waitsFor).toBe('old-certificate');
    expect(apple.asked('revoke')).toEqual([]);
    // It is over on its day, and nobody waits beyond that.
    await pass(over - Date.now() + 2 * MINUTE);
    for (const id of [anna, bert]) expect(endOf(id)).toBeGreaterThan(START + 300 * DAY);
  });

  it('one that finds long profiles again frees the others', async () => {
    const [anna, bert] = await installWithReplaced(12, 36);
    never('refused', 'revoke');
    scheduler.start();
    await pass(MINUTE);
    // Somebody ended it outside of SideLink, and then installs a new app.
    apple.certificates = apple.certificates.filter(cert => cert.serialNumber !== '5E0002');
    await provision('new');
    scheduler.appsChanged();
    await pass(MINUTE);
    for (const id of [anna, bert]) expect(endOf(id)).toBeGreaterThan(START + 300 * DAY);
  });

  it('a restart is no way around that wait', async () => {
    await installWithReplaced(12, 36);
    never('refused', 'revoke');
    scheduler.start();
    await pass(MINUTE);
    scheduler.stop();
    started = [];
    open();
    scheduler.start();
    await pass(20 * MINUTE);
    expect(started).toEqual([]);
  });
});

it('alarms nobody over an older certificate when no shared wait has begun either, and then the app counts its own wait', async () => {
  const KEPT = 'An older certificate at Apple keeps this app from lasting longer. Nothing was installed.';
  const [anna] = await install(12);
  broken.set('app0', KEPT);
  scheduler.start();
  await pass(10 * MINUTE);
  expect(started).toEqual(['app0']);
  // Nobody hears of it, and whoever looks at the app sees why and when.
  expect(webhooks).toEqual([]);
  expect(scheduler.isRepeatedFailure({ id: 'job-1', installedAppId: anna })).toBe(true);
  expect(stateOf(anna)).toMatchObject({ waitsFor: 'retry', nextTryAt: expect.any(String), failureReason: KEPT });
  broken.clear();
  await pass(10 * MINUTE);
  expect(db.getInstalledApp(anna)!.lastRefreshAt).toBeTruthy();
});

it('an app whose review is running says so, although the scheduler did not start that', async () => {
  const [anna] = await install(36);
  db.prepare('UPDATE installed_apps SET install_recipe_json = NULL').run();
  const review = (status: string) => {
    const at = new Date().toISOString();
    const job = { id: 'review', receiptAppName: 'app0', accountId: account.id, ipaId: 'app0', deviceUdid: 'phone-1', includeExtensions: false, operation: 'repair', installedAppId: anna, status, currentStep: null, error: null, steps: [], revision: 1, createdAt: at, updatedAt: at } as unknown as InstallJob;
    if (db.getJob('review')) db.updateJob(job); else db.createJob(job);
    return stateOf(anna);
  };
  expect(stateOf(anna)).toMatchObject({ refreshInProgress: false, nextStep: 'SideLink can renew it after you review its settings.' });
  for (const status of ['queued', 'running', 'waiting_2fa']) expect(review(status)).toMatchObject({ refreshInProgress: true, nextStep: 'A renewal has started. Follow it in Activity.' });
  expect(review('failed')).toMatchObject({ refreshInProgress: false, nextStep: 'SideLink can renew it after you review its settings.' });
});

describe('with no certificate at all', () => {
  async function without(apps: number): Promise<string[]> {
    const ids = await install(...Array(apps).fill(36));
    apple.certificates = [];
    apple.addCertificate('AC01', 300);
    apple.teams[0].memberships = [{ name: 'Apple Developer Program' }];
    db.markCertificateEndedAtApple(db.getActiveCertificate(account.id, 'TEAM')!.id);
    await pass(1);
    return ids;
  }

  it.each([1, 3, 10])('%i apps ask Apple together no more often than one', async (apps) => {
    await without(apps);
    scheduler.start();
    await pass(DAY - MINUTE);
    expect(rounded()).toEqual(SHARED);
  });

  // Game 50447. The certificate had reached its date, and with that the wait began anew. When Apple then removed it from its
  // list, the wait began anew once more. And Apple can go on listing it: then that happened with every try, all day long.
  it.each(['once', 'never'])('one that has reached its date is no new beginning again, when Apple takes it off the list %s', async (when) => {
    await install(1, 1, 1);
    apple.before = call => { if (call === 'submitCSR' && apple.certificates.length === 0) NO.refused(); };
    const [ended] = apple.certificates;
    const over = new Date(START - MINUTE).toISOString();
    ended.expirationDate = over;
    db.prepare('UPDATE certificates SET expires_at = ?').run(over);
    if (when === 'never') apple.after = call => { if (call.startsWith('revoke')) apple.certificates = [ended]; };
    scheduler.start();
    await pass(DAY - MINUTE);
    expect(rounded()).toEqual(SHARED);
  });

  it('one whose key SideLink can no longer read is asked to go no more often than that', async () => {
    await install(36, 36, 36);
    db.prepare("UPDATE certificates SET private_key_pem_enc = 'broken'").run();
    never('no answer', 'revoke');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    scheduler.start();
    await pass(DAY - MINUTE);
    expect(rounded()).toEqual(SHARED);
  });

  it('an unanswered end that empties the list is asked about again at once, and a list that shows it again keeps the count', async () => {
    const [anna, bert] = await install(36, 12);
    let isEmpty = false;
    apple.before = call => { if (call.startsWith('revoke')) { isEmpty = true; NO['no answer'](); } };
    apple.shorten = (call, answer) => { if (call === 'listCertificates' && isEmpty) answer.certificates = []; };
    scheduler.start();
    await pass(20 * MINUTE);
    // Five minutes later it counts as ended, and that is a new beginning.
    expect(rounded()).toEqual([0, 0.08]);
    isEmpty = false;
    apple.before = call => { if (call.startsWith('revoke')) NO['no answer'](); };
    await press(bert);
    expect(inUse()).toBe('5E0002');
    expect(db.getInstalledApp(bert)!.lastRefreshAt).toBeTruthy();
    expect(await press(anna)).toMatch(/SideLink asks Apple again at/);
    expect(tries).toHaveLength(2);
  });

  /** SideLink asks Apple to end its certificate, hears nothing, and Apple's list is empty. */
  function loseTheEnd(): { listAnother: () => void } {
    let isEmpty = false;
    apple.before = call => { if (call.startsWith('revoke')) { isEmpty = true; NO['no answer'](); } };
    apple.shorten = (call, answer) => { if (call === 'listCertificates' && isEmpty) answer.certificates = []; };
    return { listAnother: () => { isEmpty = false; apple.before = () => {}; apple.certificates = []; apple.addCertificate('AC01', 300); } };
  }

  it('an end that is assumed first and certain later is one new beginning, not two', async () => {
    await install(36, 36);
    apple.teams[0].memberships = [{ name: 'Apple Developer Program' }];
    const { listAnother } = loseTheEnd();
    scheduler.start();
    await pass(20 * MINUTE);
    expect(rounded()).toEqual([0, 0.08]);
    listAnother();
    await pass(4 * HOUR);
    expect(db.listCertificateOwnership(account.id)[0].endedAtApple).toBeTruthy();
    expect(rounded()).toEqual([0, 0.08, 0.58, 1.58, 3.58]);
  });

  it('an end that is certain before anything was asked again is still a new beginning', async () => {
    const [anna] = await install(36);
    const { listAnother } = loseTheEnd();
    expect(await press(anna)).toBeTruthy();
    const manager = new CertificateManager(db, apple.overNetwork(), logs);
    await pass(6 * MINUTE);
    await manager.settle(account.id, 'TEAM');
    listAnother();
    await manager.settle(account.id, 'TEAM');
    expect(db.listCertificateOwnership(account.id)[0].endedAtApple).toBeTruthy();
    scheduler.start();
    await pass(MINUTE);
    expect(rounded()).toEqual([0, 0.1]);
  });

  it('a press goes through, because there is nothing to replace, and makes no later wait longer', async () => {
    const [anna] = await without(2);
    scheduler.start();
    await pass(MINUTE);
    expect(stateOf(anna)).toMatchObject({ waitsFor: 'retry', nextTryAt: new Date(START + 1 + 30 * MINUTE).toISOString() });
    for (let times = 0; times < 5; times++) expect(await press(anna)).toMatch(/SideLink did not make/);
    expect(tries).toHaveLength(6);
    expect(db.getCertificateTries(account.id, 'TEAM')!.count).toBe(1);
    // The person made room, and every other app follows.
    apple.certificates = [];
    expect(await press(anna)).toBeNull();
    await pass(MINUTE);
    expect(db.listInstalledApps().every(app => app.certificateEndedAt === null)).toBe(true);
  });
});

describe('two devices at the same time', () => {
  const both = async (first: string | undefined, second: string | undefined) => Promise.allSettled([first, second].map(end =>
    new CertificateManager(db, apple.overNetwork(), logs).ensureCertificate(account.id, 'TEAM', end))).then(results => results.map(result => (result.status === 'fulfilled' ? result.value.serialNumber : (result.reason as { code: string }).code)));

  it('Apple refuses: the one that the certificate carries gets it, and Apple is asked once', async () => {
    await install(36);
    never('refused', 'revoke');
    const end = new Date(START + 36 * HOUR).toISOString();
    expect(await both(end, undefined)).toEqual(['CERT_SLOTS_FULL', '5E0002']);
    expect(apple.asked('revoke')).toHaveLength(1);
    expect(await both(end, end)).toEqual(['CERT_NOT_YET', 'CERT_NOT_YET']);
    expect(apple.asked('revoke')).toHaveLength(1);
  });

  it('Apple gives no answer: both stop, and Apple is asked once', async () => {
    await install(36);
    never('no answer', 'revoke');
    expect(await both(new Date(START + 36 * HOUR).toISOString(), undefined)).toEqual(['CERT_NOT_CHECKED', 'CERT_NOT_CHECKED']);
    expect(apple.asked('revoke')).toHaveLength(1);
  });

  it('with none in use they share the one answer', async () => {
    never('refused', 'submitCSR');
    expect(await both(undefined, undefined)).toEqual(['APPLE_DEVELOPER_API_ERROR', 'APPLE_DEVELOPER_API_ERROR']);
    expect(apple.asked('submitCSR')).toHaveLength(1);
  });

  it('the old one shortens both profiles: Apple is asked once to end it, and both get a longer one', async () => {
    const ids = await installWithReplaced(36, 36);
    await Promise.all(ids.map(id => scheduler.triggerRefresh(id)));
    await pass(1);
    expect(failures).toEqual([]);
    expect(apple.asked('revoke')).toHaveLength(1);
    for (const id of ids) expect(Date.parse(db.getInstalledApp(id)!.expiresAt)).toBeGreaterThan(START + 300 * DAY);
  });

  it('the other job has just ended the old one: this one has a short profile and gets a longer one', async () => {
    const [anna, bert] = await installWithReplaced(36, 36);
    const app = db.getInstalledApp(bert)!;
    // It has its second short profile, and the other job is done with everything before it goes on.
    const { retireReplaced } = CertificateManager.prototype;
    vi.spyOn(CertificateManager.prototype, 'retireReplaced').mockImplementationOnce(async function (this: CertificateManager, ...asked) {
      expect(await press(anna)).toBeNull();
      return retireReplaced.apply(this, asked);
    });
    const { profile } = await service.provision(apple.overNetwork(), account, app.deviceUdid, app.deviceUdid, app.originalBundleId!, app.appName, app.bundleId, [], { bundleIdStrategy: 'randomized', requireExpiryAfter: app.expiresAt });
    expect(Date.parse(profile.expiresAt)).toBeGreaterThan(START + 300 * DAY);
    expect(apple.asked('revoke')).toHaveLength(1);
  });
});

// What SideLink sends by itself, for three apps on two phones that cannot be renewed. Written out
// here, because too many requests are what makes Apple lock an account.
describe('a whole day in which one kind of request never works', () => {
  const most = (times: number[], within: number) => Math.max(0, ...times.map(from => times.filter(at => at >= from && at < from + within).length));
  /** In an hour and in a day. Certificates have one count for all apps, and the rest follows the pauses of each app. */
  const MOST = {
    registerDevice: [9, 21], createAppId: [9, 21], submitCSR: [2, 7], revoke: [2, 7], deleteProfile: [18, 42], profile: [9, 21],
  } as const;
  const kinds = Object.keys(MOST) as Array<keyof typeof MOST>;

  it.each(kinds.flatMap(what => (['refused', 'no answer'] as const).flatMap(kind => [false, true].map(isSet => [what, kind, isSet ? 'set again and again' : 'right', isSet] as const))))(
    '%s, %s, while the clock is %s', async (what, kind, _clock, isSet) => {
      await install(36, 30, 24);
      if (what === 'registerDevice') apple.devices = [];
      if (what === 'createAppId') apple.appIds = [];
      const sent: number[] = [];
      let set = 0;
      apple.before = (call) => { if (call.startsWith(what)) { sent.push(Date.now() - set); NO[kind](); } };
      scheduler.start();
      for (let minute = 0; minute < 24 * 60; minute += 10) {
        await pass(10 * MINUTE);
        if (!isSet || minute % 50 !== 0) continue;
        const by = (minute % 100 === 0 ? 1 : -1) * 26 * 60;
        setClock(by);
        set += by * MINUTE;
      }
      const [hour, day] = MOST[what];
      // Without an answer SideLink looks at the list and asks for the profile once more.
      const times = what === 'profile' && kind === 'no answer' ? 2 : 1;
      // With a clock that is a day ahead the certificate looks as if it had reached its date, and that is a new beginning.
      const more = isSet && (what === 'submitCSR' || what === 'revoke') ? 3 : 0;
      expect([most(sent, HOUR), sent.length]).toEqual([hour * times, day * times + more]);
    });
});
