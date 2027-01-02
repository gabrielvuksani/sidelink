// The desktop app's own process with its real server and database, in a made-up Electron.
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AppContext } from '../src/server/context';
import type { InstallJob, JobStatus } from '../src/shared/types';

const electron = vi.hoisted(() => ({
  app: null as any, autoUpdater: null as any, powerMonitor: null as any, ipcMain: null as any, ipcRenderer: null as any, windows: [] as any[], api: null as any,
  question: null as any, menu: [] as any[], ctx: null as any, quits: 0, isHolding: false, restarts: [] as string[][],
  /** What the page does when it is opened. Null opens it at once. */
  load: null as null | (() => Promise<void>), url: '', errors: [] as string[],
  /** Lets the server start only after this. */
  before: null as null | Promise<void>, isOpening: false,
  /** Lets Electron say only after this that it is ready. */
  ready: null as null | Promise<void>, userData: '', isSecond: false,
  /** Sees when the window loses its login. */
  clear: null as null | (() => void),
}));

vi.mock('electron', async () => {
  const { EventEmitter: Emitter } = await import('node:events');
  const quitEvent = () => {
    let isPrevented = false;
    return { preventDefault: () => { isPrevented = true; }, get isPrevented() { return isPrevented; } };
  };
  const app = Object.assign(new Emitter(), {
    isPackaged: false, dock: { hide() {}, show() {} }, getPath: () => electron.userData || process.env.SIDELINK_DATA_DIR!, setPath(_name: string, dir: string) { electron.userData = dir; }, getVersion: () => '1.0.0', getName: () => 'SideLink',
    isReady: () => !electron.ready, whenReady: async () => { await electron.ready; electron.ready = null; }, setAsDefaultProtocolClient() {}, requestSingleInstanceLock: () => !electron.isSecond, exit() {}, relaunch({ args: restartArgs }: { args: string[] }) { electron.restarts.push(restartArgs); },
    quit() {
      const event = quitEvent();
      const isSameTurn = electron.isHolding;
      app.emit('before-quit', event);
      // As the real one on a Mac: whatever quits in the same turn as a quit that was held back is taken back with it.
      if (event.isPrevented) { electron.isHolding = true; setImmediate(() => { electron.isHolding = false; }); } else if (!isSameTurn) { app.emit('will-quit'); electron.quits += 1; }
    },
  });
  const handlers = new Map<string, (...args: any[]) => unknown>();
  const ipcMain = Object.assign(new Emitter(), { handle: (name: string, handler: (...args: any[]) => unknown) => handlers.set(name, handler) });
  const ipcRenderer = Object.assign(new Emitter(), {
    send: (name: string, ...args: unknown[]) => ipcMain.emit(name, { sender: electron.windows[0]?.webContents }, ...args),
    invoke: async (name: string, ...args: unknown[]) => handlers.get(name)!({ sender: electron.windows[0]?.webContents }, ...args),
  });
  class BrowserWindow extends Emitter {
    static getAllWindows = () => electron.windows;
    isShown = false;
    isGone = false;
    webContents = { send: (name: string, ...args: unknown[]) => ipcRenderer.emit(name, {}, ...args) };
    constructor() { super(); electron.windows.push(this); }
    async loadURL(url: string) { electron.url = url; await electron.load?.(); }
    destroy() { this.isGone = true; this.emit('closed'); }
    show() { this.isShown = true; }
    hide() { this.isShown = false; }
    focus() {} isMinimized() { return false; } isMaximized() { return false; } isDestroyed() { return this.isGone; } isVisible() { return this.isShown; } getBounds() { return { x: 10, y: 20, width: 1400, height: 900 }; } getNormalBounds() { return {}; }
  }
  Object.assign(electron, { app, ipcMain, ipcRenderer, autoUpdater: new Emitter(), powerMonitor: new Emitter() });
  return {
    app, ipcMain, ipcRenderer, BrowserWindow, autoUpdater: electron.autoUpdater, powerMonitor: electron.powerMonitor,
    contextBridge: { exposeInMainWorld: (_name: string, api: unknown) => { electron.api = api; } },
    dialog: {
      showErrorBox: (title: string, text: string) => { electron.errors.push(`${title}: ${text}`); },
      showMessageBox: (window: any, options: any) => new Promise((resolve) => { electron.question = { window, ...options, answer: (response: number) => { electron.question = null; resolve({ response }); } }; }),
    },
    globalShortcut: { register() {}, unregisterAll() { if (!app.isReady()) throw new Error('globalShortcut cannot be used before the app is ready'); } },
    Menu: { buildFromTemplate: (template: any[]) => template, setApplicationMenu() {} },
    nativeImage: { createFromPath: () => ({}), createEmpty: () => ({}) },
    Notification: class { show() {} },
    screen: { getAllDisplays: () => [], getPrimaryDisplay: () => ({ workArea: { width: 1400, height: 900 } }) },
    session: { defaultSession: { webRequest: { onHeadersReceived() {} }, clearStorageData: async () => { electron.clear?.(); } } },
    shell: {},
    Tray: class extends Emitter { setToolTip() {} setContextMenu(menu: any[]) { electron.menu = menu; } destroy() {} },
  };
});
vi.mock('../src/server/utils/discovery', () => ({ startDiscoveryBroadcaster: () => () => {} }));
vi.mock('../src/server/signing', async (original) => ({ ...await original<object>(), removeSigningLeftovers: async () => 0 }));
vi.mock('../src/server/utils/keychain', async (original) => {
  const real = await original<typeof import('../src/server/utils/keychain')>();
  return { ...real, initKeychain: async (...words: Parameters<typeof real.initKeychain>) => {
    await electron.before;
    return real.initKeychain(...words);
  } };
});
vi.mock('../src/server/context', async (original) => {
  const real = await original<typeof import('../src/server/context')>();
  return { ...real, createAppContextAsync: async (options: object) => {
    electron.isOpening = true;
    const ctx = await real.createAppContextAsync({ ...options, allowPhysicalDeviceIO: false });
    vi.spyOn(ctx.sources, 'fetchOwnOnce').mockResolvedValue();
    return electron.ctx = ctx;
  } };
});

