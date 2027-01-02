import type { InstallJob } from '../../../../shared/types';
import { isInstallJobInFlight, isInstallJobTerminal } from '../../../../shared/job-lifecycle';

export interface ActivityHistoryGroup {
  key: string;
  label: string;
  jobs: InstallJob[];
}

export interface ActivityModel {
  activeJobs: InstallJob[];
  outcomeJobs: InstallJob[];
  /** What really worked. A renewal in which nothing was done is not one of them. */
  successfulJobs: InstallJob[];
  hasInstalled: boolean;
  /** Some results are not shown, because their owner has hidden them. */
  hasHidden: boolean;
  historyGroups: ActivityHistoryGroup[];
  renderedOutcomeCount: number;
  waitingForTwoFactorCount: number;
  priorityReceipt: InstallJob | null;
}

export interface ActivityReceiptStatusPresentation {
  className: string;
  label: string;
}

export interface ActivityTwoFactorInputAccessibility {
  ariaLabel: string;
  autoFocus: boolean;
}

export type ActivityTransportState = 'connected' | 'connecting' | 'disconnected';
export type ActivitySnapshotAuthority = 'checking' | 'current' | 'last-known';
export type ActivityReceiptAuthority = ActivitySnapshotAuthority
  | 'command-accepted'
  | 'command-outcome-unknown'
  | 'command-version-stale';
export type ActivityCommandFailureDisposition = 'version-mismatch'
  | 'definitive-rejection'
  | 'ambiguous';

interface ActivityJobVersion {
  fingerprint: string;
  revision: number | null;
  updatedAt: string | null;
}

export interface ActivityAuthorityState {
  snapshot: ActivitySnapshotAuthority;
  latestListRequestId: number;
  authoritativeJobVersions: ReadonlyMap<string, ActivityJobVersion>;
  suspendedJobVersions: ReadonlyMap<string, ActivityJobVersion>;
  ambiguousJobVersions: ReadonlyMap<string, ActivityJobVersion>;
  staleJobVersions: ReadonlyMap<string, ActivityJobVersion>;
}

export type ActivityAuthorityAction =
  | { type: 'list-request-started'; requestId: number }
  | { type: 'list-request-succeeded'; requestId: number; jobs: readonly InstallJob[] }
  | { type: 'list-request-failed'; requestId: number }
  | { type: 'job-read-succeeded'; job: InstallJob }
  | { type: 'job-command-accepted'; job: InstallJob }
  | { type: 'job-command-ambiguous'; job: InstallJob }
  | { type: 'job-command-version-mismatch'; job: InstallJob }
  | { type: 'receipts-pruned'; retainedJobIds: ReadonlySet<string> };

interface BuildActivityModelOptions {
  historyLimit?: number;
  formatDate?: (date: Date) => string;
}

const defaultDateFormatter = new Intl.DateTimeFormat(undefined, {
  weekday: 'long',
  month: 'short',
  day: 'numeric',
});

function defaultFormatDate(date: Date): string {
  return defaultDateFormatter.format(date);
}

export function createInitialActivityAuthorityState(): ActivityAuthorityState {
  return {
    snapshot: 'last-known',
    latestListRequestId: 0,
    authoritativeJobVersions: new Map(),
    suspendedJobVersions: new Map(),
    ambiguousJobVersions: new Map(),
    staleJobVersions: new Map(),
  };
}

