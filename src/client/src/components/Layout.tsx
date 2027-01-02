import { useEffect, useMemo, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { getNavigationByPath } from '../../../shared/navigation';
import { useElectron } from '../hooks/useElectron';
import { useGlobalShortcuts } from '../hooks/useKeyboardShortcuts';
import { signOut } from '../lib/sign-out';
import { getErrorMessage } from '../lib/errors';
import { findDevices, lists } from '../lib/lists';
import { problemOf, useLoad, valueOf } from '../lib/loads';
import { DesktopSidebar } from './shell/DesktopSidebar';
import { MobileNavigation } from './shell/MobileNavigation';
import { READINESS_TEXT, type NavigationBadges, type WorkspaceReadiness } from './shell/types';
import { BrandIcon } from './BrandIcon';
import { useInstallModal } from './InstallModal';
import { useToast } from './Toast';
import { UpdateBanner } from './UpdateBanner';

const HEALTH_CHECK_MS = 15_000;

export default function Layout({ children, onLogout }: { children: React.ReactNode; onLogout: () => void }) {
  const navigate = useNavigate();
  const location = useLocation();
  const [scanningDevices, setScanningDevices] = useState(false);
  const { info } = useElectron();
  const health = useLoad(lists.health);
  const desktopHealth = valueOf(health, null);
  useEffect(() => {
    void lists.health.read();
    const checking = window.setInterval(() => { if (document.visibilityState === 'visible') void lists.health.read(); }, HEALTH_CHECK_MS);
    return () => window.clearInterval(checking);
  }, []);
  const { openInstall } = useInstallModal();
  const { toast } = useToast();
  const destination = useMemo(() => getNavigationByPath(location.pathname), [location.pathname]);
  const macChromeInset = info.isElectron && info.platform === 'darwin';

  useGlobalShortcuts();

  useEffect(() => {
    document.title = `${destination?.title ?? 'SideLink'} · SideLink`;
  }, [destination]);

  const readiness: WorkspaceReadiness = problemOf(health) !== null
    ? 'unknown'
    : !desktopHealth
    || desktopHealth.helper.doctor.appleAuthReady === undefined
    ? 'checking'
    : desktopHealth.readiness.overall
      ? 'ready'
      : 'attention';

  const badges = useMemo<NavigationBadges>(() => {
    if (!desktopHealth) return {};
    const result: NavigationBadges = {};
    const accountIssues = desktopHealth.accounts.needsAttention;
    if (accountIssues > 0) {
      result.apple = {
        count: accountIssues,
        tone: 'danger',
        label: `${accountIssues} Apple Account${accountIssues === 1 ? '' : 's'} ${accountIssues === 1 ? 'needs' : 'need'} attention`,
      };
    }
    const expiring = desktopHealth.scheduler.pendingRefreshCount;
    if (expiring > 0) {
      result.apps = {
        count: expiring,
        tone: 'warning',
        label: `${expiring} app${expiring === 1 ? '' : 's'} due for renewal`,
      };
    }
    const activeJobs = desktopHealth.installs.queued
      + desktopHealth.installs.running
      + desktopHealth.installs.waitingFor2FA;
    if (activeJobs > 0) {
      result.activity = {
        count: activeJobs,
        tone: desktopHealth.installs.waitingFor2FA > 0 ? 'warning' : 'accent',
        label: `${activeJobs} in progress${
          desktopHealth.installs.waitingFor2FA > 0
            ? `, ${desktopHealth.installs.waitingFor2FA} waiting for a code`
            : ''
        }`,
      };
    }
    return result;
  }, [desktopHealth]);

  const handleLogout = async () => {
    if (!await signOut()) {
      toast('error', 'Signing out did not work, so you are still signed in. Try again.');
      return;
    }
    onLogout();
    navigate('/');
  };

  const handleScanDevices = async () => {
    if (scanningDevices) return;
    setScanningDevices(true);
    try {
      const devices = await findDevices();
      toast('success', `Found ${devices.length} device${devices.length === 1 ? '' : 's'}`);
    } catch (error: unknown) {
      toast('error', getErrorMessage(error, 'Could not look for devices'));
    } finally {
      setScanningDevices(false);
    }
  };

  const openCommands = () => {
    document.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'k',
      metaKey: navigator.platform?.toLowerCase().includes('mac'),
      ctrlKey: !navigator.platform?.toLowerCase().includes('mac'),
      bubbles: true,
    }));
  };

  return (
    <div className="sl-app-shell">
      <a href="#main-content" className="sl-skip-link">Skip to content</a>
      <DesktopSidebar
        badges={badges}
        readiness={readiness}
        macChromeInset={macChromeInset}
        scanningDevices={scanningDevices}
        onInstall={openInstall}
        onScanDevices={() => { void handleScanDevices(); }}
        onSearch={openCommands}
        onLogout={() => { void handleLogout(); }}
      />

      <div className="sl-shell-workspace">
        <header className={`sl-mobile-topbar ${macChromeInset ? 'sl-mobile-topbar-mac' : ''}`}>
          <div className="flex min-w-0 items-center gap-2.5">
            <BrandIcon className="h-7 w-7 shrink-0" />
            <div className="min-w-0">
              <p className="truncate text-[13px] font-semibold text-[var(--sl-text)]">{destination?.title ?? 'SideLink'}</p>
              <p className="truncate text-[10px] text-[var(--sl-muted)]">{destination?.description ?? ''}</p>
            </div>
          </div>
          <span className={`sl-mobile-readiness sl-mobile-readiness-${readiness}`}>
            <span className={`sl-workspace-dot sl-workspace-dot-${readiness}`} aria-hidden="true" />
            {READINESS_TEXT[readiness]}
          </span>
        </header>

        <main id="main-content" tabIndex={-1} className="sl-shell-main outline-none">
          <UpdateBanner />
          <div className="sl-shell-content">{children}</div>
        </main>

        <MobileNavigation
          badges={badges}
          scanningDevices={scanningDevices}
          onInstall={openInstall}
          onScanDevices={() => { void handleScanDevices(); }}
          onSearch={openCommands}
          onLogout={() => { void handleLogout(); }}
        />
      </div>
    </div>
  );
}
