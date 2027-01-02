// ─── Six-step install pipeline with durable progress ────────────────
// Features:
//   • Per-device mutex (only one install per device at a time)
//   • Each step updates job status in real-time (for SSE)
//   • Full crash recovery: incomplete jobs marked failed on startup
//   • Command audit trail for every shell command

import { randomUUID } from 'node:crypto';
import type { Database } from '../state/database';
import type { LogService } from '../services/log-service';
import type { AppleAccountService } from '../services/apple-account-service';
import type { ProvisioningService } from '../services/provisioning-service';
import type { DeviceService } from '../services/device-service';
import type { IpaService } from '../services/ipa-service';
import { confirmDeviceProfiles } from '../services/device-profile-evidence';
import { findReachable } from '../services/reachable-phone';
import { beginUse, endUse } from '../apple/apple-line';
import { Press } from '../apple/press';
import type { EncryptionProvider } from '../types';
import { describeLeftOut, prepareApp, rehearseSigning, signIpa, type PreparedApp } from '../signing';
import type {
  InstallJob,
  PipelineStep,
  PipelineStepName,
  IpaArtifact,
  AppleAccount,
  JobStatus,
  JobLogEntry,
  LogLevel,
  InstalledApp,
  InstallRecipe,
} from '../../shared/types';
import { PIPELINE_STEPS, LOG_CODES, nothingDoneText, stepLabel } from '../../shared/constants';
import { hashArtifact, InstallRepairRequiredError, isSameVersion, makeInstallRecipe, recipeForInstalledApp, renewalBlockedError, resolveInstalledCommand, ReviewAlreadyDoneError } from '../services/install-recipe';
import { readSchedulerConfig } from '../services/scheduler-config';
import type { ProvisioningResult } from '../services/provisioning-service';
import { canCancelJob, isInstallJobTerminal } from '../../shared/job-lifecycle';
import { hasToLastLonger, isRenewalDue, whatHelps } from '../../shared/renewal-due';
import { AppError, CertificateNotYetError, describeError, PipelineError, DeviceError, DeviceBusyError, SigningError, Apple2FARequiredError, ProvisioningError, isExpiredDeveloperSessionError, saveFirst } from '../utils/errors';
import {
  fingerprintInstallCommand,
  IdempotencyConflictError,
  normalizeInstallCommand,
  type InstallPipelineParams,
  type NormalizedInstallCommand,
} from '../utils/idempotency';
import { notifyInstalledAppsChanged } from '../services/installed-app-events';
import { needFittingDevice } from './device-fit';
import { withStepTimeout } from './step-timeout';
import { sanitizeJobLogLine } from './job-log-sanitizer';
import { JOB_ADMISSION_LIMITS, JobAdmissionError } from './job-admission';

export {
  bindInstallJobIdempotencyKey,
  findIdempotentInstallJob,
  findIdempotentOperationJob,
} from '../utils/idempotency';
export type { InstallPipelineParams } from '../utils/idempotency';

// ─── Job Cancellation ────────────────────────────────────────────────

const cancelledJobs = new Set<string>();
const JOB_CANCELLED_MESSAGE = 'This was cancelled';

function throwIfCancellationRequested(jobId: string): void {
  if (cancelledJobs.has(jobId)) {
    throw new PipelineError('JOB_CANCELLED', JOB_CANCELLED_MESSAGE);
  }
}

// ─── Per-device Mutex ────────────────────────────────────────────────

type MutexRelease = () => void;
const deviceLocks = new Map<string, Promise<void>>();

async function acquireDeviceLock(udid: string, waitMs?: number): Promise<MutexRelease> {
  // Chain on the existing lock promise to serialize access per device
  const prev = deviceLocks.get(udid) ?? Promise.resolve();
  let release!: MutexRelease;
  const next = new Promise<void>(resolve => { release = resolve; });
  // Immediately install our promise so the next caller waits on us
  deviceLocks.set(udid, next);
  const releaseChain = () => {
    // Only delete if we're still the latest lock in the chain
    if (deviceLocks.get(udid) === next) deviceLocks.delete(udid);
    release();
  };
  if (waitMs === undefined) {
    await prev;
    return releaseChain;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const acquired = await Promise.race([
    prev.then(() => true),
    new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), waitMs); }),
  ]);
  clearTimeout(timer);
  if (!acquired) {
    // Keep the chain intact for later callers without ever running this operation.
    void prev.then(releaseChain);
    throw new DeviceBusyError();
  }
  return releaseChain;
}

/**
 * Serialize other device mutations with installation and renewal. With
 * `waitMs`, give up instead of queuing a mutation the requester has stopped
 * waiting for.
 */
export async function withDeviceLock<T>(udid: string, operation: () => Promise<T>, options: { waitMs?: number } = {}): Promise<T> {
  const release = await acquireDeviceLock(udid, options.waitMs);
  try {
    return await operation();
  } finally {
    release();
  }
}

// ─── Event Emitter for Pipeline Progress ─────────────────────────────

type PipelineListener = (job: InstallJob) => void;
const listeners: PipelineListener[] = [];
type PipelineJobLogListener = (entry: JobLogEntry) => void;
const logListeners: PipelineJobLogListener[] = [];
const jobLogs = new Map<string, JobLogEntry[]>();
const MAX_JOB_LOG_LINES = 300;
const MAX_JOB_LOG_ENTRIES = 100;

function evictStaleJobLogs(): void {
  if (jobLogs.size <= MAX_JOB_LOG_ENTRIES) return;
  const keysToDelete = [...jobLogs.keys()].slice(0, jobLogs.size - MAX_JOB_LOG_ENTRIES);
  for (const key of keysToDelete) {
    jobLogs.delete(key);
  }
}

export function onPipelineUpdate(listener: PipelineListener): () => void {
  listeners.push(listener);
  return () => {
    const idx = listeners.indexOf(listener);
    if (idx >= 0) listeners.splice(idx, 1);
  };
}

