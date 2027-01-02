// Asking Apple for the App IDs, through the whole server and the real account
// service. Only Apple is made up: its developer service and its sign-in.
import plist from 'plist';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const apple = vi.hoisted(() => ({
  /** Every request with the session it came with. */
  asked: [] as string[],
  signIns: 0,
  over: new Set<string>(),
  wantsCode: false,
  refuses: '',
  hold: null as Promise<void> | null,
}));

vi.mock('../src/server/apple/anisette', () => ({ getAnisetteData: async () => ({}) }));
vi.mock('../src/server/apple/developer-services', async importOriginal => {
  const real = await importOriginal<typeof import('../src/server/apple/developer-services')>();
  const send = async (url: string, session: { sessionToken: string }) => {
    const what = new URL(url).pathname.split('/').at(-1)!.replace('.action', '');
    apple.asked.push(`${what} with ${session.sessionToken}`);
    if (apple.over.has(session.sessionToken)) return { status: 401, text: '' };
    if (apple.refuses === what) return { status: 200, text: plist.build({ resultCode: 1234, userString: 'Not now' }) };
    return { status: 200, text: plist.build({
      resultCode: 0, teams: [{ teamId: 'TEAM', name: 'Personal', type: 'Individual', memberships: [] }],
      appIds: [{ appIdId: 'at-apple', identifier: 'com.at.apple', name: 'At Apple', prefix: 'TEAM', status: 'current' }],
    }) };
  };
  return { ...real, AppleDeveloperServicesClient: class extends real.AppleDeveloperServicesClient {
    constructor(session: any) { super(session, { retryDelayMs: 0, send } as any); }
  } };
});
// Stands in for the Python program that signs in to Apple.
vi.mock('node:child_process', async importOriginal => {
  const real = await importOriginal<typeof import('node:child_process')>();
  const { EventEmitter } = await import('node:events');
  const answer = ({ command }: { command: string }) => {
    if (command === 'auth') return { error: false, adsid: 'adsid', idms_token: 'idms', sk: 'sk', c: 'c', auth_type: apple.wantsCode ? 'trustedDeviceSecondaryAuth' : '', trusted_phone_numbers: [] };
    if (command === 'app_tokens') return { error: false, token: `new-${apple.signIns}` };
    return { error: false, triggered: true, sent: true };
  };
  return { ...real, spawn: (command: string, args: string[], options: any) => {
    if (!args.some(arg => String(arg).endsWith('gsa-auth-helper.py'))) return real.spawn(command, args, options);
    const child: any = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => {} });
    child.stdin = Object.assign(new EventEmitter(), { end: (input: string) => setImmediate(async () => {
      const request = JSON.parse(input);
      if (request.command === 'auth') { apple.signIns += 1; await apple.hold; }
      child.stdout.emit('data', Buffer.from(JSON.stringify(answer(request))));
      child.emit('close', 0);
    }) });
    return child;
  } };
});

import { startTestServer, type TestServer } from './support/test-server';

let sidelink: TestServer;
let accountId: string;
let count = 0;
const told = vi.fn();
beforeAll(async () => {
  sidelink = await startTestServer();
  sidelink.ctx.appleAccounts.onChange(told);
});
afterAll(() => { sidelink.close(); });

const HOUR = 3_600_000;
/** A new account each time, because the service remembers sessions. `hours` is how long ago it signed in. */
function signedIn(hours: number | null) {
  const { db, appleAccounts, encryption } = sidelink.ctx;
  for (const account of appleAccounts.list()) appleAccounts.remove(account.id);
  accountId = db.upsertAppleAccount({ appleId: `owner-${++count}@example.com`, teamId: 'TEAM', teamName: 'Personal', accountType: 'free', status: 'active', passwordEncrypted: encryption.encrypt('password'), cookiesJson: '[]', sessionId: null });
  if (hours !== null) db.updateAppleAccountSession(accountId, { cookiesJson: '["myacinfo=saved"]', sessionId: 'id' });
  db.prepare('UPDATE apple_accounts SET last_auth_at = ? WHERE id = ?').run(new Date(Date.now() - (hours ?? 0) * HOUR).toISOString(), accountId);
  db.saveAppId({ id: `kept-${count}`, accountId, teamId: 'TEAM', portalAppIdId: 'kept', bundleId: 'com.kept', name: 'Kept', originalBundleId: 'com.kept', createdAt: new Date().toISOString(), madeAt: null } as any);
  told.mockClear();
}
beforeEach(() => {
  Object.assign(apple, { asked: [], signIns: 0, over: new Set(), wantsCode: false, refuses: '', hold: null });
});

