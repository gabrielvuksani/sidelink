// What a job may still change at Apple, and what nobody may take away from it. The real
// Library, jobs, signer and database, with a made-up Apple and made-up phones.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CertificateManager } from '../src/server/apple';
import { Press } from '../src/server/apple/press';
import { expiryNotice } from '../src/desktop/expiry-notice';
import { createAppContext, type AppContext } from '../src/server/context';
import { awaitJobTerminal, cancelJob, isJobWaitingFor2FA, onPipelineUpdate, startInstallPipeline } from '../src/server/pipeline';
import { readDailyOperationsSnapshot } from '../src/server/services/daily-operations-service';
import { deactivateInstalledApp, deleteAppleAppId, getHealth, getInstallRepairInfo, reactivateInstalledApp, repairInstalledApp, replaceCertificate, syncAndListAppleAppIds } from '../src/server/services/shared-backend';
import { getPublicRefreshFailure, withSettled } from '../src/server/services/settled-failure';
import { projectHelperJob } from '../src/server/services/helper-job-projector';
import { Apple2FARequiredError, describeError, ProvisioningError } from '../src/server/utils/errors';
import { formatWhen } from '../src/shared/format-day';
import type { InstallJob } from '../src/shared/types';
import { writeApp } from './support/app-file';
import { createEncryptionProvider } from './support/encryption';
import { appleRefusal, FakeApple } from './support/fake-apple';
import { setClock } from './support/time';

const DAY_MINUTES = 24 * 60;
const TEAM = 'TEAM';

