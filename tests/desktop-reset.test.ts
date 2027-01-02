// "Reset SideLink" in the desktop app: what it shows is what it takes.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { aboutFailure, aboutLeft, resetData, resetScope, resetWindow } from '../src/desktop/reset';
import { createAppContextAsync } from '../src/server/context';
import { getDefaultUploadDir } from '../src/server/utils/paths';
import { KEY_NUMBER, keyMark, saveData } from './support/saved-data';

const { hasWindow, readMark } = require('../npx/lib/folder.js');

let root: string;
let data: string;
const entry = `master-key-${KEY_NUMBER}`;
const own = keyMark(` ${KEY_NUMBER}`);
const app = '0a'.repeat(16);
const files = (folder: string) => (fs.readdirSync(folder, { recursive: true }) as string[]).map((name) => name.split(path.sep).join('/')).sort();
const keychain = () => ({ getPassword: vi.fn(), setPassword: vi.fn(), findCredentials: vi.fn(), deletePassword: vi.fn(async () => true) });
const write = (folder: string, names: string[], content = 'a letter') => {
  for (const name of names) {
    fs.mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
    fs.writeFileSync(path.join(folder, name), content);
  }
};
const IDENTITY = JSON.stringify({ host: 'made up', identity: '', routing: '', client: {}, madeAt: '', takenAt: null });
const NEXT = /^new [\da-f-]{36}$/;
const mark = () => fs.readFileSync(path.join(data, '.master-key.fp'), 'utf8');
const save = (apps = {}) => { saveData(data, apps); write(data, ['.master-key.fp'], own); };
const allGone = { unknown: { folder: expect.any(String), count: 0 }, keys: [] };

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-reset-'));
  data = path.join(root, 'my data');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  for (const name of ['SIDELINK_UPLOAD_DIR', 'UPLOAD_DIR']) vi.stubEnv(name, undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

it('takes what SideLink saved in the folder that is used, and leaves the rest, also the programs of npx', async () => {
  const others = ['letter.txt', 'uploads/family.jpg', 'programs/current', 'programs/0.9.0/start.js', 'running.lock'];
  save({ [app]: 'an app' });
  write(data, ['apple-identity.json'], IDENTITY);
  write(data, others);
  const store = keychain();
  const left = await resetData(data, { keytar: store });
  // What is left of the key is the number of the next one, so this is still the folder of SideLink.
  expect(files(data)).toEqual(['.master-key.fp', ...others, 'programs', 'programs/0.9.0', 'uploads'].sort());
  expect(mark()).toMatch(NEXT);
  expect(store.deletePassword.mock.calls).toEqual([['com.sidelink.secrets', entry]]);
  // A photo in the folder for app files is not SideLink's, and the person hears of it.
  expect(left).toEqual({ unknown: { folder: path.join(data, 'uploads'), count: 1 }, keys: [] });
  expect(aboutLeft(left)).toBe(`SideLink does not know one file in its folder for app files, so it did not delete it. Look there yourself:\n${path.join(data, 'uploads')}`);
  expect(aboutLeft({ ...left, unknown: { folder: '', count: 0 } })).toBe(null);
});

it('takes the login out of the window with Electron, and asks for nothing more', async () => {
  const clearStorageData = vi.fn(async () => {});
  await resetWindow({ clearStorageData } as never);
  // Asked for more, Electron empties whole folders, also of somebody else.
  expect(clearStorageData.mock.calls).toEqual([[{ storages: ['cookies', 'localstorage'] }]]);
});

it('leaves what shows whose the folders of the window are, so the folder can be used and removed after it', async () => {
  save();
  write(data, ['Cookies', 'Cache/one']);
  write(data, ['window-state.json'], JSON.stringify({ x: 1, y: 2, width: 3, height: 4, isMaximized: false }, null, 2));
  await resetData(data, { keytar: keychain() });
  expect(files(data)).toEqual(['.master-key.fp', 'Cache', 'Cache/one', 'Cookies', 'window-state.json']);
  expect(hasWindow(data)).toBe(true);
});

it('keeps the key when something is left that needs it, and says what', async () => {
  save({ [app]: 'an app' });
  const { rm } = fs.promises;
  vi.spyOn(fs.promises, 'rm').mockImplementation(async (file, options) => {
    if (String(file).endsWith(app)) throw Object.assign(new Error('EACCES'), { code: 'EACCES', path: file });
    await rm(file, options);
  });
  const store = keychain();
  const error = await resetData(data, { keytar: store }).catch((reason) => reason);
  expect(aboutFailure(error)).toMatch(/^SideLink stopped in the middle, because it could not delete this file \(EACCES\):\n.*0a0a\n\nWhat is left still has its key\.[^]*Then reset SideLink again\.$/);
  // The same before anything has gone.
  const unread = Object.assign(new Error('EACCES'), { code: 'EACCES', path: path.join(data, 'corrupt-backups') });
  expect(aboutFailure(unread, false)).toBe(`SideLink did not begin, because it could not look into this (EACCES):\n${path.join(data, 'corrupt-backups')}\n\nMake sure that you may open it. Then reset SideLink again.`);
  expect(store.deletePassword).not.toHaveBeenCalled();
  expect(files(data)).toEqual(['.master-key.fp', 'sidelink.sqlite', 'uploads', `uploads/${app}`]);
  expect(mark()).toBe(own);
});

/** A folder that was really used, with an app file, a phone and a key of its own. After a crash, all that is new is still beside the database. */
async function use(crashes = false) {
  const ctx = await createAppContextAsync({ dataDir: data, allowPhysicalDeviceIO: false });
  await ctx.auth.setupAdmin('owner', 'Old owner password!');
  ctx.db.prepare(`INSERT INTO ipas (id, filename, original_name, file_path, file_size, bundle_id, bundle_name, bundle_version, bundle_short_version, min_os_version, uploaded_at)
    VALUES ('app', '${app}', 'app.ipa', '/old/app', 6, 'test.app', 'Test', '1', '1', '17', '2026-09-22')`).run();
  const last = ['sidelink.sqlite', 'sidelink.sqlite-wal'].map((name) => [path.join(data, name), fs.readFileSync(path.join(data, name))] as const);
  ctx.shutdown();
  if (crashes) for (const [file, content] of last) fs.writeFileSync(file, content);
  write(data, [`uploads/${app}`], 'an app');
  write(data, [`.pymobiledevice3/${'0b'.repeat(20)}.plist`], '<?xml version="1.0"?>\n<plist version="1.0">\n<dict>\n\t<key>HostID</key>\n\t<string>made up</string>\n</dict>\n</plist>\n');
  write(data, ['apple-identity.json'], IDENTITY);
  write(data, ['.master-key.fp'], own);
  write(data, ['letter.txt', 'uploads/family.jpg']);
}

it.each([['a normal stop', false], ['a crash', true]])('is finished by the next start when it was cut off, at whatever step, and no start takes half of it for whole: after %s', async (_what, crashes) => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  let step = 1;
  for (let isDone = false; !isDone; step += 1) {
    fs.rmSync(data, { recursive: true, force: true });
    await use(crashes);
    const before = files(data).filter((name) => !name.endsWith('-wal'));
    // Ends like a program that somebody ends by force, right before this step.
    const { stdout } = spawnSync(process.execPath, ['-e', `
      const fs = require('node:fs'); let left = ${step};
      const count = (on, name) => { const real = on[name]; on[name] = (...words) => { if (--left === 0) { process.kill(process.pid, 'SIGKILL'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); } return real.apply(on, words); }; };
      for (const name of ['rm', 'rename']) count(fs.promises, name);
      for (const name of ['rmSync', 'renameSync', 'rmdirSync', 'writeFileSync']) count(fs, name);
      const { deleteData, readAppFiles } = require('./npx/lib/saved.js');
      const data = ${JSON.stringify(data)};
      deleteData(data, readAppFiles(require('better-sqlite3'), data), async () => true, true).then(() => console.log('all of it'));`], { cwd: path.resolve(__dirname, '..'), encoding: 'utf8' });
    isDone = stdout.includes('all of it');
    if (step === 1) {
      // All of it, and what SQLite puts beside a database that somebody reads.
      expect(files(data).filter((name) => !/-(wal|shm)$/.test(name))).toEqual(before);
      continue;
    }
    const ctx = await createAppContextAsync({ dataDir: data, allowPhysicalDeviceIO: false });
    expect([ctx.auth.isSetupComplete(), ctx.db.prepare('SELECT count(*) AS apps FROM ipas').get()], `step ${step}`).toEqual([false, { apps: 0 }]);
    ctx.shutdown();
    // A note about the key that was half written stays. It is in nobody's way, and nothing shows that it is SideLink's.
    expect(files(data).filter((name) => !/^\.master-key\.fp\.[\da-f-]{36}\.new$/.test(name)), `step ${step}`).toEqual(['.master-key.fp', 'letter.txt', 'running.lock', 'sidelink.sqlite', 'uploads', 'uploads/family.jpg']);
    // New data has a new key. The old one is noted until the key store has let go of it, and so is a next one that was never used.
    const { fingerprint, old } = readMark(data);
    expect(fingerprint).not.toBe('ab'.repeat(32));
    if (!isDone) expect(old, `step ${step}`).toContain(entry);
  }
  expect(step).toBeGreaterThan(8);
}, 120_000);