let root: string;
let starts = 0;
const args = process.argv;
beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-desktop-main-'));
  // The whole server is read once here, and every start after that is quick.
  await Promise.all([import('../src/desktop/preload'), import('../src/server/context'), import('../src/server/app')]);
}, 60_000);
afterEach(async () => {
  electron.load = null;
  electron.before = null;
  electron.ready = null;
  electron.isSecond = false;
  electron.ipcRenderer.removeAllListeners();
  electron.autoUpdater.emit('before-quit-for-update');
  // Its own quit, and not one from before. That one would count for the next test.
  const { quits } = electron;
  electron.app.quit();
  await vi.waitFor(() => expect(electron.quits).toBeGreaterThan(quits));
});
afterAll(() => {
  process.argv = args;
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

const RESET = '--sidelink-reset-fresh';
/** Starts the app as the system does, and waits for nothing. */
async function launch(...argv: string[]): Promise<void> {
  for (const name of ['app', 'ipcMain', 'autoUpdater', 'powerMonitor'] as const) electron[name].removeAllListeners();
  Object.assign(electron, { windows: [], question: null, menu: [], ctx: null, clear: null, quits: 0, errors: [], isOpening: false, restarts: [], userData: argv.includes(RESET) ? path.join(root, 'window') : '' });
  vi.stubEnv('SIDELINK_DATA_DIR', fs.mkdtempSync(path.join(root, 'data-')));
  // A start sets this for itself. The next one is a new process.
  vi.stubEnv('SIDELINK_UPLOAD_DIR', undefined);
  vi.stubEnv('SIDELINK_PORT', '0');
  vi.stubEnv('SIDELINK_HOST', '127.0.0.1');
  // Only so does a reset leave the real key store of this computer alone.
  vi.stubEnv('SIDELINK_UI_TEST', argv.includes(RESET) ? '1' : '');
  process.argv = [...args.slice(0, 2), ...argv];
  // A new process each time, as far as this file is concerned.
  const main = `../src/desktop/main.ts?start=${starts += 1}`;
  await import(main);
}
/** Starts it, and gives the page its door to it. */
async function start(...argv: string[]): Promise<AppContext> {
  await launch(...argv);
  await vi.waitFor(() => expect(electron.windows[0]?.isShown).toBe(true), { timeout: 10_000 });
  return electron.ctx;
}
/** What the page does when somebody is signed in. */
function listen(): { opened: string[]; signOut: () => void } {
  const opened: string[] = [];
  const signOut = electron.api.onDeepLink(({ action }: { action: string }) => opened.push(action));
  electron.api.markRendererReady();
  return { opened, signOut };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

function addJob(ctx: AppContext, status: JobStatus, receiptAppName = 'Notes'): void {
  const accountId = ctx.db.upsertAppleAccount({ appleId: 'owner@example.com', teamId: 'TEAM', teamName: 'Personal', accountType: 'free', status: 'active', passwordEncrypted: 'x', cookiesJson: '[]' });
  const now = new Date().toISOString();
  ctx.db.createJob({ id: `${receiptAppName} ${status}`, accountId, ipaId: null, deviceUdid: 'phone', includeExtensions: false, bundleIdStrategy: 'randomized', customDisplayName: null, receiptAppName, operation: 'install', installedAppId: null,
    outcomeReconciledAt: null, status, currentStep: null, steps: [], error: null, revision: 0, createdAt: now, updatedAt: now } satisfies InstallJob);
}
const isOpen = (ctx: AppContext) => { try { ctx.db.listJobs(); return true; } catch { return false; } };

describe('quitting', () => {
  it('ends in order and without a question when nothing runs', async () => {
    const ctx = await start();
    addJob(ctx, 'completed');
    electron.app.quit();
    await vi.waitFor(() => expect(electron.quits).toBe(1));
    expect(electron.question).toBeNull();
    expect(isOpen(ctx)).toBe(false);
  });

  it.each(['queued', 'running', 'waiting_2fa'] as const)('asks while a job is %s, and keeps running when told so', async (status) => {
    const ctx = await start();
    addJob(ctx, status);
    electron.windows[0].hide();
    electron.app.quit();
    await vi.waitFor(() => expect(electron.question).not.toBeNull());
    // A Mac stops everything for a question without a window that can be seen.
    expect(electron.question.window.isShown).toBe(true);
    expect(electron.question).toMatchObject({ message: 'SideLink is not done with Notes', buttons: ['Keep running', 'Quit anyway'], cancelId: 0, defaultId: 0 });
    // Hidden with the question in it, and quit again.
    electron.windows[0].hide();
    electron.app.quit();
    await settle();
    expect(electron.windows[0].isShown).toBe(true);
    electron.question.answer(0);
    await settle();
    expect(electron.quits).toBe(0);
    expect(isOpen(ctx)).toBe(true);
    // Closing the window still only hides it.
    let isKept = false;
    electron.windows[0].emit('close', { preventDefault: () => { isKept = true; } });
    expect(isKept).toBe(true);

    electron.app.quit();
    await vi.waitFor(() => expect(electron.question).not.toBeNull());
    electron.question.answer(1);
    await vi.waitFor(() => expect(electron.quits).toBe(1));
    expect(isOpen(ctx)).toBe(false);
  });

  it('says nothing when somebody quits before the page is there', async () => {
    let giveUp: (() => void) | undefined;
    electron.load = () => new Promise((_resolve, reject) => { giveUp = () => reject(new Error("ERR_FAILED (-2) loading 'http://127.0.0.1:4010/'")); });
    await launch();
    await vi.waitFor(() => expect(giveUp).toBeDefined(), { timeout: 10_000 });
    electron.app.quit();
    // The server goes, and the page that was still coming from it fails.
    await vi.waitFor(() => expect(() => electron.ctx.db.listJobs()).toThrow());
    giveUp!();
    await vi.waitFor(() => expect(electron.quits).toBe(1));
    await settle();
    expect(electron.errors).toEqual([]);
    // Only hidden, it would come back with the page. Its place is saved for the next time.
    expect(electron.windows[0].isGone).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(process.env.SIDELINK_DATA_DIR!, 'window-state.json'), 'utf8'))).toMatchObject({ x: 10, y: 20, width: 1400, height: 900 });
  });

  it('starts nothing any more when somebody quits before Electron is ready', async () => {
    let go!: () => void;
    electron.ready = new Promise((resolve) => { go = resolve; });
    await launch();
    electron.app.quit();
    await vi.waitFor(() => expect(electron.quits).toBe(1));
    // Electron says it all the same, and ends a moment later. Whatever starts until then is torn down in the middle.
    go();
    await wait(200);
    expect(electron.ctx).toBeNull();
    expect(electron.menu).toEqual([]);
    expect(fs.readdirSync(process.env.SIDELINK_DATA_DIR!)).toEqual([]);
  });

  it('starts nothing beside a SideLink that runs already', async () => {
    electron.isSecond = true;
    await launch();
    // Electron says that it is ready also after this one has quit.
    await wait(200);
    expect([electron.quits, electron.isOpening, electron.menu, fs.readdirSync(process.env.SIDELINK_DATA_DIR!)]).toEqual([1, false, [], []]);
  });

  it('opens no window any more when somebody quits before the server is there', async () => {
    let go!: () => void;
    electron.before = new Promise((resolve) => { go = resolve; });
    // It ends itself here, because the system can be waiting for an answer about the key.
    const end = vi.spyOn(process, 'kill').mockReturnValue(true);
    await launch();
    await vi.waitFor(() => expect(electron.isOpening).toBe(true), { timeout: 10_000 });
    electron.app.quit();
    await vi.waitFor(() => expect(electron.quits).toBe(1));
    expect(end.mock.calls).toEqual([[process.pid, 'SIGKILL']]);
    end.mockRestore();
    go();
    await vi.waitFor(() => expect(electron.ctx).not.toBeNull());
    await wait(200);
    expect(electron.windows).toEqual([]);
    electron.ctx.shutdown();
  });

  it('waits only a moment for somebody who is in the middle of sending', async () => {
    const ctx = await start();
    const { hostname, port } = new URL(electron.url);
    const sender = net.connect(Number(port), hostname).on('error', () => {});
    const ended = new Promise((resolve) => sender.once('close', resolve));
    sender.write('POST /api/auth/login HTTP/1.1\r\nHost: sidelink\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n\r\n{');
    await settle();
    electron.app.quit();
    await settle();
    // A click on it in the Dock meanwhile brings nothing back.
    electron.app.emit('activate');
    await settle();
    expect(electron.windows.filter((window) => !window.isGone)).toEqual([]);
    await vi.waitFor(() => expect(electron.quits).toBe(1), { timeout: 3_000 });
    expect(isOpen(ctx)).toBe(false);
    await ended;
  });

  it('still says why when it cannot start', async () => {
    electron.load = async () => { throw new Error('ERR_CONNECTION_REFUSED (-102)'); };
    await launch();
    await vi.waitFor(() => expect(electron.quits).toBe(1), { timeout: 10_000 });
    expect(electron.errors).toEqual(['SideLink did not start: ERR_CONNECTION_REFUSED (-102)']);
  });

  it('asks nothing once the installer of an update runs, and still ends in order', async () => {
    const ctx = await start();
    addJob(ctx, 'running');
    electron.autoUpdater.emit('before-quit-for-update');
    electron.app.quit();
    await vi.waitFor(() => expect(electron.quits).toBe(1));
    expect(electron.question).toBeNull();
    expect(isOpen(ctx)).toBe(false);
  });

  it('holds up the end of a Windows session only while a job runs', async () => {
    const ctx = await start();
    const end = () => {
      let isHeldUp = false;
      electron.windows[0].emit('query-session-end', { preventDefault: () => { isHeldUp = true; } });
      return isHeldUp;
    };
    expect(end()).toBe(false);
    addJob(ctx, 'running');
    expect(end()).toBe(true);
    await vi.waitFor(() => expect(electron.question).not.toBeNull());
    electron.question.answer(1);
    await vi.waitFor(() => expect(electron.quits).toBe(1));
  });
});

