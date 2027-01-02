// The web server as `npm run web` starts it, in a new home and data folder.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import Sqlite from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Database } from '../src/server/state/database';
import { canLink } from './support/can-link';
import { createEncryptionProvider } from './support/encryption';

const REPO = path.resolve(__dirname, '..');
const TSX = pathToFileURL(require.resolve('tsx')).href;
let root: string;
let data: string;
let server: ChildProcess | undefined;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-web-start-'));
  data = path.join(root, 'data');
});
afterEach(async () => {
  if (server && server.exitCode === null && server.signalCode === null) await new Promise(resolve => { server!.once('exit', resolve); server!.kill('SIGKILL'); });
  server = undefined;
  fs.rmSync(root, { recursive: true, force: true });
});

const freePort = () => new Promise<number>(resolve => {
  const probe = net.createServer().listen(0, '127.0.0.1', () => { const { port } = probe.address() as net.AddressInfo; probe.close(() => resolve(port)); });
});

const PARTS = [...['sidelink-python', 'sidelink-identity'].map(name => path.join('python', process.platform === 'win32' ? `${name}.exe` : name)), path.join('helper', 'SidelinkHelper.ipa')];
/** What `npx sidelink` brings, as far as the start looks at it. */
function fromNpx(): string {
  const folder = path.join(root, 'program');
  if (fs.existsSync(folder)) return folder;
  for (const part of PARTS) {
    fs.mkdirSync(path.dirname(path.join(folder, part)), { recursive: true });
    fs.writeFileSync(path.join(folder, part), '');
  }
  return folder;
}

/** Resolves when it listens or has ended, with everything it said. */
async function start(settings: Record<string, string>): Promise<{ listens: boolean; output: string; port: number }> {
  const port = await freePort();
  server = spawn(process.execPath, ['--require', path.join(REPO, 'tests/support/alone.cjs'), '--import', TSX, path.join(REPO, 'src/server/index.ts')], {
    cwd: settings.SIDELINK_STARTED_BY === 'npx' ? fromNpx() : REPO,
    env: { PATH: process.env.PATH, HOME: root, TMPDIR: root, SIDELINK_DATA_DIR: data, SIDELINK_HOST: '127.0.0.1', SIDELINK_PORT: String(port), SIDELINK_DISABLE_KEYCHAIN: '1', ...settings },
  });
  let output = '';
  return new Promise(resolve => {
    const read = (chunk: Buffer) => { output += chunk; if (output.includes('Its data is in')) resolve({ listens: true, output, port }); };
    server!.stdout!.on('data', read);
    server!.stderr!.on('data', read);
    server!.once('exit', () => resolve({ listens: false, output, port }));
  });
}

function saveAccount(secret: string) {
  fs.mkdirSync(data, { recursive: true });
  const encryption = createEncryptionProvider(secret);
  const db = new Database(path.join(data, 'sidelink.sqlite'), encryption);
  db.upsertAppleAccount({ appleId: 'owner@example.com', teamId: 'TEAM', teamName: 'Owner', accountType: 'free', status: 'active', passwordEncrypted: encryption.encrypt('the password'), cookiesJson: '[]' });
  db.close();
}
/** Without the lock file, which every start leaves. */
const files = () => Object.fromEntries(fs.readdirSync(data).filter(name => name !== 'running.lock').sort().map(name => [name, fs.readFileSync(path.join(data, name)).toString('base64')]));

it('refuses another key than the one its data was locked with, and writes nothing', async () => {
  saveAccount('the key of the owner');
  const before = files();
  const { listens, output } = await start({ SIDELINK_ENCRYPTION_KEY: 'the key of someone else' });
  expect(listens).toBe(false);
  expect(server!.exitCode).toBe(1);
  expect(output).toMatch(/SIDELINK_ENCRYPTION_KEY is not the key/);
  expect(output).not.toContain('the key of someone else');
  expect(files()).toEqual(before);
});

