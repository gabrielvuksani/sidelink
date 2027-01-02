// What keeps Apple from locking somebody's account. Each rule has a test here.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const world = vi.hoisted(() => ({
  /** Everything that went to Apple's sign-in, in order. */
  sent: [] as Array<{ command: string; username?: string; password?: string; anisette: any }>,
  /** Apple's answers to the next sign-ins of an account. After them Apple says yes. */
  answers: [] as any[], codeAnswers: [] as any[],
  /** What Apple says to an address nobody has. -20970 means that it took the identity. */
  aboutIdentity: [] as number[],
  /** Somebody puts this one back while Apple is asked about another. */
  putBack: null as any,
  wantsCode: false, hold: null as Promise<void> | null, holdTeams: null as Promise<void> | null, isAskingForTeams: false, isHeld: false,
  /** In the order Apple lists them. */
  teams: ['TEAM'], teamLookups: 0, hasNoTeamAnswer: false,
  /** Apple's answer when it is asked to send a code. */
  aboutSending: [] as Array<number | object>,
  tokenAnswers: [] as number[],
  /** What Apple says first about the teams. */
  teamsSaid: [] as Error[],
  identity: null as any, nextIdentity: null as any, made: 0, aside: [] as string[],
  /** What happens when this has gone out and Apple's answer is not here yet. At first the disk fills up then. */
  meanwhileAt: '', meanwhile: () => {},
  /** Apple's answer to one of these comes only when this is over. What it says is settled when it was asked. */
  holdAnswer: null as null | ((request: any) => Promise<void> | null),
}));
vi.mock('../src/server/apple/machine-identity', () => ({
  readMachineIdentity: () => { const { identity } = world; world.identity = world.nextIdentity ?? identity; return identity; },
  hasOnlyOlderIdentity: () => !world.identity,
  makeMachineIdentity: async ({ guard, isWanted }: any) => { guard.end((await guard.pass({ kind: 'identity', isWanted }, async () => ({}))).sent, 'done'); world.made += 1; return (world.identity = { host: `host ${world.made}`, takenAt: null }); },
  noteIdentityTaken: (identity: any) => (world.identity?.host === identity.host ? (world.identity = { ...identity, takenAt: 'now' }) : null),
  setIdentityAside: (why: string, used?: any) => { if (used && used.host !== world.identity?.host) return; world.aside.push(`${world.identity.host} ${why}`); world.identity = null; },
  identityHeaders: async (identity: any) => { world.isHeld = world.hold !== null; await world.hold; return { machine: identity.host }; },
}));
vi.mock('../src/server/apple/developer-services', async original => ({
  ...await original<typeof import('../src/server/apple/developer-services')>(),
  AppleDeveloperServicesClient: class { constructor(_session: unknown, private mayAsk = () => {}) {} listTeams = async () => {
    // Like the real one: it asks once more when there was no clear answer, and looks before each question.
    for (;;) {
      this.mayAsk();
      world.teamLookups += 1;
      world.isAskingForTeams = true;
      const said = world.teamsSaid.shift();
      await world.holdTeams;
      if (!said) break;
      if (said.name !== 'AppleNoAnswerError') throw said;
    }
    if (world.hasNoTeamAnswer) throw new (await import('../src/server/utils/errors')).AppleNoAnswerError('HTTP 503');
    return world.teams.map((teamId) => ({ teamId, name: teamId === 'TEAM' ? 'Team' : 'Another team', type: 'Individual', memberships: [] }));
  }; },
}));
// Stands in for the program that talks to Apple.
vi.mock('node:child_process', async original => {
  const real = await original<typeof import('node:child_process')>();
  const { EventEmitter } = await import('node:events');
  const answer = (request: any) => {
    world.sent.push(request);
    if (request.command === world.meanwhileAt && !request.username?.startsWith('nobody')) world.meanwhile();
    if (request.username?.startsWith('nobody') && world.putBack) { world.identity = world.putBack; world.putBack = null; }
    if (request.command === 'auth' && /^nobody[0-9a-f]{24}@icloud\.com$/.test(request.username)) return { error: true, error_code: world.aboutIdentity.shift() ?? -20970, error_message: 'about the identity', step: 'init' };
    if (request.command === 'auth') {
      const refusal = world.answers.shift();
      if (refusal) return typeof refusal === 'number' ? { error: true, error_code: refusal, error_message: 'No.', step: 'init' } : refusal;
      return { error: false, adsid: 'adsid', idms_token: 'idms', sk: 'sk', c: 'c', auth_type: world.wantsCode ? 'trustedDeviceSecondaryAuth' : '' };
    }
    if (['2fa_trigger', 'sms_2fa'].includes(request.command) && world.aboutSending.length) { const said = world.aboutSending.shift(); return { error: true, error_message: 'No.', ...(typeof said === 'number' ? { error_code: said } : said) }; }
    if (request.command === '2fa_validate') {
      const refusal = world.codeAnswers.shift();
      if (refusal) return { error: true, error_code: refusal, error_message: 'No.' };
      world.wantsCode = false;
    }
    if (request.command === 'app_tokens' && world.tokenAnswers.length) return { error: true, error_code: world.tokenAnswers.shift(), error_message: 'No.' };
    if (request.command === 'app_tokens') return { error: false, token: `token ${world.sent.length}` };
    return { error: false, triggered: true, sent: true, validated: true };
  };
  return { ...real, spawn: (command: string, args: string[], options: any) => {
    if (!args.some(arg => String(arg).endsWith('gsa-auth-helper.py'))) return real.spawn(command, args, options);
    const child: any = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => {} });
    child.stdin = { on: () => {}, end: (input: string) => setImmediate(async () => {
      const said = answer(JSON.parse(input));
      const hold = world.holdAnswer?.(JSON.parse(input));
      if (hold) await hold;
      if (said.silent) return child.emit('close', 1);
      child.stdout.emit('data', Buffer.from(JSON.stringify(said)));
      child.emit('close', 0);
    }) };
    return child;
  } };
});

import { closeEveryCodeRequest, savedAppleIdKey } from '../src/server/apple/code-request';
import { createAppContext, type AppContext } from '../src/server/context';
import { setClock, signInsWereEarlier } from './support/time';
import { readToday } from './support/today';
import { projectHelperJob } from '../src/server/services/helper-job-projector';
import { describeAccountRemoval } from '../src/shared/account-removal';
import { installAgainText } from '../src/shared/renewal-due';
import { projectHelperAppleAccount, projectHelperAutoRefreshState, projectHelperInstalledApp } from '../src/server/services/helper-rest-projector';
import { listSafeAppleAccounts, triggerRefreshAllActiveApps } from '../src/server/services/shared-backend';
import { getPublicRefreshFailure } from '../src/server/services/settled-failure';
import { AppleNoAnswerError, describeError, ProvisioningError, SignInPausedError } from '../src/server/utils/errors';
import { createEncryptionProvider } from './support/encryption';
import { noteSignIn, saveSession } from './support/sign-ins';

const appleId = 'owner@example.com';
const B = 'second@example.com';
const TAKEN = { host: 'host 0', takenAt: 'then' };
let ctx: AppContext;
let root: string;

/** SideLink ends and starts again with the same data. */
function restart(): void {
  ctx?.shutdown();
  ctx = createAppContext({ dataDir: root, encryption: createEncryptionProvider('a made-up secret'), allowPhysicalDeviceIO: false });
}
beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2027-01-05T10:00:00'), toFake: ['Date'] });
  Object.assign(world, { sent: [], answers: [], codeAnswers: [], aboutIdentity: [], putBack: null, aboutSending: [], wantsCode: false, hold: null, holdTeams: null, isAskingForTeams: false, isHeld: false, teams: ['TEAM'], teamLookups: 0, tokenAnswers: [], teamsSaid: [], hasNoTeamAnswer: false, identity: { ...TAKEN }, nextIdentity: null, made: 0, aside: [], meanwhileAt: '', meanwhile: () => setDisk('full'), holdAnswer: null });
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-safety-'));
  restart();
});
afterEach(() => {
  setDisk('free');
  for (const { id } of ctx.db.listAppleAccounts()) ctx.appleAccounts.remove(id);
  ctx.shutdown();
  vi.useRealTimers();
  fs.rmSync(root, { recursive: true, force: true });
});

/** SQLite itself refuses every write. */
const setDisk = (state: 'full' | 'free') => { (ctx.db as any).db.pragma(`query_only = ${state === 'full' ? 1 : 0}`); };
const later = (minutes: number) => vi.setSystemTime(Date.now() + minutes * 60_000);
const saveAccount = (password = 'password', id = appleId) => ctx.db.upsertAppleAccount({ appleId: id, teamId: 'TEAM', teamName: 'Team', accountType: 'free', status: 'active', passwordEncrypted: ctx.encryption.encrypt(password), cookiesJson: '[]', sessionId: null });
const signIn = (password = 'password', id = appleId, isUnlocked = false) => ctx.appleAccounts.signIn(id, password, isUnlocked ? ctx.appleAccounts.lockOf(id)!.number : null).then(() => 'signed in', (error) => error.code as string);
/** What a renewal does when it needs a session. */
const inBackground = (accountId: string) => ctx.appleAccounts.refreshAuth(accountId).then(() => 'signed in', (error) => {
  // The task keeps only these words. A sign-in has to settle it later, except when nothing had reached Apple.
  const { code } = getPublicRefreshFailure(describeError(error));
  expect(code, describeError(error)).toBe(error instanceof SignInPausedError ? 'sign_in_paused' : error.code === 'GSA_NOT_REACHED' ? 'refresh_pipeline_failed' : 'authentication_required');
  return error.code as string;
});
const status = (accountId: string) => ctx.appleAccounts.get(accountId)!.status;
const pausedUntil = (accountId: string) => { const until = ctx.appleAccounts.get(accountId)!.signInPausedUntil; return until ? Date.parse(until) : null; };
/** What people are told about an account, wherever they look: on its card, on Today, beside its app and on the phone. */
const told = async (accountId: string) => {
  vi.spyOn(ctx.db, 'listInstalledApps').mockReturnValue([{ id: 'app', accountId, deviceUdid: 'phone', appName: 'Demo', status: 'active', expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(), installRecipe: {} } as any]);
  const { status, needs, waitsBecause } = listSafeAppleAccounts(ctx).find(({ id }) => id === accountId)!;
  return { status, needs, waitsBecause, app: ctx.scheduler.getAutoRefreshStates()[0].nextStep, today: await readToday(ctx) };
};
/** The passwords that went to Apple for an account. */
const passwords = () => world.sent.filter(({ command, username }) => command === 'auth' && !username!.startsWith('nobody')).map(({ password }) => password);
const questions = () => world.sent.filter(({ command, username }) => command === 'auth' && username!.startsWith('nobody'));

describe('a renewal that waits for its next try', () => {
  let accountId: string;
  let named: string[];
  let round = 0;
  const waitsFor = () => ctx.scheduler.getAutoRefreshStates()[0].waitsFor;
  const alone = () => ctx.appleAccounts.refreshAuth(accountId);
  const PRESSES: Array<[string, () => Promise<unknown>]> = [
    ['a typed password', () => ctx.appleAccounts.signIn(appleId, 'password')],
    ['the account card', () => ctx.appleAccounts.reauthenticate(accountId)],
    ['a code that comes too late', () => ctx.appleAccounts.submit2FA({ appleId, password: 'password', code: '123456' })],
  ];
  /** Both want to sign in, and the first one already waits for Apple. */
  const together = async (first: () => Promise<unknown>, ...others: Array<() => Promise<unknown>>) => {
    const save = vi.spyOn(ctx.db, 'upsertAppleAccount');
    let go = () => {};
    world.hold = new Promise((resolve) => { go = resolve; });
    const all = [first()];
    await vi.waitFor(() => expect(world.isHeld).toBe(true));
    all.push(...others.map((other) => other()));
    go();
    await Promise.all(all);
    return { passwords: passwords().length, saved: save.mock.calls.length, named, waitsFor: waitsFor(), status: status(accountId) };
  };
  beforeEach(() => {
    // The headers of the test before are good for a while, and each of these has to ask for its own.
    later(++round * 10);
    accountId = saveAccount();
    const app = { id: 'app', accountId, deviceUdid: 'phone', appName: 'Demo', status: 'active', expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(), installRecipe: {} } as any;
    vi.spyOn(ctx.db, 'listInstalledApps').mockReturnValue([app]);
    vi.spyOn(ctx.devices, 'list').mockReturnValue([{ udid: 'phone', connection: 'online' }] as any);
    (ctx.scheduler as any).recordRefreshFailure(app, 'Apple has ended the session', null);
    named = [];
    ctx.appleAccounts.onChange((signedIn) => { if (signedIn) named.push(signedIn); });
    expect(waitsFor()).toBe('retry');
  });

  it.each(PRESSES)('goes on when a person shares the sign-in that SideLink does by itself: %s', async (_what, press) => {
    expect(await together(alone, press)).toEqual({ passwords: 1, saved: 1, named: [accountId], waitsFor: null, status: 'active' });
  });

  it.each(PRESSES.slice(0, 2))('goes on when SideLink shares theirs: %s', async (_what, press) => {
    expect(await together(press, alone)).toEqual({ passwords: 1, saved: 1, named: [accountId], waitsFor: null, status: 'active' });
  });

  it('hears once of several people who share it', async () => {
    // The first two press for the same, and share one turn. The third has one of its own.
    expect(await together(alone, PRESSES[0][1], PRESSES[1][1], PRESSES[2][1])).toEqual({ passwords: 1, saved: 1, named: [accountId], waitsFor: null, status: 'active' });
  });

  it('goes on waiting when only SideLink signs in', async () => {
    expect(await together(alone)).toEqual({ passwords: 1, saved: 1, named: [], waitsFor: 'retry', status: 'active' });
  });

  it('is not what somebody hears about when the account needs help again before their turn', async () => {
    // Their press is no longer answered by that sign-in, so it is one of its own.
    const off = ctx.appleAccounts.onChange(() => { off(); ctx.db.updateAppleAccountStatus(accountId, 'unauthenticated', 'APPLE_SESSION_ENDED'); });
    expect(await together(alone, PRESSES[1][1])).toEqual({ passwords: 2, saved: 2, named: [accountId], waitsFor: null, status: 'active' });
  });
});

