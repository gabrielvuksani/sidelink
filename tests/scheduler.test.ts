import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { InstallJob } from '../src/shared/types';

const startInstallPipelineWithDisposition = vi.fn();
const awaitJobTerminal = vi.fn();
const findIdempotentInstallJob = vi.fn();
const findIdempotentOperationJob = vi.fn();
const bindInstallJobIdempotencyKey = vi.fn();

vi.mock('../src/server/pipeline/pipeline', () => ({
  startInstallPipelineWithDisposition,
  awaitJobTerminal,
  findIdempotentInstallJob,
  findIdempotentOperationJob,
  bindInstallJobIdempotencyKey,
}));

function makeJob(status: InstallJob['status'], error: string | null = null): InstallJob {
  return {
    id: 'job-1',
    accountId: 'acc-1',
    ipaId: 'ipa-1',
    deviceUdid: 'device-1',
    includeExtensions: false,
    bundleIdStrategy: 'randomized',
    customDisplayName: null,
    receiptAppName: 'Demo',
    operation: 'refresh',
    installedAppId: 'inst-1',
    outcomeReconciledAt: null,
    status,
    currentStep: null,
    steps: [],
    error,
    revision: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function makeDeps() {
  const now = new Date();
  const nearExpiry = new Date(now.getTime() + 30 * 60 * 1000).toISOString();

  const installedApp = {
    id: 'inst-1',
    bundleId: 'com.demo.app',
    originalBundleId: 'com.demo.app',
    appName: 'Demo App',
    appVersion: '1.0.0',
    deviceUdid: 'device-1',
    expiresAt: nearExpiry,
    installedAt: now.toISOString(),
    lastRefreshAt: null,
    refreshCount: 0,
    status: 'active' as const,
    accountId: 'acc-1',
    ipaId: 'ipa-1',
    profileId: 'profile-1',
    certificateId: 'cert-1',
    signedIpaPath: '/tmp/demo.ipa',
  };

  const db = {
    getSetting: vi.fn<(key: string) => string | null>(() => null),
    setSetting: vi.fn(),
    listInstalledApps: vi.fn(() => [installedApp]),
    appsInProgress: () => new Set(),
    getAppleAccount: vi.fn(() => ({ id: 'acc-1', status: 'active' })),
    getInstalledApp: vi.fn((id: string) => id === installedApp.id ? installedApp : null),
    listAppleAccounts: vi.fn(() => [{ id: 'acc-1', status: 'active' }]),
    listCertificatesInDoubt: vi.fn(() => []),
    listCertificateMetadata: vi.fn(() => []),
    getIdempotencyFingerprint: vi.fn(() => null),
    listUnreconciledRefreshJobs: vi.fn<() => InstallJob[]>(() => []),
    markJobOutcomeReconciled: vi.fn(),
  };

  const logs = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };

  const devices = {
    list: vi.fn(() => [{ udid: 'device-1' }]),
  };

  return { db, logs, devices };
}

describe('SchedulerService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    startInstallPipelineWithDisposition.mockResolvedValue({
      disposition: 'created',
      job: makeJob('queued'),
    });
    awaitJobTerminal.mockImplementation(() => new Promise(() => {}));
    findIdempotentInstallJob.mockReturnValue(null);
    findIdempotentOperationJob.mockReturnValue(null);
    bindInstallJobIdempotencyKey.mockImplementation((_db, job) => job);
  });

  it('marks installs as needing refresh near expiry', async () => {
    const { SchedulerService } = await import('../src/server/services/scheduler-service');
    const { db, logs, devices } = makeDeps();
    const service = new SchedulerService({ accounts: { get: db.getAppleAccount } } as any, db as any, logs as any, devices as any);

    const states = service.getAutoRefreshStates();
    expect(states).toHaveLength(1);
    expect(states[0].needsRefresh).toBe(true);
    expect(states[0].isExpired).toBe(false);
  });

  it('returns a queued receipt and keeps refresh active until durable completion', async () => {
    const outcome = deferred<InstallJob>();
    awaitJobTerminal.mockReturnValue(outcome.promise);
    const { SchedulerService } = await import('../src/server/services/scheduler-service');
    const { db, logs, devices } = makeDeps();
    const service = new SchedulerService({ accounts: { get: db.getAppleAccount } } as any, db as any, logs as any, devices as any);
    const fireWebhook = vi.spyOn(service as any, 'fireWebhook').mockResolvedValue(undefined);

    const receipt = await service.triggerRefresh('inst-1');

    expect(receipt).toEqual({ disposition: 'accepted', job: makeJob('queued') });
    expect(service.getSnapshot().pendingRefreshCount).toBe(1);
    expect(service.getAutoRefreshStates()[0].refreshInProgress).toBe(true);
    expect(fireWebhook).not.toHaveBeenCalled();

    outcome.resolve(makeJob('completed'));
    await vi.waitFor(() => expect(service.getSnapshot().pendingRefreshCount).toBe(0));
    expect(service.getAutoRefreshStates()[0].lastError).toBeNull();
    expect(fireWebhook).toHaveBeenCalledWith('refresh.success', {
      appName: 'Demo App',
      bundleId: 'com.demo.app',
      jobId: 'job-1',
    });
    expect(db.markJobOutcomeReconciled).toHaveBeenCalledWith('job-1', expect.any(String));
  });

  it('passes on an early renewal only when it was asked for', async () => {
    const { SchedulerService } = await import('../src/server/services/scheduler-service');
    const { db, logs, devices } = makeDeps();
    const early = new SchedulerService({ accounts: { get: db.getAppleAccount } } as any, db as any, logs as any, devices as any);
    await early.triggerRefresh('inst-1', null, { renewEarly: true });
    const ordinary = new SchedulerService({ accounts: { get: db.getAppleAccount } } as any, db as any, logs as any, devices as any);
    await ordinary.triggerRefresh('inst-1');
    expect(startInstallPipelineWithDisposition.mock.calls.map(([, params]) => params.renewEarly)).toEqual([true, undefined]);
  });

  it('does not replay an ordinary refresh as an early renewal', async () => {
    const { SchedulerService } = await import('../src/server/services/scheduler-service');
    const { db, logs, devices } = makeDeps();
    findIdempotentOperationJob.mockReturnValue(makeJob('completed'));
    const service = new SchedulerService({ accounts: { get: db.getAppleAccount } } as any, db as any, logs as any, devices as any);
    await expect(service.triggerRefresh('inst-1', 'same-key', { renewEarly: true })).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    await expect(service.triggerRefresh('inst-1', 'same-key')).resolves.toMatchObject({ job: { id: 'job-1' } });
  });

  it('persists a terminal refresh failure without emitting success', async () => {
    const outcome = deferred<InstallJob>();
    awaitJobTerminal.mockReturnValue(outcome.promise);
    const { SchedulerService } = await import('../src/server/services/scheduler-service');
    const { db, logs, devices } = makeDeps();
    const service = new SchedulerService({ accounts: { get: db.getAppleAccount } } as any, db as any, logs as any, devices as any);
    const fireWebhook = vi.spyOn(service as any, 'fireWebhook').mockResolvedValue(undefined);

    await service.triggerRefresh('inst-1');
    expect(service.getAutoRefreshStates()[0].lastError).toBeNull();

    const privateFailure = 'Apple session expired; Cookie: session-secret';
    outcome.resolve(makeJob('failed', privateFailure));
    await vi.waitFor(() => expect(service.getAutoRefreshStates()[0].lastError).toBe(privateFailure));

    expect(service.getSnapshot().pendingRefreshCount).toBe(0);
    expect(fireWebhook).toHaveBeenCalledWith('refresh.failed', {
      appName: 'Demo App',
      bundleId: 'com.demo.app',
      error: 'Apple wants you to sign in again',
      errorCode: 'authentication_required',
      jobId: 'job-1',
    });
    expect(JSON.stringify(fireWebhook.mock.calls)).not.toContain('session-secret');
    expect(fireWebhook).not.toHaveBeenCalledWith('refresh.success', expect.anything());
    expect(db.setSetting).toHaveBeenCalledWith(
      'scheduler_refresh_errors',
      expect.stringContaining(privateFailure),
    );
    expect(db.markJobOutcomeReconciled).toHaveBeenCalledWith('job-1', expect.any(String));
  });

  it('deduplicates concurrent refresh requests and returns the active job', async () => {
    const enqueue = deferred<InstallJob>();
    startInstallPipelineWithDisposition.mockReturnValue(
      enqueue.promise.then((job) => ({ disposition: 'created', job })),
    );
    const { SchedulerService } = await import('../src/server/services/scheduler-service');
    const { db, logs, devices } = makeDeps();
    const service = new SchedulerService({ accounts: { get: db.getAppleAccount } } as any, db as any, logs as any, devices as any);

    const first = service.triggerRefresh('inst-1');
    const duplicate = service.triggerRefresh('inst-1');
    enqueue.resolve(makeJob('queued'));

    await expect(first).resolves.toEqual({ disposition: 'accepted', job: makeJob('queued') });
    await expect(duplicate).resolves.toEqual({ disposition: 'already_running', job: makeJob('queued') });
    expect(startInstallPipelineWithDisposition).toHaveBeenCalledTimes(1);
  });

  it('deduplicates after acceptance while the durable job remains nonterminal', async () => {
    const outcome = deferred<InstallJob>();
    awaitJobTerminal.mockReturnValue(outcome.promise);
    const { SchedulerService } = await import('../src/server/services/scheduler-service');
    const { db, logs, devices } = makeDeps();
    const service = new SchedulerService({ accounts: { get: db.getAppleAccount } } as any, db as any, logs as any, devices as any);

    await expect(service.triggerRefresh('inst-1')).resolves.toMatchObject({ disposition: 'accepted' });
    await expect(service.triggerRefresh('inst-1')).resolves.toEqual({
      disposition: 'already_running',
      job: makeJob('queued'),
    });
    expect(startInstallPipelineWithDisposition).toHaveBeenCalledTimes(1);

    outcome.resolve(makeJob('completed'));
    await vi.waitFor(() => expect(service.getSnapshot().pendingRefreshCount).toBe(0));
  });

  it('replays a durable terminal refresh without a second outcome observer or webhook', async () => {
    const completed = { ...makeJob('completed'), outcomeReconciledAt: '2026-01-01T01:00:00.000Z' };
    findIdempotentOperationJob.mockReturnValue(completed);
    const { SchedulerService } = await import('../src/server/services/scheduler-service');
    const { db, logs, devices } = makeDeps();
    const service = new SchedulerService({ accounts: { get: db.getAppleAccount } } as any, db as any, logs as any, devices as any);
    const fireWebhook = vi.spyOn(service as any, 'fireWebhook').mockResolvedValue(undefined);

    await expect(service.triggerRefresh('inst-1', 'refresh-request-1')).resolves.toEqual({
      disposition: 'accepted',
      job: completed,
    });

    expect(startInstallPipelineWithDisposition).not.toHaveBeenCalled();
    expect(awaitJobTerminal).not.toHaveBeenCalled();
    expect(db.markJobOutcomeReconciled).not.toHaveBeenCalled();
    expect(fireWebhook).not.toHaveBeenCalled();
  });

  it('durably binds a new key coalesced onto an active refresh before returning it', async () => {
    const outcome = deferred<InstallJob>();
    awaitJobTerminal.mockReturnValue(outcome.promise);
    const { SchedulerService } = await import('../src/server/services/scheduler-service');
    const { db, logs, devices } = makeDeps();
    const service = new SchedulerService({ accounts: { get: db.getAppleAccount } } as any, db as any, logs as any, devices as any);
    const fireWebhook = vi.spyOn(service as any, 'fireWebhook').mockResolvedValue(undefined);

    await expect(service.triggerRefresh('inst-1')).resolves.toMatchObject({ disposition: 'accepted' });
    await expect(service.triggerRefresh('inst-1', 'coalesced-request')).resolves.toEqual({
      disposition: 'already_running',
      job: makeJob('queued'),
    });
    expect(bindInstallJobIdempotencyKey).toHaveBeenCalledWith(
      db,
      makeJob('queued'),
      expect.objectContaining({
        operation: 'refresh',
        installedAppId: 'inst-1',
        idempotencyKey: 'coalesced-request',
      }),
      'coalesced-request',
    );

    outcome.resolve(makeJob('completed'));
    await vi.waitFor(() => expect(service.getSnapshot().pendingRefreshCount).toBe(0));
    expect(fireWebhook).toHaveBeenCalledTimes(1);

    findIdempotentOperationJob.mockReturnValue({
      ...makeJob('completed'),
      outcomeReconciledAt: '2026-01-01T01:00:00.000Z',
    });
    await expect(service.triggerRefresh('inst-1', 'coalesced-request')).resolves.toMatchObject({
      disposition: 'accepted',
      job: { id: 'job-1' },
    });
    expect(startInstallPipelineWithDisposition).toHaveBeenCalledTimes(1);
    expect(awaitJobTerminal).toHaveBeenCalledTimes(1);
    expect(fireWebhook).toHaveBeenCalledTimes(1);
  });

  it('throws for unknown install id', async () => {
    const { SchedulerService } = await import('../src/server/services/scheduler-service');
    const { db, logs, devices } = makeDeps();
    const service = new SchedulerService({ accounts: { get: db.getAppleAccount } } as any, db as any, logs as any, devices as any);

    await expect(service.triggerRefresh('missing')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('does not count an absent phone as a failure, and renews as soon as a check finds it', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));

    const { SchedulerService } = await import('../src/server/services/scheduler-service');
    const { db, logs } = makeDeps();
    let connected = false;
    const devices = {
      list: vi.fn(() => (connected ? [{ udid: 'device-1' }] : [])),
    };

    const service = new SchedulerService({ accounts: { get: db.getAppleAccount } } as any, db as any, logs as any, devices as any);

    (service as any).tick();
    (service as any).tick();
    expect(startInstallPipelineWithDisposition).not.toHaveBeenCalled();
    expect(db.setSetting).not.toHaveBeenCalled();

    connected = true;
    (service as any).tick();
    expect(startInstallPipelineWithDisposition).toHaveBeenCalledWith(expect.anything(), {
      accountId: 'acc-1',
      ipaId: 'ipa-1',
      deviceUdid: 'device-1',
      operation: 'refresh',
      installedAppId: 'inst-1',
      isByItself: true,
    });

    vi.useRealTimers();
  });

  it('reconciles a refresh recovered as failed before a disabled scheduler returns', async () => {
    const { SchedulerService } = await import('../src/server/services/scheduler-service');
    const { db, logs, devices } = makeDeps();
    const recoveredJob = makeJob('failed', 'SideLink was restarted in the middle of this. Start it again.');
    db.getSetting.mockImplementation((key: string) => key === 'scheduler_config'
      ? JSON.stringify({ enabled: false, checkIntervalMs: 60_000, refreshThresholdMs: 86_400_000 })
      : null);
    db.listUnreconciledRefreshJobs.mockReturnValue([recoveredJob]);

    const service = new SchedulerService({ accounts: { get: db.getAppleAccount } } as any, db as any, logs as any, devices as any);
    const fireWebhook = vi.spyOn(service as any, 'fireWebhook').mockResolvedValue(undefined);

    service.start();

    expect(service.getAutoRefreshStates()[0].lastError).toBe(recoveredJob.error);
    expect(fireWebhook).toHaveBeenCalledWith('refresh.failed', {
      appName: 'Demo App',
      bundleId: 'com.demo.app',
      error: 'The renewal failed',
      errorCode: 'refresh_pipeline_failed',
      jobId: 'job-1',
    });
    expect(db.markJobOutcomeReconciled).toHaveBeenCalledWith('job-1', expect.any(String));
  });
});

