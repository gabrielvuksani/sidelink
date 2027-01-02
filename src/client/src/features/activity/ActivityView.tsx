import { useState } from 'react';
import type { InstallJob } from '../../../../shared/types';
import { failedText, nothingDoneText } from '../../../../shared/constants';
import { LoadedList } from '../../components/LoadedList';
import { deviceText, useDeviceName } from '../../lib/device-name';
import { jobLog, lists } from '../../lib/lists';
import type { SSEState } from '../../hooks/useSSE';
import { summarizeJobError } from '../../lib/errors';
import { getInstallJobPresentation } from '../../lib/job-observer';
import {
  getActivityReceiptAuthority,
  getActivityReceiptAppName,
  getActivityReceiptDisabledReason,
  getActivityReceiptDetailId,
  getActivityReceiptSummary,
  getActivitySnapshotAuthorityCopy,
  getActivityTransportCopy,
  type ActivityAuthorityState,
  type ActivityModel,
  type ActivityReceiptAuthority,
} from './activity-model';
import {
  ActivityErrorReceipt,
  ActivityLogDisclosure,
  ActivityPipelineLedger,
  StepNotes,
  ActivityReceipt,
  ReceiptAuthorityStatus,
  ReceiptStatus,
} from './ActivityReceipt';

const VERIFY_HINT_DISMISSED_KEY = 'sl:verify-app-hint-dismissed';

export function ActivityView({
  model,
  authority,
  isUnknown,
  sseState,
  retryingJobIds,
  onReload,
  onInstall,
  onHideSuccessfulReceipts,
  onRetry,
  onCancel,
  onSubmitTwoFactor,
}: {
  model: ActivityModel;
  authority: ActivityAuthorityState;
  /** Nothing has ever arrived, so there is no last check and nothing to count. */
  isUnknown: boolean;
  sseState: SSEState;
  retryingJobIds: ReadonlySet<string>;
  onReload: () => Promise<unknown>;
  onInstall: () => void;
  onHideSuccessfulReceipts: () => void;
  onRetry: (job: InstallJob) => Promise<void>;
  onCancel: (job: InstallJob) => Promise<void>;
  onSubmitTwoFactor: (job: InstallJob, code: string, requestId: string | undefined) => Promise<boolean>;
}) {
  return (
    <div className="sl-today sl-activity animate-fadeIn">
      <section className="sl-today-hero" aria-labelledby="activity-heading">
        <div className="sl-today-hero-main">
          <div className="min-w-0">
            <p className="sl-kicker">Activity</p>
            <h1 id="activity-heading" className="sl-today-title">Installs and renewals</h1>
            <p className="sl-today-summary">What SideLink is doing now, and how the last ones went. You can close this window. Work that has started goes on.</p>
          </div>
          <div className="sl-today-hero-actions">
            {!isUnknown && <span className="sl-today-client-receipt">{getActivityReceiptSummary(model, authority)}</span>}
            <button type="button" onClick={onInstall} className="sl-btn-primary">Install app</button>
          </div>
        </div>

        <div className="sl-authority-strip" aria-label="Status">
          <AuthorityFact label="Live updates" value={getActivityTransportCopy(sseState)} state={`transport-${sseState}`} />
          <AuthorityFact
            label="This list"
            value={isUnknown ? 'Did not load' : getActivitySnapshotAuthorityCopy(authority)}
            state={`snapshot-${authority.snapshot}`}
          />
          <AuthorityFact
            label="Right now"
            value={model.priorityReceipt
              ? (
                  <PriorityReceipt
                    job={model.priorityReceipt}
                    authority={getActivityReceiptAuthority(authority, model.priorityReceipt)}
                  />
                )
              : isUnknown ? 'Not known' : getNoPriorityReceiptCopy(authority)}
          />
        </div>
      </section>

      {/* Until it has loaded once, nobody knows whether there is anything. */}
      <LoadedList from={lists.jobs} isEmpty={() => false} onRetry={onReload} loading={null} empty={null}>
      {() => <>
      <section className="sl-panel" aria-labelledby="current-receipts-heading">
        <SectionHeading
          id="current-receipts-heading"
          eyebrow={getInProgressEyebrow(model, authority)}
          title="In progress"
          detail={getInProgressDetail(model, authority)}
        />
        {model.activeJobs.length === 0 ? (
          <div className="sl-empty-row">
            <span>{getEmptyInProgressCopy(authority)}</span>
            <span className="font-mono text-[10px] uppercase tracking-[0.08em]">
              {getEmptyInProgressState(authority)}
            </span>
          </div>
        ) : (
          <div className="sl-activity-receipt-list">
            {model.activeJobs.map((job, index) => (
              <ActivityReceipt
                key={job.id}
                job={job}
                index={index}
                isPriority={model.priorityReceipt?.id === job.id}
                authority={getActivityReceiptAuthority(authority, job)}
                disabledReason={getActivityReceiptDisabledReason(authority, job)}
                onCancel={onCancel}
                onSubmitTwoFactor={onSubmitTwoFactor}
              />
            ))}
          </div>
        )}
      </section>

      <section className="sl-panel" aria-labelledby="receipt-history-heading">
        <SectionHeading
          id="receipt-history-heading"
          eyebrow="Finished"
          title="Recent results"
          detail={getRecentOutcomesDetail(model, authority)}
          action={model.successfulJobs.length > 0 ? (
            <button type="button" onClick={onHideSuccessfulReceipts} className="sl-activity-text-action">Hide successful ones</button>
          ) : null}
        />
        {model.hasInstalled && <VerifyAppHint />}
        {model.historyGroups.length === 0 ? (
          <div className="sl-empty-row">
            <span>{model.hasHidden ? 'You have hidden the ones that worked.' : 'Finished installs and renewals show up here.'}</span>
            <span className="font-mono text-[10px] uppercase tracking-[0.08em]">{model.hasHidden ? 'Nothing else' : 'Nothing yet'}</span>
          </div>
        ) : (
          <div className="sl-activity-history">
            {model.historyGroups.map((group) => (
              <section key={group.key} className="sl-activity-history-group" aria-label={group.label}>
                <h3 className="sl-activity-date">{group.label}</h3>
                <div className="sl-receipt-list">
                  {group.jobs.map((job) => (
                    <HistoryReceipt
                      key={job.id}
                      job={job}
                      authority={getActivityReceiptAuthority(authority, job)}
                      disabledReason={getActivityReceiptDisabledReason(authority, job)}
                      retrying={retryingJobIds.has(job.id)}
                      onRetry={onRetry}
                    />
                  ))}
                </div>
              </section>
            ))}
          </div>
        )}
      </section>
      </>}
      </LoadedList>
    </div>
  );
}

