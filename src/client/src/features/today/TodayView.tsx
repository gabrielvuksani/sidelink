import { Link } from 'react-router-dom';
import type { SSEState } from '../../hooks/useSSE';
import { LoadErrors } from '../../components/LoadedList';
import { lists } from '../../lib/lists';
import { useSharedTick } from '../../hooks/useSharedTick';
import { timeLeft } from '../../lib/time-left';
import { nothingDoneLabel } from '../../../../shared/constants';
import { formatSpan } from '../../../../shared/format-day';
import { dailyOperationsTargetPath, type TodayAction, type TodayModel } from './today-model';

const transportCopy: Record<SSEState, string> = {
  connected: 'On',
  connecting: 'Reconnecting',
  disconnected: 'Off',
};

const readinessCopy: Record<TodayModel['readiness']['status'], string> = {
  checking: 'Not checked yet',
  ready: 'Ready',
  attention: 'Setup needs attention',
};

const actionPriorityCopy: Record<TodayAction['tone'], string> = {
  critical: 'Act now',
  warning: 'Review soon',
  info: 'Set up',
};

const operationStatusCopy: Record<TodayModel['operations'][number]['status'], string> = {
  queued: 'Queued',
  running: 'In progress',
  waiting_2fa: 'Needs a code',
  completed: 'Completed',
  failed: 'Failed',
};

export function TodayView({
  model,
  sseState,
  lastUpdatedAt,
  onRefresh,
  refreshing,
}: {
  model: TodayModel;
  sseState: SSEState;
  lastUpdatedAt: number | null;
  onRefresh: () => void;
  refreshing: boolean;
}) {
  return (
    <div className="sl-today animate-fadeIn">
      <section className="sl-today-hero" aria-labelledby="today-heading">
        <div className="sl-today-hero-main">
          <div className="min-w-0">
            <p className="sl-kicker">Today</p>
            <h1 id="today-heading" className="sl-today-title">{model.headline}</h1>
            <p className="sl-today-summary">{model.summary}</p>
          </div>
          <div className="sl-today-hero-actions">
            <span className="sl-today-client-receipt">
              Checked <RelativeTime timestamp={lastUpdatedAt} />
            </span>
            <div className="flex shrink-0 flex-wrap gap-2 sm:justify-end">
              <button onClick={onRefresh} disabled={refreshing} className="sl-btn-ghost sl-btn-sm disabled:opacity-50">
                {refreshing ? 'Checking…' : 'Check now'}
              </button>
            </div>
          </div>
        </div>

        <div className="sl-authority-strip" aria-label="Status">
          <AuthorityFact
            label="Live updates"
            value={transportCopy[sseState]}
            state={`transport-${sseState}`}
          />
          <AuthorityFact
            label={sseState === 'connected' ? 'Data from' : 'Last known'}
            value={<SnapshotAge generatedAt={model.generatedAt} />}
          />
        </div>
      </section>

      <LoadErrors of={[lists.today]} />

      <div className="sl-today-grid">
        <div className="space-y-4 sm:space-y-5">
          <AttentionSection actions={model.actions} />
          <OperationsSection model={model} />
          <PressureSection model={model} />
        </div>

        <aside className="space-y-4 sm:space-y-5" aria-label="Overview">
          <FleetSection model={model} />
          <ReadinessSection model={model} />
          <RecentSection model={model} />
        </aside>
      </div>
    </div>
  );
}

function AuthorityFact({
  label,
  value,
  state,
}: {
  label: string;
  value: React.ReactNode;
  state?: string;
}) {
  return (
    <div className="sl-authority-fact">
      <span className="sl-authority-label">{label}</span>
      <span className={`sl-authority-value ${state ? `sl-authority-value-${state}` : ''}`}>{value}</span>
    </div>
  );
}

function SectionHeading({ id, eyebrow, title, detail }: { id: string; eyebrow: string; title: string; detail: string | null }) {
  return (
    <div className="sl-section-heading mb-4 flex flex-wrap items-end justify-between gap-2">
      <div>
        <p className="sl-kicker">{eyebrow}</p>
        <h2 id={id} className="mt-1 text-[16px] font-semibold tracking-tight text-[var(--sl-text)]">{title}</h2>
      </div>
      {detail && <p className="sl-section-detail max-w-sm text-right text-[11px] leading-5 text-[var(--sl-muted)]">{detail}</p>}
    </div>
  );
}

