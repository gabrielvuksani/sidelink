// Two real copies of SideLink on the same data. Together they may send a saved password once.
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { APPLE_CLIENT } from '../src/server/apple/apple-client';
import { Database } from '../src/server/state/database';
import { createEncryptionProvider } from './support/encryption';
import { saveSession } from './support/sign-ins';

const REPO = path.resolve(__dirname, '..');
const KEY = 'the key of the owner';
const WAIT = { timeout: 30_000, interval: 50 };
let root: string;
let data: string;
let log: string;
let copies: ChildProcess[];
let port: string;

beforeEach(async () => {
  port = await new Promise((resolve) => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => { const free = String((probe.address() as net.AddressInfo).port); probe.close(() => resolve(free)); });
  });
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-two-copies-'));
  data = path.join(root, 'data');
  log = path.join(root, 'passwords');
  copies = [];
  fs.writeFileSync(log, '');
  // An account that signed in two days ago, on a computer Apple knows. Apple has ended that session.
  fs.mkdirSync(data);
  fs.writeFileSync(path.join(data, 'apple-identity.json'), JSON.stringify({
    host: randomBytes(16).toString('base64'), identity: randomBytes(64).toString('base64'), routing: '1', client: { ...APPLE_CLIENT, 'User-Agent': 'made up' }, madeAt: '2026-01-01T00:00:00.000Z', takenAt: '2026-01-01T00:00:00.000Z',
  }, null, 2));
  open((db, encryption) => {
    const id = db.upsertAppleAccount({ appleId: 'owner@example.com', teamId: 'TEAM', teamName: 'Owner', accountType: 'free', status: 'active', passwordEncrypted: encryption.encrypt('the password'), cookiesJson: '[]' });
    vi.useFakeTimers({ now: Date.now() - 48 * 3_600_000, toFake: ['Date'] });
    saveSession(db, id, { cookiesJson: '["myacinfo=old"]', sessionId: 'adsid', status: 'active' });
    vi.useRealTimers();
  });
});
afterEach(async () => {
  for (const copy of copies) await end(copy);
  fs.rmSync(root, { recursive: true, force: true });
});

function open<T>(work: (db: Database, encryption: ReturnType<typeof createEncryptionProvider>) => T): T {
  const encryption = createEncryptionProvider(KEY);
  const db = new Database(path.join(data, 'sidelink.sqlite'), encryption);
  try { return work(db, encryption); } finally { db.close(); }
}
const ended = (copy: ChildProcess) => copy.exitCode !== null || copy.signalCode !== null;
async function end(copy: ChildProcess): Promise<void> {
  if (!ended(copy)) await new Promise((resolve) => { copy.once('exit', resolve); copy.kill('SIGKILL'); });
}
function start(settings: Record<string, string> = {}) {
  const support = (name: string) => ['--require', path.join(REPO, 'tests/support', name)];
  const copy = spawn(process.execPath, [...support('alone.cjs'), ...support('fake-sign-in.cjs'), '--import', 'tsx', 'src/server/index.ts'], { cwd: REPO, env: {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: root, TMPDIR: root, TEMP: root, SIDELINK_DATA_DIR: data, SIDELINK_HOST: '127.0.0.1', SIDELINK_PORT: port, SIDELINK_DISABLE_KEYCHAIN: '1', SIDELINK_ENCRYPTION_KEY: KEY, FAKE_APPLE_LOG: log, ...settings,
    // When these tests run with another clock, it comes with these.
    NODE_OPTIONS: process.env.NODE_OPTIONS, SHIFT_DAYS: process.env.SHIFT_DAYS,
  } as NodeJS.ProcessEnv });
  copies.push(copy);
  const said = { text: '' };
  for (const stream of [copy.stdout!, copy.stderr!]) stream.on('data', (chunk: Buffer) => { said.text += chunk; });
  return { copy, said };
}
const passwords = () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean);

it('one that starts beside another one stops, says why, and sends nothing', async () => {
  const first = start({ FAKE_APPLE_ANSWERS: '1' });
  await vi.waitFor(() => expect(first.said.text).toContain('renewal: signed in'), WAIT);
  const second = start({ FAKE_APPLE_ANSWERS: '1' });
  await vi.waitFor(() => expect(ended(second.copy)).toBe(true), WAIT);
  expect(second.copy.exitCode).toBe(1);
  expect(second.said.text).toContain('SideLink already runs on this computer');
  expect(second.said.text).not.toContain('renewal:');
  expect(ended(first.copy)).toBe(false);
  expect(passwords()).toEqual([`${first.copy.pid} auth owner@example.com`]);
}, 60_000);

it('one that starts right after the other was killed in the middle of a sign-in does not send the password again', async () => {
  const first = start();
  await vi.waitFor(() => expect(passwords()).toHaveLength(1), WAIT);
  await end(first.copy);
  const second = start({ FAKE_APPLE_ANSWERS: '1' });
  await vi.waitFor(() => expect(second.said.text).toMatch(/renewal: /), WAIT);
  expect(second.said.text).toContain('renewal: APPLE_END_UNKNOWN');
  expect(passwords()).toHaveLength(1);
  await end(second.copy);
  expect(open((db) => db.listAppleSignIns())).toMatchObject([{ kind: 'password', outcome: null }]);
}, 60_000);