function AuthorityFact({ label, value, state }: { label: string; value: React.ReactNode; state?: string }) {
  return (
    <div className="sl-authority-fact">
      <span className="sl-authority-label">{label}</span>
      <span className={`sl-authority-value ${state ? `sl-authority-value-${state}` : ''}`}>{value}</span>
    </div>
  );
}

function PriorityReceipt({
  job,
  authority,
}: {
  job: InstallJob;
  authority: ActivityReceiptAuthority;
}) {
  return (
    <span className="inline-flex min-w-0 items-center gap-2">
      <span className="truncate">{getActivityReceiptAppName(job)}</span>
      <ReceiptAuthorityStatus authority={authority} />
      <ReceiptStatus job={job} />
    </span>
  );
}

function SectionHeading({
  id,
  eyebrow,
  title,
  detail,
  action,
}: {
  id: string;
  eyebrow: string;
  title: string;
  detail: string | null;
  action?: React.ReactNode;
}) {
  return (
    <div className="sl-section-heading mb-4 flex flex-wrap items-end justify-between gap-3">
      <div>
        <p className="sl-kicker">{eyebrow}</p>
        <h2 id={id} className="mt-1 text-[16px] font-semibold tracking-tight text-[var(--sl-text)]">{title}</h2>
      </div>
      <div className="flex items-center gap-3">
        {detail && <p className="sl-section-detail max-w-md text-right text-[11px] leading-5 text-[var(--sl-muted)]">{detail}</p>}
        {action}
      </div>
    </div>
  );
}

