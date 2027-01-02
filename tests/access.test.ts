// Who may do what: the first login, a reset, the page protection and the cookie.
// The page protection is off when NODE_ENV is "test", so it is switched on here.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import AdmZip from 'adm-zip';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/server/app';
import { createAppContext, type AppContext } from '../src/server/context';
import { recoverDashboardAdmin } from '../src/server/services/auth-service';
import { consumePairingCode, createPairingCode, getHelperPairingState, onHelperTokenRotation, verifyHelperToken } from '../src/server/services/helper-pairing-service';
import { isFromThisComputer } from '../src/server/utils/network';
import { buildPlist } from '../src/server/utils/plist';
import { importAppFile } from '../src/desktop/import-file';
import { createEncryptionProvider } from './support/encryption';

// Its own tests cover the limit of 20 tries a minute. This file makes more.
vi.mock('../src/server/utils/security', async (original) => ({
  ...await original<object>(), authRateLimit: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

const LOGIN = { username: 'owner', password: 'a made-up password' };
const INTERNAL = 'f'.repeat(64);
let root: string;
let ctx: AppContext;
let server: http.Server;
let port: number;

async function start(mode = 'development') {
  vi.stubEnv('NODE_ENV', mode);
  server = http.createServer(createApp(ctx, { internalToken: INTERNAL }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
}
beforeEach(async () => {
  // Not under the system's temp folder: importing by path refuses /var.
  root = fs.mkdtempSync(path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'sidelink-access-'));
  ctx = createAppContext({ dataDir: root, uploadDir: root, allowPhysicalDeviceIO: false, encryption: createEncryptionProvider('a made-up secret') });
  await start();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  ctx.shutdown();
  fs.rmSync(root, { recursive: true, force: true });
});

type Answer = { status: number; body: any; cookies: string[] };
function send(method: string, url: string, { headers = {}, body, type = 'application/json' }: { headers?: Record<string, string>; body?: unknown; type?: string } = {}): Promise<Answer> {
  const payload = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, path: url, method, headers: { ...(payload ? { 'Content-Type': type, 'Content-Length': Buffer.byteLength(payload) } : {}), ...headers } }, (response) => {
      let text = '';
      response.on('data', (chunk) => { text += chunk; });
      response.on('end', () => resolve({ status: response.statusCode!, body: text.startsWith('{') ? JSON.parse(text) : text, cookies: response.headers['set-cookie'] ?? [] }));
    });
    request.on('error', reject);
    request.end(payload);
  });
}
function openStream(headers: Record<string, string>): Promise<{ ended: Promise<string>; text(): string }> {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/api/events', headers }, (response) => {
      let text = '';
      response.on('data', (chunk) => { text += chunk; });
      response.on('error', () => {});
      resolve({ text: () => text, ended: new Promise((done) => response.on('close', () => done('ended'))) });
    }).on('error', reject);
  });
}
/** The way a browser on another computer in the house reaches SideLink. */
const elsewhere = { Host: 'office-mac.local:4010' };
const cookieOf = (answer: Answer, name: string) => answer.cookies.find((cookie) => cookie.startsWith(`${name}=`))?.split(';')[0] ?? '';

/** Signs in the way the page does and returns the headers it sends from then on. */
async function signIn() {
  const page = cookieOf(await send('GET', '/api/auth/status'), '_csrf');
  const session = cookieOf(await send('POST', '/api/auth/setup', { body: LOGIN }), 'sidelink_session');
  expect(session).not.toBe('');
  return { session: { Cookie: `${page}; ${session}` }, page: { Cookie: `${page}; ${session}`, 'X-CSRF-Token': page.split('=')[1] } };
}