describe('before a new identity is used for an account', () => {
  it('SideLink asks Apple once with an address nobody can have, and only then sends a password', async () => {
    world.identity = null;
    expect(await signIn()).toBe('signed in');
    expect(world.sent.map(({ command, username, anisette }) => [command, username!?.replace(/^nobody.*/, 'nobody'), anisette.machine])).toEqual([
      ['auth', 'nobody', 'host 1'], ['auth', appleId, 'host 1'], ['app_tokens', undefined, 'host 1'],
    ]);
    expect(questions()[0].password).toBe('none');
    later(24 * 60);
    await signIn();
    expect([world.made, questions().length]).toEqual([1, 1]);
  });

  it.each([-29004, -80045, 403])('no password goes out when Apple refuses the identity with %d, and only the next press makes another', async (number) => {
    world.identity = null;
    world.aboutIdentity = [number];
    expect(await signIn()).toBe('APPLE_IDENTITY_REFUSED');
    expect([passwords(), world.made, world.aside]).toEqual([[], 1, ['host 1 refused']]);
    expect(await signIn()).toBe('signed in');
    expect([passwords(), world.made]).toEqual([['password'], 2]);
  });

  it.each([503, -1, -999, -80002])('no password goes out when Apple does not say (%d), and the same identity is asked about again', async (number) => {
    world.identity = null;
    world.aboutIdentity = [number];
    expect(await signIn()).toBe('APPLE_IDENTITY_NOT_PROVEN');
    expect([passwords(), world.aside]).toEqual([[], []]);
    restart();
    expect(await signIn()).toBe('signed in');
    expect([world.made, questions().length]).toEqual([1, 2]);
    expect(questions()[0].username).not.toBe(questions()[1].username);
  });

  it('two people who sign in at the same moment get the same one', async () => {
    world.identity = null;
    expect(await Promise.all([signIn('one', 'one@example.com'), signIn('two', 'two@example.com')])).toEqual(['signed in', 'signed in']);
    expect([world.made, questions().length]).toEqual([1, 1]);
    expect(new Set(world.sent.map(({ anisette }) => anisette.machine))).toEqual(new Set(['host 1']));
  });

  it('the password goes out with the very identity that Apple took, whatever the file says a moment later', async () => {
    world.nextIdentity = { host: 'host nobody asked about', takenAt: null };
    expect(await signIn()).toBe('signed in');
    expect(world.sent.filter(({ command }) => command === 'auth').map(({ anisette }) => anisette.machine)).toEqual(['host 0']);
  });

  it.each([[null, ['host 1', 'host 2']], ['then', ['host 1']]])('another one that is put back in between is asked about itself, unless Apple took it before: %s', async (takenAt, askedAbout) => {
    world.identity = { host: 'host 1', takenAt: null };
    world.putBack = { host: 'host 2', takenAt };
    expect(await signIn()).toBe('signed in');
    expect(questions().map(({ anisette }) => anisette.machine)).toEqual(askedAbout);
    expect(world.sent.find(({ username }) => username === appleId)!.anisette.machine).toBe('host 2');
    expect([world.identity.host, world.made]).toEqual(['host 2', 0]);
  });

  it('not more than two are made in an hour and four in a day', async () => {
    world.identity = null;
    world.aboutIdentity = Array(9).fill(-29004);
    const results = [await signIn(), await signIn(), await signIn()];
    later(61);
    results.push(await signIn(), await signIn());
    later(61);
    results.push(await signIn());
    expect(results).toEqual(['APPLE_IDENTITY_REFUSED', 'APPLE_IDENTITY_REFUSED', 'APPLE_SIGN_IN_PAUSED', 'APPLE_IDENTITY_REFUSED', 'APPLE_IDENTITY_REFUSED', 'APPLE_SIGN_IN_PAUSED']);
    expect(world.made).toBe(4);
  });
});

describe('one press is one sign-in', () => {
  it.each<[string, any]>([
    ['Apple does not answer', { error: 'timed out' }], ['Apple answers with 503', 503], ['the program ends without a word', { silent: true }],
    ['Apple says a number nobody knows', -36607], ['Apple refuses the request', -20970], ['Apple wants a pause', 429],
  ])('and when %s, nothing signs in again until somebody presses', async (_name, answer) => {
    const accountId = saveAccount();
    world.answers = [answer];
    await inBackground(accountId);
    expect(status(accountId)).toBe('unauthenticated');
    for (let hour = 0; hour < 30; hour += 1) { later(60); if (hour % 10 === 5) restart(); await inBackground(accountId); }
    expect(passwords()).toHaveLength(1);
    expect(await ctx.appleAccounts.reauthenticate(accountId).then(({ status: now }) => now)).toBe('active');
    expect(passwords()).toHaveLength(2);
  });

  it('but a renewal tries again when nothing had reached Apple', async () => {
    const accountId = saveAccount();
    const nothingSent = { error: true, error_code: -7, error_message: 'no connection to Apple', step: 'init' };
    world.answers = Array(12).fill(nothingSent);
    for (let time = 0; time < 12; time += 1) expect(await inBackground(accountId)).toBe('GSA_NOT_REACHED');
    expect(status(accountId)).toBe('active');
    expect(await inBackground(accountId)).toBe('signed in');
  });

  it('by itself it is at most once a day, also when Apple ends every session sooner', async () => {
    const accountId = saveAccount();
    const ended = async () => { throw new ProvisioningError('APPLE_SESSION_EXPIRED', 'expired'); };
    await inBackground(accountId);
    later(23 * 60);
    restart();
    await expect(ctx.appleAccounts.withDevClient(accountId, ended)).rejects.toMatchObject({ code: 'APPLE_SESSION_ENDED' });
    expect([passwords().length, status(accountId)]).toEqual([1, 'unauthenticated']);
    await signIn();
    later(25 * 60);
    await expect(ctx.appleAccounts.withDevClient(accountId, ended)).rejects.toMatchObject({ code: 'APPLE_SESSION_EXPIRED' });
    expect(passwords().length).toBe(3);
  });

  // A name lets the apps of that account start at once. Two that Apple refuses would then take turns for ever.
  it('a renewal that signs in tells nobody that a person did', async () => {
    const accountId = saveAccount();
    const heard: unknown[] = [];
    ctx.appleAccounts.onChange((signedIn) => heard.push(signedIn));
    expect(await inBackground(accountId)).toBe('signed in');
    expect([passwords().length, heard]).toEqual([1, [undefined]]);
    await ctx.appleAccounts.reauthenticate(accountId);
    expect([passwords().length, heard]).toEqual([2, [undefined, accountId]]);
  });

  it('a renewal never makes an identity', async () => {
    const accountId = saveAccount();
    world.identity = null;
    expect(await inBackground(accountId)).toBe('APPLE_NO_IDENTITY');
    expect([world.made, world.sent.length, status(accountId)]).toEqual([0, 0, 'unauthenticated']);
  });
});

/** What the question before a removal says will stay, and whether an open code is in its list. */
const question = () => {
  const { message, losses } = describeAccountRemoval(ctx.appleAccounts.list()[0], []);
  // The page asks with what it has in its list.
  expect(describeAccountRemoval(listSafeAppleAccounts(ctx)[0] as Parameters<typeof describeAccountRemoval>[0], [])).toEqual({ message, losses });
  return [message.split('does not bring it back.')[1], losses.filter((loss) => loss.includes('waiting for a code')).length];
};

describe('a limit for each account', () => {
  it('holds for everybody who asks, across restarts and also after the account was removed, and says until when', async () => {
    const accountId = saveAccount();
    world.answers = [503, 503, 503, 503];
    await inBackground(accountId);
    await signIn();
    restart();
    await ctx.appleAccounts.reauthenticate(accountId).catch(() => {});
    ctx.appleAccounts.remove(accountId);
    later(10);
    const error = await ctx.appleAccounts.signIn('OWNER@example.com ', 'password').catch((problem) => problem);
    expect(error).toMatchObject({ code: 'APPLE_SIGN_IN_PAUSED', message: expect.stringContaining('possible at 11:00 AM') });
    expect(passwords()).toHaveLength(3);
    expect(await signIn('password', 'somebody-else@example.com')).not.toBe('APPLE_SIGN_IN_PAUSED');
    later(50);
    expect(await signIn()).not.toBe('APPLE_SIGN_IN_PAUSED');
  });

  it('and a lock stay when the account is removed, and the question before says so. An open code goes, and is in the list', async () => {
    world.wantsCode = true;
    saveAccount();
    expect(await signIn()).toBe('APPLE_2FA_REQUIRED');
    expect(question()).toEqual(['', 1]);
    ctx.appleAccounts.remove(ctx.appleAccounts.list()[0].id);
    saveAccount();
    expect(question()).toEqual(['', 0]);

    world.wantsCode = false;
    world.answers = [503, 503, 503];
    for (let press = 0; press < 3; press += 1) await signIn();
    expect(question()).toEqual([expect.stringMatching(/^ When you add it again, you can still sign in only after 1\d:\d\d AM\.$/), 0]);
    const before = question();
    ctx.appleAccounts.remove(ctx.appleAccounts.list()[0].id);
    saveAccount();
    expect(question()).toEqual(before);

    later(24 * 60);
    world.answers = [-20209];
    await signIn();
    expect(question()).toEqual([' It stays locked at Apple, also when you add it again.', 0]);
    ctx.appleAccounts.remove(ctx.appleAccounts.list()[0].id);
    const again = saveAccount();
    expect([status(again), question()[0]]).toEqual(['locked', expect.stringContaining('It stays locked at Apple')]);
  });

  it('is six in a day: room for two wrong passwords and two sign-ins with a code', async () => {
    const accountId = saveAccount();
    const withCode = async () => {
      world.wantsCode = true;
      expect(await signIn()).toBe('APPLE_2FA_REQUIRED');
      return ctx.appleAccounts.submit2FA({ appleId, password: 'password', code: '123456' }).then(({ status }) => status);
    };
    world.answers = [-22406, -22406];
    expect([await signIn('one'), await signIn('two')]).toEqual(['APPLE_AUTH_INVALID_CREDENTIALS', 'APPLE_AUTH_INVALID_CREDENTIALS']);
    expect(await withCode()).toBe('active');
    later(61);
    expect(await withCode()).toBe('active');
    later(61);
    expect(await signIn()).toBe('APPLE_SIGN_IN_PAUSED');
    expect(passwords()).toHaveLength(6);
    // The time it says is the time it is possible: a day after the second one.
    const until = pausedUntil(accountId)!;
    vi.setSystemTime(until - 1000);
    expect(await signIn()).toBe('APPLE_SIGN_IN_PAUSED');
    vi.setSystemTime(until + 1000);
    expect([pausedUntil(accountId), await withCode()]).toEqual([null, 'active']);
  });

  it('keeps a place for the sign-in after the code', async () => {
    world.answers = [-22406, -22406];
    expect([await signIn('one'), await signIn('two')]).toEqual(['APPLE_AUTH_INVALID_CREDENTIALS', 'APPLE_AUTH_INVALID_CREDENTIALS']);
    world.wantsCode = true;
    expect(await signIn('three')).toBe('APPLE_2FA_REQUIRED');
    await ctx.appleAccounts.submit2FA({ appleId, password: 'three', code: '123456' });
    expect(passwords()).toEqual(['one', 'two', 'three', 'three']);
    expect(await signIn('three')).toBe('APPLE_SIGN_IN_PAUSED');
  });
});