// The lock, the database and the identity of this computer have to be in the same folder.
it.each([
  ['SIDELINK_DATA_DIR', { DATA_DIR: 'other' }], ['DATA_DIR', { SIDELINK_DATA_DIR: '' }],
] as Array<[string, Record<string, string>]>)('keeps everything in the folder that %s names', async (name, others) => {
  const inside = (value: string) => value && path.join(root, value);
  const { listens, output } = await start({ SIDELINK_ENCRYPTION_KEY: 'the key of the owner', ...Object.fromEntries(Object.entries(others).map(([key, value]) => [key, inside(value)])), [name]: inside('mine') });
  expect(listens).toBe(true);
  expect(output).toContain(`Its data is in ${path.join(root, 'mine')}`);
  expect(fs.readdirSync(path.join(root, 'mine'))).toEqual(expect.arrayContaining(['running.json', 'running.lock', 'sidelink.sqlite']));
  expect(fs.existsSync(path.join(root, 'other'))).toBe(false);
});

it('opens what it locked before with the same key', async () => {
  saveAccount('the key of the owner');
  expect(await start({ SIDELINK_ENCRYPTION_KEY: 'the key of the owner' })).toMatchObject({ listens: true });
  expect(fs.existsSync(path.join(data, '.master-key.fp'))).toBe(true);
});

it('asks for its own source in the background, and starts just as well when nobody answers', async () => {
  const { listens, output } = await start({ SIDELINK_ENCRYPTION_KEY: 'the key of the owner' });
  expect(listens).toBe(true);
  expect(output).toContain('No network in a test: raw.githubusercontent.com');
  // Not a word about it: the page says itself that it is not loaded yet.
  expect(output).not.toMatch(/unhandled|the source/i);
});

it('does not start with a key that is too short for new data', async () => {
  const { listens, output } = await start({ SIDELINK_ENCRYPTION_KEY: 'short' });
  expect(listens).toBe(false);
  expect(output).toMatch(/too short/);
  expect(files()).toEqual({});
});

