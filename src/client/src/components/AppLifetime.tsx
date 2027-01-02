import { endTime } from '../lib/time-left';
import { installAgainText } from '../../../shared/renewal-due';
import type { AutoRefreshState, InstalledApp } from '../../../shared/types';

/** Nothing goes on by itself here, so the sentence has to stand out from the ones that only tell. */
const YOUR_TURN: ReadonlySet<AutoRefreshState['waitsFor']> = new Set(['sign-in', 'unlock', 'certificate', 'owner']);

/** What a free Apple Account gives an app. One that lasts longer has a full bar until its last week. */
const WEEK_MS = 7 * 86_400_000;

type App = Pick<InstalledApp, 'expiresAt' | 'certificateEndedAt' | 'mustInstallAgain'>;

/** How long an app still works, what happens next, and how the last renewal went. */
export function AppLifetime({ app, state }: { app: App; state: AutoRefreshState | undefined }) {
  const reason = state?.failureReason;
  // The card offers to install it again on any day, also while the times still load, so what that costs stands there too.
  const nextStep = app.mustInstallAgain && !state?.refreshInProgress ? installAgainText(app.mustInstallAgain) : state?.nextStep;
  return (
    <>
      {/* Without its certificate no day count is true. */}
      {app.certificateEndedAt
        ? <p className="mt-3 text-[12px] leading-relaxed text-red-400">This app may not open. The certificate it was signed with has ended. {state || nextStep ? nextStep : 'A renewal fixes that.'}</p>
        : <>
          <ExpiryBar app={app} isDue={state?.isDue ?? false} />
          {nextStep && <p className={`mt-2 text-[12px] leading-relaxed ${YOUR_TURN.has(state?.waitsFor ?? null) ? 'text-amber-400' : 'text-[var(--sl-muted)]'}`}>{nextStep}</p>}
        </>}
      {(state?.lastRefreshAt || reason) && (
        <div className="mt-2 flex flex-col gap-1 text-[11px] text-[var(--sl-muted)] sm:flex-row sm:items-baseline sm:gap-3">
          {state?.lastRefreshAt && <span className="shrink-0">Last renewed: {new Date(state.lastRefreshAt).toLocaleString()}</span>}
          {/* A reason can be a list with an address in it. */}
          {reason && <span className="min-w-0 whitespace-pre-line break-words text-red-400">{reason}</span>}
        </div>
      )}
    </>
  );
}

function ExpiryBar({ app, isDue }: { app: App; isDue: boolean }) {
  const end = endTime(app.expiresAt);
  // The badge says that it is not known.
  if (end === null) return null;
  const msLeft = Math.max(0, end - Date.now());
  const color = msLeft === 0 ? 'bg-red-500' : isDue ? 'bg-amber-500' : 'bg-emerald-500';
  return (
    <div className="mt-3">
      <div className="flex items-center justify-between text-[11px] mb-1.5">
        <span className="text-[var(--sl-muted)] opacity-60">Expires {new Date(end).toLocaleDateString()}</span>
      </div>
      <div className="h-1 bg-[var(--sl-surface-soft)] rounded-full overflow-hidden">
        <div className={`h-full rounded-full transition-all ${color}`} style={{ width: `${Math.min(100, (msLeft / WEEK_MS) * 100).toFixed(1)}%` }} />
      </div>
    </div>
  );
}
