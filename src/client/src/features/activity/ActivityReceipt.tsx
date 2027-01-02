import { useEffect, useRef, useState } from 'react';
import type { InstallJob } from '../../../../shared/types';
import { canCancelJob } from '../../../../shared/job-lifecycle';
import { AppleCodeField } from '../../components/AppleCodeField';
import { useAppleCodeRequest } from '../../hooks/useAppleCodeRequest';
import { LoadedList } from '../../components/LoadedList';
import { deviceText, useDeviceName } from '../../lib/device-name';
import { formatJobError } from '../../lib/errors';
import { jobLog } from '../../lib/lists';
import { useLoad } from '../../lib/loads';
import { getInstallJobPresentation } from '../../lib/job-observer';
import { nothingDoneLabel, stepLabel } from '../../../../shared/constants';
import {
  getActivityErrorDetailId,
  getActivityLogDetailId,
  getActivityReceiptAppName,
  getActivityReceiptStatusPresentation,
  getActivityTwoFactorInputAccessibility,
  isActivityTwoFactorCodeReady,
  shouldFocusActivityTwoFactorInput,
  type ActivityReceiptAuthority,
} from './activity-model';

export function ActivityReceipt({
  job,
  index,
  isPriority,
  authority,
  disabledReason,
  onCancel,
  onSubmitTwoFactor,
}: {
  job: InstallJob;
  index: number;
  isPriority: boolean;
  authority: ActivityReceiptAuthority;
  disabledReason: string | null;
  onCancel: (job: InstallJob) => Promise<void>;
  /** `requestId` is the request for a code that the field is about. */
  onSubmitTwoFactor: (job: InstallJob, code: string, requestId: string | undefined) => Promise<boolean>;
}) {
  const presentation = getInstallJobPresentation(job);
  const nameOfDevice = useDeviceName();
  const [twoFactorCode, setTwoFactorCode] = useState('');
  const [submittingTwoFactor, setSubmittingTwoFactor] = useState(false);
  const [isSendingCode, setSendingCode] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [challenge, setChallenge] = useAppleCodeRequest(job);
  const twoFactorInputRef = useRef<HTMLInputElement>(null);
  const wasExactlyCurrentRef = useRef(false);
  const titleId = `activity-receipt-${job.id}`;
  const disabledReasonId = `activity-receipt-authority-reason-${job.id}`;
  const actionsAvailable = authority === 'current';
  const twoFactorInputAccessibility = getActivityTwoFactorInputAccessibility(
    job,
    presentation.noun,
    isPriority && actionsAvailable,
  );

  useEffect(() => {
    const isExactlyCurrent = twoFactorInputAccessibility.autoFocus;
    if (shouldFocusActivityTwoFactorInput(wasExactlyCurrentRef.current, isExactlyCurrent)) {
      twoFactorInputRef.current?.focus();
    }
    wasExactlyCurrentRef.current = isExactlyCurrent;
  }, [twoFactorInputAccessibility.autoFocus]);

  const submitTwoFactor = async () => {
    if (!actionsAvailable || !isActivityTwoFactorCodeReady(twoFactorCode) || submittingTwoFactor || isSendingCode) return;
    setSubmittingTwoFactor(true);
    try {
      if (await onSubmitTwoFactor(job, twoFactorCode, challenge?.id)) setTwoFactorCode('');
    } finally {
      setSubmittingTwoFactor(false);
    }
  };

  const cancel = async () => {
    if (!actionsAvailable || cancelling) return;
    setCancelling(true);
    try {
      await onCancel(job);
    } finally {
      setCancelling(false);
    }
  };

  return (
    <article className="sl-activity-receipt" aria-labelledby={titleId}>
      <div className="sl-activity-receipt-head">
        <span className="sl-receipt-index" aria-hidden="true">{String(index + 1).padStart(2, '0')}</span>
        <div className="min-w-0 flex-1">
          <div className="sl-receipt-meta">
            <span>{presentation.noun}</span>
            <span className="font-mono">#{job.id.slice(0, 8)}</span>
            <span title={job.deviceUdid}>{deviceText(job.deviceUdid, nameOfDevice(job.deviceUdid))}</span>
          </div>
          <h3 id={titleId} className="truncate text-[14px] font-semibold text-[var(--sl-text)]">
            {getActivityReceiptAppName(job, `${presentation.activeLabel} app`)}
          </h3>
          <p className="mt-1 text-[11px] text-[var(--sl-muted)]">
            {job.currentStep ? `Now: ${stepLabel(job.currentStep)}` : 'Waiting to start'}
          </p>
          {disabledReason && (
            <p id={disabledReasonId} className="sl-activity-disabled-reason">{disabledReason}</p>
          )}
        </div>
        <div className="sl-activity-receipt-actions">
          <ReceiptAuthorityStatus authority={authority} />
          <ReceiptStatus job={job} />
          {canCancelJob(job) && (
            <button
              type="button"
              onClick={() => { void cancel(); }}
              disabled={cancelling || !actionsAvailable}
              className="sl-activity-text-action"
              title={disabledReason ?? 'Cancel'}
              aria-describedby={disabledReason ? disabledReasonId : undefined}
            >
              {cancelling ? 'Sending…' : 'Cancel'}
            </button>
          )}
        </div>
      </div>

      <ActivityPipelineLedger job={job} />

      {job.status === 'waiting_2fa' && (
        <div className="sl-activity-verification">
          <div role="status">
            <p className="sl-action-priority sl-action-priority-warning">Needs you</p>
            <p className="text-[13px] font-semibold text-[var(--sl-text)]">
              {actionsAvailable
                ? 'Apple needs a code'
                : authority === 'command-accepted'
                  ? 'Apple is checking the code'
                  : authority === 'command-outcome-unknown'
                    ? 'The code may have arrived. SideLink is checking'
                    : authority === 'command-version-stale'
                      ? 'This task changed before the code arrived. SideLink is checking'
                      : 'You can enter the code when SideLink has checked this task'}
            </p>
            {!actionsAvailable && <p className="mt-1 text-[11px] leading-5 text-[var(--sl-muted)]">{disabledReason}</p>}
          </div>
          <AppleCodeField
            challenge={challenge}
            onChallenge={setChallenge}
            isSending={isSendingCode}
            onSending={setSendingCode}
            code={twoFactorCode}
            onCode={setTwoFactorCode}
            onSubmit={() => { void submitTwoFactor(); }}
            error={job.error}
            disabled={!actionsAvailable || submittingTwoFactor}
            label={twoFactorInputAccessibility.ariaLabel}
            inputRef={twoFactorInputRef}
          >
            <button
              type="button"
              onClick={() => { void submitTwoFactor(); }}
              disabled={
                !actionsAvailable
                || !isActivityTwoFactorCodeReady(twoFactorCode)
                || submittingTwoFactor
                || isSendingCode
              }
              className="sl-btn-secondary sl-btn-sm"
              title={disabledReason ?? 'Submit the code'}
              aria-describedby={disabledReason ? disabledReasonId : undefined}
            >
              {submittingTwoFactor ? 'Checking…' : 'Submit code'}
            </button>
          </AppleCodeField>
        </div>
      )}

      {job.error && job.status !== 'waiting_2fa' && (
        <ActivityErrorReceipt jobId={job.id} error={job.error} />
      )}

      <ActivityLogDisclosure jobId={job.id} emptyMessage="Nothing in the log yet." />
    </article>
  );
}