describe('the first login', () => {
  it('can be made on this computer', async () => {
    expect((await send('GET', '/api/auth/status')).body.data).toMatchObject({ setupComplete: false, setup: 'here' });
    expect((await send('POST', '/api/auth/setup', { body: LOGIN })).status).toBe(200);
    expect((await send('GET', '/api/auth/status')).body.data).not.toHaveProperty('setup');
  });

  it('cannot be made from another computer', async () => {
    expect((await send('GET', '/api/auth/status', { headers: elsewhere })).body.data).toMatchObject({ setup: 'elsewhere' });
    const answer = await send('POST', '/api/auth/setup', { headers: elsewhere, body: LOGIN });
    expect(answer).toMatchObject({ status: 403, body: { ok: false, error: expect.stringMatching(/computer SideLink runs on/) } });
    expect(ctx.auth.isSetupComplete()).toBe(false);
  });

  it('can be made from another computer with the code from the terminal, once', async () => {
    const codes: string[] = [];
    ctx.auth.offerSetupCode((code) => codes.push(code));
    expect(codes).toEqual([expect.stringMatching(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/)]);
    expect((await send('GET', '/api/auth/status', { headers: elsewhere })).body.data).toMatchObject({ setup: 'code' });
    for (const setupCode of [undefined, '', 'AAAA-AAAA', null, { a: 1 }]) {
      expect((await send('POST', '/api/auth/setup', { headers: elsewhere, body: { ...LOGIN, setupCode } })).status).toBe(403);
    }
    // Typed the way people type.
    const typed = ` ${codes[0].toLowerCase().replace('-', ' ')} `;
    expect((await send('POST', '/api/auth/setup', { headers: elsewhere, body: { ...LOGIN, setupCode: typed } })).status).toBe(200);
    ctx.auth.resetAllUsers();
    expect(codes).toHaveLength(2);
    expect(codes[1]).not.toBe(codes[0]);
    expect((await send('POST', '/api/auth/setup', { headers: elsewhere, body: { ...LOGIN, setupCode: codes[0] } })).status).toBe(403);
    expect(JSON.stringify(ctx.db.listLogs())).not.toContain(codes[0]);
  });

  it('is refused to another computer that already found a login, without saying more', async () => {
    await signIn();
    expect((await send('POST', '/api/auth/setup', { headers: elsewhere, body: LOGIN })).status).toBe(409);
  });

  it.each([
    ['127.0.0.1', 'localhost:4010', {}, true],
    ['::1', '[::1]:4010', {}, true],
    ['::ffff:127.0.0.1', '127.0.0.1:4010', {}, true],
    ['192.168.1.20', 'localhost:4010', {}, false],
    ['::ffff:192.168.1.20', 'localhost:4010', {}, false],
    ['127.0.0.1', '192.168.1.5:4010', {}, false],
    ['127.0.0.1', 'localhost.evil.example', {}, false],
    ['127.0.0.1', '', {}, false],
    // A proxy on this computer passes on requests from others.
    ['127.0.0.1', '127.0.0.1:4010', { 'x-forwarded-for': '127.0.0.1' }, false],
    ['127.0.0.1', '127.0.0.1:4010', { forwarded: 'for=1.2.3.4' }, false],
    [undefined, 'localhost', {}, false],
  ])('a request from %s for "%s" with %j comes from this computer: %s', (remoteAddress, host, headers, expected) => {
    expect(isFromThisComputer({ socket: { remoteAddress }, headers: { host, ...headers } } as any)).toBe(expected);
  });
});

describe('/api/auth', () => {
  it('takes nothing a form on another page can send', async () => {
    const form = 'username=owner&password=a+made-up+password';
    for (const type of ['application/x-www-form-urlencoded', 'text/plain', 'multipart/form-data; boundary=x']) {
      expect((await send('POST', '/api/auth/setup', { body: form, type })).status).toBe(400);
      expect((await send('POST', '/api/auth/setup', { body: JSON.stringify(LOGIN), type })).status).toBe(400);
    }
    expect(ctx.auth.isSetupComplete()).toBe(false);
  });
});

describe('a reset of the login', () => {
  it('needs the page protection', async () => {
    const { session } = await signIn();
    expect((await send('POST', '/api/auth/reset', { headers: session })).status).toBe(403);
    expect(ctx.auth.isSetupComplete()).toBe(true);
  });

  it('needs a login, also before there is one', async () => {
    const page = cookieOf(await send('GET', '/api/auth/status'), '_csrf');
    const token = consumePairingCode(ctx, createPairingCode(ctx).code)!.token;
    expect((await send('POST', '/api/auth/reset', { headers: { Cookie: page, 'X-CSRF-Token': page.split('=')[1] } })).status).toBe(401);
    expect(verifyHelperToken(ctx, token)).toBe(true);
  });

  it('ends every session, every phone and every open stream', async () => {
    const { page, session } = await signIn();
    const other = cookieOf(await send('POST', '/api/auth/login', { body: LOGIN }), 'sidelink_session');
    const token = consumePairingCode(ctx, createPairingCode(ctx).code)!.token;
    const nextCode = createPairingCode(ctx).code;
    const phone = { 'x-sidelink-helper-token': token };
    expect((await send('GET', '/api/helper/status', { headers: phone })).status).toBe(200);
    const phoneTold = vi.fn();
    onHelperTokenRotation(ctx, phoneTold);
    const stream = await openStream(session);

    expect((await send('POST', '/api/auth/reset', { headers: page })).status).toBe(200);

    expect((await send('GET', '/api/devices', { headers: { Cookie: other } })).status).toBe(403);
    expect((await send('GET', '/api/helper/status', { headers: phone })).status).toBe(401);
    expect(consumePairingCode(ctx, nextCode)).toBeNull();
    expect(phoneTold).toHaveBeenCalledTimes(1);
    await expect(Promise.race([stream.ended, new Promise((resolve) => setTimeout(() => resolve('still open'), 2000))])).resolves.toBe('ended');

    // Neither works again once somebody makes a new login.
    await send('POST', '/api/auth/setup', { body: { ...LOGIN, username: 'new-owner' } });
    expect((await send('GET', '/api/devices', { headers: { Cookie: other } })).status).toBe(401);
    expect((await send('GET', '/api/helper/status', { headers: phone })).status).toBe(401);
  });
});

