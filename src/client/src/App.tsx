import { Routes, Route, Navigate, useNavigate } from 'react-router-dom';
import { useState, useEffect, useCallback, lazy, Suspense } from 'react';
import { api, setSessionExpiredHandler, type SetupAccess } from './lib/api';
import { getElectronAPI } from './lib/electron';
import { endLogin } from './lib/login';
import { ToastProvider, useToast } from './components/Toast';
import { ConfirmProvider } from './components/ConfirmModal';
import { InstallModalProvider } from './components/InstallModal';
import Layout from './components/Layout';
import { ErrorBoundary } from './components/ErrorBoundary';
import { CommandPalette } from './components/CommandPalette';
import LoginPage from './pages/LoginPage';
import {
  NAVIGATION_DESTINATIONS,
  getNavigationByAction,
  type NavigationDestinationId,
} from '../../shared/navigation';

const DashboardPage = lazy(() => import('./pages/DashboardPage'));
const SetupWizard = lazy(() => import('./pages/SetupWizard'));
const AppleAccountPage = lazy(() => import('./pages/AppleAccountPage'));
const DevicesPage = lazy(() => import('./pages/DevicesPage'));
const AppsPage = lazy(() => import('./pages/AppsPage'));
const InstallPage = lazy(() => import('./pages/InstallPage'));
const InstalledPage = lazy(() => import('./pages/InstalledPage'));
const LogsPage = lazy(() => import('./pages/LogsPage'));
const SettingsPage = lazy(() => import('./pages/SettingsPage'));
const SourcesPage = lazy(() => import('./pages/SourcesPage'));

const AUTHENTICATED_PAGE_COMPONENTS = {
  today: DashboardPage,
  apple: AppleAccountPage,
  devices: DevicesPage,
  library: AppsPage,
  activity: InstallPage,
  apps: InstalledPage,
  logs: LogsPage,
  sources: SourcesPage,
  settings: SettingsPage,
} satisfies Record<NavigationDestinationId, React.LazyExoticComponent<React.ComponentType>>;

function PageSuspense({ children }: { children: React.ReactNode }) {
  return (
    <Suspense fallback={
      <div className="flex items-center justify-center py-20">
        <div className="flex items-center gap-3">
          <div className="h-5 w-5 animate-spin rounded-full border-2 border-[var(--sl-accent)]/70 border-t-transparent" />
          <span className="text-sm text-[var(--sl-muted)]">Loading...</span>
        </div>
      </div>
    }>
      {children}
    </Suspense>
  );
}

