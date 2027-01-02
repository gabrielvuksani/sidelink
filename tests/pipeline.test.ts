import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { buildPlist } from '../src/server/utils/plist';
import { signIpa } from '../src/server/signing';
import { installAgainText } from '../src/shared/renewal-due';
import type { InstalledApp, InstallRecipe } from '../src/shared/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createNotices } from '../src/desktop/notices';
import { projectDailyOperations } from '../src/server/services/daily-operations-projector';
import { Apple2FARequiredError, CertificateNotYetError, ProvisioningError, WeeklyAppIdLimitError } from '../src/server/utils/errors';
import { formatTime } from '../src/shared/format-day';
import { Press } from '../src/server/apple/press';
import { AppleAccountService } from '../src/server/services/apple-account-service';
import { answerRenewal } from '../src/server/services/install-recipe';
import { IpaService } from '../src/server/services/ipa-service';
import {
  awaitJobTerminal,
  cancelJob,
  isJobWaitingFor2FA,
  onPipelineJobLog,
  onPipelineUpdate,
  recoverStalledJobs,
  startInstallPipeline,
  submitJobTwoFA,
} from '../src/server/pipeline/pipeline';
import { getInstallPipelineCommandFingerprint } from '../src/server/utils/idempotency';
import { writeApp } from './support/app-file';
import { realProgram } from './support/programs';

vi.mock('../src/server/signing', async importOriginal => ({
  ...await importOriginal<typeof import('../src/server/signing')>(),
  rehearseSigning: vi.fn(async () => {}),
  signIpa: vi.fn(async ({ app }: { app: { workDir: string } }) => ({ signedIpaPath: `${app.workDir}/signed.ipa` })),
}));

const fixtureRoots: string[] = [];

function writeFixtureIpa(ipaPath: string, versions: Record<string, string>): void {
  const widget = Buffer.from(buildPlist({ CFBundleIdentifier: 'com.example.demo.widget', CFBundleExecutable: 'Widget' }));
  writeApp(ipaPath, 'Demo', { CFBundleIdentifier: 'com.example.demo', ...versions }, { 'PlugIns/Widget.appex/Info.plist': widget, 'PlugIns/Widget.appex/Widget': realProgram(true) });
}
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const JOB_LOG_POISON_CASES = [
  { value: 'Bearer bearer-secret', forbidden: ['bearer-secret'] },
  { value: 'password=hunter2', forbidden: ['hunter2'] },
  { value: 'owner@example.com', forbidden: ['owner@example.com', 'o***@example.com'] },
  { value: 'C:\\Users\\alice\\Secrets\\signed.ipa', forbidden: ['alice', 'signed.ipa'] },
  { value: '\\\\server\\share\\signed.ipa', forbidden: ['server', 'share', 'signed.ipa'] },
  { value: 'ENOENT:/Users/alice/secret.ipa', forbidden: ['/Users', 'alice', 'secret.ipa'] },
  { value: 'file:///Users/alice/secret.ipa', forbidden: ['file://', '/Users', 'alice', 'secret.ipa'] },
  {
    value: 'https://alice:pw@example.com/api?token=topsecret',
    forbidden: ['alice:pw', 'example.com', 'topsecret'],
  },
  { value: 'verification code is 123456', forbidden: ['123456'] },
  { value: 'otp=654321', forbidden: ['654321'] },
  { value: 'OTP code is 112233', forbidden: ['112233'] },
] as const;

const JOB_LOG_SECURITY_REVIEW_CASES = [
  {
    name: 'verification code with an is-colon connector',
    value: 'Your verification code is: 123456',
    forbidden: ['123456'],
  },
  {
    name: 'grouped two-factor code',
    value: '2FA code: 123 456',
    forbidden: ['123 456'],
  },
  {
    name: 'quoted POSIX path containing spaces',
    value: 'Signing "/Users/alice/My Secret App/signed.ipa"',
    forbidden: ['/Users', 'alice', 'My Secret App', 'signed.ipa'],
  },
  {
    name: 'unquoted POSIX path containing spaces',
    value: 'Signing /Users/alice/My Secret App/signed.ipa now',
    forbidden: ['/Users', 'alice', 'My Secret App', 'signed.ipa'],
  },
  {
    name: 'file URL containing spaces',
    value: 'Signing file:///Users/alice/My Secret App/signed.ipa now',
    forbidden: ['file://', '/Users', 'alice', 'My Secret App', 'signed.ipa'],
  },
] as const;

/** They can hold any six digits, and then a code seems to be there that is not. */
const withoutRandomNumbers = (text: string) => text.replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, '');

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

/** As the database gives an app: with the answer whether SideLink can renew it. */
const answered = <T extends InstalledApp | null>(db: ReturnType<typeof createDb>, app: T): T => app && { ...app,
  ...answerRenewal(app, { accountTeam: db.account.teamId, signedBy: [], isFileGone: app.ipaId === null, otherFile: db.noteOtherFile.mock.calls.at(-1)?.[1] ?? null }) };

function createDb() {
  const jobs = new Map<string, any>();
  const jobLogs = new Map<string, any[]>();
  const idempotencyReceipts = new Map<string, { jobId: string; fingerprint: string }>();

  return {
    account: { id: 'acc-1', teamId: 'TEAM123', accountType: 'free' },
    createJob: vi.fn((job: any) => {
      job.revision ??= 0;
      jobs.set(job.id, clone(job));
    }),
    admitJob: vi.fn((
      job: any,
      limits: { global: number; perDevice: number },
      idempotency?: { key: string; commandFingerprint: string },
    ) => {
      if (idempotency) {
        const receipt = idempotencyReceipts.get(idempotency.key);
        if (receipt) {
          if (receipt.fingerprint !== idempotency.commandFingerprint) {
            return { disposition: 'conflict' as const };
          }
          return { disposition: 'replayed' as const, job: clone(jobs.get(receipt.jobId)) };
        }
      }
      const active = [...jobs.values()].filter((candidate) => (
        candidate.status === 'queued'
        || candidate.status === 'running'
        || candidate.status === 'waiting_2fa'
      ));
      if (active.length >= limits.global) return { disposition: 'rejected' as const, scope: 'global' as const };
      if (active.filter((candidate) => candidate.deviceUdid === job.deviceUdid).length >= limits.perDevice) {
        return { disposition: 'rejected' as const, scope: 'device' as const };
      }
      job.revision ??= 0;
      jobs.set(job.id, clone(job));
      if (idempotency) {
        idempotencyReceipts.set(idempotency.key, {
          jobId: job.id,
          fingerprint: idempotency.commandFingerprint,
        });
      }
      return { disposition: 'created' as const, job: clone(job) };
    }),
    lookupIdempotentJob: vi.fn((key: string, fingerprint: string) => {
      const receipt = idempotencyReceipts.get(key);
      if (!receipt) return null;
      if (receipt.fingerprint !== fingerprint) return { disposition: 'conflict' as const };
      return { disposition: 'replayed' as const, job: clone(jobs.get(receipt.jobId)) };
    }),
    bindJobIdempotencyKey: vi.fn((jobId: string, key: string, fingerprint: string) => {
      const receipt = idempotencyReceipts.get(key);
      if (receipt) {
        if (receipt.fingerprint !== fingerprint) return { disposition: 'conflict' as const };
        return { disposition: 'replayed' as const, job: clone(jobs.get(receipt.jobId)) };
      }
      idempotencyReceipts.set(key, { jobId, fingerprint });
      return { disposition: 'replayed' as const, job: clone(jobs.get(jobId)) };
    }),
    updateJob: vi.fn((job: any) => {
      job.revision = (jobs.get(job.id)?.revision ?? 0) + 1;
      jobs.set(job.id, clone(job));
    }),
    getJob: vi.fn((id: string) => {
      const job = jobs.get(id);
      return job ? clone(job) : null;
    }),
    listJobs: vi.fn((filters?: { status?: string; accountId?: string; deviceUdid?: string }, limit = 50) => {
      const matches = [...jobs.values()]
        .filter(job => {
          if (filters?.status && job.status !== filters.status) return false;
          if (filters?.accountId && job.accountId !== filters.accountId) return false;
          if (filters?.deviceUdid && job.deviceUdid !== filters.deviceUdid) return false;
          return true;
        })
        .map(clone);
      return limit < 0 ? matches : matches.slice(0, limit);
    }),
    appendJobLog: vi.fn((entry: any, maxEntries = 300) => {
      const existing = jobLogs.get(entry.jobId) ?? [];
      const persisted = { ...clone(entry), sequence: (existing.at(-1)?.sequence ?? 0) + 1 };
      const entries = [...existing, persisted];
      jobLogs.set(entry.jobId, entries.slice(-maxEntries));
      return clone(persisted);
    }),
    pruneTerminalJobLogs: vi.fn(),
    listJobLogs: vi.fn((jobId: string) => (jobLogs.get(jobId) ?? []).map(clone)),
    getInstalledApp: vi.fn((): any => null),
    noteOtherFile: vi.fn((_appId: string, _otherFile: { isSameVersion: boolean }) => {}),
    getSetting: vi.fn(() => null),
    mayCertificateHaveEnded: vi.fn(() => false),
    runInTransaction: vi.fn((fn: () => unknown) => fn()),
    getIpaMetadata: vi.fn((): { id: string; bundleName: string } | null => ({
      id: 'ipa-1',
      bundleName: 'Demo',
    })),
    upsertInstalledApp: vi.fn(),
    getBundleIdMapping: vi.fn(() => null),
    saveBundleIdMapping: vi.fn(),
  };
}