it('a second window shows the pairing code of the first one, until somebody asks for a new one', async () => {
  const { page } = await signIn();
  const ask = async (body: object) => (await send('POST', '/api/system/helper/pairing-code', { headers: page, body })).body.data;
  const first = await ask({});
  const lines = ctx.db.listLogs(1000).length;
  expect(await ask({ fresh: false })).toMatchObject({ code: first.code, expiresAt: first.expiresAt });
  // An open panel asks every ten seconds.
  expect(ctx.db.listLogs(1000)).toHaveLength(lines);
  expect((await ask({ fresh: true })).expiresAt).not.toBe(first.expiresAt);
});

describe('a phone that was let in through SIDELINK_HELPER_TOKEN', () => {
  it('stays after a reset, and the answer and the settings page say so', async () => {
    vi.stubEnv('SIDELINK_HELPER_TOKEN', 'a made-up phone token');
    const { page, session } = await signIn();
    const paired = consumePairingCode(ctx, createPairingCode(ctx).code)!.token;
    expect(getHelperPairingState(ctx)).toMatchObject({ tokenSource: 'db', staysAfterReset: true });
    expect((await send('GET', '/api/devices', { headers: session })).status).toBe(200);
    expect((await send('POST', '/api/auth/reset', { headers: page })).body).toEqual({ ok: true, data: { phoneStillPaired: true } });
    expect([verifyHelperToken(ctx, paired), verifyHelperToken(ctx, 'a made-up phone token')]).toEqual([false, true]);
  });

  it('is not there when the setting is not', async () => {
    const { page } = await signIn();
    expect(getHelperPairingState(ctx).staysAfterReset).toBe(false);
    expect((await send('POST', '/api/auth/reset', { headers: page })).body).toEqual({ ok: true, data: { phoneStillPaired: false } });
  });
});

describe('the live updates of an open page', () => {
  const login = async () => ({ Cookie: cookieOf(await send('POST', '/api/auth/login', { body: LOGIN }), 'sidelink_session') });
  const say = (message: string) => ctx.logs.info('TEST', message);
  const within = (stream: { ended: Promise<string> }) => Promise.race([stream.ended, new Promise((resolve) => setTimeout(() => resolve('still open'), 2000))]);

  it('end in every tab when that session signs out, and in no other', async () => {
    const { page, session } = await signIn();
    const tabs = [await openStream(session), await openStream(session)];
    const other = await openStream(await login());
    say('before');
    await vi.waitFor(() => { for (const stream of [...tabs, other]) expect(stream.text()).toContain('before'); });

    expect((await send('POST', '/api/auth/logout', { headers: page })).status).toBe(200);
    say('after');
    for (const tab of tabs) {
      expect(await within(tab)).toBe('ended');
      expect(tab.text()).not.toContain('after');
    }
    await vi.waitFor(() => expect(other.text()).toContain('after'));
  });

  it('end everywhere with a new password', async () => {
    const { page, session } = await signIn();
    const streams = [await openStream(session), await openStream(await login())];
    expect((await send('POST', '/api/auth/password', { headers: page, body: { currentPassword: LOGIN.password, newPassword: 'another made-up one' } })).status).toBe(200);
    say('after');
    for (const stream of streams) {
      expect(await within(stream)).toBe('ended');
      expect(stream.text()).not.toContain('after');
    }
  });

  it.each([
    ['its session ran out', async () => { ctx.db.prepare('UPDATE sessions SET expires_at = ?').run(new Date(0).toISOString()); }],
    // Another program does this, so nothing tells the server.
    ['the owner used the recovery command', () => recoverDashboardAdmin(ctx.db, LOGIN.username, 'another made-up one')],
  ])('get nothing more once %s', async (_why, end) => {
    const stream = await openStream((await signIn()).session);
    await end();
    say('after');
    expect(await within(stream)).toBe('ended');
    expect(stream.text()).not.toContain('after');
  });

  it('end for the oldest of more than five logins', async () => {
    const oldest = await openStream((await signIn()).session);
    for (let count = 0; count < 5; count += 1) await login();
    expect(await within(oldest)).toBe('ended');
  });
});

