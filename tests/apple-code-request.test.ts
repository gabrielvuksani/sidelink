// One code request per Apple account, whoever asks, and what happens when Apple refuses.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const world = vi.hoisted(() => ({
  scripts: '', calls: [] as any[], authType: 'trustedDeviceSecondaryAuth', phones: [] as any[],
  diesAtOnce: false, passwordRefused: false, codeAccepted: false, authError: null as any, tokenError: null as any, smsError: null as any, pushError: null as any, codeError: null as any, hold: null as Promise<void> | null, asking: 0,
  teams: [{ teamId: 'TEAM', name: 'Team', type: 'Individual', memberships: [] }] as any[],
}));

vi.mock('../src/server/apple/anisette', () => ({ getAnisetteData: async () => ({}) }));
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
      world.codeAccepted = true;
      return { error: false, validated: true };
    }
    if (request.command === 'app_tokens' && world.tokenError) return world.tokenError;
    if (request.command === 'app_tokens') return { error: false, token: `token-${world.calls.length}` };
    return { error: false, triggered: true, sent: true };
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
        if (JSON.parse(input).command === 'auth') { world.asking += 1; await world.hold; }
        child.stdout.emit('data', Buffer.from(JSON.stringify(answer(JSON.parse(input)))));
        child.emit('close', 0);
      }) });
      return child;
    },
  };
});

import { createAppContext, type AppContext } from '../src/server/context';
import { cancelJob, onPipelineUpdate, startInstallPipeline, submitJobTwoFA } from '../src/server/pipeline';
import { DEFAULTS } from '../src/shared/constants';
import { projectHelperJob } from '../src/server/services/helper-job-projector';
import { Apple2FARequiredError, ProvisioningError } from '../src/server/utils/errors';
import { writeApp } from './support/app-file';
import { createEncryptionProvider } from './support/encryption';

const appleId = 'owner@example.com';
let ctx: AppContext;
let root: string;
let accountId: string;

const count = (command: string) => world.calls.filter(call => call.command === command).length;
const status = () => ctx.appleAccounts.get(accountId)!.status;

beforeEach(() => {
  Object.assign(world, { calls: [], authType: 'trustedDeviceSecondaryAuth', phones: [], diesAtOnce: false, passwordRefused: false, codeAccepted: false, authError: null, tokenError: null, smsError: null, pushError: null, codeError: null, hold: null, asking: 0,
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

  it('closes when the last waiting job is cancelled, so the next one gets a new code', async () => {
    const first = await startJob('phone-1');
    await reaches(first, 'waiting_2fa');
    cancelJob(ctx.db, first);
    await reaches(first, 'failed');
    await reaches(await startJob('phone-1'), 'waiting_2fa');
    expect(count('2fa_trigger')).toBe(2);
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
    await expect(ctx.appleAccounts.refreshAuth(accountId)).rejects.toBeInstanceOf(Apple2FARequiredError);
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
    const { expiresAt } = openRequest()!;
    await ctx.appleAccounts.resendCode(appleId);
    expect([count('auth'), count('2fa_trigger')]).toEqual([1, 2]);
    await ctx.appleAccounts.requestSMS(appleId, 7);
    await ctx.appleAccounts.resendCode(appleId);
    expect(world.calls.filter((call) => call.command === 'sms_2fa').map((call) => call.phone_id)).toEqual([7, 7]);
    expect(openRequest()!.expiresAt).toBe(expiresAt);
    submitJobTwoFA(job, '123456');
    await reaches(job, 'completed');
  });

  it('keeps the request while a person has it on a screen, also when the last job is cancelled', async () => {
    const job = await startJob('phone-1');
    await reaches(job, 'waiting_2fa');
    await onTheCard();
    cancelJob(ctx.db, job);
    await reaches(job, 'failed');
    await ctx.appleAccounts.complete2FAForAccount(accountId, '123456');
    expect([count('2fa_trigger'), status()]).toEqual([1, 'active']);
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

  it.each(['authError', 'tokenError'] as const)('is not checked twice when Apple took it and only the sign-in after it got no answer: %s', async (step) => {
    const jobs = await twoWaiting();
    world[step] = { error: 'GSA returned HTTP 503', error_type: 'RuntimeError' };
    submitJobTwoFA(jobs[0], '123456');
    await says(jobs, /could not reach Apple/);
    world[step] = null;
    submitJobTwoFA(jobs[0], '123456');
    for (const job of jobs) await reaches(job, 'completed');
    expect(count('2fa_validate')).toBe(1);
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
    expect(message(job)).toMatch(/No code was entered in time/);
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
    ctx.db.updateAppleAccountSession(accountId, { cookiesJson: '["myacinfo=token"]', sessionId: 'id' });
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
    ['refuses', { error_code: 429, error_message: 'HTTP 429' }, 'Apple did not send a code to your devices: HTTP 429', 'APPLE_2FA_SMS_FAILED'],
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

  it('tries again when the person asks, and signing in clears it', async () => {
    world.passwordRefused = true;
    await expect(ctx.appleAccounts.refreshAuth(accountId)).rejects.toThrow('Apple did not accept this Apple Account or password');
    await expect(ctx.appleAccounts.reauthenticate(accountId)).rejects.toThrow('Apple did not accept this Apple Account or password');
    expect(count('auth')).toBe(2);
    expect(status()).toBe('session_expired');

    Object.assign(world, { passwordRefused: false, codeAccepted: true });
    await ctx.appleAccounts.signIn(appleId, 'new password');
    expect(status()).toBe('active');
    await expect(ctx.appleAccounts.refreshAuth(accountId)).resolves.toBeTruthy();
  });

  it('leaves the account alone when Apple could not be reached', async () => {
    world.authError = { error: 'GSA returned HTTP 503', error_type: 'RuntimeError' };
    await expect(ctx.appleAccounts.refreshAuth(accountId)).rejects.toThrow('GSA returned HTTP 503');
    expect(status()).toBe('active');
  });

  it('a helper program that ends before it has read the question fails this one sign-in, and not all of SideLink', async () => {
    world.diesAtOnce = true;
    await expect(ctx.appleAccounts.refreshAuth(accountId)).rejects.toThrow('gave no answer (exit 1)');
    expect(status()).toBe('active');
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
    ctx.db.updateAppleAccountSession(accountId, { cookiesJson: '["myacinfo=token"]', sessionId: 'id' });
    ctx.db.prepare('UPDATE apple_accounts SET last_auth_at = ?').run('2020-01-01T00:00:00.000Z');
    await ctx.appleAccounts.refreshAuth(accountId);
    expect(ctx.appleAccounts.get(accountId)?.accountType).toBe('unknown');
  });
});
