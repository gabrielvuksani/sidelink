// What happens to the apps when a signing certificate comes to its end: the real
// jobs, scheduler and first screen, with a made-up Apple and phone.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const signing = vi.hoisted(() => ({ during: async () => {} }));
vi.mock('../src/server/signing', async importOriginal => ({
  ...await importOriginal<typeof import('../src/server/signing')>(),
  rehearseSigning: vi.fn(async () => {}),
  signIpa: vi.fn(async ({ app }: { app: { workDir: string } }) => { await signing.during(); return { signedIpaPath: app.workDir }; }),
}));

import { createAppContext, type AppContext } from '../src/server/context';
import { awaitJobTerminal, startInstallPipeline } from '../src/server/pipeline';
import { installError } from '../src/server/adapters/install-error';
import { CertificateManager } from '../src/server/apple';
import { readDailyOperationsSnapshot } from '../src/server/services/daily-operations-service';
import { projectHelperJob } from '../src/server/services/helper-job-projector';
import { projectHelperAutoRefreshStates } from '../src/server/services/helper-rest-projector';
import { deleteAppleAppId, replaceCertificate } from '../src/server/services/shared-backend';
import { ProvisioningError } from '../src/server/utils/errors';
import { writeApp } from './support/app-file';
import { appleRefusal, FakeApple } from './support/fake-apple';
import { createEncryptionProvider } from './support/encryption';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Real jobs run here, and a busy computer takes a while. */
const eventually = (check: () => void) => vi.waitFor(check, { timeout: 20_000 });
const inMs = (ms: number) => new Date(Date.now() + ms).toISOString();

