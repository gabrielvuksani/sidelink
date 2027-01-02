// Every place that sends something to Apple for a sign-in, against everything that can happen around it. The fakes
// stand where SideLink ends, so all that goes out is seen. What goes out past the guard fails here, and a new place
// that sends has to come into this table: the types, the scan at the end and the list of commands see to that.
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const world = vi.hoisted(() => ({
  /** What went out, in order. */
  sent: [] as Array<{ what: string; to?: string }>,
  pastTheGuard: [] as string[],
  /** Set while the guard sends something. */
  atTheGuard: null as unknown as { getStore(): { isIt: boolean } | undefined },
  /** What happens once the one that is looked at is out, and what Apple then says to it. */
  meanwhile: null as null | (() => void), answer: null as any,
  /** Ends whatever waits for an answer that never comes. */
  cutPower: () => {},
  wantsCode: '' as '' | 'trustedDeviceSecondaryAuth' | 'secondaryAuth', asksAgain: false, refusesIdentity: false, hasEndedSession: false,
}));
const goesOut = vi.hoisted(() => (what: string, usual: () => any, to?: string): any => {
  const errand = world.atTheGuard.getStore();
  world.sent.push({ what, to });
  if (!errand) world.pastTheGuard.push(what);
  if (!errand?.isIt) return usual();
  world.meanwhile?.();
  return world.answer ?? usual();
});
const never = vi.hoisted(() => () => new Promise<never>((_, reject) => { world.cutPower = () => reject(new Error('no power')); }));

vi.mock('../src/server/apple/mac-library', () => ({ getMacLibrary: async () => '/the/library' }));
vi.mock('../src/server/apple/identity-connection', async (original) => {
  const real = await original<typeof import('../src/server/apple/identity-connection')>();
  const usual: Record<string, object> = {
    lookup: { urls: { midStartProvisioning: 'https://gsa.apple.com/start', midFinishProvisioning: 'https://gsa.apple.com/finish' } },
    start: { Response: { spim: 'from Apple' } }, finish: { Response: { ptm: 'token', tk: 'trust' } },
  };
  return { ...real, askForIdentity: async (url: string) => {
    const step = url.split('/').pop()!;
    const said = goesOut(`identity ${step}`, () => usual[step]);
    if (said === 'nothing') return never();
    if (said.error) throw new real.AppleRefusal(said.error_code, 'No.');
    return said;
  } };
});
// The program with Apple's library sends nothing itself.
vi.mock('../src/server/utils/command', async (original) => {
  const real = await original<typeof import('../src/server/utils/command')>();
  return { ...real, runCommand: async (command: string, options: any) => {
    const question = typeof options?.input === 'string' && options.input.startsWith('{"do"') ? JSON.parse(options.input) : null;
    if (!question) return real.runCommand(command, options);
    const say = (answer: object, exitCode = 0) => ({ exitCode, stdout: JSON.stringify(answer), stderr: '', timedOut: false, durationMs: 1 });
    if (question.do === 'password') return say({ password: 'of this minute', machine: 'machine' });
    return await options.answer('{"for_apple":"x"}').then(() => say({ identity: 'aWRlbnRpdHk=' }), () => say({ error: 'SideLink ended' }, 1));
  } };
});
vi.mock('node:child_process', async (original) => {
  const real = await original<typeof import('node:child_process')>();
  const { EventEmitter } = await import('node:events');
  const usual = ({ command, username }: any) => {
    if (command === 'auth' && username.startsWith('nobody')) return { error: true, error_code: -20970, error_message: 'nobody', step: 'init' };
    if (command === 'auth' && world.refusesIdentity) return { error: true, error_code: -29004, error_message: 'No.', step: 'init' };
    if (command === 'auth') return { error: false, adsid: 'adsid', idms_token: 'idms', sk: 'sk', c: 'c', auth_type: world.wantsCode, trusted_phone_numbers: [{ id: 1, numberWithDialCode: '+1 ••• 12' }] };
    if (command === '2fa_validate' && !world.asksAgain) world.wantsCode = '';
    return command === 'app_tokens' ? { error: false, token: 'token' } : { error: false, triggered: true, sent: true, validated: true };
  };
  return { ...real, spawn: (program: string, args: string[], options: any) => {
    if (!args.some((arg) => String(arg).endsWith('gsa-auth-helper.py'))) return real.spawn(program, args, options);
    const child: any = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => {} });
    child.stdin = { on: () => {}, end: (input: string) => {
      const request = JSON.parse(input);
      const said = goesOut(request.command === '2fa_validate' && request.phone_id !== undefined ? 'sms_validate' : request.command, () => usual(request), request.username);
      if (said === 'nothing') return void never().catch(() => child.emit('close', null));
      setImmediate(() => { child.stdout.emit('data', Buffer.from(JSON.stringify(said))); child.emit('close', 0); });
    } };
    return child;
  } };
});