describe('a pause for this computer', () => {
  it('holds for every account for an hour when Apple says that it gets too many requests', async () => {
    const other = saveAccount('password', 'second@example.com');
    world.answers = [429];
    expect(await signIn()).toBe('APPLE_WANTS_A_PAUSE');
    later(30);
    restart();
    expect([await signIn(), await inBackground(other)]).toEqual(['APPLE_SIGN_IN_PAUSED', 'APPLE_SIGN_IN_PAUSED']);
    expect([passwords().length, status(other)]).toEqual([1, 'active']);
    later(31);
    expect([await signIn(), await inBackground(other)]).toEqual(['signed in', 'signed in']);
  });

  it('also when Apple says it to a new identity, before any password', async () => {
    world.identity = null;
    world.aboutIdentity = [429];
    expect([await signIn(), await signIn()]).toEqual(['APPLE_WANTS_A_PAUSE', 'APPLE_SIGN_IN_PAUSED']);
    later(61);
    expect(await signIn()).toBe('signed in');
    expect([world.made, passwords().length]).toEqual([1, 1]);
  });

  it('comes after four questions about an identity Apple says nothing about', async () => {
    world.identity = null;
    world.aboutIdentity = Array(9).fill(503);
    const results = [];
    for (let press = 0; press < 6; press += 1) results.push(await signIn());
    expect(results).toEqual([...Array(4).fill('APPLE_IDENTITY_NOT_PROVEN'), 'APPLE_SIGN_IN_PAUSED', 'APPLE_SIGN_IN_PAUSED']);
    expect([questions().length, world.made, passwords().length]).toEqual([4, 1, 0]);
  });
});

describe('a pause is noted wherever Apple asks for it', () => {

  it('also in the question after a refusal', async () => {
    saveAccount('password', B);
    world.answers = [-29004];
    world.aboutIdentity = [429];
    expect([await signIn(), await signIn('password', B)]).toEqual(['APPLE_WANTS_A_PAUSE', 'APPLE_SIGN_IN_PAUSED']);
    restart();
    later(59);
    expect([await signIn('password', B), passwords().length]).toEqual(['APPLE_SIGN_IN_PAUSED', 1]);
  });

  it('also when it is asked to send a code. Then nothing goes out for an hour, no code and no SMS either, and the time is said', async () => {
    saveAccount();
    world.wantsCode = true;
    world.aboutSending = [429];
    expect(await signIn()).toBe('APPLE_WANTS_A_PAUSE');
    expect([ctx.appleAccounts.getCodeRequest(appleId), await signIn()]).toEqual([null, 'APPLE_SIGN_IN_PAUSED']);
  });

  it('also when it is asked for another code. The one on the screen would be over before that, so nobody is asked for it', async () => {
    saveAccount();
    world.wantsCode = true;
    expect(await signIn()).toBe('APPLE_2FA_REQUIRED');
    world.aboutSending = [429];
    await expect(ctx.appleAccounts.resendCode(appleId)).rejects.toMatchObject({ code: 'APPLE_WANTS_A_PAUSE', message: expect.stringContaining('11:00 AM') });
    world.sent = [];
    const tries = [ctx.appleAccounts.resendCode(appleId), ctx.appleAccounts.requestSMS(appleId, 1), ctx.appleAccounts.submit2FA({ appleId, password: 'password', code: '123456' }), ctx.appleAccounts.signIn(B, 'password')];
    for (const attempt of tries) await expect(attempt).rejects.toMatchObject({ code: 'APPLE_SIGN_IN_PAUSED', message: expect.stringContaining('11:00 AM') });
    expect([world.sent, ctx.appleAccounts.getCodeRequest(appleId)]).toEqual([[], null]);
  });

  it('also when Apple gives a number of its own beside it: for a code, a lock and a wrong password', async () => {
    const accountId = saveAccount();
    world.wantsCode = true;
    world.aboutSending = [{ error_code: -28248, http_status: 429 }];
    expect(await signIn()).toBe('APPLE_WANTS_A_PAUSE');
    for (const [number, code] of [[-20209, 'APPLE_AUTH_ACCOUNT_LOCKED'], [-22406, 'APPLE_AUTH_INVALID_CREDENTIALS']] as const) {
      later(24 * 60);
      expect(pausedUntil(accountId)).toBeNull();
      world.answers = [{ error: true, error_code: number, error_message: 'No.', http_status: 429, step: 'complete' }];
      expect(await signIn('password', B)).toBe(code);
      expect([pausedUntil(accountId), ctx.appleAccounts.lockOf(B) !== null, await signIn()]).toEqual([Date.now() + 60 * 60_000, number === -20209, 'APPLE_SIGN_IN_PAUSED']);
      if (number === -20209) ctx.db.prepare("UPDATE apple_sign_ins SET outcome = 'refused' WHERE outcome = 'locked'").run();
    }
  });

  it('also for a sign-in that was already getting ready', async () => {
    let go = () => {};
    // The headers are kept for half a minute, and here they have to be made.
    later(7);
    world.hold = new Promise((resolve) => { go = resolve; });
    const second = signIn('password', B);
    await vi.waitFor(() => expect(world.isHeld).toBe(true));
    world.hold = null;
    later(1);
    world.answers = [429];
    expect(await signIn()).toBe('APPLE_WANTS_A_PAUSE');
    go();
    expect([await second, passwords().length]).toEqual(['APPLE_SIGN_IN_PAUSED', 1]);
  });

  it('and the longest limit that holds says until when', async () => {
    const accountId = saveAccount();
    world.answers = [-22406, -22406, -22406];
    for (const password of ['one', 'two', 'three']) await signIn(password);
    later(65);
    world.answers = [-22406, -22406, 429];
    for (const password of ['four', 'five']) await signIn(password);
    await signIn('password', B);
    const until = pausedUntil(accountId)!;
    expect(until).toBe(new Date('2027-01-06T10:00:00').getTime());
    await expect(ctx.appleAccounts.signIn(appleId, 'six')).rejects.toMatchObject({ code: 'APPLE_SIGN_IN_PAUSED', message: expect.stringMatching(/several times.*10:00 AM on Wednesday, January 6/) });
  });
});

describe('what never reached Apple', () => {
  it('does not count, however often somebody presses without internet', async () => {
    world.identity = { host: 'host 0', takenAt: null };
    world.aboutIdentity = Array(6).fill(-7);
    for (let press = 0; press < 6; press += 1) expect(await signIn()).toBe('GSA_NOT_REACHED');
    world.identity = { ...TAKEN };
    world.answers = Array(6).fill({ error: true, error_code: -7, error_message: 'no connection to Apple', step: 'init' });
    for (let press = 0; press < 6; press += 1) expect(await signIn()).toBe('GSA_NOT_REACHED');
    expect(await signIn()).toBe('signed in');
  });

  it('is not what happens when the connection is lost after the address went out', async () => {
    const accountId = saveAccount();
    world.answers = [{ error: true, error_code: -7, error_message: 'no connection to Apple', step: 'complete' }];
    expect([await inBackground(accountId), status(accountId)]).toEqual(['GSA_UNANSWERED', 'unauthenticated']);
  });
});

describe('what SideLink sends by itself', () => {
  const ended = async () => { throw new ProvisioningError('APPLE_SESSION_EXPIRED', 'expired'); };

  it('is nothing after a sign-in whose session could not be saved', async () => {
    const accountId = saveAccount();
    vi.spyOn(ctx.db, 'upsertAppleAccount').mockImplementationOnce(() => { throw new Error('database or disk is full'); });
    await ctx.appleAccounts.refreshAuth(accountId).catch(() => {});
    for (let day = 0; day < 3; day += 1) {
      restart();
      await inBackground(accountId);
      later(25 * 60);
    }
    expect([passwords().length, status(accountId)]).toEqual([1, 'unauthenticated']);
    expect(await readToday(ctx)).toContain('Apple took the last sign-in, but SideLink did not save it.');
  });

  it('is never a password Apple refused, also when somebody typed it and it is the saved one', async () => {
    const accountId = saveAccount();
    await inBackground(accountId);
    later(25 * 60);
    world.answers = [-22406];
    await signIn('password');
    expect(status(accountId)).toBe('session_expired');
    later(25 * 60);
    restart();
    await ctx.appleAccounts.withDevClient(accountId, ended).catch(() => {});
    expect(passwords()).toEqual(['password', 'password']);
  });

  it('is nothing for an address Apple does not know, whatever password was typed', async () => {
    const accountId = saveAccount();
    await inBackground(accountId);
    later(25 * 60);
    world.answers = [-20283];
    await signIn('another');
    expect(status(accountId)).not.toBe('active');
    later(25 * 60);
    await ctx.appleAccounts.withDevClient(accountId, ended).catch(() => {});
    expect(passwords()).toEqual(['password', 'another']);
  });

  it('is nothing after any sign-in that did not work, also when the session before it still does', async () => {
    const accountId = saveAccount();
    await inBackground(accountId);
    later(25 * 60);
    world.answers = [-22406];
    await signIn('typed wrong');
    expect([status(accountId), await inBackground(accountId)]).toEqual(['active', 'signed in']);
    later(25 * 60);
    await ctx.appleAccounts.withDevClient(accountId, ended).catch(() => {});
    expect([passwords(), status(accountId)]).toEqual([['password', 'typed wrong'], 'unauthenticated']);
  });
});

describe('an answer the disk does not take', () => {
  const CANNOT = 'CANNOT_SAVE';
  /** Apple's answer finds the disk full. Then somebody makes room. */
  const answered = async (answer: number, ask = () => signIn()) => {
    world.answers = [answer];
    world.meanwhileAt = 'auth';
    const said = await ask();
    world.meanwhileAt = '';
    return said;
  };

  it('still reaches the person, and nothing goes out for any account until it is written: a pause', async () => {
    const accountId = saveAccount();
    expect(await answered(429)).toBe('APPLE_WANTS_A_PAUSE');
    expect([await signIn('password', B), await signIn(), passwords().length]).toEqual([CANNOT, CANNOT, 1]);
    // Everybody can read it all the same. Written down later, it still counts from when Apple said it.
    later(20);
    expect(pausedUntil(accountId)).toBe(Date.now() + 40 * 60_000);
    setDisk('free');
    expect([await signIn('password', B), pausedUntil(accountId), passwords().length]).toEqual(['APPLE_SIGN_IN_PAUSED', Date.now() + 40 * 60_000, 1]);
    restart();
    expect(pausedUntil(accountId)).toBe(Date.now() + 40 * 60_000);
  });

  it('a lock', async () => {
    const accountId = saveAccount();
    expect(await answered(-20209)).toBe('APPLE_AUTH_ACCOUNT_LOCKED');
    expect([await signIn('password', B), passwords().length, status(accountId)]).toEqual([CANNOT, 1, 'locked']);
    setDisk('free');
    expect(await signIn()).toBe('APPLE_AUTH_ACCOUNT_LOCKED');
    expect([status(accountId), ctx.db.getAppleAccount(accountId)!.status, passwords().length]).toEqual(['locked', 'unauthenticated', 1]);
  });

  it('a wrong password', async () => {
    const accountId = saveAccount();
    expect(await answered(-22406)).toBe('APPLE_AUTH_INVALID_CREDENTIALS');
    expect([await signIn(), passwords().length, status(accountId)]).toEqual([CANNOT, 1, 'session_expired']);
    setDisk('free');
    expect([await signIn(), status(accountId), passwords().length]).toEqual(['APPLE_AUTH_SAME_PASSWORD', 'session_expired', 1]);
  });

  it('a lock at the code: the code is over at once, and no other one is asked for', async () => {
    saveAccount();
    world.wantsCode = true;
    await signIn();
    world.codeAnswers = [-20209];
    world.meanwhileAt = '2fa_validate';
    await expect(ctx.appleAccounts.submit2FA({ appleId, password: 'password', code: '123456' })).rejects.toMatchObject({ code: 'APPLE_AUTH_ACCOUNT_LOCKED' });
    expect(ctx.appleAccounts.getCodeRequest(appleId)).toBeNull();
    world.sent = [];
    setDisk('free');
    await expect(ctx.appleAccounts.resendCode(appleId)).rejects.toMatchObject({ code: 'APPLE_NO_SESSION' });
    expect([await signIn(), world.sent]).toEqual(['APPLE_AUTH_ACCOUNT_LOCKED', []]);
  });

  it('a session: the sign-in is not repeated by itself', async () => {
    const accountId = saveAccount();
    world.meanwhileAt = 'app_tokens';
    expect(await ctx.appleAccounts.refreshAuth(accountId).catch((error) => error.code)).toBe(CANNOT);
    setDisk('free');
    expect([await inBackground(accountId), passwords().length]).toEqual(['APPLE_NOT_SAVED', 1]);
  });

  it('and nothing goes out at all when it is full before that', async () => {
    saveAccount();
    setDisk('full');
    await expect(ctx.appleAccounts.signIn(appleId, 'password')).rejects.toMatchObject({ code: CANNOT, message: expect.stringContaining('cannot save anything on this disk') });
    expect(world.sent).toEqual([]);
    setDisk('free');
    expect(await signIn()).toBe('signed in');
  });
});