function createDeps(options?: {
  installApp?: (udid: string, ipaPath: string) => Promise<void>;
  provisionError?: Error;
  /** Info.plist version keys the fixture IPA declares. */
  declaredVersions?: { CFBundleShortVersionString?: string; CFBundleVersion?: string };
  getDevClient?: () => Promise<unknown>;
}) {
  const db = createDb();
  const logs = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };

  const account = db.account;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-pipeline-'));
  fixtureRoots.push(root);
  const ipaPath = path.join(root, 'demo.ipa');
  writeFixtureIpa(ipaPath, options?.declaredVersions ?? { CFBundleShortVersionString: '1.0.0', CFBundleVersion: '1.0.0' });
  const ipa = {
    id: 'ipa-1',
    bundleId: 'com.example.demo',
    bundleName: 'Demo',
    bundleVersion: '1.0.0',
    bundleShortVersion: '1.0.0',
    filePath: ipaPath,
    extensions: [],
  };

  const deps = {
    db,
    logs,
    accounts: {
      get: vi.fn(() => account),
      refreshAuth: vi.fn(async () => {}),
      getDevClient: vi.fn(options?.getDevClient ?? (async () => ({}))),
      withDevClient: AppleAccountService.prototype.withDevClient,
      complete2FAForAccount: vi.fn(async () => {}),
      closeCodeRequest: vi.fn(),
      onChange: vi.fn(() => () => {}),
      onCodeFailed: vi.fn(() => () => {}),
    },
    provisioning: {
      provision: vi.fn(async () => {
        if (options?.provisionError) throw options.provisionError;
        return {
          certificate: {
            id: 'cert-1', expiresAt: new Date(Date.now() + 300 * 86_400_000).toISOString(),
            certificatePem: 'cert-pem',
            privateKeyPem: 'key-pem',
          },
          profile: {
            id: 'profile-1',
            profileData: Buffer.from('profile').toString('base64'),
            expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
          },
          effectiveBundleId: 'com.sidelink.demo',
          extensionProfiles: [],
        };
      }),
    },
    devices: {
      get: vi.fn(() => ({ udid: 'device-1', name: 'iPhone' })),
      installApp: vi.fn(options?.installApp ?? (async () => {})),
      verifyInstalledApp: vi.fn(async () => ({ deviceUdid: 'device-1', deviceName: 'iPhone', bundleId: 'com.sidelink.demo', bundleVersion: '1.0.0', bundleShortVersion: '1.0.0', profileValidated: true as const, verifiedAt: new Date().toISOString(), profileExpirySource: 'issued-profile' as const })),
      readInstalledProfiles: vi.fn(async (): Promise<unknown[]> => { throw new Error('profile listing not supported by this double'); }),
    },
    ipas: {
      get: vi.fn(() => ipa),
      confirmFile: vi.fn(async () => ipa),
      checkFileOf: IpaService.prototype.checkFileOf,
      db,
    },
    encryption: {} as any,
  };

  return { deps, db };
}

async function waitForTerminalJob(db: ReturnType<typeof createDb>, jobId: string) {
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    const job = db.getJob(jobId);
    if (job && (job.status === 'completed' || job.status === 'failed')) return job;
    await sleep(15);
  }
  throw new Error(`Timed out waiting for job ${jobId}`);
}