describe('the sign-in cookie', () => {
  const secure = (answer: Answer) => /; Secure/i.test(answer.cookies.find((cookie) => cookie.startsWith('sidelink_session=')) ?? '');

  it('works on plain http over the home network, also in production', async () => {
    server.close();
    await start('production');
    expect(secure(await send('POST', '/api/auth/setup', { body: LOGIN }))).toBe(false);
  });

  it('is kept to https when the page came over https', async () => {
    await signIn();
    expect(secure(await send('POST', '/api/auth/login', { body: LOGIN, headers: { 'X-Forwarded-Proto': 'https' } }))).toBe(true);
  });
});

describe('opening an app file from Finder', () => {
  const file = () => {
    const zip = new AdmZip();
    zip.addFile('Payload/Notes.app/Info.plist', Buffer.from(buildPlist({ CFBundleIdentifier: 'com.example.notes', CFBundleName: 'Notes', CFBundleShortVersionString: '1.2', CFBundleVersion: '7' })));
    const filePath = path.join(root, 'Notes from Finder.ipa');
    zip.writeZip(filePath);
    return filePath;
  };
  const open = (filePath: string, token = INTERNAL) => importAppFile({ backendUrl: `http://127.0.0.1:${port}`, token }, filePath);

  it('imports it, because the internal token is the proof the page protection asks for', async () => {
    await signIn();
    expect(await open(file())).toEqual({ imported: true, title: 'App imported', body: 'Notes' });
    expect(ctx.ipas.list()).toHaveLength(1);
  });

  it('says so when it did not work', async () => {
    expect(await open(file())).toEqual({ imported: false, title: 'Import failed', body: expect.stringMatching(/Notes from Finder\.ipa.*Create your SideLink login first/) });
    await signIn();
    const broken = path.join(root, 'broken.ipa');
    fs.writeFileSync(broken, 'not an app');
    expect(await open(broken)).toMatchObject({ imported: false, title: 'Import failed', body: expect.stringMatching(/broken\.ipa/) });
    // The first size that Node cannot read in one piece. The file is empty, so it takes no room.
    const large = path.join(root, 'large.ipa');
    fs.writeFileSync(large, '');
    fs.truncateSync(large, 2 ** 31);
    expect(await open(large)).toMatchObject({ imported: false, body: expect.stringMatching(/This file is too large\. The limit is 2 GB/) });
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    expect(await open(file())).toMatchObject({ imported: false, title: 'Import failed' });
    await start();
  });

  it('is not possible from a page, also with a real session and its page token', async () => {
    const { page, session } = await signIn();
    const upload = path.join(root, 'taken.ipa');
    fs.copyFileSync(file(), upload);
    const bearer = { Authorization: `Bearer ${session.Cookie.split('sidelink_session=')[1]}` };
    for (const headers of [page, { ...page, ...bearer }]) {
      const answer = await send('POST', '/api/ipas/import-path', { headers, body: { path: upload } });
      expect(answer).toMatchObject({ status: 403, body: { error: expect.stringMatching(/desktop app/) } });
    }
    expect(ctx.ipas.list()).toHaveLength(0);
  });

  it('does not let any other token past the page protection', async () => {
    const { session } = await signIn();
    expect(await open(file(), 'e'.repeat(64))).toMatchObject({ imported: false });
    // The proof has to be in the header. Another page can make a browser send cookies.
    expect((await send('POST', '/api/ipas/import-path', { headers: { Cookie: `sidelink_session=${INTERNAL}` }, body: { path: file() } })).status).toBe(403);
    expect((await send('POST', '/api/ipas/import-path', { headers: session, body: { path: file() } })).status).toBe(403);
    expect(ctx.ipas.list()).toHaveLength(0);
  });
});
