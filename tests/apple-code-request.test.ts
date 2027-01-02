// One code request per Apple account, whoever asks, and what happens when Apple refuses.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const world = vi.hoisted(() => ({
  scripts: '', calls: [] as any[], authType: 'trustedDeviceSecondaryAuth', phones: [] as any[],
  hasIdentity: true, diesAtOnce: false, passwordRefused: false, codeAccepted: false, codeUnclear: null as null | object, saysNotIfSent: false, authError: null as any, tokenError: null as any, smsError: null as any, pushError: null as any, codeError: null as any, hold: null as Promise<void> | null, holdAt: 'auth', asking: 0,
  teams: [{ teamId: 'TEAM', name: 'Team', type: 'Individual', memberships: [] }] as any[],
}));

// A computer whose identity Apple has taken. tests/apple-account-safety.test.ts is about the others.
vi.mock('../src/server/apple/machine-identity', () => ({
  readMachineIdentity: () => (world.hasIdentity ? { host: 'host', takenAt: 'then' } : null), hasOnlyOlderIdentity: () => false, identityHeaders: async () => ({}), setIdentityAside: () => { world.hasIdentity = false; },
}));
vi.mock('../src/server/signing', async importOriginal => ({
  ...await importOriginal<typeof import('../src/server/signing')>(),
  rehearseSigning: vi.fn(async () => {}),
  signIpa: vi.fn(async ({ app }: { app: { workDir: string } }) => ({ signedIpaPath: app.workDir })),
}));
vi.mock('../src/server/apple/developer-services', async importOriginal => ({
  ...await importOriginal<typeof import('../src/server/apple/developer-services')>(),
  AppleDeveloperServicesClient: class { listTeams = async () => world.teams; },
}));
// Stands in for the Python program that talks to Apple.
vi.mock('node:child_process', async importOriginal => {
  const real = await importOriginal<typeof import('node:child_process')>();
  const { EventEmitter } = await import('node:events');
  const answer = (request: any) => {
    world.calls.push(request);
    if (request.command === 'auth') {
      if (world.authError) return world.authError;
      if (world.passwordRefused) return { error: true, error_code: -22406, error_message: 'refused' };
      return { error: false, adsid: 'adsid', idms_token: 'idms', sk: 'sk', c: 'c',
        auth_type: world.codeAccepted ? '' : world.authType, trusted_phone_numbers: world.phones };
    }
    if (request.command === 'sms_2fa' && world.smsError) return { error: true, ...world.smsError };
    if (request.command === '2fa_trigger' && world.pushError) return { error: true, ...world.pushError };
    if (request.command === '2fa_validate') {
      if (world.codeError) return { error: true, ...world.codeError };
      if (request.code !== '123456') return { error: true, error_code: -21669, error_message: 'wrong code' };
      if (world.codeUnclear) return { error: false, ...world.codeUnclear };
      world.codeAccepted = true;
      return { error: false, validated: true };
    }
    if (request.command === 'app_tokens' && world.tokenError) return world.tokenError;
    if (request.command === 'app_tokens') return { error: false, token: `token-${world.calls.length}` };
    return world.saysNotIfSent ? { error: false } : { error: false, triggered: true, sent: true };
  };
  return {
    ...real,
    spawn: (command: string, args: string[], options: any) => {
      if (!args.some(arg => String(arg).endsWith('gsa-auth-helper.py'))) return real.spawn(command, args, options);
      const child: any = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      child.stdin = Object.assign(new EventEmitter(), { end: (input: string) => setImmediate(async () => {
        if (world.diesAtOnce) { child.stdin.emit('error', new Error('write EPIPE')); child.emit('close', 1); return; }
        if (JSON.parse(input).command === world.holdAt) { world.asking += 1; await world.hold; }
        child.stdout.emit('data', Buffer.from(JSON.stringify(answer(JSON.parse(input)))));
        child.emit('close', 0);
      }) });
      return child;
    },
  };
});

import { createApp } from '../src/server/app';
import { createAppContext, type AppContext } from '../src/server/context';
import { consumePairingCode, createPairingCode } from '../src/server/services/helper-pairing-service';
import { CodeEnd } from '../src/server/apple/code-end';
import { closeCodeRequest } from '../src/server/apple/code-request';
import { cancelJob, onPipelineUpdate, startInstallPipeline, submitJobTwoFA } from '../src/server/pipeline';
import { DEFAULTS } from '../src/shared/constants';
import { projectHelperJob } from '../src/server/services/helper-job-projector';
import { Apple2FARequiredError, describeError, ProvisioningError } from '../src/server/utils/errors';
import { writeApp } from './support/app-file';
import { localRequest } from './support/local-request';
import { noteSignIn, saveSession } from './support/sign-ins';
import { signInsWereEarlier } from './support/time';
import { createEncryptionProvider } from './support/encryption';

const appleId = 'owner@example.com';
let ctx: AppContext;
let root: string;
let accountId: string;

/** By itself SideLink signs in only once a day. */
const madeYesterday = () => signInsWereEarlier(ctx.db, 25 * 60);
const count = (command: string) => world.calls.filter(call => call.command === command).length;
const status = () => ctx.appleAccounts.get(accountId)!.status;

beforeEach(() => {
  Object.assign(world, { calls: [], hasIdentity: true, authType: 'trustedDeviceSecondaryAuth', phones: [], diesAtOnce: false, passwordRefused: false, codeAccepted: false, codeUnclear: null, saysNotIfSent: false, authError: null, tokenError: null, smsError: null, pushError: null, codeError: null, hold: null, holdAt: 'auth', asking: 0,
    teams: [{ teamId: 'TEAM', name: 'Team', type: 'Individual', memberships: [] }] });
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-code-'));
  ctx = createAppContext({ dataDir: root, encryption: createEncryptionProvider('a made-up secret'), allowPhysicalDeviceIO: false });
  accountId = ctx.db.upsertAppleAccount({
    appleId, teamId: 'TEAM', teamName: 'Team', accountType: 'free', status: 'active',
    passwordEncrypted: ctx.encryption.encrypt('password'), cookiesJson: '[]', sessionId: null,
  });
});
afterEach(async () => {
  vi.useRealTimers();
  for (const job of ctx.db.listJobs()) cancelJob(ctx.db, job.id);
  await new Promise(resolve => setTimeout(resolve, 20));
  ctx.appleAccounts.remove(accountId);
  ctx.shutdown();
  fs.rmSync(root, { recursive: true, force: true });
});

/** Everything but the sign-in is a stand-in. */
async function startJob(deviceUdid: string) {
  if (!ctx.db.getIpa('ipa')) {
    const filePath = path.join(root, 'demo.ipa');
    writeApp(filePath, 'Demo', { CFBundleIdentifier: 'com.demo', CFBundleShortVersionString: '1.0', CFBundleVersion: '1' });
    ctx.db.saveIpa({ id: 'ipa', filename: 'demo.ipa', originalName: 'demo.ipa', filePath, fileSize: 1, bundleId: 'com.demo', bundleName: 'Demo',
      bundleVersion: '1', bundleShortVersion: '1.0', minOsVersion: null, iconData: null, entitlements: {}, warnings: [], extensions: [], uploadedAt: new Date().toISOString() });
    const expiresAt = new Date(Date.now() + 7 * 86_400_000).toISOString();
    vi.spyOn(ctx.provisioning, 'provision').mockImplementation(async () => ({
      certificate: { id: 'cert', certificatePem: 'c', privateKeyPem: 'k', expiresAt: new Date(Date.now() + 300 * 86_400_000).toISOString() }, profile: { id: 'profile', profileData: '', expiresAt },
      effectiveBundleId: 'com.demo.signed', extensionProfiles: [],
    }) as any);
    vi.spyOn(ctx.devices, 'get').mockImplementation(udid => ({ udid, name: udid }) as any);
    vi.spyOn(ctx.devices, 'installApp').mockResolvedValue();
    vi.spyOn(ctx.devices, 'verifyInstalledApp').mockImplementation(async udid => ({ deviceUdid: udid, deviceName: udid, bundleId: 'com.demo.signed',
      bundleVersion: '1', bundleShortVersion: '1.0', profileValidated: true, verifiedAt: new Date().toISOString(), profileExpirySource: 'issued-profile' }));
    vi.spyOn(ctx.devices, 'readInstalledProfiles').mockRejectedValue(new Error('not available'));
  }
  return (await startInstallPipeline(ctx.pipelineDeps, { accountId, ipaId: 'ipa', deviceUdid })).id;
}
const reaches = (jobId: string, expected: string) =>
  vi.waitFor(() => expect(ctx.db.getJob(jobId)).toMatchObject({ status: expected }), { timeout: 4_000, interval: 10 });