it('does not start with half of it when the rest cannot be deleted, and says which file is in the way', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  await use();
  fs.renameSync(path.join(data, 'sidelink.sqlite'), path.join(data, 'sidelink.sqlite.deleted'));
  const { rm } = fs.promises;
  const stuck = vi.spyOn(fs.promises, 'rm').mockImplementation(async (file, options) => {
    if (String(file).endsWith('apple-identity.json')) throw Object.assign(new Error('EACCES'), { code: 'EACCES', path: file });
    await rm(file, options);
  });
  const start = () => createAppContextAsync({ dataDir: data, allowPhysicalDeviceIO: false });
  for (const _try of [1, 2]) await expect(start()).rejects.toThrow(/it could not delete this file \(EACCES\): .*apple-identity\.json\n.*start SideLink again\.$/);
  stuck.mockRestore();
  (await start()).shutdown();
  expect(files(data)).not.toContain('apple-identity.json');
});

it.each([
  ['is missing', () => { throw new Error('no key store'); }],
  ['refuses', () => Promise.reject(new Error('no'))],
  ['came later', () => Promise.resolve(false)],
])('says nothing about a key that nothing was locked with, when the key store %s', async (_which, answer) => {
  save();
  write(data, ['.master-key.fp'], keyMark(` none ${KEY_NUMBER}`));
  const store = keychain();
  store.deletePassword.mockImplementation(answer as () => Promise<boolean>);
  const left = await resetData(data, { keytar: store });
  expect([left, aboutLeft(left)]).toEqual([allGone, null]);
  // The number serves for the next key, so there is nothing to note either.
  expect(mark()).toBe(`new ${KEY_NUMBER}`);
});