describe('pipeline', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    for (const root of fixtureRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  it('returns an unsubscribe function for listeners', () => {
    const unsub = onPipelineUpdate(() => {});
    expect(typeof unsub).toBe('function');
    unsub();
  });

  it.each([
    {
      name: 'custom display name before installed app and IPA metadata',
      customDisplayName: '  Custom Reader  ',
      installedAppId: 'installed-1',
      installedAppName: 'Installed Reader',
      ipaName: 'IPA Reader',
      expected: 'Custom Reader',
    },
    {
      name: 'installed app before IPA metadata',
      customDisplayName: undefined,
      installedAppId: 'installed-1',
      installedAppName: '  Installed Reader  ',
      ipaName: 'IPA Reader',
      expected: 'Installed Reader',
    },
    {
      name: 'IPA metadata for a new install',
      customDisplayName: undefined,
      installedAppId: undefined,
      installedAppName: undefined,
      ipaName: '  IPA Reader  ',
      expected: 'IPA Reader',
    },
    {
      name: 'App when no referenced name is available',
      customDisplayName: undefined,
      installedAppId: undefined,
      installedAppName: undefined,
      ipaName: undefined,
      expected: 'App',
    },
  ])('captures $name on the receipt before admission', async ({
    customDisplayName,
    installedAppId,
    installedAppName,
    ipaName,
    expected,
  }) => {
    const { deps, db } = createDeps();
    db.getInstalledApp.mockReturnValue(installedAppName ? { appName: installedAppName, accountId: 'acc-1', deviceUdid: 'device-1', ipaId: 'ipa-1' } : null);
    db.getIpaMetadata.mockReturnValue(ipaName ? { id: 'ipa-1', bundleName: ipaName } : null);

    const receipt = await startInstallPipeline(deps as any, {
      accountId: 'acc-1',
      ipaId: 'ipa-1',
      deviceUdid: 'device-1',
      customDisplayName,
      installedAppId,
      operation: installedAppId ? 'refresh' : 'install',
    });

    expect(receipt.receiptAppName).toBe(expected);
    expect(db.admitJob.mock.calls[0]?.[0]).toMatchObject({ receiptAppName: expected });
    await expect(awaitJobTerminal(db as any, receipt.id)).resolves.toMatchObject({
      receiptAppName: expected,
    });
  });

  it('persists each job log before publishing it to live listeners', async () => {
    const { deps, db } = createDeps();
    const observed: string[] = [];
    const unsubscribe = onPipelineJobLog((entry) => {
      expect(db.listJobLogs(entry.jobId).map((item: any) => item.id)).toContain(entry.id);
      observed.push(entry.id);
    });

    const receipt = await startInstallPipeline(deps as any, {
      accountId: 'acc-1',
      ipaId: 'ipa-1',
      deviceUdid: 'device-1',
    });
    await waitForTerminalJob(db, receipt.id);
    unsubscribe();

    expect(observed.length).toBeGreaterThan(0);
    expect(db.listJobLogs(receipt.id).map((entry: any) => entry.message)).toContain('Waiting in line');
  });

  it('redacts durable and live job logs at their shared publication boundary', async () => {
    const poison = [
      ...JOB_LOG_POISON_CASES.map(({ value }) => value),
      'account-1',
      'device-1',
      'ipa-1',
    ].join(' ');
    const { deps, db } = createDeps({
      installApp: async () => { throw new Error(poison); },
    });
    const live: any[] = [];
    const unsubscribe = onPipelineJobLog(entry => live.push(clone(entry)));

    const receipt = await startInstallPipeline(deps as any, {
      accountId: 'account-1', ipaId: 'ipa-1', deviceUdid: 'device-1',
    });
    await expect(awaitJobTerminal(db as any, receipt.id)).resolves.toMatchObject({ status: 'failed' });
    unsubscribe();

    const durableText = JSON.stringify(db.listJobLogs(receipt.id));
    const liveText = JSON.stringify(live);
    for (const output of [durableText, liveText].map(withoutRandomNumbers)) {
      expect(output).toContain('Step failed: Install - ');
      for (const { forbidden } of JOB_LOG_POISON_CASES) {
        for (const value of forbidden) expect(output).not.toContain(value);
      }
      expect(output).not.toContain('account-1');
      expect(output).not.toContain('device-1');
      expect(output).not.toContain('ipa-1');
    }
  });

  it.each(JOB_LOG_SECURITY_REVIEW_CASES)(
    'redacts $name before durable and live publication',
    async ({ value, forbidden }) => {
      const ordinaryStatus = 'The install can continue after approval on the phone';
      const { deps, db } = createDeps({
        installApp: async () => { throw new Error(`${ordinaryStatus}: ${value}`); },
      });
      const live: any[] = [];
      const unsubscribe = onPipelineJobLog(entry => live.push(clone(entry)));

      const receipt = await startInstallPipeline(deps as any, {
        accountId: 'acc-1', ipaId: 'ipa-1', deviceUdid: 'device-1',
      });
      await expect(awaitJobTerminal(db as any, receipt.id)).resolves.toMatchObject({ status: 'failed' });
      unsubscribe();

      const outputs = [
        JSON.stringify(db.listJobLogs(receipt.id)),
        JSON.stringify(live.filter(entry => entry.jobId === receipt.id)),
      ];
      for (const output of outputs.map(withoutRandomNumbers)) {
        expect(output).toContain(ordinaryStatus);
        for (const secret of forbidden) expect(output).not.toContain(secret);
      }
    },
  );

  it('skips live log publication and releases the device lock when persistence fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { deps, db } = createDeps();
    db.appendJobLog.mockImplementation(() => { throw new Error('disk full'); });
    const listener = vi.fn();
    const unsubscribe = onPipelineJobLog(listener);

    const first = await startInstallPipeline(deps as any, {
      accountId: 'acc-1', ipaId: 'ipa-1', deviceUdid: 'device-1',
    });
    await expect(awaitJobTerminal(db as any, first.id)).resolves.toMatchObject({ status: 'completed' });
    const second = await startInstallPipeline(deps as any, {
      accountId: 'acc-1', ipaId: 'ipa-1', deviceUdid: 'device-1',
    });
    await expect(awaitJobTerminal(db as any, second.id)).resolves.toMatchObject({ status: 'completed' });
    unsubscribe();

    expect(listener).not.toHaveBeenCalled();
    expect(deps.devices.installApp).toHaveBeenCalledTimes(2);
  });

  it('returns false for unknown 2FA job id', () => {
    expect(submitJobTwoFA('non-existent-job', '123456')).toBe(false);
    expect(isJobWaitingFor2FA('non-existent-job')).toBe(false);
  });

  it('keeps the acceptance receipt queued until the durable job reaches a terminal state', async () => {
    let releaseInstall!: () => void;
    let markInstallStarted!: () => void;
    const installStarted = new Promise<void>((resolve) => { markInstallStarted = resolve; });
    const installGate = new Promise<void>((resolve) => { releaseInstall = resolve; });
    const { deps, db } = createDeps({
      installApp: async () => {
        markInstallStarted();
        await installGate;
      },
    });

    const receipt = await startInstallPipeline(deps as any, {
      accountId: 'acc-1',
      ipaId: 'ipa-1',
      deviceUdid: 'device-1',
    });
    const terminalPromise = awaitJobTerminal(db as any, receipt.id);
    let settled = false;
    void terminalPromise.then(() => { settled = true; });

    await installStarted;
    expect(receipt.status).toBe('queued');
    expect(settled).toBe(false);

    releaseInstall();
    await expect(terminalPromise).resolves.toMatchObject({
      id: receipt.id,
      status: 'completed',
    });
    expect(receipt.status).toBe('queued');
  });

  it.each(['installApp', 'verifyInstalledApp', 'upsertInstalledApp'] as const)('refuses to cancel once the phone is installing, and records the install (%s)', async moment => {
    const { deps, db } = createDeps();
    let cancelled: boolean | undefined;
    const target: any = moment === 'upsertInstalledApp' ? db : deps.devices;
    const work = target[moment].getMockImplementation() ?? (() => {});
    target[moment].mockImplementation((...args: unknown[]) => {
      cancelled = cancelJob(db as any, db.listJobs()[0].id);
      return work(...args);
    });
    const job = await startInstallPipeline(deps as any, { accountId: 'acc-1', ipaId: 'ipa-1', deviceUdid: 'device-1' });
    expect(await waitForTerminalJob(db, job.id)).toMatchObject({ status: 'completed', outcome: 'installed' });
    expect(cancelled).toBe(false);
    expect(db.upsertInstalledApp).toHaveBeenCalledTimes(1);
  });

  it('still says what went wrong on the phone after a refused cancel', async () => {
    const { deps, db } = createDeps({ installApp: async () => {
      cancelJob(db as any, db.listJobs()[0].id);
      throw new Error('The phone has no space left');
    } });
    const job = await startInstallPipeline(deps as any, { accountId: 'acc-1', ipaId: 'ipa-1', deviceUdid: 'device-1' });
    expect(await waitForTerminalJob(db, job.id)).toMatchObject({ status: 'failed', error: 'The phone has no space left' });
  });

  it('cancels a job that is still signing before anything reaches the phone', async () => {
    const { deps, db } = createDeps();
    vi.mocked(signIpa).mockImplementationOnce(async ({ app }) => {
      expect(cancelJob(db as any, db.listJobs()[0].id)).toBe(true);
      expect(cancelJob(db as any, db.listJobs()[0].id)).toBe(false);
      return { signedIpaPath: app.workDir } as any;
    });
    const job = await startInstallPipeline(deps as any, { accountId: 'acc-1', ipaId: 'ipa-1', deviceUdid: 'device-1' });
    expect(await waitForTerminalJob(db, job.id)).toMatchObject({ status: 'failed', error: 'This was cancelled' });
    expect(deps.devices.installApp).not.toHaveBeenCalled();
  });

  it('records a late successful install as completed after its monitoring budget expires', async () => {
    // Only the clock the time limit goes by. The app file is really read meanwhile.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let releaseInstall!: () => void;
    let markInstallStarted!: () => void;
    const installStarted = new Promise<void>((resolve) => { markInstallStarted = resolve; });
    const installGate = new Promise<void>((resolve) => { releaseInstall = resolve; });
    const { deps, db } = createDeps({
      installApp: async () => {
        markInstallStarted();
        await installGate;
      },
    });

    const receipt = await startInstallPipeline(deps as any, {
      accountId: 'acc-1',
      ipaId: 'ipa-1',
      deviceUdid: 'device-1',
    });
    const terminalPromise = awaitJobTerminal(db as any, receipt.id);

    await installStarted;
    await vi.advanceTimersByTimeAsync(6 * 60 * 1000);
    expect(db.getJob(receipt.id)?.status).toBe('running');

    releaseInstall();
    await expect(terminalPromise).resolves.toMatchObject({ status: 'completed' });
    expect(db.upsertInstalledApp).toHaveBeenCalledTimes(1);
  });

  it('terminalizes a cancelled job immediately while it is queued behind a device lock', async () => {
    let releaseFirstInstall!: () => void;
    let markFirstInstallStarted!: () => void;
    const firstInstallStarted = new Promise<void>((resolve) => { markFirstInstallStarted = resolve; });
    const firstInstallGate = new Promise<void>((resolve) => { releaseFirstInstall = resolve; });
    let installCalls = 0;
    const { deps, db } = createDeps({
      installApp: async () => {
        installCalls += 1;
        if (installCalls === 1) {
          markFirstInstallStarted();
          await firstInstallGate;
        }
      },
    });

    const first = await startInstallPipeline(deps as any, {
      accountId: 'acc-1',
      ipaId: 'ipa-1',
      deviceUdid: 'device-1',
    });
    await firstInstallStarted;

    const queued = await startInstallPipeline(deps as any, {
      accountId: 'acc-1',
      ipaId: 'ipa-1',
      deviceUdid: 'device-1',
    });
    const queuedTerminal = awaitJobTerminal(db as any, queued.id);

    expect(db.getJob(queued.id)?.status).toBe('queued');
    expect(cancelJob(db as any, queued.id)).toBe(true);
    await expect(queuedTerminal).resolves.toMatchObject({
      status: 'failed',
      error: 'This was cancelled',
    });
    expect(installCalls).toBe(1);

    releaseFirstInstall();
    await expect(awaitJobTerminal(db as any, first.id)).resolves.toMatchObject({ status: 'completed' });
    await vi.waitFor(() => expect(db.getJob(queued.id)?.status).toBe('failed'));
    expect(installCalls).toBe(1);
  });

  it('recovers queued jobs as interrupted after a restart', () => {
    const { db } = createDeps();
    const logs = { warn: vi.fn() };
    const now = new Date().toISOString();
    db.createJob({
      id: 'queued-before-restart',
      accountId: 'acc-1',
      ipaId: 'ipa-1',
      deviceUdid: 'device-1',
      includeExtensions: false,
      bundleIdStrategy: 'randomized',
      customDisplayName: null,
      receiptAppName: 'Demo',
      status: 'queued',
      currentStep: null,
      steps: ['validate', 'authenticate', 'provision', 'sign', 'install', 'register'].map((name) => ({
        name,
        status: 'pending',
        startedAt: null,
        completedAt: null,
        error: null,
      })),
      error: null,
      revision: 0,
      createdAt: now,
      updatedAt: now,
    });

    expect(recoverStalledJobs(db as any, logs as any)).toBe(1);
    expect(db.getJob('queued-before-restart')).toMatchObject({
      status: 'failed',
      error: 'SideLink was restarted in the middle of this. Start it again.',
    });
  });

  it('recovers every stalled job beyond the interactive 50-job page size', () => {
    const { db } = createDeps();
    const logs = { warn: vi.fn() };
    const now = new Date().toISOString();

    for (let index = 0; index < 61; index += 1) {
      db.createJob({
        id: `queued-before-restart-${index}`,
        accountId: 'acc-1',
        ipaId: 'ipa-1',
        deviceUdid: `device-${index}`,
        status: 'queued',
        currentStep: null,
        steps: [],
        error: null,
        revision: 0,
        createdAt: now,
        updatedAt: now,
      });
    }

    expect(recoverStalledJobs(db as any, logs as any)).toBe(61);
    expect(db.listJobs({ status: 'queued' }, -1)).toHaveLength(0);
    expect(db.listJobs({ status: 'failed' }, -1)).toHaveLength(61);
  });

  it('serializes concurrent installs on the same device with a per-device mutex', async () => {
    let activeInstalls = 0;
    let maxConcurrentInstalls = 0;

    const { deps, db } = createDeps({
      installApp: async () => {
        activeInstalls += 1;
        maxConcurrentInstalls = Math.max(maxConcurrentInstalls, activeInstalls);
        await sleep(40);
        activeInstalls -= 1;
      },
    });

    const [jobA, jobB] = await Promise.all([
      startInstallPipeline(deps as any, {
        accountId: 'acc-1',
        ipaId: 'ipa-1',
        deviceUdid: 'device-1',
      }),
      startInstallPipeline(deps as any, {
        accountId: 'acc-1',
        ipaId: 'ipa-1',
        deviceUdid: 'device-1',
      }),
    ]);

    const [resultA, resultB] = await Promise.all([
      waitForTerminalJob(db, jobA.id),
      waitForTerminalJob(db, jobB.id),
    ]);

    expect(resultA.status).toBe('completed');
    expect(resultB.status).toBe('completed');
    expect(deps.devices.installApp).toHaveBeenCalledTimes(2);
    expect(maxConcurrentInstalls).toBe(1);
  });

  it('runs a keyed semantic command once and rejects reuse for different options', async () => {
    const { deps, db } = createDeps();
    const params = {
      accountId: 'acc-1',
      ipaId: 'ipa-1',
      deviceUdid: 'device-1',
      idempotencyKey: 'pipeline-request-1',
    };

    const [first, replay] = await Promise.all([
      startInstallPipeline(deps as any, params),
      startInstallPipeline(deps as any, params),
    ]);

    expect(replay.id).toBe(first.id);
    await expect(awaitJobTerminal(db as any, first.id)).resolves.toMatchObject({ status: 'completed' });
    expect(deps.devices.installApp).toHaveBeenCalledTimes(1);
    expect(db.admitJob).toHaveBeenCalledTimes(2);

    await expect(startInstallPipeline(deps as any, {
      ...params,
      includeExtensions: true,
    })).rejects.toMatchObject({
      code: 'IDEMPOTENCY_KEY_REUSED',
      statusCode: 409,
    });
    expect(deps.devices.installApp).toHaveBeenCalledTimes(1);
  });

  it('replays an idempotent job even when new work has reached the admission ceiling', async () => {
    let releaseInstall!: () => void;
    let markInstallStarted!: () => void;
    const installStarted = new Promise<void>((resolve) => { markInstallStarted = resolve; });
    const installGate = new Promise<void>((resolve) => { releaseInstall = resolve; });
    const { deps, db } = createDeps({
      installApp: async () => {
        markInstallStarted();
        await installGate;
      },
    });
    const params = {
      accountId: 'acc-1', ipaId: 'ipa-1', deviceUdid: 'device-1', idempotencyKey: 'admission-replay',
    };
    const first = await startInstallPipeline(deps as any, params);
    await installStarted;

    const template = db.getJob(first.id);
    for (let index = 0; index < 31; index += 1) {
      db.createJob({
        ...template,
        id: `admitted-${index}`,
        deviceUdid: `other-device-${index}`,
        status: 'queued',
      });
    }

    await expect(startInstallPipeline(deps as any, params)).resolves.toMatchObject({ id: first.id });
    releaseInstall();
    await expect(awaitJobTerminal(db as any, first.id)).resolves.toMatchObject({ status: 'completed' });
  });

  it('maps a database admission rejection to the existing honest 429 error', async () => {
    const { deps, db } = createDeps();
    db.admitJob.mockReturnValueOnce({ disposition: 'rejected', scope: 'device' });

    await expect(startInstallPipeline(deps as any, {
      accountId: 'acc-1', ipaId: 'ipa-1', deviceUdid: 'device-1',
    })).rejects.toMatchObject({
      code: 'JOB_ADMISSION_LIMIT',
      statusCode: 429,
      message: expect.stringContaining('device'),
    });
    expect(deps.devices.installApp).not.toHaveBeenCalled();
  });

  it('fingerprints every field that changes install command semantics', () => {
    const base = {
      accountId: 'acc-1',
      ipaId: 'ipa-1',
      deviceUdid: 'device-1',
      includeExtensions: false,
      bundleIdStrategy: 'randomized' as const,
      customDisplayName: undefined,
      operation: 'install' as const,
      installedAppId: undefined,
    };
    const fingerprints = [
      base,
      { ...base, accountId: 'acc-2' },
      { ...base, ipaId: 'ipa-2' },
      { ...base, deviceUdid: 'device-2' },
      { ...base, includeExtensions: true },
      { ...base, bundleIdStrategy: 'deterministic' as const },
      { ...base, customDisplayName: 'Custom' },
      { ...base, operation: 'refresh' as const },
      { ...base, installedAppId: 'installed-1' },
    ].map(getInstallPipelineCommandFingerprint);

    expect(new Set(fingerprints).size).toBe(fingerprints.length);
  });

  it('fails the pipeline when weekly app-id creation limit is reached', async () => {
    const { deps, db } = createDeps({
      provisionError: new WeeklyAppIdLimitError(),
    });

    const job = await startInstallPipeline(deps as any, {
      accountId: 'acc-1',
      ipaId: 'ipa-1',
      deviceUdid: 'device-1',
    });
    const terminal = await waitForTerminalJob(db, job.id);

    expect(terminal.status).toBe('failed');
    expect(terminal.error).toContain('weekly App ID limit');
  });

  it('waits for 2FA when forced re-auth is required during provisioning retry', async () => {
    let devClientCalls = 0;
    const { deps, db } = createDeps({
      getDevClient: async (_accountId?: string, options?: { forceRefresh?: boolean }) => {
        devClientCalls += 1;
        if (options?.forceRefresh) {
          throw new Apple2FARequiredError('trustedDeviceSecondaryAuth');
        }
        return {};
      },
    });

    const provisionSpy = deps.provisioning.provision as ReturnType<typeof vi.fn>;
    provisionSpy
      .mockRejectedValueOnce(new ProvisioningError('APPLE_DEVELOPER_API_ERROR', 'Apple refused: Your session has expired. Please log in. (code: 1100)'))
      .mockResolvedValue({
        certificate: {
          id: 'cert-1', expiresAt: new Date(Date.now() + 300 * 86_400_000).toISOString(),
          certificatePem: 'cert-pem',
          privateKeyPem: 'key-pem',
        },
        profile: {
          id: 'profile-1',
          profileData: Buffer.from('profile').toString('base64'),
          expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
        },
        effectiveBundleId: 'com.sidelink.demo',
        extensionProfiles: [],
      });

    const job = await startInstallPipeline(deps as any, {
      accountId: 'acc-1',
      ipaId: 'ipa-1',
      deviceUdid: 'device-1',
    });

    const waitingDeadline = Date.now() + 2000;
    let waitingJob: any = null;
    while (Date.now() < waitingDeadline) {
      waitingJob = db.getJob(job.id);
      if (waitingJob?.status === 'waiting_2fa') break;
      await sleep(15);
    }

    expect(waitingJob?.status).toBe('waiting_2fa');
    expect(waitingJob?.currentStep).toBe('provision');
    expect(isJobWaitingFor2FA(job.id)).toBe(true);

    expect(submitJobTwoFA(job.id, '123456', 'request-1')).toBe(true);

    const terminal = await waitForTerminalJob(db, job.id);
    expect(terminal.status).toBe('completed');
    expect(deps.accounts.complete2FAForAccount).toHaveBeenCalledWith('acc-1', '123456', 'request-1');
    expect(devClientCalls).toBeGreaterThanOrEqual(2);
  });
});

