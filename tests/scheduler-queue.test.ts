// When automatic renewals start, when they wait, and what the saved setting means.
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InstallJob, InstalledApp } from '../src/shared/types';

const pipeline = vi.hoisted(() => ({
  startInstallPipelineWithDisposition: vi.fn(), awaitJobTerminal: vi.fn(),
  findIdempotentInstallJob: vi.fn(() => null), findIdempotentOperationJob: vi.fn(() => null), bindInstallJobIdempotencyKey: vi.fn(),
  onPipelineUpdate: vi.fn((_listener: (job: any) => void) => () => {}),
}));
vi.mock('../src/server/pipeline/pipeline', () => pipeline);

import { JobAdmissionError } from '../src/server/pipeline/job-admission';
import { SchedulerService } from '../src/server/services/scheduler-service';
import { triggerRefreshAllActiveApps } from '../src/server/services/shared-backend';
import { CertificateMissingError, describeError, SignInPausedError } from '../src/server/utils/errors';
import { formatWhen } from '../src/shared/format-day';
import { validators } from '../src/server/utils/validators';
import { createEncryptionProvider } from './support/encryption';
import { setClock } from './support/time';

const HOUR = 3_600_000;
const CHECK = 30 * 60_000;

let apps: InstalledApp[];
let accounts: Array<{ id: string; status: string }>;
let phones: string[];
let settings: Map<string, string>;
let started: string[];
let running: Map<string, (job: Partial<InstallJob>) => void>;
let queueSize: number;
/** Room on each phone, where it differs from the rest. */
let phoneRoom: Record<string, number>;
let services: SchedulerService[];
let inDoubt: Array<{ accountId: string; teamId: string; askedToEndAt: string }>;
let certificates: Array<{ createdAt: string; notSeenSince?: string | null }>;
/** The disk takes nothing. */
let isDiskFull: boolean;
/** Until when an account may not sign in, so that Apple does not lock it. */
let pausedUntil: Record<string, number>;
/** When Apple was asked to end the certificate in use, without a clear answer. */
let askedToEndAt: string | null;
/** What an account is right now, where the database does not know it. */
let live: Record<string, string>;
const checkCertificates = vi.fn();
let webhook: ReturnType<typeof vi.spyOn>;

function addApp(id: string, options: Partial<InstalledApp> = {}): void {
  apps.push({
    id, accountId: 'account-1', deviceUdid: 'phone-1', ipaId: `ipa-${id}`, status: 'active', bundleId: `com.${id}`, originalBundleId: `com.${id}`,
    appName: id, appVersion: '1.0', certificateId: 'c', profileId: 'p', signedIpaPath: '/x', installedAt: '2026-01-01T00:00:00.000Z',
    lastRefreshAt: null, refreshCount: 0, expiresAt: new Date(Date.now() + HOUR).toISOString(), renewalRepairRequired: false, ...options,
  } as InstalledApp);
}

function makeScheduler(): SchedulerService {
  const db = {
    getSetting: (key: string) => settings.get(key) ?? null,
    setSetting: (key: string, value: string) => { if (isDiskFull) throw new Error('database or disk is full'); settings.set(key, value); },
    listInstalledApps: () => apps,
    appsInProgress: () => new Set(),
    listInstalledAppsByStatus: (status: string) => apps.filter(app => app.status === status),
    getInstalledApp: (id: string) => apps.find(app => app.id === id) ?? null,
    getAppleAccount: (id: string) => accounts.find(account => account.id === id) ?? null,
    listAppleAccounts: () => accounts,
    listUnreconciledRefreshJobs: () => [],
    markJobOutcomeReconciled: () => {},
    getIdempotencyFingerprint: () => null,
    listCertificatesInDoubt: () => inDoubt,
    listCertificateMetadata: () => certificates,
    getCertificateTries: () => askedToEndAt && { lastAt: askedToEndAt, count: 1, profilesEndAt: null },
    getCertificateInUse: () => askedToEndAt && { createdAt: '2026-01-01T00:00:00.000Z', expiresAt: '2999-01-01T00:00:00.000Z', askedToEndAt, notSeenSince: null },
  };
  const logs = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
  const devices = { list: () => phones.map(udid => ({ udid, connection: 'online' })) };
  const deps = { accounts: { get: (id: string) => ({ ...db.getAppleAccount(id), ...(live[id] ? { status: live[id] } : {}), signInPausedUntil: pausedUntil[id] ? new Date(pausedUntil[id]).toISOString() : null }), withDevClient: async (id: string, work: (client: unknown) => unknown) => work(id), withSavedSession: async (id: string, work: (client: unknown) => unknown) => work(id) }, provisioning: { checkCertificates } };
  const service = new SchedulerService(deps as any, db as any, logs as any, devices as any);
  services.push(service);
  return service;
}

const settle = () => vi.advanceTimersByTimeAsync(0);