export function reduceActivityAuthority(
  state: ActivityAuthorityState,
  action: ActivityAuthorityAction,
): ActivityAuthorityState {
  switch (action.type) {
    case 'list-request-started':
      if (action.requestId <= state.latestListRequestId) return state;
      return {
        ...state,
        snapshot: 'checking',
        latestListRequestId: action.requestId,
      };
    case 'list-request-succeeded':
      if (action.requestId !== state.latestListRequestId) return state;
      return reconcileActivityListAuthority(state, action.jobs);
    case 'list-request-failed':
      if (action.requestId !== state.latestListRequestId) return state;
      return {
        ...state,
        snapshot: 'last-known',
        latestListRequestId: state.latestListRequestId,
        authoritativeJobVersions: new Map(),
      };
    case 'job-read-succeeded': {
      const fingerprint = getActivityJobFingerprint(action.job);
      const blockedVersions = [
        state.suspendedJobVersions.get(action.job.id),
        state.ambiguousJobVersions.get(action.job.id),
        state.staleJobVersions.get(action.job.id),
      ].filter((version): version is ActivityJobVersion => Boolean(version));
      if (blockedVersions.some((version) => version.fingerprint === fingerprint)) return state;
      const incomingVersion = getActivityJobVersion(action.job);
      if (blockedVersions.some((version) => !isActivityJobVersionNewer(incomingVersion, version))) return state;
      const authoritativeVersion = state.authoritativeJobVersions.get(action.job.id);
      if (authoritativeVersion?.fingerprint === fingerprint) return state;
      if (authoritativeVersion && !isActivityJobVersionNewer(incomingVersion, authoritativeVersion)) return state;
      const authoritativeJobVersions = new Map(state.authoritativeJobVersions);
      authoritativeJobVersions.set(action.job.id, incomingVersion);
      const suspendedJobVersions = new Map(state.suspendedJobVersions);
      const ambiguousJobVersions = new Map(state.ambiguousJobVersions);
      const staleJobVersions = new Map(state.staleJobVersions);
      suspendedJobVersions.delete(action.job.id);
      ambiguousJobVersions.delete(action.job.id);
      staleJobVersions.delete(action.job.id);
      return {
        ...state,
        authoritativeJobVersions,
        suspendedJobVersions,
        ambiguousJobVersions,
        staleJobVersions,
      };
    }
    case 'job-command-accepted':
      return suspendActivityCommand(state, action.job, 'accepted');
    case 'job-command-ambiguous':
      return suspendActivityCommand(state, action.job, 'ambiguous');
    case 'job-command-version-mismatch':
      return invalidateActivityCommandVersion(state, action.job);
    case 'receipts-pruned':
      return pruneActivityAuthority(state, action.retainedJobIds);
  }
}

function suspendActivityCommand(
  state: ActivityAuthorityState,
  job: InstallJob,
  kind: 'accepted' | 'ambiguous',
): ActivityAuthorityState {
  const fingerprint = getActivityJobFingerprint(job);
  const attemptedVersion = getActivityJobVersion(job);
  const authoritativeVersion = state.authoritativeJobVersions.get(job.id);
  const knownVersions = [
    authoritativeVersion,
    state.suspendedJobVersions.get(job.id),
    state.ambiguousJobVersions.get(job.id),
    state.staleJobVersions.get(job.id),
  ].filter((version): version is ActivityJobVersion => Boolean(version));
  if (knownVersions.some((version) => isActivityJobVersionNewer(version, attemptedVersion))) return state;
  if (state.staleJobVersions.get(job.id)?.fingerprint === fingerprint) return state;
  if (
    kind === 'accepted'
    && state.suspendedJobVersions.get(job.id)?.fingerprint === fingerprint
  ) return state;
  if (
    kind === 'ambiguous'
    && state.ambiguousJobVersions.get(job.id)?.fingerprint === fingerprint
  ) return state;

  const authoritativeJobVersions = new Map(state.authoritativeJobVersions);
  const suspendedJobVersions = new Map(state.suspendedJobVersions);
  const ambiguousJobVersions = new Map(state.ambiguousJobVersions);
  const staleJobVersions = new Map(state.staleJobVersions);
  authoritativeJobVersions.delete(job.id);
  staleJobVersions.delete(job.id);
  if (kind === 'accepted') {
    suspendedJobVersions.set(job.id, attemptedVersion);
    ambiguousJobVersions.delete(job.id);
  } else {
    ambiguousJobVersions.set(job.id, attemptedVersion);
    suspendedJobVersions.delete(job.id);
  }
  return {
    ...state,
    authoritativeJobVersions,
    suspendedJobVersions,
    ambiguousJobVersions,
    staleJobVersions,
  };
}