it('stops in order when the one who started it is gone in the same moment', async () => {
  const port = await freePort();
  server = spawn(process.execPath, ['--require', path.join(REPO, 'tests/support/alone.cjs'), '--import', 'tsx', 'src/server/index.ts'], {
    cwd: REPO,
    env: { PATH: process.env.PATH, HOME: root, TMPDIR: root, SIDELINK_DATA_DIR: data, SIDELINK_HOST: '127.0.0.1', SIDELINK_PORT: String(port), SIDELINK_DISABLE_KEYCHAIN: '1' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let output = '';
  for (const stream of [server.stdout!, server.stderr!]) stream.on('data', (chunk: Buffer) => { output += chunk; });
  const said = await new Promise<unknown>(resolve => server!.once('message', resolve));
  expect(said).toEqual({ page: `http://127.0.0.1:${port}`, takenPort: null });
  const ended = new Promise(resolve => server!.once('exit', resolve));
  // As Ctrl+C in a terminal does with `npx sidelink`: that one lets go, and both get the signal.
  server.disconnect();
  if (process.platform !== 'win32') server.kill('SIGINT');
  expect(await ended).toBe(0);
  expect(output).toMatch(/Stopped\.\s*$/);
  expect(output).not.toContain('uncaughtException');
  expect(fs.existsSync(path.join(data, 'running.json'))).toBe(false);
});

it.skipIf(process.platform === 'win32').each(['npx sidelink stop', 'Ctrl+C'])('ends with %s, even while the system waits for an answer about the key', async (way) => {
  // Reading this never ends, just like the key while that question is open. process.exit() would wait for it.
  const pipe = path.join(root, 'pipe');
  execFileSync('mkfifo', [pipe]);
  const slow = path.join(root, 'slow.cjs');
  fs.writeFileSync(slow, `require('node:fs').readFile(${JSON.stringify(pipe)}, () => {}); require('node:http').Server.prototype.listen = () => {};`);
  server = spawn(process.execPath, ['--require', path.join(REPO, 'tests/support/alone.cjs'), '--require', slow, '--import', TSX, path.join(REPO, 'src/server/index.ts')], {
    cwd: fromNpx(),
    env: { PATH: process.env.PATH, HOME: root, TMPDIR: root, SIDELINK_DATA_DIR: data, SIDELINK_HOST: '127.0.0.1', SIDELINK_PORT: String(await freePort()), SIDELINK_DISABLE_KEYCHAIN: '1', SIDELINK_STARTED_BY: 'npx' },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  const ended = new Promise(resolve => server!.once('exit', resolve));
  const said = new Promise(resolve => server!.once('message', resolve));
  await vi.waitFor(() => expect(fs.existsSync(path.join(data, 'sidelink.sqlite'))).toBe(true), 20_000);
  expect(JSON.parse(fs.readFileSync(path.join(data, 'running.json'), 'utf8'))).toMatchObject({ url: null, startedBy: 'npx' });
  if (way === 'Ctrl+C') server.kill('SIGINT');
  else fs.writeFileSync(path.join(data, 'running.stop'), `stop SideLink ${JSON.parse(fs.readFileSync(path.join(data, 'running.json'), 'utf8')).id}`);
  await ended;
  expect(await said).toEqual({ stopping: true });
  expect(fs.existsSync(path.join(data, 'running.json'))).toBe(false);
});

it.skipIf(process.platform === 'win32')('does not start at login while a desktop app from before 0.9.0 is open, and the one from the source code does', async () => {
  const usual = path.join(root, ...(process.platform === 'darwin' ? ['Library', 'Application Support'] : ['.config']), 'sidelink');
  fs.mkdirSync(usual, { recursive: true });
  fs.symlinkSync(`my-computer-${process.pid}`, path.join(usual, 'SingletonLock'));
  const { listens, output } = await start({ SIDELINK_STARTED_BY: 'npx' });
  expect([listens, server!.exitCode]).toEqual([false, 1]);
  expect(output).toContain('The SideLink desktop app is open, and only one of the two can run.\nQuit the app, then start SideLink again.');
  expect(fs.existsSync(data)).toBe(false);
  expect((await start({})).listens).toBe(true);
});

it('ends and leaves nothing when `npx sidelink remove` took it away while it started', async () => {
  const startFile = path.join(root, 'start.js');
  const { listens, output } = await start({ SIDELINK_STARTED_BY: 'npx', SIDELINK_STARTED_FROM: startFile });
  expect([listens, server!.exitCode]).toEqual([false, 1]);
  expect(output).toContain('took SideLink off this computer while it started');
  expect(fs.existsSync(data)).toBe(false);
  fs.writeFileSync(startFile, '');
  expect((await start({ SIDELINK_STARTED_BY: 'npx', SIDELINK_STARTED_FROM: startFile })).listens).toBe(true);
});

it.each([['in its folder', false], ['on another disk', true]].filter(([, isLinked]) => canLink || !isLinked) as [string, boolean][])('from npx says what helps when the database is damaged: %s', async (_where, isLinked) => {
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, '.master-key.fp'), `${'ab'.repeat(32)} none`);
  const file = path.join(data, 'sidelink.sqlite');
  const place = isLinked ? path.join(root, 'my.sqlite') : file;
  fs.writeFileSync(place, 'SQLite format 3\0 damaged, CREATE TABLE apple_accounts (');
  if (isLinked) fs.symlinkSync(place, file);
  const { listens, output } = await start({ SIDELINK_STARTED_BY: 'npx', SIDELINK_ENCRYPTION_KEY: '' });
  expect([listens, server!.exitCode]).toEqual([false, 1]);
  expect(output).toContain("SideLink's database is damaged.");
  // A removal does not go through a link, so it would not help there.
  expect([output.includes('npx sidelink remove --with-data deletes what is left'), output.includes(`delete the link that leads to it: ${file}`)]).toEqual([!isLinked, isLinked]);
  if (isLinked) expect([fs.readlinkSync(file), fs.readdirSync(data).includes('corrupt-backups')]).toEqual([place, false]);
});

it('from npx does not start without one of its parts, and never takes a Python of this computer instead', async () => {
  const folder = fromNpx();
  for (const part of PARTS) {
    fs.renameSync(path.join(folder, part), path.join(root, 'taken'));
    const { listens, output } = await start({ SIDELINK_STARTED_BY: 'npx' });
    expect([listens, server!.exitCode], part).toEqual([false, 1]);
    expect(output).toContain(`Some of SideLink is missing on this computer: ${path.basename(part, '.exe')}. A virus scanner can have taken it away.\nTo get it again, run npx sidelink remove, then npx sidelink. Your accounts and apps stay.`);
    expect(output).not.toContain('Fatal error');
    expect(fs.existsSync(data)).toBe(false);
    fs.renameSync(path.join(root, 'taken'), path.join(folder, part));
  }
  expect((await start({ SIDELINK_STARTED_BY: 'npx' })).listens).toBe(true);

  // One that goes while SideLink runs is not replaced either. From the source code, any Python will do.
  const look = (startedBy: string) => execFileSync(process.execPath, ['--import', TSX, '-e', `
    const paths = require(${JSON.stringify(path.join(REPO, 'src/server/utils/paths.ts'))});
    for (const ask of [paths.getPythonBinaryPath, paths.hasBundledPython]) try { console.log(ask()); } catch (error) { console.log(error.name); }`], { cwd: root, encoding: 'utf8', env: { ...process.env, SIDELINK_STARTED_BY: startedBy } }).trim().split('\n');
  expect(look('npx')).toEqual(['MissingPartsError', 'MissingPartsError']);
  expect(look('')).toEqual([expect.stringMatching(/python/), 'false']);
});

it.each([['npx', true], ['', undefined]])('tells the login page that npx started it, and says nothing when something else did: %s', async (startedBy, fromNpx) => {
  const { listens, port } = await start({ SIDELINK_STARTED_BY: startedBy });
  expect(listens).toBe(true);
  const { data: status } = await (await fetch(`http://127.0.0.1:${port}/api/auth/status`)).json() as { data: Record<string, unknown> };
  expect(status.fromNpx).toBe(fromNpx);
  expect(Object.keys(status).sort()).toEqual(['authenticated', ...(fromNpx ? ['fromNpx'] : []), 'setup', 'setupComplete']);
});

it.each([
  ['goes with the next update', () => path.join(data, 'programs', '0.9.0', 'apps'), 'Set SIDELINK_UPLOAD_DIR to another folder'],
  ['begins nowhere', () => 'tests', `needs the complete path of a folder, and "tests" is not one. Nothing was changed.\nIs it this one? ${path.join(REPO, 'tests')}`],
])('refuses a folder for app files that %s', async (_why, folder, says) => {
  const { listens, output } = await start({ SIDELINK_UPLOAD_DIR: folder() });
  expect(listens).toBe(false);
  expect(output).toContain(says);
  expect(output).not.toContain('Fatal error');
  expect(fs.existsSync(data)).toBe(false);
});

it('says in plain words what to do when there is only a damaged database that was put aside', async () => {
  saveAccount('the key of the owner');
  fs.mkdirSync(path.join(data, 'corrupt-backups'));
  fs.renameSync(path.join(data, 'sidelink.sqlite'), path.join(data, 'corrupt-backups', 'sidelink.sqlite.2026-12-31T10-00-00-000Z'));
  for (const startedBy of ['npx', 'web']) {
    const { listens, output } = await start({ SIDELINK_STARTED_BY: startedBy });
    expect([listens, output.includes('Fatal error'), output.includes('npx sidelink remove --with-data')]).toEqual([false, false, startedBy === 'npx']);
    expect(output).toContain(`SideLink's database is damaged. SideLink put a copy in ${path.join(data, 'corrupt-backups')}. Bring back an older copy that works`);
  }
});

it('says in plain words that only a newer SideLink can open this database, and leaves it as it is', async () => {
  saveAccount('the key of the owner');
  const file = path.join(data, 'sidelink.sqlite');
  const db = new Sqlite(file);
  db.prepare("UPDATE settings SET value = '9999' WHERE key = 'schema_version'").run();
  db.close();
  const before = fs.readFileSync(file);
  const { listens, output } = await start({ SIDELINK_ENCRYPTION_KEY: 'the key of the owner' });
  expect([listens, output.includes('Fatal error'), fs.readFileSync(file).equals(before)]).toEqual([false, false, true]);
  expect(output).toContain('A newer SideLink made this database (version 9999)');
  expect(output).toContain('Install the newest SideLink.');
});

it('takes empty settings for none, so its note names a page that is one', async () => {
  const port = await freePort();
  const { listens } = await start({ SIDELINK_HOST: ' ', HOST: '127.0.0.1', SIDELINK_PORT: '', PORT: String(port) });
  expect(listens).toBe(true);
  await vi.waitFor(() => expect(JSON.parse(fs.readFileSync(path.join(data, 'running.json'), 'utf8')).url).toBe(`http://127.0.0.1:${port}`));
});