let root: string;
let ctx: AppContext;
let apple: FakeApple;
let accountId: string;
let phones: string[];
let onPhone: string[];

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-certificate-end-'));
  ctx = createAppContext({ dataDir: root, encryption: createEncryptionProvider('a made-up secret'), allowPhysicalDeviceIO: false });
  apple = new FakeApple();
  phones = ['phone-1', 'phone-2'];
  onPhone = [];
  signing.during = async () => {};
  accountId = ctx.db.upsertAppleAccount({ appleId: 'owner@example.com', teamId: 'TEAM', teamName: 'Personal', accountType: 'free', status: 'active', passwordEncrypted: 'x', cookiesJson: '[]' });
  vi.spyOn(ctx.appleAccounts, 'refreshAuth').mockResolvedValue({} as any);
  vi.spyOn(ctx.appleAccounts, 'getDevClient').mockImplementation(async () => apple.client);
  vi.spyOn(ctx.devices, 'list').mockImplementation(() => phones.map(udid => ({ udid, name: udid, connection: 'online', paired: true })) as any);
  vi.spyOn(ctx.devices, 'get').mockImplementation(udid => ({ udid, name: udid }) as any);
  vi.spyOn(ctx.devices, 'installApp').mockImplementation(async udid => { onPhone.push(udid); });
  vi.spyOn(ctx.devices, 'verifyInstalledApp').mockImplementation(async (deviceUdid, bundleId) => ({ deviceUdid, deviceName: deviceUdid, bundleId,
    bundleVersion: '7', bundleShortVersion: '1.2', profileValidated: true, verifiedAt: inMs(0), profileExpirySource: 'issued-profile' }) as any);
  vi.spyOn(ctx.devices, 'readInstalledProfiles').mockRejectedValue(new Error('not available'));
  vi.spyOn(ctx.scheduler as any, 'fireWebhook').mockResolvedValue(undefined);
});
afterEach(() => {
  ctx.shutdown();
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

async function install(name: string, phone = 'phone-1'): Promise<string> {
  const file = path.join(root, `${name}.ipa`);
  writeApp(file, name, { CFBundleIdentifier: `com.example.${name}`, CFBundleShortVersionString: '1.2', CFBundleVersion: '7' });
  const ipa = await ctx.ipas.processUpload(file, `${name}.ipa`);
  const job = await startInstallPipeline(ctx.pipelineDeps, { accountId, ipaId: ipa.id, deviceUdid: phone });
  expect(await awaitJobTerminal(ctx.db, job.id)).toMatchObject({ status: 'completed', error: null });
  return ctx.db.listInstalledApps().find(app => app.appName === name)!.id;
}
const app = (id: string) => ctx.db.getInstalledApp(id)!;
const certificateOf = (id: string) => ctx.db.getCertificateById(app(id).certificateId)!;

/** Lets time pass for the certificate, and for an app when it is named. */
function leave(ms: number, appId?: string): void {
  const [cert] = apple.certificates;
  cert.expirationDate = inMs(ms);
  ctx.db.prepare('UPDATE certificates SET expires_at = ?, created_at = ?').run(inMs(ms), inMs(ms - 365 * DAY));
  if (appId) ctx.db.prepare('UPDATE installed_apps SET expires_at = ? WHERE id = ?').run(inMs(ms), appId);
}
const actions = async () => (await readDailyOperationsSnapshot(ctx)).actions;

describe('renewing with a certificate that has two days left', () => {
  it.each([
    ['paid, a profile for a full year', 365, false], ['paid, a profile that ends with the certificate', 365, true],
    ['free, a profile for a full week', 7, false], ['free, a profile that ends with the certificate', 7, true],
  ])('gets a new one: %s', async (_name, profileDays, together) => {
    Object.assign(apple, { profileDays, profilesEndWithCertificate: together });
    const id = await install('notes');
    const old = app(id).certificateId;
    leave(47 * HOUR, id);
    ctx.scheduler.start();
    await eventually(() => expect(app(id).certificateId).not.toBe(old));

    expect(apple.asked('submitCSR')).toHaveLength(2);
    // The old one goes only when Apple lets no profile last longer than that one.
    expect(apple.asked('revoke')).toEqual(together ? [`revoke ${ctx.db.getCertificateById(old)!.serialNumber}`] : []);
    expect(Date.parse(app(id).expiresAt)).toBeGreaterThan(Date.now() + 6 * DAY);
    expect(Date.parse(app(id).expiresAt)).toBeLessThanOrEqual(Date.parse(certificateOf(id).expiresAt));
  });

  it('never records an app past the end of its certificate', async () => {
    Object.assign(apple, { profileDays: 365, certificateDays: 100 });
    const id = await install('notes');
    expect(app(id).expiresAt).toBe(certificateOf(id).expiresAt);
  });
});

describe('when the slots are full and SideLink gives up its own', () => {
  it('renews every other app of that account straight after, and Today says so while it lasts', async () => {
    apple.slots = 1;
    const ids = [await install('notes'), await install('maps'), await install('radio', 'phone-2')];
    leave(47 * HOUR, ids[0]);
    phones = ['phone-1'];
    const seen: string[][] = [];
    signing.during = async () => { seen.push((await actions()).filter(action => action.id === 'certificate-ended').map(action => action.title)); };
    ctx.scheduler.start();

    await eventually(() => { for (const id of ids.slice(0, 2)) expect(app(id).certificateEndedAt).toBeNull(); expect(apple.asked('revoke')).toHaveLength(1); });
    // While the first one was signed, all three were cut off. Then one less each time.
    expect(seen).toEqual([['3 apps may not open until they are renewed'], ['2 apps may not open until they are renewed']]);
    // The third one's phone is away. That stays on Today until it is back.
    expect(await actions()).toContainEqual(expect.objectContaining({ id: 'certificate-ended', tone: 'critical', title: 'radio may not open until it is renewed', detail: expect.stringMatching(/phone-2|as soon as/) }));

    phones = ['phone-1', 'phone-2'];
    ctx.scheduler.devicesChanged();
    await eventually(() => expect(app(ids[2]).certificateEndedAt).toBeNull());
    expect((await actions()).some(action => action.id === 'certificate-ended')).toBe(false);
    expect(new Set(ids.map(id => app(id).certificateId)).size).toBe(1);
    expect(apple.asked('submitCSR')).toHaveLength(3); // First install, refused, new one.
  });

  it('also after an install by hand', async () => {
    apple.slots = 1;
    const id = await install('notes');
    ctx.scheduler.start();
    leave(13 * DAY);
    await install('maps');
    await eventually(() => expect(app(id).certificateEndedAt).toBeNull());
    expect(ctx.db.listJobs().filter(job => job.installedAppId === id)).toMatchObject([{ status: 'completed', outcome: 'renewed' }]);
  });

  it('says so and leaves the start to the owner when automatic renewal is off', async () => {
    apple.slots = 1;
    const id = await install('notes');
    ctx.scheduler.updateConfig({ enabled: false });
    ctx.scheduler.start();
    leave(13 * DAY);
    await install('maps');
    expect(app(id).certificateEndedAt).toBeTruthy();
    expect(await actions()).toContainEqual(expect.objectContaining({ id: 'certificate-ended', detail: expect.stringMatching(/Automatic renewal is off/) }));
    // Pressing Refresh works, although the app has days left.
    await ctx.scheduler.triggerRefresh(id);
    await eventually(() => expect(app(id).certificateEndedAt).toBeNull());
  });
});

describe('when somebody else ended the only certificate, and Apple lists none', () => {
  it('nothing is put on the phone, every message leads to Replace, and after that the app is renewed', async () => {
    apple.slots = 1;
    const id = await install('notes');
    apple.certificates = [];
    apple.profileDays = 8;
    ctx.db.prepare('UPDATE installed_apps SET expires_at = ? WHERE id = ?').run(inMs(HOUR), id);
    apple.calls = [];
    onPhone = [];
    ctx.scheduler.start();
    const failed = () => ctx.db.listJobs().find(job => job.installedAppId === id && job.status === 'failed');
    await eventually(() => expect(failed()?.error).toMatch(/Open the page Apple Account, replace the certificate there, and try again/));
    await eventually(() => expect(ctx.scheduler.getAutoRefreshStates()[0]).toMatchObject({ waitsFor: 'certificate', nextTryAt: null }));
    expect(onPhone).toEqual([]);
    expect([...apple.asked('revoke'), ...apple.asked('submitCSR')]).toEqual([]);
    expect(await actions()).toContainEqual(expect.objectContaining({ id: 'certificate-missing', title: 'notes needs a new certificate', action: 'Open Apple Account', target: { kind: 'accounts' } }));
    expect((await actions()).some(action => action.id === 'recent-failures')).toBe(false);
    expect(projectHelperAutoRefreshStates(ctx.scheduler.getAutoRefreshStates(), true)[0].lastError).toBe('Replace the certificate on your computer.');
    expect(projectHelperJob(ctx, failed()!).detail).toMatch(/On your computer, open Apple Account and replace the certificate/);

    await new CertificateManager(ctx.db, apple.client, ctx.logs).rotate(accountId, 'TEAM');
    await eventually(() => expect(app(id).certificateEndedAt).toBeNull());
    expect(onPhone).toEqual(['phone-1']);
    expect(apple.certificates.map(cert => cert.serialNumber)).toEqual([certificateOf(id).serialNumber]);
    expect(ctx.scheduler.getAutoRefreshStates()[0]).toMatchObject({ waitsFor: null, lastError: null });
    expect((await actions()).some(action => action.id === 'certificate-missing')).toBe(false);
  });
});

describe('a certificate that has reached its date', () => {
  it('cannot be replaced, so the one that works stays', async () => {
    apple.slots = 1;
    const id = await install('notes');
    const works = certificateOf(id);
    ctx.db.saveCertificate({ ...works, id: 'over', serialNumber: 'AA11', portalCertificateId: 'over', expiresAt: inMs(-HOUR), createdAt: inMs(-366 * DAY) });
    apple.calls = [];
    const replace = (certificateId?: string) => replaceCertificate(ctx, { id: accountId, teamId: 'TEAM' }, certificateId);
    await expect(replace('over')).rejects.toMatchObject({ code: 'CERT_OVER', statusCode: 409 });
    await expect(replace('unknown')).rejects.toMatchObject({ code: 'CERT_OVER' });
    expect(apple.calls).toEqual([]);

    const { certificate } = await replace(works.id);
    expect(certificate.id).not.toBe(works.id);
    // A second window still shows the button beside the old one.
    apple.calls = [];
    await expect(replace(works.id)).rejects.toMatchObject({ code: 'CERT_OVER' });
    expect(apple.calls).toEqual([]);
    expect(ctx.db.getActiveCertificate(accountId, 'TEAM')!.id).toBe(certificate.id);
  });

  it('holds no renewal up that waited for Replace', async () => {
    apple.slots = 1;
    const id = await install('notes');
    apple.certificates = [];
    ctx.db.prepare('UPDATE installed_apps SET expires_at = ? WHERE id = ?').run(inMs(HOUR), id);
    ctx.scheduler.start();
    await eventually(() => expect(ctx.scheduler.getAutoRefreshStates()[0]).toMatchObject({ waitsFor: 'certificate' }));
    ctx.db.prepare('UPDATE certificates SET expires_at = ?').run(inMs(-1));
    expect(ctx.scheduler.getAutoRefreshStates()[0]).toMatchObject({ waitsFor: null, lastError: null });
    ctx.scheduler.appsChanged();
    await eventually(() => expect(apple.certificates).toHaveLength(1));
    await eventually(() => expect(Date.parse(app(id).expiresAt)).toBeGreaterThan(Date.now() + DAY));
  });
});

describe('Replace while the phone is away', () => {
  it('leaves no page and no phone that asks for it again, and the app is renewed when the phone is back', async () => {
    apple.slots = 1;
    const id = await install('notes');
    apple.certificates = [];
    ctx.db.prepare('UPDATE installed_apps SET expires_at = ? WHERE id = ?').run(inMs(HOUR), id);
    ctx.scheduler.start();
    await eventually(() => expect(ctx.scheduler.getAutoRefreshStates()[0]).toMatchObject({ waitsFor: 'certificate' }));
    const failed = ctx.db.listJobs().find(job => job.installedAppId === id && job.status === 'failed')!;
    phones = [];

    await replaceCertificate(ctx, { id: accountId, teamId: 'TEAM' });
    expect(ctx.scheduler.getAutoRefreshStates()[0]).toMatchObject({ waitsFor: 'phone', lastError: null });
    expect(projectHelperAutoRefreshStates(ctx.scheduler.getAutoRefreshStates(), true)[0].lastError).toBeNull();
    expect(projectHelperJob(ctx, failed).detail).toBe('Failed while setting the app up at Apple');
    expect(JSON.stringify(await actions())).not.toMatch(/replace the certificate|certificate-missing|recent-failures/);

    phones = ['phone-1'];
    ctx.scheduler.devicesChanged();
    await eventually(() => expect(app(id).certificateEndedAt).toBeNull());
    expect(apple.certificates.map(cert => cert.serialNumber)).toEqual([certificateOf(id).serialNumber]);
  });
});

describe('when Apple ends the session in the middle of Replace', () => {
  const ended = () => new ProvisioningError('APPLE_SESSION_EXPIRED', 'Your Apple session has expired.');
  const replace = () => replaceCertificate(ctx, { id: accountId, teamId: 'TEAM' });

  // The questions of a Replace in their order: the list, end the old one, ask for a new one, the list.
  it.each([1, 2, 3, 4])('SideLink signs in again once and goes on where it was: question %i', async (at) => {
    apple.slots = 1;
    const id = await install('notes');
    const old = certificateOf(id).serialNumber;
    apple.calls = [];
    vi.mocked(ctx.appleAccounts.getDevClient).mockClear();
    let question = 0;
    apple.before = () => { if (++question === at) throw ended(); };
    expect(await replace()).toMatchObject({ revokedCount: 1 });
    expect(vi.mocked(ctx.appleAccounts.getDevClient).mock.calls).toEqual([[accountId], [accountId, { forceRefresh: true }]]);
    // One question that got no further than the dead session, and everything else once.
    expect(apple.asked('revoke').length).toBe(at === 2 ? 2 : 1);
    expect(apple.asked('submitCSR').length).toBe(at === 3 ? 2 : 1);
    expect(apple.certificates).toHaveLength(1);
    expect(apple.certificates[0].serialNumber).not.toBe(old);
    expect(ctx.db.getActiveCertificate(accountId, 'TEAM')!.serialNumber).toBe(apple.certificates[0].serialNumber);
  });

  it('never ends the certificate a renewal has made in the meantime', async () => {
    apple.slots = 1;
    await install('notes');
    apple.calls = [];
    let made = '';
    apple.before = async call => {
      if (call !== 'submitCSR' || made) return;
      made = 'soon';
      // A renewal with a session that works is quicker.
      vi.mocked(ctx.appleAccounts.getDevClient).mockImplementationOnce(async () => {
        await new Promise(resolve => setImmediate(resolve));
        made = (await new CertificateManager(ctx.db, apple.client, ctx.logs).ensureCertificate(accountId, 'TEAM')).serialNumber;
        return apple.client;
      });
      throw ended();
    };
    const { certificate } = await replace();
    expect(certificate.serialNumber).toBe(made);
    expect(apple.asked('revoke')).toHaveLength(1);
    expect(apple.certificates.map(cert => cert.serialNumber)).toEqual([made]);
  });

  it('deleting an App ID and the check in the background sign in again too', async () => {
    await install('notes');
    ctx.db.saveAppId({ id: 'left', accountId, teamId: 'TEAM', portalAppIdId: 'app-left', bundleId: 'com.left', name: 'Left', originalBundleId: 'com.left', createdAt: inMs(0) });
    apple.appIds.push({ appIdId: 'app-left', identifier: 'com.left', name: 'Left', prefix: 'TEAM', status: 'current' });
    const once = (kind: string) => { let left = 1; apple.before = call => { if (call.startsWith(kind) && left-- > 0) throw ended(); }; };
    once('deleteAppId');
    expect(await deleteAppleAppId(ctx, 'left')).toBe(true);
    expect(apple.appIds.map(entry => entry.identifier)).not.toContain('com.left');

    // Asked to end ten minutes ago, without an answer. The list shows that it is still there.
    const { id } = ctx.db.getActiveCertificate(accountId, 'TEAM')!;
    ctx.db.noteCertificateAskedToEnd(id, inMs(-10 * 60_000));
    once('listCertificates');
    ctx.scheduler.start();
    await eventually(() => expect(ctx.db.listCertificatesInDoubt()).toEqual([]));
    expect(ctx.db.getActiveCertificate(accountId, 'TEAM')!.id).toBe(id);
  });

  it('says it when the second session is dead too, and leaves the certificate alone', async () => {
    const id = await install('notes');
    apple.calls = [];
    apple.before = () => { throw ended(); };
    await expect(replace()).rejects.toThrow('Your Apple session has expired');
    expect(apple.calls).toEqual(['listCertificates', 'listCertificates']);
    expect(certificateOf(id)).toMatchObject({ revokedAt: null });
    expect(ctx.db.listCertificatesInDoubt()).toEqual([]);
  });
});

describe('a profile the phone refused', () => {
  const renew = async (id: string) => {
    const job = await startInstallPipeline(ctx.pipelineDeps, { accountId, ipaId: app(id).ipaId!, deviceUdid: 'phone-1', operation: 'refresh', installedAppId: id, renewEarly: true });
    return awaitJobTerminal(ctx.db, job.id);
  };
  const profileOf = (id: string) => ctx.db.getProfile(app(id).profileId)!.portalProfileId;
  const refuse = (times: number, error: Error = installError('AppInstallError: X: 0xe8008015 (A valid provisioning profile for this executable was not found.)')) => {
    for (let i = 0; i < times; i++) vi.mocked(ctx.devices.installApp).mockRejectedValueOnce(error);
  };

  it('is not used again: the next try gets a new one, once for each refusal', async () => {
    const id = await install('notes');
    apple.profileDays = 8;
    refuse(2);
    const refused: string[] = [];
    for (let i = 0; i < 2; i++) {
      apple.calls = [];
      expect(await renew(id)).toMatchObject({ status: 'failed', error: expect.stringMatching(/did not accept the Apple profile.*asks Apple for a new one/) });
      refused.push([...apple.profiles.values()][0].provisioningProfileId);
      expect(apple.asked('profile').length).toBeLessThanOrEqual(2);
    }
    apple.calls = [];
    expect(await renew(id)).toMatchObject({ status: 'completed' });
    expect(apple.asked('deleteProfile')).toEqual([`deleteProfile ${refused[1]}`]);
    expect(apple.asked('profile')).toHaveLength(1);
    expect(new Set([...refused, profileOf(id)]).size).toBe(3);
    // The one that worked is used again.
    apple.calls = [];
    vi.spyOn(ctx.devices, 'verifyInstalledApp').mockRejectedValueOnce(new Error('the phone went away'));
    await renew(id);
    expect(apple.asked('submitCSR')).toEqual([]);
  });

  it('is not put on the phone again when Apple only has that one', async () => {
    const id = await install('notes');
    apple.profileDays = 8;
    refuse(1);
    await renew(id);
    onPhone = [];
    apple.ignoreProfileDeletes = 9;
    expect(await renew(id)).toMatchObject({ status: 'failed', error: expect.stringMatching(/only has the profile the device did not accept/) });
    expect(onPhone).toEqual([]);
  });

  it('is only that one: any other fault keeps the profile', async () => {
    const id = await install('notes');
    apple.profileDays = 8;
    refuse(1, installError('The phone is locked'));
    await renew(id);
    apple.calls = [];
    expect(await renew(id)).toMatchObject({ status: 'completed' });
    expect(apple.asked('profile')).toEqual([]);
  });
});

describe('a certificate that another tool ends while a job signs with it', () => {
  it('is not put on the phone', async () => {
    const id = await install('notes');
    const before = app(id);
    signing.during = async () => {
      signing.during = async () => {};
      apple.certificates = [];
      apple.addCertificate('THEIRS');
      // SideLink has had it for some time. Right after it was made the list would prove nothing.
      ctx.db.prepare('UPDATE certificates SET created_at = ?').run(inMs(-HOUR));
      await new CertificateManager(ctx.db, apple.client, ctx.logs).check(certificateOf(id));
    };
    onPhone = [];
    const job = await startInstallPipeline(ctx.pipelineDeps, { accountId, ipaId: before.ipaId!, deviceUdid: 'phone-1', operation: 'refresh', installedAppId: id, renewEarly: true });
    expect(await awaitJobTerminal(ctx.db, job.id)).toMatchObject({ status: 'failed', error: expect.stringContaining('ended in the middle of this. Nothing was installed') });
    expect(onPhone).toEqual([]);
    expect(app(id)).toMatchObject({ expiresAt: before.expiresAt, certificateId: before.certificateId });
    expect(app(id).certificateEndedAt).toBeTruthy();
  });
});

describe('rotating the certificate', () => {
  const rotate = () => new CertificateManager(ctx.db, apple.client, ctx.logs).rotate(accountId, 'TEAM');

  it('makes the apps signed with the old one due at once', async () => {
    const id = await install('notes');
    expect(await rotate()).toMatchObject({ revokedCount: 1 });
    expect(app(id).certificateEndedAt).toBeTruthy();
    expect(ctx.scheduler.getAutoRefreshStates()[0]).toMatchObject({ isDue: true, needsRefresh: true });
  });

  it('changes nothing when Apple does not revoke it', async () => {
    const id = await install('notes');
    apple.before = call => { if (call.startsWith('revoke')) throw appleRefusal(1234, 'Apple says no'); };
    await expect(rotate()).rejects.toThrow('Apple says no');
    expect(app(id).certificateEndedAt).toBeNull();
    expect(certificateOf(id).revokedAt).toBeNull();
    expect(apple.asked('submitCSR')).toHaveLength(1);
  });
});