function invalidateActivityCommandVersion(
  state: ActivityAuthorityState,
  job: InstallJob,
): ActivityAuthorityState {
  const fingerprint = getActivityJobFingerprint(job);
  const attemptedVersion = getActivityJobVersion(job);
  const knownVersions = [
    state.authoritativeJobVersions.get(job.id),
    state.suspendedJobVersions.get(job.id),
    state.ambiguousJobVersions.get(job.id),
    state.staleJobVersions.get(job.id),
  ].filter((version): version is ActivityJobVersion => Boolean(version));
  if (knownVersions.some((version) => isActivityJobVersionNewer(version, attemptedVersion))) return state;
  if (state.staleJobVersions.get(job.id)?.fingerprint === fingerprint) return state;

  const authoritativeJobVersions = new Map(state.authoritativeJobVersions);
  const suspendedJobVersions = new Map(state.suspendedJobVersions);
  const ambiguousJobVersions = new Map(state.ambiguousJobVersions);
  const staleJobVersions = new Map(state.staleJobVersions);
  authoritativeJobVersions.delete(job.id);
  suspendedJobVersions.delete(job.id);
  ambiguousJobVersions.delete(job.id);
  staleJobVersions.set(job.id, attemptedVersion);
  return {
    ...state,
    authoritativeJobVersions,
    suspendedJobVersions,
    ambiguousJobVersions,
    staleJobVersions,
  };
}

function pruneActivityAuthority(
  state: ActivityAuthorityState,
  retainedJobIds: ReadonlySet<string>,
): ActivityAuthorityState {
  const authoritativeJobVersions = retainActivityMapByJobId(
    state.authoritativeJobVersions,
    retainedJobIds,
  );
  const suspendedJobVersions = retainActivityMapByJobId(state.suspendedJobVersions, retainedJobIds);
  const ambiguousJobVersions = retainActivityMapByJobId(state.ambiguousJobVersions, retainedJobIds);
  const staleJobVersions = retainActivityMapByJobId(state.staleJobVersions, retainedJobIds);
  if (
    authoritativeJobVersions === state.authoritativeJobVersions
    && suspendedJobVersions === state.suspendedJobVersions
    && ambiguousJobVersions === state.ambiguousJobVersions
    && staleJobVersions === state.staleJobVersions
  ) return state;
  return {
    ...state,
    authoritativeJobVersions,
    suspendedJobVersions,
    ambiguousJobVersions,
    staleJobVersions,
  };
}

export function retainActivityMapByJobId<T>(
  values: ReadonlyMap<string, T>,
  retainedKeys: ReadonlySet<string>,
): ReadonlyMap<string, T> {
  if ([...values.keys()].every((key) => retainedKeys.has(key))) return values;
  return new Map([...values].filter(([key]) => retainedKeys.has(key)));
}

export function retainActivitySetByJobId(
  values: ReadonlySet<string>,
  retainedKeys: ReadonlySet<string>,
): ReadonlySet<string> {
  if ([...values].every((key) => retainedKeys.has(key))) return values;
  return new Set([...values].filter((key) => retainedKeys.has(key)));
}

function reconcileActivityListAuthority(
  state: ActivityAuthorityState,
  jobs: readonly InstallJob[],
): ActivityAuthorityState {
  const authoritativeJobVersions = new Map<string, ActivityJobVersion>();
  const suspendedJobVersions = new Map(state.suspendedJobVersions);
  const ambiguousJobVersions = new Map(state.ambiguousJobVersions);
  const staleJobVersions = new Map(state.staleJobVersions);

  for (const job of jobs) {
    const fingerprint = getActivityJobFingerprint(job);
    const incomingVersion = getActivityJobVersion(job);
    const blockedVersions = [
      suspendedJobVersions.get(job.id),
      ambiguousJobVersions.get(job.id),
      staleJobVersions.get(job.id),
    ].filter((version): version is ActivityJobVersion => Boolean(version));
    if (blockedVersions.some((version) => version.fingerprint === fingerprint)) continue;
    if (blockedVersions.some((version) => !isActivityJobVersionNewer(incomingVersion, version))) continue;
    if (blockedVersions.length > 0) {
      suspendedJobVersions.delete(job.id);
      ambiguousJobVersions.delete(job.id);
      staleJobVersions.delete(job.id);
    }
    const previousAuthoritativeVersion = state.authoritativeJobVersions.get(job.id);
    authoritativeJobVersions.set(
      job.id,
      previousAuthoritativeVersion
        && !isActivityJobVersionNewer(incomingVersion, previousAuthoritativeVersion)
        ? previousAuthoritativeVersion
        : incomingVersion,
    );
  }

  return {
    snapshot: 'current',
    latestListRequestId: state.latestListRequestId,
    authoritativeJobVersions,
    suspendedJobVersions,
    ambiguousJobVersions,
    staleJobVersions,
  };
}

