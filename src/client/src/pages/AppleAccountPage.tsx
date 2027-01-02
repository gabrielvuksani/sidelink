import { useState, useEffect, useCallback } from 'react';
import {
  api,
  type AppleAppIdRecord,
  type AppleAppIdUsageRecord,
} from '../lib/api';
import { certificateStatus, type CertificateStatus } from '../lib/plain-words';
import { afterRefusal, CODE_IS_OVER, helpfulProblem } from '../lib/apple-code';
import { SIGNING_IN } from '../lib/apple-sign-in';
import { END_NOT_KNOWN, endTime } from '../lib/time-left';
import { getErrorMessage } from '../lib/errors';
import { useFocusBack } from '../hooks/useFocusBack';
import { usePageRefresh } from '../hooks/usePageRefresh';
import { useAppleSignIn } from '../hooks/useAppleSignIn';
import { useSSE } from '../hooks/useSSE';
import { useToast } from '../components/Toast';
import { useConfirm } from '../components/ConfirmModal';
import { AppleCodeField } from '../components/AppleCodeField';
import { AppleUnlockedCheck } from '../components/AppleUnlockedCheck';
import { ErrorBox, FormError, FormStatus } from '../components/ErrorBox';
import { LoadedList } from '../components/LoadedList';
import { countText, listIn, useLoad, valueOf } from '../lib/loads';
import { appsOnDevices } from '../lib/delete-file';
import { describeAccountRemoval } from '../../../shared/account-removal';
import { isAboutTheAddress } from '../../../shared/apple-account-words';
import { lists } from '../lib/lists';
import { StatusBadge, PageHeader, EmptyState, SectionHeading, ExpiryBadge, PasswordInput } from '../components/Shared';
import type { Apple2FAChallenge, AppleAccount, InstalledApp } from '../../../shared/types';
import { CERTIFICATE_ENDS_SOON_DAYS, isCertificateOver } from '../../../shared/certificate';
import { FREE_ACCOUNT_LIMITS, PAID_ACCOUNT_LIMITS } from '../../../shared/constants';

/* ── Account type badge ─────────────────────────────────────────────── */

function AccountTypeBadge({ accountType }: { accountType: AppleAccount['accountType'] }) {
  if (accountType === 'paid') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/20 bg-emerald-500/10 px-2 py-0.5 text-[9px] font-semibold uppercase tracking-wider text-emerald-300">
        <svg className="w-2.5 h-2.5" fill="currentColor" viewBox="0 0 20 20"><path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.857-9.809a.75.75 0 00-1.214-.882l-3.483 4.79-1.88-1.88a.75.75 0 10-1.06 1.061l2.5 2.5a.75.75 0 001.137-.089l4-5.5z" clipRule="evenodd" /></svg>
        Paid
      </span>
    );
  }
  if (accountType !== 'free') return null;
  return (
    <span className="inline-flex items-center rounded-full border border-amber-500/20 bg-amber-500/10 px-2 py-0.5 text-[9px] font-semibold uppercase tracking-wider text-amber-300">
      Free
    </span>
  );
}

function AccountLimitsInfo({ accountType }: { accountType: AppleAccount['accountType'] }) {
  if (accountType === 'paid') {
    const limits = PAID_ACCOUNT_LIMITS;
    return (
      <div className="mt-2 flex flex-wrap gap-2">
        <span className="rounded-full border border-emerald-500/15 bg-emerald-500/[0.06] px-2 py-0.5 text-[10px] text-emerald-300">
          No app limit
        </span>
        <span className="rounded-full border border-emerald-500/15 bg-emerald-500/[0.06] px-2 py-0.5 text-[10px] text-emerald-300">
          No App ID limit
        </span>
        <span className="rounded-full border border-emerald-500/15 bg-emerald-500/[0.06] px-2 py-0.5 text-[10px] text-emerald-300">
          Apps last {limits.profileExpiryDays} days
        </span>
      </div>
    );
  }
  if (accountType !== 'free') return null;
  const limits = FREE_ACCOUNT_LIMITS;
  return (
    <div className="mt-2 flex flex-wrap gap-2">
      <span className="rounded-full border border-amber-500/15 bg-amber-500/[0.06] px-2 py-0.5 text-[10px] text-amber-300">
        {limits.maxAppsPerDevice} apps per device
      </span>
      <span className="rounded-full border border-amber-500/15 bg-amber-500/[0.06] px-2 py-0.5 text-[10px] text-amber-300">
        {limits.maxNewAppIdsPerWeek} new App IDs in 7 days
      </span>
      <span className="rounded-full border border-amber-500/15 bg-amber-500/[0.06] px-2 py-0.5 text-[10px] text-amber-300">
        Apps last {limits.profileExpiryDays} days
      </span>
    </div>
  );
}

