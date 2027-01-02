// Asking Apple for the App IDs, through the whole server and the real account
// service. Only Apple is made up: its developer service and its sign-in.
import { createHash } from 'node:crypto';
import plist from 'plist';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const apple = vi.hoisted(() => ({
  /** Every request with the session it came with. */
  asked: [] as string[],
  signIns: 0,
  over: new Set<string>(),
  wantsCode: false,
  refuses: '',
  /** What is in the answer as the teams, which teams it was asked about after that, and what happens while it answers. */
  teams: [] as unknown, about: [] as string[], meanwhile: () => {},
  /** Zero is Apple's yes. */
  result: 0 as unknown,
  /** So often it is too busy to answer. */
  busy: 0,
  hold: null as Promise<void> | null,
}));

// A computer whose identity Apple has taken. tests/apple-account-safety.test.ts is about the others.
vi.mock('../src/server/apple/machine-identity', () => ({
  readMachineIdentity: () => ({ host: 'host', takenAt: 'then' }), hasOnlyOlderIdentity: () => false, identityHeaders: async () => ({}),
}));
vi.mock('../src/server/apple/developer-services', async importOriginal => {
  const real = await importOriginal<typeof import('../src/server/apple/developer-services')>();
  const getHeaders = async (session: { sessionToken: string }) => ({ session: session.sessionToken });
  const send = async (url: string, { session }: { session: string }, body: string) => {
    const what = new URL(url).pathname.split('/').at(-1)!.replace('.action', '');
    apple.asked.push(`${what} with ${session}`);
    const { teamId } = plist.parse(body) as { teamId?: string };
    if (teamId) apple.about.push(teamId);
    apple.meanwhile();
    if (apple.busy > 0) { apple.busy -= 1; return { status: 503, text: '' }; }
    if (apple.over.has(session)) return { status: 401, text: '' };
    if (apple.refuses === what) return { status: 200, text: plist.build({ resultCode: 1234, userString: 'Not now' }) };
    return { status: 200, text: plist.build({
      ...(apple.result === undefined ? {} : { resultCode: apple.result }), ...(apple.teams === undefined ? {} : { teams: apple.teams }),
      appIds: [{ appIdId: 'at-apple', identifier: 'com.at.apple', name: 'At Apple', prefix: 'TEAM', status: 'current' }],
    } as any) };
  };
  return { ...real, AppleDeveloperServicesClient: class extends real.AppleDeveloperServicesClient {
    constructor(session: any, mayAsk: any) { super(session, mayAsk, { retryDelayMs: 0, getHeaders, send } as any); }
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

import { REASONS } from '../src/shared/apple-account-words';
import { startTestServer, type TestServer } from './support/test-server';
import { noteSignIn, saveSession } from './support/sign-ins';
import { signInsWereEarlier } from './support/time';

let sidelink: TestServer;
let accountId: string;
let count = 0;
let rounds = 0;
const told = vi.fn();
beforeAll(async () => {
  sidelink = await startTestServer();
  sidelink.ctx.appleAccounts.onChange(told);
});
afterAll(() => { sidelink.close(); });

const HOUR = 3_600_000;
const markOf = (appleId: string) => createHash('sha256').update(`apple account ${appleId}`).digest('hex');
/** A new account each time, because the service remembers sessions. `hours` is how long ago it signed in. */
function signedIn(hours: number | null) {
  const { db, appleAccounts, encryption } = sidelink.ctx;
  for (const account of appleAccounts.list()) appleAccounts.remove(account.id);
  accountId = db.upsertAppleAccount({ appleId: `owner-${++count}@example.com`, teamId: 'TEAM', teamName: 'Personal', accountType: 'free', status: 'active', passwordEncrypted: encryption.encrypt('password'), cookiesJson: '[]', sessionId: null });
  if (hours !== null) saveSession(db, accountId, { cookiesJson: '["myacinfo=saved"]', sessionId: 'id' });
  db.prepare('UPDATE apple_accounts SET last_auth_at = ? WHERE id = ?').run(new Date(Date.now() - (hours ?? 0) * HOUR).toISOString(), accountId);
  // The guard keeps its own count, under a mark of the address.
  if (hours !== null) {
    noteSignIn(db, markOf(account().appleId), { outcome: 'saved' });
    signInsWereEarlier(db, hours * 60);
  }
  db.saveAppId({ id: `kept-${count}`, accountId, teamId: 'TEAM', portalAppIdId: 'kept', bundleId: 'com.kept', name: 'Kept', originalBundleId: 'com.kept', createdAt: new Date().toISOString(), madeAt: null } as any);
  told.mockClear();
}
const team = (teamId: string) => ({ teamId, name: 'Personal', type: 'Individual', memberships: [] });
beforeEach(() => {
  Object.assign(apple, { asked: [], signIns: 0, over: new Set(), wantsCode: false, refuses: '', hold: null, teams: [team('TEAM')], about: [], meanwhile: () => {}, busy: 0, result: 0 });
});

afterEach(() => { vi.useRealTimers(); });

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
    expect([account().status, sidelink.ctx.appleAccounts.get(accountId)!.status]).toEqual(['unauthenticated', 'requires_2fa']);

    // Somebody is asked for a code now. Opening a tab says nothing about that and asks for no other.
    sidelink.ctx.db.updateAppleAccountStatus(accountId, 'active');
    told.mockClear();
    expect((await opensInstalled()).problem).toBe(NOT_SIGNED_IN);
    expect(account().status).toBe('active');
    expect(told).not.toHaveBeenCalled();
    expect(apple.signIns).toBe(1);
  });
});

