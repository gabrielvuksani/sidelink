// Apple can take a request and never answer, or stop in the middle of an answer. After a
// minute SideLink goes on without it. The client is the real one, up to the connection.
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const headers = vi.hoisted(() => ({ build: vi.fn(async (extra: Record<string, string>) => extra) }));
vi.mock('../src/server/apple/anisette', () => ({ buildAppleHeaders: headers.build }));

import { inLine } from '../src/server/apple/apple-line';
import { AppleDeveloperServicesClient } from '../src/server/apple/developer-services';
import { ProvisioningService } from '../src/server/services/provisioning-service';
import { Database } from '../src/server/state/database';
import { AppleNoAnswerError, wasNeverAsked } from '../src/server/utils/errors';
import type { AppleAccount } from '../src/shared/types';
import { createEncryptionProvider } from './support/encryption';
import { appleRefusal, FakeApple } from './support/fake-apple';

const MINUTE = 60_000;
const TEAM = 'TEAM';
const logs = { info() {}, warn() {}, error() {}, debug() {} } as any;
const realFetch = globalThis.fetch;
const client = () => new AppleDeveloperServicesClient({ cookies: [], sessionToken: 'token', scnt: '', sessionId: 'id' });

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }); });
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  headers.build.mockImplementation(async extra => extra);
});

/** What came out, or undefined while it is still waiting. */
function watch(work: Promise<unknown>): { outcome: unknown } {
  const seen: { outcome: unknown } = { outcome: undefined };
  work.then(value => { seen.outcome = value; }, error => { seen.outcome = error; });
  return seen;
}

describe('a request that hangs', () => {
  let server: http.Server;
  let received: number;
  let onRequest: (response: http.ServerResponse) => void;
  let isClosed: boolean;
  beforeEach(async () => {
    received = 0;
    isClosed = false;
    server = http.createServer((request, response) => {
      // The connection of this request. Node opens an empty one in its place.
      for (const event of ['end', 'close']) request.socket.on(event, () => { isClosed = true; });
      request.resume().on('end', () => { received++; onRequest(response); });
    });
    await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve); });
    const { port } = server.address() as AddressInfo;
    vi.stubGlobal('fetch', (_url: string, init: RequestInit) => realFetch(`http://127.0.0.1:${port}/`, init));
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise(resolve => { server.close(resolve); });
  });
  const wait = globalThis.setTimeout;
  /** Real connections need real time. Only the clock that SideLink goes by is made up. */
  const until = async (isTrue: () => boolean) => { for (let i = 0; i < 1_000 && !isTrue(); i++) await new Promise(resolve => { wait(resolve, 5); }); };

  it.each<[string, (response: http.ServerResponse) => void]>([
    ['without a word', () => {}],
    ['in the middle of the answer', response => { response.writeHead(200, { 'Content-Type': 'text/x-xml-plist' }); response.write('<?xml version="1.0"?><plist><dict><key>resultCode</key>'); }],
  ])('%s is over after a minute, and the next one in line has its turn', async (_name, answer) => {
    onRequest = answer;
    const first = watch(inLine('account', TEAM, () => client().submitCSR(TEAM, 'csr')));
    const next = watch(inLine('account', TEAM, async () => 'its turn'));
    await until(() => received > 0);
    await vi.advanceTimersByTimeAsync(MINUTE - 1);
    await new Promise(resolve => { wait(resolve, 20); });
    expect([first.outcome, next.outcome]).toEqual([undefined, undefined]);
    await vi.advanceTimersByTimeAsync(1);
    await until(() => next.outcome !== undefined);
    expect(first.outcome).toBeInstanceOf(AppleNoAnswerError);
    expect(wasNeverAsked(first.outcome)).toBe(false);
    expect((first.outcome as Error).message).toBe('SideLink got no clear answer from Apple (not within a minute). Try again in a few minutes.');
    expect(next.outcome).toBe('its turn');
    // And it was sent once. The connection is not kept either.
    await until(() => isClosed);
    await new Promise(resolve => { wait(resolve, 50); });
    expect([received, isClosed]).toEqual([1, true]);
  });

  it('with an answer in time is not cut off later', async () => {
    let signal: AbortSignal | undefined;
    const overLocal = globalThis.fetch;
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => { signal = init.signal!; return overLocal(url, init); });
    onRequest = response => { response.end('<?xml version="1.0"?><plist version="1.0"><dict><key>resultCode</key><integer>0</integer></dict></plist>'); };
    const first = watch(client().submitCSR(TEAM, 'csr').then(() => 'done'));
    await until(() => first.outcome !== undefined);
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect([first.outcome, signal!.aborted]).toEqual(['done', false]);
  });
});

it('a connection that never ends, whatever SideLink does, holds up nobody either', async () => {
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  const first = watch(inLine('account', TEAM, () => client().revokeCertificate(TEAM, 'AA11')));
  const next = watch(inLine('account', TEAM, async () => 'its turn'));
  await vi.advanceTimersByTimeAsync(MINUTE);
  expect([(first.outcome as { code?: string } | undefined)?.code, next.outcome]).toEqual(['APPLE_NO_ANSWER', 'its turn']);
});