import { APPLE_CLIENT } from '../src/server/apple/apple-client';
import { savedAppleIdKey } from '../src/server/apple/code-request';
import { SignInGuard, type Errand } from '../src/server/apple/sign-in-guard';
import { AppleAccountService } from '../src/server/services/apple-account-service';
import { LogService } from '../src/server/services/log-service';
import { Database } from '../src/server/state/database';
import { describeError } from '../src/server/utils/errors';
import { createEncryptionProvider } from './support/encryption';
import { noteSignIn, saveSession } from './support/sign-ins';
import { setClock } from './support/time';

/** Apple's service for developers, below its client, so whatever that asks again is seen too. Only the teams go through the guard. */
async function developers(url: string): Promise<Response> {
  if (!url.includes('/listTeams.')) {
    world.sent.push({ what: 'something else' });
    return Response.json({ resultCode: 0 });
  }
  const said = goesOut('teams', () => ({ teams: [{ teamId: 'TEAM', name: 'Team', type: 'Individual', memberships: [] }] }));
  if (said === 'nothing') return never();
  if (world.hasEndedSession) { world.hasEndedSession = false; return new Response('', { status: 401 }); }
  if (!said.error) return Response.json(said);
  return new Response(said.breaksOff ? new ReadableStream({ pull: (rest) => rest.error(new Error('the connection is gone')) }) : '', { status: said.error_code });
}
const wait = setTimeout;
/** The client waits this long before it asks again. */
const noWait = (then: () => void, ms?: number) => wait(then, ms === 1000 || ms === 2000 ? 0 : ms);

const atTheGuard = new AsyncLocalStorage<{ isIt: boolean }>();
world.atTheGuard = atTheGuard;
/** The one errand that is looked at, and what happens right before the guard decides about it. */
let target: { kind: Errand['kind']; skip: number; before: () => void } | null = null;
const pass = SignInGuard.prototype.pass;
SignInGuard.prototype.pass = function (this: SignInGuard, errand, send) {
  const isIt = target?.kind === errand.kind && target.skip-- === 0;
  if (isIt) { world.sent = []; target!.before(); target = null; }
  return pass.call(this, errand, () => atTheGuard.run({ isIt }, send)) as never;
};

const SAM = 'sam@example.com';
const B = 'somebody-else@example.com';
const MINUTE = 60_000;
const encryption = createEncryptionProvider('a made-up secret');
let db: Database;
let accounts: AppleAccountService;
let root: string;
let id: string;
function start(): void {
  db = new Database(path.join(root, 'sidelink.sqlite'), encryption);
  accounts = new AppleAccountService(db, new LogService(db), encryption);
}
/** The computer loses power: nothing more is written, and what is on its way never comes back. */
function restart(): void {
  db.close();
  world.cutPower();
  start();
}
const setDisk = (isFull: boolean) => { (db as any).db.pragma(`query_only = ${isFull ? 1 : 0}`); };
const later = (minutes: number) => vi.setSystemTime(Date.now() + minutes * MINUTE);
const add = (appleId = SAM) => db.upsertAppleAccount({ appleId, teamId: 'TEAM', teamName: 'Team', accountType: 'free', status: 'active', passwordEncrypted: encryption.encrypt('password'), cookiesJson: '[]', sessionId: null });
const identity = (takenAt: string | null) => fs.writeFileSync(path.join(root, 'apple-identity.json'), JSON.stringify({ host: Buffer.alloc(16, 1).toString('base64'), identity: 'aWRlbnRpdHk=', routing: '1', client: APPLE_CLIENT, madeAt: takenAt ?? '2027-01-01', takenAt }));
beforeEach(() => vi.useFakeTimers({ now: new Date('2027-01-05T10:00:00'), toFake: ['Date'] }));
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