export default function App() {
  const [authState, setAuthState] = useState<{
    loading: boolean;
    /** The server did not say how things are, so no page can be right. */
    unreachable: boolean;
    setupComplete: boolean;
    authenticated: boolean;
    setup?: SetupAccess;
    fromNpx?: true;
  }>({ loading: true, unreachable: false, setupComplete: false, authenticated: false });
  const [wasSessionExpired, setWasSessionExpired] = useState(false);

  // Register global 401 handler
  useEffect(() => {
    setSessionExpiredHandler((reason) => {
      setAuthState(s => ({ ...s, authenticated: false }));
      setWasSessionExpired(reason === 'session-expired');
    });
  }, []);

  // What one person saw is not kept for whoever signs in next.
  useEffect(() => {
    if (authState.authenticated) return;
    endLogin();
  }, [authState.authenticated]);

  const loadStatus = useCallback(() => {
    setAuthState(s => ({ ...s, loading: true }));
    api.authStatus()
      .then(({ data }) => {
        if (!data) throw new Error('No answer');
        setAuthState({ loading: false, unreachable: false, ...data });
      })
      .catch(() => setAuthState(s => ({ ...s, loading: false, unreachable: true })));
  }, []);
  useEffect(loadStatus, [loadStatus]);

  if (authState.loading) {
    return (
      <div className="flex h-screen items-center justify-center bg-[var(--sl-bg)]">
        <div className="sl-page-hero max-w-md">
          <div className="sl-page-hero-inner sl-hero-single-col">
          <div className="flex items-center gap-3">
            <div className="h-8 w-8 animate-spin rounded-full border-2 border-[var(--sl-accent)]/70 border-t-transparent" />
            <div>
              <p className="text-sm font-medium text-[var(--sl-text)]">Starting SideLink</p>
              <p className="text-xs text-[var(--sl-muted)]">This takes a moment.</p>
            </div>
          </div>
          </div>
        </div>
      </div>
    );
  }

  if (authState.unreachable) {
    return (
      <div className="flex h-screen items-center justify-center bg-[var(--sl-bg)] px-4">
        <section role="alert" className="sl-panel w-full max-w-md">
          <h1 className="text-xl font-semibold text-[var(--sl-text)]">SideLink does not answer</h1>
          <p className="mt-2 text-sm leading-6 text-[var(--sl-muted)]">
            It may still be starting, or it is not running on its computer. Your apps, Apple Accounts and settings are not affected.
          </p>
          <button onClick={loadStatus} className="sl-btn-primary mt-5" autoFocus>Try again</button>
        </section>
      </div>
    );
  }

  // Not yet set up → force setup
  if (!authState.setupComplete) {
    return (
      <ToastProvider>
        <PageSuspense>
          <SetupWizard access={authState.setup} onComplete={() => setAuthState(s => ({ ...s, setupComplete: true, authenticated: true }))} />
        </PageSuspense>
      </ToastProvider>
    );
  }

  // Not authenticated → login
  if (!authState.authenticated) {
    return (
      <ToastProvider>
        <LoginPage
          onLogin={() => { setAuthState(s => ({ ...s, authenticated: true })); setWasSessionExpired(false); }}
          sessionExpired={wasSessionExpired}
          fromNpx={authState.fromNpx}
        />
      </ToastProvider>
    );
  }

  return (
    <ToastProvider>
      <ConfirmProvider>
        <InstallModalProvider>
            <Layout onLogout={() => setAuthState(s => ({ ...s, authenticated: false }))}>
              <ErrorBoundary>
                <CommandPalette />
                <DeepLinkHandler />
                <NativeNotifications />
                <Routes>
                  {NAVIGATION_DESTINATIONS.map((destination) => {
                    const Page = AUTHENTICATED_PAGE_COMPONENTS[destination.id];
                    return (
                      <Route
                        key={destination.id}
                        path={destination.path}
                        element={<PageSuspense><Page /></PageSuspense>}
                      />
                    );
                  })}
                  <Route path="*" element={<Navigate to="/" replace />} />
                </Routes>
              </ErrorBoundary>
            </Layout>
        </InstallModalProvider>
      </ConfirmProvider>
    </ToastProvider>
  );
}

function DeepLinkHandler() {
  const navigate = useNavigate();

  useEffect(() => {
    const api = getElectronAPI();
    if (!api?.onDeepLink) return;

    const unsub = api.onDeepLink(({ action, params }) => {
      const destination = getNavigationByAction(action);
      if (destination) {
        const qs = new URLSearchParams(params).toString();
        navigate(qs ? `${destination.path}?${qs}` : destination.path);
      }
    });
    api.markRendererReady?.();

    return unsub;
  }, [navigate]);

  return null;
}

/** Register Electron IPC listeners for native notifications (U-02). */
function NativeNotifications() {
  const { toast } = useToast();
  useEffect(() => {
    const electronApi = getElectronAPI();
    if (!electronApi) return;

    const unsubs: Array<() => void> = [];

    if (electronApi.onInstallComplete) {
      unsubs.push(electronApi.onInstallComplete(({ appName }) => {
        toast('success', `Install complete: ${appName}`);
      }));
    }
    if (electronApi.onDeviceConnected) {
      unsubs.push(electronApi.onDeviceConnected(({ name }) => {
        toast('info', `Device connected: ${name}`);
      }));
    }

    return () => unsubs.forEach(fn => fn());
  }, [toast]);

  return null;
}