it('a job never ends as done with settings that cannot be read', async () => {
  const { deps, db } = createDeps();
  const given = await deps.provisioning.provision();
  deps.provisioning.provision.mockResolvedValue({ ...given, effectiveBundleId: ' ' });
  const job = await startInstallPipeline(deps as any, { accountId: 'acc-1', ipaId: 'ipa-1', deviceUdid: 'device-1' });
  expect(await waitForTerminalJob(db, job.id)).toMatchObject({ status: 'failed', currentStep: 'provision', error: expect.stringContaining('SideLink could not renew this app later') });
  expect(deps.devices.installApp).not.toHaveBeenCalled();
  expect(db.upsertInstalledApp).not.toHaveBeenCalled();
});

function installFixture(deps: ReturnType<typeof createDeps>['deps'], options: { extensions?: boolean; legacy?: boolean; expiresAt?: string; status?: 'active' | 'deactivated' } = {}): InstalledApp {
  const ipa = deps.ipas.get();
  if (options.extensions) (ipa.extensions as any[]).push({ bundleId: 'com.example.demo.widget', name: 'Widget' });
  const recipe: InstallRecipe = {
    version: 1, accountId: 'acc-1', teamId: 'TEAM123', deviceUdid: 'device-1',
    originalBundleId: ipa.bundleId, effectiveBundleId: 'com.sidelink.demo', bundleIdStrategy: 'randomized',
    includeExtensions: !!options.extensions,
    extensions: options.extensions ? [{ originalBundleId: 'com.example.demo.widget', effectiveBundleId: 'com.sidelink.demo.widget' }] : [],
    customDisplayName: 'My Demo', displayName: 'My Demo', entitlementPolicy: 'profile-constrained-v1',
    artifact: { ipaId: ipa.id, sha256: createHash('sha256').update(fs.readFileSync(ipa.filePath)).digest('hex'), bundleVersion: ipa.bundleVersion, bundleShortVersion: ipa.bundleShortVersion },
  };
  const app: InstalledApp = {
    id: 'installed-1', accountId: 'acc-1', deviceUdid: 'device-1', ipaId: ipa.id,
    status: options.status ?? 'active', bundleId: recipe.effectiveBundleId, originalBundleId: ipa.bundleId,
    appName: recipe.displayName, appVersion: ipa.bundleShortVersion, certificateId: 'old-cert', profileId: 'old-profile',
    signedIpaPath: '/old.ipa', installedAt: '2026-01-01T00:00:00.000Z', lastRefreshAt: '2026-01-01T00:00:00.000Z', refreshCount: 3,
    expiresAt: options.expiresAt ?? new Date(Date.now() + 3_600_000).toISOString(),
    installRecipe: options.legacy ? null : recipe,
  };
  deps.db.getInstalledApp.mockImplementation(() => answered(deps.db, app));
  if (options.extensions) {
    const implementation = deps.provisioning.provision.getMockImplementation()!;
    deps.provisioning.provision.mockImplementation(async () => {
      const result = await implementation();
      (result.extensionProfiles as any[]).push({ originalBundleId: 'com.example.demo.widget', effectiveBundleId: 'com.sidelink.demo.widget', profile: { ...result.profile, id: 'extension-profile', expiresAt: new Date(Date.now() + 5 * 86400_000).toISOString() } });
      return result;
    });
  }
  return app;
}