function HistoryReceipt({
  job,
  authority,
  disabledReason,
  retrying,
  onRetry,
}: {
  job: InstallJob;
  authority: ActivityReceiptAuthority;
  disabledReason: string | null;
  retrying: boolean;
  onRetry: (job: InstallJob) => Promise<void>;
}) {
  const presentation = getInstallJobPresentation(job);
  const nameOfDevice = useDeviceName();
  const failure = job.status !== 'failed' ? null
    : job.isSettled ? `${failedText(job.currentStep)}. That is settled now.`
      : job.error ? summarizeJobError(job.error) : failedText(job.currentStep);
  const hasKnownOutcome = job.status === 'completed' || job.status === 'failed';
  const canRetry = job.status === 'failed'
    && ((job.operation ?? 'install') === 'install' || Boolean(job.installedAppId));
  const disabledReasonId = `activity-history-authority-reason-${job.id}`;
  const detailId = getActivityReceiptDetailId(job.id);
  const [detailsExpanded, setDetailsExpanded] = useState(false);

  const toggleDetails = () => {
    const nextExpanded = !detailsExpanded;
    setDetailsExpanded(nextExpanded);
    if (nextExpanded) void jobLog(job.id).ensure();
  };

  return (
    <article className="sl-activity-history-row">
      <div className="sl-activity-history-summary">
        <div className="min-w-0 flex-1">
          <div className="sl-receipt-meta">
            <span>{presentation.noun}</span>
            <span className="font-mono">#{job.id.slice(0, 8)}</span>
            <span title={job.deviceUdid}>{deviceText(job.deviceUdid, nameOfDevice(job.deviceUdid))}</span>
            <span>{new Date(job.createdAt).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}</span>
          </div>
          <p className="sl-activity-history-title text-[13px] font-semibold text-[var(--sl-text)]">
            {getActivityReceiptAppName(job, job.status === 'completed'
              ? `${presentation.noun} completed`
              : job.status === 'failed'
                ? `${presentation.noun} failed`
                : `${presentation.noun} status unavailable`)}
          </p>
          <p className={`sl-activity-history-description mt-0.5 text-[11px] ${failure && !job.isSettled ? 'text-[var(--sl-danger)]' : 'text-[var(--sl-muted)]'}`}>
            {job.outcome === 'not_needed'
              ? nothingDoneText(job)
              : failure ?? (hasKnownOutcome ? 'Finished' : 'SideLink does not know this status')}
          </p>
          {!detailsExpanded && <StepNotes steps={job.steps} />}
          {disabledReason && (
            <p id={disabledReasonId} className="sl-activity-disabled-reason">{disabledReason}</p>
          )}
        </div>
        <div className="sl-activity-history-actions">
          <ReceiptAuthorityStatus authority={authority} />
          <ReceiptStatus job={job} />
          <button
            type="button"
            onClick={toggleDetails}
            className="sl-activity-text-action"
            aria-controls={detailId}
            aria-expanded={detailsExpanded}
          >
            {detailsExpanded ? 'Hide details' : 'Show details'}
          </button>
          {canRetry && (
            <button
              type="button"
              onClick={() => {
                if (authority === 'current') void onRetry(job);
              }}
              disabled={retrying || authority !== 'current'}
              className="sl-activity-text-action"
              title={disabledReason ?? presentation.retryLabel}
              aria-describedby={disabledReason ? disabledReasonId : undefined}
            >
              {retrying ? 'Retrying…' : 'Retry'}
            </button>
          )}
        </div>
      </div>
      <div id={detailId} className="sl-activity-history-detail" hidden={!detailsExpanded}>
        <ActivityPipelineLedger job={job} />
        {job.error && <ActivityErrorReceipt jobId={job.id} error={job.error} isSettled={job.isSettled} />}
        <ActivityLogDisclosure jobId={job.id} />
      </div>
    </article>
  );
}

function getInProgressEyebrow(model: ActivityModel, authority: ActivityAuthorityState): string {
  if (authority.snapshot === 'checking') return 'Checking';
  const currentCount = model.activeJobs.filter((job) => (
    getActivityReceiptAuthority(authority, job) === 'current'
  )).length;
  const commandAcceptedCount = model.activeJobs.filter((job) => (
    getActivityReceiptAuthority(authority, job) === 'command-accepted'
  )).length;
  const unknownOutcomeCount = model.activeJobs.filter((job) => (
    getActivityReceiptAuthority(authority, job) === 'command-outcome-unknown'
  )).length;
  const staleVersionCount = model.activeJobs.filter((job) => (
    getActivityReceiptAuthority(authority, job) === 'command-version-stale'
  )).length;
  if (model.activeJobs.length === 0 && authority.snapshot === 'current') return 'Up to date';
  if (model.activeJobs.length > 0 && unknownOutcomeCount === model.activeJobs.length) return 'Not confirmed';
  if (model.activeJobs.length > 0 && commandAcceptedCount === model.activeJobs.length) return 'Request received';
  if (model.activeJobs.length > 0 && staleVersionCount === model.activeJobs.length) return 'Has changed';
  if (commandAcceptedCount > 0 || unknownOutcomeCount > 0 || staleVersionCount > 0) return 'Not all confirmed';
  if (currentCount === model.activeJobs.length) return 'Up to date';
  if (currentCount === 0) return 'May be out of date';
  return 'Partly up to date';
}