describe('what an account says', () => {
  const CODE = { status: 'requires_2fa', needs: 'code', waitsBecause: 'Apple wants a code.' };

  it('is about the code as soon as somebody has unlocked it, and never about the old password', async () => {
    const accountId = saveAccount();
    world.answers = [-20209];
    await inBackground(accountId).catch(() => {});
    await signIn();
    expect(await told(accountId)).toMatchObject({ status: 'locked', needs: 'unlock', app: expect.stringMatching(/^Apple has locked/), today: expect.stringContaining('Apple has locked') });
    world.wantsCode = true;
    expect(await signIn('a new password', appleId, true)).toBe('APPLE_2FA_REQUIRED');
    const now = await told(accountId);
    expect(now).toMatchObject({ status: 'requires_2fa', needs: 'password', waitsBecause: expect.stringContaining('Enter that password once more, and then the code') });
    expect(JSON.stringify(now)).not.toMatch(/Apple has locked|iforgot/);
    // The button on the card would send the saved one.
    const sent = passwords().length;
    await expect(ctx.appleAccounts.reauthenticate(accountId)).rejects.toMatchObject({ code: 'APPLE_2FA_OTHER_SIGN_IN' });
    expect(passwords()).toHaveLength(sent);
    // The same password again leads back to the code, and Apple is asked for nothing.
    expect([await signIn('a new password'), passwords().length]).toEqual(['APPLE_2FA_REQUIRED', sent]);
    later(11);
    expect(await told(accountId)).toMatchObject({ status: 'unauthenticated', needs: 'sign-in', waitsBecause: 'Nobody entered the code from Apple.' });
  });

  it('is that nobody entered the code when it has run out, and nothing signs in by itself', async () => {
    const accountId = saveAccount();
    world.wantsCode = true;
    expect(await inBackground(accountId)).toBe('APPLE_2FA_REQUIRED');
    expect(await told(accountId)).toMatchObject({ ...CODE, today: expect.stringContaining('Apple wants a code.') });
    for (const minutes of [11, 14 * 24 * 60]) {
      later(minutes);
      const now = await told(accountId);
      expect(now).toMatchObject({ status: 'unauthenticated', needs: 'sign-in', waitsBecause: 'Nobody entered the code from Apple.', app: 'Sign in to Apple again so SideLink can renew it.' });
      expect(now.today).toContain('Nobody entered the code from Apple.');
      expect([await inBackground(accountId), passwords().length]).toEqual(['APPLE_2FA_REQUIRED', 1]);
    }
    restart();
    expect(await told(accountId)).toMatchObject({ status: 'unauthenticated', waitsBecause: 'Nobody entered the code from Apple.' });
  });

  it('goes on being signed in when nobody enters a code that only a page had asked for', async () => {
    const accountId = saveAccount();
    world.wantsCode = true;
    await signIn();
    expect(await told(accountId)).toMatchObject(CODE);
    later(11);
    expect(await told(accountId)).toMatchObject({ status: 'active', needs: null, waitsBecause: '' });
  });

  it.each([['the code', () => ctx.appleAccounts.submit2FA({ appleId, password: 'password', code: '123456' })], ['another one', () => ctx.appleAccounts.resendCode(appleId)]])('is that the code is over, also when that happens between the press and sending it: %s', async (_what, press) => {
    saveAccount();
    world.wantsCode = true;
    await signIn();
    later(1);
    let go = () => {};
    world.hold = new Promise((resolve) => { go = resolve; });
    world.sent = [];
    const late = press().then(() => 'went out', (error) => error.code);
    await vi.waitFor(() => expect(world.isHeld).toBe(true));
    later(10);
    go();
    expect([await late, world.sent]).toEqual(['APPLE_NO_SESSION', []]);
  });

  it('is the pause and not the code when the code runs out first', async () => {
    const accountId = saveAccount();
    world.wantsCode = true;
    world.aboutSending = [429];
    await inBackground(accountId);
    const now = await told(accountId);
    expect(now).toMatchObject({ status: 'unauthenticated', needs: 'sign-in', waitsBecause: expect.stringMatching(/ You can sign in again after 11:00 AM\.$/), app: 'Sign in to Apple again after 11:00 AM so SideLink can renew it.' });
    expect(now.today).toContain('after 11:00 AM');
    expect(JSON.stringify(now)).not.toMatch(/a code|the code/);
    expect(ctx.appleAccounts.getCodeRequest(appleId)).toBeNull();
  });

  it('is the pause when somebody else runs into it while the code is sent, and a session that works stays', async () => {
    const accountId = saveAccount();
    Object.assign(world, { wantsCode: true, meanwhileAt: '2fa_trigger', meanwhile: () => noteSignIn(ctx.db, 'somebody else', { outcome: 'refused', isPause: true }) });
    await expect(ctx.appleAccounts.signIn(appleId, 'password')).rejects.toMatchObject({ code: 'APPLE_2FA_REQUIRED', message: 'Nobody entered the code from Apple. You can sign in again after 11:00 AM.' });
    expect(await told(accountId)).toMatchObject({ status: 'active', needs: null });
    // A renewal has no session that works, and its account says the same as the job.
    const other = saveAccount('password', B);
    signInsWereEarlier(ctx.db, 25 * 60);
    expect([await inBackground(other), (await told(other)).waitsBecause]).toEqual(['APPLE_2FA_REQUIRED', expect.stringMatching(/^Nobody entered the code from Apple\. You can sign in again after /)]);
  });

  it('is the code and until when it cannot be checked, when the pause ends first', async () => {
    const accountId = saveAccount();
    world.answers = [429];
    await signIn('password', 'second@example.com');
    later(55);
    // A pause keeps new sign-ins out as well, so this code is older than what is left of it.
    signInsWereEarlier(ctx.db, 5);
    world.wantsCode = true;
    await inBackground(accountId);
    signInsWereEarlier(ctx.db, -5);
    const now = await told(accountId);
    expect(now).toMatchObject({ ...CODE, waitsBecause: 'Apple wants a code. You can enter it after 11:00 AM.', app: 'Sign in to Apple again after 11:00 AM so SideLink can renew it.' });
    await expect(ctx.appleAccounts.complete2FAForAccount(accountId, '123456')).rejects.toMatchObject({ code: 'APPLE_SIGN_IN_PAUSED' });
    later(6);
    expect(await ctx.appleAccounts.complete2FAForAccount(accountId, '123456')).toMatchObject({ status: 'active' });
  });

  it('is that Apple has locked it, also when an older sign-in was not done yet', async () => {
    const accountId = saveAccount();
    let release = () => {};
    world.holdTeams = new Promise((resolve) => { release = resolve; });
    const older = signIn();
    await vi.waitFor(() => expect(world.isAskingForTeams).toBe(true));
    world.answers = [-20209];
    const newer = signIn('another password');
    release();
    // One after the other, so what Apple says last is what counts.
    expect([await older, await newer, passwords()]).toEqual(['signed in', 'APPLE_AUTH_ACCOUNT_LOCKED', ['password', 'another password']]);
    expect(await told(accountId)).toMatchObject({ status: 'locked', needs: 'unlock' });
    await expect(ctx.appleAccounts.refreshAuth(accountId)).rejects.toMatchObject({ code: 'APPLE_AUTH_ACCOUNT_LOCKED' });
  });

  it('is the newer code, also when an older sign-in was not done yet', async () => {
    const accountId = saveAccount();
    let release = () => {};
    world.holdTeams = new Promise((resolve) => { release = resolve; });
    const older = signIn();
    await vi.waitFor(() => expect(world.isAskingForTeams).toBe(true));
    world.wantsCode = true;
    const newer = signIn('another password');
    release();
    expect([await older, await newer]).toEqual(['signed in', 'APPLE_2FA_REQUIRED']);
    expect(await told(accountId)).toMatchObject({ status: 'requires_2fa', needs: 'password' });
    await ctx.appleAccounts.submit2FA({ appleId, password: 'another password', code: '123456' });
    expect(await told(accountId)).toMatchObject({ status: 'active' });
  });
});

describe('a sign-in that was cut off', () => {
  const UNKNOWN = /^SideLink was cut off during the last sign-in and does not know what Apple said\. Sign in at account\.apple\.com\./;
  const cutOff = async () => {
    const accountId = saveAccount();
    world.meanwhileAt = 'auth';
    world.meanwhile = () => { world.meanwhileAt = ''; restart(); };
    await signIn();
    return accountId;
  };

  it('needs a word from its owner, because Apple can have locked the account, and an hour, because it can have been too often', async () => {
    const accountId = await cutOff();
    for (const attempt of [inBackground(accountId), signIn(), signIn('another'), ctx.appleAccounts.reauthenticate(accountId).catch((error) => error.code)]) expect(await attempt).toBe('APPLE_END_UNKNOWN');
    expect([await signIn('password', appleId, true), await signIn('password', B), passwords().length]).toEqual(['APPLE_SIGN_IN_PAUSED', 'APPLE_SIGN_IN_PAUSED', 1]);
    expect(await told(accountId)).toMatchObject({
      status: 'unauthenticated', needs: 'unlock', waitsBecause: expect.stringMatching(UNKNOWN), app: 'Sign in to Apple again after 11:00 AM so SideLink can renew it.', today: expect.stringContaining('You can sign in again after 11:00 AM.'),
    });
    expect(projectHelperAppleAccount(ctx.appleAccounts.get(accountId)!)).toMatchObject({ status: 'unauthenticated', needs: 'unlock', waitsBecause: expect.stringMatching(UNKNOWN) });
    expect(question()[0]).toBe(' If Apple has locked it, it stays locked, also when you add it again.');
    later(61);
    expect([await signIn(), await signIn('password', B)]).toEqual(['APPLE_END_UNKNOWN', 'signed in']);
    expect([await signIn('password', appleId, true), status(accountId)]).toEqual(['signed in', 'active']);
    restart();
    expect([status(accountId), ctx.appleAccounts.lockOf(appleId)]).toEqual(['active', null]);
  });

  it('is not what somebody without internet hears, or when Apple just does not answer', async () => {
    const accountId = saveAccount();
    for (const answer of [{ error: true, error_code: -7, error_message: 'no connection to Apple', step: 'init' }, { silent: true }, 503]) {
      world.answers = [answer];
      await signIn();
      restart();
      expect([ctx.appleAccounts.lockOf(appleId), pausedUntil(accountId)]).toEqual([null, null]);
      expect(await signIn()).toBe('signed in');
      later(24 * 60);
    }
  });
});

describe('a saved password that this computer cannot open', () => {
  let accountId: string;
  const lose = (id = accountId) => ctx.db.prepare("UPDATE apple_accounts SET password_encrypted = 'locked with another key' WHERE id = ?").run(id);
  const press = () => ctx.appleAccounts.reauthenticate(accountId).then(() => 'signed in', (error) => `${error.code}: ${error.message}`);
  const WHY = 'SideLink can no longer read the saved password of this Apple Account. Enter it once more.';
  const asksForIt = { status: 'unauthenticated', needs: 'password', waitsBecause: WHY };
  beforeEach(() => {
    accountId = saveAccount();
    lose();
  });

  it('is asked for right away after the update to the new way of signing in, and not only after a press that cannot work', async () => {
    world.identity = null;
    ctx.appleAccounts.waitWithoutIdentity();
    expect(await told(accountId)).toMatchObject({ ...asksForIt, app: expect.stringContaining('Sign in') });
    expect([await press(), await press(), passwords()]).toEqual([`APPLE_DECRYPT_FAILED: ${WHY}`, `APPLE_DECRYPT_FAILED: ${WHY}`, []]);
    expect(await told(accountId)).toMatchObject(asksForIt);
    expect([await signIn(), await told(accountId)]).toEqual(['signed in', expect.objectContaining({ status: 'active', needs: null, waitsBecause: '' })]);
    later(25 * 60);
    expect([await press(), passwords()]).toEqual(['signed in', ['password', 'password']]);
  });

  it('is asked for when a renewal needs it, everybody hears that, and the next one works', async () => {
    const heard: unknown[] = [];
    ctx.appleAccounts.onChange(() => heard.push(listSafeAppleAccounts(ctx)[0].needs));
    expect([await inBackground(accountId), heard.at(-1), passwords()]).toEqual(['APPLE_DECRYPT_FAILED', 'password', []]);
    expect((await told(accountId)).today).toContain(WHY);
    // Nothing tries again by itself.
    expect([await told(accountId), await inBackground(accountId), passwords()]).toEqual([expect.objectContaining(asksForIt), 'APPLE_DECRYPT_FAILED', []]);
    expect(await signIn()).toBe('signed in');
    later(25 * 60);
    expect([await inBackground(accountId), status(accountId)]).toEqual(['signed in', 'active']);
  });

  it('takes no session away that still works, and says what is missing only to somebody who presses', async () => {
    saveSession(ctx.db, accountId, { cookiesJson: '["myacinfo=saved"]', sessionId: 'id' });
    expect([await inBackground(accountId), passwords()]).toEqual(['signed in', []]);
    expect(await press()).toBe(`APPLE_DECRYPT_FAILED: ${WHY}`);
    expect([await told(accountId), await inBackground(accountId)]).toEqual([expect.objectContaining({ status: 'active', needs: null, waitsBecause: '' }), 'signed in']);
    // When Apple ends that session there is nothing left to go on with.
    expect(await ctx.appleAccounts.refreshAuth(accountId, { forceRefresh: true }).catch((error) => error.code)).toBe('APPLE_DECRYPT_FAILED');
    expect(await told(accountId)).toMatchObject(asksForIt);
  });

  it('comes after a lock, which has to end first', async () => {
    noteSignIn(ctx.db, savedAppleIdKey(appleId), { outcome: 'locked' });
    expect([await told(accountId), await press()]).toEqual([expect.objectContaining({ status: 'locked', needs: 'unlock' }), expect.stringMatching(/^APPLE_AUTH_ACCOUNT_LOCKED: /)]);
    expect([await signIn('password', appleId, true), status(accountId)]).toEqual(['signed in', 'active']);
  });

  it.each([['Apple refuses what was typed', -22406, 'APPLE_AUTH_INVALID_CREDENTIALS'], ['Apple does not answer', 503, 'GSA_UNANSWERED']])('goes on being asked for when %s', async (_what, answer, code) => {
    await inBackground(accountId);
    world.answers = [answer];
    expect([await signIn('typed'), await told(accountId)]).toEqual([code, expect.objectContaining(asksForIt)]);
    expect(passwords()).toEqual(['typed']);
  });

  it('is typed once more, and then the code for that sign-in works there and nowhere else', async () => {
    await inBackground(accountId);
    world.wantsCode = true;
    expect(await signIn()).toBe('APPLE_2FA_REQUIRED');
    // The code is for the password that was typed, so the card asks for that one.
    expect(await told(accountId)).toMatchObject({ status: 'requires_2fa', needs: 'password', app: expect.stringContaining('Sign in') });
    // A task of that account says where to enter it.
    expect(await ctx.appleAccounts.complete2FAForAccount(accountId, '123456').catch((error) => error.code)).toBe('APPLE_2FA_OTHER_SIGN_IN');
    await ctx.appleAccounts.submit2FA({ appleId, password: 'password', code: '123456' });
    expect([status(accountId), passwords()]).toEqual(['active', ['password', 'password']]);
  });

  it('says nothing about another account with a password that can be opened', async () => {
    const other = saveAccount('password', B);
    await inBackground(accountId);
    expect([await told(other), await inBackground(other)]).toEqual([expect.objectContaining({ status: 'active', needs: null }), 'signed in']);
  });
});

