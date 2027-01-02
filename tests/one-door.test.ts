// Work that nobody pressed: SideLink's own checks, a retry and a phone in the background. All of it goes
// through one door. The real server, scheduler, jobs, signer and database, and the real look for phones,
// with a made-up Apple and made-up phones.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceLook } from '../src/server/adapters/device-adapter';

const phone = vi.hoisted(() => ({ look: vi.fn(), installApp: vi.fn(), verifyInstalledApp: vi.fn() }));
vi.mock('../src/server/adapters/device-adapter', () => ({
  listAllDevices: phone.look, installApp: phone.installApp, verifyInstalledApp: phone.verifyInstalledApp,
  listInstalledProfiles: async () => { throw new Error('not available'); }, ensurePmd3Available: async () => {}, pairDevice: async () => {}, uninstallApp: async () => {}, listInstalledApps: async () => [],
}));

import { createApp } from '../src/server/app';
import { forgetCodeRequests, openCodeRequest, savedAppleIdKey } from '../src/server/apple/code-request';
import { createAppContext, type AppContext } from '../src/server/context';
import { awaitJobTerminal, cancelJob } from '../src/server/pipeline';
import { readDailyOperationsSnapshot } from '../src/server/services/daily-operations-service';
import { consumePairingCode, createPairingCode } from '../src/server/services/helper-pairing-service';
import { getPublicRefreshFailure } from '../src/server/services/settled-failure';
import { replaceCertificate, startValidatedInstall } from '../src/server/services/shared-backend';
import { Apple2FARequiredError, ProvisioningError } from '../src/server/utils/errors';
import type { InstallJob } from '../src/shared/types';
import { writeApp } from './support/app-file';
import { createEncryptionProvider } from './support/encryption';
import { FakeApple } from './support/fake-apple';
import { localRequest } from './support/local-request';
import { reuseKeys } from './support/quick-keys';
import { noteSignIn, saveSession } from './support/sign-ins';

reuseKeys();

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const TEAM = 'TEAM';
const OWNER = 'owner@example.com';

