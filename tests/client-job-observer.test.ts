import { describe, expect, it, vi } from 'vitest';
import type { InstallJob, JobLogEntry } from '../src/shared/types';
import {
  getInstallJobPresentation,
  getRefreshReceiptPresentation,
  mergeJobLogs,
  pollInstallJobToTerminal,
  reconcileInstallJobSnapshot,
  selectInstallJobUpdate,
  summarizeInstallBatch,
  upsertInstallJobUpdate,
} from '../src/client/src/lib/job-observer';
import {
  doesDurableReadConfirmTerminalReceipt,
} from '../src/client/src/features/activity/activity-model';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => { resolve = resolvePromise; });
  return { promise, resolve };
}

function makeLog(
  jobId: string,
  id = `log-${jobId}`,
  at = '2026-01-01T00:00:00.000Z',
  message = `Logs for ${jobId}`,
  sequence = 1,
): JobLogEntry {
  return {
    id,
    jobId,
    sequence,
    step: null,
    level: 'info',
    message,
    meta: null,
    at,
  };
}

function makeJob(
  status: InstallJob['status'],
  id = 'job-1',
  updatedAt = '2026-01-01T00:00:00.000Z',
  revision = 0,
): InstallJob {
  return {
    id,
    accountId: 'account-1',
    ipaId: 'ipa-1',
    deviceUdid: 'device-1',
    includeExtensions: false,
    bundleIdStrategy: 'randomized',
    customDisplayName: null,
    receiptAppName: 'Example App',
    operation: 'install',
    installedAppId: null,
    outcomeReconciledAt: null,
    status,
    currentStep: status === 'failed' ? 'validate' : null,
    steps: [],
    error: status === 'failed' ? 'Device not connected' : null,
    revision,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt,
  };
}