describe('one code request per Apple account', () => {
  it('is shared by a job that starts later, and one code lets both finish', async () => {
    const first = await startJob('phone-1');
    await reaches(first, 'waiting_2fa');
    const second = await startJob('phone-2');
    await reaches(second, 'waiting_2fa');
    expect([count('auth'), count('2fa_trigger')]).toEqual([1, 1]);

    expect(submitJobTwoFA(second, '123456')).toBe(true);
    await Promise.all([reaches(first, 'completed'), reaches(second, 'completed')]);
    expect(count('2fa_validate')).toBe(1);
    expect(status()).toBe('active');
  });

  it('stays open for the other job when one is cancelled', async () => {
    const first = await startJob('phone-1');
    await reaches(first, 'waiting_2fa');
    const second = await startJob('phone-2');
    await reaches(second, 'waiting_2fa');
    cancelJob(ctx.db, first);
    await reaches(first, 'failed');
    submitJobTwoFA(second, '123456');
    await reaches(second, 'completed');
    expect(count('auth')).toBe(2); // Once to ask, once after the code.
  });

  it('says whether it can still be entered, and when somebody has signed in with it', async () => {
    const asked = async () => ctx.appleAccounts.signIn(appleId, 'password').then(() => null, (error) => error as Apple2FARequiredError);
    const { id } = (await asked())!;
    const state = () => { const { request, isSignedIn } = ctx.appleAccounts.stateOfCode(id); return [request?.id, isSignedIn]; };
    expect(state()).toEqual([id, false]);
    await ctx.appleAccounts.submit2FA({ appleId, password: 'password', code: '654321' }).catch(() => {});
    expect(state()).toEqual([id, false]);
    await ctx.appleAccounts.submit2FA({ appleId, password: 'password', code: '123456' });
    expect(state()).toEqual([undefined, true]);
    // A sign-in without that code ends it as well.
    madeYesterday();
    world.codeAccepted = false;
    const next = (await ctx.appleAccounts.signIn(appleId, 'another').catch((error) => error)) as Apple2FARequiredError;
    world.codeAccepted = true;
    await ctx.appleAccounts.signIn(appleId, 'a third');
    expect(ctx.appleAccounts.stateOfCode(next.id)).toMatchObject({ request: null, isSignedIn: true });
  });

  it('stays open for everybody else until the sign-in with the code has ended', async () => {
    const job = await startJob('phone-1');
    await reaches(job, 'waiting_2fa');
    const { id } = openRequest()!;
    const other = ctx.db.upsertAppleAccount({ appleId: 'other@example.com', teamId: 'TEAM', teamName: 'Team', accountType: 'free', status: 'active', passwordEncrypted: ctx.encryption.encrypt('password'), cookiesJson: '[]', sessionId: null });
    let go = () => {};
    world.hold = new Promise<void>((resolve) => { go = resolve; });
    const before = world.asking;
    const entered = ctx.appleAccounts.submit2FA({ appleId, password: 'password', code: '123456' });
    await vi.waitFor(() => expect(world.asking).toBe(before + 1));
    // Apple has taken the code. Something else changes, and everybody looks again.
    ctx.appleAccounts.remove(other);
    expect([ctx.appleAccounts.stateOfCode(id).request?.id, status(), ctx.db.getJob(job)!.status]).toEqual([id, 'requires_2fa', 'waiting_2fa']);
    // The same code from another window is the same sign-in, and another one has nothing left to do.
    const again = [ctx.appleAccounts.complete2FAForAccount(accountId, '123456'), ctx.appleAccounts.complete2FAForAccount(accountId, '654321')];
    go();
    await Promise.all([entered, ...again]);
    await reaches(job, 'completed');
    expect([ctx.appleAccounts.stateOfCode(id).isSignedIn, count('2fa_validate'), count('auth')]).toEqual([true, 1, 2]);
  });

  it('closes when the last waiting job is cancelled. Then only its owner gets a new code, and no other job', async () => {
    const first = await startJob('phone-1');
    await reaches(first, 'waiting_2fa');
    cancelJob(ctx.db, first);
    await reaches(first, 'failed');
    const second = await startJob('phone-1');
    await reaches(second, 'failed');
    expect(message(second)).toBe('Nobody entered the code from Apple. Sign in again on the page Apple Account.');
    expect([count('auth'), count('2fa_trigger')]).toEqual([1, 1]);
    await onTheCard();
    expect([count('auth'), count('2fa_trigger')]).toEqual([2, 2]);
  });

  it('lets waiting jobs go on when the person signs in on the Apple Account page instead', async () => {
    const job = await startJob('phone-1');
    await reaches(job, 'waiting_2fa');
    await expect(ctx.appleAccounts.reauthenticate(accountId)).rejects.toBeInstanceOf(Apple2FARequiredError);
    await ctx.appleAccounts.complete2FAForAccount(accountId, '123456');
    await reaches(job, 'completed');
  });

  it('is replaced once it is too old', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    await expect(ctx.appleAccounts.refreshAuth(accountId)).rejects.toBeInstanceOf(Apple2FARequiredError);
    vi.setSystemTime(Date.now() + 9 * 60_000);
    await expect(ctx.appleAccounts.refreshAuth(accountId)).rejects.toBeInstanceOf(Apple2FARequiredError);
    expect(count('2fa_trigger')).toBe(1);
    vi.setSystemTime(Date.now() + 2 * 60_000);
    // Nobody entered it. By itself SideLink does not ask for another one.
    await expect(ctx.appleAccounts.refreshAuth(accountId)).rejects.toMatchObject({ code: 'APPLE_2FA_REQUIRED', message: 'Nobody entered the code from Apple.' });
    expect(count('2fa_trigger')).toBe(1);
    expect(await onTheCard()).toBeInstanceOf(Apple2FARequiredError);
    expect(count('2fa_trigger')).toBe(2);
  });
});

const PASSWORD = 'password';
const onTheCard = () => ctx.appleAccounts.reauthenticate(accountId).catch((error) => error);
const inAddAccount = (typed = appleId, password = PASSWORD) => ctx.appleAccounts.signIn(typed, password).catch((error) => error);
const message = (jobId: string) => ctx.db.getJob(jobId)!.error;
const openRequest = () => ctx.appleAccounts.getCodeRequest(appleId);

describe('every way to sign in', () => {
  const ways: Record<string, () => Promise<unknown>> = {
    'the account card': onTheCard,
    'Add Account': () => inAddAccount(),
    'Add Account with other capitals': () => inAddAccount(' Owner@Example.com'),
    'an install': async () => { const id = await startJob(`phone-${ctx.db.listJobs().length}`); await reaches(id, 'waiting_2fa'); },
  };
  const names = Object.keys(ways);

  it.each(names.flatMap((first) => names.map((second) => [first, second])))('waits for the same code: %s, then %s', async (first, second) => {
    await ways[first]();
    await ways[second]();
    expect([count('auth'), count('2fa_trigger')]).toEqual([1, 1]);
    await ctx.appleAccounts.submit2FA({ appleId: 'OWNER@example.com', password: PASSWORD, code: '123456' });
    for (const job of ctx.db.listJobs()) await reaches(job.id, 'completed');
    expect([count('auth'), count('2fa_validate')]).toEqual([2, 1]);
    expect(ctx.appleAccounts.list().map((account) => [account.appleId, account.status])).toEqual([[appleId, 'active']]);
  });

  it('shares one sign-in when all start at the same moment', async () => {
    const results = await Promise.all([onTheCard(), inAddAccount(), onTheCard(), ctx.appleAccounts.refreshAuth(accountId).catch((error) => error)]);
    expect(new Set(results).size).toBe(1);
    expect(results[0]).toBeInstanceOf(Apple2FARequiredError);
    expect([count('auth'), count('2fa_trigger')]).toEqual([1, 1]);
  });

  it('is a new sign-in with another password', async () => {
    const first = await onTheCard();
    const second = await inAddAccount(appleId, 'the new password');
    expect(second).not.toBe(first);
    expect(world.calls.filter((call) => call.command === 'auth').map((call) => call.password)).toEqual([PASSWORD, 'the new password']);
  });

  it('sends a new code only when the person asks for one, and that does not make the request last longer', async () => {
    const job = await startJob('phone-1');
    await reaches(job, 'waiting_2fa');
    const { end } = openRequest()!;
    await ctx.appleAccounts.resendCode(appleId);
    expect([count('auth'), count('2fa_trigger')]).toEqual([1, 2]);
    await ctx.appleAccounts.requestSMS(appleId, 7);
    await ctx.appleAccounts.resendCode(appleId);
    expect(world.calls.filter((call) => call.command === 'sms_2fa').map((call) => call.phone_id)).toEqual([7, 7]);
    expect(openRequest()!.end).toBe(end);
    submitJobTwoFA(job, '123456');
    await reaches(job, 'completed');
  });

  it.each([
    ['signs in again on the account', () => onTheCard()],
    ['opens the code there', async () => { expect(ctx.appleAccounts.openCode(accountId)).toBe(openRequest()); }],
  ])('keeps the request for somebody who %s, also when the last job is cancelled', async (_what, open) => {
    const job = await startJob('phone-1');
    await reaches(job, 'waiting_2fa');
    await open();
    cancelJob(ctx.db, job);
    await reaches(job, 'failed');
    await new Promise((resolve) => setTimeout(resolve, 20));
    await ctx.appleAccounts.complete2FAForAccount(accountId, '123456');
    expect([count('2fa_trigger'), count('auth'), status()]).toEqual([1, 2, 'active']);
  });

  it('closes it when only a task has looked at it, and every page and phone hears that', async () => {
    const job = await startJob('phone-1');
    await reaches(job, 'waiting_2fa');
    const { id } = openRequest()!;
    const heard: unknown[] = [];
    ctx.appleAccounts.onChange(() => heard.push([ctx.appleAccounts.stateOfCode(id).request, status()]));
    // What the field of a task shows is a hint, and so is what the phone reads about a task.
    expect([ctx.appleAccounts.getCodeRequest(appleId)!.id, projectHelperJob(ctx, ctx.db.getJob(job)!).codeRequest!.id]).toEqual([id, id]);
    cancelJob(ctx.db, job);
    await reaches(job, 'failed');
    await vi.waitFor(() => expect(heard).toEqual([[null, 'unauthenticated']]));
  });
});