export function ReceiptStatus({ job }: { job: Pick<InstallJob, 'status' | 'outcome' | 'outcomeReason'> }) {
  // Nothing was done, so it has no colour of success.
  if (job.outcome === 'not_needed') return <span className="sl-operation-status">{nothingDoneLabel(job.outcomeReason)}</span>;
  const presentation = getActivityReceiptStatusPresentation(job.status);
  return <span className={presentation.className}>{presentation.label}</span>;
}

export function ReceiptAuthorityStatus({ authority }: { authority: ActivityReceiptAuthority }) {
  const label = authority === 'current'
    ? 'Up to date'
    : authority === 'command-accepted'
      ? 'Request received'
      : authority === 'command-outcome-unknown'
        ? 'Not confirmed'
        : authority === 'command-version-stale'
          ? 'Has changed'
        : authority === 'checking'
          ? 'Checking'
          : 'May be out of date';
  return (
    <span className={`sl-receipt-authority sl-receipt-authority-${authority}`}>
      {label}
    </span>
  );
}

export function ActivityPipelineLedger({ job }: { job: InstallJob }) {
  if (job.steps.length === 0) {
    return <p className="sl-activity-pipeline-empty">The steps show up when this starts.</p>;
  }

  return (
    <>
    <ol className="sl-activity-pipeline" aria-label="Steps">
      {job.steps.map((step, index) => {
        const status = step.status === 'running' && job.status === 'waiting_2fa' ? 'waiting_2fa' : step.status;
        return (
          <li key={`${step.name}-${index}`} className="sl-activity-pipeline-step">
            <span className="sl-receipt-index" aria-hidden="true">{String(index + 1).padStart(2, '0')}</span>
            <span className="min-w-0 flex-1 text-[11px] font-medium text-[var(--sl-text)]">{stepLabel(step.name)}</span>
            <span className={`sl-activity-step-state sl-activity-step-state-${status}`}>{STEP_STATES[status] ?? 'Unknown'}</span>
          </li>
        );
      })}
    </ol>
    <div aria-live="polite" aria-relevant="additions"><StepNotes steps={job.steps} /></div>
    </>
  );
}

