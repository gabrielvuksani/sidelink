import { useState, useEffect, useRef } from 'react';
import { api, notifyAuthStateReset } from '../lib/api';
import { getErrorMessage } from '../lib/errors';
import { describeRefreshAll } from '../lib/refresh-all';
import { getElectronAPI } from '../lib/electron';
import { useToast } from '../components/Toast';
import { isElectron } from '../lib/electron';
import { useElectron } from '../hooks/useElectron';
import { useSSE } from '../hooks/useSSE';
import { isUnderWay, shown, wasChangedElsewhere } from '../lib/draft';
import { lists } from '../lib/lists';
import { problemOf, useLoad } from '../lib/loads';
import { RenewalForm, savedRenewal } from '../lib/renewal-form';
import { describeQuestion, importNote, importSettings, replaceOwnSource, settingsImport, type ImportPart, type OwnSourceQuestion } from '../lib/settings-import';
import { useStore } from '../lib/store';
import { HelperControlPanel } from '../components/HelperControlPanel';
import { useConfirm } from '../components/ConfirmModal';
import { PageHeader, PasswordInput, TabBar } from '../components/Shared';
import { LoadError } from '../components/LoadedList';
import { DEFAULTS } from '../../../shared/constants';
import type { ResetScope, SchedulerSnapshot } from '../../../shared/types';

const TABS = [
  { id: 'automation', label: 'Automation' },
  { id: 'security', label: 'Security' },
  { id: 'system', label: 'System' },
] as const;

export default function SettingsPage() {
  const [tab, setTab] = useState('automation');
  return (
    <div className="sl-page animate-fadeIn">
      <PageHeader
        eyebrow="Settings"
        title="How SideLink works"
        description="Renewals, the iPhone app, your password and updates."
      />

      <TabBar tabs={[...TABS]} active={tab} onChange={setTab} label="Settings">

      {tab === 'automation' && (
        <>
          <div className="grid gap-4 xl:grid-cols-[minmax(0,1.02fr),minmax(420px,0.98fr)] 2xl:grid-cols-[minmax(0,1fr),minmax(520px,0.95fr)]">
            <SchedulerSettings />
            <HelperControlPanel />
          </div>
          <div className="grid gap-4 xl:grid-cols-2 mt-4">
            <WebhookSettings />
          </div>
        </>
      )}

      {tab === 'security' && (
        <div className="grid gap-4 xl:grid-cols-2">
          <PasswordChange />
        </div>
      )}

      {tab === 'system' && (
        <>
          <div className="grid gap-4 xl:grid-cols-2">
            {isElectron && <AppUpdateSection />}
            <SystemInfo />
            <ExportImportSection />
          </div>
          {isElectron && <DesktopResetSection />}
        </>
      )}
      </TabBar>
    </div>
  );
}

function Panel({ title, subtitle, children }: { title: string; subtitle?: string; children: React.ReactNode }) {
  return (
    <section className="sl-card overflow-hidden p-0">
      <div className="border-b border-[var(--sl-border)] bg-[linear-gradient(180deg,rgba(255,255,255,0.03),transparent)] px-5 py-4">
        <h3 className="text-[14px] font-semibold tracking-tight text-[var(--sl-text)]">{title}</h3>
        {subtitle && <p className="mt-1 max-w-lg text-[12px] leading-5 text-[var(--sl-muted)]">{subtitle}</p>}
      </div>
      <div className="p-5">
        {children}
      </div>
    </section>
  );
}

function MetricChip({ label, value, tone }: { label: string; value: string; tone: 'sky' | 'violet' | 'emerald' }) {
  const toneClass = {
    sky: 'border-sky-400/20 bg-sky-400/10 text-sky-100',
    violet: 'border-violet-400/20 bg-violet-400/10 text-violet-100',
    emerald: 'border-emerald-400/20 bg-emerald-400/10 text-emerald-100',
  }[tone];

  return (
    <div className={`rounded-2xl border px-4 py-3 backdrop-blur-sm ${toneClass}`}>
      <p className="text-[11px] font-semibold uppercase tracking-[0.18em] opacity-70">{label}</p>
      <p className="mt-1 text-[15px] font-semibold">{value}</p>
    </div>
  );
}

