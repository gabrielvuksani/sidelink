// ─── Electron Main Process ───────────────────────────────────────────
// Launches the Express backend, opens a BrowserWindow, sets up tray,
// native menus, IPC bridge, auto-updater, and deep link handling.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { Server } from 'node:http';
import os from 'node:os';
import { app, autoUpdater, BrowserWindow, dialog, globalShortcut, Notification, powerMonitor, session, shell } from 'electron';
import { ipcMain } from 'electron';

import { IPC } from './ipc-channels';
import type { InstallJob } from '../shared/types';
import { withDesktopRules } from '../shared/content-rules';
import {
  getNavigationByAction,
  getNavigationById,
  type NavigationDestinationId,
} from '../shared/navigation';

import { registerIpcHandlers } from './ipc-handlers';
import { setupAutoUpdater } from './auto-updater';
import { createTray, updateTrayMenu, destroyTray } from './tray';
import { createAppMenu } from './menu';
import { loadWindowState, saveWindowState, trackWindowState } from './window-state';
import {
  desktopPort,
  ensureDesktopRuntimeDataDirectory,
  resolveDesktopRuntimePolicy,
} from './runtime-mode';
import { startDiscoveryBroadcaster } from '../server/utils/discovery';
import { listenOnFreePort } from '../server/utils/listen';
import { holdDataFolder, RunsAlreadyError, type DataFolderHold } from '../server/utils/only-one';
import { createWebServer } from '../server/utils/web-server';
import { createDashboardRecoveryHandler } from './dashboard-recovery';
import { importAppFile } from './import-file';
import { createNotices } from './notices';
import { createDeepLinks, deepLinkIn, parseDeepLink, PROTOCOL } from './deep-links';
import { createQuitCheck } from './quit-check';
import { readTrayLists } from './tray-lists';
import { recoverDashboardAdmin } from '../server/services/auth-service';

// ── Constants ────────────────────────────────────────────────────────

const RESET_FRESH_ARG = '--sidelink-reset-fresh';
/** Somebody who quits waits this long for a reset. A key store that asks for something must not keep SideLink open for good. */
const RESET_ENDS_MS = 10_000;
const KEYCHAIN_SERVICE_NAME = 'com.sidelink.secrets';
const KEYCHAIN_ACCOUNT_NAME = 'master-key';

let server: Server | undefined;
let shutdownFn: (() => void) | undefined;
/** Nothing new starts after this. */
let stopTakingWork: (() => void) | undefined;
let listJobsInFlight: (() => InstallJob[]) | undefined;
let dataFolderHold: DataFolderHold | undefined;
let recoverDashboardPassword: ((username: string, password: string) => Promise<void>) | undefined;
let mainWindow: BrowserWindow | undefined;
let backendUrl: string | undefined;
let trayUpdateTimer: ReturnType<typeof setInterval> | undefined;
let stopDiscoveryBroadcast: (() => void) | undefined;
let internalToken: string | undefined;
let isQuitting = false;
/** Another SideLink runs already, so this one only ends. Nothing may start or be deleted beside the other one. */
let isSecond = false;
let pendingFilePaths: string[] = [];
let ensureWindowPromise: Promise<BrowserWindow | undefined> | null = null;

const deepLinks = createDeepLinks(() => mainWindow?.webContents.send(IPC.DEEP_LINK));

const quitCheck = createQuitCheck({
  tasks: () => listJobsInFlight?.() ?? [],
  async ask({ message, detail, goOn }, signal) {
    // On a Mac, a question without a window would hold up the very tasks it is about.
    const window = await ensureMainWindow();
    const options = {
      type: 'question' as const,
      title: 'SideLink',
      message,
      detail,
      buttons: ['Keep running', goOn],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      signal,
    };
    const { response } = await (window ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options));
    return response === 1;
  },
  showQuestion: () => void ensureMainWindow(),
  async stop() {
    // Gone, and not only hidden: a page that still loads would bring it back, and SideLink would stay.
    if (mainWindow) {
      saveWindowState(mainWindow);
      mainWindow.destroy();
    }
    destroyTray();
    if (isFreshResetRequested()) await Promise.race([freshReset, new Promise((resolve) => setTimeout(resolve, RESET_ENDS_MS))]);
    await stopBackend();
  },
  restartToReset() {
    const args = process.argv.slice(1).filter((arg) => arg !== RESET_FRESH_ARG && !arg.startsWith('sidelink://'));
    app.relaunch({ args: [...args, RESET_FRESH_ARG] });
  },
  quit() {
    isQuitting = true;
    app.quit();
  },
});

