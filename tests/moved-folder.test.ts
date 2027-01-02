// A copy of the data folder, and one that was moved. An app file belongs to the folder for app files that SideLink uses now.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createAppContext, type AppContext } from '../src/server/context';
import { hashArtifact } from '../src/server/services/install-recipe';
import { removeInstalledApp } from '../src/server/services/shared-backend';
import { writeApp } from './support/app-file';
import { createEncryptionProvider } from './support/encryption';

let root: string;
/** The folder everything began in, and the one file in it. */
let first: string;
let file: string;
let ipaId: string;
let appId: string;
const running = new Set<AppContext>();

/** Starts SideLink on a data folder, as every start does. */
function start(dataDir: string, uploadDir?: string): AppContext {
  const ctx = createAppContext({ dataDir, uploadDir, encryption: createEncryptionProvider('a made-up secret'), allowPhysicalDeviceIO: false });
  running.add(ctx);
  return ctx;
}
function stop(ctx: AppContext) { running.delete(ctx); ctx.shutdown(); }
/** Starts it once and ends it. What it says is what a person would see. */
async function look(dataDir: string, uploadDir?: string) {
  const ctx = start(dataDir, uploadDir);
  const app = ctx.db.getInstalledApp(appId)!;
  const { filePath } = ctx.ipas.get(ipaId)!;
  const found = { filePath, asksForFile: app.sourceFileMissing || app.renewalRepairRequired, canRenew: await hashArtifact(filePath).then((sha256) => sha256 === app.installRecipe!.artifact.sha256, () => false) };
  stop(ctx);
  return found;
}
const deleteFile = async (dataDir: string, uploadDir?: string) => { const ctx = start(dataDir, uploadDir); await ctx.ipas.delete(ipaId); expect(ctx.ipas.list()).toEqual([]); stop(ctx); };
const inFolder = (folder: string) => path.join(folder, path.basename(file));
const place = (name: string) => path.join(root, name);
const copy = (to: string) => { fs.cpSync(first, to, { recursive: true }); return to; };

beforeEach(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-moved-')));
  first = place('first');
  const ctx = start(first);
  file = path.join(ctx.uploadDir, 'a1b2c3');
  writeApp(file, 'Notes', { CFBundleIdentifier: 'com.example.notes', CFBundleShortVersionString: '1.0', CFBundleVersion: '1' });
  const ipa = await ctx.ipas.processUpload(file, 'Notes.ipa');
  ipaId = ipa.id;
  const accountId = ctx.db.upsertAppleAccount({ appleId: 'owner@example.com', teamId: 'TEAM', teamName: 'Owner', accountType: 'free', status: 'active', passwordEncrypted: 'x', cookiesJson: '[]' });
  const sha256 = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  appId = ctx.db.upsertInstalledApp({
    ipaId, accountId, deviceUdid: 'phone-1', status: 'active', bundleId: 'com.sidelink.notes', originalBundleId: ipa.bundleId, appName: 'Notes', appVersion: '1.0',
    certificateId: 'c', profileId: 'p', signedIpaPath: place('signed.ipa'), installedAt: '2026-01-01T00:00:00.000Z', expiresAt: '2026-01-08T00:00:00.000Z',
    installRecipe: {
      version: 1, accountId, teamId: 'TEAM', deviceUdid: 'phone-1', originalBundleId: ipa.bundleId, effectiveBundleId: 'com.sidelink.notes', bundleIdStrategy: 'randomized',
      includeExtensions: false, extensions: [], customDisplayName: null, displayName: 'Notes', entitlementPolicy: 'profile-constrained-v1',
      artifact: { ipaId, sha256, bundleVersion: '1', bundleShortVersion: '1.0' },
    },
  });
  stop(ctx);
});
afterEach(() => {
  for (const ctx of [...running]) stop(ctx);
  fs.rmSync(root, { recursive: true, force: true });
});

it('a copy uses and deletes its own file, and the first one keeps everything', async () => {
  const second = copy(place('second'));
  expect(await look(second)).toEqual({ filePath: inFolder(path.join(second, 'uploads')), asksForFile: false, canRenew: true });
  await deleteFile(second);
  expect(fs.existsSync(inFolder(path.join(second, 'uploads')))).toBe(false);
  expect(await look(first)).toEqual({ filePath: file, asksForFile: false, canRenew: true });
});

