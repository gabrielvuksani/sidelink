import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api } from '../lib/api';
import { getErrorMessage } from '../lib/errors';
import { describeRefreshAll } from '../lib/refresh-all';
import { usePageLoads } from '../hooks/usePageLoads';
import { SSEIndicator, useSSE } from '../hooks/useSSE';
import { useToast } from '../components/Toast';
import { useConfirm } from '../components/ConfirmModal';
import { useInstallModal } from '../components/InstallModal';
import { AppLifetime } from '../components/AppLifetime';
import { RenewalRepairDialog } from '../components/RenewalRepairDialog';
import { PageHeader, PageLoader, EmptyState, SectionHeading, SearchInput, ExpiryBadge, Collapsible } from '../components/Shared';
import { LoadedList, LoadErrors } from '../components/LoadedList';
import { both, countText, problemOf, useLoad, valueOf, type Loaded } from '../lib/loads';
import { lists } from '../lib/lists';
import { getInstallJobPresentation, getRefreshReceiptPresentation } from '../lib/job-observer';
import { deviceInFull, deviceText } from '../lib/device-name';
import { endTime } from '../lib/time-left';
import { formatDay } from '../../../shared/format-day';
import { findAppOf, findAppUsing } from '../../../shared/app-id-use';
import { whatHelps } from '../../../shared/renewal-due';
import type { DailyOperationsAction } from '../../../shared/daily-operations';
import type { InstalledApp, AppleAccount } from '../../../shared/types';
import type { AppleAppIdRecord } from '../lib/api';

type AppIdConsumer = {
  record: AppleAppIdRecord;
  /** Unknown while the apps are not loaded. Without them every App ID would look unused. */
  kind: 'tracked' | 'deactivated' | 'extension' | 'orphaned' | 'unknown';
  relatedAppName?: string;
};

function appIdConsumer(record: AppleAppIdRecord, apps: Loaded<InstalledApp[]>): AppIdConsumer {
  if (apps.state !== 'loaded') return { record, kind: 'unknown' };
  const app = findAppUsing(record, apps.value) ?? findAppOf(record, apps.value);
  if (!app) return { record, kind: 'orphaned' };
  return {
    record,
    kind: app.status === 'deactivated' ? 'deactivated' : app.bundleId === record.bundleId ? 'tracked' : 'extension',
    relatedAppName: app.appName,
  };
}

/** Each can fail on its own. Of Today it needs only the notice about older apps. */
const PAGE_LOADS = [lists.apps, lists.renewals, lists.accounts, lists.appIds, lists.updates, lists.today];