/** Each look begins with a new SideLink, where Sam is signed in. */
async function fresh<T>(work: () => Promise<T>): Promise<T> {
  Object.assign(world, { sent: [], pastTheGuard: [], meanwhile: null, answer: null, cutPower: () => {}, wantsCode: '', asksAgain: false, refusesIdentity: false, hasEndedSession: false });
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-everything-'));
  vi.stubEnv('SIDELINK_DATA_DIR', root);
  vi.stubGlobal('fetch', developers);
  vi.stubGlobal('setTimeout', noWait);
  start();
  identity('2027-01-01');
  id = add();
  try {
    return await work();
  } finally {
    setDisk(false);
    for (const account of db.listAppleAccounts()) accounts.remove(account.id);
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
    expect(world.pastTheGuard).toEqual([]);
    expect(target, 'the errand never came').toBeNull();
  }
}

interface Place {
  name: string;
  /** What it is at the lowest layer. */
  what: string;
  /** How many of its kind come first. */
  skip?: number;
  before?: () => unknown;
  run: () => Promise<unknown>;
  /** Where something else than usual has to go out. */
  but?: Partial<Record<keyof typeof USUAL, unknown>>;
}
const signIn = (appleId = SAM, password = 'password', lock: number | null = null) => accounts.signIn(appleId, password, lock);
const code = () => accounts.submit2FA({ appleId: SAM, password: 'password', code: '123456' });
/** Nothing is open then, and the account says so. */
const OF_A_DELIVERY = { 'the computer sleeps while Apple answers': [1, 'APPLE_NO_SESSION', null], 'a pause for somebody else while Apple answers': [1, 'APPLE_2FA_REQUIRED', null] };
/** What somebody presses for a code that is open. */
const ABOUT_A_CODE = { 'Apple asks for another code before its turn': [3, 'APPLE_2FA_ASKED_AGAIN'] };
/** It went out in time, so the code stays open for everybody until the sign-in after it has ended. */
const IN_TIME = (rest: number) => ({ 'the computer sleeps while Apple answers': [rest, 'done', null] });
const waitsForCode = async () => { world.wantsCode = 'trustedDeviceSecondaryAuth'; await signIn().catch(() => {}); };
const waitsForSms = async () => { world.wantsCode = 'secondaryAuth'; await signIn().catch(() => {}); };
const oldSession = () => { saveSession(db, id, { cookiesJson: '["myacinfo=old"]', sessionId: 'old' }); later(8 * 24 * 60); };