// ── Utility ──────────────────────────────────────────────────────────

function readEnv(...keys: string[]): string | undefined {
  for (const k of keys) {
    if (process.env[k]) return process.env[k];
  }
  return undefined;
}

const runtimePolicy = resolveDesktopRuntimePolicy(process.env, app.getPath('userData'));
const smokeTestMode = runtimePolicy.mode === 'smoke';
const uiTestMode = runtimePolicy.mode === 'ui-test';
const HOST = runtimePolicy.host ?? readEnv('SIDELINK_HOST', 'HOST') ?? '0.0.0.0';
const smokeTestChallenge = smokeTestMode ? readEnv('SIDELINK_SMOKE_CHALLENGE') : undefined;

if (runtimePolicy.isolatedDataDir) {
  ensureDesktopRuntimeDataDirectory(runtimePolicy);
  app.setPath('userData', runtimePolicy.isolatedDataDir);
}

if (smokeTestMode) {
  if (!smokeTestChallenge || !/^[a-f0-9]{32}$/.test(smokeTestChallenge)) {
    throw new Error('A valid SIDELINK_SMOKE_CHALLENGE is required in desktop smoke-test mode');
  }
}

function isFreshResetRequested(): boolean {
  return !isSecond && process.argv.includes(RESET_FRESH_ARG);
}

async function clearStoredMasterKey(): Promise<void> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const keytar = require('keytar') as { deletePassword(service: string, account: string): Promise<boolean> };
    const deleted = await keytar.deletePassword(KEYCHAIN_SERVICE_NAME, KEYCHAIN_ACCOUNT_NAME);
    console.log(deleted
      ? '[desktop] removed stored master key during fresh reset'
      : '[desktop] no stored master key found during fresh reset');
  } catch {
    console.log('[desktop] keytar unavailable during fresh reset; skipped master key cleanup');
  }
}

