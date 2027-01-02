import { useState, useEffect, useCallback, useMemo, useReducer, useRef } from 'react';
import { api } from '../lib/api';
import { useSSE } from '../hooks/useSSE';
import { usePageRefresh } from '../hooks/usePageRefresh';
import { useToast } from '../components/Toast';
import { useInstallModal } from '../components/InstallModal';
import { PageLoader } from '../components/Shared';
import { useLoad, valueOf } from '../lib/loads';
import { jobLog, keepJobLogs, lists } from '../lib/lists';
import { RenewalRepairDialog } from '../components/RenewalRepairDialog';
import { ActivityView } from '../features/activity/ActivityView';
import {
  buildActivityModel,
  createInitialActivityAuthorityState,
  doesDurableReadConfirmTerminalReceipt,
  getActivityCommandFailureDisposition,
  getActivityJobFingerprint,
  getActivityPollJobIds,
  getActivityReceiptDisabledReason,
  isActivityReceiptAuthoritative,
  isActivityTwoFactorCodeReady,
  reduceActivityAuthority,
  retainBoundedActivityJobs,
  retainActivityMapByJobId,
  retainActivitySetByJobId,
} from '../features/activity/activity-model';
import { getRetryInstallPreselection } from '../lib/install-selection';
import type { InstallJob, JobLogEntry } from '../../../shared/types';
import { isInstallJobInFlight, isInstallJobTerminal } from '../../../shared/job-lifecycle';
import {
  getInstallJobPresentation,
  getRefreshReceiptPresentation,
  pollInstallJobToTerminal,
  reconcileInstallJobSnapshot,
  selectInstallJobUpdate,
  upsertInstallJobUpdate,
} from '../lib/job-observer';

const NO_JOBS: InstallJob[] = [];
const jobsNow = () => valueOf(lists.jobs.get(), NO_JOBS);