describe('a reset from Settings', () => {
  it('stops the server and the database first, and starts again without the link of the last start', async () => {
    const ctx = await start('--made-up', 'sidelink://apps');
    const reset = electron.api.resetFresh();
    await vi.waitFor(() => expect(electron.quits).toBe(1));
    expect(await reset).toBe(true);
    expect([electron.question, isOpen(ctx), electron.windows[0].isGone]).toEqual([null, false, true]);
    expect(electron.restarts).toEqual([['--made-up', RESET]].map((own) => [args[1], ...own]));
  });

  it('asks while a job runs, and deletes nothing when told to keep it running, not with the next quit either', async () => {
    const ctx = await start();
    addJob(ctx, 'running');
    const reset = electron.api.resetFresh();
    await vi.waitFor(() => expect(electron.question).not.toBeNull());
    expect(electron.question).toMatchObject({ message: 'SideLink is not done with Notes', buttons: ['Keep running', 'Reset anyway'], cancelId: 0, defaultId: 0 });
    electron.question.answer(0);
    expect(await reset).toBe(false);
    expect([isOpen(ctx), electron.quits, electron.restarts]).toEqual([true, 0, []]);

    electron.app.quit();
    await vi.waitFor(() => expect(electron.question).not.toBeNull());
    expect(electron.question.buttons).toEqual(['Keep running', 'Quit anyway']);
    electron.question.answer(1);
    await vi.waitFor(() => expect(electron.quits).toBe(1));
    expect(electron.restarts).toEqual([]);
  });

  it('ends the job in order when told to go on', async () => {
    const ctx = await start();
    addJob(ctx, 'running');
    const reset = electron.api.resetFresh();
    await vi.waitFor(() => expect(electron.question).not.toBeNull());
    expect(isOpen(ctx)).toBe(true);
    electron.question.answer(1);
    await vi.waitFor(() => expect(electron.quits).toBe(1));
    expect(await reset).toBe(true);
    expect([isOpen(ctx), electron.restarts.length]).toEqual([false, 1]);
  });
});

