// ─── System Tray ─────────────────────────────────────────────────────
// Creates a tray icon with context menu for quick access.
// A Mac gets a template image: a shape it colours to fit its menu bar.

import fs from 'node:fs';
import path from 'node:path';
import { app, Tray, Menu, nativeImage, BrowserWindow } from 'electron';
import { IPC } from './ipc-channels';
import { checkForUpdates } from './auto-updater';
import type { TrayLists } from './tray-lists';
import { isInstallJobInFlight } from '../shared/job-lifecycle';
import { getNavigationById, type NavigationDestinationId } from '../shared/navigation';

let tray: Tray | null = null;
let showWindowAction: (() => void) | null = null;
let navigateAction: ((action: string) => void) | null = null;
let hideToTrayAction: (() => void) | null = null;
let isWindowVisibleFn: (() => boolean) | null = null;

type TrayActions = {
  showWindow?: () => void;
  navigate?: (action: string) => void;
  hideToTray?: () => void;
  isWindowVisible?: () => boolean;
};

/**
 * Resolve the tray icon path based on platform and packaging state.
 */
function getTrayIconPath(): string {
  const iconsDir = app.isPackaged
    ? path.join(process.resourcesPath, 'icons')
    : path.join(__dirname, '../../build/icons');

  if (process.platform === 'darwin') {
    // Electron goes by the name: it is a template, and trayTemplate@2x.png is the sharper one of it.
    return path.join(iconsDir, 'trayTemplate.png');
  }
  if (process.platform === 'win32') {
    return path.join(iconsDir, 'icon.ico');
  }
  // Linux
  return path.join(iconsDir, 'icon.iconset', 'icon_32x32.png');
}

/**
 * Focus or create the main window when the user clicks the tray icon.
 */
function focusMainWindow(): void {
  if (showWindowAction) {
    showWindowAction();
    return;
  }
  const windows = BrowserWindow.getAllWindows();
  if (windows.length > 0) {
    const win = windows[0];
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
}

function navigateFromTray(action: string): void {
  navigateAction?.(action);
}

function navigateDestinationFromTray(id: NavigationDestinationId): void {
  navigateFromTray(getNavigationById(id).action);
}

/**
 * Create the system tray icon with context menu.
 * Returns the Tray instance (call `destroy()` on shutdown).
 */
export function createTray(actions?: TrayActions): Tray {
  showWindowAction = actions?.showWindow ?? showWindowAction;
  navigateAction = actions?.navigate ?? navigateAction;
  hideToTrayAction = actions?.hideToTray ?? hideToTrayAction;
  isWindowVisibleFn = actions?.isWindowVisible ?? isWindowVisibleFn;
  if (tray) return tray;

  const iconPath = getTrayIconPath();
  if (!fs.existsSync(iconPath)) {
    console.warn(`[tray] Icon not found at ${iconPath}, using fallback`);
  }
  let icon: Electron.NativeImage;

  try {
    icon = nativeImage.createFromPath(iconPath);
  } catch {
    // Fallback: create an empty 16×16 icon
    icon = nativeImage.createEmpty();
  }

  tray = new Tray(icon);
  tray.setToolTip('SideLink');

  updateTrayMenu();

  tray.on('click', () => {
    focusMainWindow();
  });

  tray.on('double-click', () => {
    focusMainWindow();
  });

  return tray;
}

/** What the tray says about the last look. Without an answer, or before the first one, nobody knows. */
function describeLists({ devices, jobs }: Pick<TrayLists, 'devices' | 'jobs'>): string[] {
  const deviceLabel = `Devices: ${devices?.length ?? 'Not Known'}`;
  if (!jobs) return [deviceLabel, 'In Progress: Not Known', 'Code Needed: Not Known', 'Status: Not Known'];

  const active = jobs.filter((job) => isInstallJobInFlight(job.status)).length;
  const waiting = jobs.filter((job) => job.status === 'waiting_2fa').length;
  return [
    deviceLabel,
    active > 0 ? `In Progress: ${active}` : 'Nothing in Progress',
    waiting > 0 ? `Waiting for a Code: ${waiting}` : 'No Code Needed',
    `Status: ${waiting > 0 ? 'Needs You' : active > 0 ? 'Busy' : 'Idle'}`,
  ];
}

/**
 * Update the tray context menu (call after state changes).
 */
export function updateTrayMenu(lists: Pick<TrayLists, 'devices' | 'jobs'> = { devices: null, jobs: null }): void {
  if (!tray) return;

  const windowVisible = isWindowVisibleFn ? isWindowVisibleFn() : true;

  const contextMenu = Menu.buildFromTemplate([
    {
      label: 'Open SideLink',
      click: focusMainWindow,
    },
    {
      label: windowVisible ? 'Hide Window' : 'Show Window',
      click: () => {
        if (windowVisible && hideToTrayAction) {
          hideToTrayAction();
        } else {
          focusMainWindow();
        }
      },
    },
    { type: 'separator' },
    {
      label: `Go to ${getNavigationById('activity').label}`,
      click: () => navigateDestinationFromTray('activity'),
    },
    {
      label: `Go to ${getNavigationById('devices').label}`,
      click: () => navigateDestinationFromTray('devices'),
    },
    {
      label: `Go to ${getNavigationById('settings').label}`,
      click: () => navigateDestinationFromTray('settings'),
    },
    { type: 'separator' },
    ...describeLists(lists).map((label) => ({ label, enabled: false })),
    { type: 'separator' },
    {
      label: 'Check for Updates…',
      click: () => {
        const wins = BrowserWindow.getAllWindows();
        if (wins.length > 0) {
          wins[0].webContents.send(IPC.UPDATER_EVENT, { type: 'checking' });
        }
        void checkForUpdates().catch(() => {
          // updater is optional in development builds
        });
      },
    },
    { type: 'separator' },
    {
      label: 'Quit SideLink',
      click: () => app.quit(),
    },
  ]);

  tray.setContextMenu(contextMenu);
}

/**
 * Destroy the tray icon (call on shutdown).
 */
export function destroyTray(): void {
  tray?.destroy();
  tray = null;
}
