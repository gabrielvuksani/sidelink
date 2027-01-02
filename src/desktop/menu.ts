// ─── Native Menu ─────────────────────────────────────────────────────
// Sets up the native application menu with platform-appropriate
// keyboard shortcuts and menu structure.

import { app, Menu, BrowserWindow, shell } from 'electron';
import { checkForUpdates } from './auto-updater';
import {
  getNavigationById,
  getShortcutNavigation,
  type NavigationDestinationId,
} from '../shared/navigation';

const isMac = process.platform === 'darwin';
let showWindowAction: (() => void) | null = null;
let navigateAction: ((action: string) => void) | null = null;

type MenuActions = {
  showWindow?: () => void;
  navigate?: (action: string) => void;
  openDataFolder: () => void;
};

function getMainWindow(): BrowserWindow | null {
  const focused = BrowserWindow.getFocusedWindow();
  if (focused) return focused;
  const all = BrowserWindow.getAllWindows();
  return all.length > 0 ? all[0] : null;
}

function sendRoute(action: string): void {
  navigateAction?.(action);
}

function sendDestination(id: NavigationDestinationId): void {
  sendRoute(getNavigationById(id).action);
}

/**
 * Build and set the native application menu.
 */
export function createAppMenu(actions?: MenuActions): void {
  showWindowAction = actions?.showWindow ?? showWindowAction;
  navigateAction = actions?.navigate ?? navigateAction;
  const template: Electron.MenuItemConstructorOptions[] = [];

  // ── macOS App Menu ────────────────────────────────────────────────
  if (isMac) {
    template.push({
      label: app.name,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        {
          label: 'Check for Updates…',
          click: () => {
            void checkForUpdates().catch(() => {
              // updater is optional in development builds
            });
          },
        },
        { type: 'separator' },
        {
          label: 'Settings…',
          accelerator: 'CmdOrCtrl+,',
          click: () => sendDestination('settings'),
        },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    });
  }

  // ── File Menu ─────────────────────────────────────────────────────
  template.push({
    label: 'File',
    submenu: [
      {
        label: getNavigationById('today').label,
        click: () => sendDestination('today'),
      },
      {
        label: getNavigationById('activity').label,
        click: () => sendDestination('activity'),
      },
      {
        label: getNavigationById('devices').label,
        click: () => sendDestination('devices'),
      },
      { type: 'separator' },
      {
        label: 'Hide Window',
        accelerator: isMac ? 'Cmd+M' : 'Ctrl+M',
        click: () => {
          const win = getMainWindow();
          if (win) win.hide();
        },
      },
      { type: 'separator' },
      isMac ? { role: 'close' } : { role: 'quit' },
    ],
  });

  template.push({
    label: 'Go',
    submenu: getShortcutNavigation().map((destination) => ({
      label: destination.label,
      accelerator: `CmdOrCtrl+${destination.shortcut}`,
      click: () => sendRoute(destination.action),
    })),
  });

  // ── Edit Menu ─────────────────────────────────────────────────────
  template.push({
    label: 'Edit',
    submenu: [
      { role: 'undo' },
      { role: 'redo' },
      { type: 'separator' },
      { role: 'cut' },
      { role: 'copy' },
      { role: 'paste' },
      ...(isMac
        ? [
            { role: 'pasteAndMatchStyle' as const },
            { role: 'delete' as const },
            { role: 'selectAll' as const },
          ]
        : [
            { role: 'delete' as const },
            { type: 'separator' as const },
            { role: 'selectAll' as const },
          ]),
    ],
  });

  // ── View Menu ─────────────────────────────────────────────────────
  template.push({
    label: 'View',
    submenu: [
      {
        label: 'Load Everything Again',
        accelerator: 'CmdOrCtrl+R',
        click: () => {
          const win = getMainWindow();
          if (win) win.webContents.reloadIgnoringCache();
        },
      },
      { type: 'separator' },
      { role: 'toggleDevTools' },
      { type: 'separator' },
      { role: 'resetZoom' },
      { role: 'zoomIn' },
      { role: 'zoomOut' },
      { type: 'separator' },
      { role: 'togglefullscreen' },
    ],
  });

  // ── Window Menu ───────────────────────────────────────────────────
  template.push({
    label: 'Window',
    submenu: [
      {
        label: 'Show SideLink',
        accelerator: isMac ? 'CmdOrCtrl+Shift+S' : 'Ctrl+Shift+S',
        click: () => {
          if (showWindowAction) {
            showWindowAction();
            return;
          }
          const win = getMainWindow();
          if (!win) return;
          if (win.isMinimized()) win.restore();
          win.show();
          win.focus();
        },
      },
      { role: 'minimize' },
      { role: 'zoom' },
      ...(isMac
        ? [
            { type: 'separator' as const },
            { role: 'front' as const },
          ]
        : [{ role: 'close' as const }]),
    ],
  });

  // ── Help Menu ─────────────────────────────────────────────────────
  template.push({
    role: 'help',
    submenu: [
      {
        label: 'SideLink Help',
        click: () => shell.openExternal('https://github.com/gabrielvuksani/sidelink'),
      },
      {
        label: 'Report a Problem',
        click: () => shell.openExternal('https://github.com/gabrielvuksani/sidelink/issues'),
      },
      { type: 'separator' },
      {
        label: 'Open Data Folder',
        click: () => actions?.openDataFolder(),
      },
    ],
  });

  const menu = Menu.buildFromTemplate(template);
  Menu.setApplicationMenu(menu);
}