describe('the start that deletes everything', () => {
  /** SideLink with data of its own, just before Electron is ready. */
  async function begin() {
    let go!: () => void;
    electron.ready = new Promise((resolve) => { go = resolve; });
    await launch(RESET);
    const [{ createAppContext }, { createEncryptionProvider }] = await Promise.all([import('../src/server/context'), import('./support/encryption')]);
    const dir = process.env.SIDELINK_DATA_DIR!;
    const ctx = createAppContext({ dataDir: dir, allowPhysicalDeviceIO: false, encryption: createEncryptionProvider('an older secret') });
    ctx.db.saveIpa({ id: 'app', filename: 'mark.ipa', originalName: 'Mark.ipa', filePath: path.join(dir, 'uploads', 'mark.ipa'), fileSize: 1, bundleId: 'test.mark', bundleName: 'Mark', bundleVersion: '1', bundleShortVersion: '1',
      minOsVersion: null, iconData: null, entitlements: {}, extensions: [], warnings: [], uploadedAt: new Date().toISOString() });
    ctx.shutdown();
    expect(fs.readdirSync(dir)).toContain('sidelink.sqlite');
    // One that Library knows, and one that somebody put there.
    for (const name of ['mark.ipa', 'family.jpg']) fs.writeFileSync(path.join(dir, 'uploads', name), 'x');
    return { dir, go };
  }

  it('goes on with nothing', async () => {
    const { dir, go } = await begin();
    go();
    await vi.waitFor(() => expect(electron.windows[0]?.isShown).toBe(true), { timeout: 10_000 });
    expect([isOpen(electron.ctx), electron.ctx.ipas.list(), fs.readdirSync(path.join(dir, 'uploads')).sort()]).toEqual([true, [], ['family.jpg', 'unfinished']]);
    expect(electron.errors).toEqual([expect.stringContaining('SideLink did not delete everything: SideLink does not know one file in its folder for app files')]);
  });

  it('takes the login out of the window before the data', async () => {
    const { dir, go } = await begin();
    let hadData: boolean | undefined;
    electron.clear = () => { hadData = fs.existsSync(path.join(dir, 'sidelink.sqlite')); };
    go();
    await vi.waitFor(() => expect(electron.windows[0]?.isShown).toBe(true), { timeout: 10_000 });
    expect(hadData).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('leaves the login in the window when it cannot delete the data, says why, and starts with the data', async () => {
    const { dir, go } = await begin();
    const [database, elsewhere] = [path.join(dir, 'sidelink.sqlite'), path.join(root, 'on another disk.sqlite')];
    fs.renameSync(database, elsewhere);
    fs.symlinkSync(elsewhere, database);
    electron.clear = vi.fn();
    go();
    await vi.waitFor(() => expect(electron.windows[0]?.isShown).toBe(true), { timeout: 10_000 });
    expect(electron.errors).toEqual([expect.stringMatching(/^SideLink deleted nothing: .*sidelink\.sqlite is only a link\. Your SideLink data is in the file it leads to: .*on another disk\.sqlite\n.* so nothing was deleted\./)]);
    expect(electron.clear).not.toHaveBeenCalled();
    expect(electron.ctx.ipas.list()).toHaveLength(1);
  });

  it('does not say that nothing was deleted when the login in the window is gone already', async () => {
    const { dir, go } = await begin();
    const { rename } = fs.promises;
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (String(from) === path.join(dir, 'sidelink.sqlite')) throw Object.assign(new Error('EACCES'), { code: 'EACCES', path: from });
      return rename(from, to);
    });
    electron.clear = vi.fn();
    go();
    await vi.waitFor(() => expect(electron.windows[0]?.isShown).toBe(true), { timeout: 10_000 });
    expect(electron.clear).toHaveBeenCalled();
    expect(electron.errors).toEqual([expect.stringMatching(/^SideLink did not delete everything: SideLink stopped in the middle, because it could not delete this file \(EACCES\)/)]);
  });

  it('deletes everything also when somebody quits before that, and starts nothing after it', async () => {
    const { dir, go } = await begin();
    electron.app.quit();
    await settle();
    expect([electron.quits, fs.readdirSync(dir).includes('sidelink.sqlite')]).toEqual([0, true]);
    go();
    await vi.waitFor(() => expect(electron.quits).toBe(1));
    expect([fs.existsSync(path.join(dir, 'sidelink.sqlite')), electron.ctx, electron.windows]).toEqual([false, null, []]);
  });

  it('does not keep SideLink open for good when it gets stuck', async () => {
    await begin();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      electron.app.quit();
      await vi.advanceTimersByTimeAsync(9_000);
      expect(electron.quits).toBe(0);
      await vi.advanceTimersByTimeAsync(2_000);
    } finally {
      vi.useRealTimers();
    }
    await vi.waitFor(() => expect(electron.quits).toBe(1));
  });

  it('ends itself when the time is over in the middle of it, and the next start finishes it', async () => {
    const { dir, go } = await begin();
    // The first thing that it deletes never goes.
    const stuck = vi.spyOn(fs.promises, 'rm').mockReturnValue(new Promise(() => {}));
    const end = vi.spyOn(process, 'kill').mockReturnValue(true);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      go();
      await vi.waitFor(() => expect(stuck).toHaveBeenCalled());
      electron.app.quit();
      await vi.advanceTimersByTimeAsync(9_000);
      expect([electron.quits, end.mock.calls]).toEqual([0, []]);
      await vi.advanceTimersByTimeAsync(2_000);
    } finally {
      vi.useRealTimers();
    }
    await vi.waitFor(() => expect(electron.quits).toBe(1));
    expect(end.mock.calls).toEqual([[process.pid, 'SIGKILL']]);
    for (const spy of [stuck, end]) spy.mockRestore();
    expect(fs.readdirSync(dir)).toEqual(expect.arrayContaining(['sidelink.sqlite.deleted', 'uploads']));

    const { createAppContextAsync } = await vi.importActual<typeof import('../src/server/context')>('../src/server/context');
    const next = await createAppContextAsync({ dataDir: dir, allowPhysicalDeviceIO: false });
    expect([next.ipas.list(), fs.readdirSync(path.join(dir, 'uploads')).sort(), fs.existsSync(path.join(dir, 'sidelink.sqlite.deleted'))]).toEqual([[], ['family.jpg', 'unfinished'], false]);
    next.shutdown();
  });
});