function AttentionSection({ actions }: { actions: TodayAction[] }) {
  if (actions.length === 0) {
    return (
      <section className="sl-status-panel sl-status-panel-ready" aria-labelledby="attention-heading">
        <div className="flex items-start gap-3">
          <span className="sl-status-mark sl-status-mark-ready"><CheckIcon /></span>
          <div>
            <p className="sl-kicker">To do</p>
            <h2 id="attention-heading" className="mt-1 text-[16px] font-semibold text-[var(--sl-text)]">Nothing needs you</h2>
            <p className="mt-1 text-[12px] leading-5 text-[var(--sl-muted)]">SideLink tells you here when an app, an Apple Account or a device does.</p>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section className="sl-panel" aria-labelledby="attention-heading">
      <SectionHeading
        id="attention-heading"
        eyebrow="To do"
        title="Needs you"
        detail={actions.length > 1 ? 'Most important first.' : null}
      />
      <div className="sl-ledger-list">
        {actions.map((item, index) => {
          const className = `sl-action-row sl-action-row-${item.tone}`;
          const content = (
            <>
              <span className="sl-ledger-index" aria-hidden="true">{String(index + 1).padStart(2, '0')}</span>
              <span className="sl-action-copy">
                <span className={`sl-action-priority sl-action-priority-${item.tone}`}>{actionPriorityCopy[item.tone]}</span>
                <span className="block text-[13px] font-semibold text-[var(--sl-text)]">{item.title}</span>
                <span className="mt-0.5 block whitespace-pre-line text-[12px] leading-5 text-[var(--sl-muted)] [overflow-wrap:anywhere]">{item.detail}</span>
              </span>
            </>
          );
          return item.to === null
            ? <div key={item.id} className={className}>{content}</div>
            : (
              <Link key={item.id} to={item.to} className={className}>
                {content}
                <span className="sl-row-action">{item.action} <span aria-hidden="true">→</span></span>
              </Link>
            );
        })}
      </div>
    </section>
  );
}

function OperationsSection({ model }: { model: TodayModel }) {
  return (
    <section className="sl-panel" aria-labelledby="operations-heading">
      <SectionHeading
        id="operations-heading"
        eyebrow="In progress"
        title="Installs and renewals"
        detail="They go on when you close this window."
      />
      {model.operations.length === 0 ? (
        <div className="sl-empty-row">
          <span>Nothing is being installed or renewed.</span>
          <Link to="/install">View activity</Link>
        </div>
      ) : (
        <div className="sl-receipt-list">
          {model.operations.map((operation, index) => (
            <Link key={operation.jobId} to={dailyOperationsTargetPath(operation.target)} className="sl-operation-row">
              <span className="sl-receipt-index" aria-hidden="true">{String(index + 1).padStart(2, '0')}</span>
              <span className="sl-operation-copy">
                <span className="sl-receipt-meta">
                  <span>{formatOperation(operation.operation)}</span>
                  <span>{operation.deviceName}</span>
                  <span className="font-mono">#{operation.jobId.slice(0, 8)}</span>
                </span>
                <span className="block truncate text-[13px] font-semibold text-[var(--sl-text)]">{operation.title}</span>
                <span className="mt-0.5 block text-[11px] text-[var(--sl-muted)]">{operation.detail}</span>
              </span>
              <OperationStatus operation={operation} />
            </Link>
          ))}
        </div>
      )}
    </section>
  );
}

function PressureSection({ model }: { model: TodayModel }) {
  const pressuredQuotas = model.quotaPressure.filter((usage) => usage.tone !== 'healthy');
  return (
    <section className="sl-panel" aria-labelledby="pressure-heading">
      <SectionHeading
        id="pressure-heading"
        eyebrow="Coming up"
        title="Expiry and Apple's limits"
        detail={`Apps are due for renewal ${formatSpan(model.renewalWindowMs)} before they expire.`}
      />
      <div className="sl-pressure-columns">
        <div className="sl-pressure-column">
          <div className="mb-3 flex items-center justify-between gap-2">
            <h3 className="text-[12px] font-semibold text-[var(--sl-text)]">Installed apps</h3>
            <Link to="/installed" className="text-[11px] text-[var(--sl-muted)] hover:text-[var(--sl-text)]">View apps</Link>
          </div>
          {model.expiryPressure.length === 0 ? (
            <p className="text-[12px] leading-5 text-[var(--sl-muted)]">
              No active app needs renewing in the next {formatSpan(model.renewalWindowMs)}.
            </p>
          ) : (
            <div className="sl-pressure-list">
              {model.expiryPressure.slice(0, 4).map((app) => (
                <div key={app.installedAppId} className="sl-pressure-row">
                  <span className="min-w-0 truncate text-[var(--sl-text)]">{app.appName}</span>
                  <span className={`sl-pressure-state sl-pressure-state-${app.recoveryInFlight ? 'active' : app.certificateEnded || app.expired ? 'critical' : 'warning'}`}>
                    {app.recoveryInFlight ? 'Renewal started' : app.certificateEnded ? 'May not open' : app.expired ? 'Expired' : timeLeft(app.expiresAt)}
                  </span>
                </div>
              ))}
              {model.dueNextSteps.map((text) => <p key={text} className="mt-2 text-[12px] leading-5 text-[var(--sl-muted)]">{text}</p>)}
            </div>
          )}
        </div>

        <div className="sl-pressure-column">
          <div className="mb-3 flex items-center justify-between gap-2">
            <h3 className="text-[12px] font-semibold text-[var(--sl-text)]">New App IDs this week</h3>
            <Link to="/apple" className="text-[11px] text-[var(--sl-muted)] hover:text-[var(--sl-text)]">View Apple Account</Link>
          </div>
          {model.quotaAvailability === 'unknown' ? (
            <p className="text-[12px] leading-5 text-[var(--sl-muted)]">SideLink has not checked this yet.</p>
          ) : model.quotaPressure.length === 0 ? (
            <p className="text-[12px] leading-5 text-[var(--sl-muted)]">No weekly limit is known for your Apple Accounts.</p>
          ) : (
            <div className="space-y-3">
              {(pressuredQuotas.length > 0 ? pressuredQuotas : model.quotaPressure.slice(0, 2)).map((usage, index) => (
                <div key={usage.accountId}>
                  <div className="mb-1.5 flex justify-between gap-2 text-[11px]">
                    <span className="truncate text-[var(--sl-muted)]">Apple Account {index + 1}</span>
                    <span className={`sl-pressure-state sl-pressure-state-${usage.tone === 'healthy' ? 'neutral' : 'warning'}`}>{usage.used} of {usage.limit}</span>
                  </div>
                  <div className="sl-pressure-meter" aria-hidden="true">
                    <div className={`sl-pressure-meter-fill sl-pressure-meter-fill-${usage.tone}`} style={{ width: `${Math.min(100, Math.round(usage.ratio * 100))}%` }} />
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

function FleetSection({ model }: { model: TodayModel }) {
  const metrics = [
    { label: 'Apple Accounts', value: `${model.fleet.accounts.active}/${model.fleet.accounts.total}`, detail: 'ready to use', to: '/apple' },
    {
      label: 'Devices',
      value: `${model.fleet.devices.online}/${model.fleet.devices.detected}`,
      detail: `connected, ${model.fleet.devices.paired} paired`,
      to: '/devices',
    },
    { label: 'Apps', value: `${model.fleet.apps.active}`, detail: `active, ${model.fleet.apps.total} in all`, to: '/installed' },
    { label: 'Library', value: `${model.fleet.library.total}`, detail: 'app files', to: '/apps' },
  ];
  return (
    <section className="sl-panel sl-rail-panel" aria-labelledby="fleet-heading">
      <SectionHeading id="fleet-heading" eyebrow="Overview" title="What you have" detail={null} />
      <div className="sl-fleet-ledger">
        {metrics.map((metric) => (
          <Link key={metric.label} to={metric.to} className="sl-fleet-row">
            <span className="sl-fleet-label">{metric.label}</span>
            <span className="sl-fleet-detail">{metric.detail}</span>
            <span className="sl-fleet-value">{metric.value}</span>
          </Link>
        ))}
      </div>
    </section>
  );
}

function ReadinessSection({ model }: { model: TodayModel }) {
  const statusLabel = readinessCopy[model.readiness.status];
  // The line above the list already says how the pairing stands.
  const issues = model.readiness.issues.filter(({ code }) => code !== 'helper_unpaired');
  return (
    <section className="sl-panel sl-rail-panel" aria-labelledby="readiness-heading">
      <div className="flex items-start gap-3">
        <span className={`sl-status-mark ${model.readiness.status === 'ready' ? 'sl-status-mark-ready' : model.readiness.status === 'checking' ? 'sl-status-mark-info' : 'sl-status-mark-warning'}`}>
          {model.readiness.status === 'ready' ? <CheckIcon /> : <PulseIcon />}
        </span>
        <div className="min-w-0 flex-1">
          <p className="sl-kicker">Your computer</p>
          <h2 id="readiness-heading" className="mt-1 text-[14px] font-semibold text-[var(--sl-text)]">{statusLabel}</h2>
          <p className="mt-1 text-[12px] leading-5 text-[var(--sl-muted)]">
            {model.readiness.helperPairing === 'unknown'
              ? 'SideLink has not checked yet whether an iPhone is paired.'
              : model.readiness.helperPairing === 'paired'
                ? 'The iPhone app is paired.'
                : 'The iPhone app is not paired.'}
          </p>
        </div>
      </div>
      {issues.length > 0 && (
        <ul className="mt-4 space-y-1.5 border-t border-[var(--sl-border)] pt-4 text-[11px] leading-5 text-[var(--sl-muted)]">
          {issues.slice(0, 3).map((issue) => <li key={issue.code}>• {issue.title}</li>)}
        </ul>
      )}
      <Link to="/settings" className="mt-4 inline-flex text-[11px] font-semibold text-[var(--sl-text)]">Review setup <span className="ml-1" aria-hidden="true">→</span></Link>
    </section>
  );
}

function RecentSection({ model }: { model: TodayModel }) {
  return (
    <section className="sl-panel sl-rail-panel" aria-labelledby="recent-heading">
      <SectionHeading id="recent-heading" eyebrow="Finished" title="Recent results" detail={null} />
      {model.recentOutcomes.length === 0 ? (
        <p className="text-[12px] leading-5 text-[var(--sl-muted)]">Finished installs and renewals show up here.</p>
      ) : (
        <div className="sl-recent-list">
          {model.recentOutcomes.map((job) => (
            <Link key={job.jobId} to={dailyOperationsTargetPath(job.target)} className="sl-recent-row">
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[12px] font-medium text-[var(--sl-text)]">{job.title}</span>
                <span className="mt-0.5 block font-mono text-[10px] text-[var(--sl-muted)]">#{job.jobId.slice(0, 8)}</span>
              </span>
              <OperationStatus operation={job} />
            </Link>
          ))}
        </div>
      )}
    </section>
  );
}

function RelativeTime({ timestamp }: { timestamp: number | null }) {
  useSharedTick(1_000);
  if (timestamp === null || !Number.isFinite(timestamp)) return <>not yet</>;
  const seconds = Math.max(0, Math.floor((Date.now() - timestamp) / 1_000));
  if (seconds < 5) return <>just now</>;
  if (seconds < 60) return <>{seconds}s ago</>;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return <>{minutes}m ago</>;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return <>{hours}h ago</>;
  return <>{Math.floor(hours / 24)}d ago</>;
}

function SnapshotAge({ generatedAt }: { generatedAt: string }) {
  const timestamp = Date.parse(generatedAt);
  if (!Number.isFinite(timestamp)) return <>time unknown</>;
  return <RelativeTime timestamp={timestamp} />;
}

function OperationStatus({ operation: { status, outcome, outcomeReason } }: { operation: Pick<TodayModel['operations'][number], 'status' | 'outcome' | 'outcomeReason'> }) {
  if (outcome === 'not_needed') return <span className="sl-operation-status">{nothingDoneLabel(outcomeReason)}</span>;
  return <span className={`sl-operation-status sl-operation-status-${status}`}>{operationStatusCopy[status]}</span>;
}

function formatOperation(operation: TodayModel['operations'][number]['operation']): string {
  return { install: 'Install', refresh: 'Renewal', reactivation: 'Reactivation', repair: 'Renewal' }[operation];
}

function CheckIcon() {
  return <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="m5 12 4 4L19 6" /></svg>;
}

function PulseIcon() {
  return <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}><path strokeLinecap="round" strokeLinejoin="round" d="M3 12h4l2-6 4 12 2-6h6" /></svg>;
}