export function getActivityReceiptAuthority(
  state: ActivityAuthorityState,
  job: InstallJob,
): ActivityReceiptAuthority {
  const fingerprint = getActivityJobFingerprint(job);
  if (state.ambiguousJobVersions.get(job.id)?.fingerprint === fingerprint) {
    return 'command-outcome-unknown';
  }
  if (state.suspendedJobVersions.get(job.id)?.fingerprint === fingerprint) {
    return 'command-accepted';
  }
  if (state.staleJobVersions.get(job.id)?.fingerprint === fingerprint) {
    return 'command-version-stale';
  }
  if (state.authoritativeJobVersions.get(job.id)?.fingerprint === fingerprint) return 'current';
  return state.snapshot === 'checking' ? 'checking' : 'last-known';
}

export function isActivityReceiptAuthoritative(
  state: ActivityAuthorityState,
  job: InstallJob,
): boolean {
  return getActivityReceiptAuthority(state, job) === 'current';
}

export function getActivityReceiptDisabledReason(
  state: ActivityAuthorityState,
  job: InstallJob,
): string | null {
  if (state.suspendedJobVersions.get(job.id)?.fingerprint === getActivityJobFingerprint(job)) {
    return 'SideLink has your last request. The buttons come back when this task changes.';
  }
  if (state.ambiguousJobVersions.get(job.id)?.fingerprint === getActivityJobFingerprint(job)) {
    return 'Your last request may have reached SideLink, so it is not sent again. The buttons come back when this task changes.';
  }
  if (state.staleJobVersions.get(job.id)?.fingerprint === getActivityJobFingerprint(job)) {
    return 'This task changed before your request arrived, so nothing was done. The buttons come back when the page has caught up.';
  }
  switch (getActivityReceiptAuthority(state, job)) {
    case 'current':
      return null;
    case 'command-accepted':
      return 'SideLink has your last request. The buttons come back when this task changes.';
    case 'command-outcome-unknown':
      return 'Your last request may have reached SideLink, so it is not sent again. The buttons come back when this task changes.';
    case 'command-version-stale':
      return 'This task changed before your request arrived, so nothing was done. The buttons come back when the page has caught up.';
    case 'checking':
      return 'The buttons work again when SideLink has checked this task.';
    case 'last-known':
      return 'This may be out of date. The buttons work again after the next check that succeeds.';
  }
}

export function getActivitySnapshotAuthorityCopy(state: ActivityAuthorityState): string {
  switch (state.snapshot) {
    case 'current':
      return 'Up to date';
    case 'checking':
      return 'Checking';
    case 'last-known':
      return 'May be out of date';
  }
}

export function getActivityErrorDetailId(jobId: string): string {
  return `activity-error-detail-${jobId}`;
}

export function getActivityReceiptDetailId(jobId: string): string {
  return `activity-receipt-detail-${jobId}`;
}

export function getActivityLogDetailId(jobId: string): string {
  return `activity-log-detail-${jobId}`;
}

export function getActivityJobFingerprint(
  job: Pick<InstallJob, 'id'> & Partial<InstallJob>,
): string {
  const revision = Number.isSafeInteger(job.revision) && (job.revision ?? -1) >= 0
    ? job.revision
    : null;
  const updatedAt = typeof job.updatedAt === 'string' && job.updatedAt.length > 0
    ? job.updatedAt
    : null;
  const durableVersion = stableSerialize([job.id, revision, updatedAt]);

  return revision !== null && updatedAt !== null
    ? durableVersion
    : `${durableVersion}|fallback:${stableSerialize(job)}`;
}

export function shouldReleaseActivityCommandLock(
  attempted: InstallJob,
  observed: InstallJob,
  source: 'event' | 'durable',
): boolean {
  return source === 'durable'
    && isActivityJobVersionNewer(getActivityJobVersion(observed), getActivityJobVersion(attempted));
}

export function doesDurableReadConfirmTerminalReceipt(
  rendered: InstallJob,
  observed: InstallJob,
): boolean {
  if (rendered.id !== observed.id || !isInstallJobTerminal(observed.status)) return false;
  const renderedVersion = getActivityJobVersion(rendered);
  const observedVersion = getActivityJobVersion(observed);
  return observedVersion.fingerprint === renderedVersion.fingerprint
    || isActivityJobVersionNewer(observedVersion, renderedVersion);
}

