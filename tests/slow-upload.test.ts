// A large file over slow Wi-Fi, and everybody else who sends slowly, against the real server with short waits.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { api } from '../src/client/src/lib/api';
import { createWebServer, WAITS } from '../src/server/utils/web-server';
import { writeApp } from './support/app-file';
import { uploadsIn } from './support/saved-data';
import { startTestServer, type TestServer } from './support/test-server';

const PIECE_MS = 100;
const WAIT_MS = 1_000;
/** More than twice as long as any other request may take. */
const PIECES = 25;
const usual = { ...WAITS };
let sidelink: TestServer;
let file: Buffer;

beforeAll(async () => {
  WAITS.requestMs = WAIT_MS;
  sidelink = await startTestServer();
  writeApp(path.join(sidelink.root, 'Notes.ipa'), 'Notes', { CFBundleIdentifier: 'com.example.notes' });
  file = fs.readFileSync(path.join(sidelink.root, 'Notes.ipa'));
});
afterAll(() => { Object.assign(WAITS, usual); sidelink.close(); });

interface Sent { status?: number; body: string; /** When the connection ended, if it did before everything was sent. */ cutAfter?: number }
/** Sends a body in pieces, and stops after some of them when told so. */
async function sendSlowly(place: string, headers: object, body: Buffer, { stopAfter = PIECES, agent }: { stopAfter?: number; agent?: http.Agent } = {}): Promise<Sent> {
  const { hostname, port } = new URL(sidelink.request.get('/').url);
  const request = http.request({ hostname, port, path: place, method: 'POST', agent, headers: { ...headers, 'Content-Length': body.length } });
  const sent: Sent = { body: '' };
  const started = Date.now();
  const answered = new Promise<void>((resolve) => request.on('response', (response) => {
    sent.status = response.statusCode;
    response.on('data', (chunk) => { sent.body += chunk; }).on('end', resolve).on('error', () => resolve());
  }));
  const ended = new Promise<void>((resolve) => request.on('error', () => {}).on('socket', (socket) => socket.once('close', () => { sent.cutAfter ??= Date.now() - started; resolve(); })));
  for (let at = 0; at < stopAfter && sent.cutAfter === undefined; at += 1) {
    request.write(body.subarray(Math.floor(body.length * at / PIECES), Math.floor(body.length * (at + 1) / PIECES)));
    await wait(PIECE_MS);
  }
  if (stopAfter === PIECES && sent.cutAfter === undefined) { request.end(); await Promise.race([answered, ended]); } else await ended;
  return sent;
}
const form = () => Buffer.concat([Buffer.from('--part\r\nContent-Disposition: form-data; name="ipa"; filename="Notes.ipa"\r\n\r\n'), file, Buffer.from('\r\n--part--\r\n')]);
const FORM = { 'Content-Type': 'multipart/form-data; boundary=part' };
const ways: Array<[string, string, () => object]> = [
  ['the page', '/api/ipas/upload', () => sidelink.page],
  ['the iPhone app', '/api/helper/ipas/upload', () => sidelink.phone],
];

it.each(ways)('a slow file from %s arrives, and the connection stays good', async (_name, place, who) => {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  // A large file also takes time to read, and nothing moves meanwhile.
  const read = sidelink.ctx.ipas.processUpload.bind(sidelink.ctx.ipas);
  const reading = vi.spyOn(sidelink.ctx.ipas, 'processUpload').mockImplementation(async (...file) => { await wait(1.5 * WAIT_MS); return read(...file); });
  const first = await sendSlowly(place, { ...who(), ...FORM }, form(), { agent });
  expect(first.status, first.body).toBe(200);
  expect(JSON.parse(first.body).data.bundleId).toBe('com.example.notes');
  reading.mockRestore();
  const [socket] = Object.values(agent.freeSockets)[0]!;
  const next = http.get({ hostname: '127.0.0.1', port: socket.remotePort, path: '/api/health', agent });
  const answer = await new Promise<http.IncomingMessage>((resolve, reject) => next.on('response', resolve).on('error', reject));
  expect([answer.statusCode, next.reusedSocket]).toEqual([200, true]);
  agent.destroy();
});

it.each(ways)('somebody who stops sending a file from %s is let go, and no half file stays', async (_name, place, who) => {
  const before = uploadsIn(sidelink.ctx);
  const { status, cutAfter } = await sendSlowly(place, { ...who(), ...FORM }, form(), { stopAfter: 5 });
  expect(status).toBeUndefined();
  expect(cutAfter).toBeGreaterThan(5 * PIECE_MS);
  await vi.waitFor(() => expect(uploadsIn(sidelink.ctx)).toEqual(before));
});

it('everything else has to be here in time, also when it keeps coming', async () => {
  const { status, cutAfter } = await sendSlowly('/api/auth/login', { 'Content-Type': 'application/json' }, Buffer.from(JSON.stringify({ username: 'owner', password: 'x'.repeat(100) })));
  expect(status).toBeUndefined();
  expect(cutAfter).toBeLessThan(PIECES * PIECE_MS);
});

it.each(ways)('nobody gets the long time of %s without signing in', async (_name, place) => {
  const { status, cutAfter } = await sendSlowly(place, FORM, form());
  expect([401, 403]).toContain(status);
  expect(cutAfter).toBeLessThan(PIECES * PIECE_MS);
});

it('live updates stay open', async () => {
  const { hostname, port } = new URL(sidelink.request.get('/').url);
  const updates = http.get({ hostname, port, path: '/api/events', headers: sidelink.page });
  const answer = await new Promise<http.IncomingMessage>((resolve, reject) => updates.on('response', resolve).on('error', reject));
  let hasEnded = false;
  answer.on('close', () => { hasEnded = true; }).on('error', () => {}).resume();
  await wait(2 * WAIT_MS);
  expect(hasEnded).toBe(false);
  updates.destroy();
});

it('waits a little longer than the iPhone app, which gives up after 3 minutes of silence or 2 hours', async () => {
  expect(usual.requestMs).toBeGreaterThan(3 * 60_000);
  const server = createWebServer(() => {});
  expect(server.requestTimeout).toBeGreaterThan(2 * 60 * 60_000);
  // Node would give the long time to the first lines of a request too.
  expect(server.headersTimeout).toBe(60_000);
});

it('the page waits as long as the computer', () => {
  const requests: Array<{ timeout?: number }> = [];
  vi.stubGlobal('document', { cookie: '' });
  vi.stubGlobal('XMLHttpRequest', class { timeout?: number; upload = {}; constructor() { requests.push(this); } open() {} setRequestHeader() {} send() {} });
  void api.uploadIpa(new File(['app'], 'Notes.ipa'));
  vi.unstubAllGlobals();
  expect(requests[0]!.timeout).toBe(usual.uploadMs);
});

it('no start of SideLink makes a web server of its own', () => {
  const root = path.join(__dirname, '../src');
  const makers = fs.readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((name) => name.endsWith('.ts') && /\bhttps?\.createServer\(/.test(fs.readFileSync(path.join(root, name), 'utf8')));
  expect(makers).toEqual([path.join('server', 'utils', 'web-server.ts')]);
});