/** Ends a running renewal the way the pipeline does. */
async function finish(id: string, job: Partial<InstallJob> = { status: 'completed', outcome: 'renewed' }): Promise<void> {
  if (job.status === 'completed') apps.find(app => app.id === id)!.expiresAt = new Date(Date.now() + 7 * 24 * HOUR).toISOString();
  running.get(id)!(job);
  running.delete(id);
  await settle();
  // The app context passes this on from the pipeline.
  for (const service of services) service.placeFreed();
  await settle();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-06-01T00:00:00.000Z'));
  apps = [];
  accounts = [{ id: 'account-1', status: 'active' }, { id: 'account-2', status: 'active' }];
  phones = ['phone-1', 'phone-2'];
  settings = new Map();
  started = [];
  running = new Map();
  queueSize = 32;
  phoneRoom = {};
  services = [];
  inDoubt = [];
  pausedUntil = {};
  live = {};
  askedToEndAt = null;
  // Only matters to an app that waits for a new one.
  certificates = [{ createdAt: '2026-01-01T00:00:00.000Z', notSeenSince: '2026-06-01T00:00:00.000Z' }];
  isDiskFull = false;
  webhook = vi.spyOn(SchedulerService.prototype as any, 'fireWebhook').mockResolvedValue(undefined);
  pipeline.startInstallPipelineWithDisposition.mockImplementation(async (_deps: unknown, params: any) => {
    if (running.size >= queueSize) throw new JobAdmissionError('global');
    const onPhone = [...running.keys()].filter(id => apps.find(app => app.id === id)?.deviceUdid === params.deviceUdid).length;
    if (onPhone >= (phoneRoom[params.deviceUdid] ?? 4)) throw new JobAdmissionError('device');
    started.push(params.installedAppId);
    running.set(params.installedAppId, () => {});
    return { disposition: 'created', job: { id: params.installedAppId, status: 'queued' } };
  });
  pipeline.awaitJobTerminal.mockImplementation((_db: unknown, id: string) => new Promise(resolve => {
    running.set(id, job => resolve({ id, operation: 'refresh', error: null, ...job }));
  }));
});
afterEach(() => {
  for (const service of services) service.stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('an Apple account that needs its owner', () => {
  it('is tried once, reported once, and then left alone', async () => {
    addApp('first');
    addApp('second', { expiresAt: new Date(Date.now() + 2 * HOUR).toISOString() });
    makeScheduler().start();
    await settle();
    expect(started).toEqual(['first']);

    accounts[0].status = 'requires_2fa';
    await finish('first', { status: 'failed', error: 'No code was entered in time. Sign in again on the page Apple Account, then start again.' });
    await vi.advanceTimersByTimeAsync(96 * CHECK);
    expect(started).toEqual(['first']);
    expect(webhook.mock.calls.map(call => [call[0], (call[1] as any).errorCode])).toEqual([['refresh.failed', 'authentication_required']]);
  });

  // The words of this version, and of an error an older one saved.
  it.each(['Apple Account', 'Apple ID'])('says what is wrong when Apple refused the password of an %s', async (name) => {
    addApp('first');
    makeScheduler().start();
    await settle();
    accounts[0].status = 'session_expired';
    await finish('first', { status: 'failed', error: `Apple did not accept this ${name} or password` });
    expect(webhook).toHaveBeenCalledWith('refresh.failed', expect.objectContaining({ errorCode: 'authentication_required' }));
  });

  it('gets its renewals back as soon as the owner signs in, also after a restart', async () => {
    addApp('first');
    accounts[0].status = 'requires_2fa';
    const service = makeScheduler();
    service.start();
    await settle();
    expect(started).toEqual([]);

    accounts[0].status = 'active';
    service.accountsChanged();
    await settle();
    expect(started).toEqual(['first']);
  });

  it('still lets the owner renew by hand, and does not hold up another account', async () => {
    addApp('first');
    addApp('other', { accountId: 'account-2' });
    accounts[0].status = 'session_expired';
    const service = makeScheduler();
    service.start();
    await settle();
    expect(started).toEqual(['other']);
    await service.triggerRefresh('first');
    expect(started).toEqual(['other', 'first']);
  });
});

describe('signing in', () => {
  const failTo = async (status: string, times: number) => {
    for (let i = 0; i < times; i++) {
      await vi.advanceTimersByTimeAsync(13 * HOUR);
      if (i === times - 1) accounts[0].status = status;
      await finish('first', { status: 'failed', error: 'Apple did not accept this Apple Account or password' });
    }
  };

  it('ends a long wait, also after a restart', async () => {
    addApp('first', { expiresAt: new Date(Date.now() + 5 * HOUR).toISOString() });
    const before = makeScheduler();
    before.start();
    await failTo('session_expired', 5);
    before.stop();
    started = [];

    const after = makeScheduler();
    after.start();
    await settle();
    expect(started).toEqual([]);
    accounts[0].status = 'active';
    after.accountsChanged();
    await settle();
    expect(started).toEqual(['first']);
  });

  it('ends it too when the account never stopped being active', async () => {
    addApp('first');
    const service = makeScheduler();
    service.start();
    await failTo('active', 1);
    started = [];
    service.accountsChanged();
    await settle();
    expect(started).toEqual([]);
    service.accountsChanged('account-1');
    await settle();
    expect(started).toEqual(['first']);
  });
});

describe('more due apps than one at a time', () => {
  it('renews them one after another, the most urgent first', async () => {
    addApp('later', { expiresAt: new Date(Date.now() + 9 * HOUR).toISOString() });
    addApp('urgent', { expiresAt: new Date(Date.now() + HOUR).toISOString() });
    addApp('soon', { expiresAt: new Date(Date.now() + 5 * HOUR).toISOString(), deviceUdid: 'phone-2' });
    makeScheduler().start();
    await settle();
    expect(started).toEqual(['urgent']);
    await finish('urgent');
    await finish('soon');
    await finish('later');
    expect(started).toEqual(['urgent', 'soon', 'later']);
  });

  it('goes on after a failure, and tries the failed one again at the next check', async () => {
    addApp('first');
    addApp('second', { expiresAt: new Date(Date.now() + 2 * HOUR).toISOString() });
    makeScheduler().start();
    await settle();
    await finish('first', { status: 'failed', error: 'made-up' });
    await finish('second');
    expect(started).toEqual(['first', 'second']);
    await vi.advanceTimersByTimeAsync(CHECK);
    expect(started).toEqual(['first', 'second', 'first']);
  });

  it('waits when the queue is full, and does not call that a failure', async () => {
    addApp('first');
    queueSize = 0;
    makeScheduler().start();
    await settle();
    expect(started).toEqual([]);
    expect(webhook).not.toHaveBeenCalled();
    queueSize = 1;
    await vi.advanceTimersByTimeAsync(CHECK);
    expect(started).toEqual(['first']);
  });
});

describe('a renewal that keeps failing', () => {
  const failsOnce = async (id = 'first', error = 'made-up') => { if (running.has(id)) await finish(id, { status: 'failed', error }); };

  it('waits longer each time and is announced once', async () => {
    addApp('first', { expiresAt: new Date(Date.now() + 48 * HOUR).toISOString() });
    const service = makeScheduler();
    service.start();
    await settle();
    const tries: number[] = [];
    for (let minute = 0; minute < 48 * 60; minute += 5) {
      if (running.has('first')) { tries.push(minute); await failsOnce(); }
      await vi.advanceTimersByTimeAsync(5 * 60_000);
    }
    expect(tries.length).toBeLessThan(10);
    // A fault that clears up is noticed soon.
    expect(tries.slice(0, 4)).toEqual([0, 20, 55, 120]);
    expect(webhook).toHaveBeenCalledTimes(1);
  });

  it('is announced again when the error changes', async () => {
    addApp('first');
    makeScheduler().start();
    await settle();
    await failsOnce();
    await vi.advanceTimersByTimeAsync(CHECK);
    await failsOnce('first', 'something else');
    expect(webhook).toHaveBeenCalledTimes(2);
  });

  it('keeps waiting over a restart', async () => {
    addApp('first');
    makeScheduler().start();
    await settle();
    await failsOnce();
    services.pop()!.stop();
    makeScheduler().start();
    await settle();
    expect(started).toEqual(['first']);
    await vi.advanceTimersByTimeAsync(16 * 60_000);
    expect(started).toEqual(['first', 'first']);
  });

  it.each([
    ['pressing Refresh', async (service: SchedulerService) => { await service.triggerRefresh('first'); }],
    ['signing in again', async (service: SchedulerService) => {
      accounts[0].status = 'requires_2fa'; service.accountsChanged(); accounts[0].status = 'active'; service.accountsChanged();
    }],
    ['the end of its certificate', async (service: SchedulerService) => {
      await vi.advanceTimersByTimeAsync(1);
      apps[0].certificateEndedAt = new Date().toISOString(); service.appsChanged();
    }],
  ])('starts at once after %s', async (_name, change) => {
    addApp('first');
    const service = makeScheduler();
    service.start();
    await settle();
    await failsOnce();
    expect(started).toEqual(['first']);
    await change(service);
    await settle();
    expect(started).toEqual(['first', 'first']);
    // The owner asked or something is new, so a failure is news again.
    await failsOnce();
    expect(webhook).toHaveBeenCalledTimes(2);
  });

  // Every one of these signs in to Apple again, so without a wait they would take turns until Apple locks the account.
  it('does not take turns with another one when SideLink signs in for each of them and Apple still refuses', async () => {
    addApp('first');
    addApp('second');
    makeScheduler().start();
    await settle();
    for (let turn = 0; turn < 6 && running.size > 0; turn++) {
      await vi.advanceTimersByTimeAsync(1_000);
      Object.assign(accounts[0], { lastAuthAt: new Date().toISOString() });
      await vi.advanceTimersByTimeAsync(1_000);
      await finish([...running.keys()][0], { status: 'failed', error: 'Your Apple session has expired. Try again in a few minutes.' });
    }
    expect(started).toEqual(['first', 'second']);
  });

  it('waits also when the disk takes nothing, and goes on when it does again', async () => {
    addApp('first');
    const service = makeScheduler();
    service.start();
    await settle();
    isDiskFull = true;
    for (let turn = 0; turn < 5 && running.size > 0; turn++) await failsOnce();
    expect(started).toEqual(['first']);
    expect(service.getAutoRefreshStates()[0]).toMatchObject({ refreshInProgress: false, waitsFor: 'retry', lastError: 'made-up' });
    // Nothing can be started either as long as a job cannot be saved, and that is no reason to forget the app.
    const save = pipeline.startInstallPipelineWithDisposition.getMockImplementation()!;
    pipeline.startInstallPipelineWithDisposition.mockRejectedValue(new Error('database or disk is full'));
    await vi.advanceTimersByTimeAsync(16 * 60_000);
    expect(service.getAutoRefreshStates()[0]).toMatchObject({ refreshInProgress: false });
    isDiskFull = false;
    pipeline.startInstallPipelineWithDisposition.mockImplementation(save);
    await vi.advanceTimersByTimeAsync(31 * 60_000);
    expect(started).toEqual(['first', 'first']);
  });

  it.each([26, -26, 24 * 400, -24 * 400])('waits just as long when somebody sets the clock: %d hours', async (hours) => {
    addApp('first', { certificateEndedAt: '2026-05-31T00:00:00.000Z' });
    const service = makeScheduler();
    service.start();
    await settle();
    await failsOnce();
    setClock(hours * 60);
    await vi.advanceTimersByTimeAsync(14 * 60_000);
    service.appsChanged();
    await settle();
    expect(started).toEqual(['first']);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    service.appsChanged();
    await settle();
    expect(started).toEqual(['first', 'first']);
  });

  it('waits no longer than it would have when the clock was ahead and SideLink was off as it was put right', async () => {
    addApp('first', { certificateEndedAt: '2026-05-31T00:00:00.000Z' });
    makeScheduler().start();
    await settle();
    await failsOnce();
    services.pop()!.stop();
    setClock(-5 * 24 * 60);
    makeScheduler().start();
    await settle();
    expect(started).toEqual(['first']);
    await vi.advanceTimersByTimeAsync(16 * 60_000);
    expect(started).toEqual(['first', 'first']);
  });

  it('tells the desktop app which failures are old news', async () => {
    addApp('first');
    const service = makeScheduler();
    service.start();
    await settle();
    await failsOnce();
    expect(service.isRepeatedFailure({ id: 'first', installedAppId: 'first' })).toBe(false);
    await vi.advanceTimersByTimeAsync(CHECK);
    await failsOnce();
    expect(service.isRepeatedFailure({ id: 'first', installedAppId: 'first' })).toBe(true);
  });
});

describe('whatever interval and window are saved', () => {
  it.each([[24, 1], [24, 2], [24, 144], [1, 1], [1 / 60, 1]])('a check every %d h with a window of %d h looks at each app when it enters its window', async (interval, window) => {
    settings.set('scheduler_config', JSON.stringify({ enabled: true, checkIntervalMs: interval * HOUR, refreshThresholdMs: window * HOUR }));
    addApp('first', { expiresAt: new Date(Date.now() + (window + 0.5) * HOUR).toISOString() });
    makeScheduler().start();
    await vi.advanceTimersByTimeAsync(0.5 * HOUR - 60_000);
    expect(started).toEqual([]);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(started).toEqual(['first']);
  });

  it('does not run in circles for an app that lasts a year', async () => {
    addApp('first', { expiresAt: new Date(Date.now() + 365 * 24 * HOUR).toISOString() });
    const service = makeScheduler();
    service.start();
    const tick = vi.spyOn(service as any, 'tick');
    await vi.advanceTimersByTimeAsync(24 * HOUR);
    expect(tick.mock.calls.length).toBe(48);
  });
});

describe('an app whose certificate had to go', () => {
  it('is due at once and goes before the others', async () => {
    addApp('urgent');
    addApp('cut-off', { expiresAt: new Date(Date.now() + 6 * 24 * HOUR).toISOString(), certificateEndedAt: new Date().toISOString() });
    addApp('fine', { expiresAt: new Date(Date.now() + 6 * 24 * HOUR).toISOString() });
    const service = makeScheduler();
    service.start();
    await settle();
    expect(started).toEqual(['cut-off']);
    expect(service.getAutoRefreshStates().map(state => state.isDue)).toEqual([true, true, false]);
  });

  it('starts when the certificate goes, not at the next check', async () => {
    addApp('first', { expiresAt: new Date(Date.now() + 6 * 24 * HOUR).toISOString() });
    const service = makeScheduler();
    service.start();
    await settle();
    expect(started).toEqual([]);
    apps[0].certificateEndedAt = new Date().toISOString();
    service.appsChanged();
    await settle();
    expect(started).toEqual(['first']);
  });

  it('is tried again after its wait when the renewal failed, not at the next regular check', async () => {
    settings.set('scheduler_config', JSON.stringify({ checkIntervalMs: 24 * HOUR, refreshThresholdMs: 2 * HOUR }));
    addApp('first', { expiresAt: new Date(Date.now() + 6 * 24 * HOUR).toISOString(), certificateEndedAt: new Date().toISOString() });
    makeScheduler().start();
    await settle();
    await finish('first', { status: 'failed', error: 'The phone was locked' });
    await vi.advanceTimersByTimeAsync(14 * 60_000);
    expect(started).toEqual(['first']);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(started).toEqual(['first', 'first']);
    // And no more often than that.
    await finish('first', { status: 'failed', error: 'The phone was locked' });
    await vi.advanceTimersByTimeAsync(29 * 60_000);
    expect(started).toHaveLength(2);
  });

  it('says what holds it up, and nothing while a renewal runs or comes next', async () => {
    const cutOff = { expiresAt: new Date(Date.now() + 6 * 24 * HOUR).toISOString(), certificateEndedAt: new Date().toISOString() };
    addApp('first', cutOff);
    addApp('second', cutOff);
    addApp('away', { ...cutOff, accountId: 'account-2', deviceUdid: 'phone-9' });
    addApp('signed-out', { ...cutOff, accountId: 'account-3' });
    addApp('fine', { expiresAt: cutOff.expiresAt });
    accounts.push({ id: 'account-3', status: 'session_expired' });
    const service = makeScheduler();
    const waits = () => Object.fromEntries(service.getAutoRefreshStates().map(state => [state.installedAppId, state.nextTryAt ?? state.waitsFor]));
    service.start();
    await settle();
    expect(waits()).toEqual({ first: null, second: null, away: 'phone', 'signed-out': 'sign-in', fine: null });

    await finish('first', { status: 'failed', error: 'The phone was locked' });
    const again = new Date(Date.now() + 15 * 60_000).toISOString();
    expect(service.getAutoRefreshStates()[0]).toMatchObject({ waitsFor: 'retry', nextTryAt: again, needsRefresh: true });
    expect(waits()).toMatchObject({ first: again, second: null });

    service.updateConfig({ enabled: false });
    expect(waits()).toEqual({ first: 'owner', second: null, away: 'owner', 'signed-out': 'sign-in', fine: null });
  });

  it('says that the account is locked, or when its owner can sign in again', async () => {
    addApp('locked');
    addApp('too-often', { accountId: 'account-2' });
    accounts[0].status = 'locked';
    accounts[1].status = 'unauthenticated';
    pausedUntil = { 'account-1': Date.now() + HOUR, 'account-2': Date.now() + HOUR };
    const service = makeScheduler();
    service.start();
    await settle();
    const [locked, tooOften] = service.getAutoRefreshStates();
    expect(locked).toMatchObject({ waitsFor: 'unlock', nextTryAt: null, nextStep: expect.stringContaining('Unlock it at iforgot.apple.com') });
    expect(tooOften).toMatchObject({ waitsFor: 'sign-in', nextTryAt: new Date(pausedUntil['account-2']).toISOString() });
    expect(tooOften.nextStep).toBe(`Sign in to Apple again after ${formatWhen(pausedUntil['account-2'])} so SideLink can renew it.`);
    pausedUntil = {};
    expect(service.getAutoRefreshStates()[1].nextStep).toBe('Sign in to Apple again so SideLink can renew it.');
    expect(started).toEqual([]);
  });

  it('waits until SideLink may sign in again, exactly that long, for all its apps, and says so once', async () => {
    addApp('first');
    addApp('second', { expiresAt: new Date(Date.now() + 2 * HOUR).toISOString() });
    addApp('other', { accountId: 'account-2' });
    const service = makeScheduler();
    const paused = (at: number) => ({ status: 'failed', error: describeError(new SignInPausedError('Apple wants SideLink to wait. The next sign-in is possible at', formatWhen(at), 'Trying more often makes it take longer.')) }) as const;
    service.start();
    await settle();
    const until = pausedUntil['account-1'] = Date.now() + 50 * 60_000;
    await finish('first', paused(until));
    await finish('other');
    for (const state of service.getAutoRefreshStates().slice(0, 2)) expect(state).toMatchObject({
      waitsFor: 'sign-in-pause', nextTryAt: new Date(until).toISOString(),
      nextStep: `SideLink waits until ${formatWhen(until)} before it signs in to Apple again, so that Apple does not lock the account. Then it renews it.`,
    });
    // Over a restart, and past the regular checks.
    service.stop();
    makeScheduler().start();
    await vi.advanceTimersByTimeAsync(49 * 60_000);
    expect(started).toEqual(['first', 'other']);
    pausedUntil = {};
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(started).toEqual(['first', 'other', 'first']);
    await finish('first', paused(pausedUntil['account-1'] = Date.now() + 3 * HOUR));
    expect(webhook.mock.calls.filter(call => call[0] === 'refresh.failed').map(call => (call[1] as any).errorCode)).toEqual(['sign_in_paused']);
    // Nothing was tried in those pauses, so the first real failure waits no longer than any first one.
    pausedUntil = {};
    await vi.advanceTimersByTimeAsync(3 * HOUR);
    await finish('first', { status: 'failed', error: 'made-up' });
    expect(services.at(-1)!.getAutoRefreshStates()[0]).toMatchObject({ waitsFor: 'retry', nextTryAt: new Date(Date.now() + 15 * 60_000).toISOString() });
  });

  it('keeps no time of its own for that, so after a restart it is still most of a day', async () => {
    addApp('here', { expiresAt: new Date(Date.now() + 2 * HOUR).toISOString() });
    const paused = { status: 'failed', error: describeError(new SignInPausedError('SideLink has signed in to Apple with this account several times. The next time is possible at', formatWhen(Date.now() + 22 * HOUR), '')) } as const;
    makeScheduler().start();
    await settle();
    pausedUntil['account-1'] = Date.now() + 22 * HOUR;
    await finish('here', paused);
    expect(makeScheduler().getAutoRefreshStates()).toMatchObject([{ waitsFor: 'sign-in-pause', nextTryAt: new Date(pausedUntil['account-1']).toISOString() }]);
  });

  it.each([['over', -1_000], ['over sooner', 5 * 60_000], ['over later', 3 * HOUR]])('does not let the pause of one app shorten the wait of another one: it is %s', async (_name, left) => {
    addApp('first');
    addApp('second', { expiresAt: new Date(Date.now() + 2 * HOUR).toISOString() });
    const service = makeScheduler();
    service.start();
    await settle();
    pausedUntil['account-1'] = Date.now() + HOUR;
    await finish('first', { status: 'failed', error: 'Apple wants SideLink to wait. The next sign-in is possible at 2:05 PM' });
    pausedUntil = {};
    await vi.advanceTimersByTimeAsync(HOUR);
    while (started.at(-1) !== 'second') await finish(started.at(-1)!, { status: 'completed' });
    await finish('second', { status: 'failed', error: 'The phone was locked. Unlock it and try again.' });
    // The other app has run into the pause again, and waits for its phone.
    (service as any).refreshErrors.set('first', { message: 'Apple wants SideLink to wait. The next sign-in is possible at 2:05 PM', at: new Date().toISOString() });
    (service as any).retries.set('first', { attempt: 0, nextAtMs: 0, error: 'Apple wants SideLink to wait. The next sign-in is possible at 2:05 PM' });
    const own = Date.now() + 15 * 60_000;
    if (left > 0) pausedUntil['account-1'] = Date.now() + left;
    const state = service.getAutoRefreshStates().find(({ installedAppId }) => installedAppId === 'second')!;
    expect(Date.parse(state.nextTryAt!)).toBe(Math.max(own, Date.now() + left));
    expect(state.waitsFor).toBe(left > 15 * 60_000 ? 'sign-in-pause' : 'retry');
  });

  it('waits for a new certificate when only that helps, and goes on as soon as there is one', async () => {
    addApp('first', { expiresAt: new Date(Date.now() + 6 * 24 * HOUR).toISOString(), certificateEndedAt: new Date().toISOString() });
    const service = makeScheduler();
    service.start();
    await settle();
    await vi.advanceTimersByTimeAsync(1_000);
    await finish('first', { status: 'failed', error: new CertificateMissingError('Apple no longer shows it.').message });
    const wait = () => service.getAutoRefreshStates()[0];
    expect(wait()).toMatchObject({ waitsFor: 'certificate', nextTryAt: null, needsRefresh: true });
    expect(webhook).toHaveBeenCalledWith('refresh.failed', expect.objectContaining({ errorCode: 'certificate_missing' }));
    // Another certificate than the one the app was signed with is missing, so the app itself does not change.
    await vi.advanceTimersByTimeAsync(1_000);
    certificates.push({ createdAt: new Date().toISOString() });
    expect(wait().waitsFor).toBeNull();
    service.appsChanged();
    await settle();
    expect(started).toEqual(['first', 'first']);
  });

  it.each([
    ['the phone is away', (_service: SchedulerService) => { phones = []; }, 'phone'],
    ['automatic renewal is off', (service: SchedulerService) => { service.updateConfig({ enabled: false }); }, 'owner'],
  ])('asks for no second certificate while %s', async (_name, hold, waitsFor) => {
    addApp('first');
    const service = makeScheduler();
    service.start();
    await settle();
    await vi.advanceTimersByTimeAsync(1_000);
    await finish('first', { status: 'failed', error: new CertificateMissingError('Apple no longer shows it.').message });
    expect(service.getAutoRefreshStates()[0]).toMatchObject({ waitsFor: 'certificate', lastError: expect.stringMatching(/replace the certificate there/) });
    hold(service);
    await vi.advanceTimersByTimeAsync(1_000);
    certificates.push({ createdAt: new Date().toISOString() });
    expect(service.getAutoRefreshStates()[0]).toMatchObject({ waitsFor, lastError: null });
  });

  it('asks for no second sign-in while the phone is away', async () => {
    addApp('first');
    const service = makeScheduler();
    service.start();
    await settle();
    await vi.advanceTimersByTimeAsync(1_000);
    accounts[0].status = 'requires_2fa';
    service.accountsChanged();
    await finish('first', { status: 'failed', error: 'Apple wants a code' });
    expect(service.getAutoRefreshStates()[0]).toMatchObject({ waitsFor: 'sign-in', lastError: 'Apple wants a code' });
    phones = [];
    await vi.advanceTimersByTimeAsync(1_000);
    Object.assign(accounts[0], { status: 'active', lastAuthAt: new Date().toISOString() });
    service.accountsChanged();
    expect(service.getAutoRefreshStates()[0]).toMatchObject({ waitsFor: 'phone', lastError: null });
  });

  it.each([
    ['the account needs a sign-in', () => { accounts[0].status = 'session_expired'; }, 'sign-in'],
    ['the phone is away', () => { phones = []; }, 'certificate'],
  ])('and when %s, the first thing to do is named', async (_name, change, expected) => {
    addApp('first', { expiresAt: new Date(Date.now() + 6 * 24 * HOUR).toISOString(), certificateEndedAt: new Date().toISOString() });
    const service = makeScheduler();
    service.start();
    await settle();
    await vi.advanceTimersByTimeAsync(1_000);
    await finish('first', { status: 'failed', error: new CertificateMissingError('Apple no longer shows it.').message });
    change();
    expect(service.getAutoRefreshStates()[0].waitsFor).toBe(expected);
    service.updateConfig({ enabled: false });
    expect(service.getAutoRefreshStates()[0].waitsFor).toBe(expected);
  });

  it('is reported at once and one time when it needs a review', async () => {
    addApp('older', { expiresAt: new Date(Date.now() + 6 * 24 * HOUR).toISOString(), renewalRepairRequired: true });
    const service = makeScheduler();
    service.start();
    await settle();
    expect(webhook).not.toHaveBeenCalled();
    apps[0].certificateEndedAt = new Date().toISOString();
    for (let i = 0; i < 3; i++) service.appsChanged();
    expect(webhook).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5 * CHECK);
    expect(webhook.mock.calls).toEqual([['refresh.failed', expect.objectContaining({ appName: 'older', errorCode: 'review_required' })]]);
  });

  it('is found out when Apple never said whether it ended the certificate', async () => {
    // The list of the team the account uses now says nothing about the other one.
    Object.assign(accounts[0], { teamId: 'TEAM' });
    inDoubt = ['OTHER', 'TEAM'].map((teamId) => ({ accountId: 'account-1', teamId, askedToEndAt: new Date().toISOString() }));
    checkCertificates.mockReset().mockImplementation(async () => { inDoubt = []; });
    settings.set('scheduler_config', JSON.stringify({ checkIntervalMs: 24 * HOUR, refreshThresholdMs: 2 * HOUR }));
    makeScheduler().start();
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(checkCertificates).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(checkCertificates.mock.calls).toEqual([['account-1', 'account-1', 'TEAM']]);
  });

  it('is not looked for while the account is locked or waits for a code, because nothing may ask Apple then', async () => {
    Object.assign(accounts[0], { teamId: 'TEAM' });
    inDoubt = [{ accountId: 'account-1', teamId: 'TEAM', askedToEndAt: new Date().toISOString() }];
    checkCertificates.mockReset().mockImplementation(async () => { inDoubt = []; settings.delete('scheduler_refresh_errors'); });
    // For this one SideLink reads the list with what it has, also when nothing is due.
    addApp('first', { expiresAt: new Date(Date.now() + 6 * 24 * HOUR).toISOString() });
    settings.set('scheduler_refresh_errors', JSON.stringify({ first: { message: new CertificateMissingError('Apple no longer shows it.').message, at: new Date().toISOString() } }));
    live = { 'account-1': 'locked' };
    makeScheduler().start();
    for (const status of ['locked', 'requires_2fa']) {
      live = { 'account-1': status };
      await vi.advanceTimersByTimeAsync(2 * CHECK);
      expect(checkCertificates, status).not.toHaveBeenCalled();
    }
    live = {};
    await vi.advanceTimersByTimeAsync(CHECK);
    // Once for each of the two reasons.
    expect(checkCertificates).toHaveBeenCalledTimes(2);
  });
});

describe('one waiting line', () => {
  it('starts the fifth due app as soon as there is room, not at the next check', async () => {
    addApp('first');
    queueSize = 0;
    const service = makeScheduler();
    service.start();
    await settle();
    expect(started).toEqual([]);
    queueSize = 1;
    service.placeFreed();
    await settle();
    expect(started).toEqual(['first']);
    expect(webhook).not.toHaveBeenCalled();
  });

  it('does not hold up a phone with room because of a full one', async () => {
    addApp('full-1', { deviceUdid: 'phone-1' });
    addApp('room-1', { deviceUdid: 'phone-2', expiresAt: new Date(Date.now() + 2 * HOUR).toISOString() });
    phoneRoom = { 'phone-1': 0 };
    const service = makeScheduler();
    service.start();
    await settle();
    expect(started).toEqual(['room-1']);
  });

  it('keeps going past the apps of a full phone, in the order the owner asked', async () => {
    for (const id of ['a', 'b']) addApp(id, { deviceUdid: 'phone-1' });
    for (const id of ['c', 'd']) addApp(id, { deviceUdid: 'phone-2' });
    phoneRoom = { 'phone-1': 0, 'phone-2': 0 };
    const service = makeScheduler();
    service.updateConfig({ enabled: false });
    for (const id of ['a', 'b', 'c', 'd']) expect(await service.triggerRefreshOrWait(id)).toBe('waiting');
    phoneRoom = { 'phone-1': 0, 'phone-2': 1 };
    service.placeFreed();
    await settle();
    expect(started).toEqual(['c']);
    phoneRoom = { 'phone-1': 1, 'phone-2': 1 };
    service.placeFreed();
    await settle();
    expect(started).toEqual(['c', 'a']);
  });

  it('remembers that an app was to be renewed early', async () => {
    addApp('first', { expiresAt: new Date(Date.now() + 6 * 24 * HOUR).toISOString() });
    queueSize = 0;
    const service = makeScheduler();
    expect(await service.triggerRefreshOrWait('first', null, { renewEarly: true })).toBe('waiting');
    queueSize = 1;
    service.placeFreed();
    await settle();
    expect(pipeline.startInstallPipelineWithDisposition.mock.lastCall?.[1]).toMatchObject({ renewEarly: true });
  });

  describe('a second request for a waiting app', () => {
    const early = { renewEarly: true };
    const release = async (service: SchedulerService) => { queueSize = 1; service.placeFreed(); await settle(); };
    const asked = () => pipeline.startInstallPipelineWithDisposition.mock.lastCall?.[1];
    const bound = () => pipeline.bindInstallJobIdempotencyKey.mock.calls.map(([, job, params, key]) => [job.id, key, Boolean(params.renewEarly)]);
    beforeEach(() => {
      addApp('first', { expiresAt: new Date(Date.now() + 6 * 24 * HOUR).toISOString() });
      queueSize = 0;
      pipeline.bindInstallJobIdempotencyKey.mockReset().mockImplementation((_db, job) => job);
    });

    it.each([
      ['Refresh All after Renew now', [['key-1', early], [null, {}]]],
      ['Renew now after Refresh All', [[null, {}], ['key-1', early]]],
    ] as const)('does not take away the choice or its key: %s', async (_name, requests) => {
      const service = makeScheduler();
      for (const [key, options] of requests) expect(await service.triggerRefreshOrWait('first', key, options)).toBe('waiting');
      await release(service);
      expect(started).toEqual(['first']);
      expect(asked()).toMatchObject({ renewEarly: true, idempotencyKey: 'key-1' });
    });

    it('keeps every key, with what each one asked for', async () => {
      const service = makeScheduler();
      await service.triggerRefreshOrWait('first', 'ordinary', {});
      await service.triggerRefreshOrWait('first', 'early', early);
      await service.triggerRefreshOrWait('first', 'early', early);
      await release(service);
      expect(asked()).toMatchObject({ renewEarly: true, idempotencyKey: 'early' });
      expect(bound()).toEqual([['first', 'ordinary', false]]);
    });

    it('is refused when it uses the same key for something else', async () => {
      const service = makeScheduler();
      await service.triggerRefreshOrWait('first', 'key-1', early);
      await expect(service.triggerRefreshOrWait('first', 'key-1', {})).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
      addApp('second');
      await expect(service.triggerRefreshOrWait('second', 'key-1', early)).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    });

    it('starts at once with everything that was asked when there is room now', async () => {
      const service = makeScheduler();
      await service.triggerRefreshOrWait('first', 'key-1', early);
      queueSize = 1;
      await service.triggerRefreshOrWait('first', null, {});
      expect(asked()).toMatchObject({ renewEarly: true, idempotencyKey: 'key-1' });
      await finish('first');
      expect(started).toEqual(['first']);
    });

    it('waits for a check that would find nothing to do, and then renews early', async () => {
      const service = makeScheduler();
      queueSize = 1;
      await service.triggerRefreshOrWait('first', null, {});
      expect(await service.triggerRefreshOrWait('first', 'key-1', early)).toBe('waiting');
      running.get('first')!({ status: 'completed', outcome: 'not_needed' });
      running.delete('first');
      await settle();
      expect(started).toEqual(['first', 'first']);
      expect(asked()).toMatchObject({ renewEarly: true });
    });
  });

  it('lets a running renewal finish when the setting goes off, and starts nothing after it', async () => {
    addApp('first');
    addApp('second');
    const service = makeScheduler();
    service.start();
    await settle();
    expect(started).toEqual(['first']);

    service.updateConfig({ enabled: false });
    await finish('first');
    expect(webhook).toHaveBeenCalledWith('refresh.success', expect.anything());
    expect(Date.parse(apps[0].expiresAt)).toBeGreaterThan(Date.now() + HOUR);
    accounts[0].status = 'active';
    service.accountsChanged('account-1');
    service.appsChanged();
    service.devicesChanged();
    await vi.advanceTimersByTimeAsync(3 * CHECK);
    expect(started).toEqual(['first']);

    service.updateConfig({ enabled: true });
    await settle();
    expect(started).toEqual(['first', 'second']);
  });

  it('is used for only the due apps too', async () => {
    for (const id of ['a', 'b', 'c']) addApp(id);
    addApp('later', { expiresAt: new Date(Date.now() + 6 * 24 * HOUR).toISOString() });
    addApp('older', { renewalRepairRequired: true });
    queueSize = 2;
    const scheduler = makeScheduler();
    scheduler.updateConfig({ enabled: false });
    const result = await triggerRefreshAllActiveApps({ scheduler, db: (scheduler as any).db } as any, { onlyDue: true });
    expect(result).toMatchObject({ triggered: 3, needsReview: 1, errors: [] });
    expect(started).toEqual(['a', 'b']);
  });
});

describe('Refresh All', () => {
  it('leaves out apps that need a review and says so, and lets the rest wait for a place', async () => {
    for (const id of ['a', 'b', 'c']) addApp(id);
    addApp('older', { renewalRepairRequired: true });
    addApp('off', { status: 'deactivated' });
    queueSize = 2;
    const scheduler = makeScheduler();
    scheduler.updateConfig({ enabled: false });
    scheduler.start();
    const result = await triggerRefreshAllActiveApps({ scheduler, db: (scheduler as any).db } as any);
    expect(result).toMatchObject({ triggered: 3, alreadyRunning: 0, needsReview: 1, skipped: 1, errors: [] });
    expect(started).toEqual(['a', 'b']);
    expect(webhook).not.toHaveBeenCalled();
    await finish('a');
    expect(started).toEqual(['a', 'b', 'c']);
  });
});

describe('the saved setting', () => {
  it('starts and stops the checks, whatever the state was before', async () => {
    addApp('first');
    const service = makeScheduler();
    service.updateConfig({ enabled: false });
    service.start();
    expect(service.getSnapshot()).toMatchObject({ enabled: false, running: false });
    service.updateConfig({ enabled: true });
    await settle();
    expect(service.getSnapshot()).toMatchObject({ enabled: true, running: true });
    expect(started).toEqual(['first']);
    service.updateConfig({ enabled: false });
    expect(service.getSnapshot().running).toBe(false);
    service.updateConfig({ enabled: true, checkIntervalMs: 60_000 });
    service.updateConfig({ checkIntervalMs: 120_000 });
    expect(vi.getTimerCount()).toBe(1);
  });

  it('starts nothing in a program that never started background work', () => {
    const service = makeScheduler();
    service.updateConfig({ enabled: true });
    expect(service.getSnapshot().running).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('falls back to the normal value for each saved one that makes no sense, and keeps the rest', () => {
    settings.set('scheduler_config', JSON.stringify({ enabled: 'yes', checkIntervalMs: 0, refreshThresholdMs: 24 * HOUR }));
    expect(makeScheduler().getSnapshot()).toMatchObject({ enabled: true, checkIntervalMs: CHECK, refreshThresholdMs: 24 * HOUR });
    settings.set('scheduler_config', '{');
    expect(makeScheduler().getSnapshot()).toMatchObject({ enabled: true, checkIntervalMs: CHECK, refreshThresholdMs: 48 * HOUR });
  });

  it.each([
    [{ checkIntervalMs: 0 }, false], [{ checkIntervalMs: -5 }, false], [{ refreshThresholdMs: 0 }, false], [{ refreshThresholdMs: 30 * 24 * HOUR }, false],
    [{ enabled: true, checkIntervalMs: 60_000, refreshThresholdMs: 24 * HOUR }, true],
  ])('checks a change the same way: %j', async (body, accepted) => {
    const req: any = { body };
    const res: any = { status: vi.fn(() => res), json: vi.fn(() => res) };
    const next = vi.fn();
    await validators.schedulerUpdate(req, res, next);
    expect(next.mock.calls.length > 0 && !next.mock.calls[0][0] && !res.status.mock.calls.length).toBe(accepted);
    if (accepted) expect(req.body).toEqual(body);
  });
});

describe('one door for work that nobody pressed', () => {
  const YES_NO = [true, false];
  const cases = YES_NO.flatMap(isOn => (['signed in', 'signed out', 'waits for a code', 'locked'] as const).flatMap(account => YES_NO.flatMap(hasCertificate => YES_NO.flatMap(hasPhone =>
    (['over', 'its own', 'before a sign-in', 'for the answer of Apple'] as const).flatMap(wait => YES_NO.map(isFree => ({ isOn, account, hasCertificate, hasPhone, wait, isFree })))))));
  /** The first of these that holds the app up is what every page says. */
  const expected = (now: typeof cases[number]) => now.account === 'locked' ? 'unlock' : now.account !== 'signed in' ? 'sign-in' : !now.hasCertificate ? 'certificate'
    : !now.isOn ? 'owner' : !now.hasPhone ? 'phone' : ({ over: null, 'its own': 'retry', 'before a sign-in': 'sign-in-pause', 'for the answer of Apple': 'apple-answer' } as const)[now.wait];

  it.each(cases)('the page, the check and the phone in the background say the same: %j', async (now) => {
    Object.assign(accounts[0], { teamId: 'TEAM' });
    checkCertificates.mockReset().mockResolvedValue(undefined);
    addApp('first', { deviceUdid: 'phone-1' });
    addApp('other', { deviceUdid: 'phone-2', expiresAt: new Date(Date.now() + 2 * HOUR).toISOString() });
    // Not due yet. It ran into the pause, and that holds for every app of the account.
    addApp('third', { deviceUdid: 'phone-2', expiresAt: new Date(Date.now() + 6 * 24 * HOUR).toISOString() });
    const message = now.hasCertificate ? 'made-up fault' : new CertificateMissingError('Apple no longer shows it.').message;
    const at = new Date().toISOString();
    const pause = describeError(new SignInPausedError('Apple wants SideLink to wait. The next sign-in is possible at', formatWhen(Date.now() + HOUR), 'Trying more often makes it take longer.'));
    const isPaused = now.wait === 'before a sign-in';
    if (isPaused) pausedUntil = { 'account-1': Date.now() + HOUR };
    if (now.wait === 'for the answer of Apple') askedToEndAt = at;
    settings.set('scheduler_config', JSON.stringify({ enabled: now.isOn }));
    settings.set('scheduler_refresh_errors', JSON.stringify({ first: { message, at }, ...(isPaused ? { third: { message: pause, at } } : {}) }));
    settings.set('scheduler_retries', JSON.stringify({ first: { attempt: 1, nextAtMs: Date.now() + (['its own', 'before a sign-in'].includes(now.wait) ? 10 * 60_000 : 0), error: message }, ...(isPaused ? { third: { attempt: 0, nextAtMs: Date.now(), error: pause } } : {}) }));
    if (!now.hasPhone) phones = ['phone-2'];
    /** A lock and an open code are not in the database. */
    const comeToThis = () => {
      if (now.account === 'signed out') accounts[0].status = 'session_expired';
      else if (now.account !== 'signed in') live = { 'account-1': now.account === 'locked' ? 'locked' : 'requires_2fa' };
    };
    const service = makeScheduler();
    // The other app has the same Apple Account, and somebody renews it.
    if (!now.isFree) await service.triggerRefresh('other');
    comeToThis();

    const { waitsFor, nextTryAt } = service.getAutoRefreshStates()[0];
    expect(waitsFor).toBe(expected(now));
    const inMs = waitsFor === 'retry' ? 10 * 60_000 : waitsFor === 'apple-answer' ? 5 * 60_000 : waitsFor === 'sign-in-pause' || (waitsFor === 'sign-in' && isPaused) ? HOUR : null;
    expect(nextTryAt).toBe(inMs === null ? null : new Date(Date.now() + inMs).toISOString());
    const mayStart = waitsFor === null && now.isFree;
    const answer = await service.renewByItself('first', 'key');
    expect(answer.disposition).toBe(mayStart ? 'accepted' : 'waiting');
    expect(started.includes('first')).toBe(mayStart);

    // The same for the check.
    service.stop();
    started = [];
    running = new Map();
    const fresh = makeScheduler();
    if (!now.isFree) { accounts[0].status = 'active'; live = {}; await fresh.triggerRefresh('other'); comeToThis(); }
    fresh.start();
    await settle();
    expect(started.includes('first')).toBe(mayStart);
  });
});

it.each(['requires_2fa', 'locked', 'unauthenticated'])('an account that only waits right now, %s, has not signed in when that ends: the waits of its apps stay', async (status) => {
  addApp('first');
  const at = new Date().toISOString();
  settings.set('scheduler_refresh_errors', JSON.stringify({ first: { message: 'made-up fault', at } }));
  settings.set('scheduler_retries', JSON.stringify({ first: { attempt: 1, nextAtMs: Date.now() + 10 * 60_000, error: 'made-up fault' } }));
  live = { 'account-1': status };
  const service = makeScheduler();
  service.start();
  await settle();
  // A code goes another way, or nobody enters it, and every page and the scheduler hear of that.
  service.accountsChanged();
  live = {};
  service.accountsChanged();
  await settle();
  expect(service.getAutoRefreshStates()[0]).toMatchObject({ waitsFor: 'retry', lastError: 'made-up fault' });
  expect(started).toEqual([]);
});

describe('a phone that appears', () => {
  it('gets its due app renewed at once, not at the next check', async () => {
    addApp('first');
    phones = [];
    const service = makeScheduler();
    service.start();
    await settle();
    expect(started).toEqual([]);
    phones = ['phone-1'];
    service.devicesChanged();
    await settle();
    expect(started).toEqual(['first']);
  });

  it('is tried once per check when it comes and goes', async () => {
    addApp('first');
    phones = [];
    const service = makeScheduler();
    service.start();
    for (let i = 0; i < 10; i++) {
      phones = ['phone-1'];
      service.devicesChanged();
      await settle();
      if (running.has('first')) await finish('first', { status: 'failed', error: 'The device is not connected. Connect it with a cable, or bring it to the same Wi-Fi, and try again.' });
      phones = [];
      service.devicesChanged();
    }
    expect(started).toEqual(['first']);
  });

  it('starts nothing while automatic renewal is off', async () => {
    addApp('first');
    const service = makeScheduler();
    service.updateConfig({ enabled: false });
    service.start();
    service.devicesChanged();
    service.accountsChanged();
    await settle();
    expect(started).toEqual([]);
  });
});

describe('the app context', () => {
  it('tells the scheduler about phones, accounts and ended jobs', async () => {
    vi.useRealTimers();
    const { mkdtempSync, rmSync } = await import('node:fs');
    const listeners: Array<(job: any) => void> = [];
    pipeline.onPipelineUpdate.mockImplementation(listener => { listeners.push(listener); return () => { listeners.length = 0; }; });
    const { createAppContext } = await import('../src/server/context');
    const dataDir = mkdtempSync(path.join(tmpdir(), 'sidelink-wiring-'));
    const ctx = createAppContext({ dataDir, encryption: createEncryptionProvider('a made-up secret'), allowPhysicalDeviceIO: false });
    const calls = (['devicesChanged', 'accountsChanged', 'placeFreed', 'appsChanged'] as const).map(name => vi.spyOn(ctx.scheduler, name));
    (ctx.devices as any).notifyListeners([]);
    (ctx.appleAccounts as any).notifyChange();
    for (const status of ['running', 'completed']) for (const listener of listeners) listener({ status });
    const { notifyInstalledAppsChanged } = await import('../src/server/services/installed-app-events');
    notifyInstalledAppsChanged([]);
    expect(calls.map(spy => spy.mock.calls.length)).toEqual([1, 1, 1, 1]);
    ctx.shutdown();
    notifyInstalledAppsChanged([]);
    expect(calls[3].mock.calls.length).toBe(1);
    expect(listeners).toEqual([]);
    rmSync(dataDir, { recursive: true, force: true });
  });
});