let root: string;
let ctx: AppContext;
let apple: FakeApple;
let accountId: string;
let phones: Map<string, { connection: string; paired: boolean }>;
let onPhone: string[];
/** What happens while the phone says what it has now. */
let atReadback: () => unknown;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-one-line-'));
  // The signer for Windows and Linux. It uses no keychain.
  vi.stubEnv('SIDELINK_SIGNING_STRATEGY', 'typescript');
  ctx = createAppContext({ dataDir: root, encryption: createEncryptionProvider('a made-up secret'), allowPhysicalDeviceIO: false });
  apple = new FakeApple();
  // Its only place is taken, so a new certificate costs another one.
  apple.slots = 1;
  apple.addCertificate('OTHER');
  onPhone = [];
  atReadback = () => {};
  phones = new Map(['phone-1', 'phone-2'].map(udid => [udid, { connection: 'online', paired: true }]));
  accountId = ctx.db.upsertAppleAccount({ appleId: 'owner@example.com', teamId: TEAM, teamName: 'Personal', accountType: 'free', status: 'active', passwordEncrypted: 'x', cookiesJson: '[]' });
  vi.spyOn(ctx.appleAccounts, 'refreshAuth').mockResolvedValue({} as any);
  vi.spyOn(ctx.appleAccounts, 'getDevClient').mockImplementation(async () => apple.client);
  vi.spyOn(ctx.devices, 'get').mockImplementation(udid => (phones.has(udid) ? { udid, name: udid, ...phones.get(udid) } as any : undefined));
  vi.spyOn(ctx.devices, 'list').mockImplementation(() => [...phones].map(([udid, phone]) => ({ udid, name: udid, ...phone })) as any);
  vi.spyOn(ctx.devices, 'installApp').mockImplementation(async udid => { onPhone.push(udid); });
  vi.spyOn(ctx.devices, 'uninstallApp').mockResolvedValue(undefined);
  vi.spyOn(ctx.devices, 'verifyInstalledApp').mockImplementation(async (deviceUdid, bundleId) => {
    await atReadback();
    return { deviceUdid, deviceName: deviceUdid, bundleId, bundleVersion: '7', bundleShortVersion: '1.2', profileValidated: true, verifiedAt: new Date().toISOString(), profileExpirySource: 'issued-profile' } as any;
  });
  vi.spyOn(ctx.devices, 'readInstalledProfiles').mockRejectedValue(new Error('not available'));
  vi.spyOn(ctx.scheduler as any, 'fireWebhook').mockResolvedValue(undefined);
});
afterEach(() => {
  ctx.shutdown();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

async function inLibrary(name = 'Trail'): Promise<string> {
  const file = path.join(root, `${name}.ipa`);
  writeApp(file, name, { CFBundleIdentifier: `com.example.${name.toLowerCase()}`, CFBundleShortVersionString: '1.2', CFBundleVersion: '7' });
  return (await ctx.ipas.processUpload(file, `${name}.ipa`)).id;
}
const start = (ipaId: string, deviceUdid = 'phone-1') => startInstallPipeline(ctx.pipelineDeps, { accountId, ipaId, deviceUdid });
const end = (job: InstallJob) => awaitJobTerminal(ctx.db, job.id);
const install = async (ipaId: string, deviceUdid?: string) => end(await start(ipaId, deviceUdid));
const apps = () => ctx.db.listInstalledApps();
const CHANGES = ['registerDevice', 'createAppId', 'submitCSR', 'revoke', 'profile', 'deleteProfile', 'deleteAppId'];
const isChange = (call: string) => CHANGES.some(change => call.startsWith(change));
const changes = () => apple.calls.filter(isChange);
const replace = () => replaceCertificate(ctx, { id: accountId, teamId: TEAM });
/** SideLink has had its certificates for an hour. Right after one was made, a list without it proves nothing. */
const makeOlder = () => { ctx.db.prepare('UPDATE certificates SET created_at = ?').run(new Date(Date.now() - 3_600_000).toISOString()); };

/** Everything a first install asks of Apple, in its order. */
const QUESTIONS = ['listDevices', 'registerDevice', 'listAppIds', 'createAppId', 'submitCSR', 'listCertificates', 'listTeams', 'revoke OTHER', 'submitCSR again', 'listCertificates again', 'profile'];

describe('a job that nobody wants any more', () => {
  it.each(QUESTIONS.map((question, at) => [question, at] as const))('cancelled during %s, it changes nothing after that', async (_question, at) => {
    const ipaId = await inLibrary();
    let job!: InstallJob;
    let before = -1;
    apple.before = () => { if (apple.calls.length === at + 1 && before < 0) { before = apple.calls.length; expect(cancelJob(ctx.db, job.id)).toBe(true); } };
    job = await start(ipaId);
    expect(await end(job)).toMatchObject({ status: 'failed', error: 'This was cancelled' });
    expect(before).toBe(at + 1);
    expect(apple.calls.slice(before).filter(isChange)).toEqual([]);
    expect(onPhone).toEqual([]);

    // Nothing is left in doubt, so the next install does not have to wait for an answer that was never asked for.
    apple.before = () => {};
    expect(await install(ipaId)).toMatchObject({ status: 'completed', error: null });
    expect(apple.asked('createAppId')).toHaveLength(1);
    expect(apple.asked('revoke')).toHaveLength(1);
  });

  it('cancelled when Apple ends the session in the middle, it does not sign in again', async () => {
    const ipaId = await inLibrary();
    let job!: InstallJob;
    apple.before = call => {
      if (call !== 'listAppIds') return;
      cancelJob(ctx.db, job.id);
      throw new ProvisioningError('APPLE_SESSION_EXPIRED', 'Your Apple session has expired.');
    };
    job = await start(ipaId);
    expect(await end(job)).toMatchObject({ status: 'failed', error: 'This was cancelled' });
    expect(vi.mocked(ctx.appleAccounts.getDevClient).mock.calls).toEqual([[accountId]]);
  });

  it('cancelled while Apple gives no answer about the profile, it does not ask for it again', async () => {
    vi.mocked(ctx.appleAccounts.getDevClient).mockImplementation(async () => apple.overNetwork());
    const ipaId = await inLibrary();
    let job!: InstallJob;
    apple.before = call => {
      if (!call.startsWith('profile')) return;
      cancelJob(ctx.db, job.id);
      throw new Error('connection lost');
    };
    job = await start(ipaId);
    expect(await end(job)).toMatchObject({ status: 'failed', error: 'This was cancelled' });
    expect(apple.asked('profile')).toHaveLength(1);
  });

  it('does not stop the one beside it, which waits for the same certificate', async () => {
    const ipaId = await inLibrary();
    let first!: InstallJob;
    let second: Promise<InstallJob> | undefined;
    apple.before = async call => {
      if (call !== 'submitCSR' || second) return;
      second = install(ipaId, 'phone-2');
      // Until it waits for the same answer.
      await new Promise(resolve => setTimeout(resolve, 200));
      cancelJob(ctx.db, first.id);
    };
    first = await start(ipaId);
    expect(await end(first)).toMatchObject({ status: 'failed', error: 'This was cancelled' });
    expect(await second).toMatchObject({ status: 'completed', error: null });
    expect(onPhone).toEqual(['phone-2']);
  });
});

// Game 30288. Apple had no room for the next certificate. Before SideLink could ask it to end the old one, the session
// was over. SideLink signed in again and began anew, and was stopped by the wait of half an hour that this very job had begun.
it('a job goes on where it was after a new sign-in, and its own question is no reason to wait', async () => {
  await install(await inLibrary());
  const [app] = apps();
  // The app lasts as long as the certificate, and both are about to end.
  const soon = new Date(Date.now() + 24 * 3_600_000).toISOString();
  const own = ctx.db.getActiveCertificate(accountId, TEAM)!;
  (ctx.db as any).db.prepare('UPDATE certificates SET expires_at = ?, created_at = ?').run(soon, new Date(Date.now() - 300 * 24 * 3_600_000).toISOString());
  (ctx.db as any).db.prepare('UPDATE installed_apps SET expires_at = ?').run(soon);
  apple.calls = [];
  let isOver = false;
  apple.before = call => {
    if (!call.startsWith('revoke') || isOver) return;
    isOver = true;
    throw new ProvisioningError('APPLE_SESSION_EXPIRED', 'Your Apple session has expired.');
  };
  const { job } = await ctx.scheduler.triggerRefresh(app.id);
  expect(await end(job)).toMatchObject({ status: 'completed', outcome: 'renewed' });
  expect(ctx.db.getActiveCertificate(accountId, TEAM)!.id).not.toBe(own.id);
  expect(Date.parse(apps()[0].expiresAt)).toBeGreaterThan(Date.parse(soon));
});

describe('a phone that is gone', () => {
  const GONE: Array<[string, () => void, RegExp]> = [
    ['is away', () => { phones.delete('phone-1'); }, /device is not connected/],
    ['is no longer paired', () => { phones.set('phone-1', { connection: 'unpaired', paired: false }); }, /not paired/],
  ];

  it.each(GONE)('costs nothing when it %s after the code', async (_name, leave, words) => {
    const ipaId = await inLibrary();
    vi.mocked(ctx.appleAccounts.refreshAuth).mockRejectedValueOnce(new Apple2FARequiredError('trustedDeviceSecondaryAuth'));
    const heard: Array<() => void> = [];
    vi.spyOn(ctx.appleAccounts, 'onChange').mockImplementation(listener => { heard.push(() => listener(accountId)); return () => {}; });
    const job = await start(ipaId);
    await vi.waitFor(() => expect(isJobWaitingFor2FA(job.id)).toBe(true), { timeout: 20_000 });
    leave();
    heard.forEach(tell => tell());
    expect(await end(job)).toMatchObject({ status: 'failed', error: expect.stringMatching(words) });
    expect(changes()).toEqual([]);
    expect(onPhone).toEqual([]);
  });

  it.each(GONE)('is not even signed in for when it %s before that', async (_name, leave) => {
    const ipaId = await inLibrary();
    const job = await startInstallPipeline({ ...ctx.pipelineDeps, devices: Object.assign(Object.create(ctx.devices), {
      // Seen at the first look, and gone at the next.
      get: (udid: string) => { const phone = ctx.devices.get(udid); leave(); return phone; },
    }) }, { accountId, ipaId, deviceUdid: 'phone-1' });
    // The look for the phone stands before the sign-in, so nobody looks for the reason there.
    expect(await end(job)).toMatchObject({ status: 'failed', currentStep: 'validate' });
    expect(ctx.appleAccounts.refreshAuth).not.toHaveBeenCalled();
    expect(apple.calls).toEqual([]);
  });

  it.each(QUESTIONS.map((question, at) => [question, at] as const))('costs nothing more when it leaves during %s', async (_question, at) => {
    const ipaId = await inLibrary();
    apple.before = () => { if (apple.calls.length === at + 1) phones.delete('phone-1'); };
    expect(await install(ipaId)).toMatchObject({ status: 'failed', error: expect.stringMatching(/device is not connected/) });
    expect(apple.calls.slice(at + 1).filter(isChange)).toEqual([]);
    expect(onPhone).toEqual([]);
  });
});

describe('what a running job uses', () => {
  it('its certificate is not replaced, and whoever pressed hears why', async () => {
    const ipaId = await inLibrary();
    let answer: unknown;
    atReadback = async () => { answer = await replace().catch((error: unknown) => error); };
    expect(await install(ipaId)).toMatchObject({ status: 'completed', outcome: 'installed' });
    expect(answer).toMatchObject({ code: 'CERTIFICATE_IN_USE', statusCode: 409, message: expect.stringContaining('installing Trail') });
    expect(apps()[0].certificateEndedAt).toBeNull();
    expect(apple.asked('revoke')).toEqual(['revoke OTHER']);
    // When it is done, Replace works as before.
    atReadback = () => {};
    expect(await replace()).toMatchObject({ revokedCount: 1 });
  });

  it('its certificate does not make room for the next one', async () => {
    const [trail, lake] = [await inLibrary(), await inLibrary('Lake')];
    await install(trail);
    const inUse = ctx.db.getActiveCertificate(accountId, TEAM)!;
    let second: InstallJob | undefined;
    let hasBegun = false;
    atReadback = async () => {
      if (hasBegun) return;
      hasBegun = true;
      // It ends in a week now, so the next job asks for another one first, and Apple has one place.
      const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
      ctx.db.prepare('UPDATE certificates SET expires_at = ?, created_at = ?').run(inDays(7), inDays(-358));
      second = await install(lake, 'phone-2');
    };
    apple.calls = [];
    expect(await install(trail)).toMatchObject({ status: 'completed' });
    expect(apple.asked('submitCSR')).toHaveLength(1);
    expect(apple.asked('revoke')).toEqual([]);
    expect(second).toMatchObject({ status: 'completed' });
    expect(apps().map(app => [app.certificateId, app.certificateEndedAt])).toEqual([[inUse.id, null], [inUse.id, null]]);
  });

  it('an App ID that is deleted while its list is read does not come back', async () => {
    await install(await inLibrary());
    const { id } = apps()[0];
    await deactivateInstalledApp(ctx, id);
    const [appId] = ctx.db.listAppIds(accountId, TEAM);
    let deleted: Promise<unknown> | undefined;
    const { listAppIds } = apple.client;
    apple.client.listAppIds = async team => {
      const listed = await listAppIds(team);
      deleted = deleteAppleAppId(ctx, appId.id);
      await new Promise(resolve => setTimeout(resolve, 50));
      return listed;
    };
    await syncAndListAppleAppIds(ctx, { sync: true, signIn: true });
    expect(await deleted).toBe(true);
    expect(ctx.db.listAppIds(accountId, TEAM)).toEqual([]);
  });

  it('its App ID is not deleted, from the moment it is chosen, and no page offers that', async () => {
    const ipaId = await inLibrary();
    const answers: unknown[] = [];
    const usedBy: unknown[] = [];
    const tryToDelete = async () => {
      const [appId] = (await syncAndListAppleAppIds(ctx, { sync: false, signIn: false })).appIds;
      usedBy.push(appId.usedBy);
      answers.push(await deleteAppleAppId(ctx, appId.id).catch((error: unknown) => error));
    };
    atReadback = tryToDelete;
    // Between two sign-ins nothing is asked, and the App ID is there already.
    let asked = false;
    vi.spyOn(ctx.appleAccounts, 'withDevClient').mockImplementation(async (_id, work) => {
      if (asked) return work(apple.client);
      asked = true;
      apple.before = call => { if (call === 'submitCSR') throw Object.assign(new Error('over'), { stop: true }); };
      await expect(work(apple.client)).rejects.toThrow();
      apple.before = () => {};
      ctx.db.deleteCertificateRequest(accountId, TEAM);
      await tryToDelete();
      return work(apple.client);
    });
    expect(await install(ipaId)).toMatchObject({ status: 'completed' });
    expect(usedBy).toEqual(['Trail', 'Trail']);
    for (const answer of answers) expect(answer).toMatchObject({ code: 'APP_ID_IN_USE', statusCode: 409 });
    expect(apple.asked('deleteAppId')).toEqual([]);
    expect(apple.asked('createAppId')).toHaveLength(1);
    expect(ctx.db.getProfile(apps()[0].profileId)).not.toBeNull();
  });

  it('is free again when the job has failed', async () => {
    const ipaId = await inLibrary();
    vi.mocked(ctx.devices.installApp).mockRejectedValueOnce(new Error('The phone is full'));
    expect(await install(ipaId)).toMatchObject({ status: 'failed' });
    const [appId] = ctx.db.listAppIds(accountId, TEAM);
    await vi.waitFor(async () => expect(await replace()).toMatchObject({ revokedCount: 1 }), { timeout: 20_000 });
    expect(await deleteAppleAppId(ctx, appId.id)).toBe(true);
  });
});

describe('a signature that ends while the phone installs', () => {
  const ON_PHONE = /^The app is on the device, but .* may not open/;

  it.each<[string, () => unknown]>([
    ['another tool ended the certificate', async () => {
      apple.certificates = [];
      apple.addCertificate('THEIRS');
      makeOlder();
      await new CertificateManager(ctx.db, apple.client, ctx.logs).check(ctx.db.getActiveCertificate(accountId, TEAM)!);
    }],
    ['eight days have passed', () => { vi.setSystemTime(Date.now() + 8 * 86_400_000); }],
  ])('is not called done: %s', async (_name, happens) => {
    const ipaId = await inLibrary();
    atReadback = happens;
    expect(await install(ipaId)).toMatchObject({ status: 'failed', outcome: null, currentStep: 'register', error: expect.stringMatching(ON_PHONE) });
    // The phone has it, so SideLink knows about it and says that it is due.
    expect(apps()).toHaveLength(1);
    expect(ctx.scheduler.getAutoRefreshStates()[0]).toMatchObject({ isDue: true });
  });

  it('is not put on the phone when it has ended before that', async () => {
    const ipaId = await inLibrary();
    const save = ctx.db.updateJob.bind(ctx.db);
    let isLate = false;
    vi.spyOn(ctx.db, 'updateJob').mockImplementation(job => {
      if (job.currentStep === 'install' && !isLate) { isLate = true; vi.setSystemTime(Date.now() + 8 * 86_400_000); }
      save(job);
    });
    expect(await install(ipaId)).toMatchObject({ status: 'failed', currentStep: 'install', error: expect.stringContaining('Nothing was installed') });
    expect(onPhone).toEqual([]);
    expect(apps()).toEqual([]);
  });
});

describe('two at the same time', () => {
  it('two phones get one App ID and one profile between them', async () => {
    const ipaId = await inLibrary();
    // Nothing is made until the second one has looked as well, or has had time to and was made to wait.
    let isHeld = false;
    apple.before = async call => {
      if (!call.startsWith('createAppId') || isHeld) return;
      isHeld = true;
      await vi.waitFor(() => expect(ctx.db.listJobs({ status: 'running' }).map(job => job.currentStep)).toEqual(['provision', 'provision']), { timeout: 5_000 });
      for (let waited = 0; apple.asked('listAppIds').length < 2 && waited < 300; waited += 10) await new Promise(resolve => setTimeout(resolve, 10));
    };
    // With this choice every phone gets the same App ID.
    const jobs = await Promise.all(['phone-1', 'phone-2'].map(deviceUdid => startInstallPipeline(ctx.pipelineDeps, { accountId, ipaId, deviceUdid, bundleIdStrategy: 'deterministic' })));
    const ended = await Promise.all(jobs.map(end));
    expect(apple.asked('createAppId')).toHaveLength(1);
    for (const job of ended) expect(job).toMatchObject({ status: 'completed', error: null });
    expect(apple.asked('profile')).toHaveLength(1);
    expect(apple.asked('deleteProfile')).toEqual([]);
    expect(new Set(apps().map(app => app.profileId)).size).toBe(1);
    expect(onPhone.sort()).toEqual(['phone-1', 'phone-2']);
  });

  it('Replace, pressed twice, ends one certificate and makes one', async () => {
    await install(await inLibrary());
    apple.calls = [];
    const [one, two] = await Promise.all([replace(), replace()]);
    expect(one.certificate.id).toBe(two.certificate.id);
    expect(apple.asked('revoke')).toHaveLength(1);
    expect(apple.asked('submitCSR')).toHaveLength(1);
  });

  it('Reactivate, pressed twice, puts the app on the phone once', async () => {
    await install(await inLibrary());
    const { id } = apps()[0];
    await deactivateInstalledApp(ctx, id);
    onPhone = [];
    const answers = await Promise.all(['first', 'second'].map(key => reactivateInstalledApp(ctx, id, key)));
    const jobs = await Promise.all(answers.map(answer => end((answer as { job: InstallJob }).job)));
    expect(jobs.map(job => [job.status, job.outcome, job.outcomeReason])).toEqual([['completed', 'reactivated', null], ['completed', 'not_needed', 'active']]);
    expect(onPhone).toEqual(['phone-1']);
    // And once more when it is active already.
    const later = await reactivateInstalledApp(ctx, id, 'third') as { job: InstallJob };
    expect(await end(later.job)).toMatchObject({ outcome: 'not_needed', outcomeReason: 'active' });
    expect(onPhone).toEqual(['phone-1']);
  });
});

describe('one press too many for a new certificate', () => {
  const PAUSED = /^SideLink has asked Apple for a new certificate with this account several times\. You can try again after (.+?)\. The pause keeps Apple from getting too many requests\.$/;
  const pass = (minutes: number) => vi.setSystemTime(Date.now() + minutes * 60_000);
  const press = () => replace().then(() => 'replaced', (error: { code: string }) => error.code);
  const count = () => (ctx.db.prepare('SELECT COUNT(*) AS n FROM certificate_presses').get() as { n: number }).n;
  /** Everything SideLink noted about what it asked Apple to change. */
  const notes = () => ['certificates', 'certificate_requests', 'certificate_tries'].map(table => ctx.db.prepare(`SELECT * FROM ${table}`).all());
  const refuse = () => { apple.before = call => { if (call === 'submitCSR') throw appleRefusal(1234, 'Not now'); }; };
  beforeEach(() => { vi.setSystemTime(new Date('2026-06-01T08:00:00.000Z')); });

  it('Replace works four times in an hour and six in a day, and then it says when it works again', async () => {
    const answers: string[] = [];
    for (const wait of [0, 1, 1, 1, 1, 55, 1, 1, 1, 22 * 60 + 57, 1]) { pass(wait); answers.push(await press()); }
    expect(answers).toEqual(['replaced', 'replaced', 'replaced', 'replaced', 'CERT_PAUSED', 'CERT_PAUSED', 'replaced', 'replaced', 'CERT_PAUSED', 'CERT_PAUSED', 'replaced']);
    // The first press ended the one of another tool, and every other one what the press before it made.
    expect(apple.asked('revoke')).toHaveLength(7);
    const error = await replace().catch((failure: unknown) => failure);
    expect(error).toMatchObject({ statusCode: 429 });
    expect(PAUSED.exec(describeError(error))?.[1]).toBe(formatWhen(Date.parse('2026-06-02T08:01:00.000Z')));
  });

  it('asks Apple nothing, and leaves nothing in doubt', async () => {
    for (let i = 0; i < 4; i++) await press();
    const before = notes();
    apple.calls = [];
    expect(await press()).toBe('CERT_PAUSED');
    expect(changes()).toEqual([]);
    expect(notes()).toEqual(before);
    // So the certificate goes on working for installs, and those cost no press.
    for (const name of ['Trail', 'Lake']) expect(await install(await inLibrary(name))).toMatchObject({ status: 'completed' });
    expect([changes().filter(call => /submitCSR|revoke/.test(call)), count()]).toEqual([[], 4]);
  });

  it('Install counts when there is no certificate that works, and the job says when it works again', async () => {
    const ipaId = await inLibrary();
    refuse();
    for (let i = 0; i < 4; i++) expect((await install(ipaId)).error).toMatch(/Not now/);
    apple.calls = [];
    const job = await install(ipaId);
    expect(job).toMatchObject({ status: 'failed', currentStep: 'provision', error: expect.stringMatching(PAUSED) });
    expect(changes()).toEqual([]);
    expect(projectHelperJob(ctx, job).detail).toMatch(/You can try again after \d/);
    // Who presses too often does not have to sign in, and nobody is told that. The pause for signing in is known by these words.
    expect(getPublicRefreshFailure(job.error!)).toMatchObject({ code: 'refresh_pipeline_failed' });
    expect(job.error).not.toMatch(/ is possible at /);
    apple.before = () => {};
    pass(60);
    expect(await install(ipaId)).toMatchObject({ status: 'completed' });
  });

  it('a renewal by SideLink itself needs no press and uses none, and a press for the same app does', async () => {
    await install(await inLibrary());
    for (let i = 0; i < 3; i++) await press();
    expect(await press()).toBe('CERT_PAUSED');
    await new CertificateManager(ctx.db, apple.client, ctx.logs).look(accountId, TEAM);
    // Another tool ended it, so the app is due and needs the next one.
    apple.certificates = [];
    apple.addCertificate('THEIRS');
    makeOlder();
    await new CertificateManager(ctx.db, apple.client, ctx.logs).look(accountId, TEAM);
    const { id } = apps()[0];
    const pressed = await ctx.scheduler.triggerRefresh(id);
    expect((await end(pressed.job)).error).toMatch(PAUSED);
    await vi.waitFor(() => expect(ctx.scheduler.getSnapshot().pendingRefreshCount).toBe(0), { timeout: 20_000 });
    // Only SideLink can try it again so soon, and no page promises more.
    expect(ctx.scheduler.getAutoRefreshStates()[0]).toMatchObject({ waitsFor: 'retry', nextStep: expect.stringMatching(/^SideLink tries again at [\d:]+\s[AP]M\.$/) });
    expect((await readDailyOperationsSnapshot(ctx)).actions.find(action => action.id === 'certificate-ended')!.detail).toMatch(/SideLink tries again at [\d:]+\s[AP]M\.$/);
    (ctx.scheduler as any).forgetFailure(id);
    ctx.scheduler.start();
    await vi.waitFor(() => expect(apps()[0].certificateEndedAt).toBeNull(), { timeout: 20_000 });
    await vi.waitFor(() => expect(ctx.db.listJobs({ status: 'completed' }).map(job => job.outcome)).toContain('renewed'), { timeout: 20_000 });
    expect(count()).toBe(4);
  });

  it('does not fail the renewal beside it that SideLink started itself', async () => {
    for (let i = 0; i < 4; i++) await press();
    ctx.db.prepare('DELETE FROM certificates').run();
    const manager = (isPress: boolean) => new CertificateManager(ctx.db, apple.client, ctx.logs, undefined, isPress ? new Press(ctx.db, accountId) : undefined);
    const [pressed, byItself] = await Promise.allSettled([manager(true).ensureCertificate(accountId, TEAM), manager(false).ensureCertificate(accountId, TEAM)]);
    expect(pressed).toMatchObject({ status: 'rejected', reason: { code: 'CERT_PAUSED' } });
    expect(byItself).toMatchObject({ status: 'fulfilled' });
  });

  it('counts once, however often the sign-in ends in between, and not at all when Apple heard nothing', async () => {
    const ipaId = await inLibrary();
    const isOver = () => { throw new ProvisioningError('APPLE_SESSION_EXPIRED', 'Your Apple session has expired.'); };
    apple.before = call => { if (call === 'submitCSR' || call.startsWith('revoke')) isOver(); };
    expect(await install(ipaId)).toMatchObject({ status: 'failed' });
    expect(apple.asked('submitCSR')).toHaveLength(2);
    expect(count()).toBe(0);
    // Now it ends after Apple has given up another certificate, and after it has made one.
    for (const lastHeard of ['revoke', 'submitCSR']) {
      let isHeard = false;
      apple.before = call => { if (isHeard && call !== 'listTeams') { isHeard = false; isOver(); } };
      apple.after = call => { if (call.startsWith(lastHeard)) { apple.after = () => {}; isHeard = true; } };
      expect(await install(ipaId)).toMatchObject({ status: 'completed' });
      expect(await press()).toBe('replaced');
    }
    expect(count()).toBe(3);
  });

  it('counts for the Apple Account, also when somebody removes it and adds it again', async () => {
    for (let i = 0; i < 4; i++) await press();
    ctx.db.deleteAppleAccount(accountId);
    accountId = ctx.db.upsertAppleAccount({ appleId: 'Owner@Example.com ', teamId: TEAM, teamName: 'Personal', accountType: 'free', status: 'active', passwordEncrypted: 'x', cookiesJson: '[]' });
    expect(await press()).toBe('CERT_PAUSED');
    expect(JSON.stringify(ctx.db.prepare('SELECT * FROM certificate_presses').all())).not.toMatch(/owner@/i);
    accountId = ctx.db.upsertAppleAccount({ appleId: 'other@example.com', teamId: TEAM, teamName: 'Personal', accountType: 'free', status: 'active', passwordEncrypted: 'x', cookiesJson: '[]' });
    expect(await press()).toBe('replaced');
  });

  it.each(['the press', 'anything'])('asks Apple nothing when it cannot save %s', async (what) => {
    await press();
    const before = notes();
    apple.calls = [];
    const full = Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' });
    const spy = what === 'the press' ? vi.spyOn(ctx.db, 'addCertificatePress').mockImplementation(() => { throw full; }) : null;
    if (!spy) ctx.db.prepare('PRAGMA query_only = ON').run();
    const error = await replace().catch((failure: unknown) => failure);
    expect(error).toMatchObject({ code: 'CANNOT_SAVE', statusCode: 507 });
    expect(changes()).toEqual([]);
    spy?.mockRestore();
    if (!spy) ctx.db.prepare('PRAGMA query_only = OFF').run();
    expect([notes(), count()]).toEqual([before, 1]);
    expect(await press()).toBe('replaced');
  });
});

describe('a renewal that fails', () => {
  const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  const tries = () => vi.mocked(ctx.appleAccounts.refreshAuth).mock.calls.length;

  it.each<[string, () => void]>([
    // SideLink was off when the clock was put right.
    ['the last success lies in the future', () => { ctx.db.prepare('UPDATE installed_apps SET last_refresh_at = ?').run(new Date(Date.now() + 3_600_000).toISOString()); }],
    ['the clock is set back by an hour', () => { ctx.db.prepare('UPDATE installed_apps SET last_refresh_at = ?').run(new Date().toISOString()); setClock(-60); }],
    ['the clock is set back by some seconds', () => { ctx.db.prepare('UPDATE installed_apps SET last_refresh_at = ?').run(new Date().toISOString()); setClock(-0.5); }],
  ])('waits before the next try, and says what went wrong, although %s', async (_name, happens) => {
    vi.setSystemTime(Date.now());
    await install(await inLibrary());
    ctx.db.prepare('UPDATE installed_apps SET expires_at = ?').run(new Date(Date.now() + 86_400_000).toISOString());
    happens();
    vi.mocked(ctx.appleAccounts.refreshAuth).mockReset().mockRejectedValue(new Error('made-up fault'));
    ctx.scheduler.start();
    await vi.waitFor(() => expect(ctx.db.listJobs({ status: 'failed' })).not.toEqual([]), { timeout: 20_000 });
    await sleep(600);
    expect(tries()).toBe(1);
    expect(ctx.scheduler.getAutoRefreshStates()[0]).toMatchObject({ waitsFor: 'retry', lastError: 'made-up fault' });
    expect(withSettled(ctx.db, ctx.db.listJobs({ status: 'failed' })[0]).isSettled).toBe(false);
  });
});

it('whoever opens the page during a renewal hears that it has ended', async () => {
  await install(await inLibrary());
  const seen: string[] = [];
  let stop = () => {};
  const { job } = await ctx.scheduler.triggerRefresh(apps()[0].id, null, { renewEarly: true });
  atReadback = () => { stop = onPipelineUpdate(({ status }) => { seen.push(status); }); };
  await vi.waitFor(() => expect(ctx.db.getJob(job.id)!.status).toBe('completed'), { timeout: 20_000 });
  stop();
  expect(seen.at(-1)).toBe('completed');
});

describe('an end date that nobody can read', () => {
  it.each(['invalid', ''])('needs a review, says so once and is the same for everybody: "%s"', async (expiresAt) => {
    await install(await inLibrary());
    const { id } = apps()[0];
    ctx.db.prepare('UPDATE installed_apps SET expires_at = ?').run(expiresAt);
    apple.calls = [];
    ctx.scheduler.start();
    for (let i = 0; i < 3; i++) ctx.scheduler.appsChanged();
    expect(apps()[0].renewalRepairRequired).toBe(true);
    expect(ctx.scheduler.getAutoRefreshStates()[0]).toMatchObject({ isDue: true, isExpired: false, needsRefresh: false, msUntilExpiry: 0, nextStep: 'SideLink can renew it after you review its settings.' });
    expect(vi.mocked((ctx.scheduler as any).fireWebhook).mock.calls).toEqual([['refresh.failed', expect.objectContaining({ appName: 'Trail', errorCode: 'review_required' })]]);
    expect((await getInstallRepairInfo(ctx, id)).repairRequired).toBe(true);
    expect(getHealth(apps()[0])).toBe('critical');
    expect(expiryNotice(apps()[0], Date.now(), 48 * 3_600_000)).toEqual({ title: 'App will not renew', body: 'Trail may stop working at any time. Open SideLink and review its settings.' });
    expect((await readDailyOperationsSnapshot(ctx)).actions.find(action => action.id === 'renewal-repair')).toMatchObject({ tone: 'critical', detail: expect.stringContaining('Its expiry date is unknown.') });
    expect(apple.calls).toEqual([]);

    // The review puts it right.
    const { artifact } = await getInstallRepairInfo(ctx, id);
    const review = await repairInstalledApp(ctx, id, { includeExtensions: false, artifactSha256: artifact!.sha256 });
    expect(await end(review)).toMatchObject({ status: 'completed', outcome: 'renewed' });
    expect(apps()[0].renewalRepairRequired).toBe(false);
  });
});

it('the clock that somebody sets eight days ahead counts as well', async () => {
  const ipaId = await inLibrary();
  vi.setSystemTime(Date.now());
  atReadback = () => setClock(8 * DAY_MINUTES);
  expect(await install(ipaId)).toMatchObject({ status: 'failed', currentStep: 'register' });
});