describe('a code that does not work', () => {
  const twoWaiting = async () => {
    const jobs = [await startJob('phone-1'), await startJob('phone-2')];
    for (const job of jobs) await reaches(job, 'waiting_2fa');
    return jobs;
  };
  const says = async (jobs: string[], text: RegExp) => {
    for (const job of jobs) {
      await vi.waitFor(() => expect(message(job)).toMatch(text));
      expect(ctx.db.getJob(job)!.status).toBe('waiting_2fa');
    }
  };

  it.each([
    ['in Activity', (job: string) => { submitJobTwoFA(job, '000000'); }],
    ['on the account card', async () => { await expect(ctx.appleAccounts.complete2FAForAccount(accountId, '000000')).rejects.toThrow(/was wrong/); }],
  ])('keeps every job waiting when it was wrong %s, and the right one lets them all go on', async (_where, type) => {
    const jobs = await twoWaiting();
    const revision = ctx.db.getJob(jobs[0])!.revision;
    await type(jobs[0]);
    await says(jobs, /was wrong/);
    expect(ctx.db.getJob(jobs[0])!.revision).toBeGreaterThan(revision);
    expect(projectHelperJob(ctx, ctx.db.getJob(jobs[1])!)).toMatchObject({ detail: 'That code was wrong. Enter the newest code from Apple.', eligibleCommands: ['cancel', 'submit_2fa'] });

    submitJobTwoFA(jobs[1], '123456');
    for (const job of jobs) await reaches(job, 'completed');
    expect(jobs.map(message)).toEqual([null, null]);
    expect([count('auth'), count('2fa_trigger'), count('2fa_validate')]).toEqual([2, 1, 2]);
  });

  it('keeps them waiting when Apple does not answer', async () => {
    const jobs = await twoWaiting();
    world.codeError = { error_code: -999, error_message: 'no network' };
    submitJobTwoFA(jobs[0], '123456');
    await says(jobs, /could not reach Apple/);
    expect(projectHelperJob(ctx, ctx.db.getJob(jobs[1])!).detail).toBe('Your computer could not reach Apple to check the code. Try again.');
    world.codeError = null;
    submitJobTwoFA(jobs[0], '123456');
    for (const job of jobs) await reaches(job, 'completed');
  });

  it.each(['authError', 'tokenError'] as const)('is over when Apple took it, also when the sign-in after it got no answer: %s', async (step) => {
    const jobs = await twoWaiting();
    world[step] = { error: 'GSA returned HTTP 503', error_type: 'RuntimeError' };
    submitJobTwoFA(jobs[0], '123456');
    for (const job of jobs) {
      await reaches(job, 'failed');
      expect(message(job)).toMatch(/^Apple took the code, but the sign-in did not finish/);
    }
    expect([openRequest(), status()]).toEqual([null, 'unauthenticated']);
    // Nothing tries again by itself. Its owner signs in without another code.
    await expect(ctx.appleAccounts.refreshAuth(accountId)).rejects.toMatchObject({ code: 'APPLE_SIGN_IN_NOT_FINISHED' });
    expect(count('auth')).toBe(2);
    world[step] = null;
    expect(await onTheCard()).toMatchObject({ status: 'active' });
    expect([count('2fa_validate'), count('2fa_trigger')]).toEqual([1, 1]);
  });

  it.each([{}, { validated: false }, { validated: 'yes' }])('goes as not checked when nobody can say that Apple took it, and no password goes out after it: %j', async (said) => {
    const [job] = await twoWaiting();
    world.codeUnclear = said;
    submitJobTwoFA(job, '123456');
    await says([job], /could not reach Apple to check the code/);
    expect([count('2fa_validate'), count('auth')]).toEqual([1, 1]);
  });

  it('is not called sent when nobody can say that Apple sent it', async () => {
    world.saysNotIfSent = true;
    const asked = await ctx.appleAccounts.signIn(appleId, 'password').catch((error) => error);
    expect(asked.delivery).toMatchObject({ sentTo: null, problem: expect.objectContaining({ message: expect.stringContaining('could not reach Apple') }) });
    await expect(ctx.appleAccounts.requestSMS(appleId, 1)).rejects.toThrow('could not reach Apple to send the SMS');
  });

  it('ends every job when Apple refuses for another reason, and the next one gets a new code', async () => {
    const jobs = await twoWaiting();
    world.codeError = { error_code: -21670, error_message: 'Too many wrong codes.' };
    submitJobTwoFA(jobs[0], '123456');
    for (const job of jobs) {
      await reaches(job, 'failed');
      expect(message(job)).toMatch(/Too many wrong codes/);
    }
    expect(openRequest()).toBeNull();
    world.codeError = null;
    await onTheCard();
    expect(count('2fa_trigger')).toBe(2);
  });

  it('ends for everybody who waits when Apple wants a pause that is longer than the code lasts, whoever ran into it', async () => {
    const jobs = await twoWaiting();
    world.authError = { error: true, error_code: 429, error_message: 'Too many requests', step: 'init' };
    await inAddAccount('somebody.else@example.com');
    const onPhone = () => projectHelperJob(ctx, ctx.db.getJob(jobs[0])!).detail;
    for (const job of jobs) {
      await reaches(job, 'failed');
      expect(message(job)).toMatch(/^Nobody entered the code from Apple\. You can sign in again after /);
    }
    expect([openRequest(), count('2fa_validate')]).toEqual([null, 0]);
    // One that failed because of the pause names its end, as long as there is one.
    const next = await startJob('phone-1');
    await reaches(next, 'failed');
    ctx.db.updateJob({ ...ctx.db.getJob(jobs[0])!, error: 'Apple wants SideLink to wait. The next sign-in is possible at 2:05 PM' });
    expect(onPhone()).toMatch(/^SideLink waits before it signs in to Apple again.* possible at \d/);
    signInsWereEarlier(ctx.db, 2 * 60);
    expect(onPhone()).not.toMatch(/waits|possible at/);
  });

  it('is only held up by a pause that ends before the code does, and the phone says until when', async () => {
    const [job] = await twoWaiting();
    // Nine tenths of an hour are over already.
    noteSignIn(ctx.db, 'somebody else', { outcome: 'refused', isPause: true });
    signInsWereEarlier(ctx.db, 55);
    const onPhone = () => projectHelperJob(ctx, ctx.db.getJob(job)!).detail;
    submitJobTwoFA(job, '123456');
    await says([job], /^Apple wants SideLink to wait/);
    expect([onPhone(), count('2fa_validate')]).toEqual([expect.stringMatching(/^SideLink waits before it signs in to Apple again/), 0]);
    signInsWereEarlier(ctx.db, 6);
    expect(onPhone()).toMatch(/^Enter the 6-digit code/);
    submitJobTwoFA(job, '123456');
    await reaches(job, 'completed');
  });

  it('ends for everybody who waits when Apple locks the account while it is asked for another one', async () => {
    const jobs = await twoWaiting();
    world.pushError = { error_code: -20209, error_message: 'locked' };
    await expect(ctx.appleAccounts.resendCode(appleId)).rejects.toMatchObject({ code: 'APPLE_AUTH_ACCOUNT_LOCKED' });
    for (const job of jobs) {
      await reaches(job, 'failed');
      expect(message(job)).toMatch(/^Apple has locked this Apple Account/);
    }
    world.pushError = null;
    world.calls = [];
    // Whatever an old page still sends, nothing about this account goes out.
    const old = [ctx.appleAccounts.requestSMS(appleId, 1), ctx.appleAccounts.resendCode(appleId), ctx.appleAccounts.complete2FAForAccount(accountId, '123456'),
      ctx.appleAccounts.submit2FA({ appleId, password: PASSWORD, code: '123456' }), ctx.appleAccounts.signIn(appleId, PASSWORD), ctx.appleAccounts.reauthenticate(accountId), ctx.appleAccounts.refreshAuth(accountId)];
    for (const { status: outcome } of await Promise.allSettled(old)) expect(outcome).toBe('rejected');
    expect([world.calls, openRequest(), status()]).toEqual([[], null, 'locked']);
  });

  it('is not sent to Apple with another password than the one it belongs to', async () => {
    const job = await startJob('phone-1');
    await reaches(job, 'waiting_2fa');
    // The phone still shows the field for the saved password, and meanwhile somebody types another one on the computer.
    await inAddAccount(appleId, 'the new password');
    submitJobTwoFA(job, '123456');
    await says([job], /newer sign-in with another password\. Enter it where that one was started/);
    expect(ctx.db.getJob(job)!.status).toBe('waiting_2fa');
    await expect(ctx.appleAccounts.complete2FAForAccount(accountId, '123456')).rejects.toMatchObject({ code: 'APPLE_2FA_OTHER_SIGN_IN' });
    expect([count('2fa_validate'), openRequest() !== null]).toEqual([0, true]);
    expect(world.calls.filter((call) => call.command === 'auth').map((call) => call.password)).toEqual([PASSWORD, 'the new password']);
    await ctx.appleAccounts.submit2FA({ appleId, password: 'the new password', code: '123456' });
    await reaches(job, 'completed');
    expect(world.calls.filter((call) => call.command === 'auth').map((call) => call.password)).toEqual([PASSWORD, 'the new password', 'the new password']);
  });

  it('that comes when the request is over ends the task and says so', async () => {
    const job = await startJob('phone-1');
    await reaches(job, 'waiting_2fa');
    closeCodeRequest(appleId, openRequest()!);
    submitJobTwoFA(job, '123456');
    await reaches(job, 'failed');
    expect(message(job)).toMatch(/That code is no longer valid\. Sign in again/);
    expect(count('2fa_validate')).toBe(0);
  });

  it('does not make them wait longer than the first request lasts', async () => {
    const settings = DEFAULTS as { appleCodeTtlMs: number };
    const usual = settings.appleCodeTtlMs;
    settings.appleCodeTtlMs = 600;
    const job = await startJob('phone-1');
    await reaches(job, 'waiting_2fa');
    settings.appleCodeTtlMs = usual;
    submitJobTwoFA(job, '000000');
    await says([job], /was wrong/);
    await reaches(job, 'failed');
    expect(message(job)).toBe('No code was entered in time. Sign in again on the page Apple Account, then start again.');
    // Starting again alone asks Apple for nothing, so the message may not say that it helps.
    const asked = world.calls.length;
    const next = await startJob('phone-1');
    await reaches(next, 'failed');
    expect(message(next)).toMatch(/Sign in again on the page Apple Account/);
    expect(world.calls.length).toBe(asked);
  });

  it('shares one check when the same code arrives twice, and tries the second one when they differ', async () => {
    await onTheCard();
    const same = await Promise.allSettled(['000000', '000000'].map((code) => ctx.appleAccounts.complete2FAForAccount(accountId, code)));
    expect(same.map((result) => result.status)).toEqual(['rejected', 'rejected']);
    expect(count('2fa_validate')).toBe(1);
    const different = await Promise.allSettled(['000000', '123456'].map((code) => ctx.appleAccounts.complete2FAForAccount(accountId, code)));
    expect(different.map((result) => result.status)).toEqual(['rejected', 'fulfilled']);
  });
});

