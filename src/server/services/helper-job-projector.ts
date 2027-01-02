import type { AppContext } from '../context';
import type {
  HelperJob,
  HelperJobLogEntry,
  HelperJobUpdateSignal,
  InstalledApp,
  InstallJob,
  InstallJobOperation,
  JobLogEntry,
  JobStatus,
  PipelineStepName,
  StepStatus,
} from '../../shared/types';
import { enterCodeText } from '../../shared/apple-code';
import { formatWhen } from '../../shared/format-day';
import { failedText, knownReason, nothingDoneText, stepLabel } from '../../shared/constants';
import { canCancelJob } from '../../shared/job-lifecycle';
import { AppleAuthError, asksToReplaceCertificate, certificatePauseIn, CODE_PROBLEMS, signInPauseEnd, type Apple2FARequiredError } from '../utils/errors';
import { installAgainReasonIn } from './install-recipe';
import { isJobSettled, knownFailure } from './settled-failure';
import { didAppleRefuseToSend, projectHelperError, signInPauseText } from './helper-error-projector';
import { sanitizeJobLogLine } from '../pipeline/job-log-sanitizer';
import type { IpaLookupMetadata } from '../state/database';

const STEP_NAMES = new Set<PipelineStepName>([
  'validate', 'authenticate', 'provision', 'sign', 'install', 'register',
]);
const STEP_STATUSES = new Set<StepStatus>([
  'pending', 'running', 'completed', 'failed', 'skipped',
]);
const JOB_STATUSES = new Set<JobStatus>([
  'queued', 'running', 'waiting_2fa', 'completed', 'failed',
]);
const JOB_OPERATIONS = new Set<InstallJobOperation>(['install', 'refresh', 'reactivation', 'repair']);

function cleanLabel(value: string | null | undefined, fallback: string, longest = 120): string {
  const cleaned = (value ?? '')
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, longest);
  if (/^(?:file:|[a-z]:[\\/]|[\\/])/i.test(cleaned) || cleaned.includes('://')) {
    return fallback;
  }
  return cleaned || fallback;
}

function safeDate(value: string | null | undefined, fallback: string): string {
  if (!value) return fallback;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : fallback;
}

function safeStepName(value: string | null | undefined): PipelineStepName | null {
  return value && STEP_NAMES.has(value as PipelineStepName)
    ? value as PipelineStepName
    : null;
}

function operationVerb(operation: InstallJobOperation): string {
  if (operation === 'refresh' || operation === 'repair') return 'Renew';
  if (operation === 'reactivation') return 'Reactivate';
  return 'Install';
}

/** What the account says now. The words of an older answer can name a time that is over. */
interface Waits { request: Apple2FARequiredError | null; pausedUntil: string | null | undefined }

/** What went wrong with the last code, or where the newest one went. Never the saved error itself. */
function codeDetail(error: string | null, { request, pausedUntil }: Waits): string {
  if (pausedUntil) return signInPauseText(formatWhen(pausedUntil));
  if (error !== null && !signInPauseEnd(error)) {
    const known = Object.entries(CODE_PROBLEMS).find(([, words]) => words === error);
    return known ? projectHelperError(new AppleAuthError(known[0], known[1]), 401).error : 'That code did not work. Enter the newest one.';
  }
  // A refused SMS does not take away a code that was sent before it. This screen cannot ask for another one.
  if (request?.delivery.problem && request.delivery.sentTo === null) {
    const reason = didAppleRefuseToSend(request.delivery.problem) ? 'Apple did not send a code.' : 'Your computer could not reach Apple to send a code.';
    return `${reason} Ask for one in SideLink on your computer.`;
  }
  return enterCodeText(request && {
    sentTo: request.delivery.sentTo,
    trustedPhoneNumbers: request.trustedPhoneNumbers.map((phone) => ({ ...phone, numberWithDialCode: cleanLabel(phone.numberWithDialCode, 'your phone') })),
  });
}

function jobDetail(status: JobStatus, currentStep: PipelineStepName | null, needsCertificate: boolean, certificatePause: string | null, signInPausedUntil: string | null, reason: string | null): string {
  if (status === 'queued') return 'Waiting in line';
  if (status === 'completed') return 'Completed';
  if (status === 'failed' && needsCertificate) return 'Failed. On your computer, open Apple Account and replace the certificate. Then try again.';
  if (status === 'failed' && certificatePause) return `Failed. ${certificatePause}.`;
  if (status === 'failed' && signInPausedUntil) return signInPauseText(formatWhen(signInPausedUntil));
  if (status === 'failed') return reason ? `Failed. ${reason}.` : failedText(currentStep);
  return currentStep ? `Now: ${stepLabel(currentStep)}` : 'In progress';
}

function eligibleCommands(job: InstallJob): Array<'cancel' | 'submit_2fa'> {
  if (job.status === 'waiting_2fa') return ['cancel', 'submit_2fa'];
  return canCancelJob(job) ? ['cancel'] : [];
}