let root: string;
let ctx: AppContext;
let apple: FakeApple;
let accountId: string;
let request: Awaited<ReturnType<typeof localRequest>>;
let token: string;
/** The phones on a cable, or null while the program that lists them gives no answer. */
let onCable: string[] | null;
/** How often SideLink signed in, or checked that it still is. */
let signIns: number;

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-one-door-'));
  vi.stubEnv('SIDELINK_SIGNING_STRATEGY', 'typescript');
  vi.useFakeTimers({ toFake: ['Date'] });
  ctx = createAppContext({ dataDir: root, encryption: createEncryptionProvider('a made-up secret') });
  apple = new FakeApple();
  accountId = ctx.db.upsertAppleAccount({ appleId: OWNER, teamId: TEAM, teamName: 'Personal', accountType: 'free', status: 'active', passwordEncrypted: 'x', cookiesJson: '[]' });
  signIns = 0;
  vi.spyOn(ctx.appleAccounts, 'refreshAuth').mockImplementation(async () => { signIns++; return {} as any; });
  vi.spyOn(ctx.appleAccounts, 'getDevClient').mockImplementation(async () => { signIns++; return apple.client; });
  vi.spyOn(ctx.appleAccounts, 'withSavedSession').mockImplementation(async (_id, work) => work(apple.client));
  vi.spyOn(ctx.scheduler as any, 'fireWebhook').mockResolvedValue(undefined);
  onCable = ['phone-1', 'phone-2'];
  phone.look.mockReset().mockImplementation(async (): Promise<DeviceLook> => (onCable === null
    ? { devices: [], unanswered: [{ way: 'usbmux', reason: 'usbmux is silent' }] }
    : { devices: onCable.map(udid => ({ udid, name: udid, model: 'iPhone', productType: 'iPhone15,2', iosVersion: '18.0', connection: 'online', transport: 'usb', wifiAddress: null, paired: true })), unanswered: [] }));
  phone.installApp.mockReset().mockResolvedValue(undefined);
  phone.verifyInstalledApp.mockReset().mockImplementation(async (_route: unknown, bundleId: string) => ({ bundleId, bundleVersion: '7', bundleShortVersion: '1.2', profileValidated: true }));
  request = await localRequest(createApp(ctx));
  token = consumePairingCode(ctx, createPairingCode(ctx).code)!.token;
  await look();
});
afterEach(() => {
  forgetCodeRequests(OWNER);
  ctx.shutdown();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

const look = () => ctx.devices.refresh().catch(() => []);
const pass = (ms: number) => { vi.setSystemTime(Date.now() + ms); };
const CHANGES = /^(registerDevice|createAppId|submitCSR|revoke|profile|deleteProfile|deleteAppId)/;
const jobs = () => ctx.db.listJobs({}, -1);
const end = (job: Pick<InstallJob, 'id'>) => awaitJobTerminal(ctx.db, job.id);
const stateOf = (id: string) => ctx.scheduler.getAutoRefreshStates().find(state => state.installedAppId === id)!;
const presses = () => (ctx.db.prepare('SELECT COUNT(*) AS count FROM certificate_presses').get() as { count: number }).count;
/** A regular check of the scheduler. What it starts shows in the jobs at once. */
const check = async () => { (ctx.scheduler as any).tick(); await new Promise(resolve => setTimeout(resolve, 20)); };
/** Until every renewal has ended and the scheduler knows it. */
const settle = async () => { await vi.waitFor(() => expect(ctx.scheduler.getSnapshot().pendingRefreshCount).toBe(0), { timeout: 20_000 }); };

/** An app on a phone, signed by the made-up Apple. Its ID. */
async function install(name = 'Trail', deviceUdid = 'phone-1'): Promise<string> {
  const ipaId = await inLibrary(name);
  const started = await startValidatedInstall(ctx, { ipaId, accountId, deviceUdid });
  if (started.kind !== 'ok') throw new Error(started.kind);
  const job = await end(started.job);
  expect(job).toMatchObject({ status: 'completed', error: null });
  // The scheduler hears of the new app right after the end of the job. The clock of a test may only jump after that.
  await new Promise(resolve => setImmediate(resolve));
  return ctx.db.listInstalledApps().find(app => app.appName === name)!.id;
}
async function inLibrary(name: string): Promise<string> {
  const file = path.join(root, `${name}.ipa`);
  writeApp(file, name, { CFBundleIdentifier: `com.example.${name.toLowerCase()}`, CFBundleShortVersionString: '1.2', CFBundleVersion: '7' });
  return (await ctx.ipas.processUpload(file, `${name}.ipa`)).id;
}
/** Six days later it is due. SideLink looked for phones just now, and nothing has started yet. */
async function becomeDue(): Promise<void> {
  pass(6 * DAY);
  await look();
  apple.calls = [];
  signIns = 0;
}

/** What the phone sends when iOS lets it run in the background. */
const fromPhone = (installId: string, key: string, inBackground = true) => request.post('/api/helper/refresh')
  .set({ 'x-sidelink-helper-token': token, 'Idempotency-Key': key }).send({ installId, ...(inBackground ? { inBackground } : {}) });

describe('a phone that was last seen before SideLink could not look any more', () => {
  it('is still shown, and for 24 hours nothing is asked of Apple for it. It goes on with the first look that finds it', async () => {
    const id = await install();
    ctx.scheduler.start();
    await becomeDue();
    onCable = null;
    for (let i = 0; i < 3; i++) {
      await look();
      await check();
      expect((await request.get('/api/helper/devices').set('x-sidelink-helper-token', token)).body.data).toContainEqual(expect.objectContaining({ id: 'phone-1' }));
      expect(stateOf(id)).toMatchObject({ waitsFor: 'phone', nextStep: 'SideLink renews it as soon as the device is back in reach.' });
      pass(8 * HOUR);
    }
    expect([apple.calls, signIns, jobs().length]).toEqual([[], 0, 1]);

    onCable = ['phone-1'];
    await look();
    await settle();
    expect(jobs()[0]).toMatchObject({ operation: 'refresh', status: 'completed', outcome: 'renewed' });
  });

  it('is not the other phone that the same way finds now', async () => {
    const id = await install();
    ctx.scheduler.start();
    await becomeDue();
    onCable = null;
    await look();
    onCable = ['phone-2'];
    await look();
    await check();
    expect(stateOf(id).waitsFor).toBe('phone');
    expect([apple.calls, signIns, jobs().length]).toEqual([[], 0, 1]);
  });

  it('waits alone: the way to it is silent, and another way finds a phone whose app is renewed', async () => {
    const overTunnel = { devices: [{ udid: 'phone-2', name: 'phone-2', model: 'iPhone', productType: 'iPhone15,2', iosVersion: '27.0', connection: 'online', transport: 'wifi', wifiAddress: null, paired: true, nativeTunnel: true }] };
    const [lost, seen] = [await install('Trail', 'phone-1'), await install('Notes', 'phone-2')];
    await becomeDue();
    phone.look.mockResolvedValue({ ...overTunnel, unanswered: [{ way: 'usbmux', reason: 'usbmux is silent' }] });
    await look();
    ctx.scheduler.start();
    await settle();
    await check();
    expect([stateOf(lost).waitsFor, stateOf(seen).needsRefresh]).toEqual(['phone', false]);
    expect(jobs().filter(job => job.operation === 'refresh').map(job => [job.deviceUdid, job.outcome])).toEqual([['phone-2', 'renewed']]);
    expect(ctx.devices.list().map(({ udid, isUncertain }) => [udid, isUncertain ?? false])).toEqual([['phone-2', false], ['phone-1', true]]);
  });

  it('a computer that slept for hours looks before it asks Apple', async () => {
    const id = await install();
    ctx.scheduler.start();
    await becomeDue();
    await look();
    pass(2 * HOUR);
    // The check comes before the first look, and the phone has left in the meantime.
    onCable = [];
    await check();
    expect(stateOf(id).waitsFor).toBe('phone');
    await look();
    expect([apple.calls, signIns, jobs().length]).toEqual([[], 0, 1]);
    onCable = ['phone-1'];
    await look();
    await settle();
    expect(jobs()[0]).toMatchObject({ outcome: 'renewed' });
  });

  it('a computer that slept for hours goes on with its first look when the phone is still there, not with the next regular check', async () => {
    const id = await install();
    await becomeDue();
    ctx.scheduler.updateConfig({ enabled: false });
    ctx.scheduler.start();
    await look();
    pass(2 * HOUR);
    // Turned on after the sleep and before the first look.
    ctx.scheduler.updateConfig({ enabled: true });
    expect([stateOf(id).waitsFor, jobs().length]).toEqual(['phone', 1]);
    await look();
    await settle();
    expect(jobs()[0]).toMatchObject({ outcome: 'renewed' });
  });

  describe('and somebody presses', () => {
    const press = { install: async () => {
      const started = await startValidatedInstall(ctx, { ipaId: await inLibrary('Notes'), accountId, deviceUdid: 'phone-1' });
      return end((started as { job: InstallJob }).job);
    }, renew: async (id: string) => end((await ctx.scheduler.triggerRefresh(id, null, { renewEarly: true })).job) };

    it.each(['install', 'renew'] as const)('SideLink looks once more, and %s works when that one finds it', async (what) => {
      const id = await install();
      pass(DAY);
      onCable = null;
      await look();
      onCable = ['phone-1'];
      const before = phone.look.mock.calls.length;
      expect(await press[what](id)).toMatchObject({ status: 'completed', error: null });
      expect(phone.look.mock.calls.length - before).toBe(1);
    });

    it('and cancels while SideLink looks once more: nobody is signed in, and Apple is asked for nothing', async () => {
      const id = await install();
      pass(DAY);
      onCable = null;
      await look();
      apple.calls = [];
      signIns = 0;
      const { job } = await ctx.scheduler.triggerRefresh(id, null, { renewEarly: true });
      const found = phone.look.getMockImplementation()!;
      phone.look.mockImplementationOnce(async () => { onCable = ['phone-1']; expect(cancelJob(ctx.db, job.id)).toBe(true); return found(); });
      expect(await end(job)).toMatchObject({ status: 'failed', error: 'This was cancelled' });
      expect([apple.calls, signIns]).toEqual([[], 0]);
    });

    it('SideLink still cannot tell: it asks Apple for nothing, signs nobody in, and says what helps', async () => {
      const id = await install();
      onCable = null;
      await look();
      apple.calls = [];
      signIns = 0;
      const words = 'SideLink could not check whether the device is still connected, so it stopped. Connect the device again with a cable, and try again.';
      expect(await press.renew(id)).toMatchObject({ status: 'failed', currentStep: 'validate', error: words });
      // Today says the reason as well, and not that it failed while signing in.
      expect((await readDailyOperationsSnapshot(ctx)).actions.find(action => action.id === 'recent-failures')).toMatchObject({
        title: 'Renewal failed: Trail', detail: 'SideLink could not check whether the device is connected. Open it to see what to do next.',
      });
      // A webhook hears the same code as for a phone that has left, and not that it has.
      expect(getPublicRefreshFailure(words)).toEqual({ code: 'device_unavailable', message: 'SideLink could not check whether the device is connected' });
      await expect(press.install()).rejects.toMatchObject({ code: 'DEVICE_LIST_FAILED', statusCode: 422 });
      expect([apple.calls, signIns]).toEqual([[], 0]);
      expect(phone.installApp).toHaveBeenCalledTimes(1);
    });
  });

  // Everything a first install asks of Apple, in its order.
  const QUESTIONS = ['listDevices', 'registerDevice', 'listAppIds', 'createAppId', 'submitCSR', 'listCertificates', 'profile'];
  describe.each(QUESTIONS.map((question, at) => [question, at] as const))('nobody can look any more during %s', (_question, at) => {
    const start = async () => {
      const ipaId = await inLibrary('Trail');
      return end((await startValidatedInstall(ctx, { ipaId, accountId, deviceUdid: 'phone-1' }) as { job: InstallJob }).job);
    };
    const loseSight = async () => { onCable = null; await look(); };

    it('costs nothing more', async () => {
      apple.before = async () => { if (apple.calls.length === at + 1) await loseSight(); };
      expect(await start()).toMatchObject({ status: 'failed', error: expect.stringMatching(/^SideLink could not check whether the device is still connected/) });
      expect(apple.calls.slice(at + 1).filter(call => CHANGES.test(call))).toEqual([]);
      expect(phone.installApp).not.toHaveBeenCalled();
    });

    it('goes on when the next look finds the phone', async () => {
      apple.before = async () => { if (apple.calls.length === at + 1) { await loseSight(); onCable = ['phone-1']; } };
      expect(await start()).toMatchObject({ status: 'completed', error: null });
    });
  });
});

describe('what a phone asks for in the background', () => {
  it('ends no wait and starts nothing. The phone hears why and when, as no renewal and no failure', async () => {
    const id = await install();
    ctx.scheduler.start();
    await becomeDue();
    apple.before = call => { if (call.startsWith('deleteProfile')) throw new ProvisioningError('MADE_UP', 'made-up fault'); };
    await check();
    await settle();
    const wait = stateOf(id);
    expect(wait).toMatchObject({ waitsFor: 'retry', lastError: 'made-up fault' });
    const before = jobs().length;

    // The phone looked before it failed, so it still sends this.
    const answer = await fromPhone(id, 'phone-key-1');
    expect(answer.status).toBe(202);
    // Everything the phone reads from a job, see `InstallJobDTO`. Without one it would say that a renewal has started.
    expect(answer.body).toEqual({ ok: true, data: { disposition: 'waiting', job: expect.objectContaining({
      id: `waiting-${id}`, title: 'Renew Trail', detail: wait.nextStep, operation: 'refresh', status: 'completed', currentStep: null, revision: 0, outcome: 'not_needed', outcomeReason: 'too_early',
    }) } });
    expect(answer.body.data.job.detail).toMatch(/^SideLink tries again at /);
    expect(jobs()).toHaveLength(before);
    expect(stateOf(id)).toEqual({ ...wait, msUntilExpiry: expect.any(Number) });
    expect((await request.get(`/api/helper/jobs/waiting-${id}`).set('x-sidelink-helper-token', token)).status).toBe(404);

    // By hand it still works at once.
    apple.before = () => {};
    const pressed = await fromPhone(id, 'phone-key-2', false);
    expect(pressed.body.data.disposition).toBe('accepted');
    expect(await end(pressed.body.data.job)).toMatchObject({ outcome: 'renewed' });
    await settle();
  });

  it.each([['in the background', true, 0], ['by hand', false, 1]] as const)('a certificate that is made for it %s counts as a press: %s, %i', async (_name, inBackground, count) => {
    const id = await install();
    await becomeDue();
    ctx.db.prepare('DELETE FROM certificate_presses').run();
    // Apple ended the certificate in the meantime, so the renewal needs a new one.
    apple.certificates = [];
    apple.addCertificate('OTHER');
    const key = `phone-key-${count}`;
    const answer = await fromPhone(id, key, inBackground);
    expect(answer.body.data.disposition).toBe('accepted');
    expect(await end(answer.body.data.job)).toMatchObject({ outcome: 'renewed' });
    await settle();
    expect(apple.asked('submitCSR')).toHaveLength(1);
    expect(presses()).toBe(count);

    // The answer got lost and the phone sends the same again: it hears of the same task, and there is no other.
    const before = jobs().length;
    const again = await fromPhone(id, key, inBackground);
    expect(again.body.data).toMatchObject({ disposition: 'accepted', job: { id: answer.body.data.job.id, outcome: 'renewed' } });
    expect(jobs()).toHaveLength(before);
  });

  it('joins a renewal that already runs, and keeps its key for it', async () => {
    const id = await install();
    ctx.scheduler.start();
    await becomeDue();
    let goOn!: () => void;
    const held = new Promise<void>(resolve => { goOn = resolve; });
    apple.before = () => held;
    await check();
    const running = jobs()[0];
    const answer = await fromPhone(id, 'phone-key');
    expect(answer.body.data).toMatchObject({ disposition: 'already_running', job: { id: running.id } });
    goOn();
    await settle();
    expect((await fromPhone(id, 'phone-key')).body.data).toMatchObject({ disposition: 'accepted', job: { id: running.id, outcome: 'renewed' } });
    expect(jobs()).toHaveLength(2);
  });

  it('waits for its turn while another app of the same Apple Account is renewed', async () => {
    const [first, second] = [await install('Trail'), await install('Notes', 'phone-2')];
    ctx.scheduler.start();
    await becomeDue();
    let goOn!: () => void;
    const held = new Promise<void>(resolve => { goOn = resolve; });
    apple.before = () => held;
    await check();
    expect(stateOf(first).refreshInProgress).toBe(true);
    expect((await fromPhone(second, 'phone-key')).body.data).toMatchObject({ disposition: 'waiting', job: { outcome: 'not_needed', detail: 'SideLink renews it next.' } });
    expect(jobs()).toHaveLength(3);
    goOn();
    await vi.waitFor(() => expect(jobs().filter(job => job.outcome === 'renewed')).toHaveLength(2), { timeout: 20_000 });
    await settle();
  });

  it('hears when there is nothing to do, and that an app is gone', async () => {
    const id = await install();
    expect((await fromPhone(id, 'phone-key')).body.data).toMatchObject({ disposition: 'waiting', job: { outcome: 'not_needed', outcomeReason: 'not_due', detail: 'Not due yet, so nothing was done' } });
    expect((await fromPhone('gone', 'phone-key')).status).toBe(404);
  });
});

describe('an Apple Account that only its owner can help', () => {
  // The first two are not in the database as the state of the account.
  it.each<[string, () => void, string, RegExp]>([
    ['Apple has locked it', () => { noteSignIn(ctx.db, savedAppleIdKey(OWNER), { outcome: 'locked' }); }, 'unlock', /iforgot\.apple\.com/],
    ['Apple waits for a code', () => { openCodeRequest(OWNER, { appleId: OWNER, adsid: '', idmsToken: '', password: '', identity: {} as any, error: new Apple2FARequiredError('trustedDeviceSecondaryAuth') }); }, 'sign-in', /^Sign in to Apple again/],
    ['its last sign-in did not end well', () => { ctx.db.updateAppleAccountStatus(accountId, 'unauthenticated', 'APPLE_SESSION_ENDED'); }, 'sign-in', /^Sign in to Apple again/],
  ])('%s: nothing starts by itself, and the phone in the background hears what helps', async (_what, happens, waitsFor, words) => {
    const id = await install();
    await becomeDue();
    happens();
    ctx.scheduler.start();
    await check();
    const { nextStep } = stateOf(id);
    expect(stateOf(id)).toMatchObject({ waitsFor, nextStep: expect.stringMatching(words) });
    expect((await fromPhone(id, 'phone-key')).body.data).toMatchObject({ disposition: 'waiting', job: { outcome: 'not_needed', detail: nextStep } });
    expect([apple.calls, signIns, jobs().length]).toEqual([[], 0, 1]);
  });

  // For a day after each sign-in SideLink may not do that by itself. Nobody knows before asking whether it has to.
  it.each([
    ['works, so the app is renewed although SideLink may not sign in by itself', async () => [{ teamId: TEAM, name: 'Personal', type: 'Individual' }], ['renewed'], null],
    ['has ended, so one try finds that out. It sends no password, and from then on everything waits', async () => { throw new ProvisioningError('APPLE_SESSION_EXPIRED', 'made-up', undefined, 401); }, [null], 'sign-in'],
  ])('a sign-in of twenty hours ago %s', async (_what, answer, outcomes, waitsFor) => {
    const id = await install();
    await becomeDue();
    ctx.db.prepare('UPDATE apple_accounts SET password_encrypted = ?').run(ctx.encryption.encrypt('password'));
    saveSession(ctx.db, accountId, { cookiesJson: JSON.stringify(['myacinfo=made-up']), sessionId: 'made-up' });
    noteSignIn(ctx.db, savedAppleIdKey(OWNER), { outcome: 'saved' });
    pass(20 * HOUR);
    await look();
    vi.mocked(ctx.appleAccounts.refreshAuth).mockRestore();
    const asked = vi.spyOn(ctx.appleAccounts as any, 'askForTeams').mockImplementation(answer);
    expect(stateOf(id)).toMatchObject({ waitsFor: null, needsRefresh: true });
    ctx.scheduler.start();
    await settle();
    for (let i = 0; i < 2; i++) { pass(HOUR); await look(); await check(); }
    await fromPhone(id, 'phone-key');
    expect(jobs().filter(job => job.operation === 'refresh').map(job => job.outcome ?? null)).toEqual(outcomes);
    expect(stateOf(id).waitsFor).toBe(waitsFor);
    expect([asked.mock.calls.length, ctx.db.listAppleSignIns().filter(({ kind }) => kind === 'password').length]).toEqual([1, 1]);
  });
});

describe('an app that waits until somebody replaces the certificate', () => {
  /** Its renewal failed, because Apple shows no certificate and sends a profile without one. */
  async function waiting() {
    const id = await install();
    ctx.scheduler.start();
    await becomeDue();
    const hidden = apple.certificates;
    apple.certificates = [];
    await check();
    await settle();
    expect(stateOf(id)).toMatchObject({ waitsFor: 'certificate', nextTryAt: null, lastError: expect.stringMatching(/replace the certificate there/) });
    expect(jobs()[0]).toMatchObject({ status: 'failed', operation: 'refresh' });
    apple.calls = [];
    signIns = 0;
    return { id, hidden };
  }

  it('is not tried again by SideLink: not when the first wait is over, not on the next day, not after a sign-in and not for the phone', async () => {
    const { id } = await waiting();
    for (const later of [16 * MINUTE, DAY]) {
      pass(later);
      await look();
      ctx.scheduler.appsChanged();
      await check();
    }
    ctx.scheduler.accountsChanged(accountId);
    await check();
    expect((await fromPhone(id, 'phone-key')).body.data).toMatchObject({ disposition: 'waiting', job: {
      outcome: 'not_needed', detail: 'On your computer, open Apple Account and replace the certificate, so SideLink can renew this app.',
    } });
    expect(stateOf(id).waitsFor).toBe('certificate');
    expect(jobs()).toHaveLength(2);
    // SideLink only reads the list, and signs nobody in for it.
    expect(new Set(apple.calls)).toEqual(new Set(['listCertificates']));
    expect(signIns).toBe(0);
  });

  it('goes on at once with a new certificate', async () => {
    const { id } = await waiting();
    await replaceCertificate(ctx, { id: accountId, teamId: TEAM });
    await vi.waitFor(() => expect(jobs()).toHaveLength(3));
    await settle();
    expect(jobs()[0]).toMatchObject({ outcome: 'renewed' });
    expect(stateOf(id)).toMatchObject({ waitsFor: null, lastError: null, needsRefresh: false });
  });

  it('goes on with the old one when Apple shows it again. Only the list is read to find out', async () => {
    const { id, hidden } = await waiting();
    const certificate = ctx.db.getActiveCertificate(accountId, TEAM)!.serialNumber;
    apple.certificates = hidden;
    pass(30 * MINUTE);
    await look();
    await check();
    await vi.waitFor(() => expect(jobs()).toHaveLength(3));
    expect(apple.calls[0]).toBe('listCertificates');
    await settle();
    expect(jobs()[0]).toMatchObject({ outcome: 'renewed' });
    expect(stateOf(id)).toMatchObject({ waitsFor: null, lastError: null });
    expect([...apple.asked('submitCSR'), ...apple.asked('revoke')]).toEqual([]);
    expect(ctx.db.getActiveCertificate(accountId, TEAM)!.serialNumber).toBe(certificate);
  });

  // Games 160, 20026 and 40021. Another tool ended the only certificate, so Apple's list is empty. That proves nothing, and
  // SideLink asks somebody to replace it. For an app that was not due Today did that for one day only, and it never worked again.
  it.each([
    ['Apple shows it again', async (hidden: typeof apple.certificates) => { apple.certificates = hidden; await check(); }, 0],
    ['somebody replaces it', async () => { await replaceCertificate(ctx, { id: accountId, teamId: TEAM }); }, 1],
  ] as const)('is asked about for as long as it takes, also for an app that is not due, until %s', async (_name, helps, renewals) => {
    const id = await install();
    ctx.scheduler.start();
    pass(DAY);
    await look();
    const hidden = apple.certificates;
    apple.certificates = [];
    const { job } = await ctx.scheduler.triggerRefresh(id, null, { renewEarly: true });
    expect(await end(job)).toMatchObject({ status: 'failed', error: expect.stringMatching(/replace the certificate there/) });
    await settle();
    const asks = async () => (await readDailyOperationsSnapshot(ctx)).actions.some(action => action.id === 'certificate-missing');
    expect([stateOf(id).isDue, await asks()]).toEqual([false, true]);
    // Two days later the failed task is no news any more, and the app still does not open.
    pass(2 * DAY);
    expect(await asks()).toBe(true);
    await look();
    await helps(hidden);
    await vi.waitFor(async () => expect(await asks()).toBe(false));
    await settle();
    expect(stateOf(id).lastError).toBeNull();
    expect(jobs().filter(({ outcome }) => outcome === 'renewed')).toHaveLength(renewals);
  });

  it('goes on waiting when nobody is signed in to read the list', async () => {
    const { id, hidden } = await waiting();
    apple.certificates = hidden;
    vi.mocked(ctx.appleAccounts.withSavedSession).mockRejectedValue(new ProvisioningError('APPLE_SESSION_EXPIRED', 'SideLink is not signed in to Apple right now.'));
    pass(30 * MINUTE);
    await look();
    await check();
    expect(stateOf(id).waitsFor).toBe('certificate');
    expect([apple.calls, signIns, jobs().length]).toEqual([[], 0, 2]);
  });
});

it('a profile without the certificate that Apple does show is tried again, and asks nobody to replace anything', async () => {
  const id = await install();
  ctx.scheduler.start();
  await becomeDue();
  const atApple = apple.certificates;
  apple.before = call => { if (call.startsWith('profile')) apple.certificates = []; };
  apple.after = call => { if (call.startsWith('profile')) apple.certificates = atApple; };
  await check();
  await settle();
  expect(stateOf(id)).toMatchObject({ waitsFor: 'retry', lastError: 'Apple sent a profile without the certificate SideLink uses now. Nothing was installed. Try again later.' });
  apple.before = () => {};
  apple.after = () => {};
  pass(16 * MINUTE);
  await look();
  await check();
  await settle();
  expect(jobs()[0]).toMatchObject({ outcome: 'renewed' });
});