describe('a job cancelled while Apple is being asked', () => {
  let answer: () => void;
  beforeEach(() => { world.hold = new Promise((resolve) => { answer = resolve; }); });
  afterEach(() => answer());
  const statuses = (jobId: string) => {
    const seen: string[] = [];
    onPipelineUpdate((job) => { if (job.id === jobId) seen.push(job.status); });
    return seen;
  };

  it('never starts to wait, and leaves no request behind', async () => {
    const job = await startJob('phone-1');
    const seen = statuses(job);
    await vi.waitFor(() => expect(world.asking).toBe(1));
    expect(cancelJob(ctx.db, job)).toBe(true);
    answer();
    await reaches(job, 'failed');
    expect(message(job)).toMatch(/cancel/i);
    expect(seen).not.toContain('waiting_2fa');
    await vi.waitFor(() => expect(openRequest()).toBeNull());
  });

  it('leaves the request to another job that shared the sign-in', async () => {
    const [first, second] = [await startJob('phone-1'), await startJob('phone-2')];
    await vi.waitFor(() => expect(ctx.db.getJob(second)!.currentStep).toBe('authenticate'));
    cancelJob(ctx.db, first);
    answer();
    await reaches(first, 'failed');
    await reaches(second, 'waiting_2fa');
    submitJobTwoFA(second, '123456');
    await reaches(second, 'completed');
    expect(count('2fa_trigger')).toBe(1);
  });

  it('also when the session ran out in the middle of the work', async () => {
    saveSession(ctx.db, accountId, { cookiesJson: '["myacinfo=token"]', sessionId: 'id' });
    madeYesterday();
    const job = await startJob('phone-1');
    const seen = statuses(job);
    vi.mocked(ctx.provisioning.provision).mockRejectedValueOnce(new ProvisioningError('APPLE_SESSION_EXPIRED', 'expired'));
    await vi.waitFor(() => expect(world.asking).toBe(1));
    expect(ctx.db.getJob(job)!.currentStep).toBe('provision');
    cancelJob(ctx.db, job);
    answer();
    await reaches(job, 'failed');
    expect(seen).not.toContain('waiting_2fa');
    await vi.waitFor(() => expect(openRequest()).toBeNull());
  });
});

it('an install goes on with the team that the sign-in in its middle brings', async () => {
  saveSession(ctx.db, accountId, { cookiesJson: '["myacinfo=token"]', sessionId: 'id' });
  madeYesterday();
  const job = await startJob('phone-1');
  vi.mocked(ctx.provisioning.provision).mockRejectedValueOnce(new ProvisioningError('APPLE_SESSION_EXPIRED', 'expired'));
  await reaches(job, 'waiting_2fa');
  world.teams = [{ teamId: 'NEW', name: 'New', type: 'Individual', memberships: [] }];
  submitJobTwoFA(job, '123456');
  await reaches(job, 'completed');
  expect(vi.mocked(ctx.provisioning.provision).mock.calls.map(([, { teamId }]) => teamId)).toEqual(['TEAM', 'NEW']);
  expect(ctx.db.getJob(job)!.installRecipe!.teamId).toBe('NEW');
});

// Somebody is away from their computer, and the renewal of an app waits for a code.
it('a paired phone finds the renewal in Today, hears of a new code and enters it', async () => {
  const first = await startJob('phone-1');
  await reaches(first, 'waiting_2fa');
  submitJobTwoFA(first, '123456');
  await reaches(first, 'completed');
  world.codeAccepted = false;
  madeYesterday();
  vi.mocked(ctx.provisioning.provision).mockRejectedValueOnce(new ProvisioningError('APPLE_SESSION_EXPIRED', 'expired'));
  const [app] = ctx.db.listInstalledApps();
  ctx.db.upsertInstalledApp({ ...app, ipaId: 'ipa', expiresAt: new Date(Date.now() + 20 * 3_600_000).toISOString() });
  const request = await localRequest(createApp(ctx));
  const phone = { 'x-sidelink-helper-token': consumePairingCode(ctx, createPairingCode(ctx).code)!.token };
  const read = async (what: string) => (await request.get(`/api/helper/${what}`).set(phone)).body.data;

  const { job: { id } } = (await request.post('/api/helper/refresh').set(phone).send({ installId: app.id })).body.data;
  await reaches(id, 'waiting_2fa');
  expect((await read('today')).actions[0]).toMatchObject({ id: 'waiting-2fa', target: { kind: 'job', jobId: id } });
  const task = await read(`jobs/${id}`);
  expect(task).toMatchObject({ operation: 'refresh', eligibleCommands: ['cancel', 'submit_2fa'], codeRequest: { id: openRequest()!.id, codesSent: 1 } });
  expect(await read(`jobs/${first}`)).not.toHaveProperty('codeRequest');
  // Somebody asks for another one on the computer. The task itself does not change by that.
  await ctx.appleAccounts.resendCode(appleId);
  expect(await read(`jobs/${id}`)).toEqual({ ...task, codeRequest: { ...task.codeRequest, codesSent: 2 } });
  expect((await read('jobs')).find((job: { id: string }) => job.id === id).codeRequest.codesSent).toBe(2);

  const sent = await request.post(`/api/helper/jobs/${id}/commands/2fa`).set(phone).send({ code: '123456', expectedRevision: task.revision, expectedUpdatedAt: task.updatedAt });
  expect(sent.status).toBe(200);
  await reaches(id, 'completed');
  expect(await read(`jobs/${id}`)).toMatchObject({ outcome: 'renewed' });
});

describe('a press that waits while Apple looks at a code', () => {
  /** The right code is on its way, and the sign-in after it waits for Apple. Then somebody presses in another window. */
  const whileItWaits = async (press: () => Promise<unknown>, thenApple: () => void, type = PASSWORD) => {
    const before = await inAddAccount(appleId, type) as Apple2FARequiredError;
    let go = () => {};
    Object.assign(world, { asking: 0, hold: new Promise<void>((resolve) => { go = resolve; }) });
    const entered = ctx.appleAccounts.submit2FA({ appleId, password: type, code: '123456' }).catch((error) => error);
    await vi.waitFor(() => expect(world.asking).toBe(1));
    const pressed = press().then(() => 'done', (error) => error.code);
    world.hold = null;
    thenApple();
    go();
    await entered;
    return { before, heard: await pressed, now: openRequest(), state: ctx.appleAccounts.stateOfCode(before.id) };
  };
  const PRESSES: Array<[string, () => Promise<unknown>]> = [
    ['another code', () => ctx.appleAccounts.resendCode(appleId)],
    ['an SMS', () => ctx.appleAccounts.requestSMS(appleId, 7)],
    ['the code of another window', () => ctx.appleAccounts.submit2FA({ appleId, password: PASSWORD, code: '654321' })],
  ];
  const delivered = () => count('2fa_trigger') + count('sms_2fa');

  it.each(PRESSES)('sends nothing for the next request, and says that there is one: %s', async (_what, press) => {
    const { before, heard, now, state } = await whileItWaits(press, () => { world.codeAccepted = false; });
    expect([heard, now!.id === before.id, delivered(), count('2fa_validate')]).toEqual(['APPLE_2FA_ASKED_AGAIN', false, 2, 1]);
    // A screen with the old one gets the new one, and nobody there has to start over.
    expect(state).toEqual({ appleId, request: now, isSignedIn: false });
  });

  it.each(PRESSES.slice(0, 2))('sends nothing when that has signed in, and says so: %s', async (_what, press) => {
    const { heard, state } = await whileItWaits(press, () => {});
    expect([heard, delivered(), state.request, state.isSignedIn]).toEqual(['APPLE_ALREADY_SIGNED_IN', 1, null, true]);
  });

  it.each(PRESSES)('sends nothing when that did not finish, and says that the code is over: %s', async (_what, press) => {
    const { heard, state } = await whileItWaits(press, () => { world.tokenError = { error: 'GSA returned HTTP 503', error_type: 'RuntimeError' }; });
    expect([heard, delivered(), count('2fa_validate'), state.request, state.isSignedIn]).toEqual(['APPLE_NO_SESSION', 1, 1, null, false]);
  });

  it('is sent when the code was only wrong, because the request is still the same', async () => {
    const before = await inAddAccount() as Apple2FARequiredError;
    const answers = [ctx.appleAccounts.submit2FA({ appleId, password: PASSWORD, code: '654321' }), ctx.appleAccounts.resendCode(appleId)];
    expect((await Promise.allSettled(answers)).map(({ status }) => status)).toEqual(['rejected', 'fulfilled']);
    expect([openRequest(), delivered()]).toEqual([before, 2]);
  });

  it('is about the request on the screen, also when that screen is an old one', async () => {
    const before = await inAddAccount() as Apple2FARequiredError;
    const now = await inAddAccount(appleId, 'another password');
    for (const press of [ctx.appleAccounts.resendCode(appleId, before.id), ctx.appleAccounts.requestSMS(appleId, 7, before.id)]) {
      await expect(press).rejects.toMatchObject({ code: 'APPLE_2FA_OTHER_SIGN_IN' });
    }
    expect([openRequest(), delivered()]).toEqual([now, 2]);
    // That one is for another password, so the old screen cannot use it.
    expect(ctx.appleAccounts.stateOfCode(before.id).request).toBeNull();
    await ctx.appleAccounts.resendCode(appleId, now.id);
    expect(delivered()).toBe(3);
  });

  it('asks for the same way that stood on the screen, also when an SMS went out before its turn', async () => {
    await inAddAccount();
    await Promise.all([ctx.appleAccounts.requestSMS(appleId, 7), ctx.appleAccounts.resendCode(appleId)]);
    expect([count('sms_2fa'), count('2fa_trigger'), openRequest()!.delivery.sentTo]).toEqual([1, 2, 'devices']);
  });

  it('is about a job that waits as well: it takes over the next request with its time', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const job = await startJob('phone-1');
    await reaches(job, 'waiting_2fa');
    vi.setSystemTime(Date.now() + 5 * 60_000);
    const { now } = await whileItWaits(async () => {}, () => { world.codeAccepted = false; });
    await vi.waitFor(() => expect(message(job)).toBe('Apple sent another code. Enter that one.'));
    // The first one would be over by now. Somebody else runs into a pause that is longer than the second one lasts.
    vi.setSystemTime(now!.end.at - 1_000);
    world.authError = { error: true, error_code: 429, error_message: 'Too many requests', step: 'init' };
    await inAddAccount('somebody.else@example.com');
    await reaches(job, 'failed');
    expect(message(job)).toMatch(/^Nobody entered the code from Apple\. You can sign in again after /);
  });
});