describe('one line for each address', () => {
  it('two equal presses are one sign-in: one password, one token, one look at the teams, one save', async () => {
    const both = [saveAccount('password', 'owner@example.com'), saveAccount('password', 'Owner@Example.com')];
    const save = vi.spyOn(ctx.db, 'upsertAppleAccount');
    const signedIn: Array<string | undefined> = [];
    ctx.appleAccounts.onChange((id) => { if (id) signedIn.push(id); });
    // Each gets the one they chose.
    const got = await Promise.all([ctx.appleAccounts.reauthenticate(both[0]), ctx.appleAccounts.reauthenticate(both[1]), ctx.appleAccounts.signIn('OWNER@example.com', 'password')]);
    expect(got.map(({ id }) => id)).toEqual([both[0], both[1], both[0]]);
    expect([world.sent.map(({ command }) => command), world.teamLookups, save.mock.calls.length, signedIn]).toEqual([['auth', 'app_tokens'], 1, 2, both]);
    // Also when it does not work.
    later(24 * 60);
    world.answers = [503];
    expect([await Promise.all([signIn(), signIn()]), passwords().length]).toEqual([['GSA_UNANSWERED', 'GSA_UNANSWERED'], 2]);
  });

  it('whoever waited behind a sign-in with the same password has nothing left to do', async () => {
    saveAccount();
    world.wantsCode = true;
    await signIn();
    const press = (code: string) => ctx.appleAccounts.submit2FA({ appleId, password: 'password', code }).then(() => 'signed in', (error) => error.code);
    expect(await Promise.all([press('123456'), press('654321')])).toEqual(['signed in', 'signed in']);
    expect(world.sent.filter(({ command }) => command === '2fa_validate')).toHaveLength(1);
  });

  describe('a press on a saved account is about that account', () => {
    const settled = (work: Promise<unknown>) => work.then(() => 'signed in', (error) => error.code as string);
    /** Somebody types the new password, and Apple's answer about the teams takes its time. */
    const typesNewPassword = async () => {
      let release = () => {};
      world.holdTeams = new Promise((resolve) => { release = resolve; });
      const typed = signIn('new password');
      await vi.waitFor(() => expect(world.isAskingForTeams).toBe(true));
      return { typed, release };
    };

    it('so it is done when somebody has signed in with a new password since, and the older one stays here', async () => {
      const accountId = saveAccount('old password');
      const { typed, release } = await typesNewPassword();
      const pressed = settled(ctx.appleAccounts.reauthenticate(accountId));
      release();
      expect([await typed, await pressed, passwords(), status(accountId)]).toEqual(['signed in', 'signed in', ['new password'], 'active']);
      // A later press is a sign-in of its own, with what is saved then.
      expect([await settled(ctx.appleAccounts.reauthenticate(accountId)), passwords()]).toEqual(['signed in', ['new password', 'new password']]);
    });

    it('also when somebody else typed the older one behind that', async () => {
      const accountId = saveAccount('old password');
      const { typed, release } = await typesNewPassword();
      const older = signIn('old password');
      const pressed = settled(ctx.appleAccounts.reauthenticate(accountId));
      world.answers = [-20101];
      release();
      expect([await typed, await older, await pressed, status(accountId)]).toEqual(['signed in', 'APPLE_AUTH_INVALID_CREDENTIALS', 'signed in', 'active']);
    });

    it('and a code for it has nothing left to do then', async () => {
      const accountId = saveAccount('old password');
      world.wantsCode = true;
      await settled(ctx.appleAccounts.reauthenticate(accountId));
      world.wantsCode = false;
      const { typed, release } = await typesNewPassword();
      const code = settled(ctx.appleAccounts.complete2FAForAccount(accountId, '123456'));
      release();
      expect([await typed, await code, world.sent.filter(({ command }) => command === '2fa_validate')]).toEqual(['signed in', 'signed in', []]);
    });

    it('what it needs is asked when it has its turn: Apple can have refused what is saved by then', async () => {
      const accountId = saveAccount();
      world.answers = [-20283];
      const renewal = inBackground(accountId);
      const pressed = settled(ctx.appleAccounts.reauthenticate(accountId));
      expect([await renewal, await pressed, passwords().length]).toEqual(['APPLE_AUTH_ACCOUNT_NOT_FOUND', 'APPLE_AUTH_ACCOUNT_NOT_FOUND', 1]);
    });

    it.each([['the saved one first', true], ['the typed one first', false]])('with an equal password somebody types at the same time it is one sign-in, also when Apple does not answer: %s', async (_order, isSavedFirst) => {
      const accountId = saveAccount();
      world.answers = [503];
      const press = [() => settled(ctx.appleAccounts.reauthenticate(accountId)), () => signIn()];
      expect([await Promise.all((isSavedFirst ? press : press.reverse()).map((go) => go())), passwords().length]).toEqual([['GSA_UNANSWERED', 'GSA_UNANSWERED'], 1]);
    });
  });

  it('two who ask for another code at once get one, and a later press or another phone is a request of its own', async () => {
    saveAccount();
    world.wantsCode = true;
    await signIn();
    world.sent = [];
    const went = () => world.sent.splice(0).map(({ command, phone_id }: any) => (phone_id ? `SMS to ${phone_id}` : command));
    const [one, other] = await Promise.all([ctx.appleAccounts.resendCode(appleId), ctx.appleAccounts.resendCode(appleId)]);
    expect([one === other, went()]).toEqual([true, ['2fa_trigger']]);
    await ctx.appleAccounts.resendCode(appleId);
    expect(went()).toEqual(['2fa_trigger']);
    await Promise.all([ctx.appleAccounts.requestSMS(appleId, 1), ctx.appleAccounts.requestSMS(appleId, 1), ctx.appleAccounts.requestSMS(appleId, 2)]);
    expect(went()).toEqual(['SMS to 1', 'SMS to 2']);
    // Another code now goes where the last one went.
    await Promise.all([ctx.appleAccounts.resendCode(appleId), ctx.appleAccounts.requestSMS(appleId, 2)]);
    expect(went()).toEqual(['SMS to 2']);
  });

  it.each([
    ['Apple does not say which teams it has', () => { world.hasNoTeamAnswer = true; }, 'APPLE_TEAM_NOT_READ'],
    ['the disk takes nothing', () => { world.meanwhileAt = 'app_tokens'; }, 'CANNOT_SAVE'],
  ])('a code that Apple took is over for every screen when %s, also for an account that is not saved yet', async (_what, happens, why) => {
    world.wantsCode = true;
    await signIn();
    const { id } = ctx.appleAccounts.getCodeRequest(appleId)!;
    const heard: boolean[] = [];
    ctx.appleAccounts.onChange(() => heard.push(ctx.appleAccounts.stateOfCode(id).request !== null));
    happens();
    const code = await ctx.appleAccounts.submit2FA({ appleId, password: 'password', code: '123456' }).catch((error) => error.code);
    expect([code, heard.at(-1), ctx.appleAccounts.stateOfCode(id)]).toEqual([why, false, expect.objectContaining({ request: null, isSignedIn: false })]);
  });

  it('no password goes out with an identity that Apple has refused for somebody else meanwhile', async () => {
    saveAccount();
    later(7);
    let go = () => {};
    world.hold = new Promise((resolve) => { go = resolve; });
    const pressed = signIn();
    await vi.waitFor(() => expect(world.isHeld).toBe(true));
    world.identity = null;
    go();
    expect([await pressed, passwords()]).toEqual(['APPLE_NO_IDENTITY', []]);
    // The next press makes a new one.
    world.hold = null;
    expect([await signIn(), passwords().length]).toEqual(['signed in', 1]);
  });

  describe('when Apple refuses the identity for somebody else meanwhile, and there is a new one by now', () => {
    let release = () => {};
    let accountId: string;
    let other: string;
    beforeEach(() => {
      accountId = saveAccount();
      other = saveAccount('password', B);
      later(7);
    });
    /** The headers that are asked for now come only when `release` says so. Those of everybody after that come at once. */
    const headersLater = async (work: () => Promise<string>) => {
      world.hold = new Promise((resolve) => { release = resolve; });
      const pressed = work();
      await vi.waitFor(() => expect(world.isHeld).toBe(true));
      world.hold = null;
      return { pressed };
    };
    /** The same for Apple's answer. */
    const answerLater = async (command: string, work: () => Promise<string>) => {
      const held = new Promise<void>((resolve) => { release = resolve; });
      let isOut = false;
      world.holdAnswer = (request) => { if (request.command !== command) return null; world.holdAnswer = null; isOut = true; return held; };
      const pressed = work();
      await vi.waitFor(() => expect(isOut).toBe(true));
      return { pressed };
    };
    /** The other account hears that Apple refuses this computer. */
    const refused = async () => {
      later(1);
      world.wantsCode = false;
      world.answers = [-29004];
      world.aboutIdentity = [-29004];
      expect([await signIn('password', B), world.aside]).toEqual(['APPLE_IDENTITY_REFUSED', ['host 0 refused']]);
      world.sent = [];
    };
    /** And signs in again with the next identity. */
    const replaced = async () => {
      await refused();
      later(1);
      expect([await signIn('password', B), status(other)]).toEqual(['signed in', 'active']);
      world.sent = [];
      release();
    };
    const press = (work: Promise<unknown>) => work.then(() => 'done', (error) => error.code as string);
    const code = () => press(ctx.appleAccounts.submit2FA({ appleId, password: 'password', code: '123456' }));
    const waitsForCode = async () => { world.wantsCode = true; expect(await signIn()).toBe('APPLE_2FA_REQUIRED'); later(1); };

    const nothingWentOut = async (pressed: Promise<string>, needs = 'sign-in') => {
      expect([await pressed, world.sent.map(({ command }) => command)]).toEqual(['APPLE_NO_IDENTITY', []]);
      // Only this account waits. The new identity and the other account did nothing wrong.
      expect([status(accountId), (await told(accountId)).needs, status(other), world.identity.host, world.aside]).toEqual(['unauthenticated', needs, 'active', 'host 1', ['host 0 refused']]);
      expect(ctx.appleAccounts.getCodeRequest(appleId)).toBeNull();
      later(1);
      expect([await signIn(), world.sent[0].anisette.machine]).toEqual(['signed in', 'host 1']);
    };

    it('a password does not go out with the one before', async () => {
      const { pressed } = await headersLater(() => signIn());
      await replaced();
      await nothingWentOut(pressed);
    });

    it('nor does the one of a renewal', async () => {
      const { pressed } = await headersLater(() => press(ctx.appleAccounts.refreshAuth(accountId)));
      await replaced();
      await nothingWentOut(pressed);
    });

    it.each([
      ['a code', code], ['the wish for another code', () => press(ctx.appleAccounts.resendCode(appleId))], ['the wish for an SMS', () => press(ctx.appleAccounts.requestSMS(appleId, 1))],
    ])('nor does %s', async (_what, work) => {
      await waitsForCode();
      const { pressed } = await headersLater(work);
      await replaced();
      await nothingWentOut(pressed);
    });

    it('nor does the request for the token, and the password counts as taken', async () => {
      const { pressed } = await answerLater('auth', () => signIn());
      await replaced();
      await nothingWentOut(pressed);
      const ends = ctx.db.listAppleSignIns().map(({ outcome }) => outcome);
      expect([ends.includes('taken'), ends.includes('unanswered')]).toEqual([true, false]);
    });

    it('nor does the request for the first code, and nobody is asked for one', async () => {
      world.wantsCode = true;
      const { pressed } = await answerLater('auth', () => signIn());
      await replaced();
      await nothingWentOut(pressed);
    });

    it('nobody is asked for a code that was on its way then', async () => {
      world.wantsCode = true;
      const { pressed } = await answerLater('2fa_trigger', () => signIn());
      await replaced();
      await nothingWentOut(pressed);
    });

    describe.each([['a new one by now', replaced], ['none yet', async () => { await refused(); release(); }]])('while its own answer is still out, and there is %s', (_which, meanwhile) => {
      const over = async (pressed: Promise<string>) => {
        const shown: boolean[] = [];
        ctx.appleAccounts.onChange(() => shown.push(ctx.appleAccounts.getCodeRequest(appleId) !== null));
        expect([await pressed, world.sent.map(({ command }) => command)]).toEqual(['APPLE_NO_IDENTITY', []]);
        // Every screen hears that there is no code to enter any more, and the account says what helps.
        expect([ctx.appleAccounts.getCodeRequest(appleId), shown.at(-1)]).toEqual([null, false]);
        expect(await told(accountId)).toMatchObject({ status: 'unauthenticated', needs: 'sign-in', waitsBecause: expect.stringContaining('no longer takes the identity of your computer') });
        expect(ctx.db.getAppleAccount(accountId)!.sessionId ?? null).toBeNull();
        later(1);
        expect([await signIn(), status(accountId)]).toEqual(['signed in', 'active']);
      };

      it.each([['right', []], ['wrong', [-21669]], ['not answered', [503]]])('a code that is %s ends the sign-in, and no password follows it', async (_answer, said) => {
        await waitsForCode();
        world.codeAnswers = said;
        const { pressed } = await answerLater('2fa_validate', code);
        await meanwhile();
        await over(pressed);
      });

      it.each([['another code', '2fa_trigger', () => press(ctx.appleAccounts.resendCode(appleId))], ['an SMS', 'sms_2fa', () => press(ctx.appleAccounts.requestSMS(appleId, 1))]])('%s comes too late, whether Apple sent it or not', async (_what, command, work) => {
        for (const said of [[], [503]]) {
          await waitsForCode();
          world.aboutSending = said;
          world.aside = [];
          const { pressed } = await answerLater(command, work);
          await meanwhile();
          await over(pressed);
          // For the next round this is the one that Apple refuses.
          world.identity = { host: 'host 0', takenAt: 'then' };
          later(60);
        }
      });

      const BOTH: Array<[string, () => Promise<string>]> = [['somebody signs in', () => signIn()], ['SideLink signs in by itself', () => press(ctx.appleAccounts.refreshAuth(accountId, { forceRefresh: true }))]];
      it.each(BOTH.flatMap(([who, work]) => ([['right', []], ['not there', [503]]] as Array<[string, number[]]>).map(([answer, said]) => [who, answer, said, work] as const)))('the token only works with the identity that is gone: %s, and it is %s', async (_who, _answer, said, work) => {
        world.tokenAnswers = [...said];
        const { pressed } = await answerLater('app_tokens', work);
        await meanwhile();
        await over(pressed);
      });

      it.each([['signs in', () => signIn()], ['looks after a while whether its session still works', () => press(ctx.appleAccounts.refreshAuth(accountId))]])('nor is anything saved when it waits for the teams: an account that %s', async (_what, work) => {
        if (_what !== 'signs in') saveSession(ctx.db, accountId, { cookiesJson: JSON.stringify(['myacinfo=old']), sessionId: 'old' });
        later(25 * 60);
        let teams = () => {};
        world.holdTeams = new Promise((resolve) => { teams = resolve; });
        world.isAskingForTeams = false;
        const pressed = work();
        await vi.waitFor(() => expect(world.isAskingForTeams).toBe(true));
        world.holdTeams = null;
        release = teams;
        await meanwhile();
        await over(pressed);
      });
    });

    const BECAUSE_OF_THE_COMPUTER = { status: 'unauthenticated', needs: 'sign-in', waitsBecause: expect.stringContaining('no longer takes the identity of your computer') };

    it.each([['in time', 0], ['when its time has run out since', 30]])('an account that had waited for something else before says so as well, %s', async (_when, minutes) => {
      ctx.db.updateAppleAccountStatus(accountId, 'unauthenticated', 'GSA_UNANSWERED');
      await waitsForCode();
      const { pressed } = await answerLater('2fa_validate', code);
      later(minutes);
      await refused();
      release();
      expect([await pressed, await told(accountId)]).toEqual(['APPLE_NO_IDENTITY', expect.objectContaining(BECAUSE_OF_THE_COMPUTER)]);
    });

    it.each([['its own sign-in', false], ['the sign-in after its own code', true]])('and when Apple refuses the computer at %s', async (_what, hasCode) => {
      ctx.db.updateAppleAccountStatus(accountId, 'unauthenticated', 'GSA_UNANSWERED');
      if (hasCode) await waitsForCode();
      world.answers = [-29004];
      world.aboutIdentity = [-29004];
      expect([await (hasCode ? code() : signIn()), await told(accountId)]).toEqual(['APPLE_IDENTITY_REFUSED', expect.objectContaining(BECAUSE_OF_THE_COMPUTER)]);
    });

    it.each([['at once', false], ['while somebody else has a new identity by now', true]])('but one whose saved password cannot work goes on asking for another one: %s', async (_when, isReplaced) => {
      ctx.db.updateAppleAccountStatus(accountId, 'session_expired', 'APPLE_AUTH_INVALID_CREDENTIALS');
      world.answers = [-29004];
      world.aboutIdentity = [-29004];
      if (!isReplaced) expect(await signIn('the new one')).toBe('APPLE_IDENTITY_REFUSED');
      else {
        world.answers = [];
        const { pressed } = await answerLater('auth', () => signIn('the new one'));
        await replaced();
        expect(await pressed).toBe('APPLE_NO_IDENTITY');
      }
      expect(await told(accountId)).toMatchObject({ needs: 'password', waitsBecause: expect.stringContaining('password') });
    });

    describe('a renewal that asks whether its session still works', () => {
      const askedLater = async () => {
        saveSession(ctx.db, accountId, { cookiesJson: JSON.stringify(['myacinfo=old']), sessionId: 'old' });
        later(25 * 60);
        world.holdTeams = new Promise((resolve) => { release = resolve; });
        world.isAskingForTeams = false;
        world.teamLookups = 0;
        const pressed = press(ctx.appleAccounts.refreshAuth(accountId));
        await vi.waitFor(() => expect(world.isAskingForTeams).toBe(true));
        world.holdTeams = null;
        return { pressed };
      };

      it('sends no password by itself when Apple says no', async () => {
        world.teamsSaid = [new ProvisioningError('APPLE_SESSION_EXPIRED', 'Your Apple session has expired.')];
        const { pressed } = await askedLater();
        await replaced();
        await nothingWentOut(pressed);
      });

      it('does not ask once more with the new identity when Apple gives no clear answer', async () => {
        world.teamsSaid = [new AppleNoAnswerError('HTTP 503')];
        const { pressed } = await askedLater();
        await refused();
        world.identity = { host: 'host 1', takenAt: 'now' };
        world.teamLookups = 0;
        release();
        expect([await pressed, world.teamLookups, await told(accountId)]).toEqual(['APPLE_NO_IDENTITY', 0, expect.objectContaining(BECAUSE_OF_THE_COMPUTER)]);
      });
    });

    it('a renewal asks nothing when the file with the identity is gone', async () => {
      saveSession(ctx.db, accountId, { cookiesJson: JSON.stringify(['myacinfo=old']), sessionId: 'old' });
      later(25 * 60);
      world.identity = null;
      expect([await press(ctx.appleAccounts.refreshAuth(accountId)), world.teamLookups, world.sent]).toEqual(['APPLE_NO_IDENTITY', 0, []]);
      expect(await told(accountId)).toMatchObject(BECAUSE_OF_THE_COMPUTER);
    });

    it('nor does an installation send one whose session Apple has ended with that', async () => {
      saveSession(ctx.db, accountId, { cookiesJson: JSON.stringify(['myacinfo=old']), sessionId: 'old' });
      const pressed = press(ctx.appleAccounts.withDevClient(accountId, async () => {
        await replaced();
        throw new ProvisioningError('APPLE_SESSION_EXPIRED', 'Your Apple session has expired.');
      }));
      await nothingWentOut(pressed);
    });

    it('a code is over with its own identity, also when another one is saved by then', async () => {
      await waitsForCode();
      const { id } = ctx.appleAccounts.getCodeRequest(appleId)!;
      world.wantsCode = false;
      world.answers = [-29004];
      world.aboutIdentity = [-29004];
      const { pressed } = await answerLater('auth', () => signIn('password', B));
      // Somebody puts another data folder in the place of this one. Then Apple refuses the one from before.
      world.identity = { host: 'host of another folder', takenAt: 'then' };
      release();
      expect([await pressed, world.aside]).toEqual(['APPLE_IDENTITY_REFUSED', []]);
      expect([ctx.appleAccounts.getCodeRequest(appleId), ctx.appleAccounts.stateOfCode(id).request]).toEqual([null, null]);
    });

    it('every code is over when the file with the identity is gone', async () => {
      world.wantsCode = true;
      expect(await signIn('password', 'new@example.com')).toBe('APPLE_2FA_REQUIRED');
      await waitsForCode();
      world.identity = null;
      later(1);
      expect(await press(ctx.appleAccounts.refreshAuth(other))).toBe('APPLE_NO_IDENTITY');
      expect(['new@example.com', appleId].map((address) => ctx.appleAccounts.getCodeRequest(address))).toEqual([null, null]);
      expect(await told(accountId)).toMatchObject({ status: 'unauthenticated', needs: 'sign-in' });
    });

    it('a lock that the answer brings says more than that', async () => {
      await waitsForCode();
      world.codeAnswers = [-20209];
      const { pressed } = await answerLater('2fa_validate', code);
      await replaced();
      expect([await pressed, status(accountId), ctx.appleAccounts.getCodeRequest(appleId)]).toEqual(['APPLE_AUTH_ACCOUNT_LOCKED', 'locked', null]);
    });

    it('so does a pause, and the code is gone for good with that', async () => {
      await waitsForCode();
      world.codeAnswers = [429];
      const { pressed } = await answerLater('2fa_validate', code);
      await replaced();
      expect([await pressed, ctx.appleAccounts.getCodeRequest(appleId)]).toEqual(['APPLE_WANTS_A_PAUSE', null]);
      // When Apple refuses the next identity as well, nobody is told about this one again.
      expect([...closeEveryCodeRequest()]).toEqual([]);
    });

    it('and when Apple refuses it there too, nobody asks about the new one', async () => {
      world.answers = [-29004];
      const { pressed } = await answerLater('auth', () => signIn());
      await replaced();
      await nothingWentOut(pressed);
    });
  });

  it('everything of one sign-in goes out with one identity, whatever the file says meanwhile', async () => {
    const accountId = saveAccount();
    world.wantsCode = true;
    expect(await signIn()).toBe('APPLE_2FA_REQUIRED');
    // Somebody puts another data folder in the place of this one.
    world.identity = { host: 'host of another folder', takenAt: 'then' };
    later(1);
    await ctx.appleAccounts.resendCode(appleId);
    await ctx.appleAccounts.requestSMS(appleId, 1);
    await ctx.appleAccounts.submit2FA({ appleId, password: 'password', code: '123456' });
    expect(world.sent.map(({ command, anisette }) => [command, anisette.machine])).toEqual(['auth', '2fa_trigger', '2fa_trigger', 'sms_2fa', '2fa_validate', 'auth', 'app_tokens'].map((command) => [command, 'host 0']));
    expect(status(accountId)).toBe('active');
  });

  it('a code for an address that is not saved yet is over as well when the identity is gone', async () => {
    saveAccount('password', B);
    world.wantsCode = true;
    expect(await signIn('password', 'new@example.com')).toBe('APPLE_2FA_REQUIRED');
    const { id } = ctx.appleAccounts.getCodeRequest('new@example.com')!;
    const heard: boolean[] = [];
    ctx.appleAccounts.onChange(() => heard.push(ctx.appleAccounts.stateOfCode(id).request !== null));
    world.answers = [-29004];
    world.aboutIdentity = [-29004];
    expect(await signIn('password', B)).toBe('APPLE_IDENTITY_REFUSED');
    expect([ctx.appleAccounts.stateOfCode(id).request, heard.at(-1)]).toEqual([null, false]);
  });

  it('a renewal that comes while somebody signs in takes what that brings', async () => {
    const accountId = saveAccount();
    const [now, session] = await Promise.all([signIn(), ctx.appleAccounts.refreshAuth(accountId)]);
    expect([now, session.sessionToken, passwords().length]).toEqual(['signed in', 'token 2', 1]);
    // And the other way round.
    later(25 * 60);
    await Promise.all([ctx.appleAccounts.refreshAuth(accountId, { forceRefresh: true }), signIn()]);
    expect(passwords().length).toBe(2);
    // Also when Apple has just ended its session. Another sign-in would be too soon, and would end this one.
    later(24 * 60);
    const [again, forced] = await Promise.all([signIn(), ctx.appleAccounts.refreshAuth(accountId, { forceRefresh: true })]);
    expect([again, forced.sessionToken, passwords().length, status(accountId)]).toEqual(['signed in', 'token 6', 3, 'active']);
  });

  it('an older sign-in takes nothing from an account that somebody has added again since, and that one does not share it', async () => {
    const old = saveAccount();
    let release = () => {};
    world.holdTeams = new Promise((resolve) => { release = resolve; });
    const older = signIn();
    await vi.waitFor(() => expect(world.isAskingForTeams).toBe(true));
    ctx.appleAccounts.remove(old);
    world.teams = ['ANOTHER'];
    const added = saveAccount('new password');
    const newer = signIn('password');
    release();
    expect([await older, await newer]).toEqual(['APPLE_ACCOUNT_NOT_FOUND', 'signed in']);
    expect([passwords(), ctx.appleAccounts.list().map(({ id }) => id), ctx.db.getAppleAccount(added)!.teamId]).toEqual([['password', 'password'], [added], 'ANOTHER']);
  });

  it('an account keeps its team, and the sign-in counts, when Apple does not say which teams it has', async () => {
    const accountId = saveAccount();
    world.hasNoTeamAnswer = true;
    expect([await signIn(), ctx.db.getAppleAccount(accountId)]).toEqual(['signed in', expect.objectContaining({ status: 'active', teamId: 'TEAM', accountType: 'free' })]);
    // Somebody new has none to keep.
    expect([await signIn('password', B), ctx.appleAccounts.list().length]).toEqual(['APPLE_TEAM_NOT_READ', 1]);
  });
});

