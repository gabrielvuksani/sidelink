// Which installed apps have an update in a source, also those an older version installed.
import { afterEach, beforeEach, expect, it } from 'vitest';
import { projectHelperInstalledApp } from '../src/server/services/helper-rest-projector';
import { startTestServer, type TestServer } from './support/test-server';

let sidelink: TestServer;
let accountId: string;
beforeEach(async () => {
  sidelink = await startTestServer();
  accountId = sidelink.ctx.db.upsertAppleAccount({ appleId: 'owner@example.com', teamId: 'TEAM', teamName: 'Personal', accountType: 'free', status: 'active', passwordEncrypted: '', cookiesJson: '' });
});
afterEach(() => sidelink.close());

const now = '2026-06-01T00:00:00.000Z';
const recipe = (version: string, build: string) => ({
  version: 1, accountId, teamId: 'TEAM', deviceUdid: 'phone', originalBundleId: 'com.notes', effectiveBundleId: 'com.x', bundleIdStrategy: 'randomized', includeExtensions: false, extensions: [],
  customDisplayName: null, displayName: 'Notes', entitlementPolicy: 'profile-constrained-v1', artifact: { ipaId: 'ipa', sha256: 'a'.repeat(64), bundleVersion: build, bundleShortVersion: version },
}) as any;

/** An app as the public version saved it, with only the build, or as this version does. */
function install({ saved, file, withRecipe = false }: { saved: string; file?: [version: string, build: string]; withRecipe?: boolean }) {
  if (file) sidelink.ctx.db.saveIpa({ id: 'ipa', filename: 'a.ipa', originalName: 'a.ipa', filePath: 'a.ipa', fileSize: 1, bundleId: 'com.notes', bundleName: 'Notes', bundleVersion: file[1], bundleShortVersion: file[0], minOsVersion: null, iconData: null, entitlements: {}, warnings: [], extensions: [], uploadedAt: now });
  const id = sidelink.ctx.db.upsertInstalledApp({ ipaId: file ? 'ipa' : null, accountId, deviceUdid: 'phone', status: 'active', bundleId: 'com.x', originalBundleId: 'com.notes', appName: 'Notes', appVersion: saved,
    certificateId: 'c', profileId: 'p', signedIpaPath: '', installedAt: now, expiresAt: now, installRecipe: withRecipe ? recipe(file![0], file![1]) : null } as any);
  return sidelink.ctx.db.getInstalledApp(id)!;
}
function offer(version: string, buildVersion?: string) {
  sidelink.ctx.db.upsertSource({ id: 's', name: 's', url: 'https://apps.example.com/source.json', identifier: null, iconURL: null, enabled: true, isBuiltIn: false, lastFetchedAt: null, createdAt: now,
    cachedManifest: { name: 's', apps: [{ name: 'Notes', bundleIdentifier: 'com.notes', versions: [{ version, buildVersion, downloadURL: 'https://apps.example.com/a.ipa' }] }] } } as any);
}
const updates = async () => (await sidelink.request.get('/api/install/apps/updates').set(sidelink.page)).body.data;

it.each([
  ['the public version, 2.1 is on the phone', { saved: '41', file: ['2.1', '41'] }, true], ['the public version, 2.2 is on the phone', { saved: '45', file: ['2.2', '45'] }, false],
  ['this version, 2.1 is on the phone', { saved: '2.1', file: ['2.1', '41'], withRecipe: true }, true], ['this version, 2.2 is on the phone', { saved: '2.2', file: ['2.2', '45'], withRecipe: true }, false],
] as const)('finds 2.2 for an app installed by %s: %s', async (_name, app, isUpdate) => {
  const [version, build] = app.file;
  expect(install(app as any).installedVersion).toEqual({ version, build });
  offer('2.2', '45');
  expect(await updates()).toEqual(isUpdate ? [expect.objectContaining({ installedVersion: version, installedBuild: build, availableVersion: '2.2' })] : []);
});

it.each([['1.2.0-beta.1', false], ['1.2.0+7', false], ['1.2.1-beta.1', true], ['1.3.0', true]])('offers %s to somebody who has the finished 1.2.0: %s', async (version, isOffered) => {
  install({ saved: '1.2.0', file: ['1.2.0', '7'], withRecipe: true });
  offer(version);
  expect((await updates()).map((update: any) => update.availableVersion)).toEqual(isOffered ? [version] : []);
});

it('shows the finished version when another source only has its beta', async () => {
  offer('1.2.0-beta.1');
  sidelink.ctx.db.upsertSource({ id: 't', name: 't', url: 'https://other.example.com/source.json', identifier: null, iconURL: null, enabled: true, isBuiltIn: false, lastFetchedAt: null, createdAt: now,
    cachedManifest: { name: 't', apps: [{ name: 'Notes', bundleIdentifier: 'com.notes', version: '1.2.0', downloadURL: 'https://other.example.com/a.ipa' }] } } as any);
  expect(sidelink.ctx.sources.combined().apps).toMatchObject([{ version: '1.2.0' }]);
});

it.each([['is gone', undefined], ['is another build by now', ['2.3', '50'] as [string, string]]])('says what the source has when only the build is known, because the file %s', async (_name, file) => {
  const app = install({ saved: '41', file });
  expect(app.installedVersion).toEqual({ version: null, build: '41' });
  offer('2.2', '45');
  expect(await updates()).toEqual([expect.objectContaining({ installedVersion: null, installedBuild: '41', availableVersion: '2.2' })]);
  offer('2.1', '41');
  expect(await updates()).toEqual([]);
  // A phone app that knows no builds shows no version instead of a wrong one.
  expect(projectHelperInstalledApp(app)).toMatchObject({ appVersion: '', installedBuild: '41' });
});