async function performFreshResetIfRequested(): Promise<void> {
  if (!isFreshResetRequested()) return;

  const userDataDir = app.getPath('userData');
  const configuredDataDir = readEnv('SIDELINK_DATA_DIR');
  const targets = [...new Set([userDataDir, configuredDataDir].filter(Boolean))] as string[];

  for (const target of targets.sort((left, right) => right.length - left.length)) {
    try {
      fs.rmSync(target, { recursive: true, force: true });
      console.log(`[desktop] fresh reset removed ${target}`);
    } catch (err) {
      console.warn(`[desktop] failed to remove ${target}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  fs.mkdirSync(userDataDir, { recursive: true });
  if (uiTestMode) {
    console.log('[desktop] skipped keychain cleanup in isolated UI-test mode');
  } else {
    await clearStoredMasterKey();
  }
}

// ── Deep Link Protocol ──────────────────────────────────────────────

if (runtimePolicy.integrations.protocolRegistration) {
  if (process.defaultApp) {
    if (process.argv.length >= 2) {
      app.setAsDefaultProtocolClient(PROTOCOL, process.execPath, [path.resolve(process.argv[1])]);
    }
  } else {
    app.setAsDefaultProtocolClient(PROTOCOL);
  }

  // Enforce single instance (required for deep links)
  const gotTheLock = app.requestSingleInstanceLock();
  if (!gotTheLock) {
    isSecond = true;
    app.quit();
  } else {
    // On Windows and Linux a link comes as an argument, also with the first start.
    const firstLink = deepLinkIn(process.argv);
    if (firstLink) handleDeepLink(firstLink);
    app.on('second-instance', (_event, argv) => {
      const deepLink = deepLinkIn(argv);
      if (deepLink) {
        handleDeepLink(deepLink);
      } else {
        void ensureMainWindow();
      }
    });
  }
}

if (runtimePolicy.integrations.fileOpenHandlers) {
  // macOS: handle deep link when app is already running
  app.on('open-url', (_event, url) => {
    handleDeepLink(url);
  });

  // macOS: handle .ipa file drop on dock icon or double-click open
  app.on('open-file', (event, filePath) => {
    event.preventDefault();
    if (path.extname(filePath).toLowerCase() === '.ipa') {
      if (server && internalToken && backendUrl) {
        void importFile(filePath);
      } else {
        pendingFilePaths.push(filePath);
      }
    }
  });
}

async function importFile(filePath: string): Promise<void> {
  if (!backendUrl || !internalToken) return;
  const { imported, title, body } = await importAppFile({ backendUrl, token: internalToken }, filePath);
  new Notification({ title, body }).show();
  if (imported) navigateToDestination('library');
}

function handleDeepLink(url: string): void {
  const link = parseDeepLink(url);
  if (!link) return;
  deepLinks.add(link);
  // The start opens the window by itself.
  if (app.isReady()) void ensureMainWindow();
}

// ── Backend Startup ──────────────────────────────────────────────────

/**
 * For every wait of the start. Somebody can quit meanwhile, and what comes after it must
 * not begin any more: Electron would take it down in the middle, and that can crash.
 */
async function unlessLeaving<T>(step: Promise<T>): Promise<T> {
  const result = await step;
  // Nobody waits for the rest of the start now.
  return isSecond || quitCheck.isLeaving() ? new Promise<never>(() => {}) : result;
}

async function startBackend(): Promise<string> {
  if (!app.isReady()) throw new Error('Electron app must be ready before starting backend.');

  const wantedPort = desktopPort(runtimePolicy, process.env);

  const userDataDir = app.getPath('userData');
  const defaultDataDir = app.isPackaged
    ? userDataDir
    : path.resolve(process.cwd(), 'tmp', 'desktop');

  // Set env variables the server will read
  const dataDir = runtimePolicy.isolatedDataDir
    ?? readEnv('SIDELINK_DATA_DIR')
    ?? defaultDataDir;
  const uploadDir = uiTestMode ? path.join(dataDir, 'uploads') : undefined;
  process.env.SIDELINK_DATA_DIR = dataDir;
  dataFolderHold = holdDataFolder(dataDir, { version: app.getVersion(), startedBy: 'desktop' });
  if (uploadDir) {
    process.env.SIDELINK_UPLOAD_DIR = uploadDir;
  }
  process.env.SIDELINK_PORT = String(wantedPort);
  process.env.SIDELINK_APP_VERSION = app.getVersion();

  // Point static file serving at the built React client
  process.env.SIDELINK_CLIENT_DIR = app.isPackaged
    ? path.join(process.resourcesPath, 'client')
    : path.resolve(__dirname, '../client');

  const clientIndexPath = path.join(process.env.SIDELINK_CLIENT_DIR!, 'index.html');
  if (!fs.existsSync(clientIndexPath)) {
    // In dev, try the dist subdirectory
    const distPath = path.join(process.env.SIDELINK_CLIENT_DIR!, 'dist', 'index.html');
    if (fs.existsSync(distPath)) {
      process.env.SIDELINK_CLIENT_DIR = path.join(process.env.SIDELINK_CLIENT_DIR!, 'dist');
    } else if (!app.isPackaged) {
      console.warn('[main] Client bundle not found - run npm run build:client first');
    }
  }

  // Dynamic import so we don't pull server code at module init
  const { createAppContextAsync } = await import('../server/context');
  const { createApp } = await import('../server/app');
  const { recoverStalledJobs } = await import('../server/pipeline');
  const { removeSigningLeftovers } = await import('../server/signing');
  const { closeAllSSE } = await unlessLeaving(import('../server/routes'));

  // Generate an internal token for in-process API calls (tray polling, etc.)
  // This is recognized by the auth middleware as a valid session. It is kept
  // in the module-local `internalToken` variable only — never placed into
  // process.env, since child processes (python helpers, native tools) inherit
  // that map and could read an authenticated token for the local HTTP server.
  internalToken = crypto.randomBytes(32).toString('hex');

  const ctx = await unlessLeaving(createAppContextAsync({
    dataDir,
    ...(uploadDir ? { uploadDir } : {}),
    allowPhysicalDeviceIO: runtimePolicy.integrations.physicalDeviceIO,
  }));
  shutdownFn = ctx.shutdown;
  stopTakingWork = () => {
    ctx.scheduler.stop();
    closeAllSSE();
  };
  recoverDashboardPassword = (username, password) => recoverDashboardAdmin(ctx.db, username, password);

  // Recover stalled jobs from previous crash
  recoverStalledJobs(ctx.db, ctx.logs);
  listJobsInFlight = () => ctx.db.listJobsInFlight();

  if (runtimePolicy.integrations.backgroundServices) {
    await unlessLeaving(removeSigningLeftovers());
    ctx.devices.startPolling(15_000);
    ctx.scheduler.start();
    void ctx.sources.fetchOwnOnce();
    void ctx.ipas.reconnectApps();
  }

  const expressApp = createApp(ctx, { internalToken });

  server = createWebServer(expressApp);
  const { port, taken } = await unlessLeaving(listenOnFreePort(server, wantedPort, HOST));
  const rendererHost = HOST === '0.0.0.0'
    ? '127.0.0.1'
    : HOST === '::'
      ? '[::1]'
      : HOST;
  const url = `http://${rendererHost}:${port}`;
  dataFolderHold.announce(url);
  if (taken) {
    ctx.portTaken = wantedPort;
    new Notification({
      title: 'Paired iPhones cannot connect',
      body: `Another program uses port ${wantedPort}. Quit that program, then restart SideLink.`,
    }).show();
  }

  if (!['127.0.0.1', '[::1]', 'localhost'].includes(new URL(url).hostname)) {
    // With an address of its own, this window reaches SideLink the way another computer does.
    ctx.auth.offerSetupCode((code) => console.log(`[desktop] No login yet. Setup code: ${code}`));
  }

  if (runtimePolicy.integrations.backgroundServices) {
    // Start tray state updates — poll device/job counts every 15s
    startTrayPolling(url, internalToken, {
      isRepeatedFailure: (job) => ctx.scheduler.isRepeatedFailure(job),
      renewalWindowMs: () => ctx.scheduler.getSnapshot().refreshThresholdMs,
      waitsForDevice: (id) => ctx.scheduler.getAutoRefreshStates().some((state) => state.installedAppId === id && state.waitsFor === 'phone'),
    });
    stopDiscoveryBroadcast = startDiscoveryBroadcaster({
      name: `SideLink (${os.hostname()})`,
      port,
    });
  }

  return url;
}

// ── Tray State Polling ───────────────────────────────────────────────

function startTrayPolling(baseUrl: string, authToken: string, scheduler: Parameters<typeof createNotices>[1]): void {
  if (trayUpdateTimer) return;

  const headers = { Authorization: `Bearer ${authToken}` };

  const nextNotices = createNotices(Date.now(), scheduler);

  const poll = async () => {
    try {
      const lists = await readTrayLists(baseUrl, headers);
      updateTrayMenu(lists);
      // What was told stays told, so a list that did not come only delays what is new in it.
      for (const notice of nextNotices(lists.jobs ?? [], lists.apps ?? [], Date.now())) new Notification(notice).show();
    } catch (err) {
      console.warn('[tray] Polling failed:', err);
    }
  };

  // Initial update
  setTimeout(poll, 2000);
  trayUpdateTimer = setInterval(poll, 15_000);
}

function stopTrayPolling(): void {
  if (trayUpdateTimer) {
    clearInterval(trayUpdateTimer);
    trayUpdateTimer = undefined;
  }
}

// ── Window Creation ──────────────────────────────────────────────────

function buildWindow(): BrowserWindow {
  const savedState = loadWindowState();
  const win = new BrowserWindow({
    ...(savedState.x !== undefined ? { x: savedState.x, y: savedState.y } : {}),
    width: savedState.width,
    height: savedState.height,
    minWidth: 1024,
    minHeight: 680,
    title: 'SideLink',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: process.platform === 'darwin' ? { x: 16, y: 16 } : undefined,
    backgroundColor: '#030712', // gray-950 to prevent white flash
    show: false, // show after ready-to-show for smooth appearance
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false, // needed for preload
      preload: path.join(__dirname, 'preload.js'),
    },
  });
  if (savedState.isMaximized) win.maximize();
  trackWindowState(win);
  win.once('ready-to-show', () => win.show());

  // Hide to tray instead of quitting when the user closes the window
  win.on('close', (e) => {
    if (!isQuitting && runtimePolicy.windowCloseBehavior === 'hide-to-tray') {
      e.preventDefault();
      win.hide();
      if (process.platform === 'darwin') app.dock?.hide();
    }
  });

  // Windows ends programs without asking them to quit. It shows its own screen while this one holds it up.
  win.on('query-session-end', (event) => {
    if (!listJobsInFlight?.().length) return;
    event.preventDefault();
    quitCheck.expectShutdown();
    app.quit();
  });

  win.on('closed', () => {
    mainWindow = undefined;
  });
  return win;
}

async function createWindow(): Promise<void> {
  backendUrl = await startBackend();
  mainWindow = buildWindow();
  await mainWindow.loadURL(backendUrl);

  if (readEnv('SIDELINK_DEVTOOLS') === '1') {
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  }

  // Files opened before the backend was ready
  for (const filePath of pendingFilePaths.splice(0)) void importFile(filePath);
}

function createWindowFromExistingBackend(): void {
  if (!backendUrl) return;
  mainWindow = buildWindow();
  void mainWindow.loadURL(backendUrl);
}

async function ensureMainWindow(): Promise<BrowserWindow | undefined> {
  if (quitCheck.isLeaving()) return undefined;
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    if (process.platform === 'darwin') app.dock?.show();
    return mainWindow;
  }

  if (ensureWindowPromise) {
    return ensureWindowPromise;
  }

  ensureWindowPromise = (async () => {
    if (server) {
      createWindowFromExistingBackend();
    } else {
      await createWindow();
    }

    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
      mainWindow.focus();
    }
    return mainWindow;
  })();

  try {
    return await ensureWindowPromise;
  } finally {
    ensureWindowPromise = null;
  }
}