/** Stands where a form would until its saved settings are here. Without them, Save could undo what nobody has seen. */
function NotLoaded({ what, problem, onRetry }: { what: string; problem: string | null; onRetry: () => Promise<unknown> }) {
  return problem
    ? <LoadError what={what} problem={problem} onRetry={onRetry} />
    : <p className="text-xs text-[var(--sl-muted)]">Loading...</p>;
}

const RENEWAL_PANEL = { title: 'Automatic renewal', subtitle: 'SideLink can renew your apps before they expire.' };

function SchedulerSettings() {
  const load = useLoad(lists.renewalSettings);
  const [form] = useState(() => new RenewalForm());
  const draft = useStore(form.draft);
  const [runningNow, setRunningNow] = useState(false);
  const { toast } = useToast();
  const saved = load.state === 'loaded' ? savedRenewal(load.value) : null;

  useEffect(() => { void lists.renewalSettings.read(); }, []);
  // A paired phone can change the setting too.
  useSSE({ 'scheduler-update': (data) => lists.renewalSettings.arrived(data as SchedulerSnapshot) });
  useEffect(form.look, [form, saved?.version]);

  if (load.state !== 'loaded' || !saved) {
    return (
      <Panel title={RENEWAL_PANEL.title} subtitle={RENEWAL_PANEL.subtitle}>
        <NotLoaded what={lists.renewalSettings.what} problem={problemOf(load)} onRetry={() => lists.renewalSettings.read()} />
      </Panel>
    );
  }
  const { lastCheckAt } = load.value;
  const { enabled, checkIntervalMs } = shown(saved, draft);
  const saving = isUnderWay(draft);

  const save = async () => {
    const outcome = await form.save();
    if (!outcome) return;
    if (!outcome.ok) toast('error', getErrorMessage(outcome.cause, 'The settings were not saved'));
    else if (outcome.value.isChangedSince) toast('info', 'Settings saved. They were changed somewhere else after that, and you see how they are now.');
    else toast('success', 'Settings saved');
  };

  const runNow = async () => {
    setRunningNow(true);
    try {
      const res = await api.triggerRefreshAll();
      toast('info', describeRefreshAll(res.data));
    } catch (e: unknown) {
      toast('error', getErrorMessage(e, 'The renewals did not start'));
    } finally {
      setRunningNow(false);
    }
  };

  const nextCheckLabel = (): string | null => {
    if (!saved.values.enabled || !lastCheckAt) return null;
    const next = new Date(new Date(lastCheckAt).getTime() + saved.values.checkIntervalMs);
    const now = Date.now();
    const diffMs = next.getTime() - now;
    if (diffMs <= 0) return 'now';
    const mins = Math.ceil(diffMs / 60_000);
    if (mins < 60) return `in ${mins}m`;
    const hrs = Math.floor(mins / 60);
    const rem = mins % 60;
    return `in ${hrs}h ${rem}m`;
  };

  const nextCheck = nextCheckLabel();

  return (
    <Panel title={RENEWAL_PANEL.title} subtitle={RENEWAL_PANEL.subtitle}>
      <div className="space-y-4">
        {load.problem !== null && <LoadError what={lists.renewalSettings.what} problem={load.problem} whenOld={lists.renewalSettings.whenOld} onRetry={() => lists.renewalSettings.read()} />}
        <label className="flex items-center gap-3 rounded-xl border border-[var(--sl-border)] bg-[var(--sl-surface-soft)] px-3 py-2.5">
          <input
            type="checkbox"
            checked={enabled}
            onChange={e => form.change({ enabled: e.target.checked })}
            aria-describedby="sched-scope"
            className="h-4 w-4 rounded border-[var(--sl-border)] bg-transparent text-[var(--sl-accent)] focus:ring-[var(--sl-accent)]"
          />
          <span className="text-sm text-[var(--sl-text)]">Renew apps automatically</span>
        </label>
        <p id="sched-scope" className="text-xs leading-5 text-[var(--sl-muted)]">
          This counts for your computer and all paired devices. With it off, apps stop opening when they expire, unless you renew them yourself.
        </p>

        {wasChangedElsewhere(saved, draft) && (
          <p role="status" className="rounded-2xl border border-amber-500/20 bg-amber-500/[0.06] px-4 py-3 text-xs leading-5 text-amber-100">
            This was changed somewhere else. Automatic renewal is {saved.values.enabled ? 'on' : 'off'} now, and SideLink looks for due apps every {Math.round(saved.values.checkIntervalMs / 60_000)} minutes. What you changed here is not saved yet.
          </p>
        )}

        <div>
          <label htmlFor="sched-interval" className="mb-1.5 block text-xs text-[var(--sl-muted)]">Look for due apps every (minutes)</label>
          <input
            id="sched-interval"
            type="number"
            min={1}
            max={1440}
            value={Math.round(checkIntervalMs / 60_000)}
            onChange={e => form.change({ checkIntervalMs: Number(e.target.value) * 60_000 })}
            className="sl-input w-36"
          />
        </div>

        {nextCheck && (
          <p className="text-xs text-[var(--sl-muted)]">
            Next check: <span className="text-[var(--sl-text)]">{nextCheck}</span>
          </p>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <button
            onClick={save}
            disabled={saving}
            className="sl-btn-primary flex items-center gap-2"
          >
            {saving && <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-white/30 border-t-white" />}
            {saving ? 'Saving...' : 'Save'}
          </button>

          <button
            onClick={runNow}
            disabled={runningNow}
            className="sl-btn-ghost flex items-center gap-2"
          >
            {runningNow && <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-[var(--sl-muted)]/40 border-t-[var(--sl-muted)]" />}
            {runningNow ? 'Starting...' : 'Renew all now'}
          </button>

          <button
            onClick={() => form.change({ enabled: true, checkIntervalMs: DEFAULTS.schedulerCheckIntervalMs })}
            className="sl-btn-ghost text-[var(--sl-muted)]"
          >
            Reset to defaults
          </button>
        </div>
      </div>
    </Panel>
  );
}

function PasswordChange() {
  const [current, setCurrent] = useState('');
  const [newPwd, setNewPwd] = useState('');
  const [confirmPwd, setConfirmPwd] = useState('');
  const [loading, setLoading] = useState(false);
  const { toast } = useToast();

  const submit = async () => {
    if (newPwd !== confirmPwd) {
      toast('error', 'Passwords do not match');
      return;
    }
    if (newPwd.length < 8) {
      toast('error', 'The password needs at least 8 characters');
      return;
    }
    setLoading(true);
    try {
      await api.changePassword(current, newPwd);
      toast('success', 'Password changed. Sign in again.');
      notifyAuthStateReset('password-changed');
    } catch (e: unknown) {
      toast('error', getErrorMessage(e, 'The password was not changed'));
      setLoading(false);
    }
  };

  return (
    <Panel title="Password" subtitle="A new SideLink password signs you out everywhere.">
      <div className="space-y-3">
        <PasswordInput autoComplete="current-password" placeholder="Current password" value={current} onChange={setCurrent} />
        <PasswordInput autoComplete="new-password" placeholder="New password" value={newPwd} onChange={setNewPwd} />
        <PasswordInput autoComplete="new-password" placeholder="Confirm new password" value={confirmPwd} onChange={setConfirmPwd} />
        <button
          onClick={submit}
          disabled={loading || !current || !newPwd || !confirmPwd}
          className="sl-btn-primary flex items-center gap-2"
        >
          {loading && <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-white/30 border-t-white" />}
          {loading ? 'Changing...' : 'Change password'}
        </button>
      </div>
    </Panel>
  );
}

function SystemInfo() {
  const [uptime, setUptime] = useState<number | null>(null);
  const { info } = useElectron();

  useEffect(() => {
    api.health().then(r => setUptime(r.data?.uptime ?? null)).catch(() => {});
  }, []);

  const formatUptime = (s: number) => {
    const d = Math.floor(s / 86400);
    const h = Math.floor((s % 86400) / 3600);
    const m = Math.floor((s % 3600) / 60);
    return [d && `${d}d`, h && `${h}h`, `${m}m`].filter(Boolean).join(' ');
  };

  const platformLabel = (p: string) => ({ darwin: 'macOS', win32: 'Windows', linux: 'Linux', browser: 'Browser' } as Record<string, string>)[p] ?? p;

  return (
    <Panel title="About SideLink">
      <div className="grid gap-2 text-sm sm:grid-cols-2">
        {info.isElectron && <InfoRow label="Version" value={<span className="font-mono text-xs">{info.version}</span>} />}
        {info.isElectron && <InfoRow label="System" value={platformLabel(info.platform)} />}
        <InfoRow label="Opened in" value={info.isElectron ? (info.isPackaged ? 'The desktop app' : 'The desktop app (development)') : 'A browser'} />
        {uptime !== null && <InfoRow label="Running for" value={formatUptime(uptime)} />}
      </div>
    </Panel>
  );
}

function InfoRow({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex flex-wrap content-center items-baseline justify-between gap-x-4 rounded-lg border border-[var(--sl-border)] bg-[var(--sl-surface-soft)] px-3 py-2">
      <span className="text-[var(--sl-muted)]">{label}</span>
      <span className="text-[var(--sl-text)] [overflow-wrap:anywhere]">{value}</span>
    </div>
  );
}

function AppUpdateSection() {
  const { updater, checkForUpdates, downloadUpdate, installUpdate, info } = useElectron();
  const checking = updater.status === 'checking';

  const statusMessages: Record<string, { text: string; color: string }> = {
    idle: { text: 'Not checked yet', color: 'text-[var(--sl-muted)]' },
    checking: { text: 'Checking for updates...', color: 'text-sky-300' },
    available: { text: `Version ${updater.version ?? '?'} is available`, color: 'text-sky-300' },
    'not-available': { text: 'You have the latest version', color: 'text-emerald-300' },
    downloading: { text: `Downloading... ${Math.round(updater.percent ?? 0)}%`, color: 'text-sky-300' },
    downloaded: { text: 'The update is ready. Restart to install it.', color: 'text-emerald-300' },
    error: { text: `The update failed: ${updater.error ?? 'no reason given'}`, color: 'text-rose-300' },
  };

  const msg = statusMessages[updater.status] ?? statusMessages.idle;

  return (
    <Panel title="Updates">
      <div className="space-y-3">
        <p className="text-sm text-[var(--sl-text)]">Current version: <span className="font-mono text-xs text-[var(--sl-muted)]">{info.version}</span></p>
        {/* A failure is read out by the banner at the top of every page. */}
        <p className={`text-xs ${msg.color}`}>{msg.text}</p>
        <div className="flex flex-wrap items-center gap-2">
          {updater.status === 'available' && (
            <button onClick={downloadUpdate} className="rounded-xl bg-[var(--sl-accent)] px-3 py-1.5 text-xs font-semibold text-[var(--sl-bg)]">Download</button>
          )}
          {updater.status === 'downloaded' && (
            <button onClick={installUpdate} className="rounded-xl bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white">Restart and update</button>
          )}
          {(updater.status === 'idle' || updater.status === 'not-available' || updater.status === 'error') && (
            <button onClick={checkForUpdates} disabled={checking} className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--sl-border)] bg-[var(--sl-surface-soft)] px-3 py-1.5 text-xs font-medium text-[var(--sl-text)] disabled:opacity-50">
              {checking && <span className="h-3 w-3 animate-spin rounded-full border-2 border-[var(--sl-muted)]/30 border-t-[var(--sl-muted)]" />}
              Check for updates
            </button>
          )}
        </div>
        {updater.status === 'downloading' && (
          <div className="h-1.5 overflow-hidden rounded-full bg-[var(--sl-surface-soft)]">
            <div className="h-full rounded-full bg-[linear-gradient(90deg,var(--sl-accent),var(--sl-accent-2))] transition-all duration-300" style={{ width: `${updater.percent ?? 0}%` }} />
          </div>
        )}
      </div>
    </Panel>
  );
}

function ExportImportSection() {
  const { toast } = useToast();
  const confirm = useConfirm();
  const [exporting, setExporting] = useState(false);
  const { isRunning: importing, parts, question, isReplacing } = useStore(settingsImport);
  const fileRef = useRef<HTMLInputElement>(null);

  const handleExport = async () => {
    setExporting(true);
    try {
      const res = await api.exportConfig();
      const blob = new Blob([JSON.stringify(res.data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `sidelink-config-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      toast('success', 'Settings exported');
    } catch (e: unknown) {
      toast('error', getErrorMessage(e, 'The settings were not exported'));
    } finally {
      setExporting(false);
    }
  };

  const handleImportFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || settingsImport.get().isRunning) return;
    const done = await importSettings(() => file.text());
    if (fileRef.current) fileRef.current.value = '';
    // What came of it stands below the button. Somewhere else it takes a message.
    if (done && !settingsImport.isWatched) toast(...importNote(done));
  };

  const replaceMine = async (asked: OwnSourceQuestion) => {
    if (await confirm({
      title: 'Replace your own source?',
      message: `${describeQuestion(asked)} Replacing it deletes the one you have here.`,
      confirmLabel: 'Replace my source',
      danger: true,
    })) await replaceOwnSource(asked);
  };

  return (
    <Panel title="Export and import" subtitle="Keep a copy of your settings, or bring them back.">
      <div className="space-y-3">
        <p className="text-[12px] leading-5 text-[var(--sl-muted)]">
          Export puts your sources, the renewal settings and the list of installed apps in a file. Import brings back the sources, also your own, and the renewal settings. It does not bring back the apps.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <button
            onClick={handleExport}
            disabled={exporting}
            className="sl-btn-primary flex items-center gap-2"
          >
            {exporting && <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-white/30 border-t-white" />}
            {exporting ? 'Exporting...' : 'Export settings'}
          </button>
          <button
            onClick={() => fileRef.current?.click()}
            disabled={importing || isReplacing}
            className="sl-btn-ghost flex items-center gap-2"
          >
            {importing && <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-[var(--sl-muted)]/40 border-t-[var(--sl-muted)]" />}
            {importing ? 'Importing...' : 'Import settings'}
          </button>
          <input
            ref={fileRef}
            type="file"
            accept=".json"
            onChange={handleImportFile}
            className="hidden"
          />
        </div>
        <ImportResult parts={parts} question={question} isReplacing={isReplacing} onReplace={(asked) => void replaceMine(asked)} />
      </div>
    </Panel>
  );
}

/** Stays until the next import, because it has names and reasons to read. */
export function ImportResult({ parts, question = null, isReplacing = false, onReplace = () => {} }: {
  parts: ImportPart[];
  question?: OwnSourceQuestion | null;
  isReplacing?: boolean;
  onReplace?: (question: OwnSourceQuestion) => void;
}) {
  return (
    <div role="status">
      {(parts.length > 0 || question) && (
        <dl className="space-y-2 text-[13px] leading-5">
          {parts.map(({ label, items, isProblem }) => (
            <div key={label} className="sm:flex sm:gap-3">
              <dt className={`shrink-0 font-semibold sm:w-36 ${isProblem ? 'text-rose-300' : 'text-[var(--sl-text)]'}`}>{label}</dt>
              <dd className="min-w-0 text-[var(--sl-muted)]">
                {items.map((item, index) => <p key={index} className="break-words">{item}</p>)}
              </dd>
            </div>
          ))}
          {question && (
            <div className="sm:flex sm:gap-3">
              <dt className="shrink-0 font-semibold text-amber-300 sm:w-36">Your own source</dt>
              <dd className="min-w-0 text-[var(--sl-muted)] [overflow-wrap:anywhere]">
                {question.problem && <p className="text-rose-300">{question.problem}</p>}
                <p>{describeQuestion(question)} Yours stays unless you replace it.</p>
                <button type="button" onClick={() => onReplace(question)} disabled={isReplacing} className="sl-btn-ghost sl-btn-sm mt-2 disabled:opacity-50">
                  {isReplacing ? 'Replacing...' : 'Replace mine'}
                </button>
              </dd>
            </div>
          )}
        </dl>
      )}
    </div>
  );
}

function WebhookSettings() {
  const [saved, setSaved] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const load = async () => {
    try {
      const { data } = await api.getWebhookUrl();
      if (typeof data?.url !== 'string') throw new Error('SideLink sent no address.');
      setSaved(data.url);
    } catch (e: unknown) {
      setProblem(getErrorMessage(e, 'SideLink sent no address.'));
    }
  };
  useEffect(() => { void load(); }, []);

  return <WebhookPanel saved={saved} problem={problem} onRetry={load} />;
}

/** `saved` is null until SideLink has said which address it has. */
export function WebhookPanel({ saved, problem, onRetry }: { saved: string | null; problem: string | null; onRetry: () => Promise<unknown> }) {
  return (
    <Panel title="Webhook" subtitle="SideLink can tell another service when a renewal works or fails.">
      {saved === null
        ? <NotLoaded what="The saved address" problem={problem} onRetry={onRetry} />
        : <WebhookForm saved={saved} />}
    </Panel>
  );
}

function WebhookForm({ saved }: { saved: string }) {
  const [url, setUrl] = useState(saved);
  const [saving, setSaving] = useState(false);
  const { toast } = useToast();

  const save = async () => {
    setSaving(true);
    try {
      await api.setWebhookUrl(url);
      toast('success', url.trim() ? 'Webhook address saved' : 'Webhook address removed');
    } catch (e: unknown) {
      toast('error', getErrorMessage(e, 'The webhook address was not saved'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-3">
      <div>
        <label htmlFor="webhook-url" className="mb-1.5 block text-xs text-[var(--sl-muted)]">Address</label>
        <input
          id="webhook-url"
          type="url"
          placeholder="https://example.com/webhook"
          value={url}
          onChange={e => setUrl(e.target.value)}
          className="sl-input w-full"
        />
        <p className="mt-1.5 text-[11px] text-[var(--sl-muted)]">
          SideLink sends a POST request with JSON to it, with the fields <code className="text-[10px] bg-[var(--sl-surface-soft)] px-1 py-0.5 rounded">event</code>, <code className="text-[10px] bg-[var(--sl-surface-soft)] px-1 py-0.5 rounded">data</code> and <code className="text-[10px] bg-[var(--sl-surface-soft)] px-1 py-0.5 rounded">timestamp</code>.
        </p>
      </div>

      <div className="flex items-center gap-2">
        <button
          onClick={save}
          disabled={saving}
          className="sl-btn-primary flex items-center gap-2"
        >
          {saving && <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-white/30 border-t-white" />}
          {saving ? 'Saving...' : 'Save'}
        </button>
        {url.trim() && (
          <button
            onClick={() => { setUrl(''); }}
            className="sl-btn-ghost text-[var(--sl-muted)]"
          >
            Clear
          </button>
        )}
      </div>
    </div>
  );
}

const PHONE_STAYS = 'One iPhone stays paired, through the setting SIDELINK_HELPER_TOKEN. Remove or change that setting to end its access.';
const PHONE_MAY_STAY = 'An iPhone that is paired through the setting SIDELINK_HELPER_TOKEN would stay paired. SideLink could not check whether there is one. Remove or change that setting to end its access.';

function DesktopResetSection() {
  const [scope, setScope] = useState<ResetScope | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const load = async () => {
    try {
      setScope(await getElectronAPI()?.getResetScope() ?? null);
    } catch {
      setProblem('The app did not answer.');
    }
  };
  useEffect(() => { void load(); }, []);

  return <ResetPanel scope={scope} problem={problem} onRetry={load} />;
}

/** `scope` is null until the app has said what goes. Nobody can agree to what SideLink does not know itself. */
export function ResetPanel({ scope, problem, onRetry }: { scope: ResetScope | null; problem: string | null; onRetry: () => Promise<unknown> }) {
  return (
    <Panel title="Reset SideLink" subtitle="Delete what SideLink saved on this computer, and start again.">
      {scope === null
        ? <NotLoaded what="The list of what goes" problem={problem} onRetry={onRetry} />
        : <ResetForm scope={scope} />}
    </Panel>
  );
}

function ResetForm({ scope }: { scope: ResetScope }) {
  const confirm = useConfirm();
  const { toast } = useToast();
  const [resetting, setResetting] = useState(false);
  // Set outside SideLink, so no reset can end it. Null while nobody knows.
  const [phoneStays, setPhoneStays] = useState<boolean | null>(null);
  const stays = [
    scope.uploadDir && `The app files in ${scope.uploadDir} stay, because you chose that folder yourself.`,
    scope.key === 'shared' && 'The key in the key store of your computer stays, because older SideLink folders share it.',
    'The window keeps its size, and its copies of pages and pictures.',
  ].filter((line): line is string => Boolean(line));
  const keyGoes = scope.key === 'own';
  const phoneNote = phoneStays === null ? PHONE_MAY_STAY : phoneStays ? PHONE_STAYS : '';

  useEffect(() => {
    api.desktopHealth().then(({ data }) => setPhoneStays(data?.helper.pairing.staysAfterReset ?? null)).catch(() => {});
  }, []);

  const handleReset = async () => {
    const accepted = await confirm({
      title: 'Reset SideLink',
      message: [
        `This deletes what SideLink saved in ${scope.dataDir}: your login, the list of your apps, ${scope.uploadDir ? '' : 'the app files, '}your Apple sign-ins${keyGoes ? ', the paired iPhone and the key that locks all that. Copies and backups of its data folder cannot be opened after that' : ' and the paired iPhone'}. SideLink then starts again with the first setup.`,
        ...stays, phoneNote,
      ].filter(Boolean).join(' '),
      confirmLabel: 'Delete and restart',
      danger: true,
    });

    if (!accepted) return;

    const electron = getElectronAPI();
    if (!electron) {
      toast('error', 'You can reset SideLink only in the desktop app');
      return;
    }

    setResetting(true);
    try {
      if (!await electron.resetFresh()) setResetting(false);
    } catch (error: unknown) {
      setResetting(false);
      toast('error', getErrorMessage(error, 'SideLink was not reset'));
    }
  };

  return (
    <div className="space-y-4">
      <div className="rounded-2xl border border-rose-500/20 bg-rose-500/[0.06] px-4 py-4 text-[13px] leading-6 text-rose-100">
        Use this only when SideLink itself no longer works, and signing out does not help.
      </div>

      <div className="grid gap-3 sm:grid-cols-3">
        <MetricChip label="Deleted" value="Apps and settings" tone="violet" />
        <MetricChip label="Deleted" value="Sign-ins" tone="sky" />
        <MetricChip label="Deleted" value={keyGoes ? 'Passwords and keys' : 'Passwords'} tone="emerald" />
      </div>

      {phoneNote && <p className="text-[13px] leading-6 text-amber-300">{phoneNote}</p>}

      <div className="rounded-xl border border-[var(--sl-border)] bg-[var(--sl-surface-soft)] px-3 py-3">
        <p className="text-[11px] font-semibold uppercase tracking-[0.18em] text-[var(--sl-muted)]">Data folder</p>
        <p className="mt-2 break-all font-mono text-[12px] text-[var(--sl-text)]">{scope.dataDir}</p>
        {stays.map((line) => <p key={line} className="mt-2 text-[13px] leading-6 text-[var(--sl-muted)] [overflow-wrap:anywhere]">{line}</p>)}
      </div>

      <button
        onClick={handleReset}
        disabled={resetting}
        className="sl-btn-danger flex items-center gap-2"
      >
        {resetting && <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-white/30 border-t-white" />}
        {resetting ? 'Restarting...' : 'Reset SideLink'}
      </button>
    </div>
  );
}