function notifyListeners(job: InstallJob): void {
  // Whoever hears that it is over may go on with what it used.
  if (isInstallJobTerminal(job.status)) endUse(job.id);
  // A copy, because whoever waited for the end stops listening here, and the next one would be left out.
  for (const listener of [...listeners]) {
    try { listener(job); } catch (err) {
      console.warn('[pipeline] Listener error:', err);
    }
  }
}

export function onPipelineJobLog(listener: PipelineJobLogListener): () => void {
  logListeners.push(listener);
  return () => {
    const idx = logListeners.indexOf(listener);
    if (idx >= 0) logListeners.splice(idx, 1);
  };
}

export function getJobLogs(jobId: string): JobLogEntry[] {
  return [...(jobLogs.get(jobId) ?? [])];
}

function appendJobLog(db: Database, entry: Omit<JobLogEntry, 'sequence'>): void {
  let persisted: JobLogEntry;
  try {
    persisted = db.appendJobLog(entry, MAX_JOB_LOG_LINES);
  } catch (error) {
    console.warn(`[pipeline] Durable job log write failed for ${entry.jobId}; live publication skipped.`, error);
    return;
  }
  const entries = jobLogs.get(persisted.jobId) ?? [];
  entries.push(persisted);
  if (entries.length > MAX_JOB_LOG_LINES) {
    entries.splice(0, entries.length - MAX_JOB_LOG_LINES);
  }
  jobLogs.set(persisted.jobId, entries);
  evictStaleJobLogs();
  for (const listener of logListeners) {
    try {
      listener(persisted);
    } catch (err) {
      console.warn('[pipeline] Job log listener error:', err);
    }
  }
}

function logJobLine(
  db: Database,
  job: InstallJob,
  level: LogLevel,
  message: string,
  step: PipelineStepName | null,
  meta?: Record<string, unknown>,
): void {
  const sanitized = sanitizeJobLogLine(job, message, meta);
  appendJobLog(db, {
    id: randomUUID(),
    jobId: job.id,
    step,
    level,
    message: sanitized.message,
    meta: sanitized.meta,
    at: new Date().toISOString(),
  });
}

// ─── The one way a job changes ──────────────────────────────────────
// First the disk, then everybody else. A change is made on a copy, and only what was written
// becomes the job. So nobody hears of anything the database does not know, and nothing is
// taken for over that is not.

/** `change` can save more along with it. Then either all of it is there afterwards or nothing. */
type JobChange = (next: InstallJob) => void;

function writeJob(db: Database, job: InstallJob, change: JobChange): void {
  const next = structuredClone(job);
  db.runInTransaction(() => {
    next.updatedAt = new Date().toISOString();
    change(next);
    db.updateJob(next);
    if (isInstallJobTerminal(next.status)) db.pruneTerminalJobLogs(next.id, MAX_JOB_LOG_LINES);
  });
  Object.assign(job, next);
  notifyListeners(job);
}

/** Throws when the disk does not take it. Then nothing has changed. */
function changeJob(db: Database, job: InstallJob, change: JobChange): void {
  saveFirst(() => writeJob(db, job, change));
}

const FIRST_TRY_AGAIN_MS = 1_000;
const LONGEST_TRY_AGAIN_MS = 60_000;

/**
 * For the end of a job, and for everything once the phone has the app. A disk that does not take it is asked
 * again until it does, and until then the phone and the account are not free. Closing SideLink ends that, and
 * the next start finds the job unfinished. The first try is made before this returns.
 */
async function changeJobForSure(db: Database, job: InstallJob, change: JobChange): Promise<void> {
  for (let waitMs = FIRST_TRY_AGAIN_MS; ; waitMs = Math.min(waitMs * 2, LONGEST_TRY_AGAIN_MS)) {
    try {
      writeJob(db, job, change);
      if (waitMs > FIRST_TRY_AGAIN_MS) logJobLine(db, job, 'warn', 'The disk took nothing for a while, so this was saved late', job.currentStep as PipelineStepName | null);
      return;
    } catch (error) {
      // Either SideLink itself says no, or the same would go wrong every time.
      if (error instanceof AppError || /^SQLITE_CONSTRAINT/.test(String((error as { code?: unknown } | null)?.code)) || !db.isOpen) throw error;
      if (waitMs === FIRST_TRY_AGAIN_MS) console.warn(`[pipeline] Could not save how ${job.id} stands. Trying again until it works:`, error);
      await new Promise(resolve => setTimeout(resolve, waitMs).unref());
    }
  }
}

function stepOf(job: InstallJob, name: PipelineStepName): PipelineStep {
  const step = job.steps.find(entry => entry.name === name);
  if (!step) throw new PipelineError('UNKNOWN_STEP', `Unknown step: ${name}`);
  return step;
}

// ─── 2FA Pause / Resume ─────────────────────────────────────────────

/** A job that waits until its Apple account is signed in, whoever types the code. */
interface CodeWaiter {
  accountId: string;
  submit(code: string, requestId?: string): void;
  cancel(): void;
}

const codeWaiters = new Map<string, CodeWaiter>();

/**
 * Hands a code to a waiting job. Returns false when the job does not wait.
 * What Apple says about it shows on the job: every job of that account goes on
 * after the right code, and keeps waiting with a message after a wrong one.
 * `requestId` is the request that was on the screen.
 */
export function submitJobTwoFA(jobId: string, code: string, requestId?: string): boolean {
  const waiter = codeWaiters.get(jobId);
  waiter?.submit(code, requestId);
  return waiter !== undefined;
}

/**
 * Check whether a job is currently waiting for 2FA.
 */
export function isJobWaitingFor2FA(jobId: string): boolean {
  return codeWaiters.has(jobId);
}