it('can be used at once after a reset, also when somebody keeps other things in a folder they chose', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  await use();
  await resetData(data, { keytar: keychain() });
  const ctx = await createAppContextAsync({ dataDir: data, allowPhysicalDeviceIO: false });
  expect(ctx.auth.isSetupComplete()).toBe(false);
  ctx.shutdown();
  expect(files(data)).toEqual(expect.arrayContaining(['letter.txt', 'uploads/family.jpg']));
});

it('notes a key only once that the key store does not give up, also when it was on the list already', async () => {
  save();
  write(data, ['.master-key.fp'], `${own}\nold ${entry.slice('master-key-'.length)}`);
  const store = { ...keychain(), deletePassword: vi.fn(async () => { throw new Error('no'); }) };
  expect((await resetData(data, { keytar: store })).keys).toEqual([entry]);
  expect(readMark(data).old).toEqual([entry]);
});

it('gives an empty database of a start that was cut off no other name before it goes, because that one would show nothing', async () => {
  write(data, ['sidelink.sqlite'], '');
  write(data, ['.master-key.fp'], own);
  const rename = vi.spyOn(fs.promises, 'rename');
  await resetData(data, { keytar: keychain() });
  expect(rename).not.toHaveBeenCalled();
  expect(files(data)).toEqual(['.master-key.fp']);
});