describe('a code for the request on the screen, when that one has ended', () => {
  let page: Record<string, string>;
  let phone: Record<string, string>;
  let request: Awaited<ReturnType<typeof localRequest>>;
  let hour = 0;
  beforeEach(async () => {
    // Each of these may press five times in a minute, and then has to wait.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + ++hour * 3_600_000 });
    request = await localRequest(createApp(ctx));
    await ctx.auth.setupAdmin('owner', 'a made-up password');
    const { headers } = await request.post('/api/auth/login').send({ username: 'owner', password: 'a made-up password' });
    page = { Cookie: String(headers['set-cookie']).match(/sidelink_session=[^;]+/)![0] };
    phone = { 'x-sidelink-helper-token': consumePairingCode(ctx, createPairingCode(ctx).code)!.token };
  });
  const typed = { appleId, password: PASSWORD, code: '123456' };
  /** The first one is over, and somebody has asked for the next one with the same password. */
  const another = async () => {
    const before = await inAddAccount() as Apple2FARequiredError;
    vi.setSystemTime(Date.now() + 610_000);
    const now = await inAddAccount() as Apple2FARequiredError;
    expect(now.id).not.toBe(before.id);
    return { before, now };
  };
  const PLACES: Array<[string, (requestId?: string) => Promise<{ status: number; body: any }>]> = [
    ['the form on the page', (requestId) => request.post('/api/apple/2fa').set(page).send({ ...typed, requestId })],
    ['the account on the page', (requestId) => request.post(`/api/apple/accounts/${accountId}/reauth/2fa`).set(page).send({ code: typed.code, requestId })],
    ['the form on the phone', (requestId) => request.post('/api/helper/apple/2fa').set(phone).send({ ...typed, requestId })],
    ['the account on the phone', (requestId) => request.post(`/api/helper/apple/accounts/${accountId}/reauth/2fa`).set(phone).send({ code: typed.code, requestId })],
  ];

  it.each(PLACES)('does not go to Apple for the next one, and that one is in the answer: %s', async (_place, send) => {
    const { before, now } = await another();
    const answer = await send(before.id);
    expect([answer.body, count('2fa_validate')]).toMatchObject([{ ok: false, error: 'Apple sent another code. Enter that one.', data: { requires2FA: true, id: now.id } }, 0]);
    // What stands on the screen now is the next one.
    expect([(await send(now.id)).status, count('2fa_validate'), status()]).toEqual([200, 1, 'active']);
  });

  it.each(PLACES)('goes to the one that is open when an older app names none: %s', async (_place, send) => {
    await another();
    expect([(await send()).status, count('2fa_validate')]).toEqual([200, 1]);
  });

  it.each(PLACES)('is not needed when somebody has signed in with it: %s', async (_place, send) => {
    const before = await inAddAccount() as Apple2FARequiredError;
    await ctx.appleAccounts.submit2FA(typed);
    const { body } = await send(before.id);
    // The account itself says at once that it is signed in. A form asks what became of its request.
    expect([body.ok || ctx.appleAccounts.stateOfCode(before.id).isSignedIn, body.ok ? null : body.data, count('2fa_validate')]).toEqual([true, null, 1]);
  });

  it.each(PLACES)('is over when SideLink does not know that request any more, whatever is open now: %s', async (_place, send) => {
    await another();
    const { body } = await send('from before a restart');
    expect([body.ok, body.data, count('2fa_validate')]).toEqual([false, null, 0]);
    expect(body.error).toMatch(/Sign in again/);
  });

  it('is told to the task it was typed for, and only to that one', async () => {
    const jobs = [await startJob('phone-1'), await startJob('phone-2')];
    for (const job of jobs) await reaches(job, 'waiting_2fa');
    const before = openRequest()!;
    // The right code, and Apple wants the next one right away.
    const entered = ctx.appleAccounts.submit2FA(typed);
    world.holdAt = 'auth';
    const pass = world.calls.push.bind(world.calls);
    world.calls.push = (call: any) => { if (call.command === 'auth') world.codeAccepted = false; return pass(call); };
    await entered.catch(() => {});
    world.calls.push = pass;
    for (const job of jobs) await vi.waitFor(() => expect(message(job)).toBe('Apple sent another code. Enter that one.'));
    for (const job of jobs) ctx.db.updateJob({ ...ctx.db.getJob(job)!, error: null });
    const checks = count('2fa_validate');
    for (const [path, headers, job] of [[`/api/install/jobs/${jobs[0]}/2fa`, page, jobs[0]], [`/api/helper/jobs/${jobs[0]}/commands/2fa`, phone, jobs[0]]] as const) {
      const { revision, updatedAt } = ctx.db.getJob(job)!;
      await request.post(path).set(headers).send({ code: '123456', requestId: before.id, expectedRevision: revision, expectedUpdatedAt: updatedAt });
      await vi.waitFor(() => expect(message(job)).toBe('Apple sent another code. Enter that one.'));
      expect([message(jobs[1]), ctx.db.getJob(job)!.status, count('2fa_validate')]).toEqual([null, 'waiting_2fa', checks]);
      ctx.db.updateJob({ ...ctx.db.getJob(job)!, error: null });
    }
    const { revision, updatedAt } = ctx.db.getJob(jobs[1])!;
    await request.post(`/api/helper/jobs/${jobs[1]}/commands/2fa`).set(phone).send({ code: '123456', requestId: openRequest()!.id, expectedRevision: revision, expectedUpdatedAt: updatedAt });
    for (const job of jobs) await reaches(job, 'completed');
  });

  it('stands once in the log of each task when Apple calls it wrong', async () => {
    const jobs = [await startJob('phone-1'), await startJob('phone-2')];
    for (const job of jobs) await reaches(job, 'waiting_2fa');
    submitJobTwoFA(jobs[0], '000000', openRequest()!.id);
    for (const job of jobs) await vi.waitFor(() => expect(message(job)).toMatch(/was wrong/));
    await new Promise((resolve) => setTimeout(resolve, 30));
    for (const job of jobs) expect(ctx.db.listJobLogs(job).filter((entry) => entry.message.includes('was wrong'))).toHaveLength(1);
  });

  it('says nothing to a task that was cancelled while Apple looked at it', async () => {
    const job = await startJob('phone-1');
    await reaches(job, 'waiting_2fa');
    await onTheCard();
    let go = () => {};
    Object.assign(world, { holdAt: '2fa_validate', asking: 0, hold: new Promise<void>((resolve) => { go = resolve; }) });
    submitJobTwoFA(job, '654321', openRequest()!.id);
    await vi.waitFor(() => expect(world.asking).toBe(1));
    cancelJob(ctx.db, job);
    await reaches(job, 'failed');
    const before = ctx.db.getJob(job);
    go();
    await vi.waitFor(() => expect(count('2fa_validate')).toBe(1));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(ctx.db.getJob(job)).toEqual(before);
  });

  it('is refused at once, also while Apple looks at the code for the next one', async () => {
    const { before, now } = await another();
    let go = () => {};
    Object.assign(world, { holdAt: '2fa_validate', asking: 0, hold: new Promise<void>((resolve) => { go = resolve; }) });
    const entered = ctx.appleAccounts.submit2FA({ ...typed, requestId: now.id });
    await vi.waitFor(() => expect(world.asking).toBe(1));
    // Nothing else has its turn before that one is through.
    for (const [place, send] of PLACES) expect((await send(before.id)).body.error, place).toBe('Apple sent another code. Enter that one.');
    go();
    await entered;
    expect([count('2fa_validate'), status()]).toEqual([1, 'active']);
  });

  it('is looked at once more at its turn', async () => {
    const before = await inAddAccount() as Apple2FARequiredError;
    let go = () => {};
    Object.assign(world, { asking: 0, hold: new Promise<void>((resolve) => { go = resolve; }) });
    const entered = ctx.appleAccounts.submit2FA({ ...typed, requestId: before.id }).catch((error) => error);
    await vi.waitFor(() => expect(world.asking).toBe(1));
    // It is still open now, so this one waits in line.
    const waits = PLACES[2][1](before.id);
    await new Promise((resolve) => setTimeout(resolve, 30));
    Object.assign(world, { hold: null, codeAccepted: false });
    go();
    await entered;
    const { body } = await waits;
    expect([body.code, body.data?.id, count('2fa_validate')]).toEqual(['APPLE_2FA_ASKED_AGAIN', openRequest()!.id, 1]);
  });

  describe('and the next one belongs to another password', () => {
    const PRESSES: Array<[string, (requestId: string) => Promise<{ status: number; body: any }>]> = [
      PLACES[0], PLACES[2],
      ['another code, on the page', (requestId) => request.post('/api/apple/2fa/resend').set(page).send({ appleId, requestId })],
      ['an SMS, on the page', (requestId) => request.post('/api/apple/2fa/sms').set(page).send({ appleId, phoneNumberId: 1, requestId })],
      ['another code, on the phone', (requestId) => request.post('/api/helper/apple/2fa/resend').set(phone).send({ appleId, requestId })],
      ['an SMS, on the phone', (requestId) => request.post('/api/helper/apple/2fa/sms').set(phone).send({ appleId, phoneNumberId: 1, requestId })],
    ];
    it.each(PRESSES)('gives the older form no code that cannot work there, and tells it where to go on: %s', async (_place, press) => {
      const before = await inAddAccount() as Apple2FARequiredError;
      const now = await inAddAccount(appleId, 'another password') as Apple2FARequiredError;
      world.calls = [];
      const { body } = await press(before.id);
      expect(body).toMatchObject({ ok: false, error: 'This code belongs to a newer sign-in with another password. Enter it where that one was started.', data: null });
      // The other form keeps its own, and the code works there.
      expect([ctx.appleAccounts.stateOfCode(now.id).request, world.calls]).toEqual([now, []]);
      await ctx.appleAccounts.submit2FA({ ...typed, password: 'another password', requestId: now.id });
      expect(status()).toBe('active');
    });
  });

  it('a phone that has lost the answer to its sign-in presses again, and that leads to the same code', async () => {
    const signIn = () => request.post('/api/helper/apple/signin').set(phone).send({ appleId: 'new@example.com', password: PASSWORD });
    let go = () => {};
    Object.assign(world, { holdAt: 'auth', asking: 0, hold: new Promise<void>((resolve) => { go = resolve; }) });
    const lost = signIn();
    const end = lost.then(() => 'an answer', () => 'nothing');
    await vi.waitFor(() => expect(world.asking).toBe(1));
    lost.abort();
    expect(await end).toBe('nothing');
    // The computer is still at it.
    const again = signIn();
    const shared = again.then(({ body }) => body.data);
    await new Promise((resolve) => setTimeout(resolve, 30));
    go();
    const { requires2FA, id } = await shared;
    // And once more, when the code is open already.
    expect([requires2FA, (await signIn()).body.data.id, count('auth'), count('2fa_trigger')]).toEqual([true, id, 1, 1]);
  });

  it('an install that begins while its account signs in waits for that, and takes what it brings', async () => {
    let go = () => {};
    Object.assign(world, { authType: null, holdAt: 'auth', asking: 0, hold: new Promise<void>((resolve) => { go = resolve; }) });
    const press = request.post(`/api/helper/apple/accounts/${accountId}/reauth`).set(phone).send({}).then(({ body }) => body);
    await vi.waitFor(() => expect(world.asking).toBe(1));
    const job = await startJob('phone-1');
    await vi.waitFor(() => expect(ctx.db.getJob(job)!.steps.find(({ name }) => name === 'authenticate')!.status).toBe('running'), { timeout: 4_000, interval: 10 });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(world.asking).toBe(1);
    go();
    expect((await press).ok).toBe(true);
    await reaches(job, 'completed');
    expect([count('auth'), count('2fa_trigger'), status()]).toEqual([1, 0, 'active']);
  });

  describe('and the one that is open belongs to another password', () => {
    /** The card still shows the code for the saved password. Meanwhile somebody signs in to the same address with another one. */
    const elsewhere = async () => {
      await onTheCard();
      const now = await inAddAccount(appleId, 'another password') as Apple2FARequiredError;
      world.calls = [];
      return now;
    };
    const account = (base: string) => `${base}/accounts/${accountId}`;
    const ON_THE_ACCOUNT: Array<[string, string, () => Record<string, string>]> = [['the page', '/api/apple', () => page], ['the phone', '/api/helper/apple', () => phone]];

    it.each(ON_THE_ACCOUNT)('the account opens none and says what helps, and the other screen keeps its own: %s', async (_where, base, headers) => {
      const now = await elsewhere();
      for (const ask of [request.post(`${account(base)}/code-request`), request.get(`${account(base)}/code-request`)]) expect((await ask.set(headers())).body).toEqual({ ok: true, data: null });
      const [shown] = (await request.get(`${base}/accounts`.replace('/apple/accounts', base.includes('helper') ? '/accounts' : '/apple/accounts')).set(headers())).body.data;
      expect(shown).toMatchObject({ status: 'requires_2fa', needs: 'password', waitsBecause: expect.stringContaining('another password') });
      expect([ctx.appleAccounts.stateOfCode(now.id).request, world.calls]).toEqual([now, []]);
      await ctx.appleAccounts.submit2FA({ ...typed, password: 'another password', requestId: now.id });
      expect(status()).toBe('active');
    });

    it.each(ON_THE_ACCOUNT)('a screen that has it all the same loses its field with the refusal, whether it names it or not: %s', async (_where, base, headers) => {
      const now = await elsewhere();
      for (const requestId of [now.id, undefined]) {
        const answer = await request.post(`${account(base)}/reauth/2fa`).set(headers()).send({ code: typed.code, requestId });
        expect([answer.status, answer.body]).toMatchObject([401, { ok: false, code: 'APPLE_2FA_OTHER_SIGN_IN', error: 'This code belongs to a newer sign-in with another password. Enter it where that one was started.', data: null }]);
      }
      expect(world.calls).toEqual([]);
    });

    it('somebody who only tries a wrong password does not get it either', async () => {
      await elsewhere();
      world.passwordRefused = true;
      const answer = await request.post('/api/apple/signin').set(page).send({ appleId, password: 'a wrong one' });
      expect([answer.status, answer.body.data]).toEqual([401, null]);
    });

    it('a task of the account waits for whoever signs in, and its screen gets no code that it could not use', async () => {
      const job = await startJob('phone-1');
      await reaches(job, 'waiting_2fa');
      const mine = openRequest()!;
      expect(projectHelperJob(ctx, ctx.db.getJob(job)!).codeRequest).toMatchObject({ id: mine.id });
      const now = await inAddAccount(appleId, 'another password') as Apple2FARequiredError;
      const shown = projectHelperJob(ctx, ctx.db.getJob(job)!);
      expect([shown.status, shown.codeRequest]).toEqual(['waiting_2fa', undefined]);
      await ctx.appleAccounts.submit2FA({ ...typed, password: 'another password', requestId: now.id });
      await reaches(job, 'completed');
    });
  });
});

