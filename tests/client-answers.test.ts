// The page's own calls against the real server. An answer in another shape leaves a page empty.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { api, setSessionExpiredHandler } from '../src/client/src/lib/api';
import { getErrorMessage } from '../src/client/src/lib/errors';
import { reconcileInstallJobSnapshot } from '../src/client/src/lib/job-observer';
import { noteTimeMs } from '../src/client/src/lib/plain-words';
import { markPassword, openCodeRequest } from '../src/server/apple/code-request';
import { Apple2FARequiredError, AppleAuthError, AppleRuntimeError, CertificateMissingError, ProvisioningError } from '../src/server/utils/errors';
import { startTestServer, type TestServer } from './support/test-server';

let sidelink: TestServer;
beforeAll(async () => {
  sidelink = await startTestServer();
  vi.stubGlobal('document', { cookie: sidelink.page.Cookie });
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    const call = sidelink.request[init.method!.toLowerCase() as 'get' | 'put'](path).set({ ...sidelink.page, ...init.headers as Record<string, string> });
    const answer = await (init.body ? call.send(String(init.body)) : call);
    return new Response(answer.text, { status: answer.status, headers: { 'Content-Type': String(answer.headers['content-type']), ETag: String(answer.headers.etag ?? '') } });
  });
});
afterAll(() => {
  vi.unstubAllGlobals();
  sidelink.close();
});

describe('what a page reads', () => {
  it.each([
    'listAppleAccounts', 'listDevices', 'listIpas', 'listSources', 'listTrustedSources', 'listCommunitySources', 'listJobs', 'listInstalledApps',
    'checkAppUpdates', 'listLogs', 'getAutoRefreshStates', 'listAppleAppIds', 'listAppleAppIdUsage', 'listAppleCertificates',
  ] as const)('%s gives a list', async (call) => {
    expect((await api[call]()).data).toBeInstanceOf(Array);
  });

  it.each([
    ['authStatus', 'setupComplete'], ['getCombinedSources', 'apps'], ['getSelfHostedSource', 'apps'], ['today', 'actions'], ['getScheduler', 'enabled'],
    ['desktopHealth', 'readiness'], ['helperDoctor', 'platform'], ['exportConfig', 'sources'], ['health', 'uptime'], ['getWebhookUrl', 'url'],
  ] as const)('%s gives its fields', async (call, field) => {
    expect((await api[call]()).data).toHaveProperty(field);
  });

  it('says in Activity which failure has been settled since', async () => {
    const { db } = sidelink.ctx;
    const accountId = db.upsertAppleAccount({ appleId: 'owner@example.com', teamId: 'TEAM', teamName: 'Personal', accountType: 'free', status: 'active', passwordEncrypted: 'x', cookiesJson: '[]' });
    const at = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
    const certificate = (id: string, minutes: number) => db.saveCertificate({ id, accountId, teamId: 'TEAM', serialNumber: id, commonName: id, certificatePem: 'PEM', privateKeyPem: 'key', portalCertificateId: id, expiresAt: at(9_999), revokedAt: null, createdAt: at(minutes) });
    certificate('old', -60);
    db.noteCertificateNotSeen('old');
    db.createJob({ id: 'failed', accountId, ipaId: null, deviceUdid: 'phone', includeExtensions: false, bundleIdStrategy: 'randomized', customDisplayName: null, receiptAppName: 'Notes', operation: 'install', installedAppId: null,
      outcomeReconciledAt: null, status: 'failed', currentStep: 'provision', steps: [], error: new CertificateMissingError('Apple no longer shows it.').message, revision: 0, createdAt: at(-20), updatedAt: at(-20) });
    const failed = async () => (await api.listJobs()).data!.find((job) => job.id === 'failed')!;
    const before = await failed();
    expect(before.isSettled).toBe(false);
    certificate('new', -10);
    expect(await failed()).toMatchObject({ isSettled: true, error: expect.stringContaining('replace the certificate there') });
    // The page that was open or kept its list, and the same task asked for alone
    expect(reconcileInstallJobSnapshot([before], [await failed()])[0].isSettled).toBe(true);
    expect((await api.getJob('failed')).data).toEqual(await failed());
  });

  it('gives your own source as you saved it', async () => {
    const mine = { name: 'My apps', identifier: 'com.example.source', apps: [{ name: 'Field Notes', bundleIdentifier: 'com.example.notes', versions: [{ version: '1.0', downloadURL: 'https://example.com/notes.ipa' }] }] };
    const before = await api.getSelfHostedSource();
    const saved = await api.updateSelfHostedSource(mine as never, before.version!);

    const now = await api.getSelfHostedSource();
    expect(now.data).toMatchObject(mine);
    expect(saved).toMatchObject({ data: now.data, version: now.version });
    expect(now.version).not.toBe(before.version);

    const unfinished = { ...mine, apps: [{ name: 'Field Notes', bundleIdentifier: 'com.example.notes' }] };
    await expect(api.updateSelfHostedSource(unfinished as never, now.version!)).rejects.toThrow('An app in this source has no versions and no downloadURL');
    expect((await api.getSelfHostedSource()).data).toMatchObject(mine);
  });

  it('replaces your own source only in the version you have seen', async () => {
    const source = (name: string) => ({ name, apps: [] }) as never;
    const { version: seen = '' } = await api.getSelfHostedSource();
    await api.updateSelfHostedSource(source('Saved in the other window'), seen);

    await expect(api.updateSelfHostedSource(source('Mine'), seen)).rejects.toMatchObject({ status: 412, message: expect.stringContaining('was changed somewhere else') });
    await expect(api.updateSelfHostedSource(source('Mine'), '')).rejects.toMatchObject({ status: 428 });
    const now = await api.getSelfHostedSource();
    expect(now.data?.name).toBe('Saved in the other window');

    // A save whose answer got lost is sent again. It is there already, so it stands against nothing.
    expect(await api.updateSelfHostedSource(source('Saved in the other window'), seen)).toMatchObject({ version: now.version });
    // A proxy that packs the answers marks the version as weak.
    expect(await api.updateSelfHostedSource(source('Mine'), `W/${now.version}`)).toMatchObject({ data: { name: 'Mine' } });
  });
});