export default function InstallPage() {
  const load = useLoad(lists.jobs);
  const jobs = valueOf(load, NO_JOBS);
  /** Tasks that were heard of before the list was here. */
  const earlyJobsRef = useRef(NO_JOBS);
  const [activityAuthority, dispatchActivityAuthority] = useReducer(
    reduceActivityAuthority,
    undefined,
    createInitialActivityAuthorityState,
  );
  const { toast } = useToast();
  const { openInstall } = useInstallModal();
  const [repairAppId, setRepairAppId] = useState<string | null>(null);
  const updateSequenceRef = useRef(0);
  const jobUpdateSequenceRef = useRef(new Map<string, number>());
  const listRequestSequenceRef = useRef(0);
  const commandFingerprintsRef = useRef(new Map<string, string>());
  const [pendingTerminalConfirmationIds, setPendingTerminalConfirmationIds] = useState<Set<string>>(
    () => new Set(),
  );
  const pendingTerminalConfirmationIdsRef = useRef(new Set<string>());

  const applyJobUpdate = useCallback((job: InstallJob) => {
    updateSequenceRef.current += 1;
    jobUpdateSequenceRef.current.set(job.id, updateSequenceRef.current);
    if (lists.jobs.get().state === 'loaded') lists.jobs.change((current) => retainBoundedActivityJobs(upsertInstallJobUpdate(current, job)));
    else earlyJobsRef.current = upsertInstallJobUpdate(earlyJobsRef.current, job);
  }, []);

  const reload = useCallback(async () => {
    const requestId = ++listRequestSequenceRef.current;
    const requestSequence = updateSequenceRef.current;
    dispatchActivityAuthority({ type: 'list-request-started', requestId });
    let answer: InstallJob[] | null = null;
    await lists.jobs.read((nextJobs, before = earlyJobsRef.current) => {
      answer = nextJobs;
      const changedWhileLoading = new Set(before
        .filter((job) => (jobUpdateSequenceRef.current.get(job.id) ?? 0) > requestSequence)
        .map((job) => job.id));
      return retainBoundedActivityJobs(reconcileInstallJobSnapshot(before, nextJobs, changedWhileLoading));
    });
    dispatchActivityAuthority(answer
      ? { type: 'list-request-succeeded', requestId, jobs: answer }
      : { type: 'list-request-failed', requestId });
  }, []);

  // A failure can be settled on another page or on the phone. The job says nothing of it then.
  const reloadTimerRef = useRef<number | null>(null);
  const scheduleReload = useCallback(() => {
    if (reloadTimerRef.current !== null) window.clearTimeout(reloadTimerRef.current);
    reloadTimerRef.current = window.setTimeout(() => { reloadTimerRef.current = null; void reload(); }, 360);
  }, [reload]);
  useEffect(() => () => { if (reloadTimerRef.current !== null) window.clearTimeout(reloadTimerRef.current); }, []);

  usePageRefresh(reload, { minIntervalMs: 8_000, revalidateOnFocus: false });

  // Only for what the devices are called.
  useEffect(() => { void lists.devices.read(); void lists.apps.read(); }, []);

  useEffect(() => {
    for (const job of jobs) {
      if (isInstallJobInFlight(job.status)) void jobLog(job.id).ensure();
    }
  }, [jobs]);

  const sseState = useSSE({
    'account-update': scheduleReload,
    'app-update': scheduleReload,
    'job-update': (data) => {
      const job = data as InstallJob;
      const rendered = jobsNow().find((candidate) => candidate.id === job.id);
      const accepted = selectInstallJobUpdate(rendered, job);
      if (accepted !== rendered && isInstallJobTerminal(accepted.status)) {
        const next = new Set(pendingTerminalConfirmationIdsRef.current).add(job.id);
        pendingTerminalConfirmationIdsRef.current = next;
        setPendingTerminalConfirmationIds(next);
      }
      applyJobUpdate(job);
    },
    'job-log': (data) => {
      const entry = data as JobLogEntry;
      if (entry?.jobId && jobsNow().some((job) => job.id === entry.jobId)) jobLog(entry.jobId).add(entry);
    },
  });

  const applyAuthoritativeJobUpdate = useCallback((job: InstallJob) => {
    dispatchActivityAuthority({ type: 'job-read-succeeded', job });
    const rendered = jobsNow().find((candidate) => candidate.id === job.id);
    applyJobUpdate(job);
    if (
      rendered
      && pendingTerminalConfirmationIdsRef.current.has(job.id)
      && doesDurableReadConfirmTerminalReceipt(rendered, job)
    ) {
      const next = new Set(pendingTerminalConfirmationIdsRef.current);
      next.delete(job.id);
      pendingTerminalConfirmationIdsRef.current = next;
      setPendingTerminalConfirmationIds(next);
    }
  }, [applyJobUpdate]);

  const previousSseStateRef = useRef<typeof sseState | null>(null);

  useEffect(() => {
    const transitionedToConnected = sseState === 'connected'
      && previousSseStateRef.current !== 'connected';
    previousSseStateRef.current = sseState;
    if (!transitionedToConnected) return;

    void reload();
    for (const job of jobs) {
      if (isInstallJobInFlight(job.status)) {
        void jobLog(job.id).read();
      }
    }
  }, [jobs, reload, sseState]);

  const pollJobIdsKey = getActivityPollJobIds(jobs, pendingTerminalConfirmationIds).join('|');

  useEffect(() => {
    if (!pollJobIdsKey) return;

    const controller = new AbortController();
    for (const jobId of pollJobIdsKey.split('|')) {
      void pollInstallJobToTerminal({
        getJob: async (signal) => {
          const response = await api.getJob(jobId, { signal });
          return response.data ?? null;
        },
        onUpdate: applyAuthoritativeJobUpdate,
        isComplete: (job) => {
          if (!pendingTerminalConfirmationIdsRef.current.has(jobId)) {
            return isInstallJobTerminal(job.status);
          }
          const rendered = jobsNow().find((candidate) => candidate.id === jobId);
          return rendered ? doesDurableReadConfirmTerminalReceipt(rendered, job) : false;
        },
        signal: controller.signal,
        intervalMs: 1_500,
      });
    }

    return () => controller.abort();
  }, [applyAuthoritativeJobUpdate, pollJobIdsKey]);

  const [dismissedJobIds, setDismissedJobIds] = useState<Set<string>>(() => {
    try {
      const raw = localStorage.getItem('sl:dismissed-completed-jobs');
      return raw ? new Set(JSON.parse(raw) as string[]) : new Set<string>();
    } catch { return new Set<string>(); }
  });
  const [retryingJobIds, setRetryingJobIds] = useState<Set<string>>(() => new Set());
  const boundedJobIds = useMemo(() => new Set(jobs.map((job) => job.id)), [jobs]);

  useEffect(() => {
    if (load.state !== 'loaded') return;

    keepJobLogs(boundedJobIds);
    const retainedTerminalConfirmations = new Set(retainActivitySetByJobId(
      pendingTerminalConfirmationIdsRef.current,
      boundedJobIds,
    ));
    pendingTerminalConfirmationIdsRef.current = retainedTerminalConfirmations;
    setPendingTerminalConfirmationIds(retainedTerminalConfirmations);
    setRetryingJobIds((current) => retainActivitySetByJobId(current, boundedJobIds) as Set<string>);
    commandFingerprintsRef.current = new Map(retainActivityMapByJobId(
      commandFingerprintsRef.current,
      boundedJobIds,
    ));
    jobUpdateSequenceRef.current = new Map(retainActivityMapByJobId(
      jobUpdateSequenceRef.current,
      boundedJobIds,
    ));
    dispatchActivityAuthority({ type: 'receipts-pruned', retainedJobIds: boundedJobIds });
    setDismissedJobIds((current) => {
      const retained = retainActivitySetByJobId(current, boundedJobIds) as Set<string>;
      if (retained === current) return current;
      try {
        localStorage.setItem('sl:dismissed-completed-jobs', JSON.stringify([...retained]));
      } catch {}
      return retained;
    });
  }, [boundedJobIds, load.state]);

  const model = useMemo(
    () => buildActivityModel(jobs, dismissedJobIds),
    [dismissedJobIds, jobs],
  );

  const hideSuccessfulReceipts = () => {
    const ids = new Set(dismissedJobIds);
    for (const job of model.successfulJobs) ids.add(job.id);
    setDismissedJobIds(ids);
    try { localStorage.setItem('sl:dismissed-completed-jobs', JSON.stringify([...ids])); } catch {}
  };

  const hasCurrentReceiptAuthority = useCallback((job: InstallJob): boolean => {
    if (isActivityReceiptAuthoritative(activityAuthority, job)) return true;
    toast(
      'info',
      getActivityReceiptDisabledReason(activityAuthority, job)
        ?? 'The buttons work again after the next check that succeeds.',
    );
    return false;
  }, [activityAuthority, toast]);

  const beginReceiptCommand = useCallback((job: InstallJob): boolean => {
    const fingerprint = getActivityJobFingerprint(job);
    const pendingFingerprint = commandFingerprintsRef.current.get(job.id);
    if (pendingFingerprint === fingerprint) {
      toast('info', 'SideLink is still working on your last request. The buttons come back when this task changes.');
      return false;
    }
    if (pendingFingerprint !== undefined) commandFingerprintsRef.current.delete(job.id);
    if (!hasCurrentReceiptAuthority(job)) return false;
    commandFingerprintsRef.current.set(job.id, fingerprint);
    return true;
  }, [hasCurrentReceiptAuthority, toast]);

  const releaseFailedReceiptCommand = useCallback((job: InstallJob) => {
    const fingerprint = getActivityJobFingerprint(job);
    if (commandFingerprintsRef.current.get(job.id) !== fingerprint) return;
    commandFingerprintsRef.current.delete(job.id);
  }, []);

  const handleReceiptCommandFailure = useCallback((
    job: InstallJob,
    error: unknown,
    fallback: string,
  ) => {
    const disposition = getActivityCommandFailureDisposition(error);
    if (disposition === 'ambiguous') {
      dispatchActivityAuthority({ type: 'job-command-ambiguous', job });
      toast('warning', 'Your request may have reached SideLink, but no answer came back. It is not sent again while SideLink checks.');
    } else {
      releaseFailedReceiptCommand(job);
      if (disposition === 'version-mismatch') {
        dispatchActivityAuthority({ type: 'job-command-version-mismatch', job });
        toast('warning', 'This task changed before your request arrived, so nothing was done. SideLink is loading where it is now.');
      } else {
        toast('error', (error as Error)?.message ?? fallback);
      }
    }
    void reload();
  }, [releaseFailedReceiptCommand, reload, toast]);

  const retryJob = useCallback(async (job: InstallJob) => {
    if (!hasCurrentReceiptAuthority(job)) return;
    const operation = job.operation ?? 'install';
    const presentation = getInstallJobPresentation(job);
    if (operation === 'install') {
      if (!job.ipaId) {
        toast('error', 'SideLink cannot retry this, because the app file is gone. Upload it again');
        return;
      }
      openInstall(getRetryInstallPreselection(job));
      return;
    }

    if (!job.installedAppId) {
      toast('error', 'SideLink cannot retry this, because the app is no longer in Apps');
      return;
    }

    if (operation === 'repair') {
      setRepairAppId(job.installedAppId);
      return;
    }

    setRetryingJobIds((current) => new Set(current).add(job.id));
    try {
      if (operation === 'refresh') {
        const response = await api.triggerRefresh(job.installedAppId, { renewEarly: job.renewEarly });
        if (response.data?.job) applyJobUpdate(response.data.job);
        if (response.data) {
          const receiptPresentation = getRefreshReceiptPresentation(response.data);
          toast(receiptPresentation.level, receiptPresentation.message);
        }
      } else {
        const response = await api.reactivateInstalledApp(job.installedAppId);
        if (response.data) applyJobUpdate(response.data);
        toast('info', presentation.queuedToast);
      }
      void reload();
    } catch (error: unknown) {
      toast('error', (error as Error)?.message ?? `The ${presentation.noun.toLowerCase()} did not start again`);
    } finally {
      setRetryingJobIds((current) => {
        const next = new Set(current);
        next.delete(job.id);
        return next;
      });
    }
  }, [applyJobUpdate, hasCurrentReceiptAuthority, openInstall, reload, toast]);

  const cancelJob = useCallback(async (job: InstallJob) => {
    if (!beginReceiptCommand(job)) return;
    try {
      await api.cancelJob(job.id, job.revision, job.updatedAt);
      dispatchActivityAuthority({ type: 'job-command-accepted', job });
      toast('info', 'SideLink was asked to cancel this');
      void reload();
    } catch (error: unknown) {
      handleReceiptCommandFailure(job, error, 'This was not cancelled');
    }
  }, [beginReceiptCommand, handleReceiptCommandFailure, reload, toast]);

  const submitJobTwoFactor = useCallback(async (job: InstallJob, code: string, requestId: string | undefined) => {
    if (!isActivityTwoFactorCodeReady(code)) return false;
    if (!beginReceiptCommand(job)) return false;
    try {
      await api.submitJob2FA(job.id, code, requestId, job.revision, job.updatedAt);
      dispatchActivityAuthority({ type: 'job-command-accepted', job });
      toast('info', 'Apple is checking the code');
      void reload();
      return true;
    } catch (error: unknown) {
      handleReceiptCommandFailure(job, error, 'The code was not accepted');
      return false;
    }
  }, [beginReceiptCommand, handleReceiptCommandFailure, reload, toast]);

  if (load.state === 'loading') return <PageLoader message="Loading..." />;

  return (
    <>
    {repairAppId && <RenewalRepairDialog appId={repairAppId} onClose={() => setRepairAppId(null)}
      onAccepted={job => { applyJobUpdate(job); toast('info', getInstallJobPresentation(job).queuedToast); void reload(); }} />}
    <ActivityView
      model={model}
      authority={activityAuthority}
      isUnknown={load.state === 'failed'}
      onReload={() => reload()}
      sseState={sseState}
      retryingJobIds={retryingJobIds}
      onInstall={() => openInstall()}
      onHideSuccessfulReceipts={hideSuccessfulReceipts}
      onRetry={retryJob}
      onCancel={cancelJob}
      onSubmitTwoFactor={submitJobTwoFactor}
    />
    </>
  );
}