function getInProgressDetail(model: ActivityModel, authority: ActivityAuthorityState): string | null {
  const count = model.activeJobs.length;
  const currentCount = model.activeJobs.filter((job) => (
    getActivityReceiptAuthority(authority, job) === 'current'
  )).length;
  const commandAcceptedCount = model.activeJobs.filter((job) => (
    getActivityReceiptAuthority(authority, job) === 'command-accepted'
  )).length;
  const unknownOutcomeCount = model.activeJobs.filter((job) => (
    getActivityReceiptAuthority(authority, job) === 'command-outcome-unknown'
  )).length;
  const staleVersionCount = model.activeJobs.filter((job) => (
    getActivityReceiptAuthority(authority, job) === 'command-version-stale'
  )).length;
  if (authority.snapshot === 'current') {
    if (currentCount === count) return null;
    if (commandAcceptedCount > 0 || unknownOutcomeCount > 0 || staleVersionCount > 0) {
      const lastKnownCount = count
        - currentCount
        - commandAcceptedCount
        - unknownOutcomeCount
        - staleVersionCount;
      return [
        `${currentCount} up to date`,
        ...(commandAcceptedCount > 0 ? [`${commandAcceptedCount} request received`] : []),
        ...(unknownOutcomeCount > 0 ? [`${unknownOutcomeCount} not confirmed`] : []),
        ...(staleVersionCount > 0 ? [`${staleVersionCount} changed`] : []),
        ...(lastKnownCount > 0 ? [`${lastKnownCount} may be out of date`] : []),
      ].join(' · ');
    }
    return `${currentCount} of ${count} up to date`;
  }
  if (authority.snapshot === 'checking') {
    return 'The buttons work on tasks that are up to date.';
  }
  return 'SideLink could not check. The buttons work on tasks that are up to date.';
}

function getRecentOutcomesDetail(model: ActivityModel, authority: ActivityAuthorityState): string {
  const visibleJobs = model.historyGroups.flatMap((group) => group.jobs);
  const currentCount = visibleJobs.filter((job) => (
    getActivityReceiptAuthority(authority, job) === 'current'
  )).length;
  switch (authority.snapshot) {
    case 'current':
      return currentCount === visibleJobs.length
        ? 'The last 15, by the day they were started.'
        : 'The last 15. Some may be out of date, and say so.';
    case 'checking':
      return 'Checking. Some may be out of date.';
    case 'last-known':
      return 'The last 15 SideLink knows of. You can retry after the next check that succeeds.';
  }
}

function getNoPriorityReceiptCopy(authority: ActivityAuthorityState): string {
  return authority.snapshot === 'current'
    ? 'Nothing in progress'
    : authority.snapshot === 'checking'
      ? 'Checking'
      : 'Nothing at the last check';
}

function getEmptyInProgressCopy(authority: ActivityAuthorityState): string {
  switch (authority.snapshot) {
    case 'current':
      return 'Nothing is being installed or renewed.';
    case 'checking':
      return 'Checking what is in progress…';
    case 'last-known':
      return 'Nothing was in progress at the last check.';
  }
}

function getEmptyInProgressState(authority: ActivityAuthorityState): string {
  switch (authority.snapshot) {
    case 'current': return 'Ready';
    case 'checking': return 'Checking';
    case 'last-known': return 'May be out of date';
  }
}

function VerifyAppHint() {
  const [dismissed, setDismissed] = useState(() => {
    try { return localStorage.getItem(VERIFY_HINT_DISMISSED_KEY) === '1'; } catch { return false; }
  });

  if (dismissed) return null;

  return (
    <div className="sl-activity-hint">
      <p><strong>First install on a device?</strong> If it asks you to verify the app, open Settings → General → VPN &amp; Device Management there and trust your Apple Account.</p>
      <button
        type="button"
        onClick={() => {
          setDismissed(true);
          try { localStorage.setItem(VERIFY_HINT_DISMISSED_KEY, '1'); } catch {}
        }}
        className="sl-activity-text-action"
        aria-label="Dismiss this hint"
      >
        Dismiss
      </button>
    </div>
  );
}