const renewalCommand = { accountId: 'acc-1', ipaId: 'ipa-1', deviceUdid: 'device-1', operation: 'refresh' as const, installedAppId: 'installed-1' };

describe('renewal correctness', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    for (const root of fixtureRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  it.each(['active', 'deactivated'] as const)('records a durable no-op for a %s app without external work or app timestamp changes', async status => {
    const { deps, db } = createDeps();
    const app = installFixture(deps, { status, expiresAt: new Date(Date.now() + 6 * 86400_000).toISOString() });
    const before = clone(app);
    const job = await startInstallPipeline(deps as any, renewalCommand);
    const done = await waitForTerminalJob(db, job.id);
    expect(done).toMatchObject({ status: 'completed', outcome: 'not_needed', outcomeReason: status === 'deactivated' ? 'deactivated' : 'not_due' });
    expect(deps.accounts.refreshAuth).not.toHaveBeenCalled();
    expect(deps.provisioning.provision).not.toHaveBeenCalled();
    expect(deps.devices.installApp).not.toHaveBeenCalled();
    expect(deps.devices.verifyInstalledApp).not.toHaveBeenCalled();
    expect(db.upsertInstalledApp).not.toHaveBeenCalled();
    expect(app).toEqual(before);
  });

  it('renews an app that is not due when the owner asks for it, with a profile that lasts longer', async () => {
    const { deps, db } = createDeps();
    const app = installFixture(deps, { expiresAt: new Date(Date.now() + 5 * 86400_000).toISOString() });
    const job = await startInstallPipeline(deps as any, { ...renewalCommand, renewEarly: true });
    expect(await waitForTerminalJob(db, job.id)).toMatchObject({ status: 'completed', outcome: 'renewed', renewEarly: true });
    expect(deps.provisioning.provision.mock.calls[0]?.at(-1)).toMatchObject({ requireExpiryAfter: app.expiresAt });
    expect(deps.devices.verifyInstalledApp).toHaveBeenCalled();
  });

  it('asks Apple for nothing when the app has another team, and says the one thing that helps', async () => {
    const { deps, db } = createDeps();
    const app = installFixture(deps);
    app.installRecipe!.teamId = 'GONE';
    const job = await startInstallPipeline(deps as any, renewalCommand);
    expect(await waitForTerminalJob(db, job.id)).toMatchObject({ status: 'failed', error: installAgainText('other-team') });
    expect(deps.provisioning.provision).not.toHaveBeenCalled();
    // The sign-in of a renewal brings the list of teams, and the team can be back in it.
    deps.accounts.refreshAuth.mockImplementation(async () => { deps.accounts.get()!.teamId = 'GONE'; });
    const again = await startInstallPipeline(deps as any, renewalCommand);
    await waitForTerminalJob(db, again.id);
    expect(deps.provisioning.provision).toHaveBeenCalled();
  });

  it('keeps the old record when an early renewal gets a profile that lasts no longer', async () => {
    const { deps, db } = createDeps();
    installFixture(deps, { expiresAt: new Date(Date.now() + 30 * 86400_000).toISOString() });
    const job = await startInstallPipeline(deps as any, { ...renewalCommand, renewEarly: true });
    expect(await waitForTerminalJob(db, job.id)).toMatchObject({ status: 'failed', error: expect.stringContaining('would not last longer') });
    expect(deps.devices.installApp).not.toHaveBeenCalled();
    expect(db.upsertInstalledApp).not.toHaveBeenCalled();
  });

  it.each(['certificate-retry', 'old-certificate'] as const)('that comes too early changes nothing and is no failure, whoever asked for it: %s', async waitsFor => {
    const AT = Date.now() + 3600_000;
    for (const operation of ['refresh', 'repair', 'reactivation'] as const) {
      const { deps, db } = createDeps();
      const app = installFixture(deps, { status: operation === 'reactivation' ? 'deactivated' : 'active', legacy: operation === 'repair' });
      const before = clone(app);
      deps.provisioning.provision.mockRejectedValue(new CertificateNotYetError(waitsFor, AT));
      const job = await startInstallPipeline(deps as any, { ...renewalCommand, operation, ...operation === 'repair' ? { includeExtensions: false, customDisplayName: app.appName, repairArtifactSha256: createHash('sha256').update(fs.readFileSync(deps.ipas.get().filePath)).digest('hex') } : {} });
      const done = (await waitForTerminalJob(db, job.id))!;
      expect(done).toMatchObject({ status: 'completed', outcome: 'not_needed', outcomeReason: 'too_early', error: null, currentStep: null });
      expect(done.steps.map((step: { status: string }) => step.status)).toEqual(['completed', 'completed', 'skipped', 'skipped', 'skipped', 'skipped']);
      // The app is as it was, so one that needs a review still says so.
      expect(app).toEqual(before);
      expect(db.upsertInstalledApp).not.toHaveBeenCalled();
      expect(deps.devices.installApp).not.toHaveBeenCalled();
      // Only the log has the time, beside its own. Nothing that is shown later names one that is over.
      expect(JSON.stringify(done)).not.toContain(formatTime(AT));
      expect(JSON.stringify(db.appendJobLog.mock.calls)).toContain(formatTime(AT));
      // Nobody is told that something failed, on the computer or on the phone.
      const { actions, recentOutcomes } = projectDailyOperations({ accounts: [], devices: [], ipas: [], jobs: [done], installedApps: [], settledJobIds: new Set(), renewals: [],
        scheduler: { enabled: true, running: true, checkIntervalMs: 1, refreshThresholdMs: 1, lastCheckAt: null, lastError: null, pendingRefreshCount: 0 }, readiness: {} } as any, new Date());
      expect(actions.map(action => action.id)).not.toContain('recent-failures');
      expect(recentOutcomes[0]).toMatchObject({ status: 'completed', detail: operation === 'refresh' ? 'Too early to renew, so nothing was done' : 'Too early, so nothing was done. The log says when to try again' });
      expect(createNotices(0, { isRepeatedFailure: () => false, renewalWindowMs: () => 0, waitsForDevice: () => false })([done], [], Date.now())).toEqual([]);
    }
  });

  it('never renews a deactivated app early', async () => {
    const { deps, db } = createDeps();
    installFixture(deps, { status: 'deactivated', expiresAt: new Date(Date.now() + 5 * 86400_000).toISOString() });
    const job = await startInstallPipeline(deps as any, { ...renewalCommand, renewEarly: true });
    expect(await waitForTerminalJob(db, job.id)).toMatchObject({ outcome: 'not_needed', outcomeReason: 'deactivated' });
    expect(deps.provisioning.provision).not.toHaveBeenCalled();
  });

  it('preserves randomized identity, extensions and display name while recording the earliest profile expiry', async () => {
    const { deps, db } = createDeps();
    const app = installFixture(deps, { extensions: true });
    const job = await startInstallPipeline(deps as any, { ...renewalCommand, includeExtensions: false, bundleIdStrategy: 'deterministic' });
    const done = await waitForTerminalJob(db, job.id);
    expect(done).toMatchObject({ status: 'completed', outcome: 'renewed', includeExtensions: true, bundleIdStrategy: 'randomized', customDisplayName: 'My Demo' });
    expect(deps.provisioning.provision).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'device-1', 'iPhone', 'com.example.demo', 'My Demo', 'com.sidelink.demo', ['com.example.demo.widget'], { bundleIdStrategy: 'randomized', requireExpiryAfter: app.expiresAt, use: expect.anything(), press: expect.any(Press), mayChange: expect.any(Function) });
    expect(signIpa).toHaveBeenLastCalledWith(expect.objectContaining({ customDisplayName: 'My Demo', targetBundleId: app.bundleId,
      app: expect.objectContaining({ parts: [expect.objectContaining({ profile: 'extension' })] }), extensionProfiles: [expect.objectContaining({ bundleId: 'com.sidelink.demo.widget' })] }));
    const saved = db.upsertInstalledApp.mock.calls[0][0];
    expect(saved.installRecipe).toEqual(app.installRecipe);
    expect(Date.parse(saved.expiresAt)).toBeLessThan(Date.now() + 5 * 86400_000 + 1000);
    expect(Date.parse(saved.expiresAt)).toBeGreaterThan(Date.now() + 4 * 86400_000);
    expect(saved.verification).toMatchObject({ profileExpirySource: 'issued-profile', deviceProfileCheck: 'unavailable' });
    expect(deps.devices.verifyInstalledApp).toHaveBeenCalledWith('device-1', app.bundleId, '1.0.0', '1.0.0');
  });

  it('leaves the app name alone unless a custom name was chosen, and treats a blank one as none', async () => {
    for (const customDisplayName of [undefined, '   ']) {
      const { deps, db } = createDeps();
      const job = await startInstallPipeline(deps as any, { accountId: 'acc-1', ipaId: 'ipa-1', deviceUdid: 'device-1', customDisplayName });
      expect(await waitForTerminalJob(db, job.id)).toMatchObject({ status: 'completed', outcome: 'installed', customDisplayName: null });
      expect(signIpa).toHaveBeenLastCalledWith(expect.objectContaining({ customDisplayName: undefined }));
      expect(db.upsertInstalledApp.mock.calls[0][0]).toMatchObject({ appName: 'Demo', installRecipe: expect.objectContaining({ customDisplayName: null, displayName: 'Demo' }) });
    }
  });

  it('compares only the versions the app declares', async () => {
    const { deps, db } = createDeps({ declaredVersions: { CFBundleVersion: '42' } });
    const app = installFixture(deps);
    const job = await startInstallPipeline(deps as any, renewalCommand);
    expect(await waitForTerminalJob(db, job.id)).toMatchObject({ status: 'completed', outcome: 'renewed' });
    expect(deps.devices.verifyInstalledApp).toHaveBeenCalledWith('device-1', app.bundleId, undefined, '42');
  });

  it('records device-confirmed expiry only when the phone holds the issued profile', async () => {
    const expires = new Date(Date.now() + 7 * 86400_000);
    expires.setUTCMilliseconds(0);
    const issued = Buffer.from(`<?xml version="1.0"?><plist version="1.0"><dict><key>UUID</key><string>ISSUED-1</string>`
      + `<key>ExpirationDate</key><date>${expires.toISOString().replace('.000Z', 'Z')}</date>`
      + `<key>Entitlements</key><dict><key>application-identifier</key><string>TEAM123.com.sidelink.demo</string></dict></dict></plist>`).toString('base64');
    const onDevice = (expiry: Date) => [{ uuid: 'ISSUED-1', applicationIdentifier: 'TEAM123.com.sidelink.demo', expiresAt: expiry.toISOString(), provisionedDevices: ['device-1'] }];
    for (const [deviceExpiry, expected] of [[expires, 'completed'], [new Date(expires.getTime() - 86400_000), 'failed']] as const) {
      const { deps, db } = createDeps();
      const app = installFixture(deps);
      const before = clone(app);
      const provision = deps.provisioning.provision.getMockImplementation()!;
      deps.provisioning.provision.mockImplementation(async () => {
        const result = await provision(); result.profile.profileData = issued; result.profile.expiresAt = expires.toISOString(); return result;
      });
      deps.devices.readInstalledProfiles.mockResolvedValue(onDevice(deviceExpiry));
      const job = await startInstallPipeline(deps as any, renewalCommand);
      expect(await waitForTerminalJob(db, job.id)).toMatchObject({ status: expected });
      if (expected === 'completed') {
        expect(db.upsertInstalledApp.mock.calls[0][0].verification).toMatchObject({
          profileExpirySource: 'device-profile', deviceProfiles: [{ uuid: 'ISSUED-1', expiresAt: expires.toISOString() }],
        });
      } else {
        expect(db.upsertInstalledApp).not.toHaveBeenCalled();
        expect(app).toEqual(before);
      }
    }
  });

  it('leaves old metadata untouched when exact device readback fails', async () => {
    const { deps, db } = createDeps();
    const app = installFixture(deps);
    const before = clone(app);
    deps.devices.verifyInstalledApp.mockRejectedValue(new Error('ProfileValidated was false'));
    const job = await startInstallPipeline(deps as any, renewalCommand);
    expect(await waitForTerminalJob(db, job.id)).toMatchObject({ status: 'failed', currentStep: 'install', outcome: null });
    expect(db.upsertInstalledApp).not.toHaveBeenCalled();
    expect(app).toEqual(before);
  });

  it('fails before signing or installing when a profile does not advance expiry', async () => {
    const { deps, db } = createDeps();
    const app = installFixture(deps);
    const implementation = deps.provisioning.provision.getMockImplementation()!;
    deps.provisioning.provision.mockImplementation(async () => {
      const result = await implementation(); result.profile.expiresAt = app.expiresAt; return result;
    });
    const job = await startInstallPipeline(deps as any, renewalCommand);
    expect(await waitForTerminalJob(db, job.id)).toMatchObject({ status: 'failed', currentStep: 'provision' });
    expect(deps.devices.installApp).not.toHaveBeenCalled();
    expect(db.upsertInstalledApp).not.toHaveBeenCalled();
  });

  it('requires explicit repair for legacy intent and rejects changed artifacts before Apple calls', async () => {
    for (const legacy of [true, false]) {
      const { deps, db } = createDeps();
      installFixture(deps, { legacy });
      if (!legacy) fs.writeFileSync(deps.ipas.get().filePath, 'changed source');
      const job = await startInstallPipeline(deps as any, renewalCommand);
      expect(await waitForTerminalJob(db, job.id)).toMatchObject({ status: 'failed', currentStep: 'validate' });
      expect(deps.accounts.refreshAuth).not.toHaveBeenCalled();
      expect(deps.devices.installApp).not.toHaveBeenCalled();
    }
  });

  it('repairs a legacy install only with confirmed artifact and preserves its existing bundle', async () => {
    const { deps, db } = createDeps();
    const app = installFixture(deps, { legacy: true });
    const job = await startInstallPipeline(deps as any, { ...renewalCommand, operation: 'repair', includeExtensions: false, customDisplayName: app.appName, repairArtifactSha256: createHash('sha256').update(fs.readFileSync(deps.ipas.get().filePath)).digest('hex') });
    expect(await waitForTerminalJob(db, job.id)).toMatchObject({ status: 'completed', outcome: 'renewed' });
    expect(db.upsertInstalledApp).toHaveBeenCalledWith(expect.objectContaining({ id: app.id, bundleId: app.bundleId, installRecipe: expect.objectContaining({ version: 1, includeExtensions: false, effectiveBundleId: app.bundleId }) }));
  });

  describe('a review', () => {
    const start = (deps: ReturnType<typeof createDeps>['deps'], app: InstalledApp) => startInstallPipeline(deps as any, { ...renewalCommand, operation: 'repair', includeExtensions: false, customDisplayName: app.appName,
      repairArtifactSha256: createHash('sha256').update(fs.readFileSync(deps.ipas.get().filePath)).digest('hex') });

    it.each([0, -2])('fails before anything is installed when the new end date is %i days later than now', async days => {
      const { deps, db } = createDeps();
      const inFiveDays = Date.now() + 5 * 86_400_000;
      const app = installFixture(deps, { legacy: true, expiresAt: new Date(inFiveDays).toISOString() });
      const implementation = deps.provisioning.provision.getMockImplementation()!;
      deps.provisioning.provision.mockImplementation(async () => {
        const result = await implementation(); result.profile.expiresAt = new Date(inFiveDays + days * 86_400_000).toISOString(); return result;
      });
      const job = await start(deps, app);
      expect(await waitForTerminalJob(db, job.id)).toMatchObject({ status: 'failed', currentStep: 'provision' });
      expect(deps.devices.installApp).not.toHaveBeenCalled();
      // Provisioning knows the date too, so it can ask Apple for a newer profile.
      expect((deps.provisioning.provision.mock.calls as any[])[0][8]).toMatchObject({ requireExpiryAfter: app.expiresAt });
    });

    it('does nothing when an earlier one finished while it waited for the phone', async () => {
      const { deps, db } = createDeps();
      const app = installFixture(deps, { legacy: true });
      const recipe = clone(installFixture(deps).installRecipe);
      deps.db.getInstalledApp.mockImplementation(() => answered(deps.db, app));
      const held = heldOperation();
      deps.devices.installApp.mockImplementationOnce(() => held.promise);
      const first = await start(deps, app);
      await vi.waitFor(() => expect(deps.devices.installApp).toHaveBeenCalledTimes(1));
      const second = await start(deps, app);
      app.installRecipe = recipe;
      held.release();
      expect(await waitForTerminalJob(db, second.id)).toMatchObject({ status: 'failed', error: expect.stringMatching(/reload/i) });
      expect(db.getJob(first.id)).toMatchObject({ status: 'completed' });
      expect(deps.devices.installApp).toHaveBeenCalledTimes(1);
    });

    it('can run again after one that failed', async () => {
      const { deps, db } = createDeps();
      const app = installFixture(deps, { legacy: true });
      deps.devices.installApp.mockRejectedValueOnce(new Error('phone went away'));
      expect(await waitForTerminalJob(db, (await start(deps, app)).id)).toMatchObject({ status: 'failed' });
      expect(await waitForTerminalJob(db, (await start(deps, app)).id)).toMatchObject({ status: 'completed' });
    });

    it('can use a file uploaded after the first one was deleted', async () => {
      const { deps, db } = createDeps();
      const app = installFixture(deps, { legacy: true });
      app.ipaId = null;
      expect(await waitForTerminalJob(db, (await start(deps, app)).id)).toMatchObject({ status: 'completed' });
      expect(db.upsertInstalledApp).toHaveBeenCalledWith(expect.objectContaining({ id: app.id, ipaId: 'ipa-1', installRecipe: expect.objectContaining({ artifact: expect.objectContaining({ ipaId: 'ipa-1' }) }) }));
    });

    it('can repair a record whose end date makes no sense', async () => {
      const { deps, db } = createDeps();
      const job = await start(deps, installFixture(deps, { legacy: true, expiresAt: 'unknown' }));
      expect(await waitForTerminalJob(db, job.id)).toMatchObject({ status: 'completed' });
    });
  });

  it('reactivation uses the same saved extension-aware recipe', async () => {
    const { deps, db } = createDeps();
    installFixture(deps, { extensions: true, status: 'deactivated' });
    const job = await startInstallPipeline(deps as any, { ...renewalCommand, operation: 'reactivation' });
    expect(await waitForTerminalJob(db, job.id)).toMatchObject({ status: 'completed', outcome: 'reactivated', includeExtensions: true });
    expect(db.upsertInstalledApp).toHaveBeenCalledWith(expect.objectContaining({ status: 'active' }));
  });
});