export default function InstalledPage() {
  const appsLoad = useLoad(lists.apps);
  const renewalsLoad = useLoad(lists.renewals);
  const updatesLoad = useLoad(lists.updates);
  const appIdsLoad = useLoad(lists.appIds);
  // For looking things up. What is drawn as empty or as a number asks the load itself.
  const apps = valueOf(appsLoad, []);
  const refreshStates = valueOf(renewalsLoad, []);
  const updates = valueOf(updatesLoad, []);
  const accounts = valueOf(useLoad(lists.accounts), []);
  // The same sentence Today and the phone show, so the count never disagrees.
  const renewalReview = valueOf(useLoad(lists.today), null)?.actions.find((action) => action.id === 'renewal-repair');
  // The open review lives in the address, so Today can link straight to it.
  const [searchParams, setSearchParams] = useSearchParams();
  const setReviewAppId = (id: string | null) => setSearchParams(id ? { review: id } : {}, { replace: true });
  const reviewApp = apps.find((app) => app.id === searchParams.get('review') && whatHelps(app) === 'review');
  const { toast } = useToast();
  const confirmDialog = useConfirm();
  const { openInstall } = useInstallModal();
  const refreshTimerRef = useRef<number | null>(null);

  const [searchQuery, setSearchQuery] = useState('');
  const [sortBy, setSortBy] = useState<'name' | 'expiry' | 'installed'>('name');

  const getRefreshState = (id: string) =>
    refreshStates.find(s => s.installedAppId === id);

  const activeApps = apps.filter(app => app.status !== 'deactivated');
  const deactivatedApps = apps.filter(app => app.status === 'deactivated');
  // The server decides with the saved renewal window.
  const expiringApps = activeApps.filter((app) => getRefreshState(app.id)?.isDue);
  // A refresh can only fail for an app that still needs its review.
  const refreshableApps = expiringApps.filter((app) => !app.renewalRepairRequired);

  const filterApp = useCallback((app: InstalledApp) => {
    if (!searchQuery) return true;
    const q = searchQuery.toLowerCase();
    return (app.appName?.toLowerCase().includes(q) ?? false) || app.originalBundleId.toLowerCase().includes(q);
  }, [searchQuery]);

  const sortApps = useCallback((a: InstalledApp, b: InstalledApp) => {
    if (sortBy === 'expiry') {
      // One whose end nobody knows can stop at any time, so it comes first.
      return (endTime(a.expiresAt) ?? 0) - (endTime(b.expiresAt) ?? 0);
    }
    if (sortBy === 'installed') {
      const aDate = a.installedAt ? new Date(a.installedAt).getTime() : 0;
      const bDate = b.installedAt ? new Date(b.installedAt).getTime() : 0;
      return bDate - aDate;
    }
    return (a.appName || a.originalBundleId).localeCompare(b.appName || b.originalBundleId);
  }, [sortBy]);

  const filteredActiveApps = useMemo(() => activeApps.filter(filterApp).sort(sortApps), [activeApps, filterApp, sortApps]);
  const filteredDeactivatedApps = useMemo(() => deactivatedApps.filter(filterApp).sort(sortApps), [deactivatedApps, filterApp, sortApps]);

  const reload = usePageLoads(PAGE_LOADS, { minIntervalMs: 8_000, revalidateOnFocus: false });

  // Something changed, so an answer that is on its way or was kept is too old. Until the new one is here,
  // the page does not say that it is up to date.
  const [isBehind, setIsBehind] = useState(false);
  const scheduleReload = useCallback(() => {
    setIsBehind(true);
    if (refreshTimerRef.current !== null) window.clearTimeout(refreshTimerRef.current);
    const timer = window.setTimeout(async () => {
      await reload();
      if (refreshTimerRef.current === timer) setIsBehind(false);
    }, 200);
    refreshTimerRef.current = timer;
  }, [reload]);

  useEffect(() => () => {
    if (refreshTimerRef.current !== null) {
      window.clearTimeout(refreshTimerRef.current);
    }
  }, []);

  const sseState = useSSE({
    'job-update': scheduleReload,
    'device-update': scheduleReload,
    'scheduler-update': scheduleReload,
    'app-update': scheduleReload,
    'account-update': scheduleReload,
  });

  const triggerRefresh = async (app: InstalledApp) => {
    // SideLink leaves an app alone until it is due. Doing it sooner is a choice.
    const state = getRefreshState(app.id);
    const renewEarly = state !== undefined && !state.needsRefresh && !state.isExpired;
    if (renewEarly && !await confirmDialog({
      title: 'Renew early?',
      message: endTime(app.expiresAt) === null
        ? `SideLink does not know how long "${nameOf(app)}" works. Do you want to sign and install it again now?`
        : `"${nameOf(app)}" works until ${formatDay(app.expiresAt)}. SideLink normally waits until closer to that day. Do you want to sign and install it again now?`,
      confirmLabel: 'Renew now',
    })) return;
    try {
      const response = await api.triggerRefresh(app.id, { renewEarly });
      if (response.data) {
        const presentation = getRefreshReceiptPresentation(response.data);
        toast(presentation.level, presentation.message);
      }
      void reload();
    } catch (e: unknown) {
      toast('error', getErrorMessage(e, 'The renewal did not start'));
    }
  };

  const nameOf = (app: InstalledApp) => app.appName || app.originalBundleId;
  /** The same app can be on two phones, and two phones can have the same name. */
  const whichOne = (app: InstalledApp) => [
    `Bundle ID: ${app.originalBundleId}`,
    `Device: ${deviceInFull(app.deviceUdid, app.deviceName)}`,
    `Apple Account: ${getAccountLabel(app.accountId)}`,
  ];

  const removeApp = async (app: InstalledApp) => {
    const isGone = app.status === 'deactivated';
    const ok = await confirmDialog({
      title: 'Stop tracking',
      message: `Stop tracking "${nameOf(app)}"? SideLink deletes its install settings for good and can no longer ${isGone ? 'put it back' : 'renew it'}. ${isGone ? 'The app is not on the device now.' : 'The app stays on the device and works until it expires.'}`,
      details: whichOne(app),
      confirmLabel: 'Stop tracking',
      danger: true,
    });
    if (!ok) return;
    try {
      await api.removeInstalledApp(app.id);
      toast('success', 'SideLink no longer tracks this app');
      void reload();
    } catch (e: unknown) {
      toast('error', getErrorMessage(e, 'Could not stop tracking this app'));
    }
  };

  const removeOrphanedAppId = async (appId: AppleAppIdRecord) => {
    const ok = await confirmDialog({
      title: 'Delete App ID',
      message: `Delete ${appId.bundleId}? No app in SideLink uses it, and it may count toward Apple's limit.`,
      confirmLabel: 'Delete',
      danger: true,
    });
    if (!ok) return;

    try {
      await api.deleteAppleAppId(appId.id);
      toast('success', 'App ID deleted');
      void reload();
    } catch (e: unknown) {
      toast('error', getErrorMessage(e, 'The App ID was not deleted'));
    }
  };

  const triggerRefreshAll = async (onlyDue = false) => {
    try {
      const res = await api.triggerRefreshAll({ onlyDue });
      toast('info', describeRefreshAll(res.data));
      void reload();
    } catch (e: unknown) {
      toast('error', getErrorMessage(e, 'The renewals did not start'));
    }
  };

  const deactivateApp = async (app: InstalledApp) => {
    const ok = await confirmDialog({
      title: 'Deactivate app',
      message: `Take "${nameOf(app)}" off this device? The app and the data in it are deleted there. SideLink keeps the install settings, so you can put the app back later, but not its data.`,
      details: whichOne(app),
      confirmLabel: 'Deactivate',
      danger: true,
    });
    if (!ok) return;
    try {
      await api.deactivateInstalledApp(app.id);
      toast('success', 'App deactivated');
      void reload();
    } catch (e: unknown) {
      toast('error', getErrorMessage(e, 'The app was not deactivated'));
    }
  };

  const reactivateApp = async (app: InstalledApp) => {
    try {
      await api.reactivateInstalledApp(app.id);
      toast('info', 'Reactivation queued');
      void reload();
    } catch (e: unknown) {
      toast('error', getErrorMessage(e, 'The reactivation did not start'));
    }
  };

  const getAccountLabel = (accountId: string) => {
    const account = accounts.find((entry) => entry.id === accountId);
    if (!account) return `${accountId.slice(0, 8)}...`;
    return account.appleId || account.teamName || `${account.id.slice(0, 8)}...`;
  };

  const trustProfiles = useMemo(() => {
    const seen = new Set<string>();
    return activeApps
      .map((app) => accounts.find((entry) => entry.id === app.accountId) ?? null)
      .filter((account): account is AppleAccount => {
        if (!account || seen.has(account.id)) return false;
        seen.add(account.id);
        return true;
      });
  }, [accounts, activeApps]);

  const isPartlyOld = PAGE_LOADS.some((load) => problemOf(load.get()) !== null);
  const feedHealthTone = isPartlyOld
    ? 'border-amber-300/15 bg-amber-300/10 text-amber-100'
    : sseState === 'connected'
      ? 'border-emerald-300/15 bg-emerald-300/10 text-emerald-100'
      : 'border-sky-300/15 bg-sky-300/10 text-sky-100';

  const feedHealthHeadline = isPartlyOld
    ? 'Partly out of date'
    : isBehind
      ? 'Checking'
      : sseState === 'connected'
        ? 'Up to date'
        : 'Reconnecting';

  const feedHealthDetail = isPartlyOld
    ? 'The box above says what did not load.'
    : isBehind
      ? 'Something changed. SideLink is loading how it is now.'
      : renewalsLoad.state === 'loading'
        ? 'SideLink is still loading when each app is renewed.'
        : 'This page updates by itself.';

  const lastSnapshotLabel = appsLoad.state === 'loaded'
    ? new Date(appsLoad.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' })
    : null;

  const [verifyDismissed, setVerifyDismissed] = useState(() => {
    try { return localStorage.getItem('sidelink:verify-banner-dismissed') === '1'; } catch { return false; }
  });

  if (appsLoad.state === 'loading') return <PageLoader message="Loading installed apps..." />;

  return (
    <div className="sl-page animate-fadeIn">
      {reviewApp && <RenewalRepairDialog appId={reviewApp.id} onClose={() => setReviewAppId(null)}
        onAccepted={(job) => { toast('info', `${getInstallJobPresentation(job).queuedToast}. Follow it in Activity.`); void reload(); }} />}
      {renewalReview && renewalReview.target.kind === 'installed_app' && (
        <RenewalReviewNotice review={renewalReview} appId={renewalReview.target.installedAppId} onReview={setReviewAppId} />
      )}
      <PageHeader
        eyebrow="Apps"
        title="Your installed apps"
        description="See when each app expires, and renew it before that."
        actions={(
          <>
            {refreshableApps.length > 0 && (
              <button
                onClick={() => { void triggerRefreshAll(true); }}
                className="sl-btn-ghost flex items-center gap-2 border-amber-400/20 text-amber-300"
              >
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126z" /></svg>
                Renew {refreshableApps.length} expiring
              </button>
            )}
            {activeApps.length > 0 && (
              <button onClick={() => { void triggerRefreshAll(); }} className="sl-btn-ghost flex items-center gap-2">
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M4.5 4.5v6h6M19.5 19.5v-6h-6" /><path strokeLinecap="round" strokeLinejoin="round" d="M20 10a8 8 0 00-13.66-5.66L4.5 6m15 12l-1.84-1.84A8 8 0 014 14" /></svg>
                Renew all
              </button>
            )}
            {apps.length > 0 && (
              <button onClick={() => openInstall()} className="sl-btn-primary flex items-center gap-2">
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M12 4.5v15m7.5-7.5h-15" /></svg>
                Install new
              </button>
            )}
          </>
        )}
        stats={[
          { label: 'Active', value: countText(appsLoad, () => activeApps.length), tone: 'teal' },
          { label: 'Deactivated', value: countText(appsLoad, () => deactivatedApps.length), tone: 'slate' },
          { label: 'Expiring soon', value: countText(both(appsLoad, renewalsLoad), () => expiringApps.length), tone: expiringApps.length > 0 ? 'amber' : 'sky' },
          // When only the build is known, nobody can tell which one is newer.
          { label: 'Updates', value: countText(updatesLoad, (found) => found.filter((update) => update.installedVersion !== null).length), tone: updates.some((update) => update.installedVersion !== null) ? 'sky' : 'slate' },
        ]}
      />

      <LoadErrors of={PAGE_LOADS} />

      <Collapsible title={
        <div className="flex items-center gap-2">
          <span className="text-[12px] font-semibold text-[var(--sl-text)]">Is this page up to date?</span>
          <SSEIndicator state={sseState} />
          {isPartlyOld && (
            <span className="rounded-full border border-amber-300/15 bg-amber-300/10 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.14em] text-amber-100">
              Partly out of date
            </span>
          )}
        </div>
      }>
        <div className="sl-card p-3 mt-2">
          <p className={`inline-flex rounded-full border px-2.5 py-1 text-[10px] font-semibold uppercase tracking-[0.14em] ${feedHealthTone}`}>
            {feedHealthHeadline}
          </p>
          <p className="mt-1 text-[11px] text-[var(--sl-muted)]">{feedHealthDetail}</p>
          {lastSnapshotLabel && (
            <p className="mt-1 text-[11px] text-[var(--sl-muted)]">Last updated: {lastSnapshotLabel}</p>
          )}
        </div>
      </Collapsible>

      {appIdsLoad.state === 'loaded' && appIdsLoad.value.usage.length > 0 && (
        <Collapsible
          title={<SectionHeading title="App IDs" description="Each app and each extension needs one, and a free Apple Account can only make a few each week." />}
          action={<Link to="/apple" className="sl-btn-ghost sl-btn-sm shrink-0">Open Apple Account</Link>}
        >
        <section className="space-y-2 mt-2">

          <div className="grid gap-3 xl:grid-cols-2">
            {appIdsLoad.value.usage.map((usage) => {
              const records = appIdsLoad.value.ids
                .filter((record) => record.accountId === usage.accountId)
                .sort((left, right) => right.createdAt.localeCompare(left.createdAt));

              return (
                <div key={usage.accountId} className="sl-card p-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <p className="text-[13px] font-semibold text-[var(--sl-text)] [overflow-wrap:anywhere]">{usage.appleId}</p>
                      <p className="mt-1 text-[11px] text-[var(--sl-muted)]">{accounts.find((account) => account.id === usage.accountId)?.teamName ?? usage.teamId}</p>
                    </div>
                    <div className="rounded-full border border-white/10 bg-white/[0.04] px-3 py-1 text-[11px] text-[var(--sl-muted)]">
                      {records.length} App ID{records.length === 1 ? '' : 's'}
                    </div>
                  </div>

                  <div className="mt-4">
                    <UsageMeter label="Made by SideLink in the last 7 days" used={usage.weeklyCreated} limit={usage.weeklyLimit} />
                  </div>

                  <div className="mt-4 space-y-2">
                    {records.length === 0 ? (
                      <p className="rounded-xl border border-[var(--sl-border)] bg-[var(--sl-surface-soft)] px-3 py-2 text-[12px] text-[var(--sl-muted)]">
                        No App IDs yet.
                      </p>
                    ) : records.map((record) => appIdConsumer(record, appsLoad)).map((consumer) => (
                      <div key={consumer.record.id} className="rounded-xl border border-[var(--sl-border)] bg-[var(--sl-surface-soft)] px-3 py-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="min-w-0">
                            <p className="truncate text-[12px] font-semibold text-[var(--sl-text)]">{consumer.record.name}</p>
                            <p className="mt-1 truncate font-mono text-[11px] text-[var(--sl-muted)]">{consumer.record.originalBundleId}</p>
                          </div>
                          <div className="flex items-center gap-2">
                            {consumer.kind !== 'unknown' && <ConsumerBadge kind={consumer.kind} />}
                            {consumer.kind === 'orphaned' && (
                              <button
                                onClick={() => removeOrphanedAppId(consumer.record)}
                                className="sl-btn-danger sl-btn-xs"
                              >
                                Delete
                              </button>
                            )}
                          </div>
                        </div>
                        <p className="mt-2 text-[11px] text-[var(--sl-muted)]">
                          {consumer.kind === 'tracked' && `Used by ${consumer.relatedAppName ?? consumer.record.name}`}
                          {consumer.kind === 'deactivated' && `Used by ${consumer.relatedAppName ?? consumer.record.name}, which is deactivated`}
                          {consumer.kind === 'extension' && `Used by an extension of ${consumer.relatedAppName ?? 'an installed app'}`}
                          {consumer.kind === 'orphaned' && 'No app in SideLink uses it.'}
                        </p>
                      </div>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
        </Collapsible>
      )}

      <LoadedList from={lists.apps} isErrorElsewhere loading={null} empty={
        <EmptyState
          title="No installed apps"
          description="Apps you install with SideLink show up here, with the day each one expires."
          icon={<svg className="w-10 h-10" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1}><path strokeLinecap="round" strokeLinejoin="round" d="M9 12.75L11.25 15 15 9.75M21 12a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>}
          action={<button onClick={() => openInstall()} className="sl-btn-primary">Install an app</button>}
        />
      }>
        {() => <div className="space-y-6 stagger-children">
          {!verifyDismissed && (
          <div className="sl-card sl-card-amber px-4 py-3">
            <div className="flex items-start gap-2.5">
              <svg className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}><path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m9-.75a9 9 0 11-18 0 9 9 0 0118 0zm-9 3.75h.008v.008H12v-.008z" /></svg>
              <div className="space-y-1.5 text-[12px] text-[var(--sl-muted)] leading-relaxed flex-1">
                <p>
                  <span className="text-amber-300 font-semibold">Seeing &ldquo;Verify App&rdquo;?</span>{' '}
                  Open <strong className="text-[var(--sl-text)]">Settings → General → VPN &amp; Device Management</strong> on your device and trust the Apple Account the app was signed with. You do this once for each certificate.
                </p>
                {trustProfiles.length > 0 && (
                  <p>
                    Your apps are signed with{' '}
                    {trustProfiles.map((account, index) => (
                      <span key={account.id}>
                        <strong className="text-[var(--sl-text)] [overflow-wrap:anywhere]">{account.appleId}</strong>
                        {' '}(<span className="font-mono text-[var(--sl-text)]">{account.teamId}</span>)
                        {index < trustProfiles.length - 2 ? ', ' : index === trustProfiles.length - 2 ? ' and ' : ''}
                      </span>
                    ))}.
                    {trustProfiles.length > 1 ? ' Trust the one that signed the app.' : ''}
                  </p>
                )}
              </div>
              <button
                onClick={() => { setVerifyDismissed(true); try { localStorage.setItem('sidelink:verify-banner-dismissed', '1'); } catch {} }}
                className="text-[var(--sl-muted)] hover:text-[var(--sl-text)] shrink-0 mt-0.5 transition-colors"
                title="Dismiss"
              >
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" /></svg>
              </button>
            </div>
          </div>
          )}
          {/* Search & Sort Controls */}
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex-1 min-w-[200px]">
              <SearchInput value={searchQuery} onChange={setSearchQuery} placeholder="Search by name or bundle ID..." />
            </div>
            <div className="flex items-center gap-1 rounded-lg border border-[var(--sl-border)] bg-[var(--sl-surface-soft)] p-0.5">
              {([['name', 'Name'], ['expiry', 'Expiry'], ['installed', 'Newest']] as const).map(([key, label]) => (
                <button
                  key={key}
                  onClick={() => setSortBy(key)}
                  aria-pressed={sortBy === key}
                  className={`rounded-md px-3 py-1.5 text-[11px] font-medium transition-colors ${
                    sortBy === key
                      ? 'bg-[var(--sl-accent)] text-[var(--sl-bg)] shadow-sm'
                      : 'text-[var(--sl-muted)] hover:text-[var(--sl-text)]'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <section className="space-y-2">
            <SectionHeading title="Active apps" description={filteredActiveApps.length < activeApps.length && `${filteredActiveApps.length} of ${activeApps.length} shown.`} />
            {filteredActiveApps.map(app => {
            const refreshState = getRefreshState(app.id);
            const appUpdate = updates.find(u => u.installedAppId === app.id);

              return (
              <div key={app.id} className="sl-card sl-card-interactive p-4 animate-fadeInUp group">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-3 min-w-0 flex-1 basis-60">
                    <div className="h-10 w-10 rounded-xl bg-gradient-to-br from-[var(--sl-accent)]/20 to-[var(--sl-accent-2)]/20 flex items-center justify-center shrink-0">
                      <span className="text-[15px] font-bold text-[var(--sl-accent)]">{(app.appName || app.originalBundleId).charAt(0).toUpperCase()}</span>
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <p className="text-[14px] font-semibold text-[var(--sl-text)] truncate">{app.appName || app.originalBundleId}</p>
                        <ExpiryBadge expiresAt={app.expiresAt} certificateEnded={Boolean(app.certificateEndedAt)} />
                        {appUpdate && (
                          <span className="shrink-0 rounded-full border border-sky-500/20 bg-sky-500/10 px-2 py-0.5 text-[9px] font-semibold uppercase tracking-wider text-sky-300">
                            {appUpdate.installedVersion === null ? `Source has v${appUpdate.availableVersion}` : `Update v${appUpdate.availableVersion}`}
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-2 mt-1 flex-wrap">
                        <span className="text-[11px] font-mono text-[var(--sl-muted)] truncate max-w-[220px]">{app.originalBundleId}</span>
                        {app.installedVersion && <span className="text-[11px] text-[var(--sl-muted)]">{app.installedVersion.version === null ? `Build ${app.installedVersion.build}, version unknown` : `v${app.installedVersion.version}`}</span>}
                        <span className="text-[11px] text-[var(--sl-muted)] [overflow-wrap:anywhere]">{getAccountLabel(app.accountId)}</span>
                        <span className="text-[11px] text-[var(--sl-muted)]" title={app.deviceUdid}>{deviceText(app.deviceUdid, app.deviceName)}</span>
                      </div>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {app.mustInstallAgain || app.sourceFileMissing ? <Link to="/apps" className="sl-btn-primary sl-btn-sm">{app.mustInstallAgain ? 'Install it again' : 'Upload its file again'}</Link> : app.renewalRepairRequired ? <button onClick={() => setReviewAppId(app.id)} className="sl-btn-primary sl-btn-sm">Review renewal settings</button> : <button onClick={() => triggerRefresh(app)} className="sl-btn-ghost sl-btn-sm" title="Renew this app">
                      <svg className="w-3.5 h-3.5 inline mr-1" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0l3.181 3.183a8.25 8.25 0 0013.803-3.7M4.031 9.865a8.25 8.25 0 0113.803-3.7l3.181 3.182" /></svg>
                      Renew
                    </button>}
                    <button onClick={() => deactivateApp(app)} aria-label={`Deactivate ${nameOf(app)} on ${deviceText(app.deviceUdid, app.deviceName)}`} className="sl-btn-ghost sl-btn-sm">
                      Deactivate
                    </button>
                    <button onClick={() => removeApp(app)} aria-label={`Stop tracking ${nameOf(app)} on ${deviceText(app.deviceUdid, app.deviceName)}`} className="sl-btn-danger sl-btn-xs">
                      Stop tracking
                    </button>
                  </div>
                </div>

                <AppLifetime app={app} state={refreshState} />
              </div>
              );
            })}
          </section>

          {filteredDeactivatedApps.length > 0 && (
            <section className="space-y-2">
              <SectionHeading title="Deactivated apps" description="These are not on your device. SideLink kept their install settings, so you can put them back, but not the data that was in them." />
              {filteredDeactivatedApps.map(app => (
                <div key={app.id} className="sl-card p-4 animate-fadeInUp border border-amber-500/15 bg-amber-500/[0.03]">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-3 min-w-0">
                      <div className="h-10 w-10 rounded-xl bg-amber-500/10 flex items-center justify-center shrink-0">
                        <span className="text-[15px] font-bold text-amber-300">{(app.appName || app.originalBundleId).charAt(0).toUpperCase()}</span>
                      </div>
                      <div className="min-w-0">
                        <p className="text-[13px] font-semibold text-[var(--sl-text)] truncate">{app.appName || app.originalBundleId}</p>
                        <div className="flex items-center gap-2 mt-0.5 flex-wrap">
                          <span className="rounded-full bg-amber-500/10 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-amber-300">Deactivated</span>
                          <span className="text-[11px] font-mono text-[var(--sl-muted)] truncate max-w-[200px]">{app.originalBundleId}</span>
                          <span className="text-[11px] text-[var(--sl-muted)] [overflow-wrap:anywhere]">{getAccountLabel(app.accountId)}</span>
                          <span className="text-[11px] text-[var(--sl-muted)]" title={app.deviceUdid}>{deviceText(app.deviceUdid, app.deviceName)}</span>
                        </div>
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      {app.mustInstallAgain || app.sourceFileMissing ? <Link to="/apps" className="sl-btn-primary sl-btn-sm">{app.mustInstallAgain ? 'Install it again' : 'Upload its file again'}</Link> : (
                        <button onClick={() => app.renewalRepairRequired ? setReviewAppId(app.id) : reactivateApp(app)} className="sl-btn-primary sl-btn-sm">
                          {app.renewalRepairRequired ? 'Review renewal settings' : 'Reactivate'}
                        </button>
                      )}
                      <button onClick={() => removeApp(app)} aria-label={`Stop tracking ${nameOf(app)} on ${deviceText(app.deviceUdid, app.deviceName)}`} className="sl-btn-danger sl-btn-xs">
                        Stop tracking
                      </button>
                    </div>
                  </div>
                </div>
              ))}
            </section>
          )}
        </div>}
      </LoadedList>
    </div>
  );
}

/** Stays until every older app has been reviewed: without it they stop renewing unnoticed. */
function RenewalReviewNotice({ review, appId, onReview }: {
  review: DailyOperationsAction;
  appId: string;
  onReview: (appId: string) => void;
}) {
  return (
    <section aria-labelledby="renewal-review-heading" className="sl-card sl-card-amber-strong flex flex-wrap items-center justify-between gap-3 px-4 py-3">
      <div className="min-w-0 flex-1 basis-64">
        <h2 id="renewal-review-heading" className="text-[14px] font-semibold text-amber-300">{review.title}</h2>
        <p className="mt-1 text-[12px] leading-relaxed text-[var(--sl-text)]">{review.detail}</p>
      </div>
      <button onClick={() => onReview(appId)} className="sl-btn-primary sl-btn-sm">{review.action}</button>
    </section>
  );
}

function UsageMeter({
  label,
  used,
  limit,
}: {
  label: string;
  used: number;
  /** Null when nobody knows one. Then there is nothing to measure against. */
  limit: number | null;
}) {
  const ratio = limit ? Math.min(used / limit, 1) : 0;
  const toneClass = ratio >= 1 ? 'bg-red-400' : ratio >= 0.8 ? 'bg-amber-400' : 'bg-[var(--sl-accent)]';

  return (
    <div className="rounded-xl border border-[var(--sl-border)] bg-[var(--sl-surface-soft)] p-3">
      <div className="flex items-center justify-between text-[11px]">
        <span className="font-semibold text-[var(--sl-text)]">{label}</span>
        <span className="text-[var(--sl-muted)]">{limit === null ? used : `${used} of ${limit}`}</span>
      </div>
      {limit !== null && (
        <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-[var(--sl-bg)]">
          <div className={`h-full rounded-full ${toneClass}`} style={{ width: `${Math.round(ratio * 100)}%` }} />
        </div>
      )}
    </div>
  );
}

function ConsumerBadge({ kind }: { kind: Exclude<AppIdConsumer['kind'], 'unknown'> }) {
  const labels: Record<typeof kind, { text: string; className: string }> = {
    tracked: { text: 'In use', className: 'border-emerald-400/20 bg-emerald-400/10 text-emerald-200' },
    deactivated: { text: 'Deactivated', className: 'border-slate-300/15 bg-white/[0.05] text-slate-200' },
    extension: { text: 'Extension', className: 'border-amber-400/20 bg-amber-400/10 text-amber-200' },
    orphaned: { text: 'Unused', className: 'border-rose-400/20 bg-rose-400/10 text-rose-200' },
  };

  return <span className={`rounded-full border px-2.5 py-1 text-[10px] font-semibold uppercase tracking-[0.16em] ${labels[kind].className}`}>{labels[kind].text}</span>;
}
