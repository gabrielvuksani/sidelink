import { describe, expect, it, vi } from 'vitest';
import { createElement, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { InstallJob, JobLogEntry } from '../src/shared/types';
import {
  reconcileInstallJobSnapshot,
  selectInstallJobUpdate,
} from '../src/client/src/lib/job-observer';
import {
  buildActivityModel,
  createInitialActivityAuthorityState,
  getActivityCommandFailureDisposition,
  getActivityErrorDetailId,
  getActivityJobFingerprint,
  getActivityLogDetailId,
  getActivityPollJobIds,
  getActivityReceiptAuthority,
  getActivityReceiptAppName,
  getActivityReceiptDisabledReason,
  getActivityReceiptDetailId,
  getActivityReceiptStatusPresentation,
  getActivityReceiptSummary,
  getActivitySnapshotAuthorityCopy,
  getActivityTransportCopy,
  getActivityTwoFactorInputAccessibility,
  isActivityReceiptAuthoritative,
  isActivityTwoFactorCodeReady,
  reduceActivityAuthority,
  retainBoundedActivityJobs,
  retainActivityMapByJobId,
  retainActivitySetByJobId,
  shouldFocusActivityTwoFactorInput,
  shouldReleaseActivityCommandLock,
} from '../src/client/src/features/activity/activity-model';

function makeLog(jobId: string): JobLogEntry {
  return {
    id: `log-${jobId}`,
    jobId,
    sequence: 1,
    step: null,
    level: 'info',
    message: `Logs for ${jobId}`,
    meta: null,
    at: '2026-01-01T00:00:00.000Z',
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

describe('desktop Activity ledger model', () => {
  it('projects active and terminal receipts deterministically from shuffled input', () => {
    const tiedAt = '2026-07-20T12:00:00.000Z';
    const jobs = [
      { ...makeJob('queued', 'queued-new', '2026-07-21T10:00:00.000Z', 1), createdAt: '2026-07-20T10:00:00.000Z' },
      { ...makeJob('running', 'running-lower-revision', tiedAt, 2), createdAt: '2026-07-20T11:00:00.000Z' },
      { ...makeJob('waiting_2fa', 'waiting-b', tiedAt, 3), createdAt: '2026-07-20T11:30:00.000Z' },
      { ...makeJob('completed', 'outcome-b', '2026-07-21T09:00:00.000Z', 4), createdAt: tiedAt },
      { ...makeJob('running', 'running-higher-revision', tiedAt, 3), createdAt: '2026-07-20T09:00:00.000Z' },
      { ...makeJob('failed', 'outcome-a', '2026-07-21T09:00:00.000Z', 4), createdAt: tiedAt },
      { ...makeJob('waiting_2fa', 'waiting-a', tiedAt, 3), createdAt: '2026-07-20T11:30:00.000Z' },
      { ...makeJob('failed', 'outcome-newest', '2026-07-20T08:00:00.000Z', 1), createdAt: '2026-07-21T08:00:00.000Z' },
      { ...makeJob('waiting_2fa', 'waiting-newest-update', '2026-07-21T01:00:00.000Z', 1), createdAt: '2026-07-20T08:00:00.000Z' },
      { ...makeJob('waiting_2fa', 'waiting-newer-created', tiedAt, 3), createdAt: '2026-07-20T11:45:00.000Z' },
      { ...makeJob('completed', 'outcome-newer-updated', '2026-07-21T10:00:00.000Z', 1), createdAt: tiedAt },
      { ...makeJob('failed', 'outcome-higher-revision', '2026-07-21T09:00:00.000Z', 5), createdAt: tiedAt },
    ];
    const shuffled = [...jobs].sort((left, right) => right.id.localeCompare(left.id));
    const options = { formatDate: (date: Date) => date.toISOString().slice(0, 10) };

    const first = buildActivityModel(jobs, new Set(), options);
    const second = buildActivityModel(shuffled, new Set(), options);
    const activeIds = [
      'waiting-newest-update',
      'waiting-newer-created',
      'waiting-a',
      'waiting-b',
      'running-higher-revision',
      'running-lower-revision',
      'queued-new',
    ];
    const outcomeIds = [
      'outcome-newest',
      'outcome-newer-updated',
      'outcome-higher-revision',
      'outcome-a',
      'outcome-b',
    ];

    expect(first.activeJobs.map((job) => job.id)).toEqual(activeIds);
    expect(second.activeJobs.map((job) => job.id)).toEqual(activeIds);
    expect(first.outcomeJobs.map((job) => job.id)).toEqual(outcomeIds);
    expect(second.outcomeJobs.map((job) => job.id)).toEqual(outcomeIds);
    expect(first.priorityReceipt?.id).toBe(activeIds[0]);
    expect(second.historyGroups.map((group) => group.label)).toEqual(['2026-07-21', '2026-07-20']);
    expect(new Set(second.historyGroups.map((group) => group.key)).size).toBe(second.historyGroups.length);
    expect(jobs.map((job) => job.id)).toEqual([
      'queued-new',
      'running-lower-revision',
      'waiting-b',
      'outcome-b',
      'running-higher-revision',
      'outcome-a',
      'waiting-a',
      'outcome-newest',
      'waiting-newest-update',
      'waiting-newer-created',
      'outcome-newer-updated',
      'outcome-higher-revision',
    ]);
  });

  it('hides only successful receipts and reports the rendered history count', () => {
    const jobs = [
      makeJob('running', 'job-running'),
      makeJob('waiting_2fa', 'job-2fa'),
      ...Array.from({ length: 17 }, (_, index) => ({
        ...makeJob(index === 1 ? 'failed' : 'completed', `job-outcome-${index}`),
        createdAt: index < 8 ? '2026-07-20T12:00:00.000Z' : '2026-07-19T12:00:00.000Z',
      })),
    ];

    const model = buildActivityModel(jobs, new Set(['job-outcome-0', 'job-outcome-1']), {
      formatDate: (date) => date.toISOString().slice(0, 10),
    });

    expect(model.priorityReceipt?.id).toBe('job-2fa');
    expect(model.waitingForTwoFactorCount).toBe(1);
    expect(model.outcomeJobs).toHaveLength(16);
    expect(model.outcomeJobs.some((job) => job.id === 'job-outcome-1')).toBe(true);
    expect(model.successfulJobs).toHaveLength(15);
    expect(model.historyGroups.flatMap((group) => group.jobs)).toHaveLength(15);
    expect(model.renderedOutcomeCount).toBe(15);
    expect(model.historyGroups.map((group) => group.label)).toEqual(['2026-07-20', '2026-07-19']);

    const settledModel = buildActivityModel(jobs.slice(2), new Set(['job-outcome-0', 'job-outcome-1']), {
      formatDate: (date) => date.toISOString().slice(0, 10),
    });
    const currentAuthority = reduceActivityAuthority(
      reduceActivityAuthority(createInitialActivityAuthorityState(), {
        type: 'list-request-started',
        requestId: 1,
      }),
      { type: 'list-request-succeeded', requestId: 1, jobs: jobs.slice(2) },
    );
    expect(getActivityReceiptSummary(settledModel, currentAuthority)).toBe('Up to date · 15 results');
    expect(getActivityTransportCopy('connecting')).toBe('Connecting');
  });

  it('counts only what really worked as a success, also when a result was hidden before', () => {
    const early = (id: string, operation: InstallJob['operation']) => ({ ...makeJob('completed', id), operation, outcome: 'not_needed' as const, outcomeReason: 'too_early' as const });
    // An install from before results were written down has no outcome, and has worked.
    const jobs = [makeJob('completed', 'installed'), early('review', 'repair'), early('hidden-before', 'refresh')];
    const model = buildActivityModel(jobs, new Set(['hidden-before']));
    expect(model.successfulJobs.map((job) => job.id)).toEqual(['installed']);
    expect(model).toMatchObject({ hasInstalled: true, hasHidden: false });

    const hidden = buildActivityModel(jobs, new Set(['hidden-before', 'installed']));
    expect(hidden.outcomeJobs.map((job) => job.id).sort()).toEqual(['hidden-before', 'review']);
    expect(hidden).toMatchObject({ successfulJobs: [], hasInstalled: false, hasHidden: true });
  });

  it('explains how to trust an app after an install, and not after a renewal', () => {
    const renewed = { ...makeJob('completed', 'renewed'), operation: 'refresh' as const, outcome: 'renewed' as const };
    expect(buildActivityModel([renewed], new Set())).toMatchObject({ successfulJobs: [renewed], hasInstalled: false });
  });

  it.each([[1, '1 waiting for a code'], [2, '2 waiting for a code']])('counts %i waiting for a code', (count, words) => {
    const jobs = Array.from({ length: count }, (_, index) => makeJob('waiting_2fa', `job-${index}`));
    expect(getActivityReceiptSummary(buildActivityModel(jobs, new Set()), createInitialActivityAuthorityState())).toContain(words);
  });

  it('autofocuses only the explicitly current two-factor receipt and labels its context', () => {
    const job = {
      ...makeJob('waiting_2fa', 'job-2fa'),
      receiptAppName: 'Focus Board',
    };
    const secondaryInput = getActivityTwoFactorInputAccessibility(job, 'Install', false);
    expect(secondaryInput).toEqual({
      ariaLabel: 'Six-digit code from Apple for Focus Board, task job-2fa',
      autoFocus: false,
    });
    expect(getActivityTwoFactorInputAccessibility(job, 'Install', true).autoFocus).toBe(true);
    expect(getActivityTwoFactorInputAccessibility({ ...job, status: 'running' }, 'Install', true).autoFocus).toBe(false);
  });

  it('uses immutable receipt names while preserving legacy cached fallbacks', () => {
    expect(getActivityReceiptAppName({
      receiptAppName: 'Archive Reader',
      customDisplayName: 'Signing Override',
    })).toBe('Archive Reader');
    expect(getActivityReceiptAppName({
      receiptAppName: '',
      customDisplayName: 'Legacy Custom Name',
    })).toBe('Legacy Custom Name');
    expect(getActivityReceiptAppName({
      receiptAppName: '',
      customDisplayName: null,
    }, 'Installing app')).toBe('Installing app');
  });

  it('returns an explicit safe fallback for an unexpected runtime receipt status', () => {
    expect(getActivityReceiptStatusPresentation('paused')).toEqual({
      className: 'sl-operation-status sl-operation-status-unknown',
      label: 'Unknown status',
    });
  });

  it('provides a stable receipt-scoped control id for raw error disclosure', () => {
    expect(getActivityErrorDetailId('job-a')).toBe('activity-error-detail-job-a');
    expect(getActivityErrorDetailId('job-a')).toBe(getActivityErrorDetailId('job-a'));
    expect(getActivityErrorDetailId('job-b')).not.toBe(getActivityErrorDetailId('job-a'));
    expect(getActivityReceiptDetailId('job-a')).toBe('activity-receipt-detail-job-a');
    expect(getActivityLogDetailId('job-a')).toBe('activity-log-detail-job-a');
  });

  it('requires exactly six digits before two-factor submission', () => {
    expect(isActivityTwoFactorCodeReady('123456')).toBe(true);
    expect(isActivityTwoFactorCodeReady('12345')).toBe(false);
    expect(isActivityTwoFactorCodeReady('1234567')).toBe(false);
    expect(isActivityTwoFactorCodeReady('12345a')).toBe(false);
    expect(isActivityTwoFactorCodeReady(' 123456 ')).toBe(false);
  });

  it('focuses two-factor input only when its receipt transitions to exact current authority', () => {
    expect(shouldFocusActivityTwoFactorInput(false, true)).toBe(true);
    expect(shouldFocusActivityTwoFactorInput(true, true)).toBe(false);
    expect(shouldFocusActivityTwoFactorInput(false, false)).toBe(false);
    expect(shouldFocusActivityTwoFactorInput(true, false)).toBe(false);
  });

  it('retains terminal SSE receipts in durable polling until confirmation', () => {
    const terminal = makeJob('failed', 'job-terminal');
    const running = makeJob('running', 'job-running');
    expect(getActivityPollJobIds([terminal, running], new Set([terminal.id]))).toEqual([
      'job-running',
      'job-terminal',
    ]);
    expect(getActivityPollJobIds([terminal, running], new Set())).toEqual(['job-running']);
  });

  it('matches the host recent-job bound while retaining every older active SSE receipt', () => {
    const outcomes = Array.from({ length: 55 }, (_, index) => makeJob(
      'completed',
      `outcome-${String(index).padStart(2, '0')}`,
      `2026-01-01T00:00:${String(index).padStart(2, '0')}.000Z`,
      index,
    ));
    const olderActive = makeJob('waiting_2fa', 'active-old', '2025-12-01T00:00:00.000Z');
    const recentActive = makeJob('running', 'active-recent', '2026-01-01T00:00:59.000Z');
    const retained = retainBoundedActivityJobs([...outcomes, olderActive, recentActive]);

    expect(retained).toHaveLength(51);
    expect(retained).toContain(olderActive);
    expect(retained).toContain(recentActive);
    expect(retained.map((job) => job.id)).toContain('outcome-54');
    expect(retained.map((job) => job.id)).not.toContain('outcome-05');
  });

  it('renders compact terminal receipts with accessible progressive diagnostics', async () => {
    const failedJob: InstallJob = {
      ...makeJob('failed', 'job-failed'),
      error: 'The selected device is no longer connected',
      steps: [{
        name: 'validate',
        status: 'failed',
        startedAt: '2026-01-01T00:00:00.000Z',
        completedAt: '2026-01-01T00:00:01.000Z',
        error: 'raw USB diagnostic detail',
      }],
    };
    const model = buildActivityModel([failedJob], new Set());
    const authority = reduceActivityAuthority(
      reduceActivityAuthority(createInitialActivityAuthorityState(), {
        type: 'list-request-started',
        requestId: 1,
      }),
      { type: 'list-request-succeeded', requestId: 1, jobs: [failedJob] },
    );
    const { jobLog, lists } = await import('../src/client/src/lib/lists');
    const fails = async () => { throw new Error('SideLink did not answer'); };
    lists.jobs.arrived([failedJob]);
    jobLog(failedJob.id).load.arrived([makeLog(failedJob.id)]);
    const { ActivityView } = await vi.importActual('../src/client/src/features/activity/ActivityView') as {
      ActivityView: ComponentType<{
        model: ReturnType<typeof buildActivityModel>;
        authority: ReturnType<typeof createInitialActivityAuthorityState>;
        isUnknown: boolean;
        sseState: 'connected';
        retryingJobIds: ReadonlySet<string>;
        onReload: () => Promise<unknown>;
        onInstall: () => void;
        onHideSuccessfulReceipts: () => void;
        onRetry: (job: InstallJob) => Promise<void>;
        onCancel: (job: InstallJob) => Promise<void>;
        onSubmitTwoFactor: (job: InstallJob, code: string) => Promise<boolean>;
      }>;
    };
    const draw = (change: object = {}) => renderToStaticMarkup(createElement(ActivityView, {
      model,
      authority,
      isUnknown: false,
      sseState: 'connected',
      retryingJobIds: new Set<string>(),
      onReload: async () => undefined,
      onInstall: () => undefined,
      onHideSuccessfulReceipts: () => undefined,
      onRetry: async () => undefined,
      onCancel: async () => undefined,
      onSubmitTwoFactor: async () => true,
      ...change,
    }));
    const markup = draw();

    expect(markup).toContain('aria-controls="activity-receipt-detail-job-failed"');
    expect(markup).toContain('Example App');
    expect(markup).toContain('aria-expanded="false"');
    expect(markup).toContain('id="activity-receipt-detail-job-failed"');
    expect(markup).toContain('aria-controls="activity-log-detail-job-failed"');
    // The closed row says what went wrong and what to do. What the server said is one press away.
    expect(markup).toContain('The device is not connected. Connect it with a cable, or bring it to the same Wi-Fi, and try again.');
    expect(markup).toContain('hidden="">The selected device is no longer connected</pre>');
    expect(markup).toContain('Logs for job-failed');

    // A list that never came is not an empty one, and one that came before stays.
    const nothing = buildActivityModel([], new Set());
    expect(draw({ model: nothing })).toContain('Nothing yet');
    await lists.jobs.take(fails);
    expect(draw()).toMatch(/What you see here is from before\..*Example App/s);
    lists.jobs.forget();
    await lists.jobs.take(fails);
    const failed = draw({ model: nothing, isUnknown: true });
    expect(failed).toMatch(/Did not load.*Not known/s);
    expect(failed).not.toMatch(/0 results|last check/);
    expect(failed).toMatch(/role="alert".*This list did not load\. SideLink did not answer\..*Try again/s);
    expect(failed).not.toMatch(/Nothing yet|Nothing was in progress|Nothing is being/);
    lists.jobs.arrived([failedJob]);
    // Somebody has hidden the only result, so "nothing yet" would be wrong.
    expect(draw({ model: buildActivityModel([makeJob('completed', 'hidden')], new Set(['hidden'])) })).toContain('You have hidden the ones that worked.');
  });

  it('keeps the words of a settled failure, and no longer calls for the person', async () => {
    const { ActivityErrorReceipt } = await vi.importActual('../src/client/src/features/activity/ActivityReceipt') as { ActivityErrorReceipt: ComponentType<{ jobId: string; error: string; isSettled?: boolean }> };
    const draw = (isSettled?: boolean) => renderToStaticMarkup(createElement(ActivityErrorReceipt, { jobId: 'job', error: 'Open the page Apple Account and replace the certificate there.', isSettled }));
    for (const open of [draw(), draw(false)]) expect(open).toMatch(/role="alert".*sl-action-priority-critical">What went wrong</);
    expect(draw(true)).toMatch(/What went wrong then\. Settled now<.*replace the certificate there/);
    expect(draw(true)).not.toMatch(/role="alert"|critical/);
  });
});

describe('desktop Activity durable snapshot authority', () => {
  it('keeps a warm-cache receipt last-known and non-actionable when its first list check fails', () => {
    const initial = createInitialActivityAuthorityState();

    expect(initial.snapshot).toBe('last-known');
    const warmJob = makeJob('running', 'job-warm');
    expect(getActivityReceiptAuthority(initial, warmJob)).toBe('last-known');
    expect(isActivityReceiptAuthoritative(initial, warmJob)).toBe(false);

    const checking = reduceActivityAuthority(initial, {
      type: 'list-request-started',
      requestId: 1,
    });
    expect(checking.snapshot).toBe('checking');
    expect(getActivityReceiptAuthority(checking, warmJob)).toBe('checking');
    expect(isActivityReceiptAuthoritative(checking, warmJob)).toBe(false);

    const failed = reduceActivityAuthority(checking, {
      type: 'list-request-failed',
      requestId: 1,
    });
    expect(failed.snapshot).toBe('last-known');
    expect(isActivityReceiptAuthoritative(failed, warmJob)).toBe(false);
    expect(getActivityReceiptDisabledReason(failed, warmJob)).toContain('This may be out of date');
  });

  it('makes only exact receipt versions from the latest durable list current and actionable', () => {
    const listedJob = makeJob('running', 'job-listed', '2026-01-01T00:00:01.000Z', 1);
    const checking = reduceActivityAuthority(createInitialActivityAuthorityState(), {
      type: 'list-request-started',
      requestId: 7,
    });
    const current = reduceActivityAuthority(checking, {
      type: 'list-request-succeeded',
      requestId: 7,
      jobs: [listedJob],
    });

    expect(current.snapshot).toBe('current');
    expect(isActivityReceiptAuthoritative(current, listedJob)).toBe(true);
    expect(isActivityReceiptAuthoritative(current, makeJob('running', 'job-any'))).toBe(false);
    expect(getActivityReceiptAuthority(current, listedJob)).toBe('current');
    expect(getActivityReceiptAuthority(current, makeJob('running', 'job-any'))).toBe('last-known');
    expect(getActivityReceiptDisabledReason(current, listedJob)).toBeNull();
    expect(getActivitySnapshotAuthorityCopy(current)).toBe('Up to date');
  });

  it('clears every exact per-job authority when the latest list check fails', () => {
    const initial = createInitialActivityAuthorityState();
    const job = makeJob('running', 'job-a');
    const jobCurrent = reduceActivityAuthority(initial, {
      type: 'job-read-succeeded',
      job,
    });
    const previousVersions = jobCurrent.authoritativeJobVersions;
    const checking = reduceActivityAuthority(jobCurrent, {
      type: 'list-request-started',
      requestId: 1,
    });
    const failed = reduceActivityAuthority(checking, {
      type: 'list-request-failed',
      requestId: 1,
    });

    expect(isActivityReceiptAuthoritative(jobCurrent, job)).toBe(true);
    expect(isActivityReceiptAuthoritative(failed, job)).toBe(false);
    expect(failed.authoritativeJobVersions).not.toBe(previousVersions);
    expect(failed.authoritativeJobVersions.size).toBe(0);
    expect(previousVersions.get(job.id)?.fingerprint).toBe(getActivityJobFingerprint(job));
  });

  it('re-enables only the exact receipt returned by a successful authoritative poll', () => {
    const failed = reduceActivityAuthority(
      reduceActivityAuthority(createInitialActivityAuthorityState(), {
        type: 'list-request-started',
        requestId: 1,
      }),
      { type: 'list-request-failed', requestId: 1 },
    );
    const polled = reduceActivityAuthority(failed, {
      type: 'job-read-succeeded',
      job: makeJob('running', 'job-a'),
    });
    const jobA = makeJob('running', 'job-a');
    const jobB = makeJob('running', 'job-b');

    expect(polled.snapshot).toBe('last-known');
    expect(isActivityReceiptAuthoritative(polled, jobA)).toBe(true);
    expect(isActivityReceiptAuthoritative(polled, jobB)).toBe(false);
    expect(getActivityReceiptAuthority(polled, jobA)).toBe('current');
    expect(getActivityReceiptAuthority(polled, jobB)).toBe('last-known');
    expect(polled.authoritativeJobVersions).not.toBe(failed.authoritativeJobVersions);
    expect(failed.authoritativeJobVersions.size).toBe(0);
  });

  it('marks a newer SSE-rendered version last-known after an exact list version was current', () => {
    const listed = makeJob('running', 'job-a', '2026-01-01T00:00:01.000Z', 1);
    const newerSse = makeJob('waiting_2fa', 'job-a', '2026-01-01T00:00:02.000Z', 2);
    const current = reduceActivityAuthority(
      reduceActivityAuthority(createInitialActivityAuthorityState(), {
        type: 'list-request-started',
        requestId: 1,
      }),
      { type: 'list-request-succeeded', requestId: 1, jobs: [listed] },
    );
    expect(isActivityReceiptAuthoritative(current, listed)).toBe(true);
    expect(isActivityReceiptAuthoritative(current, newerSse)).toBe(false);
    expect(getActivityReceiptAuthority(current, newerSse)).toBe('last-known');
  });

  it('preserves exact current authority when a stale SSE version loses rendering reconciliation', () => {
    const listed = makeJob('waiting_2fa', 'job-a', '2026-01-01T00:00:02.000Z', 2);
    const staleSse = makeJob('running', 'job-a', '2026-01-01T00:00:01.000Z', 1);
    const current = reduceActivityAuthority(
      reduceActivityAuthority(createInitialActivityAuthorityState(), {
        type: 'list-request-started',
        requestId: 1,
      }),
      { type: 'list-request-succeeded', requestId: 1, jobs: [listed] },
    );
    const rendered = selectInstallJobUpdate(listed, staleSse);

    expect(rendered).toBe(listed);
    expect(isActivityReceiptAuthoritative(current, rendered)).toBe(true);
  });

  it('does not let a stale GET authorize the newer SSE version that wins rendering', () => {
    const staleGet = makeJob('running', 'job-a', '2026-01-01T00:00:01.000Z', 1);
    const newerSse = makeJob('waiting_2fa', 'job-a', '2026-01-01T00:00:02.000Z', 2);
    const afterGet = reduceActivityAuthority(createInitialActivityAuthorityState(), {
      type: 'job-read-succeeded',
      job: staleGet,
    });

    expect(selectInstallJobUpdate(newerSse, staleGet)).toBe(newerSse);
    expect(isActivityReceiptAuthoritative(afterGet, staleGet)).toBe(true);
    expect(isActivityReceiptAuthoritative(afterGet, newerSse)).toBe(false);
  });

  it('keeps an in-flight rendered row last-known when it was absent from a successful list payload', () => {
    const retained = makeJob('running', 'job-retained', '2026-01-01T00:00:01.000Z', 1);
    const current = reduceActivityAuthority(
      reduceActivityAuthority(createInitialActivityAuthorityState(), {
        type: 'list-request-started',
        requestId: 1,
      }),
      { type: 'list-request-succeeded', requestId: 1, jobs: [] },
    );

    expect(reconcileInstallJobSnapshot([retained], [])).toEqual([retained]);
    expect(current.snapshot).toBe('current');
    expect(isActivityReceiptAuthoritative(current, retained)).toBe(false);
    expect(getActivityReceiptAuthority(current, retained)).toBe('last-known');
  });

  it('uses a deterministic full-job fallback when durable version fields are absent', () => {
    const missingVersion = {
      ...makeJob('running', 'job-fallback'),
      revision: undefined,
      updatedAt: undefined,
    } as unknown as InstallJob;
    const changed = { ...missingVersion, status: 'waiting_2fa' } as InstallJob;

    expect(getActivityJobFingerprint({ ...missingVersion })).toBe(getActivityJobFingerprint(missingVersion));
    expect(getActivityJobFingerprint(changed)).not.toBe(getActivityJobFingerprint(missingVersion));
  });

  it('uses latest-started-wins for both stale list success and stale list failure', () => {
    const requestOne = reduceActivityAuthority(createInitialActivityAuthorityState(), {
      type: 'list-request-started',
      requestId: 1,
    });
    const requestTwo = reduceActivityAuthority(requestOne, {
      type: 'list-request-started',
      requestId: 2,
    });

    const staleSuccess = reduceActivityAuthority(requestTwo, {
      type: 'list-request-succeeded',
      requestId: 1,
      jobs: [],
    });
    expect(staleSuccess).toBe(requestTwo);
    expect(staleSuccess.snapshot).toBe('checking');

    const latestSuccess = reduceActivityAuthority(staleSuccess, {
      type: 'list-request-succeeded',
      requestId: 2,
      jobs: [],
    });
    const staleFailure = reduceActivityAuthority(latestSuccess, {
      type: 'list-request-failed',
      requestId: 1,
    });
    expect(staleFailure).toBe(latestSuccess);
    expect(staleFailure.snapshot).toBe('current');

    const nextRequest = reduceActivityAuthority(latestSuccess, {
      type: 'list-request-started',
      requestId: 3,
    });
    const latestFailure = reduceActivityAuthority(nextRequest, {
      type: 'list-request-failed',
      requestId: 3,
    });
    const olderSuccess = reduceActivityAuthority(latestFailure, {
      type: 'list-request-succeeded',
      requestId: 2,
      jobs: [],
    });
    expect(olderSuccess).toBe(latestFailure);
    expect(olderSuccess.snapshot).toBe('last-known');
  });

  it('suspends an accepted command until a different durable receipt version arrives', () => {
    const original = makeJob('waiting_2fa', 'job-command', '2026-01-01T00:00:01.000Z', 1);
    const current = reduceActivityAuthority(
      reduceActivityAuthority(createInitialActivityAuthorityState(), {
        type: 'list-request-started',
        requestId: 1,
      }),
      { type: 'list-request-succeeded', requestId: 1, jobs: [original] },
    );
    const suspended = reduceActivityAuthority(current, {
      type: 'job-command-accepted',
      job: original,
    });

    expect(isActivityReceiptAuthoritative(suspended, original)).toBe(false);
    expect(getActivityReceiptAuthority(suspended, original)).toBe('command-accepted');
    expect(getActivityReceiptDisabledReason(suspended, original)).toContain('SideLink has your last request');

    const sameListVersion = reduceActivityAuthority(
      reduceActivityAuthority(suspended, { type: 'list-request-started', requestId: 2 }),
      { type: 'list-request-succeeded', requestId: 2, jobs: [original] },
    );
    const sameReadVersion = reduceActivityAuthority(sameListVersion, {
      type: 'job-read-succeeded',
      job: original,
    });
    expect(isActivityReceiptAuthoritative(sameListVersion, original)).toBe(false);
    expect(isActivityReceiptAuthoritative(sameReadVersion, original)).toBe(false);

    const advanced = makeJob('running', original.id, '2026-01-01T00:00:02.000Z', 2);
    const advancedRead = reduceActivityAuthority(sameReadVersion, {
      type: 'job-read-succeeded',
      job: advanced,
    });
    expect(isActivityReceiptAuthoritative(advancedRead, advanced)).toBe(true);
    expect(advancedRead.suspendedJobVersions.has(original.id)).toBe(false);

    const staleAcceptance = reduceActivityAuthority(advancedRead, {
      type: 'job-command-accepted',
      job: original,
    });
    expect(staleAcceptance).toBe(advancedRead);
    expect(isActivityReceiptAuthoritative(staleAcceptance, advanced)).toBe(true);
  });

  it('ignores a late older command result while a newer attempted version is suspended', () => {
    const older = makeJob('waiting_2fa', 'job-command', '2026-01-01T00:00:01.000Z', 1);
    const attempted = makeJob('waiting_2fa', older.id, '2026-01-01T00:00:02.000Z', 2);
    const exact = reduceActivityAuthority(createInitialActivityAuthorityState(), {
      type: 'job-read-succeeded',
      job: attempted,
    });
    const suspended = reduceActivityAuthority(exact, {
      type: 'job-command-accepted',
      job: attempted,
    });
    const afterLateOlderResult = reduceActivityAuthority(suspended, {
      type: 'job-command-ambiguous',
      job: older,
    });
    const afterSameRead = reduceActivityAuthority(afterLateOlderResult, {
      type: 'job-read-succeeded',
      job: attempted,
    });
    const afterSameList = reduceActivityAuthority(
      reduceActivityAuthority(afterSameRead, { type: 'list-request-started', requestId: 1 }),
      { type: 'list-request-succeeded', requestId: 1, jobs: [attempted] },
    );

    expect(afterLateOlderResult).toBe(suspended);
    expect(getActivityReceiptAuthority(afterSameRead, attempted)).toBe('command-accepted');
    expect(getActivityReceiptAuthority(afterSameList, attempted)).toBe('command-accepted');
    expect(isActivityReceiptAuthoritative(afterSameList, attempted)).toBe(false);
  });

  it('keeps ambiguous command outcomes suspended until a different durable version arrives', () => {
    const job = makeJob('waiting_2fa', 'job-command', '2026-01-01T00:00:01.000Z', 1);
    const current = reduceActivityAuthority(createInitialActivityAuthorityState(), {
      type: 'job-read-succeeded',
      job,
    });
    const ambiguous = reduceActivityAuthority(current, {
      type: 'job-command-ambiguous',
      job,
    });

    expect(getActivityReceiptAuthority(ambiguous, job)).toBe('command-outcome-unknown');
    expect(isActivityReceiptAuthoritative(ambiguous, job)).toBe(false);
    expect(getActivityReceiptDisabledReason(ambiguous, job)).toContain('may have reached SideLink, so it is not sent again');

    const advanced = makeJob('running', job.id, '2026-01-01T00:00:02.000Z', 2);
    const confirmed = reduceActivityAuthority(ambiguous, {
      type: 'job-read-succeeded',
      job: advanced,
    });
    expect(getActivityReceiptAuthority(confirmed, advanced)).toBe('current');
    expect(isActivityReceiptAuthoritative(confirmed, advanced)).toBe(true);
  });

  it('does not release a newer command suspension for delayed older durable reads', () => {
    const attempted = makeJob('waiting_2fa', 'job-command', '2026-01-01T00:00:02.000Z', 2);
    const older = makeJob('running', attempted.id, '2026-01-01T00:00:01.000Z', 1);
    const advanced = makeJob('running', attempted.id, '2026-01-01T00:00:03.000Z', 3);
    const current = reduceActivityAuthority(createInitialActivityAuthorityState(), {
      type: 'job-read-succeeded',
      job: attempted,
    });
    const suspended = reduceActivityAuthority(current, {
      type: 'job-command-ambiguous',
      job: attempted,
    });
    const afterOlderRead = reduceActivityAuthority(suspended, {
      type: 'job-read-succeeded',
      job: older,
    });
    const afterOlderList = reduceActivityAuthority(
      reduceActivityAuthority(afterOlderRead, { type: 'list-request-started', requestId: 1 }),
      { type: 'list-request-succeeded', requestId: 1, jobs: [older] },
    );
    const afterSameList = reduceActivityAuthority(
      reduceActivityAuthority(afterOlderList, { type: 'list-request-started', requestId: 2 }),
      { type: 'list-request-succeeded', requestId: 2, jobs: [attempted] },
    );

    expect(getActivityReceiptAuthority(afterOlderRead, attempted)).toBe('command-outcome-unknown');
    expect(getActivityReceiptAuthority(afterOlderList, attempted)).toBe('command-outcome-unknown');
    expect(getActivityReceiptAuthority(afterSameList, attempted)).toBe('command-outcome-unknown');

    const afterAdvancedRead = reduceActivityAuthority(afterSameList, {
      type: 'job-read-succeeded',
      job: advanced,
    });
    expect(getActivityReceiptAuthority(afterAdvancedRead, advanced)).toBe('current');
  });

  it('still records command suspension after a delayed older list loses reconciliation', () => {
    const attempted = makeJob('waiting_2fa', 'job-command', '2026-01-01T00:00:02.000Z', 2);
    const older = makeJob('running', attempted.id, '2026-01-01T00:00:01.000Z', 1);
    const exact = reduceActivityAuthority(createInitialActivityAuthorityState(), {
      type: 'job-read-succeeded',
      job: attempted,
    });
    const afterOlderList = reduceActivityAuthority(
      reduceActivityAuthority(exact, { type: 'list-request-started', requestId: 1 }),
      { type: 'list-request-succeeded', requestId: 1, jobs: [older] },
    );
    const suspended = reduceActivityAuthority(afterOlderList, {
      type: 'job-command-accepted',
      job: attempted,
    });

    expect(getActivityReceiptAuthority(afterOlderList, attempted)).toBe('current');
    expect(getActivityReceiptAuthority(suspended, attempted)).toBe('command-accepted');
    expect(isActivityReceiptAuthoritative(suspended, attempted)).toBe(false);
  });

  it('classifies version conflicts, definitive client rejection, and ambiguous transport or server failure', () => {
    expect(getActivityCommandFailureDisposition(Object.assign(new Error('stale'), {
      status: 409,
      data: { ok: false, code: 'JOB_VERSION_MISMATCH' },
    }))).toBe('version-mismatch');
    expect(getActivityCommandFailureDisposition(Object.assign(new Error('invalid code'), {
      status: 400,
    }))).toBe('definitive-rejection');
    // Too many codes in a minute. Nothing was done with it, so it can be typed again.
    expect(getActivityCommandFailureDisposition(Object.assign(new Error('Wait a minute.'), {
      status: 429,
    }))).toBe('definitive-rejection');
    expect(getActivityCommandFailureDisposition(Object.assign(new Error('server failed'), {
      status: 503,
    }))).toBe('ambiguous');
    expect(getActivityCommandFailureDisposition(Object.assign(new Error('request timed out'), {
      status: 408,
    }))).toBe('ambiguous');
    expect(getActivityCommandFailureDisposition(new TypeError('Failed to fetch'))).toBe('ambiguous');
  });

  it('revokes only the stale exact fingerprint after a server version conflict', () => {
    const stale = makeJob('waiting_2fa', 'job-versioned', '2026-01-01T00:00:01.000Z', 1);
    const current = reduceActivityAuthority(createInitialActivityAuthorityState(), {
      type: 'job-read-succeeded',
      job: stale,
    });
    const revoked = reduceActivityAuthority(current, {
      type: 'job-command-version-mismatch',
      job: stale,
    });
    expect(isActivityReceiptAuthoritative(revoked, stale)).toBe(false);
    expect(getActivityReceiptAuthority(revoked, stale)).toBe('command-version-stale');

    const afterSameRead = reduceActivityAuthority(revoked, {
      type: 'job-read-succeeded',
      job: stale,
    });
    const afterSameList = reduceActivityAuthority(
      reduceActivityAuthority(afterSameRead, { type: 'list-request-started', requestId: 1 }),
      { type: 'list-request-succeeded', requestId: 1, jobs: [stale] },
    );
    expect(getActivityReceiptAuthority(afterSameRead, stale)).toBe('command-version-stale');
    expect(getActivityReceiptAuthority(afterSameList, stale)).toBe('command-version-stale');

    const newer = makeJob('running', stale.id, '2026-01-01T00:00:02.000Z', 2);
    const refreshed = reduceActivityAuthority(afterSameList, {
      type: 'job-read-succeeded',
      job: newer,
    });
    expect(getActivityReceiptAuthority(refreshed, newer)).toBe('current');
    const advanced = reduceActivityAuthority(current, { type: 'job-read-succeeded', job: newer });
    const lateConflict = reduceActivityAuthority(advanced, {
      type: 'job-command-version-mismatch',
      job: stale,
    });
    expect(lateConflict).toBe(advanced);
    expect(isActivityReceiptAuthoritative(lateConflict, newer)).toBe(true);
  });

  it('prunes exact and suspended authority outside the bounded receipt set', () => {
    const retained = makeJob('running', 'job-retained');
    const removed = makeJob('waiting_2fa', 'job-removed');
    let authority = reduceActivityAuthority(createInitialActivityAuthorityState(), {
      type: 'job-read-succeeded',
      job: retained,
    });
    authority = reduceActivityAuthority(authority, { type: 'job-read-succeeded', job: removed });
    authority = reduceActivityAuthority(authority, { type: 'job-command-ambiguous', job: removed });
    authority = reduceActivityAuthority(authority, {
      type: 'receipts-pruned',
      retainedJobIds: new Set([retained.id]),
    });

    expect(authority.authoritativeJobVersions.has(retained.id)).toBe(true);
    expect(authority.authoritativeJobVersions.has(removed.id)).toBe(false);
    expect(authority.ambiguousJobVersions.has(removed.id)).toBe(false);
    expect(authority.staleJobVersions.has(removed.id)).toBe(false);
  });

  it('prunes command and dismissed state to retained receipt ids', () => {
    const retainedIds = new Set(['job-retained']);
    expect([...retainActivityMapByJobId(new Map([
      ['job-retained', 'current'],
      ['job-removed', 'stale'],
    ]), retainedIds)]).toEqual([['job-retained', 'current']]);
    expect([...retainActivitySetByJobId(
      new Set(['job-retained', 'job-removed']),
      retainedIds,
    )]).toEqual(['job-retained']);
  });

  it('releases a command lock only for a provably newer durable read, never SSE', () => {
    const attempted = makeJob('waiting_2fa', 'job-a', '2026-01-01T00:00:02.000Z', 2);
    const older = makeJob('running', attempted.id, '2026-01-01T00:00:01.000Z', 1);
    const advanced = makeJob('running', attempted.id, '2026-01-01T00:00:03.000Z', 3);

    expect(shouldReleaseActivityCommandLock(attempted, advanced, 'event')).toBe(false);
    expect(shouldReleaseActivityCommandLock(attempted, older, 'durable')).toBe(false);
    expect(shouldReleaseActivityCommandLock(attempted, attempted, 'durable')).toBe(false);
    expect(shouldReleaseActivityCommandLock(attempted, advanced, 'durable')).toBe(true);
  });
});
