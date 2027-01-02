import { useState } from 'react';
import { api } from '../lib/api';
import { getErrorMessage } from '../lib/errors';
import { FormError } from './ErrorBox';
import { LoadError } from './LoadedList';
import { useToast } from './Toast';
import { useElectron } from '../hooks/useElectron';
import { HelperPairingPanel } from './HelperPairingPanel';
import { iphoneApp, runWork } from '../lib/library-transfers';
import { lists } from '../lib/lists';
import { problemOf, useLoad, valueOf } from '../lib/loads';
import { useStore } from '../lib/store';

const TEAM_SOURCE_LABELS: Record<string, string> = {
  request: 'typed in here',
  env: 'the setting SIDELINK_TEAM_ID',
  'apple-account-authenticated': 'the Apple Account you are signed in with',
  'apple-account-any': 'a saved Apple Account',
  'xcode-signing-identity': 'Xcode',
};

// ─── Shared sub-components ──────────────────────────────────────────

function SigningTeamSection({
  detectedTeamId,
  detectedTeamIdSource,
  overrideTeamId,
  setOverrideTeamId,
  teamId,
  setTeamId,
}: {
  detectedTeamId: string | null | undefined;
  detectedTeamIdSource: string | null | undefined;
  overrideTeamId: boolean;
  setOverrideTeamId: (v: boolean) => void;
  teamId: string;
  setTeamId: (v: string) => void;
}) {
  const source = TEAM_SOURCE_LABELS[detectedTeamIdSource ?? ''];
  return (
    <div className="space-y-3 rounded-[24px] border border-[var(--sl-border)] bg-[linear-gradient(180deg,rgba(14,165,233,0.08),rgba(255,255,255,0.02))] p-4 sm:p-5">
      <div>
        <p className="text-[11px] font-semibold uppercase tracking-[0.18em] text-[var(--sl-muted)]">Apple team</p>
        <p className="mt-2 font-mono text-sm text-[var(--sl-text)]">{detectedTeamId ?? 'Not known'}</p>
        {source && <p className="mt-1 text-[11px] text-[var(--sl-muted)]">From {source}</p>}
      </div>

      <label className="flex items-center gap-2 text-xs text-[var(--sl-muted)]">
        <input
          type="checkbox"
          checked={overrideTeamId}
          onChange={(event) => setOverrideTeamId(event.target.checked)}
          className="h-4 w-4 rounded border-[var(--sl-border)] bg-transparent text-[var(--sl-accent)] focus:ring-[var(--sl-accent)]"
        />
        Use another team ID
      </label>

      {overrideTeamId && (
        <div>
          <label className="mb-1.5 block text-xs text-[var(--sl-muted)]">Team ID</label>
          <input
            placeholder="XXXXXXXXXX"
            value={teamId}
            onChange={(event) => setTeamId(event.target.value.toUpperCase())}
            className="sl-input max-w-full sm:max-w-xs font-mono uppercase"
          />
        </div>
      )}
    </div>
  );
}

