// The web server as `npm run web` starts it, in a new home and data folder.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Database } from '../src/server/state/database';
import { createEncryptionProvider } from './support/encryption';

const REPO = path.resolve(__dirname, '..');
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

/** Resolves when it listens or has ended, with everything it said. */
async function start(settings: Record<string, string>): Promise<{ listens: boolean; output: string }> {
  const port = await freePort();
  server = spawn(process.execPath, ['--require', path.join(REPO, 'tests/support/alone.cjs'), '--import', 'tsx', 'src/server/index.ts'], {
    cwd: REPO,
    env: { PATH: process.env.PATH, HOME: root, TMPDIR: root, SIDELINK_DATA_DIR: data, SIDELINK_HOST: '127.0.0.1', SIDELINK_PORT: String(port), SIDELINK_DISABLE_KEYCHAIN: '1', ...settings },
  });
  let output = '';
  return new Promise(resolve => {
    const read = (chunk: Buffer) => { output += chunk; if (output.includes('Its data is in')) resolve({ listens: true, output }); };
    server!.stdout!.on('data', read);
    server!.stderr!.on('data', read);
    server!.once('exit', () => resolve({ listens: false, output }));
  });
}

function saveAccount(secret: string) {
  fs.mkdirSync(data, { recursive: true });
  const encryption = createEncryptionProvider(secret);
  const db = new Database(path.join(data, 'sidelink.sqlite'), encryption);
  db.upsertAppleAccount({ appleId: 'owner@example.com', teamId: 'TEAM', teamName: 'Owner', accountType: 'free', status: 'active', passwordEncrypted: encryption.encrypt('the password'), cookiesJson: '[]' });
  db.close();
}
const files = () => Object.fromEntries(fs.readdirSync(data).sort().map(name => [name, fs.readFileSync(path.join(data, name)).toString('base64')]));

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
  expect(fs.existsSync(data)).toBe(false);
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
  server = spawn(process.execPath, ['--require', path.join(REPO, 'tests/support/alone.cjs'), '--require', slow, '--import', 'tsx', 'src/server/index.ts'], {
    cwd: REPO,
    env: { PATH: process.env.PATH, HOME: root, TMPDIR: root, SIDELINK_DATA_DIR: data, SIDELINK_HOST: '127.0.0.1', SIDELINK_PORT: String(await freePort()), SIDELINK_DISABLE_KEYCHAIN: '1', SIDELINK_STARTED_BY: 'npx' },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  const ended = new Promise(resolve => server!.once('exit', resolve));
  const said = new Promise(resolve => server!.once('message', resolve));
  await vi.waitFor(() => expect(fs.existsSync(path.join(data, 'sidelink.sqlite'))).toBe(true), 20_000);
  expect(JSON.parse(fs.readFileSync(path.join(data, 'running.json'), 'utf8'))).toMatchObject({ url: null, startedBy: 'npx' });
  if (way === 'Ctrl+C') server.kill('SIGINT');
  else fs.writeFileSync(path.join(data, 'running.stop'), '');
  await ended;
  expect(await said).toEqual({ stopping: true });
  expect(fs.existsSync(path.join(data, 'running.json'))).toBe(false);
});