it('never goes on with a key that the key store does not give up, notes it, and says so', async () => {
  for (const answer of [() => Promise.reject(new Error('no')), () => new Promise<never>(() => {})]) {
    save();
    const store = keychain();
    store.deletePassword.mockImplementation(answer);
    const left = await resetData(data, { keytar: store, timeoutMs: 20 });
    expect(left).toEqual({ ...allGone, keys: [entry] });
    expect(aboutLeft(left)).toMatch(new RegExp(`SideLink uses a new key, and tries to delete the old one at every start: com\\.sidelink\\.secrets, ${entry}$`));
    expect(files(data)).toEqual(['.master-key.fp']);
    expect(mark()).toMatch(new RegExp(`^new [\\da-f-]{36}\nold ${KEY_NUMBER}$`));
  }
});

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('stops at a folder that it may not change, and keeps the key', async () => {
  save({ [app]: 'an app' });
  fs.chmodSync(path.join(data, 'uploads'), 0o500);
  const store = keychain();
  await expect(resetData(data, { keytar: store })).rejects.toMatchObject({ path: path.join(data, 'uploads', app) });
  fs.chmodSync(path.join(data, 'uploads'), 0o700);
  expect(store.deletePassword).not.toHaveBeenCalled();
  // All of it is still there, so the next try gets to the end.
  expect(files(data)).toEqual(['.master-key.fp', 'sidelink.sqlite', 'uploads', `uploads/${app}`]);
  expect(await resetData(data, { keytar: store })).toEqual(allGone);
  expect(files(data)).toEqual(['.master-key.fp']);
  expect(mark()).toMatch(NEXT);
});

it('leaves the key store alone when that is switched off, and notes the key for later', async () => {
  // A stand-in where SideLink loads the real one.
  const place = require.resolve('keytar');
  const before = require.cache[place];
  const store = keychain();
  require.cache[place] = { exports: store } as unknown as NodeJS.Module;
  try {
    expect(require('keytar')).toBe(store);
    vi.stubEnv('VITEST', '');
    write(data, ['.master-key.fp'], own);
    vi.stubEnv('SIDELINK_DISABLE_KEYCHAIN', '1');
    expect((await resetData(data)).keys).toEqual([entry]);
    expect(store.deletePassword).not.toHaveBeenCalled();
    vi.stubEnv('SIDELINK_DISABLE_KEYCHAIN', undefined);
    expect((await resetData(data)).keys).toEqual([]);
    expect(store.deletePassword).toHaveBeenCalledWith('com.sidelink.secrets', entry);
    expect(mark()).toMatch(NEXT);
  } finally {
    if (before) require.cache[place] = before;
    else delete require.cache[place];
  }
});

it('names the folder that is used, another one for app files, and the key that stays', () => {
  write(data, ['.master-key.fp'], own);
  expect(resetScope(data)).toEqual({ dataDir: data, uploadDir: null, key: 'own' });
  // What the question says is where SideLink keeps them.
  for (const [setting, chosen] of [[path.join(root, 'apps'), path.join(root, 'apps')], [path.join(data, 'archive'), path.join(data, 'archive')], [path.join(data, 'uploads'), null]] as const) {
    vi.stubEnv('SIDELINK_UPLOAD_DIR', setting);
    expect(resetScope(data).uploadDir).toBe(chosen);
    expect(getDefaultUploadDir(data)).toBe(chosen ?? path.join(data, 'uploads'));
  }
  vi.stubEnv('SIDELINK_UPLOAD_DIR', undefined);
  // From before 0.9.0, and from a computer without a key store.
  for (const [more, key] of [['', 'shared'], [' none', 'none'], [` ${KEY_NUMBER}`, 'own']] as const) {
    write(data, ['.master-key.fp'], keyMark(more));
    expect(resetScope(data).key).toBe(key);
  }
});