/** Ends when the account is signed in, Apple closes the request, the request is too old or the job is cancelled. */
async function waitForSignIn(
  { db, accounts }: Pick<PipelineDeps, 'db' | 'accounts'>,
  job: InstallJob,
  stepName: PipelineStepName,
  first: Apple2FARequiredError,
): Promise<void> {
  const cleanups: Array<() => void> = [];
  let request = first;
  try {
    await new Promise<void>((resolve, reject) => {
      /** Only the account knows whether there is still a code to wait for. */
      const isOver = (why: () => Error): boolean => {
        const account = accounts.get(job.accountId);
        if (account?.status === 'requires_2fa') {
          // Apple can have asked for another one, and then the job waits for that.
          request = accounts.getCodeRequest(account.appleId) ?? request;
          return false;
        }
        if (account?.status === 'active') resolve();
        else reject(why());
        return true;
      };
      let heard: Error | null = null;
      /** Apple said no to a code, or the one typed for this job went nowhere. */
      const hear = (error: Error) => {
        // One that Apple looked at is told to every job, and then comes back to the one it was typed for. That can have ended by then.
        if (error === heard || codeWaiters.get(job.id) !== waiter) return;
        heard = error;
        if (isOver(() => error)) return;
        try {
          changeJob(db, job, next => { next.error = error.message; });
        } catch (failure) {
          // The others that wait for this account have to hear it too.
          console.warn(`[pipeline] Could not save what Apple said about the code: ${job.id}`, failure);
        }
        logJobLine(db, job, 'warn', error.message, stepName);
      };
      // The account says so too when the time for the code is over. Everything else it says better.
      const whyOver = () => request.end.msLeft === 0
        ? new PipelineError('TWO_FA_TIMEOUT', 'No code was entered in time. Sign in again on the page Apple Account, then start again.')
        : accounts.whyItWaits(job.accountId);
      cleanups.push(
        accounts.onChange(() => { isOver(whyOver); }),
        accounts.onCodeFailed((accountId, error) => { if (accountId === job.accountId) hear(error); }),
      );
      const waiter: CodeWaiter = {
        accountId: job.accountId,
        submit: (code, requestId) => { accounts.complete2FAForAccount(job.accountId, code, requestId).then(() => resolve(), hear); },
        cancel: () => reject(new PipelineError('JOB_CANCELLED', JOB_CANCELLED_MESSAGE)),
      };
      codeWaiters.set(job.id, waiter);
      // The code can have ended before this began to listen.
      if (request.end.isOver) isOver(whyOver);
    });
  } finally {
    codeWaiters.delete(job.id);
    for (const cleanup of cleanups) cleanup();
  }
}

async function pauseForTwoFactor(
  deps: Pick<PipelineDeps, 'db' | 'logs' | 'accounts'>,
  job: InstallJob,
  stepName: PipelineStepName,
  reason: string,
  request: Apple2FARequiredError,
): Promise<AppleAccount> {
  const { db, logs, accounts } = deps;

  try {
    // Cancelled while Apple was being asked.
    throwIfCancellationRequested(job.id);
    changeJob(db, job, next => { next.status = 'waiting_2fa' as JobStatus; });
    logJobLine(db, job, 'warn', reason, stepName, { expiresAt: new Date(request.end.at).toISOString() });
    logs.info(LOG_CODES.JOB_WAITING_2FA, `Waiting for a code from Apple: ${job.id}`, {
      jobId: job.id,
      step: stepName,
    });
    await waitForSignIn(deps, job, stepName, request);
  } catch (error) {
    if (cancelledJobs.has(job.id)) {
      // A job that shared this sign-in may start to wait a moment later.
      await new Promise(resolve => setImmediate(resolve));
      // Nobody is left to use the code, so the next job must ask for a new one.
      if (![...codeWaiters.values()].some(waiter => waiter.accountId === job.accountId)) {
        accounts.closeCodeRequest(job.accountId, request);
      }
    }
    throw error;
  }

  const account = accounts.get(job.accountId);
  if (!account) {
    throw new PipelineError('ACCOUNT_NOT_FOUND', 'This Apple Account is no longer in SideLink');
  }

  changeJob(db, job, next => { next.status = 'running'; next.error = null; });
  logJobLine(db, job, 'info', 'Apple accepted the code. SideLink goes on', stepName);
  logs.info(LOG_CODES.APPLE_AUTH_2FA_SUBMITTED, `Apple accepted the code, going on: ${job.id}`, {
    jobId: job.id,
    step: stepName,
  });

  return account;
}

// ─── Pipeline Orchestrator ───────────────────────────────────────────

export interface PipelineDeps {
  db: Database;
  logs: LogService;
  accounts: AppleAccountService;
  provisioning: ProvisioningService;
  devices: DeviceService;
  ipas: IpaService;
  encryption: EncryptionProvider;
}

export interface InstallPipelineStart {
  disposition: 'created' | 'replayed';
  job: InstallJob;
}

