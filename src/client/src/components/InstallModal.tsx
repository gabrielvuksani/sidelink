import { useState, useEffect, useCallback, createContext, useContext, useId, useRef } from 'react';
import type { ReactNode } from 'react';
import { api } from '../lib/api';
import { Link } from 'react-router-dom';
import { getErrorMessage } from '../lib/errors';
import {
  installToShow,
  pollInstallJobToTerminal,
  selectInstallJobUpdate,
  summarizeInstallBatch,
} from '../lib/job-observer';
import { choose, isChoiceComplete, keepDevices, receiveList, startChoice, type InstallGroup, type InstallPreselection } from '../lib/install-selection';
import { hideUnanswered, sendInstall, unansweredInstalls, type Install, type InstallNames, type UnansweredInstall } from '../lib/install-requests';
import { jobLog, lists } from '../lib/lists';
import { useLoad, valueOf } from '../lib/loads';
import { sentence } from '../lib/plain-words';
import { useStore } from '../lib/store';
import { useToast } from './Toast';
import { AppleCodeField } from './AppleCodeField';
import { useAppleCodeRequest } from '../hooks/useAppleCodeRequest';
import { useSSE } from '../hooks/useSSE';
import { FormError } from './ErrorBox';
import { InstallLog } from './InstallLog';
import { AccountChoice, AppChoice, DeviceChoice, NewAppIds, signedIn } from './InstallChoices';
import { LoadErrors } from './LoadedList';
import { ModalWindow } from './ModalWindow';
import { StatusBadge, StepIcon } from './Shared';
import type { InstallJob, JobLogEntry, PipelineStep } from '../../../shared/types';
import { STORAGE_KEYS, stepLabel } from '../../../shared/constants';
import { isInstallJobTerminal } from '../../../shared/job-lifecycle';
import {
  doesDurableReadConfirmTerminalReceipt,
  getActivityCommandFailureDisposition,
  getActivityJobFingerprint,
  getActivityPollJobIds,
  isActivityTwoFactorCodeReady,
  shouldReleaseActivityCommandLock,
} from '../features/activity/activity-model';

const INSTALLER_REFRESH_MS = 5000;
/** What an install needs to be known. */
const INVENTORY = [lists.accounts, lists.appFiles, lists.devices, lists.appIds];

type InstallEnqueueError = {
  deviceUdid: string;
  message: string;
  /** It may have started, only the answer is missing. */
  isUnclear: boolean;
};

type InstallBatch = {
  id: number;
  targetCount: number;
  submissionsComplete: boolean;
  enqueueErrors: InstallEnqueueError[];
  /** It asks again for one from before, which is not what is chosen in the window. */
  isFromBefore: boolean;
};

type TwoFACommandBlock = {
  fingerprint: string;
  reason: 'accepted' | 'outcome-unknown' | 'stale';
};

type TwoFACommandRequest = {
  id: number;
  jobId: string;
  fingerprint: string;
};


function rememberedDevice(): string {
  try { return localStorage.getItem(STORAGE_KEYS.lastInstallDeviceUdid) ?? ''; } catch { return ''; }
}

// ── Context for opening the install modal from anywhere ──────────────

interface InstallModalCtx {
  openInstall: (preselect?: InstallPreselection) => void;
}

const InstallModalContext = createContext<InstallModalCtx>({ openInstall: () => {} });

export function useInstallModal() {
  return useContext(InstallModalContext);
}