it('an app that is removed in a copy takes nothing with it from outside', async () => {
  fs.writeFileSync(place('signed.ipa'), 'a signed copy of somebody else');
  const ctx = start(copy(place('second')));
  expect(await removeInstalledApp(ctx, appId, true)).toEqual({ warnings: [] });
  expect(ctx.db.getInstalledApp(appId)).toBeNull();
  expect(fs.existsSync(place('signed.ipa'))).toBe(true);
});

it('a folder that was moved still has its files', async () => {
  const moved = place('Another Disk');
  fs.renameSync(first, moved);
  expect(await look(moved)).toEqual({ filePath: inFolder(path.join(moved, 'uploads')), asksForFile: false, canRenew: true });
  await deleteFile(moved);
  expect(fs.readdirSync(path.join(moved, 'uploads'))).toEqual([]);
});

it('a folder from Windows still has its files', async () => {
  const ctx = start(first);
  ctx.db.saveIpa({ ...ctx.ipas.get(ipaId)!, filePath: 'C:\\Users\\sam\\AppData\\Roaming\\Sidelink\\uploads\\a1b2c3' });
  stop(ctx);
  expect(await look(first)).toEqual({ filePath: file, asksForFile: false, canRenew: true });
});

it('another folder for app files: what was moved there is used there, also on the way back', async () => {
  const other = place('app files');
  fs.cpSync(path.join(first, 'uploads'), other, { recursive: true });
  expect(await look(first, other)).toEqual({ filePath: inFolder(other), asksForFile: false, canRenew: true });
  fs.rmSync(other, { recursive: true });
  expect(await look(first)).toEqual({ filePath: file, asksForFile: false, canRenew: true });
});

it('a folder that 0.8.6 knew by a path that was not complete: with the complete one its files are found', async () => {
  // 0.8.6 saved the path as it was set, and began at the folder where it was started.
  const archive = place('archive');
  fs.renameSync(path.join(first, 'uploads'), archive);
  const ctx = start(first);
  ctx.db.saveIpa({ ...ctx.ipas.get(ipaId)!, filePath: path.join('archive', path.basename(file)) });
  stop(ctx);
  expect(await look(first)).toMatchObject({ asksForFile: true, canRenew: false });
  expect(await look(first, archive)).toEqual({ filePath: inFolder(archive), asksForFile: false, canRenew: true });
});

it('a file that is only at the old place works, and stays there', async () => {
  const other = place('app files');
  expect(await look(first, other)).toEqual({ filePath: file, asksForFile: false, canRenew: true });
  await deleteFile(first, other);
  expect(fs.existsSync(file)).toBe(true);
});

it('half a copy is not used in place of the whole file', async () => {
  const second = copy(place('second'));
  fs.truncateSync(inFolder(path.join(second, 'uploads')), 100);
  expect(await look(second)).toEqual({ filePath: file, asksForFile: false, canRenew: true });
});

it('links: a folder behind one is the same folder, and of a linked file only the link is deleted', async () => {
  const link = place('link');
  fs.symlinkSync(first, link, 'junction');
  expect(await look(link)).toMatchObject({ asksForFile: false, canRenew: true });
  fs.renameSync(file, place('kept elsewhere'));
  fs.symlinkSync(place('kept elsewhere'), file);
  expect(await look(link)).toMatchObject({ asksForFile: false, canRenew: true });
  await deleteFile(link);
  expect(fs.readdirSync(path.join(first, 'uploads'))).toEqual([]);
  expect(fs.existsSync(place('kept elsewhere'))).toBe(true);
});

it('what cannot be read at one start is put right at the next', async () => {
  const moved = place('moved');
  fs.renameSync(first, moved);
  const own = inFolder(path.join(moved, 'uploads'));
  fs.renameSync(own, place('aside'));
  // A link to itself cannot be read, and that is another answer than "no such file".
  fs.symlinkSync(own, own);
  expect((await look(moved)).filePath).toBe(file);
  fs.unlinkSync(own);
  fs.renameSync(place('aside'), own);
  expect(await look(moved)).toEqual({ filePath: own, asksForFile: false, canRenew: true });
});
