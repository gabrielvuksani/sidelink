// The web server as `npm run web` starts it, in a new home and data folder.
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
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
  if (server && server.exitCode === null) await new Promise(resolve => { server!.once('exit', resolve); server!.kill('SIGKILL'); });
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
    const read = (chunk: Buffer) => { output += chunk; if (output.includes('SideLink runs on')) resolve({ listens: true, output }); };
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