describe('a clock that was wrong', () => {
  const day = 24 * 60;

  it('keeps nobody out longer than the limit itself', async () => {
    later(30 * day);
    world.answers = [-22406, 429];
    await signIn('wrong');
    await signIn('another', 'second@example.com');
    vi.setSystemTime(new Date('2027-01-05T10:00:00'));
    expect(pausedUntil(saveAccount())).toBe(Date.now() + 60 * 60_000);
    await expect(ctx.appleAccounts.signIn(appleId, 'wrong')).rejects.toMatchObject({ code: 'APPLE_AUTH_SAME_PASSWORD', action: expect.stringContaining('10:00 AM on Wednesday, January 6') });
    later(30);
    restart();
    // It does not move on with every look.
    later(31);
    expect(await signIn('right')).toBe('signed in');
    later(day - 60);
    expect(await signIn('wrong')).toBe('signed in');
  });

  it('takes no sign-in away when it goes forward and back', async () => {
    world.answers = [-22406, -22406, -22406];
    for (const password of ['one', 'two', 'three']) await signIn(password);
    later(day + 1);
    await signIn('password', 'second@example.com');
    later(-day);
    expect([await signIn('four'), passwords().length]).toEqual(['APPLE_SIGN_IN_PAUSED', 4]);
  });
});