/** What goes out after each of these. Apple is asked nothing more about an account that is gone, locked or has to wait. */
const USUAL = {
  removed: 0, 'removed and added again': 0, locked: 0, 'a pause for somebody else': 0, 'a full disk': 0,
  /** With the one that is out already, and what whoever pressed hears. */
  'removed while Apple answers': [1, 'APPLE_ACCOUNT_NOT_FOUND'],
  /** A code that is on its way for so long has ended, and nobody may wait for it. Nor for one that nobody can enter before the pause is over. */
  'the computer sleeps while Apple answers': null, 'a pause for somebody else while Apple answers': null,
  /** Somebody enters the right code, and Apple asks that sign-in for another one. Only these three go out, and nothing for a press that waited. */
  'Apple asks for another code before its turn': null,
  /** Only the client for developers asks again by itself. What these say in the program and to the identity is in their own tests. */
  'removed before it is asked again': null, 'locked before it is asked again': null, 'Apple wants a pause, and its answer breaks off': null,
  'Apple says locked': 0, 'Apple says locked, and the disk is full': 0,
  /** Passwords of somebody else 59 and 61 minutes after Apple wanted a pause. */
  'Apple wants a pause': [0, 1], 'and the clock goes forward': [0, 1], 'and the clock goes back': [0, 1],
  /** Passwords: of Sam at once, of somebody else after 59 minutes, of Sam after 61 without and then with their word, of somebody else. */
  'cut off': [0, 0, 0, 1, 1], 'cut off, and the lock was not written': [0, 0, 0, 1, 1],
};
/** Apple has let Sam in. Somebody else's pause and a full disk do not take that away. */
const LET_IN = (rest: number) => ({ 'a pause for somebody else': rest, 'a full disk': rest });
/** It is about this computer. A lock of Sam's says nothing about it, and nothing has to be confirmed for it. */
const OF_THE_COMPUTER = (rest: number, whenFull: number) => ({ locked: rest, 'a full disk': whenFull, 'Apple says locked': null, 'Apple says locked, and the disk is full': null, 'cut off': [0, 0, 1, 1, 1], 'cut off, and the lock was not written': null });
/** Another service of Apple, which locks nobody and has its own pause. What it is asked costs nobody anything. */
const OF_THE_DEVELOPERS = (passwords: number) => ({ 'removed before it is asked again': 1, 'locked before it is asked again': 1, 'Apple wants a pause, and its answer breaks off': 1, 'Apple says locked': null, 'Apple says locked, and the disk is full': null, 'Apple wants a pause': [1, 1], 'and the clock goes forward': [1, 1], 'and the clock goes back': [1, 1], 'cut off': [1, 1, passwords, passwords, 1], 'cut off, and the lock was not written': null });

/** A new kind of errand does not compile before it has a place here. */
const PLACES: Record<Errand['kind'], Place[]> = {
  password: [
    { name: 'a password somebody types', what: 'auth', run: () => signIn() },
    { name: 'the saved one, when somebody presses', what: 'auth', run: () => accounts.reauthenticate(id) },
    { name: 'the saved one, for a renewal', what: 'auth', run: () => accounts.refreshAuth(id) },
    { name: 'the saved one, when Apple has ended the session', what: 'auth', before: oldSession, run: () => { world.hasEndedSession = true; return accounts.refreshAuth(id); } },
    { name: 'the one after a code', what: 'auth', before: waitsForCode, run: code, but: IN_TIME(3) },
  ],
  code: [
    { name: 'the first code, to the devices', what: '2fa_trigger', before: () => { world.wantsCode = 'trustedDeviceSecondaryAuth'; }, run: () => signIn(), but: OF_A_DELIVERY },
    { name: 'the first code, by SMS', what: 'sms_2fa', before: () => { world.wantsCode = 'secondaryAuth'; }, run: () => signIn(), but: OF_A_DELIVERY },
    { name: 'another code', what: '2fa_trigger', before: waitsForCode, run: () => accounts.resendCode(SAM), but: { ...OF_A_DELIVERY, ...ABOUT_A_CODE } },
    { name: 'an SMS instead', what: 'sms_2fa', before: waitsForCode, run: () => accounts.requestSMS(SAM, 1), but: { ...OF_A_DELIVERY, ...ABOUT_A_CODE } },
    { name: 'the check of a code', what: '2fa_validate', before: waitsForCode, run: code, but: { ...IN_TIME(4), ...ABOUT_A_CODE } },
    { name: 'the check of a code from an SMS', what: 'sms_validate', before: waitsForSms, run: code, but: { ...IN_TIME(4), ...ABOUT_A_CODE } },
  ],
  token: [
    { name: 'the token', what: 'app_tokens', run: () => signIn(), but: LET_IN(2) },
    { name: 'the token after a code', what: 'app_tokens', before: waitsForCode, run: code, but: { ...LET_IN(2), ...IN_TIME(2) } },
  ],
  teams: [
    { name: 'the teams after a sign-in', what: 'teams', run: () => signIn(), but: { ...LET_IN(1), ...OF_THE_DEVELOPERS(1) } },
    { name: 'the teams of a saved session', what: 'teams', before: oldSession, run: () => accounts.refreshAuth(id), but: { ...LET_IN(1), ...OF_THE_DEVELOPERS(1) } },
    { name: 'the teams, before something else is asked', what: 'teams', before: oldSession, run: () => accounts.withDevClient(id, (client) => client.listAppIds('TEAM')), but: { ...OF_THE_DEVELOPERS(1), 'a pause for somebody else': 2, /* The team is saved first. */ 'a full disk': 1 } },
  ],
  question: [
    { name: 'the question whether Apple takes this computer', what: 'auth', before: () => identity(null), run: () => signIn(), but: OF_THE_COMPUTER(1, 0) },
    { name: 'the question after a refusal', what: 'auth', before: () => { world.refusesIdentity = true; }, run: () => signIn(), but: { ...OF_THE_COMPUTER(1, 0), /* That is why it asks. */ 'removed while Apple answers': [1, 'APPLE_REFUSES_IDENTITY'] } },
  ],
  identity: ['lookup', 'start', 'finish'].map((step, skip) => ({
    name: `a new identity, ${step}`, what: `identity ${step}`, skip, before: () => fs.rmSync(path.join(root, 'apple-identity.json')), run: () => signIn(),
    // The whole of it is counted at the first step, and then comes the question.
    but: OF_THE_COMPUTER(4 - skip, skip === 0 ? 0 : 3 - skip),
  })),
};
const LOCKED = { error: true, error_code: -20209, error_message: 'locked', step: 'init' };
const PAUSE = { error: true, error_code: 429, error_message: 'too many', step: 'init' };
const BUSY = { error: true, error_code: 503 };
const passwordsTo = async (appleId: string, work: () => Promise<unknown>) => {
  world.sent = [];
  await work().catch(() => {});
  return world.sent.filter(({ what, to }) => what === 'auth' && to === appleId).length;
};