/** A part that SideLink uses is not what it should be. Nobody knows whether Apple ever sends this. */
const ODD: Array<[string, unknown]> = [
  ['a name that is none', [{ ...team('TEAM'), name: {} }]], ['a kind that is none', [{ ...team('TEAM'), type: 1 }]],
  ['memberships that are no list', [{ ...team('TEAM'), memberships: {} }]], ['the same under their other name', [{ teamId: 'TEAM', name: 'Personal', type: 'Individual', teamMemberships: {} }]],
  ['a number of spaces', [team('   ')]], ['a list for a membership', [{ ...team('ANOTHER'), memberships: [['free']] }]], ['the same under the other name', [{ teamId: 'ANOTHER', name: 'Personal', type: 'Individual', teamMemberships: [[]] }]],
  ['a membership that is none', [{ ...team('TEAM'), memberships: ['free'] }]], ['a membership whose name is none', [{ ...team('TEAM'), memberships: [{ name: {} }] }]],
];

describe('Check with Apple', () => {
  it.each([['is over', 24], ['was never saved', null]])('signs in again once when the session %s', async (_name, hours) => {
    signedIn(hours);
    apple.over.add('saved');
    expect(names(await presses())).toEqual(['At Apple', 'Kept']);
    expect(apple.signIns).toBe(1);
    expect(apple.asked.at(-1)).toBe('listAppIds with new-1');
    // And from then on the tab has a session to use.
    expect(names(await opensInstalled())).toEqual(['At Apple', 'Kept']);
    expect(apple.signIns).toBe(1);
  });

  it('does not sign in a second time within a day, and says so beside the saved list', async () => {
    signedIn(23);
    apple.over.add('saved');
    expect(await presses()).toMatchObject({ ok: true, data: [{ name: 'Kept' }], problem: NOT_SIGNED_IN });
    expect(apple.signIns).toBe(0);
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

  // After a week SideLink asks for the teams first.
  const WEEKS = 30 * 24;
  it('goes by the team Apple lists now, and not by the one before that', async () => {
    signedIn(WEEKS);
    apple.teams = [team('NEW')];
    const answer = await presses();
    expect([apple.about, answer.problem, answer.data]).toEqual([['NEW'], undefined, [expect.objectContaining({ name: 'At Apple', teamId: 'NEW' })]]);
  });

  it('asks nothing more when Apple lists no team', async () => {
    signedIn(WEEKS);
    apple.teams = [];
    expect([(await presses()).problem, apple.about, sidelink.ctx.appleAccounts.get(accountId)!.statusReason]).toEqual(['Apple shows no team for this Apple Account, so SideLink cannot sign apps with it.', [], 'APPLE_NO_TEAM']);
  });

  it.each([['while it asks for the teams', WEEKS, 0, []], ['before it asks once more', 1, 1, ['TEAM']]])('asks nothing more about an account that somebody removed in the middle, and says so: %s', async (_when, hours, busy, about) => {
    signedIn(hours);
    apple.busy = busy;
    apple.meanwhile = () => { apple.meanwhile = () => {}; sidelink.ctx.appleAccounts.remove(accountId); };
    expect(await presses()).toMatchObject({ data: [], problem: 'This Apple Account is no longer in SideLink.' });
    expect(apple.about).toEqual(about);
  });

  it.each([['nothing', undefined], ['a word', 'TEAM'], ['one without its number', [team('TEAM'), { name: 'Personal' }]], ['one with an empty number', [team('')]], ...ODD])('takes %s in place of the teams for no answer, and the account stays as it is', async (_what, teams) => {
    signedIn(WEEKS);
    apple.teams = teams;
    const before = account();
    expect([(await presses()).problem, apple.about, account()]).toEqual(['Your computer could not reach Apple. Try again.', [], before]);
  });

  it.each([['a clear answer', [team('TEAM')]], ['none', 'TEAM'], ...ODD])('and somebody who signs in keeps the team they have and the new session, with %s', async (what, teams) => {
    signedIn(24);
    apple.teams = teams;
    const before = account();
    sidelink.ctx.db.updateAppleAccountStatus(accountId, 'unauthenticated', 'APPLE_SESSION_ENDED');
    await sidelink.ctx.appleAccounts.reauthenticate(accountId);
    // The clear one names no membership, so nobody knows whether it is free.
    expect(account()).toMatchObject({ teamId: 'TEAM', teamName: before.teamName, accountType: what === 'a clear answer' ? 'unknown' : before.accountType, status: 'active', cookiesJson: '["myacinfo=new-1"]' });
  });

  it.each(['', ' ', 'unavailable', true, 0.5])('and also when nobody can read the result beside the list: %j', async (result) => {
    for (const teams of [[], [team('ANOTHER')]]) {
      signedIn(24);
      Object.assign(apple, { result, teams });
      sidelink.ctx.db.updateAppleAccountStatus(accountId, 'unauthenticated', 'APPLE_SESSION_ENDED');
      await sidelink.ctx.appleAccounts.reauthenticate(accountId);
      expect(account()).toMatchObject({ teamId: 'TEAM', status: 'active' });
    }
  });

  it('but a result that is written as text is one, and a list without any is an answer', async () => {
    for (const result of ['0', undefined]) {
      signedIn(24);
      Object.assign(apple, { result, teams: [team('ANOTHER')] });
      await sidelink.ctx.appleAccounts.reauthenticate(accountId);
      expect(account()).toMatchObject({ teamId: 'ANOTHER', status: 'active' });
    }
  });

  it.each(ODD)('and a new account is not added with %s, and its owner hears why', async (_what, teams) => {
    apple.teams = teams;
    const { page, phone, request, ctx } = sidelink;
    // Each of these two may press five times, and then once more every twelve seconds.
    vi.useFakeTimers({ now: Date.now() + ++rounds * 60_000, toFake: ['Date'] });
    const appleId = 'somebody.new@example.com';
    // The address has room for two passwords in an hour.
    ctx.db.prepare('DELETE FROM apple_sign_ins').run();
    const [onPage, onPhone] = [await request.post('/api/apple/signin').set(page).send({ appleId, password: 'x' }), await request.post('/api/helper/apple/signin').set(phone).send({ appleId, password: 'x' })];
    expect([onPage.body.error, onPhone.body]).toEqual([
      'Apple took the sign-in, but SideLink could not read which Apple team belongs to this account, so it is not added. Try again in a few minutes.',
      { ok: false, code: 'APPLE_TEAM_NOT_READ', error: 'Apple took the sign-in, but your computer could not read which Apple team belongs to this account, so it is not added. Try again in a few minutes.' },
    ]);
    expect(ctx.appleAccounts.list().some((one) => one.appleId === appleId)).toBe(false);
  });

  it.each([
    ['only its number', { teamId: 'TEAM' }, { teamName: 'Kept', accountType: 'unknown' }],
    ['a free membership under its other name', { teamId: 'TEAM', name: 'New', type: 'Individual', teamMemberships: [{ name: 'Xcode Free Provisioning Program' }] }, { teamName: 'New', accountType: 'free' }],
    ['a paid one', { teamId: 'TEAM', name: 'New', type: 'Individual', memberships: [{ membershipType: 'Apple Developer Program' }] }, { teamName: 'New', accountType: 'paid' }],
  ])('but a team with %s is a clear answer', async (_what, teams, saved) => {
    signedIn(24);
    sidelink.ctx.db.updateAppleAccountTeam(accountId, { teamId: 'TEAM', teamName: 'Kept', accountType: 'free' });
    apple.teams = [teams];
    await sidelink.ctx.appleAccounts.reauthenticate(accountId);
    expect(account()).toMatchObject({ teamId: 'TEAM', status: 'active', ...saved });
  });

  it('deletes nothing for a team the account no longer uses', async () => {
    signedIn(WEEKS);
    apple.teams = [team('NEW')];
    const answer = await sidelink.request.delete(`/api/helper/app-ids/kept-${count}`).set(sidelink.phone);
    expect([answer.body.code, apple.about, sidelink.ctx.db.listAppIds(accountId, 'TEAM').length]).toEqual(['APP_ID_NOT_DELETED', [], 1]);
  });

  it('and so does deleting one', async () => {
    signedIn(24);
    Object.assign(apple, { wantsCode: true, over: new Set(['saved']) });
    const answer = await sidelink.request.delete(`/api/helper/app-ids/kept-${count}`).set(sidelink.phone);
    expect(answer).toMatchObject({ status: 502, body: { ok: false, code: 'APP_ID_NOT_DELETED', error: `Apple did not delete this App ID, so it is still here. ${WANTS_CODE}` } });
  });

  // Only what the account remembers is left by then, and no error says more.
  it.each(Object.keys(REASONS))('and names the reason the account remembers: %s', async (reason) => {
    signedIn(24);
    sidelink.ctx.db.updateAppleAccountStatus(accountId, 'unauthenticated', reason);
    if (reason === 'APPLE_AUTH_ACCOUNT_LOCKED') noteSignIn(sidelink.ctx.db, markOf(account().appleId), { outcome: 'locked' });
    if (reason === 'APPLE_END_UNKNOWN') noteSignIn(sidelink.ctx.db, markOf(account().appleId));
    const { body } = await sidelink.request.delete(`/api/helper/app-ids/kept-${count}`).set(sidelink.phone);
    // The phone sends people to the computer only for what was typed there.
    expect(/Signing in to Apple did not work/.test(body.error)).toBe(['APPLE_AUTH_INVALID_CREDENTIALS', 'APPLE_AUTH_ACCOUNT_NOT_FOUND'].includes(reason));
    expect(apple.signIns).toBe(0);
  });
});