function nonBlankReceiptName(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function resolveReceiptAppName(db: Database, command: NormalizedInstallCommand): string {
  return nonBlankReceiptName(command.customDisplayName)
    ?? nonBlankReceiptName(
      command.installedAppId ? db.getInstalledApp(command.installedAppId)?.appName : null,
    )
    ?? nonBlankReceiptName(db.getIpaMetadata(command.ipaId)?.bundleName)
    ?? 'App';
}

/**
 * Start a new install pipeline job.
 */
export async function startInstallPipeline(
  deps: PipelineDeps,
  params: InstallPipelineParams,
): Promise<InstallJob> {
  return (await startInstallPipelineWithDisposition(deps, params)).job;
}

export async function startInstallPipelineWithDisposition(
  deps: PipelineDeps,
  params: InstallPipelineParams,
): Promise<InstallPipelineStart> {
  const { db, logs } = deps;
  const command = normalizeInstallCommand(resolveInstalledCommand(db, params));

  // Create job record
  const jobId = randomUUID();
  const now = new Date().toISOString();
  const job: InstallJob = {
    id: jobId,
    accountId: command.accountId,
    ipaId: command.ipaId,
    deviceUdid: command.deviceUdid,
    includeExtensions: command.includeExtensions,
    bundleIdStrategy: command.bundleIdStrategy,
    customDisplayName: command.customDisplayName,
    receiptAppName: resolveReceiptAppName(db, command),
    operation: command.operation,
    installedAppId: command.installedAppId,
    outcomeReconciledAt: null,
    outcome: null,
    outcomeReason: null,
    installRecipe: null,
    verification: null,
    repairArtifactSha256: command.repairArtifactSha256 ?? null,
    renewEarly: command.renewEarly,
    status: 'queued',
    currentStep: null,
    steps: PIPELINE_STEPS.map(step => ({
      name: step.key as PipelineStep['name'],
      status: 'pending' as const,
      startedAt: null,
      completedAt: null,
      error: null,
    })),
    error: null,
    revision: 0,
    createdAt: now,
    updatedAt: now,
  };

  const admission = db.admitJob(
    job,
    JOB_ADMISSION_LIMITS,
    params.idempotencyKey
      ? { key: params.idempotencyKey, commandFingerprint: fingerprintInstallCommand(command) }
      : undefined,
  );
  if (admission.disposition === 'conflict') throw new IdempotencyConflictError();
  if (admission.disposition === 'rejected') throw new JobAdmissionError(admission.scope);
  if (admission.disposition === 'replayed') {
    return { disposition: 'replayed', job: structuredClone(admission.job) };
  }

  notifyListeners(job);
  logJobLine(db, job, 'info', 'Waiting in line', null);
  logs.info(LOG_CODES.JOB_STARTED, `Task started: ${jobId}`, {
    jobId, accountId: params.accountId, ipaId: params.ipaId, deviceUdid: params.deviceUdid,
  });

  // Run asynchronously with per-device lock
  runPipeline(deps, job, params.isByItself ? undefined : new Press(db, job.accountId)).catch(error => {
    logs.error(LOG_CODES.JOB_FAILED, `Task stopped by a fault: ${jobId}`, {
      jobId, error: String(error),
    });
  });

  return { disposition: 'created', job: structuredClone(job) };
}

/**
 * Observe a job until its durable record reaches a terminal state.
 *
 * The event bus is only an accelerator. Subscribing before reading SQLite
 * closes the race where a fast job finishes between the initial read and the
 * listener registration, while the database remains the source of truth.
 */
export function awaitJobTerminal(db: Database, jobId: string): Promise<InstallJob> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let unsubscribe = () => {};

    const settleFromDurableState = (candidate: InstallJob | null | undefined) => {
      if (settled || !candidate || candidate.id !== jobId || !isInstallJobTerminal(candidate.status)) {
        return;
      }

      const durableJob = db.getJob(jobId);
      if (!durableJob || !isInstallJobTerminal(durableJob.status)) {
        return;
      }

      settled = true;
      unsubscribe();
      resolve(durableJob);
    };

    unsubscribe = onPipelineUpdate(settleFromDurableState);
    const current = db.getJob(jobId);
    if (!current) {
      settled = true;
      unsubscribe();
      reject(new PipelineError('JOB_NOT_FOUND', `This task is no longer in SideLink: ${jobId}`));
      return;
    }
    settleFromDurableState(current);
  });
}

/**
 * Get the current state of a job.
 */
export function getJob(db: Database, jobId: string): InstallJob | null {
  return db.getJob(jobId) ?? null;
}

/**
 * List all jobs, optionally filtered.
 */
export function listJobs(db: Database, filters?: {
  accountId?: string;
  deviceUdid?: string;
  status?: string;
}): InstallJob[] {
  return db.listJobs(filters);
}

/**
 * Mark any in-progress jobs as failed (crash recovery on startup).
 */
export function recoverStalledJobs(db: Database, logs: LogService): number {
  // Recovery must not inherit the interactive job-list endpoint's 50-row
  // default. SQLite LIMIT -1 is unbounded, so every stale job is terminalized.
  const queued = db.listJobs({ status: 'queued' }, -1);
  const running = db.listJobs({ status: 'running' }, -1);
  const waiting = db.listJobs({ status: 'waiting_2fa' }, -1);
  const stalled = [...queued, ...running, ...waiting];
  let count = 0;
  for (const job of stalled) {
    void changeJobForSure(db, job, next => {
      next.status = 'failed';
      next.error = job.verification
        ? 'The app is on the device, but SideLink was restarted before it could save that. Start it again.'
        : 'SideLink was restarted in the middle of this. Start it again.';
      for (const step of next.steps) {
        if (step.status === 'running') {
          step.status = 'failed';
          step.error = 'SideLink was restarted';
          step.completedAt = next.updatedAt;
        }
      }
    }).catch(error => console.warn(`[pipeline] Could not end a task of the last start: ${job.id}`, error));
    count++;
  }
  if (count > 0) {
    logs.warn(LOG_CODES.JOB_RECOVERED, `SideLink was restarted while ${count} task${count === 1 ? '' : 's'} ran. Start ${count === 1 ? 'it' : 'them'} again`, { count });
  }
  return count;
}

/**
 * Cancel a queued or running job, as long as the phone is not installing yet.
 */
export function cancelJob(db: Database, jobId: string): boolean {
  const job = db.getJob(jobId);
  if (!job) return false;

  if (!canCancelJob(job)) return false;
  if (cancelledJobs.has(jobId)) return false;

  cancelledJobs.add(jobId);
  codeWaiters.get(jobId)?.cancel();

  if (job.status === 'queued') {
    // A queued job has not acquired device ownership or started side effects,
    // so its cancellation can become durable immediately. Keep the marker so
    // the waiting pipeline exits before setting `running` when the lock opens.
    void changeJobForSure(db, job, next => {
      next.status = 'failed';
      next.error = JOB_CANCELLED_MESSAGE;
    }).catch(error => console.warn(`[pipeline] Could not end a cancelled task: ${job.id}`, error));
  }

  // Running and 2FA-waiting jobs remain nonterminal until their active step
  // has drained. That prevents observers from accepting overlapping work
  // while an external side effect may still be finishing.

  return true;
}

