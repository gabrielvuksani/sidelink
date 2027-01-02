// The one-time review, and apps whose file was deleted and uploaded again.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import AdmZip from 'adm-zip';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Database } from '../src/server/state/database';
import { IpaService } from '../src/server/services/ipa-service';
import { getInstallRepairInfo, repairInstalledApp } from '../src/server/services/shared-backend';
import { hashArtifact, isSameVersion } from '../src/server/services/install-recipe';
import { createEncryptionProvider } from './support/encryption';
import { buildPlist } from '../src/server/utils/plist';
import type { IpaArtifact } from '../src/shared/types';

const startInstallPipeline = vi.hoisted(() => vi.fn(async (_deps: unknown, params: any) => ({ id: 'new-job', ...params })));
vi.mock('../src/server/pipeline', () => ({ startInstallPipeline }));

let root: string;
let db: Database;
let ipas: IpaService;
let ctx: any;
let accountId: string;
let uploads = 0;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-review-'));
  db = new Database(path.join(root, 'test.sqlite'), createEncryptionProvider('a made-up secret'));
  ipas = new IpaService(db, root);
  accountId = db.upsertAppleAccount({ appleId: 'owner@example.com', teamId: 'TEAM', teamName: 'Personal', accountType: 'free', status: 'active', passwordEncrypted: 'x', cookiesJson: '[]' });
  ctx = { db, ipas, devices: { get: () => ({ name: 'My iPhone' }) }, appleAccounts: { get: (id: string) => db.getAppleAccount(id) }, pipelineDeps: {} };
});
afterEach(() => {
  vi.clearAllMocks();
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

/** The bytes of a made-up app file. The same input gives the same bytes. */
function appFile({ version = '1.2', build = '7', content = 'original' } = {}): Buffer {
  const zip = new AdmZip();
  zip.addFile('Payload/Notes.app/Info.plist', Buffer.from(buildPlist({ CFBundleIdentifier: 'com.example.notes', CFBundleName: 'Notes', CFBundleShortVersionString: version, CFBundleVersion: build })));
  zip.addFile('Payload/Notes.app/Notes', Buffer.from(content));
  for (const entry of zip.getEntries()) entry.header.time = new Date('2026-01-01T00:00:00Z');
  return zip.toBuffer();
}
async function upload(file = appFile()): Promise<IpaArtifact> {
  const filePath = path.join(root, `upload-${uploads += 1}.ipa`);
  fs.writeFileSync(filePath, file);
  return ipas.processUpload(filePath, 'Notes.ipa');
}
const hashOf = (file: Buffer) => createHash('sha256').update(file).digest('hex');

function install(ipa: IpaArtifact, { reviewed = true, sha256 = hashOf(fs.readFileSync(ipa.filePath)), phone = 'phone-1' } = {}): string {
  const bundleId = 'com.sidelink.abc.notes';
  return db.upsertInstalledApp({
    ipaId: ipa.id, accountId, deviceUdid: phone, status: 'active', bundleId, originalBundleId: ipa.bundleId, appName: 'Notes',
    // Versions of SideLink that saved no settings put the build number here.
    appVersion: reviewed ? ipa.bundleShortVersion : ipa.bundleVersion, certificateId: 'certificate', profileId: 'profile', signedIpaPath: '',
    installedAt: '2026-01-01T00:00:00.000Z', expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    installRecipe: !reviewed ? null : {
      version: 1, accountId, teamId: 'TEAM', deviceUdid: phone, originalBundleId: ipa.bundleId, effectiveBundleId: bundleId,
      bundleIdStrategy: 'randomized', includeExtensions: false, extensions: [], customDisplayName: null, displayName: 'Notes', entitlementPolicy: 'profile-constrained-v1',
      artifact: { ipaId: ipa.id, sha256, bundleVersion: ipa.bundleVersion, bundleShortVersion: ipa.bundleShortVersion },
    },
  });
}
const send = (id: string, sha256: string, key?: string) => repairInstalledApp(ctx, id, { includeExtensions: false, artifactSha256: sha256 }, key);

describe('sending a review', () => {
  it('is refused with "reload" once the app has been reviewed', async () => {
    const ipa = await upload();
    const id = install(ipa);
    await expect(send(id, hashOf(appFile()), 'older-window')).rejects.toMatchObject({ code: 'REVIEW_ALREADY_DONE', statusCode: 409, message: expect.stringMatching(/reload/i) });
    expect(startInstallPipeline).not.toHaveBeenCalled();
    expect(await getInstallRepairInfo(ctx, id)).toMatchObject({ repairRequired: false });
  });

  it('is refused while another review of the same app is on its way', async () => {
    const ipa = await upload();
    const id = install(ipa, { reviewed: false });
    const job = (status: string, installedAppId = id) => ({ id: `job-${status}-${installedAppId}`, operation: 'repair', installedAppId, status });
    vi.spyOn(db, 'listJobs').mockReturnValue([job('running')] as any);
    await expect(send(id, hashOf(appFile()))).rejects.toMatchObject({ code: 'REVIEW_ALREADY_DONE' });
    vi.spyOn(db, 'listJobs').mockReturnValue([job('failed'), job('running', 'another-app')] as any);
    await expect(send(id, hashOf(appFile()))).resolves.toMatchObject({ operation: 'repair' });
  });

  it('is still possible when the file on this computer changed after the last one', async () => {
    const ipa = await upload();
    const id = install(ipa, { sha256: 'a'.repeat(64) });
    await expect(send(id, hashOf(appFile()))).resolves.toMatchObject({ operation: 'repair' });
  });
});

describe('the versions in a review', () => {
  it('shows what is on the phone and what is in the file', async () => {
    const ipa = await upload();
    expect(await getInstallRepairInfo(ctx, install(ipa))).toMatchObject({ installedVersion: { version: '1.2', build: '7' }, artifact: { version: '1.2', build: '7' } });
    expect(await getInstallRepairInfo(ctx, install(ipa, { reviewed: false, phone: 'phone-2' }))).toMatchObject({ installedVersion: { version: null, build: '7' }, artifact: { version: '1.2', build: '7' } });
  });

  it.each([
    ['older', { version: '7', build: '8' }, false], ['older', { version: '1.3', build: '7' }, true],
    ['newer', { version: '1.2', build: '8' }, false], ['newer', { version: '1.3', build: '7' }, false], ['newer', { version: '1.2', build: '7' }, true],
  ])('compares build with build and version with version: an app from an %s SideLink and %j', async (from, other, isSame) => {
    const app = db.getInstalledApp(install(await upload(), { reviewed: from === 'newer' }))!;
    expect(isSameVersion(app, { bundleId: 'com.example.notes', bundleVersion: other.build, bundleShortVersion: other.version })).toBe(isSame);
  });
});

describe('an app whose file was deleted', () => {
  it('renews again by itself when the same file is uploaded, on every phone', async () => {
    const first = await upload();
    const apps = [install(first), install(first, { phone: 'phone-2' })];
    await ipas.delete(first.id);
    for (const id of apps) expect(db.getInstalledApp(id)).toMatchObject({ ipaId: null, renewalRepairRequired: true, sourceFileMissing: true });

    const again = await upload();
    for (const id of apps) {
      expect(db.getInstalledApp(id)).toMatchObject({ ipaId: again.id, renewalRepairRequired: false, sourceFileMissing: false, refreshCount: 0,
        installRecipe: { artifact: { ipaId: again.id, sha256: hashOf(appFile()) } } });
    }
  });

  it('is not given another file with the same name and version', async () => {
    const first = await upload();
    const id = install(first);
    await ipas.delete(first.id);
    await upload(appFile({ content: 'something else' }));
    expect(db.getInstalledApp(id)).toMatchObject({ ipaId: null, sourceFileMissing: true });
    const info = await getInstallRepairInfo(ctx, id);
    expect(info).toMatchObject({ artifact: null, unavailableReason: expect.stringMatching(/same file/) });
    await expect(send(id, hashOf(appFile({ content: 'something else' })))).rejects.toMatchObject({ code: 'INSTALL_REPAIR_REQUIRED' });
  });

  it('moves to a second copy that is already here', async () => {
    const first = await upload();
    const second = await upload();
    const id = install(first);
    await ipas.delete(first.id);
    expect(db.getInstalledApp(id)).toMatchObject({ ipaId: second.id, renewalRepairRequired: false });
  });

  it('asks about a file with the same app and version when an older version of SideLink saved no hash', async () => {
    const first = await upload();
    const id = install(first, { reviewed: false });
    await ipas.delete(first.id);
    expect(await getInstallRepairInfo(ctx, id)).toMatchObject({ artifact: null, unavailableReason: expect.stringMatching(/Upload build 7 of Notes/) });

    // The same number, but as a version. That is another app file.
    await upload(appFile({ version: '7', build: '8' }));
    expect(await getInstallRepairInfo(ctx, id)).toMatchObject({ artifact: null });

    const again = await upload();
    // Nothing is decided without the owner.
    expect(db.getInstalledApp(id)).toMatchObject({ ipaId: null });
    expect(await getInstallRepairInfo(ctx, id)).toMatchObject({ repairRequired: true, olderVersion: true, unavailableReason: null, artifact: { id: again.id, replacesDeletedFile: true } });
    await expect(send(id, hashOf(appFile()))).resolves.toMatchObject({ operation: 'repair', ipaId: again.id, installedAppId: id });
  });
});

describe('an app whose file is gone from the disk, with its entry still in Library', () => {
  it('asks for the file, and takes the same one again', async () => {
    const first = await upload();
    const id = install(first);
    expect(db.getInstalledApp(id)).toMatchObject({ sourceFileMissing: false, renewalRepairRequired: false });
    fs.rmSync(first.filePath);
    expect(db.getInstalledApp(id)).toMatchObject({ sourceFileMissing: true, renewalRepairRequired: true });
    expect((await getInstallRepairInfo(ctx, id)).unavailableReason).toMatch(/Upload the same file again/);

    await upload(appFile({ content: 'another one' }));
    expect(db.getInstalledApp(id)).toMatchObject({ ipaId: first.id, sourceFileMissing: true });
    const again = await upload();
    expect(db.getInstalledApp(id)).toMatchObject({ ipaId: again.id, sourceFileMissing: false, renewalRepairRequired: false, installRecipe: { artifact: { ipaId: again.id } } });
  });

  it('moves to a second copy when SideLink starts', async () => {
    const first = await upload();
    const second = await upload();
    const id = install(first);
    await ipas.reconnectApps();
    expect(db.getInstalledApp(id)?.ipaId).toBe(first.id);
    fs.rmSync(first.filePath);
    await ipas.reconnectApps();
    expect(db.getInstalledApp(id)).toMatchObject({ ipaId: second.id, sourceFileMissing: false });
  });

  it('is fine again when the file comes back, and when it only cannot be read right now', async () => {
    const ipa = await upload();
    const id = install(ipa);
    fs.renameSync(ipa.filePath, `${ipa.filePath}.away`);
    expect(db.getInstalledApp(id)?.sourceFileMissing).toBe(true);
    fs.renameSync(`${ipa.filePath}.away`, ipa.filePath);
    expect(db.getInstalledApp(id)?.sourceFileMissing).toBe(false);

    const stat = vi.spyOn(fs, 'statSync').mockImplementation(() => { throw Object.assign(new Error('not allowed'), { code: 'EACCES' }); });
    expect(db.getInstalledApp(id)).toMatchObject({ sourceFileMissing: false, renewalRepairRequired: false });
    stat.mockRestore();
  });

  it('keeps another file it got in the meantime', async () => {
    const [first, second, third] = [await upload(), await upload(), await upload()];
    const id = install(first);
    const before = db.getInstalledApp(id)!;
    const pointedAt = (ipa: IpaArtifact) => ({ ...before.installRecipe!, artifact: { ...before.installRecipe!.artifact, ipaId: ipa.id } });
    db.reconnectInstalledApp(before, pointedAt(second));
    db.reconnectInstalledApp(before, pointedAt(third));
    expect(db.getInstalledApp(id)?.ipaId).toBe(second.id);
  });

  it('says so in words when it is installed from Library', async () => {
    const ipa = await upload();
    fs.rmSync(ipa.filePath);
    await expect(hashArtifact(ipa.filePath)).rejects.toMatchObject({ code: 'APP_FILE_GONE', message: expect.stringMatching(/upload it again/) });
  });
});