const account = () => sidelink.ctx.db.getAppleAccount(accountId)!;
/** What the public phone app sends each time its tab Installed opens. */
const opensInstalled = async () => (await sidelink.request.get('/api/helper/app-ids?sync=true').set(sidelink.phone)).body;
const presses = async () => (await sidelink.request.get('/api/helper/app-ids?sync=true&signIn=true').set(sidelink.phone)).body;
const names = (body: { data: Array<{ name: string }> }) => body.data.map(entry => entry.name).sort();

const NOT_SIGNED_IN = 'Your computer is not signed in to Apple. Open Settings and sign in to your Apple Account there.';
const WANTS_CODE = 'Apple wants a code. Open Settings, sign in to your Apple Account there and enter it.';

describe('what loads by itself', () => {
  it.each([['a minute', 1 / 60], ['a day', 24], ['a month', 720]])('uses the session that is there, %s old', async (_name, hours) => {
    signedIn(hours);
    const body = await opensInstalled();
    expect(names(body)).toEqual(['At Apple', 'Kept']);
    expect(body).not.toHaveProperty('problem');
    expect(apple.asked).toEqual(['listAppIds with saved']);
    expect(apple.signIns).toBe(0);
  });

  it.each([
    ['is over', () => { signedIn(24); apple.over.add('saved'); }, ['listAppIds with saved']],
    ['is over sooner than usual', () => { signedIn(1); apple.over.add('saved'); }, ['listAppIds with saved']],
    ['was never saved', () => signedIn(null), []],
  ])('does not sign in when the session %s, and changes nothing', async (_name, prepare, asked) => {
    prepare();
    apple.wantsCode = true;
    const before = account();
    for (let time = 0; time < 3; time++) expect(await opensInstalled()).toMatchObject({ ok: true, data: [{ name: 'Kept' }], problem: NOT_SIGNED_IN });
    expect(apple.signIns).toBe(0);
    expect(apple.asked).toEqual([...asked, ...asked, ...asked]);
    expect(account()).toEqual(before);
    expect(told).not.toHaveBeenCalled();
  });

  it('does not wait for a sign-in that is going on, and does not get its code request', async () => {
    signedIn(24);
    Object.assign(apple, { wantsCode: true, over: new Set(['saved']) });
    let go = () => {};
    apple.hold = new Promise(resolve => { go = resolve; });
    const pressed = presses();
    await vi.waitFor(() => expect(apple.signIns).toBe(1));
    expect((await opensInstalled()).problem).toBe(NOT_SIGNED_IN);
    go();
    expect((await pressed).problem).toBe(WANTS_CODE);
    expect(account().status).toBe('requires_2fa');

    // Somebody is asked for a code now. Opening a tab says nothing about that and asks for no other.
    sidelink.ctx.db.updateAppleAccountStatus(accountId, 'active');
    told.mockClear();
    expect((await opensInstalled()).problem).toBe(NOT_SIGNED_IN);
    expect(account().status).toBe('active');
    expect(told).not.toHaveBeenCalled();
    expect(apple.signIns).toBe(1);
  });
});

describe('Check with Apple', () => {
  it.each([['is over', 24], ['is over sooner than usual', 1], ['was never saved', null]])('signs in again once when the session %s', async (_name, hours) => {
    signedIn(hours);
    apple.over.add('saved');
    expect(names(await presses())).toEqual(['At Apple', 'Kept']);
    expect(apple.signIns).toBe(1);
    expect(apple.asked.at(-1)).toBe('listAppIds with new-1');
    // And from then on the tab has a session to use.
    expect(names(await opensInstalled())).toEqual(['At Apple', 'Kept']);
    expect(apple.signIns).toBe(1);
  });

  it.each([
    ['Apple wants a code', () => { apple.over.add('saved'); apple.wantsCode = true; }, WANTS_CODE],
    ['Apple refuses', () => { apple.refuses = 'listAppIds'; }, 'Apple did not accept this. Try again later.'],
    ['nobody is signed in', () => { sidelink.ctx.db.updateAppleAccountStatus(accountId, 'session_expired'); }, NOT_SIGNED_IN],
  ])('says on the phone what to do there when %s, beside the saved list', async (_name, prepare, problem) => {
    signedIn(24);
    prepare();
    expect(await presses()).toMatchObject({ ok: true, data: [{ name: 'Kept' }], problem });
  });

  it('and so does deleting one', async () => {
    signedIn(24);
    Object.assign(apple, { wantsCode: true, over: new Set(['saved']) });
    const answer = await sidelink.request.delete(`/api/helper/app-ids/kept-${count}`).set(sidelink.phone);
    expect(answer).toMatchObject({ status: 502, body: { ok: false, code: 'APP_ID_NOT_DELETED', error: `Apple did not delete this App ID, so it is still here. ${WANTS_CODE}` } });
  });
});