// ─── Pipeline Steps ──────────────────────────────────────────────────

async function runPipeline(deps: PipelineDeps, job: InstallJob, press: Press | undefined): Promise<void> {
  const { db, logs, accounts, provisioning, devices, ipas } = deps;
  const release = await acquireDeviceLock(job.deviceUdid);

  // The unpacked app. It lies on the disk from the first step to the end of the job.
  let prepared: PreparedApp | undefined;
  const use = beginUse(job.id, job.accountId, job.receiptAppName);
  /** Right before the next change at Apple or on the phone. */
  const assertWorthIt = async () => {
    throwIfCancellationRequested(job.id);
    await findReachable(devices, job.deviceUdid);
    // To look again takes a moment.
    throwIfCancellationRequested(job.id);
  };

  try {
    throwIfCancellationRequested(job.id);
    changeJob(db, job, next => { next.status = 'running'; });
    logJobLine(db, job, 'info', 'The device is free. SideLink starts now', null);

    // Context accumulated through the pipeline
    let ipa: IpaArtifact | undefined;
    let account: AppleAccount | undefined;
    let provisionResult: ProvisioningResult | undefined;
    let signedIpaPath: string | undefined;
    let previousApp: InstalledApp | null = null;
    let previousRecipe: InstallRecipe | null = null;
    let artifactSha256 = '';
    let verifiedExpiry = '';
    let requireExpiryAfter: string | undefined;
    const nameFor = (file: IpaArtifact) => [job.customDisplayName, previousApp?.appName].find(nonBlankReceiptName) ?? file.bundleName;
    /** Another tool can end the certificate while this job signs with it, and time goes by. */
    const hasSignatureEnded = () => db.mayCertificateHaveEnded(provisionResult!.certificate.id) || Date.parse(verifiedExpiry) <= Date.now();
    /**
     * Whether SideLink can renew this app as it is now. Asked before a sign-in, and again right before the first
     * change at Apple. The sign-in says which team the account uses, and that can be the one of the app again.
     */
    const assertRenewable = ({ isSignedIn }: { isSignedIn: boolean }) => {
      if (!previousApp) return;
      const now = db.getInstalledApp(previousApp.id);
      if (!now) throw new InstallRepairRequiredError('This app is no longer in Apps.');
      const help = whatHelps(now);
      if (!help || (help === 'review' && job.operation === 'repair') || (now.mustInstallAgain === 'other-team' && !isSignedIn)) return;
      throw renewalBlockedError(now);
    };

    // Decide no-op after acquiring the same device lock as installs. Another
    // queued renewal may already have advanced expiry while this job waited.
    if (job.installedAppId) {
      previousApp = db.getInstalledApp(job.installedAppId);
      if (!previousApp) throw new InstallRepairRequiredError('This app is no longer in Apps.');
      // Only a review may bring a new file, and only for one that was deleted.
      const newFile = job.operation === 'repair' && previousApp.ipaId === null;
      if (previousApp.accountId !== job.accountId || previousApp.deviceUdid !== job.deviceUdid
        || (previousApp.ipaId !== job.ipaId && !newFile)) throw new InstallRepairRequiredError();
      previousRecipe = recipeForInstalledApp(previousApp);
      const previousExpiry = Date.parse(previousApp.expiresAt);
      const due = isRenewalDue(previousApp, readSchedulerConfig(db).refreshThresholdMs);
      // A reactivated app is not on the phone, so there the current profile is good enough too.
      if (Number.isFinite(previousExpiry) && hasToLastLonger(previousApp) && (due || job.operation !== 'reactivation')) {
        requireExpiryAfter = previousApp.expiresAt;
      }
      const reason = job.operation === 'refresh'
        ? previousApp.status === 'deactivated' ? 'deactivated' : due || job.renewEarly ? null : 'not_due'
        // Reactivate was pressed twice, or another page did it first.
        : job.operation === 'reactivation' && previousApp.status === 'active' ? 'active' : null;
      if (reason) {
        await saveNothingDone(db, job, reason);
        logJobLine(db, job, 'info', nothingDoneText(job), null);
        return;
      }
    } else if (job.operation !== 'install') {
      throw new InstallRepairRequiredError('This app is no longer in Apps.');
    }

    // ── Step 1: Validate ──────────────────────────────────────────
    await runStep(db, job, 'validate', async () => {
      if (!job.ipaId) throw new PipelineError('IPA_NOT_FOUND', 'The app file is gone. Upload it again, then start again.');
      ipa = ipas.get(job.ipaId) ?? undefined;
      if (!ipa) throw new PipelineError('IPA_NOT_FOUND', 'The app file is gone. Upload it again, then start again.');

      assertRenewable({ isSignedIn: false });
      artifactSha256 = previousApp ? await ipas.checkFileOf(previousApp, ipa) : await hashArtifact(ipa.filePath);
      // Reading the file can have shown that it is another one now. A renewal knows its checksum.
      assertRenewable({ isSignedIn: false });
      if (job.operation === 'install' || job.operation === 'repair') ipa = await ipas.confirmFile(ipa);
      if (job.operation === 'repair') {
        if (!previousApp || job.repairArtifactSha256 !== artifactSha256 || !isSameVersion(previousApp, ipa)) {
          throw new InstallRepairRequiredError('The file you confirmed no longer fits this app. Review its settings again.');
        }
        if (!db.getInstalledApp(previousApp.id)?.renewalRepairRequired) throw new ReviewAlreadyDoneError();
      }

      const device = devices.get(job.deviceUdid);
      if (!device) throw new DeviceError('DEVICE_NOT_CONNECTED', 'The device is not connected. Connect it with a cable, or bring it to the same Wi-Fi, and try again.');
      // The next steps use up an App ID and can give up a certificate. So everything this computer
      // can find out about the file comes first: whether its settings can be saved for a renewal,
      // whether it can be signed, and whether this device would take it.
      const extensions = job.includeExtensions ? (ipa.extensions ?? []).map(extension => extension.bundleId) : null;
      await rehearseSigning(ipa.filePath, extensions, job.customDisplayName ?? undefined);
      makeInstallRecipe(job, ipa, artifactSha256, nameFor(ipa), {
        teamId: 'not known yet', effectiveBundleId: ipa.bundleId,
        extensions: (extensions ?? []).map(bundleId => ({ originalBundleId: bundleId, effectiveBundleId: bundleId })),
      });
      throwIfCancellationRequested(job.id);
      prepared = await prepareApp(ipa.filePath, extensions);
      needFittingDevice(prepared, device);
      if (prepared.leftOut.length > 0) {
        const note = describeLeftOut(prepared.leftOut);
        changeJob(db, job, next => { stepOf(next, 'validate').note = note; });
        logJobLine(db, job, 'warn', note, 'validate');
      }
      // A sign-in can send somebody a code, so there has to be a phone to install on.
      await assertWorthIt();
    });

    // ── Step 2: Authenticate ──────────────────────────────────────
    await runStep(db, job, 'authenticate', async () => {
      assertRenewable({ isSignedIn: false });
      account = accounts.get(job.accountId) ?? undefined;
      if (!account) throw new PipelineError('ACCOUNT_NOT_FOUND', 'This Apple Account is no longer in SideLink');

      try {
        // Refresh session — returns cached session if recent, otherwise re-authenticates.
        await accounts.refreshAuth(job.accountId);
        account = accounts.get(job.accountId) ?? undefined;
      } catch (error) {
        if (!(error instanceof Apple2FARequiredError)) throw error;
        account = await pauseForTwoFactor(deps, job, 'authenticate', 'Waiting for a code from Apple', error);
      }
    });

    // ── Step 3: Provision ─────────────────────────────────────────
    await runStep(db, job, 'provision', async () => {
      if (!account || !ipa) throw new PipelineError('MISSING_CONTEXT', 'SideLink lost track of this install. Start it again.');
      const currentIpa = ipa;
      const extensionBundleIds = job.includeExtensions
        ? (currentIpa.extensions ?? []).map(e => e.bundleId)
        : [];
      const provision = () => accounts.withDevClient(job.accountId, (devClient) => {
        // Only now: signing in is when SideLink hears which team it is, and that Apple lists an older one again.
        account = accounts.get(job.accountId) ?? undefined;
        if (!account) throw new PipelineError('ACCOUNT_NOT_FOUND', 'This Apple Account is no longer in SideLink');
        assertRenewable({ isSignedIn: true });
        return provisioning.provision(
          devClient,
          account,
          job.deviceUdid,
          devices.get(job.deviceUdid)?.name ?? 'Unnamed device',
          currentIpa.bundleId,
          nameFor(currentIpa),
          previousApp?.bundleId,
          extensionBundleIds,
          { bundleIdStrategy: job.bundleIdStrategy, requireExpiryAfter, use, press, mayChange: assertWorthIt },
        ).catch(async (error: unknown) => {
          // The next thing would be a new sign-in, and that can send somebody a code.
          if (isExpiredDeveloperSessionError(error)) await assertWorthIt();
          throw error;
        });
      }, () => {
        logs.warn(LOG_CODES.APPLE_SESSION_REFRESHED, `The Apple sign-in ended in the middle, and SideLink signed in again: ${job.id}`, {
          jobId: job.id,
          accountId: job.accountId,
        });
        logJobLine(db, job, 'warn', 'The Apple sign-in ended in the middle. SideLink has signed in again and tries once more.', 'provision');
      });

      try {
        provisionResult = await provision();
      } catch (error) {
        if (!(error instanceof Apple2FARequiredError)) throw error;
        await pauseForTwoFactor(
          deps,
          job,
          'provision',
          'Apple wants a new code before SideLink can go on.',
          error,
        );
        provisionResult = await provision();
      }

      if (!provisionResult) throw new PipelineError('MISSING_CONTEXT', 'SideLink lost track of this install. Start it again.');
      // An app stops with its certificate, whatever its profile says.
      const expires = [provisionResult.certificate, provisionResult.profile, ...provisionResult.extensionProfiles.map(ep => ep.profile)]
        .map(part => Date.parse(part.expiresAt));
      if (expires.some(value => !Number.isFinite(value) || value <= Date.now())) {
        throw new ProvisioningError('PROFILE_EXPIRY_INVALID', 'Apple sent a profile or a certificate that has already ended. Try again later.');
      }
      const minimumExpiry = Math.min(...expires);
      if (requireExpiryAfter && minimumExpiry <= Date.parse(requireExpiryAfter)) {
        throw new ProvisioningError('PROFILE_NOT_ADVANCED', 'The new signature would not last longer than the one in use. Nothing was installed. Try again later.');
      }
      verifiedExpiry = new Date(minimumExpiry).toISOString();
      if (previousApp && provisionResult.effectiveBundleId !== previousApp.bundleId) {
        throw new InstallRepairRequiredError('Apple would give this app another bundle ID, so it would not replace the one on the device. Nothing was installed. Review its settings.');
      }
      const recipe = makeInstallRecipe(job, currentIpa, artifactSha256, nameFor(currentIpa), {
        teamId: account.teamId, effectiveBundleId: provisionResult.effectiveBundleId,
        extensions: provisionResult.extensionProfiles.map(ep => ({ originalBundleId: ep.originalBundleId, effectiveBundleId: ep.effectiveBundleId })),
      });
      if (previousRecipe && job.operation !== 'repair'
        && JSON.stringify(recipe.extensions) !== JSON.stringify(previousRecipe.extensions)) {
        throw new InstallRepairRequiredError('Apple would give an extension of this app another bundle ID. Nothing was installed. Review the settings of this app.');
      }
      changeJob(db, job, next => { next.installRecipe = recipe; });
    });

    // ── Step 4: Sign ──────────────────────────────────────────────
    await runStep(db, job, 'sign', async () => {
      if (!provisionResult || !ipa || !prepared) throw new PipelineError('MISSING_CONTEXT', 'SideLink lost track of this install. Start it again.');
      if (await hashArtifact(ipa.filePath) !== artifactSha256) {
        throw new InstallRepairRequiredError('The app file changed in the middle of this. Nothing was installed. Review the settings of this app.');
      }

      // CertificateRecord.privateKeyPem is already decrypted by DB layer
      const privateKeyPem = provisionResult.certificate.privateKeyPem;
      if (!privateKeyPem) throw new SigningError('DECRYPT_FAILED', 'SideLink could not read its signing key. Try again.');

      const signingResult = await signIpa({
        app: prepared,
        provisioningProfileData: Buffer.from(provisionResult.profile.profileData, 'base64'),
        certificatePem: provisionResult.certificate.certificatePem,
        privateKeyPem,
        targetBundleId: provisionResult.effectiveBundleId,
        teamId: account!.teamId,
        // Rename only on request; the recipe restores a chosen name for renewals.
        customDisplayName: job.customDisplayName ?? undefined,
        extensionProfiles: job.includeExtensions
          ? provisionResult.extensionProfiles.map((ep: any) => ({
              bundleId: ep.effectiveBundleId,
              profileData: Buffer.from(ep.profile.profileData, 'base64'),
            }))
          : [],
      });

      signedIpaPath = signingResult.signedIpaPath;

      logs.info(LOG_CODES.APP_SIGNED, `Signed: ${ipa!.bundleName}`, {
        jobId: job.id, signedIpaPath,
      });
    });

    // ── Step 5: Install ───────────────────────────────────────────
    await runStep(db, job, 'install', async () => {
      if (!signedIpaPath) throw new PipelineError('NO_SIGNED_IPA', 'SideLink lost track of this install. Start it again.');
      if (hasSignatureEnded()) {
        throw new ProvisioningError('SIGNATURE_ENDED', 'The certificate or the profile for this app ended in the middle of this. Nothing was installed. Try again.');
      }
      await findReachable(devices, job.deviceUdid);

      await devices.installApp(job.deviceUdid, signedIpaPath!).catch((error: unknown) => {
        if (error instanceof DeviceError && error.code === 'PROFILE_REFUSED') {
          db.noteProfilesRefused([provisionResult!.profile, ...provisionResult!.extensionProfiles.map(ep => ep.profile)].map(profile => profile.id));
        }
        throw error;
      });
      const readback = await devices.verifyInstalledApp(job.deviceUdid, provisionResult!.effectiveBundleId,
        prepared!.bundleShortVersion, prepared!.bundleVersion);
      const embeddedProfiles = [provisionResult!.profile,
        ...(job.includeExtensions ? provisionResult!.extensionProfiles.map(ep => ep.profile) : [])];
      const profileEvidence = await confirmDeviceProfiles(
        () => devices.readInstalledProfiles(job.deviceUdid),
        embeddedProfiles.map(profile => profile.profileData),
        job.deviceUdid,
      );
      await changeJobForSure(db, job, next => { next.verification = { ...readback, ...profileEvidence }; });
      if (profileEvidence.deviceProfileCheck) {
        logJobLine(db, job, 'warn', profileEvidence.deviceProfileCheck === 'unavailable'
          ? 'The device did not say which profiles it has. SideLink took the end date from the profile it installed.'
          : 'The device did not name the profile of this app. SideLink took the end date from the profile it installed.', 'install');
      }

      logs.info(LOG_CODES.APP_INSTALLED, `App installed on ${job.deviceUdid}`, {
        jobId: job.id, deviceUdid: job.deviceUdid,
      });
    });

    // ── Step 6: Register ──────────────────────────────────────────
    await runStep(db, job, 'register', async () => {
      if (!ipa || !account || !provisionResult) throw new PipelineError('MISSING_CONTEXT', 'SideLink lost track of this install. Start it again.');

      if (!job.verification || !job.installRecipe) throw new PipelineError('INSTALL_NOT_VERIFIED', 'SideLink could not check that the app is on the device.');
      // All of it or nothing. Until it is there, nobody hears that the app is installed.
      await changeJobForSure(db, job, next => {
        const current = previousApp ? db.getInstalledApp(previousApp.id) : null;
        if (previousApp && (!current || current.expiresAt !== previousApp.expiresAt || current.status !== previousApp.status)) {
          throw new PipelineError('INSTALL_CHANGED', 'This app changed while SideLink was working on it. Look at it in Apps.');
        }
        db.upsertInstalledApp({
          ...(previousApp ? { id: previousApp.id } : {}),
          accountId: job.accountId,
          deviceUdid: job.deviceUdid,
          status: 'active',
          bundleId: provisionResult!.effectiveBundleId,
          originalBundleId: ipa!.bundleId,
          appName: job.installRecipe!.displayName,
          appVersion: ipa!.bundleShortVersion,
          ipaId: ipa!.id,
          profileId: provisionResult!.profile.id,
          certificateId: provisionResult!.certificate.id,
          signedIpaPath: signedIpaPath!,
          expiresAt: verifiedExpiry,
          installedAt: previousApp?.installedAt ?? new Date().toISOString(),
          lastRefreshAt: previousApp ? new Date().toISOString() : null,
          installRecipe: job.installRecipe,
          verification: job.verification,
        });
        // The device has this app now, so it is saved as it is. But nobody is told that it works.
        if (hasSignatureEnded()) return;
        next.status = 'completed';
        next.outcome = job.operation === 'reactivation' ? 'reactivated'
          : previousApp ? 'renewed' : 'installed';
        finishStep(next, 'register');
      }).catch((error: unknown) => {
        throw error instanceof AppError ? error
          : new PipelineError('INSTALL_NOT_SAVED', 'The app is on the device, but SideLink could not save that. Start it again.');
      });
      if (!isInstallJobTerminal(job.status)) {
        notifyInstalledAppsChanged(db.listInstalledApps());
        throw new ProvisioningError('SIGNATURE_ENDED', 'The app is on the device, but its certificate or its profile ended in the middle of this, so it may not open. Renew it in Apps.');
      }
    });

    if ('listInstalledApps' in db && typeof db.listInstalledApps === 'function') {
      notifyInstalledAppsChanged(db.listInstalledApps());
    }
    logJobLine(db, job, 'info', 'Completed', null);
    logJobLine(db, job, 'info', 'If the app shows "Verify App" the first time, open Settings → General → VPN & Device Management on the device and trust your Apple Account.', null);

    logs.info(LOG_CODES.JOB_COMPLETED, `Task completed: ${job.id}`, {
      jobId: job.id,
    });
  } catch (error) {
    if (job.status === 'completed') {
      // Completion is already durable. A failed notification or diagnostic
      // write must not turn a verified installation into a failed receipt.
      const message = 'This is completed, but SideLink could not tell everyone about it';
      try {
        logJobLine(db, job, 'warn', message, null);
        logs.warn('JOB_PUBLICATION_FAILED', message, { jobId: job.id, error: String(error) });
      } catch (loggingError) {
        console.warn('[pipeline] Failed to publish completed operation diagnostics', {
          jobId: job.id, error: String(error), loggingError: String(loggingError),
        });
      }
      return;
    }
    // Apple was not asked for anything new and the app is as it was, so this is no failure. Only the log has the time.
    if (error instanceof CertificateNotYetError) {
      await saveNothingDone(db, job, 'too_early');
      logJobLine(db, job, 'info', describeError(error), null);
      return;
    }
    // Step-level errors are already handled in runStep;
    // this catches unexpected errors outside the step flow.
    if (job.status !== 'failed') {
      const message = describeError(error);
      await changeJobForSure(db, job, next => { next.status = 'failed'; next.error = message; });
      logJobLine(db, job, 'error', message, (job.currentStep as PipelineStepName | null) ?? null);
    }

    logs.error(LOG_CODES.JOB_FAILED, `Task failed: ${job.id}`, {
      jobId: job.id, error: String(error),
    });
  } finally {
    cancelledJobs.delete(job.id);
    endUse(job.id);
    logJobLine(db, job, 'debug', 'Done with the device', null);
    // Before the next job of this device unpacks its own app.
    await prepared?.cleanup();
    release();
  }
}

