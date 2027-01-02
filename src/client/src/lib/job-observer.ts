import type {
  InstallJob,
  InstallJobOperation,
  JobLogEntry,
  RefreshAnswer,
} from '../../../shared/types';
import { isInstallJobInFlight, isInstallJobTerminal } from '../../../shared/job-lifecycle';
import { nothingDoneText, UI_LIMITS } from '../../../shared/constants';

type PollInstallJobOptions = {
  getJob: (signal: AbortSignal) => Promise<InstallJob | null>;
  onUpdate: (job: InstallJob) => void;
  isComplete?: (job: InstallJob) => boolean;
  signal: AbortSignal;
  intervalMs?: number;
};

export type InstallBatchSummary = {
  targetCount: number;
  acceptedCount: number;
  completedCount: number;
  failedCount: number;
  enqueueFailureCount: number;
  pendingCount: number;
  settled: boolean;
  allSucceeded: boolean;
};

export type InstallJobPresentation = {
  noun: string;
  activeLabel: string;
  retryLabel: string;
  queuedToast: string;
};

export type RefreshReceiptPresentation = {
  level: 'success' | 'error' | 'info';
  message: string;
};

const INSTALL_JOB_PRESENTATION: Record<InstallJobOperation, InstallJobPresentation> = {
  install: {
    noun: 'Install',
    activeLabel: 'Installing',
    retryLabel: 'Retry install',
    queuedToast: 'Install queued',
  },
  refresh: {
    noun: 'Renewal',
    activeLabel: 'Renewing',
    retryLabel: 'Retry renewal',
    queuedToast: 'Renewal queued',
  },
  reactivation: {
    noun: 'Reactivation',
    activeLabel: 'Reactivating',
    retryLabel: 'Retry reactivation',
    queuedToast: 'Reactivation queued',
  },
  repair: {
    noun: 'Renewal',
    activeLabel: 'Renewing',
    retryLabel: 'Review renewal settings',
    queuedToast: 'Renewal queued with the settings you reviewed',
  },
};

export function getInstallJobPresentation(
  job: Pick<InstallJob, 'operation'>,
): InstallJobPresentation {
  return INSTALL_JOB_PRESENTATION[job.operation] ?? INSTALL_JOB_PRESENTATION.install;
}

export function getRefreshReceiptPresentation(
  receipt: RefreshAnswer,
): RefreshReceiptPresentation {
  if (receipt.job === null) {
    return { level: 'info', message: 'SideLink is busy. This renewal starts by itself when there is room' };
  }
  if (receipt.job.status === 'completed') {
    if (receipt.job.outcome === 'not_needed') {
      return { level: 'info', message: nothingDoneText(receipt.job) };
    }
    return { level: 'success', message: 'Renewed' };
  }
  if (receipt.job.status === 'failed') {
    return { level: 'error', message: 'Renewal failed' };
  }
  if (receipt.disposition === 'already_running') {
    return { level: 'info', message: 'This renewal is already running' };
  }
  return { level: 'info', message: 'Renewal queued' };
}

/**
 * The newest version of a job, with the newest answer beside it. Whether a failure
 * is settled is worked out when the server is asked, so it can change while the job
 * stays the same. An event says nothing about it and never takes it away, and an
 * older version brings nothing with it.
 */
export function selectInstallJobUpdate(
  current: InstallJob | undefined,
  incoming: InstallJob,
): InstallJob {
  const selected = selectVersion(current, incoming);
  if (!current || current.id !== incoming.id) return selected;
  const isSettled = (compareVersions(current, incoming) < 0 ? undefined : incoming.isSettled) ?? current.isSettled;
  return selected.isSettled === isSettled ? selected : { ...selected, isSettled };
}

function selectVersion(current: InstallJob | undefined, incoming: InstallJob): InstallJob {
  if (!current || current.id !== incoming.id) return incoming;
  if (isInstallJobTerminal(current.status) && !isInstallJobTerminal(incoming.status)) {
    return enrichLegacyReceiptAppName(current, incoming);
  }

  const order = compareVersions(current, incoming);
  if (order < 0) return current;
  if (order === 0) {
    return !isInstallJobTerminal(current.status) && isInstallJobTerminal(incoming.status)
      ? incoming
      : enrichLegacyReceiptAppName(current, incoming);
  }

  return incoming;
}

/** Below zero when the incoming one is older. */
function compareVersions(current: InstallJob, incoming: InstallJob): number {
  const hasRevision = (job: InstallJob) => Number.isSafeInteger(job.revision) && job.revision >= 0;
  if (hasRevision(current) !== hasRevision(incoming)) return hasRevision(incoming) ? 1 : -1;
  if (hasRevision(incoming) && incoming.revision !== current.revision) return incoming.revision - current.revision;
  return incoming.updatedAt.localeCompare(current.updatedAt);
}

function enrichLegacyReceiptAppName(current: InstallJob, incoming: InstallJob): InstallJob {
  if (current.receiptAppName?.trim() || !incoming.receiptAppName?.trim()) return current;
  return { ...current, receiptAppName: incoming.receiptAppName };
}