describe('a clock that somebody sets while SideLink runs', () => {
  const day = 24 * 60;

  it.each([25 * 60, 365 * day, -25 * 60, -365 * day])('frees nothing and holds nothing longer, by %d minutes: a wrong password, and the sign-ins of an hour', async (minutes) => {
    const accountId = saveAccount();
    world.answers = [-22406];
    await signIn();
    for (const password of ['one', 'two']) await signIn(password);
    later(10);
    const left = pausedUntil(accountId)! - Date.now();
    expect(left).toBe(50 * 60_000);
    world.sent = [];
    setClock(minutes);
    expect(pausedUntil(accountId)! - Date.now()).toBe(left);
    expect([await signIn('three'), passwords()]).toEqual(['APPLE_SIGN_IN_PAUSED', []]);
    later(51);
    expect([await signIn(), passwords()]).toEqual(['APPLE_AUTH_SAME_PASSWORD', []]);
    later(23 * 60);
    expect([await signIn(), passwords()]).toEqual(['signed in', ['password']]);
  });

  it.each([25 * 60, -25 * 60])('and while Apple answers, by %d minutes: a pause lasts exactly an hour from the answer on', async (minutes) => {
    const accountId = saveAccount();
    world.answers = [429];
    Object.assign(world, { meanwhileAt: 'auth', meanwhile: () => setClock(minutes) });
    expect(await signIn()).toBe('APPLE_WANTS_A_PAUSE');
    expect(pausedUntil(accountId)! - Date.now()).toBe(60 * 60_000);
    world.meanwhileAt = '';
    later(59);
    expect(await signIn('password', 'somebody.else@example.com')).toBe('APPLE_SIGN_IN_PAUSED');
    later(2);
    expect(await signIn()).toBe('signed in');
  });

  it.each([25 * 60, -25 * 60])('and while a code is open, by %d minutes: it lasts ten minutes, not less and not a day', async (minutes) => {
    world.wantsCode = true;
    expect(await signIn()).toBe('APPLE_2FA_REQUIRED');
    later(1);
    setClock(minutes);
    later(8);
    expect(ctx.appleAccounts.getCodeRequest(appleId)).not.toBeNull();
    later(2);
    expect(ctx.appleAccounts.getCodeRequest(appleId)).toBeNull();
  });

  it('makes no day out of a minute for a renewal either', async () => {
    const accountId = saveAccount();
    expect(await inBackground(accountId)).toBe('signed in');
    const again = () => ctx.appleAccounts.refreshAuth(accountId, { forceRefresh: true }).then(() => 'signed in', (error) => error.code as string);
    setClock(25 * 60);
    expect([await again(), passwords().length]).toEqual(['APPLE_SESSION_ENDED', 1]);
  });

  it('is not what happens when a computer wakes up or its clock is put right by some seconds', async () => {
    saveAccount();
    world.answers = [-22406];
    await signIn();
    setClock(0.5);
    later(day);
    expect(await signIn()).toBe('signed in');
  });
});

describe('one account for one address', () => {
  it('also when it is added twice at the same moment with other capitals', async () => {
    expect(await Promise.all([signIn('password', 'owner@example.com'), signIn('password', 'Owner@Example.com')])).toEqual(['signed in', 'signed in']);
    expect([passwords().length, ctx.db.listAppleAccounts().length]).toEqual([1, 1]);
  });

  it('and a stop, like a sign-in, counts for both rows an older version saved', async () => {
    const both = [saveAccount('password', 'owner@example.com'), saveAccount('password', 'Owner@Example.com')];
    world.answers = [503];
    await inBackground(both[0]);
    expect(both.map(status)).toEqual(['unauthenticated', 'unauthenticated']);
    later(25 * 60);
    await inBackground(both[1]);
    expect(passwords()).toHaveLength(1);
    await ctx.appleAccounts.reauthenticate(both[1]);
    expect([both.map(status), ctx.db.listAppleAccounts().length]).toEqual([['active', 'active'], 2]);
    await Promise.all(both.map((id) => inBackground(id)));
    expect(passwords()).toHaveLength(2);
  });

  it('but of two such rows the one that was chosen is given back, with and without a code, and tasks of both go on', async () => {
    const older = saveAccount('password', 'owner@example.com');
    later(1);
    const newer = saveAccount('password', 'Owner@Example.com');
    const heard: unknown[] = [];
    ctx.appleAccounts.onChange((signedIn) => { if (signedIn) heard.push(signedIn); });
    for (const chosen of [older, newer]) {
      heard.length = 0;
      later(24 * 60);
      expect((await ctx.appleAccounts.reauthenticate(chosen)).id).toBe(chosen);
      expect([...heard].sort()).toEqual([older, newer].sort());
      later(24 * 60);
      world.wantsCode = true;
      await ctx.appleAccounts.reauthenticate(chosen).catch(() => {});
      expect((await ctx.appleAccounts.complete2FAForAccount(chosen, '123456')).id).toBe(chosen);
    }
    later(24 * 60);
    expect((await ctx.appleAccounts.signIn('owner@example.com', 'password')).id).toBe(older);
    later(24 * 60);
    expect((await ctx.appleAccounts.signIn('Owner@Example.com', 'password')).id).toBe(newer);
  });
});

describe('an account that is removed while it signs in', () => {
  let release: () => void;
  const hold = (what: 'hold' | 'holdTeams') => { world[what] = new Promise((resolve) => { release = resolve; }); };
  const answered = () => vi.waitFor(() => expect(world.isAskingForTeams).toBe(true));
  const letGo = () => { Object.assign(world, { hold: null, holdTeams: null, isAskingForTeams: false }); release(); };
  const result = (work: Promise<unknown>) => work.then(() => 'signed in', (error) => error.code as string);

  it.each(['with the saved password', 'with a typed one', 'with a code'])('stays away: %s', async (how) => {
    const accountId = saveAccount();
    world.wantsCode = how === 'with a code';
    if (world.wantsCode) expect(await signIn()).toBe('APPLE_2FA_REQUIRED');
    hold('holdTeams');
    const late = result(how === 'with a code' ? ctx.appleAccounts.submit2FA({ appleId, password: 'password', code: '123456' })
      : how === 'with a typed one' ? ctx.appleAccounts.signIn(appleId, 'password') : ctx.appleAccounts.reauthenticate(accountId));
    await answered();
    ctx.appleAccounts.remove(accountId);
    letGo();
    expect([await late, ctx.appleAccounts.list()]).toEqual(['APPLE_ACCOUNT_NOT_FOUND', []]);
    // Adding it again is somebody's own wish.
    expect([await signIn(), ctx.appleAccounts.list().length]).toEqual(['signed in', 1]);
  });

  it('is not asked for a code either', async () => {
    const accountId = saveAccount();
    world.wantsCode = true;
    // The headers of a minute ago would go out without waiting.
    later(1);
    hold('hold');
    const late = result(ctx.appleAccounts.reauthenticate(accountId));
    await vi.waitFor(() => expect(world.isHeld).toBe(true));
    ctx.appleAccounts.remove(accountId);
    letGo();
    expect([await late, ctx.appleAccounts.list()]).toEqual(['APPLE_ACCOUNT_NOT_FOUND', []]);
  });

  it('stays away also when it goes while Apple checks the code', async () => {
    const accountId = saveAccount();
    world.wantsCode = true;
    await signIn();
    later(1);
    hold('hold');
    const late = result(ctx.appleAccounts.submit2FA({ appleId, password: 'password', code: '123456' }));
    await vi.waitFor(() => expect(world.isHeld).toBe(true));
    ctx.appleAccounts.remove(accountId);
    letGo();
    expect([await late, ctx.appleAccounts.list()]).toEqual(['APPLE_ACCOUNT_NOT_FOUND', []]);
  });

  it.each([[0, 'the password'], [1, 'the password'], [0, 'a code'], [1, 'a code']] as const)('takes nothing from another one with the same address, and only that one is signed in: %d, with %s', async (removed, how) => {
    const both = [saveAccount('password', 'owner@example.com'), saveAccount('password', 'Owner@Example.com')];
    world.wantsCode = how === 'a code';
    if (world.wantsCode) await ctx.appleAccounts.reauthenticate(both[0]).catch(() => {});
    hold('holdTeams');
    const late = result(how === 'a code' ? ctx.appleAccounts.complete2FAForAccount(both[0], '123456') : ctx.appleAccounts.reauthenticate(both[0]));
    await answered();
    ctx.appleAccounts.remove(both[removed]);
    letGo();
    expect([await late, ctx.appleAccounts.list().map(({ id, status: now }) => [id, now])]).toEqual([removed === 0 ? 'APPLE_ACCOUNT_NOT_FOUND' : 'signed in', [[both[1 - removed], 'active']]]);
    expect(await signIn('password', B)).toBe('signed in');
  });
});