describe('a screen that shows a code', () => {
  const told = () => { const names: unknown[] = []; ctx.appleAccounts.onChange((signedIn) => names.push(signedIn)); return names; };

  it('hears when the code goes another way, when another one was sent the same way, and why one was not', async () => {
    const request = await inAddAccount() as Apple2FARequiredError;
    const names = told();
    const now = () => [names.splice(0).length > 0, request.delivery.sentTo, request.codesSent, request.delivery.problem !== undefined];
    await ctx.appleAccounts.requestSMS(appleId, 7);
    expect(now()).toEqual([true, 7, 2, false]);
    await ctx.appleAccounts.resendCode(appleId);
    expect(now()).toEqual([true, 7, 3, false]);
    world.smsError = { error_code: -22981, error_message: 'Too many codes have been sent.' };
    await ctx.appleAccounts.resendCode(appleId).catch(() => {});
    expect(now()).toEqual([true, 7, 3, true]);
    // The guard stops this one, and the screens say why as well.
    noteSignIn(ctx.db, 'somebody else', { outcome: 'refused', isPause: true });
    signInsWereEarlier(ctx.db, 55);
    await ctx.appleAccounts.resendCode(appleId).catch(() => {});
    expect(now()).toEqual([true, 7, 3, true]);
    expect(ctx.appleAccounts.stateOfCode(request.id).request).toBe(request);
  });

  it('is not told that somebody signed in when a code went another way', async () => {
    await inAddAccount();
    const names = told();
    await ctx.appleAccounts.requestSMS(appleId, 7);
    expect(names.every((name) => name === undefined)).toBe(true);
  });

  it('calls an account signed in only while it is there and is', async () => {
    const typed = 'new@example.com';
    const request = await inAddAccount(typed) as Apple2FARequiredError;
    const isSignedIn = () => ctx.appleAccounts.stateOfCode(request.id).isSignedIn;
    await ctx.appleAccounts.submit2FA({ appleId: typed, password: PASSWORD, code: '123456' });
    expect(isSignedIn()).toBe(true);
    // The next sign-in needs help.
    signInsWereEarlier(ctx.db, 25 * 60);
    world.codeAccepted = false;
    const { id } = ctx.db.getAppleAccountByAppleId(typed)!;
    ctx.db.updateAppleAccountStatus(id, 'unauthenticated', 'APPLE_SESSION_ENDED');
    expect(isSignedIn()).toBe(false);
    const next = await ctx.appleAccounts.reauthenticate(id).catch((error) => error);
    expect(ctx.appleAccounts.stateOfCode(request.id)).toEqual({ appleId: typed, request: next, isSignedIn: false });
    await ctx.appleAccounts.complete2FAForAccount(id, '123456');
    expect(isSignedIn()).toBe(true);
    // It goes, and somebody adds it again. That is another one.
    ctx.appleAccounts.remove(id);
    expect(isSignedIn()).toBe(false);
    signInsWereEarlier(ctx.db, 25 * 60);
    await ctx.appleAccounts.signIn(typed, PASSWORD);
    expect([isSignedIn(), ctx.appleAccounts.list().find((account) => account.appleId === typed)!.status]).toEqual([false, 'active']);
    ctx.appleAccounts.remove(ctx.db.getAppleAccountByAppleId(typed)!.id);
  });
});

