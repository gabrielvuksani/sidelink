import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { validateDashboardRecoveryInput } from '../server/services/auth-service';

export interface DashboardRecoveryRequest {
  username: string;
  newPassword: string;
}

export interface DashboardRecoveryResult {
  status: 'recovered' | 'cancelled';
}

interface RecoveryDependencies {
  getWindow(): BrowserWindow | undefined;
  getBackendUrl(): string | undefined;
  confirm(window: BrowserWindow, username: string): Promise<boolean>;
  recover(username: string, password: string): Promise<void>;
}

function trustedWindow(event: IpcMainInvokeEvent, deps: RecoveryDependencies): BrowserWindow {
  const window = deps.getWindow();
  const backendUrl = deps.getBackendUrl();
  if (!window || window.isDestroyed() || !backendUrl || event.sender !== window.webContents
    || !event.senderFrame || event.senderFrame !== window.webContents.mainFrame) {
    throw new Error('You can set a new password only in the SideLink window on this computer');
  }
  let sameOrigin = false;
  try {
    const expected = new URL(backendUrl);
    sameOrigin = expected.protocol === 'http:'
      && new URL(event.senderFrame.url).origin === expected.origin
      && new URL(window.webContents.getURL()).origin === expected.origin;
  } catch { /* Invalid or navigating frames cannot recover credentials. */ }
  if (!sameOrigin) throw new Error('You can set a new password only on the login page of SideLink');
  return window;
}

/** A local native confirmation is required even when the renderer asks. */
export function createDashboardRecoveryHandler(deps: RecoveryDependencies) {
  let pending = false;
  return async (event: IpcMainInvokeEvent, request: unknown): Promise<DashboardRecoveryResult> => {
    const window = trustedWindow(event, deps);
    if (pending) throw new Error('Another window is already asking about a new password');
    if (!request || typeof request !== 'object') throw new Error('Enter a username and a new password');
    const input = request as Partial<DashboardRecoveryRequest>;
    const { username, newPassword } = validateDashboardRecoveryInput(input.username, input.newPassword);

    pending = true;
    try {
      if (!await deps.confirm(window, username)) return { status: 'cancelled' };
      // A native dialog yields to the event loop. Do not accept a stale window
      // or a different page/frame after the owner confirms.
      if (trustedWindow(event, deps) !== window) throw new Error('The SideLink window changed. Nothing was changed. Try again');
      await deps.recover(username, newPassword);
      return { status: 'recovered' };
    } finally {
      pending = false;
    }
  };
}