describe('the team an app was installed with', () => {
  const installWith = (accountId: string, teamId: string) => {
    const app = { id: `app of ${accountId}`, accountId, deviceUdid: 'phone', ipaId: 'ipa', bundleId: 'com.saved', originalBundleId: 'com.demo', appName: 'Demo' };
    const installRecipe = { version: 1, accountId, teamId, deviceUdid: 'phone', originalBundleId: 'com.demo', effectiveBundleId: 'com.saved', bundleIdStrategy: 'deterministic', includeExtensions: false, extensions: [], customDisplayName: null, displayName: 'Demo', entitlementPolicy: 'profile-constrained-v1', artifact: { ipaId: 'ipa', sha256: 'a'.repeat(64), bundleVersion: '1', bundleShortVersion: '1' } };
    return { ...app, installRecipe } as any;
  };
  const team = (accountId: string) => { const { teamId, teamName } = ctx.db.getAppleAccount(accountId)!; return [teamId, teamName]; };

  it('stays, in whatever order Apple lists them, for each saved account its own', async () => {
    const [first, second] = [saveAccount('password', 'owner@example.com'), saveAccount('password', 'Owner@Example.com')];
    vi.spyOn(ctx.db, 'listInstalledApps').mockReturnValue([installWith(second, 'OTHER')]);
    world.teams = ['THIRD', 'OTHER', 'TEAM'];
    await ctx.appleAccounts.reauthenticate(first);
    expect([team(first), team(second)]).toEqual([['TEAM', 'Team'], ['OTHER', 'Another team']]);
  });

  it('makes way only when Apple no longer lists it, also when Apple is just asked whether the session works', async () => {
    const accountId = saveAccount();
    vi.spyOn(ctx.db, 'listInstalledApps').mockReturnValue([installWith(accountId, 'TEAM')]);
    await ctx.appleAccounts.reauthenticate(accountId);
    for (const [teams, expected, said] of [[['OTHER', 'TEAM'], 'TEAM', 'signed in'], [['OTHER'], 'OTHER', 'signed in'], [['OTHER', 'TEAM'], 'TEAM', 'signed in'], [[], 'TEAM', 'APPLE_NO_TEAM']] as const) {
      world.teams = [...teams];
      later(24 * 60);
      restart();
      vi.spyOn(ctx.db, 'listInstalledApps').mockReturnValue([installWith(accountId, 'TEAM')]);
      expect(await inBackground(accountId)).toBe(said);
      expect(team(accountId)[0]).toBe(expected);
    }
    // An empty list means the same as when somebody signs in.
    expect(ctx.appleAccounts.get(accountId)).toMatchObject({ status: 'unauthenticated', statusReason: 'APPLE_NO_TEAM' });
    expect(passwords()).toHaveLength(1);
  });

  const now = () => new Date().toISOString();
  const installed = (accountId: string, teamId: string, id = 'app') => {
    fs.writeFileSync(path.join(root, 'demo.ipa'), 'x');
    ctx.db.saveIpa({ id: 'ipa', filename: 'demo.ipa', originalName: 'Demo.ipa', filePath: path.join(root, 'demo.ipa'), fileSize: 1, bundleId: 'com.demo', bundleName: 'Demo', bundleVersion: '1', bundleShortVersion: '1', minOsVersion: null, iconData: null, entitlements: {}, warnings: [], extensions: [], uploadedAt: now() });
    const app = installWith(accountId, teamId);
    app.bundleId = app.installRecipe.effectiveBundleId = `com.${id}`;
    ctx.db.upsertInstalledApp({ ...app, id, status: 'active', appVersion: '1', certificateId: 'c', profileId: 'p', signedIpaPath: '/signed.ipa', installedAt: now(), expiresAt: new Date(Date.now() + 20 * 60 * 60_000).toISOString() });
  };

  it('is one of two that Apple lists: the apps of the other one cannot be renewed, and that is what they say', async () => {
    const accountId = saveAccount();
    installed(accountId, 'TEAM', 'mine');
    installed(accountId, 'OTHER', 'theirs');
    world.teams = ['OTHER', 'TEAM'];
    await ctx.appleAccounts.reauthenticate(accountId);
    expect(team(accountId)[0]).toBe('TEAM');
    expect(Object.fromEntries(ctx.scheduler.getAutoRefreshStates().map(({ installedAppId, nextStep }) => [installedAppId, nextStep]))).toEqual({ mine: expect.not.stringContaining('team'), theirs: installAgainText('other-team') });
  });

  it('is gone: every place says what helps, nothing is tried again, and it is over when Apple lists it again', async () => {
    const accountId = saveAccount();
    installed(accountId, 'TEAM');
    world.teams = ['OTHER'];
    await ctx.appleAccounts.reauthenticate(accountId);
    for (const isRestarted of [false, true]) {
      if (isRestarted) restart();
      const [state] = ctx.scheduler.getAutoRefreshStates();
      expect(state).toMatchObject({ isDue: true, needsRefresh: false, waitsFor: null, nextTryAt: null, nextStep: installAgainText('other-team') });
      expect(await readToday(ctx)).toContain(installAgainText('other-team'));
      // A press on the phone ends with the whole sentence, and "Renew all" leaves it out and sends people to Today.
      const pressed = { id: 'job', operation: 'refresh', status: 'failed', currentStep: 'provision', steps: [], error: installAgainText('other-team'), accountId, installedAppId: state.installedAppId, revision: 1, createdAt: now(), updatedAt: now() } as any;
      expect(projectHelperJob(ctx, pressed).detail).toBe(installAgainText('other-team'));
      expect(await triggerRefreshAllActiveApps(ctx)).toMatchObject({ triggered: 0, needsReview: 1, errors: [] });
      // An older phone app would call it a review, and there is none.
      expect(projectHelperInstalledApp(ctx.db.listInstalledApps()[0])).toMatchObject({ mustInstallAgain: 'other-team', installAgainText: installAgainText('other-team'), renewalRepairRequired: false });
      expect(projectHelperAutoRefreshState(state, true).nextStep).toBe(state.nextStep);
    }
    world.teams = ['OTHER', 'TEAM'];
    later(60);
    await ctx.appleAccounts.reauthenticate(accountId);
    expect(ctx.scheduler.getAutoRefreshStates()[0]).toMatchObject({ needsRefresh: true });
  });
});

describe('what an earlier version saved about an account', () => {
  it.each(['requires_2fa', 'locked'] as const)('%s only says that the last sign-in did not end well', async (saved) => {
    const accountId = saveAccount();
    ctx.db.updateAppleAccountStatus(accountId, saved, null);
    expect(await told(accountId)).toMatchObject({ status: 'unauthenticated', needs: 'sign-in' });
    expect([await inBackground(accountId), passwords()]).toEqual(['APPLE_NOT_SIGNED_IN', []]);
    expect((await ctx.appleAccounts.reauthenticate(accountId)).status).toBe('active');
  });
});

describe('one account always has the same identity', () => {
  it('and no other one is made when Apple refuses a sign-in but not the identity', async () => {
    const accountId = saveAccount();
    world.answers = [-22410];
    expect(await signIn()).toBe('APPLE_REFUSES_IDENTITY');
    expect([world.made, world.aside, world.identity, status(accountId)]).toEqual([0, [], TAKEN, 'unauthenticated']);
  });

  it('until Apple refuses it for certain: then everybody waits, reads why, and the next press makes one', async () => {
    const [first, second] = [saveAccount(), saveAccount('password', 'second@example.com')];
    world.answers = [-29004];
    world.aboutIdentity = [-29004];
    expect(await inBackground(first)).toBe('APPLE_IDENTITY_REFUSED');
    expect([world.made, world.aside, status(first), status(second)]).toEqual([0, ['host 0 refused'], 'unauthenticated', 'unauthenticated']);
    expect(await readToday(ctx)).toContain('Apple no longer takes the identity of your computer. SideLink makes a new one when you sign in, and Apple asks for a new code.');
    await inBackground(second);
    expect(world.made).toBe(0);
    await signIn();
    expect([world.made, status(first), status(second)]).toEqual([1, 'active', 'unauthenticated']);
  });

  it('also when Apple refuses it to two accounts at the same moment', async () => {
    const [first, second] = [saveAccount('one', 'one@example.com'), saveAccount('two', 'two@example.com')];
    world.answers = [-29004, -29004];
    world.aboutIdentity = [-29004, -29004];
    expect(await Promise.all([signIn('one', 'one@example.com'), signIn('two', 'two@example.com')])).toEqual(['APPLE_IDENTITY_REFUSED', 'APPLE_IDENTITY_REFUSED']);
    expect([world.aside, status(first), status(second)]).toEqual([['host 0 refused'], 'unauthenticated', 'unauthenticated']);
  });

  it('and after an update from the older kind, everybody hears about the new code before anything is asked', async () => {
    const accountId = saveAccount();
    saveSession(ctx.db, accountId, { cookiesJson: '["myacinfo=old"]', sessionId: 'old' });
    world.identity = null;
    restart();
    expect(status(accountId)).toBe('unauthenticated');
    expect(await readToday(ctx)).toContain('SideLink signs in to Apple in a new way. Apple asks for a new code once. Your apps and certificates stay.');
    await inBackground(accountId);
    expect([world.sent, world.made]).toEqual([[], 0]);
    expect(ctx.db.getAppleAccount(accountId)!.sessionId).toBeFalsy();
  });
});

describe('a wrong password', () => {
  it.each([-22406, -20101])('is not sent twice (%d), also after a restart, and is possible again a day later', async (number) => {
    world.answers = [number];
    await signIn('wrong');
    restart();
    const error = await ctx.appleAccounts.signIn(appleId, 'wrong').catch((problem) => problem);
    expect(error).toMatchObject({ code: 'APPLE_AUTH_SAME_PASSWORD', message: expect.stringContaining('10:00 AM'), action: expect.stringContaining('10:00 AM on Wednesday, January 6') });
    expect(passwords()).toEqual(['wrong']);
    expect(await signIn('right')).toBe('signed in');
    later(24 * 60);
    await signIn('wrong');
    expect(passwords()).toEqual(['wrong', 'right', 'wrong']);
  });

  it('that was saved is never used again, whoever asks', async () => {
    const accountId = saveAccount('wrong');
    world.answers = [-22406];
    await inBackground(accountId);
    expect(status(accountId)).toBe('session_expired');
    for (let day = 0; day < 3; day += 1) {
      later(24 * 60 + 1);
      restart();
      await inBackground(accountId);
      await ctx.appleAccounts.reauthenticate(accountId).catch(() => {});
    }
    expect(passwords()).toEqual(['wrong']);
    expect(await signIn('right')).toBe('signed in');
    expect(status(accountId)).toBe('active');
  });

  it('that somebody typed does not end a sign-in that works', async () => {
    const accountId = saveAccount();
    await inBackground(accountId);
    world.answers = [-22406];
    await signIn('typed wrong');
    expect([status(accountId), await inBackground(accountId)]).toEqual(['active', 'signed in']);
  });

  it('is not readable in the database', async () => {
    world.answers = [-22406];
    await signIn('a wrong password');
    const saved = fs.readdirSync(root).filter((name) => name.startsWith('sidelink.sqlite')).map((name) => fs.readFileSync(path.join(root, name), 'latin1')).join('');
    expect(saved).not.toContain('a wrong password');
  });

  it('and a capital letter in the address does not make a right one wrong', async () => {
    await signIn('password', ' Owner@Example.com ');
    expect(world.sent[0].username).toBe('owner@example.com');
  });
});

describe('a locked account', () => {
  it('ends everything until its owner says that it is unlocked', async () => {
    const accountId = saveAccount();
    world.answers = [-20209];
    expect(await inBackground(accountId)).toBe('APPLE_AUTH_ACCOUNT_LOCKED');
    expect(status(accountId)).toBe('locked');
    for (let day = 0; day < 3; day += 1) {
      later(24 * 60 + 1);
      restart();
      for (const attempt of [inBackground(accountId), signIn(), signIn('another'), ctx.appleAccounts.reauthenticate(accountId).catch((error) => error.code)]) expect(await attempt).toBe('APPLE_AUTH_ACCOUNT_LOCKED');
    }
    expect(passwords()).toHaveLength(1);
    expect(await readToday(ctx)).toContain('Unlock it at iforgot.apple.com');
    expect(await signIn('new password', appleId, true)).toBe('signed in');
    expect(status(accountId)).toBe('active');
  });

  it('is locked again when Apple says so again', async () => {
    world.answers = [-20209, -20209];
    await signIn();
    expect(await signIn('password', appleId, true)).toBe('APPLE_AUTH_ACCOUNT_LOCKED');
    expect(await signIn()).toBe('APPLE_AUTH_ACCOUNT_LOCKED');
    expect(passwords()).toHaveLength(2);
  });

  it('needs a new word from its owner for each lock, also when an old page still has the one before', async () => {
    const unlock = (lock: number | null) => ctx.appleAccounts.signIn(appleId, 'password', lock).then(() => 'signed in', (error) => error.code as string);
    world.answers = [-20209, -20209];
    await signIn();
    const first = ctx.appleAccounts.lockOf(appleId)!.number;
    expect(await unlock(first)).toBe('APPLE_AUTH_ACCOUNT_LOCKED');
    const second = ctx.appleAccounts.lockOf(appleId)!.number;
    expect(second).not.toBe(first);
    expect([await unlock(first), passwords().length]).toEqual(['APPLE_AUTH_ACCOUNT_LOCKED', 2]);
    expect([await unlock(second), passwords().length]).toEqual(['signed in', 3]);
    // SideLink keeps only the newest sign-ins. An old lock does not come back when the one that ended it goes.
    for (let day = 0; day < 12; day += 1) {
      later(24 * 60);
      expect(await signIn()).toBe('signed in');
    }
  });

  it('stays locked when that sign-in did not go out', async () => {
    const accountId = saveAccount();
    world.answers = [-20209];
    await signIn();
    world.answers = [{ error: true, error_code: -7, error_message: 'no connection to Apple', step: 'init' }, 429];
    expect(await signIn('password', appleId, true)).toBe('GSA_NOT_REACHED');
    await signIn('password', 'second@example.com');
    expect(await signIn('password', appleId, true)).toBe('APPLE_SIGN_IN_PAUSED');
    expect([status(accountId), ctx.appleAccounts.lockOf(appleId)]).toEqual(['locked', { number: expect.any(Number), isCertain: true }]);
    later(61);
    expect(await signIn('password', appleId, true)).toBe('signed in');
  });

  it('is also noticed when Apple says it to the code, and no new code is asked for', async () => {
    const accountId = saveAccount();
    world.wantsCode = true;
    await inBackground(accountId);
    world.codeAnswers = [-20209];
    await expect(ctx.appleAccounts.complete2FAForAccount(accountId, '123456')).rejects.toMatchObject({ code: 'APPLE_AUTH_ACCOUNT_LOCKED' });
    expect([status(accountId), ctx.appleAccounts.getCodeRequest(appleId)]).toEqual(['locked', null]);
    // Somebody else types the code now. That it is over would say less.
    await expect(ctx.appleAccounts.submit2FA({ appleId, password: 'password', code: '123456' })).rejects.toMatchObject({ code: 'APPLE_AUTH_ACCOUNT_LOCKED' });
    restart();
    expect(await signIn()).toBe('APPLE_AUTH_ACCOUNT_LOCKED');
  });
});