describe('pollInstallJobToTerminal', () => {
  it('hydrates a terminal job even when its SSE event happened before receipt handling', async () => {
    const terminalJob = makeJob('failed');
    const getJob = vi.fn(async () => terminalJob);
    const onUpdate = vi.fn();

    await expect(pollInstallJobToTerminal({
      getJob,
      onUpdate,
      signal: new AbortController().signal,
      intervalMs: 0,
    })).resolves.toEqual(terminalJob);

    expect(getJob).toHaveBeenCalledTimes(1);
    expect(onUpdate).toHaveBeenCalledWith(terminalJob);
  });

  it('does not let a deferred stale poll regress a terminal SSE update', async () => {
    const stalePoll = deferred<InstallJob | null>();
    const controller = new AbortController();
    const runningJob = makeJob('running', 'job-1', '2026-01-01T00:00:01.000Z');
    const completedJob = makeJob('completed', 'job-1', '2026-01-01T00:00:02.000Z');
    let visibleJob = runningJob;

    const polling = pollInstallJobToTerminal({
      getJob: async () => stalePoll.promise,
      onUpdate: (job) => {
        visibleJob = selectInstallJobUpdate(visibleJob, job);
        controller.abort();
      },
      signal: controller.signal,
      intervalMs: 0,
    });

    visibleJob = selectInstallJobUpdate(visibleJob, completedJob);
    stalePoll.resolve(runningJob);
    await polling;

    expect(visibleJob).toBe(completedJob);
  });

  it('keeps polling after an older terminal read until durable state confirms the event receipt', async () => {
    const rendered = makeJob('completed', 'job-1', '2026-01-01T00:00:02.000Z', 2);
    const olderTerminal = makeJob('failed', 'job-1', '2026-01-01T00:00:01.000Z', 1);
    const confirmedTerminal = makeJob('completed', 'job-1', '2026-01-01T00:00:03.000Z', 3);
    const reads = [olderTerminal, confirmedTerminal];
    const onUpdate = vi.fn();

    await expect(pollInstallJobToTerminal({
      getJob: async () => reads.shift() ?? null,
      onUpdate,
      isComplete: (job) => doesDurableReadConfirmTerminalReceipt(rendered, job),
      signal: new AbortController().signal,
      intervalMs: 0,
    })).resolves.toBe(confirmedTerminal);

    expect(onUpdate).toHaveBeenNthCalledWith(1, olderTerminal);
    expect(onUpdate).toHaveBeenNthCalledWith(2, confirmedTerminal);
  });

  it('never regresses a terminal job even when a nonterminal update has a later timestamp', () => {
    const completedJob = makeJob('completed', 'job-1', '2026-01-01T00:00:02.000Z');
    const impossibleRegression = makeJob('running', 'job-1', '2026-01-01T00:00:03.000Z');

    expect(selectInstallJobUpdate(completedJob, impossibleRegression)).toBe(completedJob);
  });

  it('accepts an equal-timestamp running to waiting-for-2FA transition when the revision advances', () => {
    const updatedAt = '2026-01-01T00:00:01.000Z';
    const runningJob = makeJob('running', 'job-1', updatedAt, 1);
    const waitingJob = makeJob('waiting_2fa', 'job-1', updatedAt, 2);

    expect(selectInstallJobUpdate(runningJob, waitingJob)).toBe(waitingJob);
  });

  it('enriches an equal-version legacy cached receipt without accepting other stale fields', () => {
    const current = {
      ...makeJob('running', 'job-1', '2026-01-01T00:00:01.000Z', 3),
      receiptAppName: '',
    };
    const incoming = {
      ...current,
      receiptAppName: 'Focus Board',
      currentStep: 'sign',
    };

    expect(selectInstallJobUpdate(current, incoming)).toEqual({
      ...current,
      receiptAppName: 'Focus Board',
    });
  });

  describe('whether a failure is settled, which is worked out for each answer', () => {
    const failed = makeJob('failed', 'job-1', '2026-01-01T00:00:01.000Z', 5);
    const [open, settled] = [{ ...failed, isSettled: false }, { ...failed, isSettled: true }];
    const after = (...jobs: InstallJob[]) => jobs.reduce<InstallJob[]>((list, job) => upsertInstallJobUpdate(list, job), []);

    it('goes by the newest answer, for the list and for one job, although the job is the same', () => {
      expect(reconcileInstallJobSnapshot([open], [settled])).toEqual([settled]);
      expect(reconcileInstallJobSnapshot([failed], [settled])).toEqual([settled]);
      expect(reconcileInstallJobSnapshot([settled], [open])).toEqual([open]);
      expect(after(open, settled)).toEqual([settled]);
    });

    it('is not taken away by an event, which says nothing about it', () => {
      const shown = [settled];
      expect(upsertInstallJobUpdate(shown, failed)).toBe(shown);
      expect(after(settled, { ...failed, revision: 6 })).toEqual([{ ...settled, revision: 6 }]);
      expect(after({ ...makeJob('running', 'job-1', failed.updatedAt, 4), isSettled: false }, failed)).toEqual([open]);
    });

    it('is not taken from an older version, and neither is anything else', () => {
      expect(after(open, { ...settled, revision: 4, error: 'older' })).toEqual([open]);
      expect(after(settled, { ...makeJob('running', 'job-1', failed.updatedAt, 4), isSettled: false })).toEqual([settled]);
      expect(after(settled, { ...open, updatedAt: '2026-01-01T00:00:00.000Z' })).toEqual([settled]);
    });
  });

  it('orders valid revisions before timestamps', () => {
    const current = makeJob('running', 'job-1', '2026-01-01T00:00:02.000Z', 1);
    const incoming = makeJob('waiting_2fa', 'job-1', '2026-01-01T00:00:01.000Z', 2);

    expect(selectInstallJobUpdate(current, incoming)).toBe(incoming);
  });

  it('does not let a delayed list response overwrite a terminal SSE update', () => {
    const runningJob = makeJob('running', 'job-1', '2026-01-01T00:00:01.000Z', 1);
    const completedJob = makeJob('completed', 'job-1', '2026-01-01T00:00:02.000Z', 2);

    const afterSse = upsertInstallJobUpdate([runningJob], completedJob);
    const afterDelayedGet = reconcileInstallJobSnapshot(afterSse, [runningJob]);

    expect(afterDelayedGet).toEqual([completedJob]);
  });

  it('retains an SSE job that was absent from an older in-flight list response', () => {
    const completedJob = makeJob('completed', 'job-new', '2026-01-01T00:00:02.000Z', 1);

    expect(reconcileInstallJobSnapshot(
      [completedJob],
      [],
      new Set([completedJob.id]),
    )).toEqual([completedJob]);
  });

  it('retains a stable active job omitted by paginated history while dropping missing terminal rows', () => {
    const runningJob = makeJob('running', 'job-active');
    const completedJob = makeJob('completed', 'job-terminal');

    expect(reconcileInstallJobSnapshot(
      [runningJob, completedJob],
      [],
    )).toEqual([runningJob]);
  });

  it('provides operation-specific copy for refresh and reactivation jobs', () => {
    expect(getInstallJobPresentation({ operation: 'refresh' })).toMatchObject({
      activeLabel: 'Renewing',
      retryLabel: 'Retry renewal',
    });
    expect(getInstallJobPresentation({ operation: 'reactivation' })).toMatchObject({
      activeLabel: 'Reactivating',
      retryLabel: 'Retry reactivation',
    });
  });

  it('never labels a terminal refresh replay as newly queued', () => {
    expect(getRefreshReceiptPresentation({
      disposition: 'accepted',
      job: { ...makeJob('completed'), operation: 'refresh' },
    })).toEqual({ level: 'success', message: 'Renewed' });
    expect(getRefreshReceiptPresentation({
      disposition: 'accepted',
      job: { ...makeJob('failed'), operation: 'refresh' },
    })).toEqual({ level: 'error', message: 'Renewal failed' });
    expect(getRefreshReceiptPresentation({
      disposition: 'already_running',
      job: { ...makeJob('running'), operation: 'refresh' },
    })).toEqual({ level: 'info', message: 'This renewal is already running' });
  });

  it('says that an app waits in line when there is no job yet', () => {
    expect(getRefreshReceiptPresentation({ disposition: 'waiting', job: null })).toEqual({ level: 'info', message: expect.stringMatching(/starts by itself when there is room/) });
  });

  it('reports a no-op without claiming renewal or changes to a deactivated app', () => {
    const job = { ...makeJob('completed'), operation: 'refresh' as const, outcome: 'not_needed' as const };
    expect(getRefreshReceiptPresentation({ disposition: 'accepted', job })).toEqual({
      level: 'info', message: 'Not due yet, so nothing was done',
    });
    expect(getRefreshReceiptPresentation({ disposition: 'accepted', job: { ...job, outcomeReason: 'too_early' } })).toEqual({ level: 'info', message: 'Too early to renew, so nothing was done' });
    expect(getRefreshReceiptPresentation({ disposition: 'accepted', job: { ...job, outcomeReason: 'deactivated' } })).toEqual({
      level: 'info', message: 'Nothing was done, because this app is deactivated',
    });
    expect(getInstallJobPresentation({ operation: 'repair' }).retryLabel).toBe('Review renewal settings');
  });
});