/** Reconcile an authoritative list response without allowing stale rows to regress. */
export function reconcileInstallJobSnapshot(
  current: InstallJob[],
  incoming: InstallJob[],
  retainMissingIds: ReadonlySet<string> = new Set(),
): InstallJob[] {
  const currentById = new Map(current.map((job) => [job.id, job]));
  const reconciled = incoming.map((job) => selectInstallJobUpdate(currentById.get(job.id), job));
  const incomingIds = new Set(incoming.map((job) => job.id));
  const retained = current.filter((job) => (
    !incomingIds.has(job.id)
    && (retainMissingIds.has(job.id) || isInstallJobInFlight(job.status))
  ));
  const next = retained.length > 0 ? [...retained, ...reconciled] : reconciled;

  if (
    next.length === current.length
    && next.every((job, index) => job === current[index])
  ) {
    return current;
  }

  return next;
}

/** Insert an event/poll update while preserving the server-provided list order. */
export function upsertInstallJobUpdate(
  current: InstallJob[],
  incoming: InstallJob,
): InstallJob[] {
  const index = current.findIndex((job) => job.id === incoming.id);
  if (index < 0) return [incoming, ...current];

  const selected = selectInstallJobUpdate(current[index], incoming);
  if (selected === current[index]) return current;

  return current.map((job, jobIndex) => (jobIndex === index ? selected : job));
}

export function mergeJobLogs(
  persisted: JobLogEntry[],
  live: JobLogEntry[],
  maxEntries: number = UI_LIMITS.maxJobLogEntries,
): JobLogEntry[] {
  const byId = new Map<string, JobLogEntry>();
  for (const entry of persisted) byId.set(entry.id, entry);
  for (const entry of live) byId.set(entry.id, entry);

  return Array.from(byId.values())
    .sort((left, right) => {
      const sequenced = left.jobId === right.jobId
        && Number.isSafeInteger(left.sequence) && left.sequence >= 0
        && Number.isSafeInteger(right.sequence) && right.sequence >= 0;
      if (sequenced && left.sequence !== right.sequence) return left.sequence - right.sequence;
      return left.at.localeCompare(right.at) || left.id.localeCompare(right.id);
    })
    .slice(-maxEntries);
}

export function summarizeInstallBatch(options: {
  targetCount: number;
  jobs: InstallJob[];
  enqueueFailureCount: number;
  submissionsComplete: boolean;
  unconfirmedTerminalJobIds?: ReadonlySet<string>;
}): InstallBatchSummary {
  const isDurablyTerminal = (job: InstallJob) => (
    !options.unconfirmedTerminalJobIds?.has(job.id)
  );
  const completedCount = options.jobs.filter((job) => (
    job.status === 'completed' && isDurablyTerminal(job)
  )).length;
  const failedCount = options.jobs.filter((job) => (
    job.status === 'failed' && isDurablyTerminal(job)
  )).length;
  const pendingCount = options.jobs.length - completedCount - failedCount;
  const allTargetsAccountedFor = options.jobs.length + options.enqueueFailureCount === options.targetCount;
  const settled = options.submissionsComplete && allTargetsAccountedFor && pendingCount === 0;

  return {
    targetCount: options.targetCount,
    acceptedCount: options.jobs.length,
    completedCount,
    failedCount,
    enqueueFailureCount: options.enqueueFailureCount,
    pendingCount,
    settled,
    allSucceeded: settled
      && completedCount === options.targetCount
      && failedCount === 0
      && options.enqueueFailureCount === 0,
  };
}

/**
 * The install a window shows. Where somebody is entering a code they stay, so what they typed never goes to
 * another one. Then comes one that waits for a code, and then one that still runs.
 */
export function installToShow(current: InstallJob | null, jobs: InstallJob[], changed: InstallJob): InstallJob {
  if (current?.status === 'waiting_2fa') return current;
  const waiting = jobs.find((job) => job.status === 'waiting_2fa');
  if (waiting) return waiting;
  if (current && !isInstallJobTerminal(current.status)) return current;
  return jobs.find((job) => !isInstallJobTerminal(job.status)) ?? current ?? changed;
}

function waitForNextPoll(intervalMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();

  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, intervalMs);
    signal.addEventListener('abort', finish, { once: true });
  });
}

/**
 * Poll durable job state until terminal. SSE remains an accelerator, while
 * this observer closes response/event ordering gaps and reconnect misses.
 */
export async function pollInstallJobToTerminal({
  getJob,
  onUpdate,
  isComplete = (job) => isInstallJobTerminal(job.status),
  signal,
  intervalMs = 1_000,
}: PollInstallJobOptions): Promise<InstallJob | null> {
  while (!signal.aborted) {
    try {
      const job = await getJob(signal);
      if (signal.aborted) return null;
      if (job) {
        onUpdate(job);
        if (isComplete(job)) return job;
      }
    } catch {
      if (signal.aborted) return null;
    }

    await waitForNextPoll(intervalMs, signal);
  }

  return null;
}