function heldOperation() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

describe('renewal and deactivation serialization', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    for (const root of fixtureRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  function deactivationContext(deps: ReturnType<typeof createDeps>['deps'], app: InstalledApp, uninstallApp: ReturnType<typeof vi.fn>) {
    deps.db.upsertInstalledApp.mockImplementation((saved: InstalledApp) => { Object.assign(app, saved); return app.id; });
    const db = Object.assign(deps.db, {
      getInstalledApp: vi.fn(() => answered(deps.db, clone(app))),
      updateInstalledAppStatus: vi.fn((_id: string, status: InstalledApp['status']) => { app.status = status; }),
      listInstalledApps: vi.fn(() => [clone(app)]),
    });
    return { db, devices: { ...deps.devices, uninstallApp } } as any;
  }

  it('waits for a delayed renewal to finish before uninstalling and deactivating the app', async () => {
    const { deactivateInstalledApp } = await import('../src/server/services/shared-backend');
    const installing = heldOperation();
    const finishInstall = heldOperation();
    let installedOnDevice = true;
    const { deps, db } = createDeps({ installApp: async () => {
      installing.release();
      await finishInstall.promise;
      installedOnDevice = true;
    } });
    const app = installFixture(deps);
    const uninstall = vi.fn(async () => { installedOnDevice = false; });
    const ctx = deactivationContext(deps, app, uninstall);
    const job = await startInstallPipeline(deps as any, renewalCommand);
    await installing.promise;
    const deactivation = deactivateInstalledApp(ctx, app.id);
    try {
      await new Promise(resolve => setImmediate(resolve));
      expect(uninstall).not.toHaveBeenCalled();
      expect(app.status).toBe('active');
    } finally {
      finishInstall.release();
    }
    expect(await waitForTerminalJob(db, job.id)).toMatchObject({ status: 'completed', outcome: 'renewed' });
    await expect(deactivation).resolves.toMatchObject({ status: 'deactivated' });
    expect(uninstall).toHaveBeenCalledTimes(1);
    expect(installedOnDevice).toBe(false);
    expect(app.status).toBe('deactivated');
  });

  it('rereads status after an earlier deactivation and skips the waiting renewal', async () => {
    const { deactivateInstalledApp } = await import('../src/server/services/shared-backend');
    const uninstalling = heldOperation();
    const finishUninstall = heldOperation();
    const { deps, db } = createDeps();
    const app = installFixture(deps);
    let installedOnDevice = true;
    const uninstall = vi.fn(async () => {
      uninstalling.release();
      await finishUninstall.promise;
      installedOnDevice = false;
    });
    const ctx = deactivationContext(deps, app, uninstall);
    const deactivation = deactivateInstalledApp(ctx, app.id);
    await uninstalling.promise;
    const job = await startInstallPipeline(deps as any, renewalCommand);
    try {
      await new Promise(resolve => setImmediate(resolve));
      expect(deps.devices.installApp).not.toHaveBeenCalled();
      expect(deps.accounts.refreshAuth).not.toHaveBeenCalled();
    } finally {
      finishUninstall.release();
    }
    await deactivation;
    expect(await waitForTerminalJob(db, job.id)).toMatchObject({ status: 'completed', outcome: 'not_needed', outcomeReason: 'deactivated' });
    expect(deps.devices.installApp).not.toHaveBeenCalled();
    expect(installedOnDevice).toBe(false);
    expect(app.status).toBe('deactivated');
  });

  it('coalesces concurrent deactivation effects by rereading the completed status', async () => {
    const { deactivateInstalledApp } = await import('../src/server/services/shared-backend');
    const uninstalling = heldOperation();
    const finishUninstall = heldOperation();
    const { deps } = createDeps();
    const app = installFixture(deps);
    const uninstall = vi.fn(async () => { uninstalling.release(); await finishUninstall.promise; });
    const ctx = deactivationContext(deps, app, uninstall);
    const first = deactivateInstalledApp(ctx, app.id);
    await uninstalling.promise;
    const second = deactivateInstalledApp(ctx, app.id);
    finishUninstall.release();
    await expect(Promise.all([first, second])).resolves.toEqual([
      expect.objectContaining({ status: 'deactivated' }), expect.objectContaining({ status: 'deactivated' }),
    ]);
    expect(uninstall).toHaveBeenCalledTimes(1);
    expect(ctx.db.updateInstalledAppStatus).toHaveBeenCalledTimes(1);
  });
});