describe('summarizeInstallBatch', () => {
  it('does not report batch success when a later accepted device fails', () => {
    expect(summarizeInstallBatch({
      targetCount: 2,
      jobs: [makeJob('completed', 'job-1'), makeJob('failed', 'job-2')],
      enqueueFailureCount: 0,
      submissionsComplete: true,
    })).toMatchObject({
      settled: true,
      allSucceeded: false,
      completedCount: 1,
      failedCount: 1,
    });
  });

  it('does not report batch success when a selected device was never queued', () => {
    expect(summarizeInstallBatch({
      targetCount: 2,
      jobs: [makeJob('completed')],
      enqueueFailureCount: 1,
      submissionsComplete: true,
    })).toMatchObject({
      settled: true,
      allSucceeded: false,
      completedCount: 1,
      enqueueFailureCount: 1,
    });
  });

  it('does not settle from a terminal event until durable state confirms that receipt', () => {
    const terminalEvent = makeJob('completed', 'job-1', '2026-01-01T00:00:02.000Z', 2);

    expect(summarizeInstallBatch({
      targetCount: 1,
      jobs: [terminalEvent],
      enqueueFailureCount: 0,
      submissionsComplete: true,
      unconfirmedTerminalJobIds: new Set([terminalEvent.id]),
    })).toMatchObject({
      completedCount: 0,
      pendingCount: 1,
      settled: false,
      allSucceeded: false,
    });
  });
});

describe('doesDurableReadConfirmTerminalReceipt', () => {
  const rendered = makeJob('completed', 'job-1', '2026-01-01T00:00:02.000Z', 2);

  it('rejects older terminal and newer nonterminal reads', () => {
    expect(doesDurableReadConfirmTerminalReceipt(
      rendered,
      makeJob('failed', 'job-1', '2026-01-01T00:00:01.000Z', 1),
    )).toBe(false);
    expect(doesDurableReadConfirmTerminalReceipt(
      rendered,
      makeJob('running', 'job-1', '2026-01-01T00:00:03.000Z', 3),
    )).toBe(false);
    expect(doesDurableReadConfirmTerminalReceipt(
      rendered,
      makeJob('completed', 'job-2', '2026-01-01T00:00:03.000Z', 3),
    )).toBe(false);
  });

  it('accepts the exact or a newer durable terminal receipt', () => {
    expect(doesDurableReadConfirmTerminalReceipt(rendered, { ...rendered })).toBe(true);
    expect(doesDurableReadConfirmTerminalReceipt(
      rendered,
      makeJob('completed', 'job-1', '2026-01-01T00:00:03.000Z', 3),
    )).toBe(true);
  });
});

describe('mergeJobLogs', () => {
  it('orders same-millisecond logs by their durable sequence instead of UUID text', () => {
    const at = '2026-01-01T00:00:00.000Z';
    const first = makeLog('job-a', 'z-first', at, 'first', 1);
    const second = makeLog('job-a', 'a-second', at, 'second', 2);

    expect(mergeJobLogs([second], [first]).map((entry) => entry.id)).toEqual([
      'z-first', 'a-second',
    ]);
  });
});