describe('scheduler truthful no-op outcomes', () => {
  it('does not publish renewal success or clear errors for a durable not-needed receipt', async () => {
    const { SchedulerService } = await import('../src/server/services/scheduler-service');
    const { db, logs, devices } = makeDeps();
    const service = new SchedulerService({ accounts: { get: db.getAppleAccount } } as any, db as any, logs as any, devices as any);
    const webhook = vi.spyOn(service as any, 'fireWebhook').mockResolvedValue(undefined);
    const job = { ...makeJob('completed'), outcome: 'not_needed' as const, outcomeReason: 'not_due' as const };
    (service as any).reconcileRefreshOutcome(db.getInstalledApp('inst-1'), job);
    expect(webhook).not.toHaveBeenCalled();
    expect(db.setSetting).not.toHaveBeenCalled();
    expect(db.markJobOutcomeReconciled).toHaveBeenCalledWith(job.id, expect.any(String));
  });

  it('excludes deactivated apps even after expiry', async () => {
    const { SchedulerService } = await import('../src/server/services/scheduler-service');
    const { db, logs, devices } = makeDeps();
    const app = db.getInstalledApp('inst-1')!;
    Object.assign(app, { status: 'deactivated', expiresAt: new Date(Date.now() - 86400_000).toISOString() });
    const service = new SchedulerService({ accounts: { get: db.getAppleAccount } } as any, db as any, logs as any, devices as any);
    expect(service.getAutoRefreshStates()[0]).toMatchObject({ isExpired: true, needsRefresh: false });
  });

  it('does not queue automatic renewals for records that need explicit repair', async () => {
    const { SchedulerService } = await import('../src/server/services/scheduler-service');
    const { db, logs, devices } = makeDeps();
    Object.assign(db.getInstalledApp('inst-1')!, { renewalRepairRequired: true, expiresAt: new Date(Date.now() + 3600_000).toISOString() });
    const service = new SchedulerService({ accounts: { get: db.getAppleAccount } } as any, db as any, logs as any, devices as any);
    expect(service.getAutoRefreshStates()[0]).toMatchObject({ needsRefresh: false });
  });

  describe('an app an older version installed', () => {
    async function setup(expiresInMs: number) {
      const { SchedulerService } = await import('../src/server/services/scheduler-service');
      const { db, logs, devices } = makeDeps();
      const settings = new Map<string, string>();
      db.getSetting.mockImplementation((key) => settings.get(key) ?? null);
      db.setSetting.mockImplementation((key: string, value: string) => { settings.set(key, value); });
      devices.list.mockReturnValue([]);
      const app = db.getInstalledApp('inst-1')!;
      Object.assign(app, { renewalRepairRequired: true, expiresAt: new Date(Date.now() + expiresInMs).toISOString() });
      const fireWebhook = vi.spyOn(SchedulerService.prototype as any, 'fireWebhook').mockResolvedValue(undefined);
      const start = () => new SchedulerService({ accounts: { get: db.getAppleAccount } } as any, db as any, logs as any, devices as any);
      return { app, fireWebhook, start };
    }
    const HOUR = 3_600_000;

    it('sends the failed renewal notice once when expiry is near, even after a restart', async () => {
      const { app, fireWebhook, start } = await setup(47 * HOUR);
      const service = start();
      await (service as any).tick();
      await (service as any).tick();
      await (start() as any).tick();
      expect(fireWebhook.mock.calls).toEqual([['refresh.failed', {
        appName: 'Demo App', bundleId: 'com.demo.app', jobId: null,
        error: 'Renewal settings need a review', errorCode: 'review_required',
      }]]);
      expect(service.getAutoRefreshStates()[0].lastError).toMatch(/cannot renew this app yet\. Review its settings/);
      expect(startInstallPipelineWithDisposition).not.toHaveBeenCalled();

      // The review renews the app, so the notice is out of date.
      Object.assign(app, { renewalRepairRequired: false, lastRefreshAt: new Date(Date.now() + 1).toISOString() });
      expect(service.getAutoRefreshStates()[0].lastError).toBeNull();
      fireWebhook.mockRestore();
    });

    it('stays quiet while expiry is far off or the app is deactivated', async () => {
      const { app, fireWebhook, start } = await setup(5 * 24 * HOUR);
      await (start() as any).tick();
      Object.assign(app, { status: 'deactivated', expiresAt: new Date(Date.now() + HOUR).toISOString() });
      await (start() as any).tick();
      expect(fireWebhook).not.toHaveBeenCalled();
      fireWebhook.mockRestore();
    });
  });
});