describe('what the page says when something was refused', () => {
  const locked = () => new AppleAuthError('APPLE_AUTH_ACCOUNT_LOCKED', 'Apple has locked this Apple Account', 'Unlock it at iforgot.apple.com, then sign in again.');
  let accountId: string;
  beforeAll(() => {
    const { db } = sidelink.ctx;
    accountId = db.upsertAppleAccount({ appleId: 'refused@example.com', teamId: 'TEAM', teamName: 'Personal', accountType: 'free', status: 'active', passwordEncrypted: 'x', cookiesJson: '[]' });
    db.saveCertificate({ id: 'in-use', accountId, teamId: 'TEAM', serialNumber: '2', commonName: 'In use', certificatePem: 'PEM', privateKeyPem: 'key', portalCertificateId: 'Q', expiresAt: new Date(Date.now() + 86_400_000).toISOString(), revokedAt: null, createdAt: new Date().toISOString() });
    db.saveAppId({ id: 'left', accountId, teamId: 'TEAM', portalAppIdId: 'left', bundleId: 'com.left', name: 'Left', originalBundleId: 'com.left', createdAt: new Date().toISOString(), madeAt: null } as any);
  });
  afterEach(() => { vi.restoreAllMocks(); });
  const says = (work: Promise<unknown>) => work.then(() => 'nothing', getErrorMessage);
  const refuse = (error: Error) => vi.spyOn(sidelink.ctx.appleAccounts, 'getDevClient').mockRejectedValue(error);

  // A refusal by Apple is a 401 too. The page must not take it for the end of its own login.
  it.each([
    [() => new Apple2FARequiredError('trustedDeviceSecondaryAuth'), 'Apple wants a code. Choose Sign in again on the page Apple Account, then try again.'],
    [locked, 'Apple has locked this Apple Account. Unlock it at iforgot.apple.com, then sign in again.'],
    [() => new AppleRuntimeError('A part of SideLink is missing: sidelink-identity', 'Install SideLink again.'), 'A part of SideLink is missing: sidelink-identity. Install SideLink again.'],
    [() => new ProvisioningError('X', 'Apple gave no reason.'), 'Apple gave no reason.'],
  ])('it also says what to do: %#', async (error, expected) => {
    refuse(error());
    expect(await says(api.rotateCertificate(accountId, 'in-use'))).toBe(expected);
    expect(await says(api.deleteAppleAppId('left'))).toBe(`Apple did not delete this App ID, so it is still here. ${expected}`);
  });

  // Nobody knows every word Apple can use. With these, the page would think that its own login is over.
  it('stays signed in to SideLink, whatever Apple says', async () => {
    const signedOut = vi.fn();
    setSessionExpiredHandler(signedOut);
    refuse(new AppleAuthError('GSA_ERROR', 'Your session has expired'));
    expect(await says(api.rotateCertificate(accountId, 'in-use'))).toBe('Your session has expired');
    expect(signedOut).not.toHaveBeenCalled();
  });

  it.each([
    [() => new Apple2FARequiredError('trustedDeviceSecondaryAuth'), 'Apple wants a code. Choose Sign in again on the page Apple Account, then try again.', 'Apple wants a code. Open Settings, sign in to your Apple Account there and enter it.'],
    [() => new Error('fetch failed'), 'fetch failed', 'Your computer could not reach Apple. Try again.'],
  ])('"Check with Apple" says that it failed, beside the saved list: %#', async (error, reason, onPhone) => {
    const { request, phone, page } = sidelink;
    const before = (await request.get('/api/helper/app-ids').set(phone)).body;
    expect(before.data).not.toEqual([]);
    refuse(error());
    // Always a 200: older phone apps take a 401 for the end of the pairing, and ask again after a 5xx.
    expect(await request.get('/api/helper/app-ids?sync=true&signIn=true').set(phone)).toMatchObject({ status: 200, body: { ...before, problem: onPhone } });
    expect((await request.get('/api/apple/app-ids?sync=true&signIn=true').set(page)).body).toMatchObject({ ok: true, problem: reason });
    expect(before).not.toHaveProperty('problem');
  });

  it('also in the form for a code', async () => {
    vi.spyOn(sidelink.ctx.appleAccounts, 'submit2FA').mockRejectedValue(locked());
    expect(await says(api.submitApple2FA({ appleId: 'refused@example.com', password: 'x', code: '123456', requestId: undefined }))).toBe('Apple has locked this Apple Account. Unlock it at iforgot.apple.com, then sign in again.');
  });

  it('and for a locked account the page asks whether it is unlocked, and says so to the server only then', async () => {
    const signIn = vi.spyOn(sidelink.ctx.appleAccounts, 'signIn').mockRejectedValue(locked());
    const lockOf = vi.spyOn(sidelink.ctx.appleAccounts, 'lockOf').mockReturnValue({ number: 7, isCertain: true });
    const problem = await api.appleSignIn('refused@example.com', 'x').catch((error) => error);
    expect(problem.data).toMatchObject({ isLocked: true, lock: 7, error: expect.stringContaining('iforgot.apple.com') });
    await api.appleSignIn('refused@example.com', 'x', 7).catch(() => {});
    expect(signIn.mock.calls.map(([, , unlocked]) => unlocked)).toEqual([null, 7]);
    // Also at the code, and no longer when it is over.
    const atTheCode = await api.submitApple2FA({ appleId: 'refused@example.com', password: 'x', code: '123456', requestId: undefined }).catch((error) => error);
    expect(atTheCode.data).toMatchObject({ isLocked: true, lock: 7, data: null });
    lockOf.mockReturnValue(null);
    signIn.mockRejectedValue(new AppleAuthError('GSA_ERROR', 'No'));
    expect((await api.appleSignIn('refused@example.com', 'x').catch((error) => error)).data).toMatchObject({ isLocked: false, lock: null });
    signIn.mockRestore();
    lockOf.mockRestore();
  });

  it('and opening a code sends nothing, on the page and on the phone, also when it is over, and counts as having it on a screen', async () => {
    const { ctx, request, phone } = sidelink;
    const id = ctx.db.upsertAppleAccount({ appleId: 'waits@example.com', teamId: 'TEAM', teamName: 'Personal', accountType: 'free', status: 'active', passwordEncrypted: ctx.encryption.encrypt('saved'), cookiesJson: '[]' });
    const signIns = [vi.spyOn(ctx.appleAccounts, 'signIn'), vi.spyOn(ctx.appleAccounts, 'reauthenticate')];
    const path = `/api/helper/apple/accounts/${id}/code-request`;
    for (const [onPage, read, open] of [
      [true, () => api.getAppleCodeRequest(id), () => api.openAppleCode(id)],
      [false, async () => (await request.get(path).set(phone)).body, async () => (await request.post(path).set(phone)).body],
    ] as const) {
      const isOpen = () => ctx.appleAccounts.getCodeRequest('waits@example.com') !== null;
      const ask = () => {
        const error = new Apple2FARequiredError('trustedDeviceSecondaryAuth', []);
        openCodeRequest('waits@example.com', { appleId: 'waits@example.com', adsid: '', idmsToken: '', password: markPassword('saved'), identity: {} as any, error });
        return { error, shown: expect.objectContaining({ requires2FA: true, id: error.id, ...(onPage ? { appleId: 'waits@example.com' } : { codeHint: expect.any(String) }) }) };
      };
      // A task only reads it for its hint. When that task is gone, so is the code.
      const first = ask();
      expect((await read()).data).toEqual(first.shown);
      ctx.appleAccounts.closeCodeRequest(id, first.error);
      expect(isOpen()).toBe(false);
      const second = ask();
      expect((await open()).data).toEqual(second.shown);
      ctx.appleAccounts.closeCodeRequest(id, second.error);
      expect(isOpen()).toBe(true);
      vi.useFakeTimers({ toFake: ['Date'], now: second.error.end.at + 1 });
      expect((await open()).data).toBeNull();
      vi.useRealTimers();
    }
    for (const signIn of signIns) expect(signIn).not.toHaveBeenCalled();
    ctx.db.deleteAppleAccount(id);
  });

  it('and whether a code can still be entered is told by its number, also for an account that is not saved yet', async () => {
    const { ctx, request, phone } = sidelink;
    vi.useFakeTimers({ toFake: ['Date'] });
    const error = new Apple2FARequiredError('trustedDeviceSecondaryAuth', []);
    openCodeRequest('Somebody.New@example.com', { appleId: 'Somebody.New@example.com', adsid: '', idmsToken: '', password: '', identity: {} as any, error });
    const both = async (id = error.id) => [(await api.getAppleCodeState(id)).data, (await request.get(`/api/helper/apple/code-requests/${id}`).set(phone)).body.data];
    const MINUTES = 60_000;
    vi.setSystemTime(Date.now() + 4 * MINUTES);
    const left = expect.toSatisfy((ms: number) => ms > 5.9 * MINUTES && ms <= 6 * MINUTES);
    expect(await both()).toEqual([
      { request: expect.objectContaining({ id: error.id, msLeft: left, appleId: 'Somebody.New@example.com' }), isSignedIn: false },
      { request: expect.objectContaining({ id: error.id, msLeft: left, codeHint: expect.any(String) }), isSignedIn: false },
    ]);
    const over = { request: null, isSignedIn: false };
    expect(await both('another')).toEqual([over, over]);
    vi.setSystemTime(Date.now() + 7 * MINUTES);
    expect(await both()).toEqual([over, over]);
    expect((await request.get(`/api/helper/apple/code-requests/${error.id}`)).status).toBe(401);
    expect(ctx.appleAccounts.list().some(({ appleId }) => appleId === 'Somebody.New@example.com')).toBe(false);
    vi.useRealTimers();
  });

  it('and a phone may ask for a sign-in, a code or an SMS as often as the page', async () => {
    const { ctx, request, phone } = sidelink;
    vi.spyOn(ctx.appleAccounts, 'signIn').mockRejectedValue(locked());
    vi.spyOn(ctx.appleAccounts, 'requestSMS').mockRejectedValue(locked());
    const answers = [];
    for (let press = 0; press < 7; press += 1) {
      answers.push((await request.post(press % 2 ? '/api/helper/apple/2fa/sms' : '/api/helper/apple/signin').set(phone).send({ appleId: 'refused@example.com', password: 'x', phoneId: 1 })).body.code);
    }
    // All of them together, as on the page.
    expect(answers.slice(0, 5)).toEqual(Array(5).fill('APPLE_ACCOUNT_LOCKED'));
    expect(answers.slice(5)).toEqual(['RATE_LIMITED', 'RATE_LIMITED']);
  });


  it('and a code for a task counts with the others, on the page and on the phone', async () => {
    const { ctx, request, page, phone } = sidelink;
    vi.spyOn(ctx.appleAccounts, 'submit2FA').mockRejectedValue(locked());
    const code = { appleId: 'refused@example.com', password: 'x', code: '123456', expectedRevision: 0, expectedUpdatedAt: new Date().toISOString() };
    // The tests above have used some of the five.
    vi.useFakeTimers({ now: Date.now() + 2 * 60_000, toFake: ['Date'] });
    for (const [client, account, task] of [[page, '/api/apple/2fa', '/api/install/jobs/gone/2fa'], [phone, '/api/helper/apple/2fa', '/api/helper/jobs/gone/commands/2fa']] as const) {
      const answers: number[] = [];
      for (let press = 0; press < 7; press += 1) answers.push((await request.post(press % 2 ? task : account).set(client).send(code)).status);
      expect(answers).toEqual([401, 404, 401, 404, 401, 429, 429]);
    }
    vi.useRealTimers();
  });

  it('and a press for another code names the request on its screen, on the page and on the phone', async () => {
    const { ctx, request, phone } = sidelink;
    vi.useFakeTimers({ now: Date.now() + 10 * 60_000, toFake: ['Date'] });
    const open = new Apple2FARequiredError('trustedDeviceSecondaryAuth', []);
    const [resend, sms] = [vi.spyOn(ctx.appleAccounts, 'resendCode').mockResolvedValue(open), vi.spyOn(ctx.appleAccounts, 'requestSMS').mockResolvedValue(open)];
    const shown = { appleId: 'somebody@example.com', id: 'the one on the screen' };
    await api.resendAppleCode(shown);
    await api.requestAppleSMS(shown, 2);
    const body = { appleId: shown.appleId, requestId: shown.id, phoneId: 2 };
    for (const way of ['resend', 'sms']) expect((await request.post(`/api/helper/apple/2fa/${way}`).set(phone).send(body)).status).toBe(200);
    expect([resend.mock.calls, sms.mock.calls]).toEqual([Array(2).fill([shown.appleId, shown.id]), Array(2).fill([shown.appleId, 2, shown.id])]);
    vi.useRealTimers();
  });

  it('and leaves a note up for as long as it takes to read', () => {
    expect(noteTimeMs('Signed in')).toBe(4_000);
    expect(noteTimeMs('x'.repeat(200))).toBe(14_000);
  });

  it('and the phone hears by a code of its own that the saved password cannot be read, also for an account that still works', async () => {
    const { ctx, request, phone } = sidelink;
    // The phone may press only so often in a minute, and the tests before this one count that.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 3_600_000 });
    for (const status of ['active', 'unauthenticated'] as const) {
      const id = ctx.db.upsertAppleAccount({ appleId: 'unread@example.com', teamId: 'TEAM', teamName: 'Personal', accountType: 'free', status, passwordEncrypted: 'x', cookiesJson: '[]' });
      const answer = await request.post(`/api/helper/apple/accounts/${id}/reauth`).set(phone);
      // The iPhone app asks for the password when it reads this code.
      expect([answer.status, answer.body]).toMatchObject([401, { ok: false, code: 'APPLE_REAUTH_REQUIRED', error: 'SideLink can no longer read the saved password of this Apple Account. Enter it once more.' }]);
      ctx.db.deleteAppleAccount(id);
    }
    vi.useRealTimers();
  });
});