describe('links', () => {
  it('opens the one SideLink was started with, once somebody is signed in', async () => {
    await start('sidelink://devices');
    await settle();
    const { opened } = listen();
    await vi.waitFor(() => expect(opened).toEqual(['devices']));
  });

  it('keeps one that comes while nobody is signed in', async () => {
    await start();
    const first = listen();
    electron.app.emit('second-instance', {}, ['SideLink', 'sidelink://devices']);
    await vi.waitFor(() => expect(first.opened).toEqual(['devices']));
    first.signOut();
    electron.app.emit('open-url', {}, 'sidelink://settings');
    electron.app.emit('open-url', {}, 'sidelink://');
    await settle();
    expect(first.opened).toEqual(['devices']);
    const second = listen();
    await vi.waitFor(() => expect(second.opened[0]).toBe('settings'));
    expect(listen().opened).toEqual([]);
  });
});

describe('the menu of the tray', () => {
  const says = () => electron.menu.filter((item) => item.enabled === false).map((item) => item.label);
  const NOT_KNOWN = ['Devices: Not Known', 'In Progress: Not Known', 'Code Needed: Not Known', 'Status: Not Known'];

  it('calls nothing idle before it has looked', async () => {
    const ctx = await start();
    await ctx.auth.setupAdmin('owner', 'made-up password');
    expect(says()).toEqual(NOT_KNOWN);
    await vi.waitFor(() => expect(says()).toEqual(['Devices: 0', 'Nothing in Progress', 'No Code Needed', 'Status: Idle']), { timeout: 5_000 });
  });

  it('nor when the server gives no lists', async () => {
    await start();
    const answers = vi.spyOn(globalThis, 'fetch');
    await vi.waitFor(() => expect(answers).toHaveBeenCalledTimes(3), { timeout: 5_000 });
    expect((await Promise.all(answers.mock.results.map((result) => result.value))).map((answer: Response) => answer.status)).toEqual([403, 403, 403]);
    await settle();
    expect(says()).toEqual(NOT_KNOWN);
    answers.mockRestore();
  });
});