it('the minute begins when the request is sent, and not while SideLink prepares it', async () => {
  const sent = vi.fn(() => new Promise(() => {}));
  vi.stubGlobal('fetch', sent);
  headers.build.mockImplementation(extra => new Promise(resolve => { setTimeout(() => resolve(extra), MINUTE / 2); }));
  const first = watch(client().submitCSR(TEAM, 'csr'));
  await vi.advanceTimersByTimeAsync(MINUTE);
  expect([sent.mock.calls.length, first.outcome]).toEqual([1, undefined]);
  await vi.advanceTimersByTimeAsync(MINUTE / 2);
  expect(first.outcome).toBeInstanceOf(AppleNoAnswerError);
});

describe('a change that was cut off', () => {
  it.each([
    ['refuses its list', () => { throw appleRefusal(1234, 'Not now'); }, 2],
    ['gives no answer about its list either', () => { throw new Error('connection lost'); }, 1],
  ] as const)('the profile, when Apple %s', async (_name, list, times) => {
    let isLost = false;
    apple.before = call => {
      if (call === 'listProfiles') list();
      if (!call.startsWith('profile') || isLost) return undefined;
      isLost = true;
      return new Promise<void>(() => {});
    };
    const seen = watch(new ProvisioningService(db, logs).provision(client(), account, 'phone-1', 'Phone', 'com.example.notes', 'Notes'));
    for (let second = 0; second < 600 && seen.outcome === undefined; second++) await vi.advanceTimersByTimeAsync(1_000);
    expect(apple.asked('profile')).toHaveLength(times);
    if (times === 2) expect(seen.outcome).toMatchObject({ teamId: TEAM });
    else expect(seen.outcome).toMatchObject({ code: 'APPLE_NO_ANSWER' });
  });

  let root: string;
  let db: Database;
  let apple: FakeApple;
  let account: AppleAccount;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-minute-'));
    db = new Database(path.join(root, 'test.sqlite'), createEncryptionProvider('a made-up secret'));
    apple = new FakeApple();
    apple.slots = 1;
    apple.addCertificate('OTHER');
    account = db.getAppleAccount(db.upsertAppleAccount({ appleId: 'owner@example.com', teamId: TEAM, teamName: 'Personal', accountType: 'free', status: 'active', passwordEncrypted: 'x', cookiesJson: '[]' }))!;
    vi.stubGlobal('fetch', async (url: string, { body }: { body: string }) => { const { status, text } = await apple.send(url, body); return new Response(text, { status }); });
  });
  afterEach(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** Somebody presses again every minute until it works. */
  async function untilItWorks(phone: string): Promise<void> {
    for (let attempt = 0; attempt < 12; attempt++) {
      const seen = watch(new ProvisioningService(db, logs).provision(client(), account, phone, 'Phone', 'com.example.notes', 'Notes', undefined, [], { bundleIdStrategy: 'deterministic' }));
      for (let second = 0; second < 600 && seen.outcome === undefined; second++) await vi.advanceTimersByTimeAsync(1_000);
      // Not for ever: whatever hangs, a try has ended after ten minutes.
      expect(seen.outcome).toBeDefined();
      if (!(seen.outcome instanceof Error)) return;
      await vi.advanceTimersByTimeAsync(MINUTE);
    }
    throw new Error('It never worked');
  }

  it.each([
    ['registerDevice', 'listDevices'], ['createAppId', 'listAppIds'], ['submitCSR', 'listCertificates'], ['revoke', 'listCertificates'],
    // Asked for the profile, Apple shows the one it still has.
    ['profile', 'listProfiles'], ['deleteProfile', 'profile'],
  ].flatMap(([change, look]) => [[change, look, 'before Apple did it'], [change, look, 'after Apple did it']] as const))('%s is not sent again before SideLink has looked with %s: %s', async (change, look, when) => {
    // A second phone, so there is a profile to delete as well.
    if (change === 'deleteProfile') { await untilItWorks('phone-1'); apple.calls = []; }
    let lostAt = -1;
    const hang = (call: string) => { if (lostAt >= 0 || !call.startsWith(change)) return undefined; lostAt = apple.calls.length - 1; return new Promise<void>(() => {}); };
    if (when === 'before Apple did it') apple.before = hang;
    else apple.answerLate = hang;
    await untilItWorks('phone-2');
    expect(lostAt).toBeGreaterThanOrEqual(0);
    const since = apple.calls.slice(lostAt + 1);
    const again = since.findIndex(call => call.startsWith(change));
    if (again >= 0) expect(since.slice(0, again).filter(call => call.startsWith(look))).not.toEqual([]);
    expect(apple.appIds).toHaveLength(1);
    expect(apple.certificates).toHaveLength(1);
    expect(apple.asked('createAppId').length).toBeLessThanOrEqual(change === 'createAppId' ? 2 : 1);
  });
});