export function InstallModalProvider({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [preselect, setPreselect] = useState<InstallPreselection>({});

  const openInstall = useCallback((pre?: InstallPreselection) => {
    setPreselect(pre ?? {});
    setOpen(true);
  }, []);

  return (
    <InstallModalContext value={{ openInstall }}>
      {children}
      {open && (
        <InstallModal
          preselect={preselect}
          onClose={() => setOpen(false)}
        />
      )}
    </InstallModalContext>
  );
}

// ── The modal itself ─────────────────────────────────────────────────

export function InstallModal({
  preselect,
  onClose,
}: {
  preselect: InstallPreselection;
  onClose: () => void;
}) {
  const accountsLoad = useLoad(lists.accounts);
  const appFiles = useLoad(lists.appFiles);
  const devicesLoad = useLoad(lists.devices);
  const appIdsLoad = useLoad(lists.appIds);
  // For looking things up. An empty list or a number asks the load itself.
  const accounts = signedIn(valueOf(accountsLoad, []));
  const ipas = valueOf(appFiles, []);
  const devices = valueOf(devicesLoad, null)?.found ?? [];
  const [refreshingInventory, setRefreshingInventory] = useState(false);

  const [savedChoice, setChoice] = useState(() => startChoice(preselect));
  let choice = savedChoice;
  if (appFiles.state === 'loaded') choice = receiveList(choice, 'app', ipas.map((ipa) => ({ id: ipa.id, name: ipa.bundleName ?? ipa.originalName })));
  if (accountsLoad.state === 'loaded') choice = receiveList(choice, 'account', accounts.map((account) => ({ id: account.id, name: account.appleId })));
  if (devicesLoad.state === 'loaded') {
    choice = receiveList(choice, 'device', devices.map((device) => ({ id: device.udid, name: device.name || 'iOS device' })), rememberedDevice());
  }
  // Before anything is drawn, so Install never goes by a list that is no longer true.
  if (choice !== savedChoice) setChoice(choice);
  const [selectedIpa = ''] = choice.app.ids;
  const [selectedAccount = ''] = choice.account.ids;
  const deviceUdids = choice.device.ids;
  const chooseIn = (group: InstallGroup) => (ids: string[]) => setChoice((now) => choose(now, group, ids));

  const [includeExtensions, setIncludeExtensions] = useState(preselect.includeExtensions ?? false);
  const [deviceCapabilities, setDeviceCapabilities] = useState<{ hasLiveContainer: boolean; liveContainerBundleId: string | null; totalAppsInstalled: number } | null>(null);
  const [installing, setInstalling] = useState(false);
  const [activeJob, setActiveJob] = useState<InstallJob | null>(null);
  const activeJobRef = useRef<InstallJob | null>(null);
  useEffect(() => { activeJobRef.current = activeJob; }, [activeJob]);
  const [trackedJobs, setTrackedJobs] = useState<InstallJob[]>([]);
  const trackedJobsRef = useRef(new Map<string, InstallJob>());
  const [pendingTerminalConfirmationIds, setPendingTerminalConfirmationIds] = useState<Set<string>>(
    () => new Set(),
  );
  const pendingTerminalConfirmationIdsRef = useRef(new Set<string>());
  const [installBatch, setInstallBatch] = useState<InstallBatch | null>(null);
  const currentBatchIdRef = useRef(0);
  const unanswered = useStore(unansweredInstalls).filter(({ install, isHidden }) => install && !isHidden);
  const terminalNotifiedBatchIdsRef = useRef(new Set<number>());
  const [notStarted, setNotStarted] = useState<InstallEnqueueError | null>(null);
  /** A code is for one install. Another one that is shown never gets it. */
  const [typedCode, setTypedCode] = useState({ jobId: '', code: '' });
  const twoFACode = typedCode.jobId === activeJob?.id ? typedCode.code : '';
  const setTwoFACode = (code: string) => setTypedCode({ jobId: activeJob?.id ?? '', code });
  const [submitting2FA, setSubmitting2FA] = useState(false);
  const [isSendingCode, setSendingCode] = useState(false);
  const [codeRequest, setCodeRequest] = useAppleCodeRequest(activeJob);
  const [twoFACommandBlocks, setTwoFACommandBlocks] = useState<ReadonlyMap<string, TwoFACommandBlock>>(
    () => new Map(),
  );
  const twoFACommandAttemptsRef = useRef(new Map<string, InstallJob>());
  const twoFACommandRequestSequenceRef = useRef(0);
  const activeTwoFACommandRequestRef = useRef<TwoFACommandRequest | null>(null);
  const { toast } = useToast();
  const titleId = useId();
  const inventoryRefreshTimerRef = useRef<number | null>(null);
  const batchSummary = installBatch
    ? summarizeInstallBatch({
        targetCount: installBatch.targetCount,
        jobs: trackedJobs,
        enqueueFailureCount: installBatch.enqueueErrors.length,
        submissionsComplete: installBatch.submissionsComplete,
        unconfirmedTerminalJobIds: pendingTerminalConfirmationIds,
      })
    : null;
  const canClose = !installing && (!installBatch || batchSummary?.settled === true);

  const reloadInventory = useCallback(async (options?: { silent?: boolean }) => {
    if (!options?.silent) setRefreshingInventory(true);
    await Promise.all(INVENTORY.map((load) => load.read()));
    setRefreshingInventory(false);
  }, []);

  const scheduleInventoryReload = useCallback(() => {
    if (inventoryRefreshTimerRef.current !== null) {
      window.clearTimeout(inventoryRefreshTimerRef.current);
    }
    inventoryRefreshTimerRef.current = window.setTimeout(() => {
      inventoryRefreshTimerRef.current = null;
      void reloadInventory({ silent: true });
    }, 220);
  }, [reloadInventory]);

  const confirmDurableTwoFACommandVersion = useCallback((job: InstallJob) => {
    const attempted = twoFACommandAttemptsRef.current.get(job.id);
    if (!attempted || !shouldReleaseActivityCommandLock(attempted, job, 'durable')) return;

    const fingerprint = getActivityJobFingerprint(attempted);
    twoFACommandAttemptsRef.current.delete(job.id);
    setTwoFACommandBlocks((current) => {
      if (current.get(job.id)?.fingerprint !== fingerprint) return current;
      const next = new Map(current);
      next.delete(job.id);
      return next;
    });

    const activeRequest = activeTwoFACommandRequestRef.current;
    if (activeRequest?.jobId === job.id && activeRequest.fingerprint === fingerprint) {
      activeTwoFACommandRequestRef.current = null;
      setSubmitting2FA(false);
    }
  }, []);

  const upsertTrackedJob = useCallback((
    job: InstallJob,
    acceptNew: boolean,
    source: 'event' | 'durable',
  ) => {
    if (source === 'durable') confirmDurableTwoFACommandVersion(job);
    const previousJobs = trackedJobsRef.current;
    if (!acceptNew && !previousJobs.has(job.id)) return;

    const previousJob = previousJobs.get(job.id);
    const acceptedJob = selectInstallJobUpdate(previousJob, job);
    if (acceptedJob === previousJob) return;

    const nextJobs = new Map(previousJobs);
    nextJobs.set(job.id, acceptedJob);
    trackedJobsRef.current = nextJobs;
    const jobs = Array.from(nextJobs.values());
    setTrackedJobs(jobs);

    const current = activeJobRef.current;
    const currentUpdated = current ? (nextJobs.get(current.id) ?? current) : null;
    const nextActive = installToShow(currentUpdated, jobs, acceptedJob);

    activeJobRef.current = nextActive;
    setActiveJob(nextActive);
  }, [confirmDurableTwoFACommandVersion]);

  const applyEventJobUpdate = useCallback((job: InstallJob) => {
    const previous = trackedJobsRef.current.get(job.id);
    const accepted = selectInstallJobUpdate(previous, job);
    if (accepted !== previous && isInstallJobTerminal(accepted.status)) {
      const next = new Set(pendingTerminalConfirmationIdsRef.current).add(job.id);
      pendingTerminalConfirmationIdsRef.current = next;
      setPendingTerminalConfirmationIds(next);
    }
    upsertTrackedJob(job, false, 'event');
  }, [upsertTrackedJob]);

  const applyDurableJobUpdate = useCallback((job: InstallJob) => {
    const rendered = trackedJobsRef.current.get(job.id);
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
    upsertTrackedJob(job, false, 'durable');
  }, [upsertTrackedJob]);

  const registerAcceptedJob = useCallback((job: InstallJob) => {
    upsertTrackedJob(job, true, 'durable');
  }, [upsertTrackedJob]);

  useEffect(() => {
    void reloadInventory({ silent: true });
  }, [reloadInventory]);

  const onlyDevice = deviceUdids.length === 1 ? deviceUdids[0] : null;
  useEffect(() => {
    try { if (onlyDevice) localStorage.setItem(STORAGE_KEYS.lastInstallDeviceUdid, onlyDevice); } catch {}
  }, [onlyDevice]);

  // Fetch device capabilities when a single device is selected
  useEffect(() => {
    setDeviceCapabilities(null);
    if (!onlyDevice) return;
    let cancelled = false;
    api.getDeviceCapabilities(onlyDevice)
      .then((res) => {
        if (!cancelled && res.data) setDeviceCapabilities(res.data);
      })
      .catch(() => {
        if (!cancelled) setDeviceCapabilities(null);
      });
    return () => { cancelled = true; };
  }, [onlyDevice]);

  useEffect(() => {
    const interval = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void reloadInventory({ silent: true });
      }
    }, INSTALLER_REFRESH_MS);

    const onFocus = () => { void reloadInventory({ silent: true }); };
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        void reloadInventory({ silent: true });
      }
    };

    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisible);

    return () => {
      window.clearInterval(interval);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [reloadInventory]);

  useEffect(() => () => {
    if (inventoryRefreshTimerRef.current !== null) {
      window.clearTimeout(inventoryRefreshTimerRef.current);
    }
  }, []);

  // SSE accelerates every accepted job in the current batch. Durable polling
  // below remains authoritative when an event arrives before its receipt or a
  // reconnect drops an update.
  useSSE({
    'device-update': scheduleInventoryReload,
    'app-update': scheduleInventoryReload,
    'account-update': scheduleInventoryReload,
    'job-update': (data) => {
      const job = data as InstallJob;
      if (job?.id && trackedJobsRef.current.has(job.id)) {
        applyEventJobUpdate(job);
      }
    },
    'job-log': (data) => {
      const entry = data as JobLogEntry;
      if (entry?.jobId && trackedJobsRef.current.has(entry.jobId)) jobLog(entry.jobId).add(entry);
    },
  });

  const inFlightJobKey = getActivityPollJobIds(
    trackedJobs,
    pendingTerminalConfirmationIds,
  ).join('\0');

  useEffect(() => {
    if (!inFlightJobKey) return;

    const controller = new AbortController();
    for (const jobId of inFlightJobKey.split('\0')) {
      void pollInstallJobToTerminal({
        signal: controller.signal,
        getJob: async (signal) => {
          const response = await api.getJob(jobId, { signal });
          return response.data ?? null;
        },
        onUpdate: applyDurableJobUpdate,
        isComplete: (job) => {
          if (!pendingTerminalConfirmationIdsRef.current.has(jobId)) {
            return isInstallJobTerminal(job.status);
          }
          const rendered = trackedJobsRef.current.get(jobId);
          return rendered ? doesDurableReadConfirmTerminalReceipt(rendered, job) : false;
        },
      });
    }

    return () => controller.abort();
  }, [inFlightJobKey, applyDurableJobUpdate]);

  useEffect(() => {
    if (activeJob) void jobLog(activeJob.id).read();
  }, [activeJob?.id]);

  useEffect(() => {
    if (!installBatch || !batchSummary?.settled) return;
    if (terminalNotifiedBatchIdsRef.current.has(installBatch.id)) return;
    terminalNotifiedBatchIdsRef.current.add(installBatch.id);

    if (batchSummary.allSucceeded) {
      toast(
        'success',
        batchSummary.targetCount === 1
          ? 'App installed'
          : `App installed on all ${batchSummary.targetCount} devices`,
      );
    }
    // Anything else stands in the window, and a message would lie over what has to be chosen next.
    void reloadInventory({ silent: true });
  }, [batchSummary, installBatch, reloadInventory, toast]);

  /** Who it is for, in the words of this window. */
  const namesOf = (deviceUdid: string): InstallNames => ({
    app: selectedIpaObj?.bundleName ?? selectedIpaObj?.originalName ?? 'The app',
    device: devices.find(({ udid }) => udid === deviceUdid)?.name || 'iOS device',
  });

  const install = async () => {
    if (!canInstall) return;
    await start(deviceUdids.map((deviceUdid) => ({
      install: {
        accountId: selectedAccount,
        ipaId: selectedIpa,
        deviceUdid,
        includeExtensions,
        bundleIdStrategy: preselect.bundleIdStrategy,
        customDisplayName: preselect.customDisplayName ?? undefined,
      },
      names: namesOf(deviceUdid),
    })), false);
  };

  const start = async (installs: { install: Install; names: InstallNames }[], isFromBefore: boolean) => {
    setNotStarted(null);
    setInstalling(true);
    const batchId = currentBatchIdRef.current + 1;
    currentBatchIdRef.current = batchId;
    activeJobRef.current = null;
    setActiveJob(null);
    trackedJobsRef.current = new Map();
    setTrackedJobs([]);
    pendingTerminalConfirmationIdsRef.current = new Set();
    setPendingTerminalConfirmationIds(new Set());
    setSubmitting2FA(false);
    setTwoFACommandBlocks(new Map());
    twoFACommandAttemptsRef.current = new Map();
    activeTwoFACommandRequestRef.current = null;

    setInstallBatch({
      id: batchId,
      targetCount: installs.length,
      submissionsComplete: false,
      enqueueErrors: [],
      isFromBefore,
    });

    const enqueueErrors: InstallEnqueueError[] = [];
    let acceptedCount = 0;

    try {
      for (const { install, names } of installs) {
        const answer = await sendInstall(install, names);
        if (!answer) return;
        if (answer.job) {
          acceptedCount += 1;
          registerAcceptedJob(answer.job);
          continue;
        }
        enqueueErrors.push({ deviceUdid: install.deviceUdid, message: answer.problem, isUnclear: answer.isUnclear });
        setInstallBatch((current) => current?.id === batchId
          ? { ...current, enqueueErrors: [...enqueueErrors] }
          : current);
      }

      if (acceptedCount === 0) {
        setInstallBatch(null);
        // The ones nobody knows about are listed by themselves, and stay there.
        setNotStarted(enqueueErrors.find(({ isUnclear }) => !isUnclear) ?? null);
      }
    } finally {
      setInstallBatch((current) => current?.id === batchId
        ? { ...current, submissionsComplete: true, enqueueErrors: [...enqueueErrors] }
        : current);
      setInstalling(false);
    }
  };

  const resetInstallAttempt = () => {
    currentBatchIdRef.current += 1;
    trackedJobsRef.current = new Map();
    setTrackedJobs([]);
    pendingTerminalConfirmationIdsRef.current = new Set();
    setPendingTerminalConfirmationIds(new Set());
    activeJobRef.current = null;
    setActiveJob(null);
    setInstallBatch(null);
    setSubmitting2FA(false);
    setTwoFACommandBlocks(new Map());
    twoFACommandAttemptsRef.current = new Map();
    activeTwoFACommandRequestRef.current = null;
    setNotStarted(null);
  };

  const tryAgain = () => {
    const failed = [
      ...installBatch?.enqueueErrors.map(({ deviceUdid }) => deviceUdid) ?? [],
      ...trackedJobs.filter((job) => job.status !== 'completed').map((job) => job.deviceUdid),
    ];
    if (!installBatch?.isFromBefore) setChoice((now) => keepDevices(now, failed));
    resetInstallAttempt();
  };

  const handle2FASubmit = async () => {
    if (!isActivityTwoFactorCodeReady(twoFACode) || !activeJob || isSendingCode) return;
    const commandJob = activeJob;
    const fingerprint = getActivityJobFingerprint(activeJob);
    const existingBlock = twoFACommandBlocks.get(commandJob.id);
    if (
      activeTwoFACommandRequestRef.current !== null
      || existingBlock !== undefined
      || twoFACommandAttemptsRef.current.has(commandJob.id)
    ) return;
    const requestId = ++twoFACommandRequestSequenceRef.current;
    activeTwoFACommandRequestRef.current = {
      id: requestId,
      jobId: commandJob.id,
      fingerprint,
    };
    twoFACommandAttemptsRef.current.set(commandJob.id, commandJob);
    setSubmitting2FA(true);

    const retainBlockIfUnconfirmed = (reason: TwoFACommandBlock['reason']): boolean => {
      const attempted = twoFACommandAttemptsRef.current.get(commandJob.id);
      if (!attempted || getActivityJobFingerprint(attempted) !== fingerprint) return false;
      setTwoFACommandBlocks((current) => new Map(current).set(commandJob.id, {
        fingerprint,
        reason,
      }));
      return true;
    };

    try {
      await api.submitJob2FA(
        commandJob.id,
        twoFACode.trim(),
        codeRequest?.id,
        commandJob.revision,
        commandJob.updatedAt,
      );
      if (activeTwoFACommandRequestRef.current?.id !== requestId) return;
      retainBlockIfUnconfirmed('accepted');
      toast('info', 'Apple is checking the code');
      setTypedCode((now) => now.jobId === commandJob.id ? { jobId: '', code: '' } : now);
    } catch (e: unknown) {
      if (activeTwoFACommandRequestRef.current?.id !== requestId) return;
      const disposition = getActivityCommandFailureDisposition(e);
      if (disposition === 'ambiguous') {
        const unchanged = retainBlockIfUnconfirmed('outcome-unknown');
        toast(
          unchanged ? 'warning' : 'info',
          unchanged
            ? 'The code may have arrived, so SideLink does not send it again. You can go on when this install shows a change.'
            : 'This install moved on in the meantime. You see where it is now.',
        );
      } else if (disposition === 'version-mismatch') {
        retainBlockIfUnconfirmed('stale');
        toast('warning', 'This install changed before the code arrived, so the code was not used. SideLink is loading where it is now.');
      } else {
        const attempted = twoFACommandAttemptsRef.current.get(commandJob.id);
        if (attempted && getActivityJobFingerprint(attempted) === fingerprint) {
          twoFACommandAttemptsRef.current.delete(commandJob.id);
        }
        setTwoFACommandBlocks((current) => {
          if (current.get(commandJob.id)?.fingerprint !== fingerprint) return current;
          const next = new Map(current);
          next.delete(commandJob.id);
          return next;
        });
        toast('error', getErrorMessage(e, 'The code was not accepted'));
      }
    } finally {
      if (activeTwoFACommandRequestRef.current?.id === requestId) {
        activeTwoFACommandRequestRef.current = null;
        setSubmitting2FA(false);
      }
    }
  };

  const deviceCount = deviceUdids.length;
  const installTarget = { accountId: selectedAccount, ipaId: selectedIpa, deviceUdids, includeExtensions, bundleIdStrategy: preselect.bundleIdStrategy };
  const selectedTwoFACommandBlock = activeJob ? twoFACommandBlocks.get(activeJob.id) : null;
  const activeTwoFACommandBlock = activeJob ? selectedTwoFACommandBlock ?? null : null;
  const canInstall = isChoiceComplete(choice) && !installing && !installBatch;
  const selectedIpaObj = ipas.find(i => i.id === selectedIpa);
  const selectedDeviceObj = deviceCount === 1 ? devices.find(d => d.udid === onlyDevice) : null;
  const selectedAccountObj = accounts.find((account) => account.id === selectedAccount);
  const selectedAccountUsage = valueOf(appIdsLoad, null)?.usage.find((entry) => entry.accountId === selectedAccount);
  const jobDone = batchSummary?.settled === true;
  const batchHasFailures = !!batchSummary
    && (batchSummary.failedCount > 0 || batchSummary.enqueueFailureCount > 0);
  const isFirstLook = INVENTORY.slice(0, 3).some((load) => load.get().state === 'loading');
  const readinessIssues = [
    appFiles.state === 'loaded' && ipas.length === 0 ? 'Upload an app file first.' : null,
    devicesLoad.state === 'loaded' && devices.length === 0 ? 'Connect a device first.' : null,
    accountsLoad.state === 'loaded' && accounts.length === 0 ? 'Sign in to an Apple Account first.' : null,
    ipas.length > 0 && (!selectedIpa || choice.app.lost.length > 0) ? 'Choose an app.' : null,
    devices.length > 0 && deviceCount === 0 ? 'Choose a device.' : null,
    deviceCount > 0 && choice.device.lost.length > 0 ? 'Look at the devices again. One that was chosen is gone.' : null,
    accounts.length > 0 && !selectedAccount ? 'Choose an Apple Account.' : null,
  ].filter(Boolean) as string[];

  return (
    <ModalWindow
      labelledBy={titleId}
      onClose={onClose}
      canClose={canClose}
      closesOutside
      panelClassName="sl-modal-panel sl-modal-panel-wide relative flex h-[min(920px,calc(100dvh-1.5rem))] w-full flex-col overflow-hidden sl-card shadow-2xl animate-fadeInUp sm:h-[min(920px,calc(100dvh-2.5rem))]"
    >
        <div className="absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-white/35 to-transparent" />

        <div className="relative shrink-0 overflow-hidden border-b border-[var(--sl-border)] bg-[linear-gradient(135deg,rgba(18,30,40,0.98),rgba(8,14,22,0.98))] px-4 py-5 sm:px-7">
          <div className="pointer-events-none absolute -left-16 top-[-3.5rem] h-40 w-40 rounded-full bg-[var(--sl-accent)]/10 blur-3xl" />
          <div className="pointer-events-none absolute right-[-2rem] top-[-1.5rem] h-32 w-32 rounded-full bg-teal-400/10 blur-3xl" />
          <div className="sl-modal-header">
          <div>
            <p className="sl-kicker">Install</p>
            <h2 id={titleId} className="mt-3 text-[1.3rem] font-semibold tracking-[-0.04em] text-[var(--sl-text)] sm:text-[1.5rem]">Install app</h2>
            <p className="mt-2 max-w-2xl text-[13px] leading-6 text-[var(--sl-muted)]">Choose an app, a device and an Apple Account. If Apple asks for a code, you enter it here.</p>
          </div>
          <div className="sl-modal-header-actions items-center sm:justify-end">
            {!installBatch && (
              <button
                onClick={() => { void reloadInventory(); }}
                disabled={refreshingInventory}
                className="sl-btn-ghost sl-btn-sm justify-center"
              >
                {refreshingInventory ? 'Refreshing…' : 'Refresh'}
              </button>
            )}
          <button
            onClick={() => { if (canClose) onClose(); }}
            className="sl-btn-ghost sl-btn-sm justify-center"
            disabled={!canClose}
            aria-label="Close"
          >
            Close
          </button>
          </div>
        </div>
        </div>

        {isFirstLook ? (
          <div className="flex min-h-0 flex-1 items-center justify-center px-4 py-16 sm:px-6">
            <div className="w-6 h-6 border-2 border-[var(--sl-accent)] border-t-transparent rounded-full animate-spin" />
          </div>
        ) : activeJob ? (
          /* Pipeline progress view */
          <div className="min-h-0 flex-1 overflow-y-auto p-4 space-y-4 sm:p-7">
            {batchSummary && batchSummary.targetCount > 1 && (
              <div className="rounded-[24px] border border-[var(--sl-border)] bg-[var(--sl-surface-soft)] p-4 sm:p-5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-[var(--sl-muted)]">All devices</p>
                  <p role="status" className="text-[12px] text-[var(--sl-muted)]">
                    {batchSummary.completedCount} completed · {batchSummary.pendingCount} in progress · {batchSummary.failedCount + batchSummary.enqueueFailureCount} to try again
                  </p>
                </div>
                <div className="mt-3 grid gap-2 sm:grid-cols-2">
                  {trackedJobs.map((job) => {
                    const device = devices.find((candidate) => candidate.udid === job.deviceUdid);
                    return (
                      <button
                        key={job.id}
                        type="button"
                        onClick={() => {
                          activeJobRef.current = job;
                          setActiveJob(job);
                        }}
                        className={`flex min-w-0 items-center justify-between gap-3 rounded-xl border px-3 py-2 text-left transition-colors ${
                          activeJob.id === job.id
                            ? 'border-[var(--sl-accent)]/40 bg-[var(--sl-accent)]/10'
                            : 'border-[var(--sl-border)] bg-[var(--sl-bg)] hover:bg-[var(--sl-surface-raised)]'
                        }`}
                      >
                        <span className="min-w-0 truncate text-[12px] text-[var(--sl-text)]">{device?.name || job.deviceUdid}</span>
                        <StatusBadge status={job.status} />
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {installBatch && installBatch.enqueueErrors.length > 0 && (
              <div role="alert" className="sl-card sl-card-red p-3">
                <p className="text-[12px] font-semibold text-red-300">{installBatch.enqueueErrors.some(({ isUnclear }) => isUnclear) ? 'These devices need another try' : 'The install did not start on these devices'}</p>
                <ul className="mt-2 space-y-1 text-[12px] text-red-300/90">
                  {installBatch.enqueueErrors.map((enqueueError) => {
                    const device = devices.find((candidate) => candidate.udid === enqueueError.deviceUdid);
                    return (
                      <li key={enqueueError.deviceUdid}>
                        {device?.name || enqueueError.deviceUdid}: {enqueueError.message}
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}

            <div className="rounded-[24px] border border-[var(--sl-border)] bg-[var(--sl-surface-soft)] p-4 sm:p-5">
              <div className="flex items-center justify-between">
                <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-[var(--sl-muted)]">Progress</p>
                <StatusBadge status={activeJob.status} />
              </div>
              <div className="mt-4 space-y-2" aria-live="polite" aria-relevant="additions">
                {(activeJob.steps ?? []).map((step: PipelineStep, i: number) => (
                <div key={i}>
                <div className="flex items-center gap-3">
                  <StepIcon status={step.status === 'running' && activeJob.status === 'waiting_2fa' ? 'waiting_2fa' : step.status} />
                  <span className={`text-[13px] ${
                    step.status === 'running'
                      ? (activeJob.status === 'waiting_2fa' ? 'text-amber-400' : 'text-[var(--sl-accent)]')
                      : step.status === 'completed' ? 'text-emerald-400'
                      : step.status === 'failed' ? 'text-red-400'
                      : 'text-[var(--sl-muted)]'
                  }`}>
                    {stepLabel(step.name)}
                    {step.name === 'authenticate' && activeJob.status === 'waiting_2fa' && (
                      <span className="text-amber-400 ml-1">(needs a code)</span>
                    )}
                  </span>
                  {step.error && step.error !== activeJob.error && (
                    <span className="text-xs text-red-400 ml-auto truncate max-w-[200px]">{step.error}</span>
                  )}
                </div>
                {step.note && <p className="ml-7 mt-1 max-w-2xl text-[12px] leading-5 text-[var(--sl-muted)]">{step.note}</p>}
                </div>
              ))}
              </div>
            </div>

            {/* 2FA input */}
            {activeJob.status === 'waiting_2fa' && (
              <div className="rounded-[24px] border border-amber-500/15 bg-amber-500/[0.04] p-4 sm:p-5">
                <p className="text-amber-300 text-[13px] font-semibold mb-3">
                  {activeTwoFACommandBlock?.reason === 'accepted'
                    ? 'Apple is checking the code'
                    : activeTwoFACommandBlock?.reason === 'outcome-unknown'
                      ? 'The code may have arrived. SideLink is checking'
                      : activeTwoFACommandBlock?.reason === 'stale'
                        ? 'This install changed before the code arrived'
                        : 'Apple needs a code'}
                </p>
                <AppleCodeField
                  key={activeJob.id}
                  challenge={codeRequest}
                  onChallenge={setCodeRequest}
                  isSending={isSendingCode}
                  onSending={setSendingCode}
                  code={twoFACode}
                  onCode={setTwoFACode}
                  onSubmit={() => { void handle2FASubmit(); }}
                  error={activeJob.error}
                  disabled={submitting2FA || Boolean(activeTwoFACommandBlock)}
                  autoFocus
                >
                  <button
                    onClick={handle2FASubmit}
                    disabled={!isActivityTwoFactorCodeReady(twoFACode) || isSendingCode || submitting2FA || Boolean(activeTwoFACommandBlock)}
                    className="sl-btn-secondary"
                  >
                    {submitting2FA
                      ? 'Checking...'
                      : activeTwoFACommandBlock
                        ? 'Waiting'
                        : 'Submit code'}
                  </button>
                </AppleCodeField>
              </div>
            )}

            {/* Error */}
            {(activeJob.error || activeJob.status === 'failed') && activeJob.status !== 'waiting_2fa' && (
              <FormError id="job-error" message={activeJob.error || 'It stopped without a reason.'} />
            )}

            {/* Done actions */}
            {jobDone && (
              <div className="sl-modal-footer-actions pt-2">
                <button
                  onClick={onClose}
                  className="flex-1 sl-btn-ghost justify-center"
                >
                  Close
                </button>
                {batchHasFailures && (
                  <>
                    <button
                      onClick={tryAgain}
                      className="flex-1 sl-btn-primary justify-center"
                    >
                      Try again
                    </button>
                    <Link
                      to="/logs"
                      onClick={onClose}
                      className="flex-1 sl-btn-ghost justify-center text-center"
                    >
                      View Logs
                    </Link>
                  </>
                )}
              </div>
            )}

            <InstallLog jobId={activeJob.id} />
          </div>
        ) : (
          /* Selection form */
          <div className="min-h-0 flex-1 overflow-y-auto p-4 space-y-4 sm:p-7">
            {refreshingInventory && (
              <div className="rounded-[20px] border border-sky-400/20 bg-sky-400/[0.06] px-4 py-2.5 text-[12px] text-sky-100">
                Loading apps, devices and Apple Accounts…
              </div>
            )}
            <LoadErrors of={INVENTORY} />
            <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1.2fr),minmax(300px,0.8fr)]">
              <div className="space-y-4">
                <AppChoice
                  choice={choice}
                  onChoose={(ids) => {
                    chooseIn('app')(ids);
                    setIncludeExtensions(ids[0] === preselect.ipaId ? preselect.includeExtensions ?? false : false);
                  }}
                />

                <div>
                  <DeviceChoice choice={choice} onChoose={chooseIn('device')} />
                  {deviceCapabilities?.hasLiveContainer && (
                    <div className="mt-2 flex items-center gap-2 rounded-lg border border-emerald-500/20 bg-emerald-500/[0.06] px-3 py-2 text-[12px]">
                      <svg className="w-4 h-4 text-emerald-400 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}><path strokeLinecap="round" strokeLinejoin="round" d="M9 12.75L11.25 15 15 9.75M21 12a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>
                      <span className="text-emerald-300">LiveContainer is on this device. Apps you open inside it do not count toward the limit of 3.</span>
                    </div>
                  )}
                </div>
              </div>

              <div className="space-y-4">

                <AccountChoice choice={choice} onChoose={chooseIn('account')} usage={valueOf(appIdsLoad, null)?.usage ?? []} />

                {selectedAccountObj && selectedIpa && deviceCount > 0 && (
                  <NewAppIds key={JSON.stringify(installTarget)} target={installTarget} usage={selectedAccountUsage} />
                )}

                {preselect.bundleIdStrategy && (
                  <div className="sl-card p-3 text-[12px] text-[var(--sl-muted)]">
                    Same settings as last time. {preselect.bundleIdStrategy === 'randomized' ? 'The app gets a random bundle ID.' : 'The bundle ID is made from the original one.'}
                    {preselect.customDisplayName && <> Name: <strong>{preselect.customDisplayName}</strong>.</>}
                  </div>
                )}

                {/* Extensions toggle (only when IPA has extensions) */}
                {selectedIpaObj && (selectedIpaObj.extensions?.length ?? 0) > 0 && (
                  <div className="sl-card p-3">
                    <div className="flex items-center justify-between">
                      <div className="min-w-0">
                        <p className="text-[13px] text-[var(--sl-text)] font-medium">Include extensions</p>
                        <p className="text-[11px] text-[var(--sl-muted)] mt-0.5">
                          This app has {selectedIpaObj.extensions.length} extension{selectedIpaObj.extensions.length > 1 ? 's' : ''}
                          {selectedIpaObj.extensions.length <= 3 && (
                            <span> ({selectedIpaObj.extensions.map(e => e.name).join(', ')})</span>
                          )}
                        </p>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-label="Include extensions"
                        aria-checked={includeExtensions}
                        onClick={() => setIncludeExtensions(!includeExtensions)}
                        className={`relative inline-flex h-6 w-11 shrink-0 rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none focus:ring-2 focus:ring-[var(--sl-accent)]/40 ${
                          includeExtensions ? 'bg-[var(--sl-accent)]' : 'bg-[var(--sl-surface-raised)]'
                        }`}
                      >
                        <span
                          className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ${
                            includeExtensions ? 'translate-x-5' : 'translate-x-0'
                          }`}
                        />
                      </button>
                    </div>
                    {includeExtensions && (
                      <p className="text-[11px] text-amber-400/80 mt-2">
                        Each extension can need its own App ID, and a free Apple Account can only make a few each week.
                      </p>
                    )}
                  </div>
                )}

                <UnansweredInstalls
                  installs={unanswered}
                  isBusy={installing}
                  onRetry={({ install, app, device }) => { if (install) void start([{ install, names: { app, device } }], true); }}
                />
                <FormError id="install-error" title="The install did not start" message={notStarted?.message ?? ''} />

                {readinessIssues.length > 0 && !notStarted && (
                  <div className="sl-card sl-card-amber-strong p-3">
                    <ul className="space-y-1 text-amber-300 text-[12px]">
                      {readinessIssues.map((issue) => (
                        <li key={issue}>• {issue}</li>
                      ))}
                    </ul>
                  </div>
                )}

                <div className="rounded-[24px] border border-[var(--sl-border)] bg-[linear-gradient(135deg,rgba(45,212,191,0.08),rgba(10,18,27,0.96))] p-4 shadow-[inset_0_1px_0_rgba(255,255,255,0.04)] sm:p-5">
                  <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-[var(--sl-muted)]">Summary</p>
                  {selectedIpaObj && deviceCount > 0 ? (
                    <>
                      <p className="mt-3 text-[13px] leading-6 text-[var(--sl-muted)]">
                        Install <span className="font-semibold text-[var(--sl-text)]">{selectedIpaObj.bundleName ?? selectedIpaObj.originalName}</span> on {deviceCount === 1 && selectedDeviceObj ? (
                          <span className="font-semibold text-[var(--sl-text)]">{selectedDeviceObj.name || 'iOS device'}</span>
                        ) : (
                          <span className="font-semibold text-[var(--sl-text)]">{deviceCount} device{deviceCount > 1 ? 's' : ''}</span>
                        )}.
                      </p>
                      {selectedAccountObj ? (
                        <div className="mt-3 rounded-2xl border border-white/10 bg-black/15 px-3 py-3 text-[12px] leading-6 text-[var(--sl-muted)]">
                          <p>
                            Signing with <span className="font-semibold text-[var(--sl-text)]">{selectedAccountObj.appleId}</span>
                            , team <span className="font-mono text-[var(--sl-text)]">{selectedAccountObj.teamId}</span>.
                          </p>
                          <p className="mt-1 text-[11px] text-amber-200/90">
                            If the device later says &ldquo;Verify App&rdquo;, trust this Apple Account in its settings.
                          </p>
                        </div>
                      ) : accounts.length > 1 ? (
                        <div className="mt-3 rounded-2xl border border-amber-500/20 bg-amber-500/[0.06] px-3 py-3 text-[11px] leading-6 text-amber-200">
                          You have more than one Apple Account. Choose the one to sign with.
                        </div>
                      ) : null}
                    </>
                  ) : (
                    <p className="mt-3 text-[13px] leading-6 text-[var(--sl-muted)]">Choose an app, a device and an Apple Account to start.</p>
                  )}
                  <button
                    onClick={install}
                    disabled={!canInstall}
                    aria-describedby={notStarted ? 'install-error' : undefined}
                    className="mt-4 w-full sl-btn-primary disabled:opacity-40 disabled:cursor-not-allowed py-3 text-[13px] font-semibold"
                  >
                    {installing ? (
                      <span className="flex items-center justify-center gap-2">
                        <span className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                        Starting...
                      </span>
                    ) : deviceCount > 1 ? `Install on ${deviceCount} devices` : 'Install app'}
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}
    </ModalWindow>
  );
}

/** Stands above Install until each of them has an answer, also when the window was closed in between. */
export function UnansweredInstalls({ installs, isBusy, onRetry }: {
  installs: readonly UnansweredInstall[];
  isBusy: boolean;
  onRetry: (install: UnansweredInstall) => void;
}) {
  return (
    <div role="status">
      {installs.length > 0 && (
        <div className="sl-card sl-card-amber-strong p-4 text-[13px] leading-6 text-amber-100">
          <p className="font-semibold">{installs.length === 1 ? 'This install may have started' : 'These installs may have started'}</p>
          <p className="mt-1">Activity shows {installs.length === 1 ? 'it if it did' : 'the ones that did'}. You can try again, and no app is installed twice.</p>
          <ul className="mt-3 space-y-3">
            {installs.map((entry) => (
              <li key={entry.what} className="[overflow-wrap:anywhere]">
                <p><span className="font-semibold">{entry.app} on {entry.device}.</span> {sentence(entry.reason)}</p>
                <div className="mt-1.5 flex flex-wrap gap-2">
                  <button type="button" onClick={() => onRetry(entry)} disabled={isBusy} aria-label={`Try again: ${entry.app} on ${entry.device}`} className="sl-btn-secondary sl-btn-sm">Try again</button>
                  <button type="button" onClick={() => hideUnanswered(entry.what)} disabled={isBusy} aria-label={`Dismiss: ${entry.app} on ${entry.device}`} className="sl-btn-ghost sl-btn-sm">Dismiss</button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