function getActivityJobVersion(job: InstallJob): ActivityJobVersion {
  return {
    fingerprint: getActivityJobFingerprint(job),
    revision: Number.isSafeInteger(job.revision) && job.revision >= 0 ? job.revision : null,
    updatedAt: typeof job.updatedAt === 'string' && job.updatedAt.length > 0
      ? job.updatedAt
      : null,
  };
}

function isActivityJobVersionNewer(
  incomingVersion: ActivityJobVersion,
  blocked: ActivityJobVersion,
): boolean {
  if (incomingVersion.fingerprint === blocked.fingerprint) return false;
  if (incomingVersion.revision !== null && blocked.revision !== null) {
    if (incomingVersion.revision !== blocked.revision) {
      return incomingVersion.revision > blocked.revision;
    }
  } else if (incomingVersion.revision !== blocked.revision) {
    return false;
  }
  if (incomingVersion.updatedAt === null || blocked.updatedAt === null) return false;

  const incomingTime = Date.parse(incomingVersion.updatedAt);
  const blockedTime = Date.parse(blocked.updatedAt);
  if (Number.isFinite(incomingTime) && Number.isFinite(blockedTime)) {
    return incomingTime > blockedTime;
  }
  return incomingVersion.updatedAt > blocked.updatedAt;
}