/* ── Certificate status ─────────────────────────────────────────────── */

const CERTIFICATE_LOOKS: Record<CertificateStatus, { badge: string; card: string }> = {
  'Ended early': { badge: 'border-[var(--sl-border)] bg-[var(--sl-surface)] text-[var(--sl-muted)]', card: 'border-[var(--sl-border)] bg-[var(--sl-surface-soft)] opacity-60' },
  Expired: { badge: 'border-red-500/20 bg-red-500/10 text-red-300', card: 'border-red-500/20 bg-red-500/[0.04]' },
  'Not seen at Apple': { badge: 'border-amber-500/20 bg-amber-500/10 text-amber-300', card: 'border-amber-500/20 bg-amber-500/[0.04]' },
  [END_NOT_KNOWN]: { badge: 'border-amber-500/20 bg-amber-500/10 text-amber-300', card: 'border-amber-500/20 bg-amber-500/[0.04]' },
  'Ends soon': { badge: 'border-amber-500/20 bg-amber-500/10 text-amber-300', card: 'border-amber-500/20 bg-amber-500/[0.04]' },
  Valid: { badge: 'border-emerald-500/20 bg-emerald-500/10 text-emerald-300', card: 'border-[var(--sl-border)] bg-[var(--sl-surface-soft)]' },
};

function CertStatusBadge({ status }: { status: CertificateStatus }) {
  return (
    <span className={`shrink-0 rounded-full border px-2 py-0.5 text-[9px] font-semibold uppercase tracking-wider ${CERTIFICATE_LOOKS[status].badge}`}>
      {status}
    </span>
  );
}

/* ── Certificate expiry timeline ───────────────────────────────────── */

function CertTimeline({ cert }: { cert: { createdAt: string; expiresAt: string; serialNumber: string } }) {
  const created = new Date(cert.createdAt).getTime();
  const expires = new Date(cert.expiresAt).getTime();
  const now = Date.now();
  const total = expires - created;
  const elapsed = Math.min(now - created, total);
  const pct = total > 0 ? Math.round((elapsed / total) * 100) : 100;
  const daysLeft = Math.max(0, Math.ceil((expires - now) / (1000 * 60 * 60 * 24)));

  return (
    <div className="mt-2">
      <p className="mb-1 text-[11px] text-[var(--sl-muted)]">Created {new Date(cert.createdAt).toLocaleDateString()}</p>
      <div className="h-2 rounded-full bg-white/[0.06] overflow-hidden">
        <div
          className={`h-full rounded-full transition-all ${
            daysLeft <= 1 ? 'bg-[var(--sl-danger)]' : daysLeft <= CERTIFICATE_ENDS_SOON_DAYS ? 'bg-[var(--sl-warning)]' : 'bg-[var(--sl-accent)]'
          }`}
          style={{ width: `${pct}%` }}
        />
      </div>
    </div>
  );
}