function navigateToAction(action: string): void {
  const destination = getNavigationByAction(action);
  if (!destination) return;
  navigateToDestination(destination.id);
}

function navigateToDestination(
  id: NavigationDestinationId,
  params: Record<string, string> = {},
): void {
  const destination = getNavigationById(id);
  deepLinks.add({ action: destination.action, params });
  void ensureMainWindow();
}

/** `npx sidelink` can run on the same data, with or without a window. */
async function offerRunningPage(url: string | null): Promise<void> {
  const { response } = await dialog.showMessageBox({
    type: 'info',
    title: 'SideLink',
    message: 'SideLink already runs on this computer',
    detail: 'It was started with npx sidelink. The app uses the same accounts and apps, so only one of them can run. To use the app, stop the other one first: npx sidelink stop',
    buttons: url ? ['Open the page', 'Quit'] : ['Quit'],
    defaultId: 0,
    cancelId: url ? 1 : 0,
    noLink: true,
  });
  if (url && response === 0) await shell.openExternal(url);
}

// ── Backend Shutdown ─────────────────────────────────────────────────

async function stopBackend(): Promise<void> {
  recoverDashboardPassword = undefined;
  stopTrayPolling();
  stopDiscoveryBroadcast?.();
  stopDiscoveryBroadcast = undefined;
  stopTakingWork?.();
  stopTakingWork = undefined;

  // What is being answered right now gets a moment. After that the server waits for nobody.
  await new Promise<void>((resolve) => {
    if (!server) return resolve();
    const limit = setTimeout(() => server?.closeAllConnections(), 1_000);
    server.close(() => {
      clearTimeout(limit);
      resolve();
    });
  });

  listJobsInFlight = undefined;
  shutdownFn?.();
  dataFolderHold?.release();
  server = undefined;
  shutdownFn = undefined;
  dataFolderHold = undefined;
}