/** Ends a task in which there was nothing to do. What it had finished stays as it is. */
function saveNothingDone(db: Database, job: InstallJob, reason: NonNullable<InstallJob['outcomeReason']>): Promise<void> {
  return changeJobForSure(db, job, next => {
    next.status = 'completed';
    next.outcome = 'not_needed';
    next.outcomeReason = reason;
    next.currentStep = null;
    for (const step of next.steps) if (step.status !== 'completed') step.status = 'skipped';
  });
}

function finishStep(next: InstallJob, name: PipelineStepName): void {
  Object.assign(stepOf(next, name), { status: 'completed', completedAt: next.updatedAt });
}

async function runStep(
  db: Database,
  job: InstallJob,
  stepName: PipelineStepName,
  fn: () => Promise<void>,
): Promise<void> {
  throwIfCancellationRequested(job.id);

  // From the moment the phone has the app, a full disk may not end this: the app would be there and nobody would know.
  await (stepName === 'register' ? changeJobForSure : changeJob)(db, job, next => {
    Object.assign(stepOf(next, stepName), { status: 'running', startedAt: next.updatedAt });
    next.currentStep = stepName;
  });
  logJobLine(db, job, 'info', `Step started: ${stepLabel(stepName)}`, stepName);
  console.log(`[INFO] [JOB_STEP] ${job.id.slice(0, 8)} → ${stepName}`);

  const startMs = Date.now();
  try {
    // Wall-clock budget per step — no more silent hangs.
    // Important: authenticate + provision may call pauseForTwoFactor which
    // has its own 10-minute timer. We detect those paths by letting
    // fn() itself throw Apple2FARequiredError / return normally; the
    // outer timeout still fires if the GSA/portal network call itself
    // hangs before 2FA is requested.
    await withStepTimeout(stepName, fn);
    // Register commits its completed step and receipt in the same transaction
    // as the installed app. It must not perform another terminal-state write.
    if (isInstallJobTerminal(job.status)) return;
    throwIfCancellationRequested(job.id);
    await (stepName === 'install' ? changeJobForSure : changeJob)(db, job, next => finishStep(next, stepName));
    const elapsed = Date.now() - startMs;
    logJobLine(db, job, 'info', `Step completed: ${stepLabel(stepName)}`, stepName);
    console.log(`[INFO] [JOB_STEP] ${job.id.slice(0, 8)} ✓ ${stepName} (${elapsed}ms)`);
  } catch (error) {
    const terminalError = cancelledJobs.has(job.id)
      ? new PipelineError('JOB_CANCELLED', JOB_CANCELLED_MESSAGE)
      : error;
    if (terminalError instanceof CertificateNotYetError) throw terminalError;
    const message = describeError(terminalError);
    await changeJobForSure(db, job, next => {
      Object.assign(stepOf(next, stepName), { status: 'failed', error: message, completedAt: next.updatedAt });
      next.status = 'failed';
      next.error = message;
    });
    logJobLine(db, job, 'error', `Step failed: ${stepLabel(stepName)} - ${message}`, stepName);
    throw terminalError; // Re-throw to stop pipeline
  }
}