function ActionButtons({
  onProvision,
  running,
  secondaryAction,
  className = '',
}: {
  onProvision: () => void;
  running: boolean;
  secondaryAction: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={`grid gap-2 min-[420px]:grid-cols-2 ${className}`}>
      <button
        onClick={onProvision}
        disabled={running}
        className="sl-btn-secondary flex items-center justify-center gap-2"
      >
        {running && <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-white/30 border-t-white" />}
        {running ? 'Adding\u2026' : 'Add to Library'}
      </button>
      {secondaryAction}
    </div>
  );
}

function HelperStatus({ label, ok }: { label: string; ok: boolean }) {
  return (
    <div className={`rounded-lg border px-2.5 py-2 ${ok ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200' : 'border-amber-500/30 bg-amber-500/10 text-amber-200'}`}>
      <p className="font-medium">{label}</p>
      <p className="mt-0.5 text-[11px]">{ok ? 'Ready' : 'Missing'}</p>
    </div>
  );
}

// ─── Main component ─────────────────────────────────────────────────

export function HelperControlPanel({ embedded = false }: { embedded?: boolean }) {
  const { toast } = useToast();
  const { info } = useElectron();
  /** Null until somebody types in it. What they empty stays empty. */
  const [typedTeamId, setTypedTeamId] = useState<string | null>(null);
  const [overrideTeamId, setOverrideTeamId] = useState(false);
  const { isRunning: running = false, problem: addProblem = '' } = useStore(iphoneApp).add ?? {};
  const health = useLoad(lists.health);
  const data = valueOf(health, null);
  const error = problemOf(health);
  const [isChecking, setChecking] = useState(false);
  const refresh = async () => {
    setChecking(true);
    await lists.health.read();
    setChecking(false);
  };

  const doctor = data?.helper.doctor ?? null;
  const pairing = data?.helper.pairing ?? null;
  const readinessIssues = data?.readiness.issues ?? [];

  const teamId = typedTeamId ?? doctor?.detectedTeamId ?? '';

  const ensureHelper = async () => {
    const outcome = await runWork(iphoneApp, 'add', () => api.ensureHelperIpa(overrideTeamId ? teamId.trim() || undefined : undefined), (cause) => getErrorMessage(cause, 'The iPhone app was not added to Library'));
    if (!outcome) return;
    if (!outcome.ok) {
      if (!iphoneApp.isWatched) toast('error', 'The iPhone app was not added to Library. Settings says why.');
      return;
    }
    const { data: helper } = outcome.value;
    toast('success', helper?.built
      ? `The iPhone app was built and is in Library as ${helper.importedIpa.bundleName}`
      : `The iPhone app is in Library as ${helper?.importedIpa.bundleName ?? 'SidelinkHelper'}`);
    await refresh();
  };

  const platform = doctor?.platform ?? info.platform;
  const canBuild = platform === 'darwin';

  const pairingSubtitle = pairing?.paired
    ? `Paired ${pairing.tokenSource === 'env' ? 'through the setting SIDELINK_HELPER_TOKEN' : 'with a code'}${pairing.pairedAt ? ` on ${new Date(pairing.pairedAt).toLocaleString()}` : ''}.`
    : 'Open SideLink on your iPhone and enter this code, or scan the QR code.';

  const signingTeamProps = {
    detectedTeamId: doctor?.detectedTeamId,
    detectedTeamIdSource: doctor?.detectedTeamIdSource,
    overrideTeamId,
    setOverrideTeamId,
    teamId,
    setTeamId: setTypedTeamId,
  };

  const body = (
    <div className={`space-y-4 ${embedded ? 'p-0' : 'p-4 sm:p-5'}`}>
      {health.state === 'loading' ? (
        <p className="text-xs text-[var(--sl-muted)]">Checking the iPhone app...</p>
      ) : (
        <>
          {/* Without an answer nobody knows what is missing and what works. */}
          {doctor && <>
          <div className="grid gap-2 text-xs min-[430px]:grid-cols-2">
            <HelperStatus label="App file" ok={!!doctor?.helperIpaExists} />
            <HelperStatus label="xcodebuild" ok={!!doctor?.hasXcodebuild || !canBuild} />
            <HelperStatus label="Xcode project" ok={!!doctor?.xcodeProjectExists || !!doctor?.projectYmlExists} />
            <HelperStatus label="xcodegen" ok={!!doctor?.hasXcodegen || !!doctor?.xcodeProjectExists || !canBuild} />
          </div>

          {doctor.appleAuthReady !== undefined && <div className={`rounded-2xl border px-4 py-3 text-xs leading-5 ${doctor.appleAuthReady === false ? 'border-amber-500/30 bg-amber-500/10 text-amber-100' : 'border-emerald-500/20 bg-emerald-500/[0.06] text-emerald-100'}`}>
            <p className="font-semibold uppercase tracking-[0.18em]">Signing in to Apple</p>
            <p className="mt-2">
              {doctor.appleAuthReady === false
                ? (doctor.appleAuthError ?? 'The part of SideLink that signs in to Apple does not work.')
                : 'The part of SideLink that signs in to Apple works.'}
            </p>
          </div>}

          {readinessIssues.length > 0 && (
            <div className="rounded-2xl border border-amber-500/20 bg-amber-500/[0.06] px-4 py-3 text-xs leading-6 text-amber-100">
              {readinessIssues.map((issue) => (
                <p key={issue}>{issue}</p>
              ))}
            </div>
          )}

          {canBuild && <SigningTeamSection {...signingTeamProps} />}

          {!canBuild && (
            <p className="rounded-2xl border border-[var(--sl-border)] bg-[var(--sl-surface-soft)] p-3 text-xs leading-5 text-[var(--sl-muted)]">
              Building the iPhone app needs a Mac with Xcode. Here SideLink uses a ready-made one, if it has one.
            </p>
          )}

          <FormError id="iphone-app-error" title="The iPhone app was not added to Library" message={addProblem} />
          <ActionButtons
            onProvision={ensureHelper}
            running={running}
            className="xl:flex xl:flex-wrap"
            secondaryAction={
              <button
                onClick={() => { void refresh(); }}
                disabled={isChecking}
                className="sl-btn-ghost justify-center xl:justify-start"
              >
                Refresh
              </button>
            }
          />

          </>}

          <HelperPairingPanel
            paired={!!pairing?.paired}
            compact={false}
            title={pairing?.paired ? 'Pair again, or move to another iPhone' : 'Pair your iPhone'}
            subtitle={pairingSubtitle}
          />

          {doctor?.helperIpaPath && (
            <p className="text-[11px] text-[var(--sl-muted)]">
              App file: <span className="font-mono text-[var(--sl-text)]">{doctor.helperIpaPath}</span>
            </p>
          )}
        </>
      )}
    </div>
  );

  if (embedded) {
    return body;
  }

  return (
    <section className="sl-card min-w-0 overflow-hidden p-0">
      <div className="border-b border-[var(--sl-border)] bg-[linear-gradient(180deg,rgba(255,255,255,0.03),transparent)] px-4 py-4 sm:px-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="text-[14px] font-semibold tracking-tight text-[var(--sl-text)]">iPhone app</h3>
            <p className="mt-1 max-w-lg text-[12px] leading-5 text-[var(--sl-muted)]">Shows what is due, and starts installs and renewals from your iPhone.</p>
          </div>
          {pairing && <span className={`rounded-full border px-3 py-1 text-[10px] font-semibold uppercase tracking-[0.16em] sm:text-[11px] ${pairing.paired ? 'border-emerald-400/20 bg-emerald-400/10 text-emerald-200' : 'border-sky-400/20 bg-sky-400/10 text-sky-200'}`}>
            {pairing.paired ? 'Paired' : 'Not paired'}
          </span>}
        </div>
      </div>

      {error && <LoadError what="The state of the iPhone app" problem={error} whenOld={doctor && 'What you see here is from before.'} onRetry={refresh} className="m-4 mb-0 sm:m-5 sm:mb-0" />}

      {body}
    </section>
  );
}
