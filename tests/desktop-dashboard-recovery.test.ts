import { describe, expect, it, vi } from 'vitest';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { createDashboardRecoveryHandler } from '../src/desktop/dashboard-recovery';

const request = { username: 'owner', newPassword: 'Private passphrase!' };

function fixture() {
  const frame = { url: 'http://127.0.0.1:4010/login' };
  const contents = { mainFrame: frame, getURL: () => frame.url };
  const window = { isDestroyed: () => false, webContents: contents } as unknown as BrowserWindow;
  const event = { sender: contents, senderFrame: frame } as unknown as IpcMainInvokeEvent;
  const confirm = vi.fn(async () => true);
  const recover = vi.fn(async (_username: string, _password: string) => {});
  const getWindow = vi.fn(() => window);
  const handler = createDashboardRecoveryHandler({
    getWindow, getBackendUrl: () => 'http://127.0.0.1:4010', confirm, recover,
  });
  return { frame, contents, window, event, confirm, recover, getWindow, handler };
}

describe('desktop dashboard recovery boundary', () => {
  it('requires native confirmation and only then invokes local credential recovery', async () => {
    const f = fixture();
    expect(await f.handler(f.event, request)).toEqual({ status: 'recovered' });
    expect(f.confirm).toHaveBeenCalledWith(f.window, 'owner');
    expect(f.recover).toHaveBeenCalledWith('owner', request.newPassword);
    expect(f.confirm.mock.invocationCallOrder[0]).toBeLessThan(f.recover.mock.invocationCallOrder[0]);
  });

  it('makes no credential changes when the native dialog is cancelled', async () => {
    const f = fixture();
    f.confirm.mockResolvedValue(false);
    expect(await f.handler(f.event, request)).toEqual({ status: 'cancelled' });
    expect(f.recover).not.toHaveBeenCalled();
  });

  it.each(['other-window', 'subframe', 'external-origin', 'other-port', 'malformed-url', 'destroyed-window'])(
    'refuses %s before showing a recovery dialog', async (source) => {
      const f = fixture();
      let event = f.event;
      if (source === 'other-window') event = { ...f.event, sender: {} } as IpcMainInvokeEvent;
      if (source === 'subframe') event = { ...f.event, senderFrame: { url: f.frame.url } } as IpcMainInvokeEvent;
      if (source === 'external-origin') f.frame.url = 'https://example.invalid/';
      if (source === 'other-port') f.frame.url = 'http://127.0.0.1:4011/login';
      if (source === 'malformed-url') f.frame.url = 'not a URL';
      if (source === 'destroyed-window') f.window.isDestroyed = () => true;
      await expect(f.handler(event, request)).rejects.toThrow('SideLink');
      expect(f.confirm).not.toHaveBeenCalled();
      expect(f.recover).not.toHaveBeenCalled();
    },
  );

  it('rechecks the frame after native confirmation', async () => {
    const f = fixture();
    f.confirm.mockImplementation(async () => { f.frame.url = 'https://example.invalid/'; return true; });
    await expect(f.handler(f.event, request)).rejects.toThrow('only on the login page of SideLink');
    expect(f.recover).not.toHaveBeenCalled();
  });

  it('rejects invalid credentials before asking for confirmation', async () => {
    const f = fixture();
    await expect(f.handler(f.event, { username: 'owner', newPassword: 'short' })).rejects.toThrow('The password');
    expect(f.confirm).not.toHaveBeenCalled();
  });

  it('allows one recovery dialog at a time and permits retry after cancellation', async () => {
    const f = fixture();
    let complete!: (accepted: boolean) => void;
    f.confirm.mockImplementationOnce(() => new Promise<boolean>(resolve => { complete = resolve; }));
    const first = f.handler(f.event, request);
    await expect(f.handler(f.event, request)).rejects.toThrow('already asking about a new password');
    complete(false);
    expect(await first).toEqual({ status: 'cancelled' });
    expect(await f.handler(f.event, request)).toEqual({ status: 'recovered' });
  });
});