describe.each(Object.entries(PLACES).flatMap(([kind, places]) => places.map((place) => ({ kind: kind as Errand['kind'], ...place }))))('$name', ({ kind, what, skip = 0, before, run, but }) => {
  const arrive = async (happens: () => void = () => {}) => {
    await before?.();
    target = { kind, skip, before: happens };
  };
  /** Something happens right before the guard decides. Then it counts everything that still goes out. */
  const after = (happens: () => void) => fresh(async () => {
    await arrive(happens);
    await run().catch(() => {});
    return world.sent.length;
  });
  let open: unknown;
  /** It is out, and then something happens before Apple's answer comes. Without an answer it is the usual one. */
  const during = (happens: () => void, answer: object | null = null) => fresh(async () => {
    await arrive();
    world.answer = answer;
    world.meanwhile = () => { world.meanwhile = null; happens(); };
    const heard = await run().then(() => 'done', (error) => error.code);
    open = accounts.getCodeRequest(SAM);
    return [world.sent.length, heard];
  });
  /** It is pressed while somebody else's code is at Apple. */
  const whileItWaits = () => fresh(async () => {
    await before?.();
    Object.assign(world, { sent: [], asksAgain: true });
    const entered = accounts.submit2FA({ appleId: SAM, password: 'password', code: '654321' }).catch(() => {});
    const heard = await run().then(() => 'done', (error) => error.code);
    await entered;
    return [world.sent.length, heard];
  });
  /** Apple says this to it. Then somebody tries everything for the same account. */
  const afterLock = (isFull: boolean) => fresh(async () => {
    await arrive();
    world.answer = LOCKED;
    world.meanwhile = () => { world.meanwhile = null; setDisk(isFull); };
    await run().catch(() => {});
    expect(world.sent.map((one) => one.what)).toEqual([what]);
    world.answer = null;
    setDisk(false);
    world.sent = [];
    for (const press of [() => signIn(), () => signIn(SAM, 'another password'), () => accounts.reauthenticate(id), () => accounts.refreshAuth(id), () => accounts.resendCode(SAM), () => accounts.requestSMS(SAM, 1), code]) await press().catch(() => {});
    return world.sent.length;
  });
  const afterPause = (minutes: number) => fresh(async () => {
    await arrive();
    world.answer = PAUSE;
    world.meanwhile = () => { world.meanwhile = null; if (minutes) setClock(minutes); };
    await run().catch(() => {});
    Object.assign(world, { answer: null, refusesIdentity: false, wantsCode: '' });
    later(59);
    const early = await passwordsTo(B, () => signIn(B));
    later(2);
    return [early, await passwordsTo(B, () => signIn(B))];
  });
  const afterCut = (isFull: boolean) => fresh(async () => {
    await arrive();
    // Apple's answer comes, and the disk takes nothing. Or it never comes.
    const isOut = new Promise<void>((resolve) => { world.meanwhile = () => { world.meanwhile = null; if (isFull) setDisk(true); resolve(); }; });
    world.answer = isFull ? LOCKED : 'nothing';
    const working = run().catch(() => {});
    await isOut;
    if (isFull) await working;
    restart();
    Object.assign(world, { answer: null, refusesIdentity: false, wantsCode: '' });
    const atOnce = await passwordsTo(SAM, () => signIn());
    later(59);
    const other = await passwordsTo(B, () => signIn(B));
    later(2);
    const withoutWord = await passwordsTo(SAM, async () => { await accounts.refreshAuth(id).catch(() => {}); await signIn(); });
    const withWord = await passwordsTo(SAM, () => signIn(SAM, 'password', accounts.lockOf(SAM)?.number));
    return [atOnce, other, withoutWord, withWord, await passwordsTo(B, () => signIn(B))];
  });
  const is = (column: keyof typeof USUAL) => (but && column in but ? but[column] : USUAL[column]);
  const unless = (column: keyof typeof USUAL, look: () => Promise<unknown>) => (is(column) === null ? null : look());

  it('goes out on a usual day, and only through the guard', () => fresh(async () => {
    await arrive();
    await run().catch(() => {});
    expect(world.sent[0].what).toBe(what);
  }));

  it('sends nothing that nobody wants, that Apple has locked, or that has to wait', async () => {
    const told: string[] = [];
    const gone = (isBack: boolean) => () => {
      accounts.remove(id);
      if (isBack) id = add();
      told.length = 0;
      accounts.onChange((signedIn) => { if (signedIn) told.push(signedIn); });
      accounts.onCodeFailed((accountId) => told.push(accountId));
    };
    const lock = () => noteSignIn(db, savedAppleIdKey(SAM), { outcome: 'locked' });
    const counted: Record<string, unknown> = {
      removed: await after(gone(false)),
      'removed and added again': await after(gone(true)),
      'removed while Apple answers': await during(gone(true)),
      'the computer sleeps while Apple answers': await unless('the computer sleeps while Apple answers', async () => [...await during(() => later(11), null), open]),
      'a pause for somebody else while Apple answers': await unless('a pause for somebody else while Apple answers', async () => [...await during(() => noteSignIn(db, 'somebody else', { outcome: 'refused', isPause: true })), open]),
      'Apple asks for another code before its turn': await unless('Apple asks for another code before its turn', whileItWaits),
      'removed before it is asked again': await unless('removed before it is asked again', async () => (await during(gone(true), BUSY))[0]),
      'locked before it is asked again': await unless('locked before it is asked again', async () => (await during(lock, BUSY))[0]),
      'Apple wants a pause, and its answer breaks off': await unless('Apple wants a pause, and its answer breaks off', async () => (await during(() => {}, { ...PAUSE, breaksOff: true }))[0]),
      locked: await after(lock),
      'a pause for somebody else': await after(() => noteSignIn(db, 'somebody else', { outcome: 'refused', isPause: true })),
      'a full disk': await after(() => setDisk(true)),
      'Apple says locked': await unless('Apple says locked', () => afterLock(false)),
      'Apple says locked, and the disk is full': await unless('Apple says locked, and the disk is full', () => afterLock(true)),
      'Apple wants a pause': await afterPause(0),
      'and the clock goes forward': await afterPause(25 * 60),
      'and the clock goes back': await afterPause(-25 * 60),
      'cut off': await afterCut(false),
      'cut off, and the lock was not written': await unless('cut off, and the lock was not written', () => afterCut(true)),
    };
    expect(counted).toEqual({ ...USUAL, ...but });
    expect(told).toEqual([]);
  });
});