describe('the end of a code', () => {
  it('is looked at once a second while only its check holds it open, and told once', async () => {
    vi.useFakeTimers();
    const end = new CodeEnd(Date.now() + 2_000);
    const looks = vi.spyOn(end, 'whenOver');
    const over = vi.fn();
    end.whenOver(over);
    let go = () => {};
    const held = end.holdWhile(() => new Promise<void>((resolve) => { go = resolve; }));
    await vi.advanceTimersByTimeAsync(10_000);
    expect([end.isOver, end.msLeft, over.mock.calls.length]).toEqual([false, 0, 0]);
    expect(looks.mock.calls.length).toBeLessThan(12);
    expect(looks.mock.calls.length).toBeGreaterThan(5);
    go();
    await held;
    await vi.advanceTimersByTimeAsync(5_000);
    expect([end.isOver, over.mock.calls.length]).toEqual([true, 1]);
  });
});

describe('a code that is entered in the last second', () => {
  const wait = globalThis.setTimeout;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    // The timer of a code looks again after this long at the latest, and every second when only its check holds it open.
    vi.stubGlobal('setTimeout', (then: () => void, ms?: number) => wait(then, ms === 15_000 || ms === 1_000 ? 5 : ms));
  });
  afterEach(() => { vi.unstubAllGlobals(); });
  /** It goes out one second before the end. Apple answers this command one second after it, and until then everybody looks. */
  const answeredLate = async (holdAt: string, code = '123456') => {
    const job = await startJob('phone-1');
    await reaches(job, 'waiting_2fa');
    const { id, end } = openRequest()!;
    let go = () => {};
    Object.assign(world, { holdAt, asking: 0, hold: new Promise<void>((resolve) => { go = resolve; }) });
    vi.setSystemTime(end.at - 1_000);
    submitJobTwoFA(job, code);
    await vi.waitFor(() => expect(world.asking).toBe(1));
    vi.setSystemTime(end.at + 1_000);
    await new Promise((resolve) => wait(resolve, 30));
    const meanwhile = [ctx.db.getJob(job)!.status, status(), ctx.appleAccounts.stateOfCode(id).request?.id === id];
    go();
    return { job, id, meanwhile };
  };
  const OPEN = ['waiting_2fa', 'requires_2fa', true];

  it.each(['2fa_validate', 'auth', 'app_tokens'])('lets the job go on when Apple answers after the end: %s', async (holdAt) => {
    const { job, id, meanwhile } = await answeredLate(holdAt);
    expect(meanwhile).toEqual(OPEN);
    await reaches(job, 'completed');
    expect([ctx.appleAccounts.stateOfCode(id), count('2fa_validate'), count('auth'), count('2fa_trigger')]).toEqual([expect.objectContaining({ request: null, isSignedIn: true }), 1, 2, 1]);
  });

  it.each([
    ['it was wrong', '654321', null, 'That code was wrong, and there is no time left for another one. Sign in again to get a new code.'],
    ['nobody could check it', '123456', { error_code: -999, error_message: 'no network' }, 'SideLink could not reach Apple to check the code, and there is no time left to try again. Sign in again to get a new code.'],
  ])('asks for no other one when %s, and says so to the job', async (_what, code, codeError, words) => {
    Object.assign(world, { codeError });
    const { job, id, meanwhile } = await answeredLate('2fa_validate', code);
    expect(meanwhile).toEqual(OPEN);
    await reaches(job, 'failed');
    expect([message(job), openRequest(), ctx.appleAccounts.stateOfCode(id), status(), count('auth')]).toEqual([words, null, expect.objectContaining({ request: null, isSignedIn: false }), 'unauthenticated', 1]);
  });

  it('says that the sign-in did not finish when only that failed', async () => {
    world.tokenError = { error: 'GSA returned HTTP 503', error_type: 'RuntimeError' };
    const { job } = await answeredLate('app_tokens');
    await reaches(job, 'failed');
    expect(message(job)).toMatch(/^Apple took the code, but the sign-in did not finish/);
  });

  it('tells every screen when its check has failed, also for an account that is not saved yet', async () => {
    await inAddAccount('new@example.com');
    const request = ctx.appleAccounts.getCodeRequest('new@example.com')!;
    let go = () => {};
    Object.assign(world, { holdAt: '2fa_validate', asking: 0, hold: new Promise<void>((resolve) => { go = resolve; }) });
    vi.setSystemTime(request.end.at - 1_000);
    const entered = ctx.appleAccounts.submit2FA({ appleId: 'new@example.com', password: PASSWORD, code: '654321' }).catch((error) => error.code);
    await vi.waitFor(() => expect(world.asking).toBe(1));
    vi.setSystemTime(request.end.at + 1_000);
    const seen: unknown[] = [];
    ctx.appleAccounts.onChange(() => seen.push(ctx.appleAccounts.stateOfCode(request.id).request?.id));
    go();
    expect(await entered).toBe('APPLE_NO_SESSION');
    expect(seen.at(-1)).toBeUndefined();
    expect(seen.length).toBeGreaterThan(0);
  });

  it('is over for one that comes a second too late, and nothing goes to Apple', async () => {
    const job = await startJob('phone-1');
    await reaches(job, 'waiting_2fa');
    vi.setSystemTime(openRequest()!.end.at + 1_000);
    submitJobTwoFA(job, '123456');
    await reaches(job, 'failed');
    expect([count('2fa_validate'), count('auth'), status()]).toEqual([0, 1, 'unauthenticated']);
  });

  it.each([
    ['goes on when Apple wants a pause', 429, 'completed', null],
    // What Apple has just given it works only with the identity that is gone. Every other account waits for the same reason.
    ['ends when Apple no longer takes this computer', -29004, 'failed', 'SideLink has to sign in to Apple anew on this computer'],
  ])('%s at another account meanwhile, although this one has been let in', async (_what, error_code, end, says) => {
    const job = await startJob('phone-1');
    await reaches(job, 'waiting_2fa');
    let go = () => {};
    Object.assign(world, { holdAt: 'app_tokens', asking: 0, hold: new Promise<void>((resolve) => { go = resolve; }) });
    submitJobTwoFA(job, '123456');
    await vi.waitFor(() => expect(world.asking).toBe(1));
    world.authError = { error: true, error_code, error_message: 'No.', step: 'init' };
    expect((await inAddAccount('somebody.else@example.com')).code).toMatch(/^APPLE_(WANTS_A_PAUSE|IDENTITY_REFUSED)$/);
    expect(ctx.db.getJob(job)!.status).toBe('waiting_2fa');
    go();
    await reaches(job, end);
    expect([message(job)?.startsWith(says ?? '') ?? says, ctx.appleAccounts.get(accountId)!.status]).toEqual(says ? [true, 'unauthenticated'] : [null, 'active']);
  });
});

it('a job that waits hears that Apple no longer takes this computer, and not that nobody was in time', async () => {
  const job = await startJob('phone-1');
  await reaches(job, 'waiting_2fa');
  world.authError = { error: true, error_code: -29004, error_message: 'No.', step: 'init' };
  expect((await inAddAccount('somebody.else@example.com')).code).toBe('APPLE_IDENTITY_REFUSED');
  await reaches(job, 'failed');
  expect([message(job)?.split('.')[0], openRequest(), ctx.appleAccounts.get(accountId)!.status]).toEqual(['Apple no longer takes the identity of your computer', null, 'unauthenticated']);
});

describe('a computer that sleeps', () => {
  const sleep = () => vi.setSystemTime(Date.now() + DEFAULTS.appleCodeTtlMs + 1);
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); });

  it('while Apple sends the code leaves no job behind that waits for it, and the account says what is missing', async () => {
    const send = world.calls.push.bind(world.calls);
    world.calls.push = (call: any) => { if (call.command === '2fa_trigger') sleep(); return send(call); };
    const job = await startJob('phone-1');
    await reaches(job, 'failed');
    expect(ctx.db.getJob(job)!.error).toMatch(/^That code is no longer valid/);
    expect(ctx.appleAccounts.get(accountId)).toMatchObject({ status: 'unauthenticated', statusReason: 'APPLE_2FA_REQUIRED' });
  });

  it('or is asleep before the job begins to listen: that one looks once', async () => {
    // Nothing tells it any more.
    vi.spyOn(ctx.appleAccounts, 'onChange').mockReturnValue(() => {});
    vi.spyOn(ctx.logs, 'info').mockImplementation(((code: string) => { if (code === 'JOB_WAITING_2FA') sleep(); }) as any);
    const job = await startJob('phone-1');
    await reaches(job, 'failed');
    expect(ctx.db.getJob(job)!.error).toMatch(/^No code was entered in time/);
  });
});