// ── Electron Lifecycle ──────────────────────────────────────────────

process.on('uncaughtException', (err) => {
  console.error('[desktop] Uncaught exception:', err);
  if (smokeTestMode) {
    app.exit(1);
  }
});

process.on('unhandledRejection', (reason) => {
  console.error('[desktop] Unhandled rejection:', reason);
  if (smokeTestMode) {
    app.exit(1);
  }
});

/** Somebody has confirmed this, so it goes to its end also when they quit meanwhile. Nothing else starts then. */
const freshReset = app.whenReady().then(performFreshResetIfRequested);

// Electron says that it is ready even when somebody has quit before it.
void unlessLeaving(freshReset).then(async () => {
  if (runtimePolicy.exitAfterStartupCheck) {
    try {
      backendUrl = await startBackend();
      console.log(`[desktop:smoke] backend started at ${backendUrl}`);
      const { diagnoseAppleRuntime } = await import('../server/apple/runtime-diagnostics');
      const appleRuntime = await diagnoseAppleRuntime();
      if (!appleRuntime.ready) {
        throw new Error(appleRuntime.error ?? 'Packaged Apple auth runtime diagnostics failed');
      }
      await stopBackend();
      console.log(`[desktop:smoke] packaged startup check passed ${smokeTestChallenge}`);
      app.exit(0);
    } catch (err) {
      console.error('[desktop:smoke] startup check failed:', err instanceof Error ? err.message : String(err));
      await stopBackend();
      app.exit(1);
    }
    return;
  }

  // Enforce CSP in Electron renderer (always in packaged, optionally skip in dev)
  if (app.isPackaged || readEnv('SIDELINK_DEVTOOLS') !== '1') {
    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
      callback({ responseHeaders: withDesktopRules(details.responseHeaders, details.url.startsWith(`${backendUrl}/`)) });
    });
  }

  // Register IPC handlers before creating any windows
  registerIpcHandlers();
  ipcMain.handle(IPC.APP_RECOVER_DASHBOARD, createDashboardRecoveryHandler({
    getWindow: () => mainWindow,
    getBackendUrl: () => backendUrl,
    confirm: async (window, username) => {
      const result = await dialog.showMessageBox(window, {
        type: 'warning',
        title: 'Set a new password',
        message: `Change the SideLink password of ${username}?`,
        detail: 'This login is signed out everywhere, and can be used again at once if it was locked. Your apps, Apple Accounts, certificates and settings stay as they are.',
        buttons: ['Cancel', 'Change password'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      });
      return result.response === 1;
    },
    recover: async (username, password) => {
      if (!recoverDashboardPassword) throw new Error('SideLink is not running yet. Try again in a moment');
      await recoverDashboardPassword(username, password);
    },
  }));
  ipcMain.handle(IPC.APP_RESET_FRESH, () => quitCheck.reset());
  ipcMain.on(IPC.APP_RENDERER_READY, (event) => event.sender.send(IPC.DEEP_LINK));
  ipcMain.handle(IPC.DEEP_LINK_TAKE, () => deepLinks.take());

  // Set up native menu
  createAppMenu({
    showWindow: () => { void ensureMainWindow(); },
    navigate: (action) => navigateToAction(action),
  });

  // Set up auto-updater
  setupAutoUpdater({ disabled: !runtimePolicy.integrations.autoUpdater });

  // Create tray icon
  if (runtimePolicy.integrations.tray) {
    createTray({
      showWindow: () => { void ensureMainWindow(); },
      navigate: (action) => navigateToAction(action),
      hideToTray: () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.hide();
          if (process.platform === 'darwin') app.dock?.hide();
        }
      },
      isWindowVisible: () => {
        return !!(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible());
      },
    });
  }

  // Register global hotkey (Cmd/Ctrl+Shift+I) to show window and navigate to install
  if (runtimePolicy.integrations.globalShortcut) {
    globalShortcut.register('CommandOrControl+Shift+I', () => {
      navigateToDestination('activity');
    });
  }

  // Create the main window
  void ensureMainWindow().catch(async (err) => {
    // Somebody quit before the page was there, and the server it comes from is gone.
    if (quitCheck.isLeaving()) return;
    if (err instanceof RunsAlreadyError) {
      await offerRunningPage(err.url);
    } else {
      dialog.showErrorBox(
        'SideLink did not start',
        err instanceof Error ? err.message : String(err),
      );
    }
    await stopBackend();
    app.quit();
  });

  // A Mac and Linux tell this right before they ask SideLink to quit.
  powerMonitor.on('shutdown', () => quitCheck.expectShutdown());

  app.on('activate', () => {
    void ensureMainWindow();
  });
});

app.on('before-quit', (event) => quitCheck.beforeQuit(event));
// The installer of an update already runs, so there is nothing left to ask.
autoUpdater.on('before-quit-for-update', () => quitCheck.skipQuestion());

app.on('will-quit', () => {
  if (app.isReady() && runtimePolicy.integrations.globalShortcut) {
    globalShortcut.unregisterAll();
  }
});

app.on('window-all-closed', () => {
  // On macOS production builds, keep the app running in the tray.
  if (runtimePolicy.windowCloseBehavior === 'quit' || process.platform !== 'darwin') {
    app.quit();
  }
});