/** What people should know of a step although it went well. The steps stand beside each other, so this is below them and names its step. */
export function StepNotes({ steps }: { steps: InstallJob['steps'] }) {
  return steps.map((step) => step.note && (
    <p key={step.name} className="sl-activity-step-note"><strong>{stepLabel(step.name)}:</strong> {step.note}</p>
  ));
}

/** Once it is settled, the words stay as what was said then, and nothing calls for the person any more. */
export function ActivityErrorReceipt({ jobId, error, isSettled = false }: { jobId: string; error: string; isSettled?: boolean }) {
  const [showRaw, setShowRaw] = useState(false);
  const formatted = formatJobError(error);
  const rawErrorId = getActivityErrorDetailId(jobId);

  return (
    <div className={`sl-activity-error${isSettled ? ' sl-activity-error-settled' : ''}`} role={isSettled ? undefined : 'alert'}>
      <div className="min-w-0 flex-1">
        <p className={`sl-action-priority ${isSettled ? 'sl-action-priority-info' : 'sl-action-priority-critical'}`}>{isSettled ? 'What went wrong then. Settled now' : 'What went wrong'}</p>
        <p className={`text-[13px] ${isSettled ? 'text-[var(--sl-muted)]' : 'font-semibold text-[var(--sl-text)]'}`}>{formatted.title}</p>
        {formatted.description && <p className="mt-1 text-[11px] leading-5 text-[var(--sl-muted)]">{formatted.description}</p>}
      </div>
      {error !== `${formatted.title} ${formatted.description}`.trim() && (
        <div className="shrink-0">
          <button
            type="button"
            onClick={() => setShowRaw((visible) => !visible)}
            className="sl-activity-text-action"
            aria-controls={rawErrorId}
            aria-expanded={showRaw}
          >
            {showRaw ? 'Hide full message' : 'Full message'}
          </button>
        </div>
      )}
      <pre id={rawErrorId} className="sl-activity-error-raw" hidden={!showRaw}>{error}</pre>
    </div>
  );
}

export function ActivityLogDisclosure({ jobId, emptyMessage = 'There is no log for this.' }: { jobId: string; emptyMessage?: string }) {
  const [showLogs, setShowLogs] = useState(false);
  const outputId = getActivityLogDetailId(jobId);
  const log = jobLog(jobId);
  const now = useLoad(log.load);

  return (
    <div className="sl-activity-log">
      <button
        type="button"
        onClick={() => setShowLogs((visible) => !visible)}
        className="sl-activity-log-toggle"
        aria-controls={outputId}
        aria-expanded={showLogs}
      >
        <span>{showLogs ? 'Hide log' : 'Show log'}</span>
        <span className="font-mono">
          {now.state === 'loading' ? 'Loading…' : now.state === 'failed' ? 'Did not load' : `${now.value.length} line${now.value.length === 1 ? '' : 's'}`}
        </span>
      </button>
      <div id={outputId} className="sl-activity-log-output" hidden={!showLogs}>
        <LoadedList
          from={log.load}
          onRetry={log.read}
          loading={<p className="text-[var(--sl-muted)]">Loading the log…</p>}
          empty={<p className="text-[var(--sl-muted)]">{emptyMessage}</p>}
        >
          {(lines) => (
            <div role="log" aria-label={`Log of task ${jobId.slice(0, 8)}`}>
              {lines.map((line) => (
                <p key={line.id} className={`sl-activity-log-line sl-activity-log-line-${line.level}`}>
                  <span>[{new Date(line.at).toLocaleTimeString()}]</span>
                  {' '}{line.message}
                </p>
              ))}
            </div>
          )}
        </LoadedList>
      </div>
    </div>
  );
}

const STEP_STATES: Record<string, string> = {
  pending: 'Not yet',
  running: 'Now',
  waiting_2fa: 'Needs a code',
  completed: 'Done',
  failed: 'Failed',
  skipped: 'Skipped',
};