describe('durable completion publication', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    for (const root of fixtureRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  it('does not write terminal state again after the atomic registration commit', async () => {
    const { deps, db } = createDeps();
    const update = db.updateJob.getMockImplementation()!;
    let committed = false;
    db.updateJob.mockImplementation((job: any) => {
      if (committed) throw new Error('No post-commit job writes allowed');
      update(job);
      if (job.status === 'completed') committed = true;
    });
    const job = await startInstallPipeline(deps as any, { accountId: 'acc-1', ipaId: 'ipa-1', deviceUdid: 'device-1' });
    await expect(awaitJobTerminal(db as any, job.id)).resolves.toMatchObject({ status: 'completed', outcome: 'installed' });
    await new Promise(resolve => setImmediate(resolve));
    expect(db.getJob(job.id)).toMatchObject({ status: 'completed', outcome: 'installed', error: null });
    expect(db.upsertInstalledApp).toHaveBeenCalledTimes(1);
    expect(deps.logs.error).not.toHaveBeenCalled();
  });

  it('preserves a completed renewal when installed-app publication cannot read the database', async () => {
    const { deps, db } = createDeps();
    installFixture(deps);
    Object.assign(db, { listInstalledApps: vi.fn(() => { throw new Error('Transient post-commit read failure'); }) });
    const job = await startInstallPipeline(deps as any, renewalCommand);
    await expect(awaitJobTerminal(db as any, job.id)).resolves.toMatchObject({ status: 'completed', outcome: 'renewed' });
    await new Promise(resolve => setImmediate(resolve));
    expect(db.getJob(job.id)).toMatchObject({ status: 'completed', outcome: 'renewed', error: null });
    expect(db.upsertInstalledApp).toHaveBeenCalledTimes(1);
    expect(deps.logs.warn).toHaveBeenCalledWith('JOB_PUBLICATION_FAILED', expect.any(String), expect.objectContaining({ error: expect.stringContaining('post-commit read failure') }));
    expect(deps.logs.error).not.toHaveBeenCalled();
  });

  it('preserves completion when success logging and the diagnostic sink both fail', async () => {
    const { deps, db } = createDeps();
    const fallback = vi.spyOn(console, 'warn').mockImplementation(() => {});
    deps.logs.info.mockImplementation((code: string) => { if (code === 'JOB_COMPLETED') throw new Error('Log store unavailable'); });
    deps.logs.warn.mockImplementation(() => { throw new Error('Diagnostic store unavailable'); });
    const job = await startInstallPipeline(deps as any, { accountId: 'acc-1', ipaId: 'ipa-1', deviceUdid: 'device-1' });
    await expect(awaitJobTerminal(db as any, job.id)).resolves.toMatchObject({ status: 'completed', outcome: 'installed' });
    await new Promise(resolve => setImmediate(resolve));
    expect(db.getJob(job.id)).toMatchObject({ status: 'completed', outcome: 'installed', error: null });
    expect(fallback).toHaveBeenCalledWith('[pipeline] Failed to publish completed operation diagnostics', expect.objectContaining({ error: expect.stringContaining('Log store unavailable') }));
  });
});

