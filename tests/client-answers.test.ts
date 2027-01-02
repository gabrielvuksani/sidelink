// The page's own calls against the real server. An answer in another shape leaves a page empty.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { api, setSessionExpiredHandler } from '../src/client/src/lib/api';
import { getErrorMessage } from '../src/client/src/lib/errors';
import { reconcileInstallJobSnapshot } from '../src/client/src/lib/job-observer';
import { noteTimeMs } from '../src/client/src/lib/plain-words';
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
    expect(await says(api.submitApple2FA({ appleId: 'refused@example.com', password: 'x', code: '123456' }))).toBe('Apple has locked this Apple Account. Unlock it at iforgot.apple.com, then sign in again.');
  });

  it('and leaves a note up for as long as it takes to read', () => {
    expect(noteTimeMs('Signed in')).toBe(4_000);
    expect(noteTimeMs('x'.repeat(200))).toBe(14_000);
  });
});