function projectHelperJobWithNames(
  job: InstallJob,
  installedApp: Pick<InstalledApp, 'appName'> | null | undefined,
  ipa: IpaLookupMetadata | null | undefined,
  waitsOf: (accountId: string) => Waits,
  isSettled: () => boolean,
): HelperJob {
    const fallbackDate = new Date(0).toISOString();
    const createdAt = safeDate(job.createdAt, fallbackDate);
    const updatedAt = safeDate(job.updatedAt, createdAt);
    const currentStep = safeStepName(job.currentStep);
    const appName = cleanLabel(
      job.receiptAppName || job.customDisplayName || installedApp?.appName || ipa?.bundleName,
      'App',
    );
    const status = JOB_STATUSES.has(job.status) ? job.status : 'failed';
    const operation = JOB_OPERATIONS.has(job.operation) ? job.operation : 'install';
    const request = status === 'waiting_2fa' ? waitsOf(job.accountId).request : null;

    return {
      id: job.id,
      title: `${operationVerb(operation)} ${appName}`,
      detail: job.outcome === 'not_needed'
        ? nothingDoneText(job)
        // Only installing it again helps, and what that costs has to be read before.
        : status === 'failed' && installAgainReasonIn(job.error) ? job.error!
        : status === 'waiting_2fa' ? codeDetail(job.error, waitsOf(job.accountId))
        : jobDetail(status, currentStep, asksToReplaceCertificate(job.error) && !isSettled(), certificatePauseIn(job.error),
          (signInPauseEnd(job.error) && waitsOf(job.accountId).pausedUntil) || null, isSettled() ? null : knownFailure(job.error)),
      operation,
      status,
      outcome: ['installed', 'renewed', 'reactivated', 'not_needed'].includes(job.outcome ?? '') ? job.outcome : null,
      outcomeReason: knownReason(job.outcomeReason),
      currentStep,
      steps: job.steps.flatMap((step) => {
        if (!STEP_NAMES.has(step.name) || !STEP_STATUSES.has(step.status)) return [];
        const note = cleanLabel(step.note, '', 500);
        return [{
          name: step.name,
          status: step.status,
          startedAt: step.startedAt ? safeDate(step.startedAt, createdAt) : null,
          completedAt: step.completedAt ? safeDate(step.completedAt, updatedAt) : null,
          ...(note ? { note } : {}),
        }];
      }),
      revision: Number.isSafeInteger(job.revision) && job.revision >= 0 ? job.revision : 0,
      createdAt,
      updatedAt,
      eligibleCommands: eligibleCommands(job),
      ...(request ? { codeRequest: { id: request.id, codesSent: request.codesSent } } : {}),
    };
}

function waitsIn(ctx: AppContext): (accountId: string) => Waits {
  return (accountId) => {
    const account = ctx.appleAccounts.get(accountId);
    return { request: ctx.appleAccounts.getCodeRequest(account?.appleId ?? ''), pausedUntil: account?.signInPausedUntil };
  };
}

export function projectHelperJobs(ctx: AppContext, jobs: InstallJob[]): HelperJob[] {
  const installedApps = new Map(ctx.db.listInstalledApps().map((app) => [app.id, app]));
  const ipas = new Map(ctx.db.listIpaMetadata().map((ipa) => [ipa.id, ipa]));
  return jobs.map((job) => projectHelperJobWithNames(
    job,
    job.installedAppId ? installedApps.get(job.installedAppId) : undefined,
    job.ipaId ? ipas.get(job.ipaId) : undefined,
    waitsIn(ctx),
    () => isJobSettled(ctx.db, job, installedApps.get(job.installedAppId ?? '') ?? null),
  ));
}

export function projectHelperJob(ctx: AppContext, job: InstallJob): HelperJob {
  const app = job.installedAppId ? ctx.db.getInstalledApp(job.installedAppId) : null;
  return projectHelperJobWithNames(
    job,
    app,
    job.ipaId ? ctx.db.getIpaMetadata(job.ipaId) : null,
    waitsIn(ctx),
    () => isJobSettled(ctx.db, job, app),
  );
}

export function projectHelperJobUpdate(job: InstallJob): HelperJobUpdateSignal {
  const status = JOB_STATUSES.has(job.status) ? job.status : 'failed';
  return {
    jobId: job.id,
    revision: Number.isSafeInteger(job.revision) && job.revision >= 0 ? job.revision : 0,
    status,
  };
}

export function projectHelperJobLog(job: InstallJob, entry: JobLogEntry): HelperJobLogEntry {
  const sanitized = sanitizeJobLogLine(job, entry.message, entry.meta ?? undefined);
  return {
    id: entry.id,
    jobId: job.id,
    sequence: Number.isSafeInteger(entry.sequence) && entry.sequence >= 0
      ? entry.sequence
      : 0,
    step: safeStepName(entry.step),
    level: entry.level,
    message: sanitized.message,
    at: safeDate(entry.at, new Date(0).toISOString()),
  };
}