export default function AppleAccountPage() {
  const accounts = useLoad(lists.accounts);
  const appIds = useLoad(lists.appIds);
  const certificates = useLoad(lists.certificates);
  const [loadingDetails, setLoadingDetails] = useState(false);
  /** The Apple ID to start with, empty for a new one, null when the form is closed. */
  const [signInAs, setSignInAs] = useState<string | null>(null);

  const reload = useCallback(async () => {
    setLoadingDetails(true);
    await Promise.all([lists.accounts, lists.appIds, lists.certificates].map((load) => load.read()));
    setLoadingDetails(false);
  }, []);

  usePageRefresh(reload, { minIntervalMs: 15_000 });

  useSSE({
    'account-update': (data) => {
      if (Array.isArray(data)) lists.accounts.arrived(data as AppleAccount[]);
    },
  });

  const signingInTo = valueOf(accounts, []).find(({ appleId }) => appleId === signInAs);
  /** What opened the form can be gone with the answer. The account and the button at the top stay. */
  const closeForm = () => {
    document.getElementById(signingInTo ? `account-${signingInTo.id}` : 'add-apple-account')?.focus();
    setSignInAs(null);
    void reload();
  };

  return (
    <div className="sl-page animate-fadeIn">
      <PageHeader
        eyebrow="Apple Account"
        title="Your Apple Accounts"
        description="SideLink signs your apps with them. Your App IDs and certificates are here too."
        actions={(
          <button id="add-apple-account" onClick={() => setSignInAs('')} className="sl-btn-primary flex items-center gap-2">
            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M12 4.5v15m7.5-7.5h-15" /></svg>
            Add Apple Account
          </button>
        )}
        stats={[
          { label: 'Apple Accounts', value: countText(accounts, (all) => all.length), tone: 'teal' },
          { label: 'Signed in', value: countText(accounts, (all) => all.filter((account) => account.status === 'active').length), tone: 'lime' },
          { label: 'Certificates', value: countText(certificates, (all) => all.length), tone: 'sky' },
          { label: 'App IDs', value: countText(appIds, ({ ids }) => ids.length), tone: 'amber' },
        ]}
      />

      {signInAs !== null && (
        <div className="animate-fadeInUp">
          <SignInForm key={signInAs} initialAppleId={signInAs} knownLock={signingInTo?.lock == null ? null : { appleId: signInAs, number: signingInTo.lock, isCertain: signingInTo.status === 'locked' }} onDone={closeForm} />
        </div>
      )}

      <LoadedList from={lists.accounts} loading={
        <div className="space-y-4 animate-fadeIn">
          {/* Account card skeletons */}
          {Array.from({ length: 2 }).map((_, i) => (
            <div key={i} className="sl-card p-4">
              <div className="flex items-center gap-3">
                <div className="sl-skeleton h-9 w-9 rounded-lg shrink-0" />
                <div className="flex-1 space-y-2">
                  <div className="sl-skeleton h-3.5 w-48" />
                  <div className="sl-skeleton h-3 w-32" />
                </div>
                <div className="sl-skeleton h-8 w-20 rounded-lg" />
              </div>
            </div>
          ))}
          {/* Certificate section skeleton */}
          <div className="sl-card p-5 space-y-3">
            <div className="sl-skeleton h-4 w-28" />
            <div className="sl-skeleton h-3 w-64" />
            <div className="sl-skeleton h-3 w-full" />
            <div className="sl-skeleton h-3 w-3/5" />
          </div>
        </div>
      } empty={
        <EmptyState
          title="No Apple Account added"
          description="SideLink signs apps with your Apple Account, so it needs one before it can install anything."
          icon={<svg className="w-10 h-10" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1}><path strokeLinecap="round" strokeLinejoin="round" d="M15.75 5.25a3 3 0 013 3m3 0a6 6 0 01-7.029 5.912c-.563-.097-1.159.026-1.563.43L10.5 17.25H8.25v2.25H6v2.25H2.25v-2.818c0-.597.237-1.17.659-1.591l6.499-6.499c.404-.404.527-1 .43-1.563A6 6 0 1121.75 8.25z" /></svg>}
        />
      }>
        {(accounts) => <div className="space-y-6 stagger-children">
          {loadingDetails && (
            <div className="sl-card px-4 py-2 text-[12px] text-[var(--sl-muted)]">Loading App IDs and certificates...</div>
          )}
          <div className="space-y-2">
            <SectionHeading title="Apple Accounts" />
            {accounts.map(a => (
              <AccountCard key={a.id} account={a} weeklyUsage={valueOf(appIds, null)?.usage.find((entry) => entry.accountId === a.id)} onChanged={reload} onEnterPassword={() => setSignInAs(a.appleId)} />
            ))}
          </div>

          <section className="sl-card p-5 space-y-4">
            <div>
              <h3 className="text-[13px] font-semibold text-[var(--sl-text)]">App IDs</h3>
              <p className="mt-1 text-[12px] text-[var(--sl-muted)]">Each app and each extension needs one. Apple decides how many you can make. The numbers here only count what SideLink made.</p>
            </div>

            <LoadedList from={lists.appIds} isEmpty={({ ids, usage }) => ids.length + usage.length === 0}
              loading={<p className="text-[12px] text-[var(--sl-muted)]">Loading App IDs...</p>}
              empty={<p className="text-[12px] text-[var(--sl-muted)]">No App IDs yet.</p>}
            >
              {({ ids, usage }) => <>
              {usage.length > 0 && (
                <div className="grid gap-2 md:grid-cols-2">
                  {usage.map(entry => (
                    <div key={entry.accountId} className="rounded-xl border border-[var(--sl-border)] bg-[var(--sl-surface-soft)] p-3 text-xs">
                      <p className="font-semibold text-[var(--sl-text)] [overflow-wrap:anywhere]">{entry.appleId}</p>
                      <p className="mt-1 text-[var(--sl-muted)]">Made by SideLink in the last 7 days: {entry.weeklyCreated}{entry.weeklyLimit !== null && ` of ${entry.weeklyLimit}`}</p>
                    </div>
                  ))}
                </div>
              )}
              <div className="space-y-2">
                {ids.length === 0 && <p className="text-[12px] text-[var(--sl-muted)]">No App IDs yet.</p>}
                {ids.map(appId => <AppIdRow key={appId.id} appId={appId} onChanged={reload} />)}
              </div>
              </>}
            </LoadedList>
          </section>

          <section className="sl-card p-5 space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-[13px] font-semibold text-[var(--sl-text)]">Certificates</h3>
                <p className="mt-1 text-[12px] text-[var(--sl-muted)]">Your apps are signed with these, and stop opening when one ends. Replace one that is over or that Apple no longer has.</p>
              </div>
            </div>

            <LoadedList from={lists.certificates}
              loading={<p className="text-[12px] text-[var(--sl-muted)]">Loading certificates...</p>}
              empty={<p className="text-[12px] text-[var(--sl-muted)]">No certificates yet.</p>}
            >
              {(certificates) => <div className="space-y-2">
                {certificates.map((certificate) => {
                  const expiresAt = new Date(certificate.expiresAt);
                  const status = certificateStatus(certificate);
                  const isOver = isCertificateOver(certificate);
                  // How many days are left counts only while Apple has it.
                  const isEndKnown = endTime(certificate.expiresAt) !== null;
                  const hasDays = !isOver && isEndKnown && status !== 'Not seen at Apple';
                  const matchingAccount = accounts.find((a) => a.id === certificate.accountId);

                  return (
                    <div key={certificate.id} className={`rounded-xl border p-3 ${CERTIFICATE_LOOKS[status].card}`}>
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                            <p className="text-[12px] font-semibold text-[var(--sl-text)] truncate">{certificate.commonName}</p>
                            <CertStatusBadge status={status} />
                          </div>
                          <p className="mt-1 font-mono text-[11px] text-[var(--sl-muted)] truncate">Serial number: {certificate.serialNumber}</p>
                          {status !== 'Ended early' && isEndKnown && (
                            <div className="mt-1 flex items-center gap-2">
                              {hasDays && <ExpiryBadge expiresAt={certificate.expiresAt} />}
                              <span className="text-[11px] text-[var(--sl-muted)]">{hasDays ? '· ' : isOver ? 'Ended ' : 'Ends '}{expiresAt.toLocaleDateString()}</span>
                            </div>
                          )}
                          <p className="mt-1 text-[11px] text-[var(--sl-muted)] [overflow-wrap:anywhere]">{certificate.accountAppleId ?? certificate.teamName ?? certificate.teamId}</p>
                          {hasDays && <CertTimeline cert={certificate} />}
                        </div>
                        {!isOver && matchingAccount?.status === 'active' && (
                          <CertRotateButton accountId={certificate.accountId} certificateId={certificate.id} onDone={() => void reload()} />
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>}
            </LoadedList>
          </section>
        </div>}
      </LoadedList>
    </div>
  );
}

function AppIdRow({ appId, onChanged }: { appId: AppleAppIdRecord; onChanged: () => void }) {
  const { toast } = useToast();
  const confirm = useConfirm();

  const remove = async () => {
    const ok = await confirm({
      title: 'Delete App ID',
      message: `Delete the App ID of ${appId.name} (${appId.bundleId})? A later install can then use it again, if Apple allows it to be deleted.`,
      confirmLabel: 'Delete',
      danger: true,
    });
    if (!ok) return;

    try {
      await api.deleteAppleAppId(appId.id);
      toast('success', 'App ID deleted');
      onChanged();
    } catch (e: unknown) {
      toast('error', getErrorMessage(e, 'The App ID was not deleted'));
    }
  };

  return (
    <div className="rounded-xl border border-[var(--sl-border)] bg-[var(--sl-surface-soft)] p-3">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[12px] font-semibold text-[var(--sl-text)] truncate">{appId.name}</p>
          <p className="mt-1 font-mono text-[11px] text-[var(--sl-muted)] truncate">{appId.bundleId}</p>
          <p className="mt-1 text-[11px] text-[var(--sl-muted)] [overflow-wrap:anywhere]">{appId.accountAppleId ?? appId.teamName ?? appId.teamId}</p>
        </div>
        {appId.usedBy
          ? <p className="max-w-[55%] text-right text-[11px] text-[var(--sl-muted)] [overflow-wrap:anywhere]">Used by {appId.usedBy}</p>
          : <button onClick={remove} className="sl-btn-danger sl-btn-xs">Delete</button>}
      </div>
    </div>
  );
}

function AccountCard({ account, weeklyUsage, onChanged, onEnterPassword }: { account: AppleAccount; weeklyUsage?: AppleAppIdUsageRecord; onChanged: (force?: boolean) => Promise<void>; onEnterPassword: () => void }) {
  const [removing, setRemoving] = useState(false);
  /** After "signed-in" the list still has to say so too. Until then the card offers nothing. */
  const [reAuthState, setReAuthState] = useState<'idle' | 'loading' | '2fa' | '2fa-submitting' | 'signed-in'>('idle');
  const [challenge, setChallenge] = useState<Apple2FAChallenge | null>(null);
  const [isSending, setSending] = useState(false);
  const [code, setCode] = useState('');
  const [problem, setError] = useState('');
  const error = helpfulProblem(problem, account.needs);
  const { toast } = useToast();
  const confirm = useConfirm();

  // What is saved cannot work there, so the form opens. After a lock Apple makes people choose a new password.
  const opensForm = account.needs === 'password' || account.needs === 'unlock';
  const needsReAuth = account.status !== 'active';
  const isAtTheCode = reAuthState === '2fa' || reAuthState === '2fa-submitting';
  useFocusBack(needsReAuth && reAuthState === 'idle' ? `sign-in-${account.id}` : `account-${account.id}`, !isAtTheCode && reAuthState !== 'loading');
  const usageLabel = weeklyUsage && weeklyUsage.weeklyLimit !== null ? `${weeklyUsage.weeklyCreated}/${weeklyUsage.weeklyLimit} App IDs this week` : null;

  // The code can also be entered in Activity, in another window or on the phone, and it ends by itself.
  const isOver = isAtTheCode && account.needs !== 'code';
  useEffect(() => {
    if (account.needs === 'code' || (account.needs !== null && !isOver)) return;
    setReAuthState((state) => state === '2fa' ? 'idle' : state);
    setCode('');
    setError('');
    // Only when it changes: a code that was asked for a moment ago is not in the list yet.
  }, [account.needs]);

  const noteSignedIn = () => {
    toast('success', `Signed in as ${account.appleId}`);
    setCode('');
    setReAuthState('signed-in');
    void onChanged().finally(() => setReAuthState('idle'));
  };

  /** With an empty field: what was typed before was for a code that has ended. */
  const askForCode = (request: Apple2FAChallenge) => {
    setChallenge(request);
    setCode('');
    setReAuthState('2fa');
  };

  /** Only opens it. When it is over, a new sign-in is a press of its own, because that sends the password. */
  const openCode = async () => {
    setError('');
    try {
      const { data } = await api.openAppleCode(account.id);
      if (data) return askForCode(data);
      // Somebody can have signed in since the list was read, and then nobody has to start over.
      const { data: now } = await api.getAppleAccount(account.id);
      await onChanged();
      if (now?.needs === 'sign-in') setError(CODE_IS_OVER);
    } catch (e: unknown) {
      setError(getErrorMessage(e, 'Could not open the code'));
    }
  };

  const startReAuth = async () => {
    setError('');
    setReAuthState('loading');
    try {
      const res = await api.reAuthAccount(account.id);
      if (res.data && 'requires2FA' in res.data && res.data.requires2FA) {
        askForCode(res.data as Apple2FAChallenge);
      } else {
        noteSignedIn();
      }
    } catch (e: unknown) {
      setError(getErrorMessage(e, 'Signing in did not work'));
      setReAuthState('idle');
    }
  };

  const submitReAuth2FA = async () => {
    setError('');
    setReAuthState('2fa-submitting');
    try {
      await api.reAuthSubmit2FA(account.id, code, challenge?.id);
      noteSignedIn();
    } catch (e: unknown) {
      const { request, isSignedIn } = await afterRefusal(challenge?.id, e);
      if (isSignedIn) return noteSignedIn();
      setError(getErrorMessage(e, 'The code was not accepted'));
      setCode('');
      if (request) setChallenge(request);
      setReAuthState(request === null ? 'idle' : '2fa');
    }
  };

  const remove = async () => {
    let apps: InstalledApp[];
    try {
      apps = listIn(await api.listInstalledApps()).filter((app) => app.accountId === account.id);
    } catch (e: unknown) {
      toast('error', getErrorMessage(e, 'Could not check which apps need this'));
      return;
    }
    const { message, losses } = describeAccountRemoval(account, apps);
    const ok = await confirm({
      title: 'Remove Apple Account',
      message,
      details: losses,
      confirmLabel: 'Remove',
      danger: true,
    });
    if (!ok) return;
    setRemoving(true);
    try {
      await api.removeAppleAccount(account.id);
      toast('success', `Removed ${account.appleId}`);
      void onChanged();
    } catch (e: unknown) {
      toast('error', getErrorMessage(e, 'The Apple Account was not removed'));
    } finally {
      setRemoving(false);
    }
  };

  return (
    <div className="sl-card overflow-hidden animate-fadeInUp">
      <div className="p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <div className={`flex h-9 w-9 items-center justify-center rounded-lg shrink-0 ${needsReAuth ? 'bg-amber-500/10' : 'bg-[var(--sl-accent)]/10'}`}>
            <svg className={`w-4.5 h-4.5 ${needsReAuth ? 'text-amber-400' : 'text-[var(--sl-accent)]'}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}><path strokeLinecap="round" strokeLinejoin="round" d="M15.75 5.25a3 3 0 013 3m3 0a6 6 0 01-7.029 5.912c-.563-.097-1.159.026-1.563.43L10.5 17.25H8.25v2.25H6v2.25H2.25v-2.818c0-.597.237-1.17.659-1.591l6.499-6.499c.404-.404.527-1 .43-1.563A6 6 0 1121.75 8.25z" /></svg>
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <p id={`account-${account.id}`} tabIndex={-1} className="text-[13px] font-semibold text-[var(--sl-text)] truncate">{account.appleId}</p>
              <AccountTypeBadge accountType={account.accountType ?? 'unknown'} />
            </div>
            <div className="flex flex-wrap items-center gap-2 mt-0.5">
              <StatusBadge status={account.status} />
              <span className="text-[11px] text-[var(--sl-muted)]">
                {account.teamName ?? 'Unknown team'}
              </span>
              {usageLabel && (
                <span className="text-[11px] text-amber-300/90">{usageLabel}</span>
              )}
            </div>
            <AccountLimitsInfo accountType={account.accountType ?? 'unknown'} />
          </div>
        </div>
        <div className="flex items-center gap-1.5">
          {needsReAuth && (reAuthState === 'idle' || reAuthState === 'loading') && (
            <button id={`sign-in-${account.id}`} onClick={reAuthState === 'loading' ? undefined : opensForm ? onEnterPassword : account.needs === 'code' ? openCode : startReAuth} aria-disabled={reAuthState === 'loading' || undefined} className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-amber-400 hover:text-amber-300 px-2.5 py-1.5 rounded-lg hover:bg-amber-500/8 transition-all">
              {reAuthState === 'loading' && <span className="h-3 w-3 animate-spin rounded-full border-2 border-amber-500/30 border-t-amber-400" />}
              {reAuthState === 'loading' ? 'Signing in...' : account.status === 'locked' ? 'Sign in after unlocking' : account.needs === 'code' ? 'Enter the code' : account.needs !== 'password' ? 'Sign in again' : isAboutTheAddress(account.waitsBecause) ? 'Check the address' : 'Enter the password'}
            </button>
          )}
          <button
            onClick={remove}
            disabled={removing || reAuthState === 'loading' || reAuthState === '2fa-submitting'}
            className="sl-btn-danger sl-btn-xs disabled:opacity-50"
          >
            {removing ? 'Removing...' : 'Remove'}
          </button>
        </div>
      </div>

      {/* Inline 2FA prompt for re-auth */}
      {isAtTheCode && (
        <div className="border-t border-[var(--sl-border)] px-4 py-3.5 bg-amber-500/[0.02]">
          <AppleCodeField
            challenge={challenge}
            onChallenge={(next, reason = '') => {
              setError(next ? '' : reason);
              if (next) return setChallenge(next);
              setReAuthState('idle');
              // Without live updates the account would go on waiting for this code, and hide that it is over.
              void onChanged();
            }}
            onSignedIn={noteSignedIn}
            isSending={isSending}
            onSending={setSending}
            code={code}
            onCode={setCode}
            onSubmit={() => { void submitReAuth2FA(); }}
            error={error}
            disabled={reAuthState === '2fa-submitting'}
            autoFocus
          >
            <button
              onClick={submitReAuth2FA}
              disabled={reAuthState === '2fa-submitting' || isSending || code.length !== 6}
              className="sl-btn-secondary disabled:opacity-50"
            >
              {reAuthState === '2fa-submitting' ? (
                <span className="flex items-center gap-1.5">
                  <span className="h-3 w-3 animate-spin rounded-full border-2 border-white/30 border-t-white" />
                  Checking
                </span>
              ) : 'Submit code'}
            </button>
            <button onClick={() => { setReAuthState('idle'); setCode(''); setError(''); }} className="sl-btn-ghost sl-btn-sm">Cancel</button>
          </AppleCodeField>
        </div>
      )}

      {!error && reAuthState === 'idle' && account.waitsBecause && (
        <div className="border-t border-[var(--sl-border)] px-4 py-2.5">
          <p className="text-[12px] text-[var(--sl-muted)]">{account.waitsBecause}</p>
        </div>
      )}

      {/* Error banner (non-2FA) */}
      {error && reAuthState === 'idle' && (
        <ErrorBox message={error} className="m-3" />
      )}
    </div>
  );
}

export function SignInForm({ initialAppleId, knownLock = null, onDone }: { initialAppleId: string; knownLock?: Parameters<typeof useAppleSignIn>[0]; onDone: () => void }) {
  const [appleId, setAppleId] = useState(initialAppleId);
  const [password, setPassword] = useState('');
  const [signIn, { step, challenge, code, error, isBusy, isSending }] = useAppleSignIn(knownLock);
  const lock = signIn.lockOn(appleId);
  const { toast } = useToast();

  // The form opens at the top of the page, which can be far from the account.
  useEffect(() => {
    document.getElementById(initialAppleId ? 'apple-pwd' : 'apple-id')?.focus();
  }, [initialAppleId]);
  useFocusBack('apple-pwd', step === 'form' && !isBusy);

  // It is not needed on the page any more.
  useEffect(() => { if (step === 'code') setPassword(''); }, [step]);

  const finish = async (signingIn: Promise<boolean>) => {
    if (!await signingIn) return;
    toast('success', 'Signed in to Apple');
    onDone();
  };
  const submit = () => { void finish(signIn.start(appleId, password)); };
  const submitCode = () => { void finish(signIn.sendCode()); };

  return (
    <div className="sl-card p-6 animate-scaleIn">
      <div className="flex items-center justify-between mb-5">
        <h3 className="text-[13px] font-semibold text-[var(--sl-text)]">
          {step === 'form' ? 'Sign in to Apple' : 'Code from Apple'}
        </h3>
        <button onClick={onDone} className="sl-btn-ghost sl-btn-xs">Cancel</button>
      </div>

      {step === 'form' && <FormError id="apple-error" title="Signing in did not work" message={error} className="mb-4" />}
      <FormStatus message={step === 'form' && isBusy ? SIGNING_IN : ''} className="mb-4" />

      {step === 'form' ? (
        <form onSubmit={(event) => { event.preventDefault(); submit(); }} className="space-y-3">
          <div>
            <label htmlFor="apple-id" className="text-[12px] text-[var(--sl-muted)] block mb-1.5">Apple Account</label>
            <input id="apple-id" type="text" autoComplete="email" placeholder="name@example.com" value={appleId} readOnly={isBusy} onChange={e => setAppleId(e.target.value)} aria-describedby={error ? 'apple-error' : undefined} className="sl-input" />
          </div>
          <div>
            <label htmlFor="apple-pwd" className="text-[12px] text-[var(--sl-muted)] block mb-1.5">Password</label>
            <PasswordInput id="apple-pwd" autoComplete="off" placeholder="Password" value={password} readOnly={isBusy} onChange={setPassword} aria-describedby={error ? 'apple-error' : undefined} />
          </div>
          <AppleUnlockedCheck lock={lock} onTick={signIn.tickLock} />
          <p className="text-[11px] text-[var(--sl-muted)] opacity-60">SideLink signs your apps with this Apple Account. It saves the password encrypted, on the computer it runs on.</p>
          <button type="submit" disabled={isBusy || !appleId || !password || lock?.isTicked === false} className="sl-btn-primary w-full">
            {isBusy ? (
              <span className="flex items-center justify-center gap-2">
                <span className="h-4 w-4 animate-spin rounded-full border-2 border-white/30 border-t-white" />
                Signing in...
              </span>
            ) : 'Sign in'}
          </button>
        </form>
      ) : (
        <div className="space-y-3">
          <AppleCodeField
            challenge={challenge}
            onChallenge={signIn.receiveChallenge}
            onSignedIn={onDone}
            isSending={isSending}
            onSending={signIn.noteSending}
            code={code}
            onCode={signIn.typeCode}
            onSubmit={submitCode}
            error={error}
            disabled={isBusy}
            autoFocus
          />
          <button onClick={submitCode} disabled={isBusy || isSending || code.length !== 6} className="sl-btn-primary w-full">
            {isBusy ? (
              <span className="flex items-center justify-center gap-2">
                <span className="h-4 w-4 animate-spin rounded-full border-2 border-white/30 border-t-white" />
                Checking...
              </span>
            ) : 'Submit code'}
          </button>
        </div>
      )}
    </div>
  );
}

function CertRotateButton({ accountId, certificateId, onDone }: { accountId: string; certificateId: string; onDone: () => void }) {
  const [rotating, setRotating] = useState(false);
  const { toast } = useToast();
  const confirm = useConfirm();

  const handleRotate = async () => {
    let apps: InstalledApp[];
    try {
      apps = listIn(await api.listInstalledApps()).filter((app) => app.certificateId === certificateId && app.status === 'active');
    } catch (e: unknown) {
      toast('error', getErrorMessage(e, 'Could not check which apps need this'));
      return;
    }
    const ok = await confirm({
      title: 'Replace certificate',
      message: `SideLink ends this certificate and gets a new one from Apple. Every app signed with the old one is due at once, and can stop opening until it is renewed. Keep your devices connected.${apps.length > 0 ? ' It signed:' : ''}`,
      details: appsOnDevices(apps),
      confirmLabel: 'Replace',
      danger: true,
    });
    if (!ok) return;

    setRotating(true);
    try {
      const res = await api.rotateCertificate(accountId, certificateId);
      const data = res.data;
      toast('success', `Certificate replaced.${data ? ` ${data.revokedCount} old certificate${data.revokedCount === 1 ? '' : 's'} ended.` : ''}`);
    } catch (e: unknown) {
      toast('error', getErrorMessage(e, 'The certificate was not replaced'));
    } finally {
      setRotating(false);
      // Also after a failure: Apple may have ended the old one, or the account may need a sign-in now.
      onDone();
    }
  };

  return (
    <button
      onClick={handleRotate}
      disabled={rotating}
      className="sl-btn-ghost sl-btn-xs shrink-0 flex items-center gap-1.5"
    >
      {rotating ? (
        <span className="h-3 w-3 animate-spin rounded-full border-2 border-[var(--sl-muted)]/40 border-t-[var(--sl-muted)]" />
      ) : (
        <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}><path strokeLinecap="round" strokeLinejoin="round" d="M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0l3.181 3.183a8.25 8.25 0 0013.803-3.7M4.031 9.865a8.25 8.25 0 0113.803-3.7l3.181 3.182" /></svg>
      )}
      {rotating ? 'Replacing...' : 'Replace'}
    </button>
  );
}