describe('renewal and tracking removal serialization', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    for (const root of fixtureRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  it.each(['helper-forget', 'host-force', 'host-uninstall'] as const)('serializes delayed renewal with %s removal and preserves its intended effects', async mode => {
    const { forgetInstalledApp, removeInstalledApp } = await import('../src/server/services/shared-backend');
    const installing = heldOperation();
    const finishInstall = heldOperation();
    let installedOnDevice = true;
    const { deps, db } = createDeps({ installApp: async () => {
      installing.release(); await finishInstall.promise; installedOnDevice = true;
    } });
    let stored: InstalledApp | null = installFixture(deps);
    db.getInstalledApp.mockImplementation(() => answered(db, stored && clone(stored)));
    db.upsertInstalledApp.mockImplementation((saved: InstalledApp) => { stored = clone(saved); return saved.id; });
    const deleteRecord = vi.fn(() => { stored = null; });
    Object.assign(db, { deleteInstalledApp: deleteRecord, listInstalledApps: () => stored ? [clone(stored)] : [] });
    const uninstall = vi.fn(async () => { installedOnDevice = false; });
    const ctx = { db, devices: { ...deps.devices, uninstallApp: uninstall } } as any;
    const job = await startInstallPipeline(deps as any, renewalCommand);
    await installing.promise;
    const forgetting = mode === 'helper-forget'
      ? forgetInstalledApp(ctx, 'installed-1')
      : removeInstalledApp(ctx, 'installed-1', mode === 'host-force');
    try {
      await new Promise(resolve => setImmediate(resolve));
      expect(deleteRecord).not.toHaveBeenCalled();
    } finally {
      finishInstall.release();
    }
    expect(await forgetting).toBeTruthy();
    expect(await waitForTerminalJob(db, job.id)).toMatchObject({ status: 'completed', outcome: 'renewed' });
    expect(stored).toBeNull();
    expect(installedOnDevice).toBe(mode !== 'host-uninstall');
    expect(uninstall).toHaveBeenCalledTimes(mode === 'host-uninstall' ? 1 : 0);
  });

  it('refuses a bounded device mutation while the device stays busy and never runs it later', async () => {
    const { withDeviceLock } = await import('../src/server/pipeline');
    const held = heldOperation();
    const occupied = heldOperation();
    const holding = withDeviceLock('busy-device', async () => { occupied.release(); await held.promise; });
    await occupied.promise;
    const mutation = vi.fn(async () => 'uninstalled');
    await expect(withDeviceLock('busy-device', mutation, { waitMs: 20 })).rejects.toMatchObject({ code: 'DEVICE_BUSY', statusCode: 409 });
    held.release();
    await holding;
    await expect(withDeviceLock('busy-device', async () => 'next', { waitMs: 20 })).resolves.toBe('next');
    expect(mutation).not.toHaveBeenCalled();
  });

  it('does not resurrect tracking when a queued renewal acquires the device after removal', async () => {
    const { forgetInstalledApp } = await import('../src/server/services/shared-backend');
    const { withDeviceLock } = await import('../src/server/pipeline');
    const held = heldOperation();
    const occupied = heldOperation();
    const holding = withDeviceLock('device-1', async () => { occupied.release(); await held.promise; });
    await occupied.promise;
    const { deps, db } = createDeps();
    let stored: InstalledApp | null = installFixture(deps);
    db.getInstalledApp.mockImplementation(() => answered(db, stored && clone(stored)));
    Object.assign(db, { deleteInstalledApp: vi.fn(() => { stored = null; }), listInstalledApps: () => stored ? [clone(stored)] : [] });
    const forgetting = forgetInstalledApp({ db } as any, 'installed-1');
    const job = await startInstallPipeline(deps as any, renewalCommand);
    held.release();
    await holding;
    await forgetting;
    expect(await waitForTerminalJob(db, job.id)).toMatchObject({ status: 'failed' });
    expect(stored).toBeNull();
    expect(deps.devices.installApp).not.toHaveBeenCalled();
    expect(deps.accounts.refreshAuth).not.toHaveBeenCalled();
    expect(db.upsertInstalledApp).not.toHaveBeenCalled();
  });
});