describe('codes sent by SMS', () => {
  const phones = [{ id: 1, numberWithDialCode: '+1 (•••) •••-••12' }, { id: 2, numberWithDialCode: '+1 (•••) •••-••34' }];
  const refused = { error_code: -22981, error_message: 'Too many codes have been sent.' };

  it('say why Apple did not send the first one, and another phone can be chosen', async () => {
    Object.assign(world, { authType: 'secondaryAuth', phones, smsError: refused });
    const job = await startJob('phone-1');
    await reaches(job, 'waiting_2fa');
    expect(openRequest()!.delivery).toEqual({ sentTo: null, problem: expect.objectContaining({ message: 'Apple did not send the SMS to +1 (•••) •••-••12: Too many codes have been sent.' }) });

    world.smsError = null;
    await ctx.appleAccounts.requestSMS(appleId, 2);
    expect(openRequest()!.delivery).toEqual({ sentTo: 2 });
    submitJobTwoFA(job, '123456');
    await reaches(job, 'completed');
    expect(world.calls.find(call => call.command === '2fa_validate')).toMatchObject({ phone_id: 2 });
  });

  it.each([
    ['refuses', { error_code: -21665, error_message: 'Not now.' }, 'Apple did not send a code to your devices: Not now.', 'APPLE_2FA_SMS_FAILED'],
    ['cannot be reached', { error_code: -6, error_message: 'no connection' }, 'SideLink could not reach Apple to send a code to your devices.', 'APPLE_2FA_SEND_UNANSWERED'],
  ])('and codes for the devices are not called sent when Apple %s', async (_how, pushError, problem, code) => {
    Object.assign(world, { phones, pushError });
    await onTheCard();
    expect(openRequest()!.delivery).toEqual({ sentTo: null, problem: expect.objectContaining({ message: problem }) });
    // An SMS works, and stays the last one that did.
    await ctx.appleAccounts.requestSMS(appleId, 1);
    world.smsError = pushError;
    await expect(ctx.appleAccounts.resendCode(appleId)).rejects.toMatchObject({ code });
    expect(openRequest()!.delivery.sentTo).toBe(1);
  });

  it('do not replace the code on the devices when Apple refuses to send them', async () => {
    Object.assign(world, { phones, smsError: refused });
    await onTheCard();
    await expect(ctx.appleAccounts.requestSMS(appleId, 1)).rejects.toMatchObject({ code: 'APPLE_2FA_SMS_FAILED', message: expect.stringContaining('Too many codes') });
    expect(openRequest()!.delivery).toEqual({ sentTo: 'devices', problem: expect.objectContaining({ message: expect.stringContaining('••12') }) });
    await ctx.appleAccounts.complete2FAForAccount(accountId, '123456');
    expect(world.calls.find(call => call.command === '2fa_validate')).not.toHaveProperty('phone_id');
  });

  it('are checked with the phone that was asked, also for a waiting job', async () => {
    const job = await startJob('phone-1');
    await reaches(job, 'waiting_2fa');
    await ctx.appleAccounts.requestSMS(appleId, 7);
    submitJobTwoFA(job, '123456');
    await reaches(job, 'completed');
    expect(world.calls.find(call => call.command === '2fa_validate')).toMatchObject({ code: '123456', phone_id: 7 });
  });

  it('are not mixed up with codes from a trusted device', async () => {
    await expect(ctx.appleAccounts.refreshAuth(accountId)).rejects.toBeInstanceOf(Apple2FARequiredError);
    await ctx.appleAccounts.complete2FAForAccount(accountId, '123456');
    expect(world.calls.find(call => call.command === '2fa_validate')).not.toHaveProperty('phone_id');
  });

  it.each([[[], 1], [[{ id: 3, numberWithDialCode: '+1 (•••) •••-••12' }], 3]])('are sent at once for an account without a trusted device: %j', async (phones, phoneId) => {
    Object.assign(world, { authType: 'secondaryAuth', phones });
    await expect(ctx.appleAccounts.refreshAuth(accountId)).rejects.toBeInstanceOf(Apple2FARequiredError);
    expect(count('2fa_trigger')).toBe(0);
    expect(world.calls.find(call => call.command === 'sms_2fa')).toMatchObject({ phone_id: phoneId });
    await ctx.appleAccounts.complete2FAForAccount(accountId, '123456');
    expect(world.calls.find(call => call.command === '2fa_validate')).toMatchObject({ phone_id: phoneId });
  });
});

describe('a session that Apple ended early', () => {
  const work = vi.fn();
  const ended = () => new ProvisioningError('APPLE_SESSION_EXPIRED', 'Your Apple session has expired.');
  beforeEach(async () => {
    world.codeAccepted = true;
    await ctx.appleAccounts.refreshAuth(accountId);
    madeYesterday();
    world.calls = [];
    work.mockReset().mockRejectedValueOnce(ended()).mockResolvedValue('done');
  });

  it('is replaced once, and the work is done with the new one', async () => {
    expect(await ctx.appleAccounts.withDevClient(accountId, work)).toBe('done');
    expect(work).toHaveBeenCalledTimes(2);
    expect(work.mock.calls[0][0]).not.toBe(work.mock.calls[1][0]);
    expect(count('auth')).toBe(1);
    expect(status()).toBe('active');
  });

  it('is only called signed in again when that worked', async () => {
    const signedInAgain = vi.fn();
    await ctx.appleAccounts.withDevClient(accountId, work, signedInAgain);
    expect(signedInAgain).toHaveBeenCalledTimes(1);
    // The second time on one day SideLink does not sign in by itself.
    work.mockReset().mockRejectedValue(ended());
    await expect(ctx.appleAccounts.withDevClient(accountId, work, signedInAgain)).rejects.toMatchObject({ code: 'APPLE_SESSION_ENDED' });
    expect(signedInAgain).toHaveBeenCalledTimes(1);
  });

  it('is replaced once for two that found it at the same time, and for one that finds it later', async () => {
    const later = vi.fn().mockImplementationOnce(async () => { await first; throw ended(); }).mockResolvedValue('later');
    const both = [vi.fn().mockRejectedValueOnce(ended()).mockResolvedValue('a'), vi.fn().mockRejectedValueOnce(ended()).mockResolvedValue('b')];
    const first = Promise.all(both.map(each => ctx.appleAccounts.withDevClient(accountId, each)));
    const last = ctx.appleAccounts.withDevClient(accountId, later);
    expect(await first).toEqual(['a', 'b']);
    expect(await last).toBe('later');
    expect(count('auth')).toBe(1);
  });

  it.each([
    ['wants a code', () => { world.codeAccepted = false; }, 'requires_2fa', 'Apple wants a code'],
    ['refuses the password', () => { world.passwordRefused = true; }, 'session_expired', 'Apple did not accept this Apple Account or password'],
  ])('the account says so at once when Apple %s', async (_name, change, expected, message) => {
    change();
    const told: string[] = [];
    const stop = ctx.appleAccounts.onChange(() => told.push(status()));
    await expect(ctx.appleAccounts.withDevClient(accountId, work)).rejects.toThrow(message);
    stop();
    expect(status()).toBe(expected);
    expect(told).toContain(expected);
    expect(work).toHaveBeenCalledTimes(1);
  });

  it('is not suspected when something else went wrong', async () => {
    work.mockReset().mockRejectedValue(new Error('Apple is away'));
    await expect(ctx.appleAccounts.withDevClient(accountId, work)).rejects.toThrow('Apple is away');
    expect(work).toHaveBeenCalledTimes(1);
    expect(count('auth')).toBe(0);
  });
});

describe('when Apple refuses the password', () => {
  it('marks the account and does not send the same password again for the next job', async () => {
    world.passwordRefused = true;
    await reaches(await startJob('phone-1'), 'failed');
    await reaches(await startJob('phone-2'), 'failed');
    expect(count('auth')).toBe(1);
    expect(status()).toBe('session_expired');
  });

  it('does not send the saved one again when the person asks, and signing in with another clears it', async () => {
    world.passwordRefused = true;
    await expect(ctx.appleAccounts.refreshAuth(accountId)).rejects.toThrow('Apple did not accept this Apple Account or password');
    await expect(ctx.appleAccounts.reauthenticate(accountId)).rejects.toThrow('Apple refused the saved password');
    expect(count('auth')).toBe(1);
    expect(status()).toBe('session_expired');

    Object.assign(world, { passwordRefused: false, codeAccepted: true });
    await ctx.appleAccounts.signIn(appleId, 'new password');
    expect(status()).toBe('active');
    await expect(ctx.appleAccounts.refreshAuth(accountId)).resolves.toBeTruthy();
  });

  it.each([
    [-20970, 'unauthenticated', 'Apple did not take the sign-in, and did not look at your password (-20970)'],
    [-20209, 'locked', 'Apple has locked this Apple Account'],
  ])('and it is not the password (%d), it says what it is and waits for the owner', async (code, expected, words) => {
    world.authError = { error: true, error_code: code, error_message: 'Your Apple Account or password was incorrect.' };
    await reaches(await startJob('phone-1'), 'failed');
    await reaches(await startJob('phone-2'), 'failed');
    expect(count('auth')).toBe(1);
    expect(status()).toBe(expected);

    const error = await ctx.appleAccounts.signIn(appleId, 'password').catch((problem) => problem);
    expect(error.message).toContain(words);
    expect(describeError(error)).not.toMatch(/password was incorrect|or password/);
  });

  it('leaves the account alone when nothing reached Apple', async () => {
    world.authError = { error: true, error_code: -7, error_message: 'no connection to Apple', step: 'init' };
    await expect(ctx.appleAccounts.refreshAuth(accountId)).rejects.toThrow('SideLink could not reach Apple');
    expect(status()).toBe('active');
  });

  it('a helper program that ends before it has read the question fails this one sign-in, and not all of SideLink', async () => {
    world.diesAtOnce = true;
    await expect(ctx.appleAccounts.refreshAuth(accountId)).rejects.toThrow('gave no answer (exit 1)');
    // Nobody can tell from outside whether the password went out, so nothing sends it again before somebody presses.
    expect(status()).toBe('unauthenticated');
  });
});

describe('account type', () => {
  it.each([
    ['Individual', [], 'unknown'], ['Company/Organization', [], 'unknown'], ['In-House', undefined, 'unknown'], [undefined, [], 'unknown'],
    ['Company/Organization', [{ membershipType: 'paid' }], 'paid'], ['Individual', [{ name: 'Free Provisioning' }], 'free'],
  ])('%s with memberships %j is %s', async (type, memberships, expected) => {
    Object.assign(world, { codeAccepted: true, teams: [{ teamId: 'TEAM', name: 'Team', type, memberships }] });
    expect((await ctx.appleAccounts.signIn(appleId, 'password')).accountType).toBe(expected);
  });

  it('is corrected for a saved account when its session is checked', async () => {
    world.teams = [{ teamId: 'TEAM', name: 'Team', type: 'Company/Organization', memberships: [] }];
    saveSession(ctx.db, accountId, { cookiesJson: '["myacinfo=token"]', sessionId: 'id' });
    ctx.db.prepare('UPDATE apple_accounts SET last_auth_at = ?').run('2020-01-01T00:00:00.000Z');
    await ctx.appleAccounts.refreshAuth(accountId);
    expect(ctx.appleAccounts.get(accountId)?.accountType).toBe('unknown');
  });
});