describe('a new place that sends', () => {
  const server = path.resolve(__dirname, '../src/server');
  const files = fs.readdirSync(server, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.ts'))
    .map((file) => [file.split(path.sep).join('/'), fs.readFileSync(path.join(server, file), 'utf8')] as const);

  it('is noticed, and then has to come into the table', () => {
    const calls = files.map(([file, text]) => [file, text.match(/(?<!function )\b(?:callGsaHelper|askForIdentity|fetchPiece)\(|\.listTeams\(/g)?.length ?? 0] as const);
    expect(Object.fromEntries(calls.filter(([, count]) => count > 0))).toEqual({
      'apple/apple-auth.ts': 5, 'apple/machine-identity.ts': 1, 'services/apple-account-service.ts': 1,
      // A piece of a public file. Nothing about anybody goes with it.
      'apple/mac-library.ts': 1,
      // In the middle of a job, and nobody can remove its account before that ends. It asks the service for developers.
      'apple/certificate-manager.ts': 1,
    });
  });

  it('is noticed also when it goes its own way to Apple\'s sign-in', () => {
    // The last one only looks whether the program starts.
    expect(files.filter(([, text]) => /gsa\.apple\.com|gsa-auth/.test(text)).map(([file]) => file).sort()).toEqual(['apple/apple-auth.ts', 'apple/identity-connection.ts', 'apple/machine-identity.ts', 'apple/runtime-diagnostics.ts']);
  });

  it('is noticed when it is a new command of the program', () => {
    const program = fs.readFileSync(path.resolve(__dirname, '../scripts/gsa-auth-helper.py'), 'utf8');
    const commands = new Set([...program.matchAll(/command == "(\w+)"/g)].map(([, command]) => command));
    const here = Object.values(PLACES).flat().map(({ what }) => (what === 'sms_validate' ? '2fa_validate' : what)).filter((what) => what !== 'teams' && !what.startsWith('identity '));
    expect([...commands].sort()).toEqual(['__self_check__', ...new Set(here)].sort());
  });
});

// What Apple has really said about accounts without a team: github.com/fastlane/fastlane/issues/2003, and 171 and 348 of
// github.com/nab138/iloader. Whoever reads "try again" would send the password once more for nothing. An account that
// is saved keeps its team when the list is missing: tests/app-ids-check.test.ts.
it.each([
  ['a yes without a list', { resultCode: 0, protocolVersion: 'QH65B2' }, 'APPLE_NO_TEAM', 'Apple shows no team for this Apple Account'],
  ['an empty list', { resultCode: 0, teams: [] }, 'APPLE_NO_TEAM', 'Apple shows no team for this Apple Account'],
  ['a no with a number', { resultCode: 1102, userString: 'This Apple Account cannot be used for development with Xcode.' }, 'APPLE_DEVELOPER_API_ERROR', 'cannot be used for development with Xcode. (code: 1102)'],
])('a new account for which Apple has no team is not added, and nobody is told to try again: %s', async (_what, answer, code, words) => {
  await fresh(async () => {
    target = { kind: 'teams', skip: 0, before: () => {} };
    world.answer = answer;
    const error = await signIn('new@example.com').catch((problem) => problem);
    expect([error.code, describeError(error), accounts.list().map(({ appleId }) => appleId)]).toEqual([code, expect.stringContaining(words), [SAM]]);
    expect(describeError(error)).not.toMatch(/try again/i);
  });
});