function stableSerialize(value: unknown, ancestors: ReadonlySet<object> = new Set()): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value !== 'object') return JSON.stringify(String(value));
  if (ancestors.has(value)) return '"[Circular]"';

  const nextAncestors = new Set(ancestors).add(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableSerialize(item, nextAncestors)).join(',')}]`;
  }

  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableSerialize(record[key], nextAncestors)}`)
    .join(',')}}`;
}

export function getActivityTransportCopy(state: ActivityTransportState): string {
  switch (state) {
    case 'connected':
      return 'On';
    case 'connecting':
      return 'Connecting';
    case 'disconnected':
      return 'Off';
  }
}

export function getActivityReceiptStatusPresentation(
  status: unknown,
): ActivityReceiptStatusPresentation {
  switch (status) {
    case 'queued':
      return { className: 'sl-operation-status sl-operation-status-queued', label: 'Queued' };
    case 'running':
      return { className: 'sl-operation-status sl-operation-status-running', label: 'In progress' };
    case 'waiting_2fa':
      return {
        className: 'sl-operation-status sl-operation-status-waiting_2fa',
        label: 'Needs a code',
      };
    case 'completed':
      return { className: 'sl-operation-status sl-operation-status-completed', label: 'Completed' };
    case 'failed':
      return { className: 'sl-operation-status sl-operation-status-failed', label: 'Failed' };
    default:
      return { className: 'sl-operation-status sl-operation-status-unknown', label: 'Unknown status' };
  }
}

export function getActivityReceiptAppName(
  job: Pick<InstallJob, 'receiptAppName' | 'customDisplayName'>,
  fallback = 'App',
): string {
  const receiptName = job.receiptAppName?.trim();
  if (receiptName) return receiptName;
  const legacyCustomName = job.customDisplayName?.trim();
  return legacyCustomName || fallback;
}

export function getActivityTwoFactorInputAccessibility(
  job: Pick<InstallJob, 'receiptAppName' | 'customDisplayName' | 'id' | 'status'>,
  operationNoun: string,
  isCurrent: boolean,
): ActivityTwoFactorInputAccessibility {
  const appContext = getActivityReceiptAppName(job, `${operationNoun} app`);
  return {
    ariaLabel: `Six-digit code from Apple for ${appContext}, task ${job.id.slice(0, 8)}`,
    autoFocus: isCurrent && job.status === 'waiting_2fa',
  };
}

export function shouldFocusActivityTwoFactorInput(
  wasExactlyCurrent: boolean,
  isExactlyCurrent: boolean,
): boolean {
  return !wasExactlyCurrent && isExactlyCurrent;
}

export function getActivityPollJobIds(
  jobs: readonly InstallJob[],
  pendingTerminalConfirmationIds: ReadonlySet<string>,
): string[] {
  const knownJobIds = new Set(jobs.map((job) => job.id));
  const jobIds = new Set(
    jobs.filter((job) => isInstallJobInFlight(job.status)).map((job) => job.id),
  );
  for (const jobId of pendingTerminalConfirmationIds) {
    if (knownJobIds.has(jobId)) jobIds.add(jobId);
  }
  return [...jobIds].sort();
}

export function retainBoundedActivityJobs(
  jobs: InstallJob[],
  recentLimit = 50,
): InstallJob[] {
  const retainedJobIds = new Set(
    [...jobs]
      .sort(compareOperationalJobs)
      .slice(0, Math.max(0, recentLimit))
      .map((job) => job.id),
  );
  const retained = jobs.filter((job) => (
    isInstallJobInFlight(job.status) || retainedJobIds.has(job.id)
  ));
  return retained.length === jobs.length ? jobs : retained.sort(compareOperationalJobs);
}

export function getActivityCommandFailureDisposition(
  error: unknown,
): ActivityCommandFailureDisposition {
  if (!error || typeof error !== 'object') return 'ambiguous';
  const record = error as Record<string, unknown>;
  const data = record.data && typeof record.data === 'object'
    ? record.data as Record<string, unknown>
    : null;
  const code = [record.code, data?.code]
    .find((value): value is string => typeof value === 'string');
  const message = record.message;
  if (
    code === 'JOB_VERSION_MISMATCH'
    || (typeof message === 'string' && message.includes('JOB_VERSION_MISMATCH'))
  ) return 'version-mismatch';

  const status = record.status;
  if (status === 408) return 'ambiguous';
  return typeof status === 'number' && status >= 200 && status < 500
    ? 'definitive-rejection'
    : 'ambiguous';
}

export function getActivityReceiptSummary(
  model: ActivityModel,
  authority: ActivityAuthorityState,
): string {
  const renderedJobs = [
    ...model.activeJobs,
    ...model.historyGroups.flatMap((group) => group.jobs),
  ];
  const currentCount = renderedJobs.filter((job) => (
    isActivityReceiptAuthoritative(authority, job)
  )).length;
  const commandAcceptedCount = renderedJobs.filter((job) => (
    getActivityReceiptAuthority(authority, job) === 'command-accepted'
  )).length;
  const unknownOutcomeCount = renderedJobs.filter((job) => (
    getActivityReceiptAuthority(authority, job) === 'command-outcome-unknown'
  )).length;
  const staleVersionCount = renderedJobs.filter((job) => (
    getActivityReceiptAuthority(authority, job) === 'command-version-stale'
  )).length;
  let authorityPrefix: string;
  if (authority.snapshot === 'checking') {
    authorityPrefix = 'Checking';
  } else if (renderedJobs.length === 0) {
    authorityPrefix = authority.snapshot === 'current' ? 'Up to date' : 'May be out of date';
  } else if (unknownOutcomeCount === renderedJobs.length) {
    authorityPrefix = 'Not confirmed';
  } else if (commandAcceptedCount === renderedJobs.length) {
    authorityPrefix = 'Request received';
  } else if (staleVersionCount === renderedJobs.length) {
    authorityPrefix = 'Has changed';
  } else if (unknownOutcomeCount > 0 || commandAcceptedCount > 0 || staleVersionCount > 0) {
    authorityPrefix = 'Not all confirmed';
  } else if (currentCount === renderedJobs.length) {
    authorityPrefix = 'Up to date';
  } else if (currentCount === 0) {
    authorityPrefix = 'May be out of date';
  } else {
    authorityPrefix = 'Partly up to date';
  }
  let summary: string;

  if (model.waitingForTwoFactorCount > 0) {
    summary = `${model.waitingForTwoFactorCount} waiting for a code`;
  } else if (model.activeJobs.length > 0) {
    summary = `${model.activeJobs.length} in progress`;
  } else {
    summary = `${model.renderedOutcomeCount} result${model.renderedOutcomeCount === 1 ? '' : 's'}`;
  }

  return `${authorityPrefix} · ${summary}`;
}

const ACTIVE_STATUS_PRIORITY: Record<Extract<InstallJob['status'], 'queued' | 'running' | 'waiting_2fa'>, number> = {
  waiting_2fa: 0,
  running: 1,
  queued: 2,
};

function compareNewestTimestamp(left: string, right: string): number {
  const leftTime = Date.parse(left);
  const rightTime = Date.parse(right);
  const leftIsValid = Number.isFinite(leftTime);
  const rightIsValid = Number.isFinite(rightTime);

  if (leftIsValid && rightIsValid && leftTime !== rightTime) return rightTime - leftTime;
  if (leftIsValid !== rightIsValid) return leftIsValid ? -1 : 1;
  return right < left ? -1 : right > left ? 1 : 0;
}

function compareHighestRevision(left: number, right: number): number {
  const leftIsValid = Number.isSafeInteger(left) && left >= 0;
  const rightIsValid = Number.isSafeInteger(right) && right >= 0;

  if (leftIsValid && rightIsValid && left !== right) return right - left;
  if (leftIsValid !== rightIsValid) return leftIsValid ? -1 : 1;
  return 0;
}

function compareId(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareActiveJobs(left: InstallJob, right: InstallJob): number {
  const statusOrder = ACTIVE_STATUS_PRIORITY[left.status as keyof typeof ACTIVE_STATUS_PRIORITY]
    - ACTIVE_STATUS_PRIORITY[right.status as keyof typeof ACTIVE_STATUS_PRIORITY];
  return statusOrder
    || compareNewestTimestamp(left.updatedAt, right.updatedAt)
    || compareHighestRevision(left.revision, right.revision)
    || compareNewestTimestamp(left.createdAt, right.createdAt)
    || compareId(left.id, right.id);
}

function compareOutcomeJobs(left: InstallJob, right: InstallJob): number {
  return compareNewestTimestamp(left.createdAt, right.createdAt)
    || compareNewestTimestamp(left.updatedAt, right.updatedAt)
    || compareHighestRevision(left.revision, right.revision)
    || compareId(left.id, right.id);
}

function compareOperationalJobs(left: InstallJob, right: InstallJob): number {
  return compareNewestTimestamp(left.updatedAt, right.updatedAt)
    || compareNewestTimestamp(left.createdAt, right.createdAt)
    || compareId(right.id, left.id);
}

/** One in which nothing was done has ended well too, but there is nothing to celebrate, and its text says what to do. */
function hasWorked(job: InstallJob): boolean {
  return job.status === 'completed' && job.outcome !== 'not_needed';
}

export function buildActivityModel(
  jobs: InstallJob[],
  dismissedJobIds: ReadonlySet<string>,
  options: BuildActivityModelOptions = {},
): ActivityModel {
  const historyLimit = Math.max(0, options.historyLimit ?? 15);
  const formatDate = options.formatDate ?? defaultFormatDate;
  const activeJobs = jobs
    .filter((job) => isInstallJobInFlight(job.status))
    .sort(compareActiveJobs);
  const outcomeJobs = jobs
    .filter((job) => (
      !isInstallJobInFlight(job.status)
      && !(hasWorked(job) && dismissedJobIds.has(job.id))
    ))
    .sort(compareOutcomeJobs);
  const successfulJobs = outcomeJobs.filter(hasWorked);
  const visibleHistory = outcomeJobs.slice(0, historyLimit);
  const historyGroups: ActivityHistoryGroup[] = [];

  for (const job of visibleHistory) {
    const date = new Date(job.createdAt);
    const key = Number.isFinite(date.getTime())
      ? `accepted-${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`
      : `accepted-unknown-${job.id}`;
    const label = Number.isFinite(date.getTime()) ? formatDate(date) : 'Date unavailable';
    const previous = historyGroups.at(-1);

    if (previous?.key === key) {
      historyGroups[historyGroups.length - 1] = {
        ...previous,
        jobs: [...previous.jobs, job],
      };
    } else {
      historyGroups.push({ key, label, jobs: [job] });
    }
  }

  const waitingForTwoFactorCount = activeJobs.filter((job) => job.status === 'waiting_2fa').length;
  const priorityReceipt = activeJobs[0] ?? null;

  return {
    activeJobs,
    outcomeJobs,
    successfulJobs,
    hasInstalled: successfulJobs.some((job) => (job.operation ?? 'install') === 'install'),
    hasHidden: jobs.some((job) => hasWorked(job) && dismissedJobIds.has(job.id)),
    historyGroups,
    renderedOutcomeCount: visibleHistory.length,
    waitingForTwoFactorCount,
    priorityReceipt,
  };
}

export function isActivityTwoFactorCodeReady(code: string): boolean {
  return /^\d{6}$/.test(code);
}
