// A file that cannot be signed must cost nothing: no App ID, no certificate and no space on
// the disk. The real Library, job and signer, with a made-up Apple whose only place for a
// certificate is taken, and a made-up phone.
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAppContext, type AppContext } from '../src/server/context';
import { hashArtifact, parseInstallRecipe } from '../src/server/services/install-recipe';
import { awaitJobTerminal, cancelJob, getJobLogs, isJobWaitingFor2FA, startInstallPipeline } from '../src/server/pipeline';
import { Apple2FARequiredError } from '../src/server/utils/errors';
import { CodeEnd } from '../src/server/apple/code-end';
import { buildPlist, parsePlistBuffer } from '../src/server/utils/plist';
import type { InstallJob, IpaArtifact } from '../src/shared/types';
import { writeApp } from './support/app-file';
import { createEncryptionProvider } from './support/encryption';
import { FakeApple } from './support/fake-apple';
import { INTEL, WATCH, brokenProgram, forSystem, lockedProgram, manyProcessors, programThat, realProgram } from './support/programs';

const realCopyFile = fsPromises.copyFile;
let root: string;
let temp: string;
let ctx: AppContext;
let apple: FakeApple;
let accountId: string;
let installed: Buffer[];

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-check-first-'));
  temp = path.join(root, 'temp');
  fs.mkdirSync(temp);
  for (const name of ['TMPDIR', 'TEMP', 'TMP']) vi.stubEnv(name, temp);
  // The one for Windows and Linux. It uses no keychain.
  vi.stubEnv('SIDELINK_SIGNING_STRATEGY', 'typescript');
  ctx = createAppContext({ dataDir: root, encryption: createEncryptionProvider('a made-up secret'), allowPhysicalDeviceIO: false });
  apple = new FakeApple();
  apple.slots = 1;
  apple.addCertificate('OTHER');
  installed = [];
  accountId = ctx.db.upsertAppleAccount({ appleId: 'owner@example.com', teamId: 'TEAM', teamName: 'Personal', accountType: 'free', status: 'active', passwordEncrypted: 'x', cookiesJson: '[]' });
  vi.spyOn(ctx.appleAccounts, 'refreshAuth').mockResolvedValue({} as any);
  vi.spyOn(ctx.appleAccounts, 'getDevClient').mockImplementation(async () => apple.client);
  vi.spyOn(ctx.devices, 'get').mockImplementation(udid => ({ udid, name: udid }) as any);
  vi.spyOn(ctx.devices, 'installApp').mockImplementation(async (_udid, file) => { installed.push(fs.readFileSync(file)); });
  vi.spyOn(ctx.devices, 'verifyInstalledApp').mockImplementation(async (deviceUdid, bundleId) => ({ deviceUdid, deviceName: deviceUdid, bundleId,
    bundleVersion: '7', bundleShortVersion: '1.2', profileValidated: true, verifiedAt: new Date().toISOString(), profileExpirySource: 'issued-profile' }) as any);
  vi.spyOn(ctx.devices, 'readInstalledProfiles').mockRejectedValue(new Error('not available'));
});
afterEach(() => {
  ctx.shutdown();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

const file = () => path.join(root, 'trail.ipa');
const leftovers = () => fs.readdirSync(temp);
const plist = (id: string, program: string) => Buffer.from(buildPlist({ CFBundleIdentifier: id, CFBundleExecutable: program }));
const VERSIONS = { CFBundleShortVersionString: '1.2', CFBundleVersion: '7' };
const trail = (change: Record<string, Buffer | null> = {}) => writeApp(file(), 'Trail', { CFBundleIdentifier: 'com.example.trail', ...VERSIONS }, change);
/** What only the bytes of an archive can say. */
function rewrite(work: (data: Buffer) => Buffer): void { fs.writeFileSync(file(), work(fs.readFileSync(file()))); }
/** Two apps, the first of which is also the first in the archive. */
function twoApps(names: [string, string]): void {
  trail();
  const zip = new AdmZip();
  for (const name of names) {
    for (const entry of new AdmZip(file()).getEntries()) {
      const place = entry.entryName.replaceAll('Trail', name);
      zip.addFile(place, place.endsWith('Info.plist') ? Buffer.from(buildPlist({ CFBundleIdentifier: `com.example.${name.toLowerCase()}`, CFBundleExecutable: name, CFBundleName: name, ...VERSIONS })) : entry.getData());
    }
  }
  zip.writeZip(file());
}

/** As a file that came into Library with an older SideLink, which did not look as closely. */
function inLibrary(extensions: string[] = [], more: Partial<IpaArtifact> = {}): string {
  ctx.db.saveIpa({ id: 'trail', filename: 'trail.ipa', originalName: 'trail.ipa', filePath: file(), fileSize: 1, bundleId: 'com.example.trail', bundleName: 'Trail', bundleVersion: '7', bundleShortVersion: '1.2', ...more,
    minOsVersion: null, iconData: null, entitlements: {}, warnings: [], extensions: extensions.map(bundleId => ({ bundleId, name: bundleId })), uploadedAt: new Date().toISOString() });
  return 'trail';
}
async function install(ipaId: string, includeExtensions = false, more: Partial<Parameters<typeof startInstallPipeline>[1]> = {}): Promise<InstallJob> {
  const job = await startInstallPipeline(ctx.pipelineDeps, { accountId, ipaId, deviceUdid: 'phone-1', includeExtensions, ...more });
  const done = await awaitJobTerminal(ctx.db, job.id);
  await vi.waitFor(() => expect(leftovers()).toEqual([]));
  return done;
}

const tooLarge = () => { trail({ film: Buffer.alloc(10) }); rewrite((data) => {
  // The list at the end says how large each file is. Unpacked, this app would be 4.2 GB.
  for (let at = data.indexOf('504b0102', 0, 'hex'); at >= 0; at = data.indexOf('504b0102', at + 4, 'hex')) data.writeUInt32LE(1_400_000_000, at + 24);
  return data;
}); };
const twice = () => { trail({ 'one.txt': Buffer.from('1'), 'two.txt': Buffer.from('2') }); rewrite((data) => Buffer.from(data.toString('latin1').replaceAll('two.txt', 'one.txt'), 'latin1')); };
const SHARE = 'com.example.trail.share';
/** An extension with a program of its own. */
const extension = (name: string, id: string, program = realProgram(true), place = 'PlugIns'): Record<string, Buffer> => ({ [`${place}/${name}.appex/Info.plist`]: plist(id, name), [`${place}/${name}.appex/${name}`]: program });
const madeFor = (info: Record<string, unknown>, change: Record<string, Buffer | null> = {}) => writeApp(file(), 'Trail', { CFBundleIdentifier: 'com.example.trail', ...VERSIONS, ...info }, change);
const withControlLetter = (info: Record<string, unknown>) => Buffer.from(buildPlist({ ...info, CFBundleGetInfoString: '@' }).replace('@', '\u0001'));
function onAPhone(): void { vi.mocked(ctx.devices.get).mockImplementation(udid => ({ udid, name: 'Test phone', iosVersion: '17.4', productType: 'iPhone15,2' }) as any); }
/** The program is for an iPhone here, so only what the app says about itself is wrong. */
const ELSEWHERE = 'and not for an iPhone or iPad. Get the app from another source.';

/** A watch app with an extension of its own, as Xcode puts it into the app for the iPhone. */
const WRIST = {
  'Watch/Wrist.app/Info.plist': Buffer.from(buildPlist({ CFBundleIdentifier: 'com.example.trail.watch', CFBundleExecutable: 'Wrist', CFBundleSupportedPlatforms: ['WatchOS'], WKCompanionAppBundleIdentifier: 'com.example.trail' })),
  'Watch/Wrist.app/Wrist': forSystem(4, WATCH),
  'Watch/Wrist.app/PlugIns/W.appex/Info.plist': plist('com.example.trail.watch.ext', 'W'), 'Watch/Wrist.app/PlugIns/W.appex/W': forSystem(4, WATCH),
};

/** What is wrong, how to make it, what SideLink says, and the extensions when they are to come along. */
const BROKEN: Array<[string, () => void, string, string[]?, Partial<IpaArtifact>?]> = [
  ['its program is missing', () => trail({ Trail: null }), 'SideLink could not sign this app. Its program is missing from the app file.'],
  ['its program is damaged', () => trail({ Trail: brokenProgram({ commandBytes: 0xffffff }) }), 'SideLink could not sign this app. Its program is damaged. Download the app file again.'],
  ['its program has no room for a signature', () => trail({ Trail: realProgram(false, 264) }), 'SideLink could not sign this app. It was never signed, and its program has no room for a signature.'],
  ['a library in it is damaged', () => trail({ 'Frameworks/libMap.dylib': brokenProgram({ commandBytes: 0xffffff }) }), 'SideLink could not sign libMap.dylib, a part of this app. Its program is damaged.'],
  ['it holds a file twice', twice, 'This app file holds two things that this computer cannot keep apart: Payload/Trail.app/one.txt and Payload/Trail.app/one.txt.'],
  ['it holds two apps', () => twoApps(['Trail', 'Atlas']), 'This file holds 2 apps: Atlas and Trail. SideLink takes one app per file. Get each of them as a file of its own.'],
  ['it is too large', tooLarge, 'This app is too large. SideLink takes apps up to 4 GB when unpacked'],
  ['it has no bundle ID', () => writeApp(file(), 'Trail', VERSIONS), 'This app has no bundle ID, so no iPhone would take it.', undefined, { bundleId: '' }],
  ['an extension lies outside PlugIns', () => trail(extension('New', 'com.example.trail.new', undefined, 'Extensions')), 'SideLink could not sign New.appex, a part of this app. There is no profile for its identifier com.example.trail.new. Install the app without extensions.', []],
  ['an extension has the name of another app', () => trail(extension('A', 'org.other.a')), 'SideLink could not sign A.appex, a part of this app. There is no profile for its identifier org.other.a.', ['org.other.a']],
  // Only signing itself meets these.
  ['a folder lies where its profile goes', () => trail({ 'embedded.mobileprovision/readme': Buffer.from('x') }), 'SideLink could not sign this app. It has a folder with the name of the profile that belongs there.'],
  ['a folder lies where the profile of an extension goes', () => trail({ ...extension('Share', SHARE), 'PlugIns/Share.appex/embedded.mobileprovision/readme': Buffer.from('x') }), 'SideLink could not sign Share.appex, a part of this app. It has a folder with the name of the profile', [SHARE]],
  ['the profile would overwrite its program', () => madeFor({ CFBundleExecutable: 'embedded.mobileprovision' }, { Trail: null, 'embedded.mobileprovision': realProgram(true) }), 'SideLink could not sign this app. It has a program with the name of the profile that belongs there.'],
  // No plist as text can hold a control letter, and SideLink writes them as text.
  ['its new identifier cannot be written', () => trail({ 'Info.plist': withControlLetter({ CFBundleIdentifier: 'com.example.trail', CFBundleExecutable: 'Trail', ...VERSIONS }) }), 'SideLink could not write its own identifier into the Info.plist of Trail.app'],
  // A phone would not start these.
  ['it is made for the simulator', () => madeFor({ CFBundleSupportedPlatforms: ['iPhoneSimulator'], DTPlatformName: 'iphonesimulator' }, { Trail: programThat({ cpu: INTEL }) }), `This app is made for iPhoneSimulator, ${ELSEWHERE}`],
  ['only its Info.plist says that it is for the simulator', () => madeFor({ DTPlatformName: 'iphonesimulator' }), `This app is made for iphonesimulator, ${ELSEWHERE}`],
  ['only its program is for the simulator of an old Mac', () => trail({ Trail: programThat({ cpu: INTEL }) }), `This app has a program for a simulator or another device, ${ELSEWHERE}`],
  ['only its program is for the simulator of a new Mac', () => trail({ Trail: forSystem(7) }), `This app has a program for a simulator or another device, ${ELSEWHERE}`],
  ['all programs in it are for simulators', () => trail({ Trail: manyProcessors([programThat({ cpu: INTEL }), forSystem(7)]) }), 'This app has a program for a simulator or another device'],
  ['it is an app for a Mac', () => trail({ Trail: forSystem(1) }), 'This app has a program for a simulator or another device'],
  ['its program is a library', () => trail({ Trail: programThat({ type: 6 }) }), 'This app has a library as its program, and an iPhone cannot start that.'],
  ['it is only for a watch', () => madeFor({ ITSWatchOnlyContainer: true }, WRIST), 'This app is only for an Apple Watch, and SideLink cannot install those.'],
  ['it is locked for an account of the App Store', () => trail({ Trail: lockedProgram() }), 'This app is still locked for the App Store account it was loaded with'],
  ['the program of an extension is a library', () => trail(extension('Share', SHARE, programThat({ type: 6 }))), 'Share.appex, a part of this app, has a library as its program', [SHARE]],
  // Each extension costs an App ID.
  ['two extensions have the same identifier', () => trail({ ...extension('Share', SHARE), ...extension('More', SHARE) }), `SideLink could not sign Share.appex, a part of this app. It has the same identifier as More.appex, ${SHARE}, and an iPhone takes each only once. Install the app without extensions.`, [SHARE, SHARE]],
  ['the identifiers of two extensions differ only in capitals', () => trail({ ...extension('Share', SHARE), ...extension('More', 'com.example.trail.SHARE') }), 'It has the same identifier as More.appex', [SHARE, 'com.example.trail.SHARE']],
  ['an extension has an identifier Apple never takes', () => trail(extension('Share', 'com.example.trail.my share')), 'Apple takes only letters, digits, hyphens and dots in an identifier, and its identifier is com.example.trail.my share.', ['com.example.trail.my share']],
  ['an extension says nothing that can be read', () => trail({ ...extension('Share', SHARE), 'PlugIns/Share.appex/Info.plist': Buffer.from('broken') }), 'SideLink could not sign Share.appex, a part of this app. There is no profile for its identifier. Install the app without extensions.', []],
];

/** Nothing was asked of Apple, nothing reached the phone and nothing counts as used. */
function costNothing(): void {
  expect(ctx.appleAccounts.refreshAuth).not.toHaveBeenCalled();
  expect(apple.calls).toEqual([]);
  expect(installed).toEqual([]);
  expect(ctx.db.listAppIds(accountId, 'TEAM')).toEqual([]);
}

describe('a file that cannot be signed or started never gets as far as the Apple Account', () => {
  beforeEach(onAPhone);

  it.each(BROKEN)('when %s, in a file uploaded now', async (_what, make, words, extensions) => {
    make();
    const ipa = await ctx.ipas.processUpload(file(), 'trail.ipa').catch((error: Error) => error);
    if (ipa instanceof Error) expect(ipa.message).toContain(words);
    else expect(await install(ipa.id, extensions !== undefined)).toMatchObject({ status: 'failed', currentStep: 'validate', error: expect.stringContaining(words) });
    costNothing();
  });

  it.each(BROKEN)('when %s, in Library since an older SideLink', async (_what, make, words, extensions, more) => {
    make();
    const done = await install(inLibrary(extensions, more), extensions !== undefined);
    expect(done).toMatchObject({ status: 'failed', currentStep: 'validate', error: expect.stringContaining(words) });
    costNothing();
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['needs a newer iOS', { MinimumOSVersion: '17.10' }, 'This app needs iOS 17.10, and Test phone has 17.4. Update the device, or get an older version of the app.'],
    ['is only for an iPad', { UIDeviceFamily: [2] }, 'This app is only for an iPad, and Test phone is an iPhone.'],
  ])('when it %s', async (_what, info, words) => {
    madeFor(info);
    expect(await install((await ctx.ipas.processUpload(file(), 'trail.ipa')).id)).toMatchObject({ status: 'failed', currentStep: 'validate', error: words });
    costNothing();
  });

  it.each<[string, () => void]>([
    ['is another app', () => madeFor({ CFBundleIdentifier: 'com.example.lake' }, extension('Share', SHARE))],
    ['is another version', () => madeFor({ CFBundleShortVersionString: '2.5' }, extension('Share', SHARE))],
    ['is another build', () => madeFor({ CFBundleVersion: '9' }, extension('Share', SHARE))],
    ['has an extension more', () => trail({ ...extension('Share', SHARE), ...extension('More', 'com.example.trail.more') })],
    ['has an extension less', () => trail()],
    ['has another extension', () => trail(extension('Share', 'com.example.trail.other'))],
  ])('when the file on the disk %s than the one that was uploaded', async (_what, replace) => {
    trail(extension('Share', SHARE));
    const { id } = await ctx.ipas.processUpload(file(), 'trail.ipa');
    replace();
    for (const withExtensions of [false, true]) {
      expect(await install(id, withExtensions)).toMatchObject({ status: 'failed', currentStep: 'validate', error: 'The file of this app was changed after you uploaded it, so SideLink does not install it. Delete it in Library and upload the app again.' });
    }
    costNothing();
  });

  it('when the disk has no room for it', async () => {
    // It lies there unpacked, once more in pieces and as the signed file.
    trail({ film: Buffer.alloc(3_000_000) });
    vi.spyOn(fsPromises, 'statfs').mockResolvedValue({ bavail: 1500, bsize: 4000 } as any);
    const done = await install(inLibrary());
    expect(done).toMatchObject({ status: 'failed', currentStep: 'validate', error: 'This computer has too little free space to sign this app. It takes 7 MB, and 6 MB are free. Make room and try again.' });
    expect(apple.calls).toEqual([]);
  });

  it('never says that as much is free as it takes', async () => {
    trail({ film: Buffer.alloc(3_000_000) });
    // It takes a little more than six, so both would be 7 when rounded the same way.
    vi.spyOn(fsPromises, 'statfs').mockResolvedValue({ bavail: 6_000_100, bsize: 1 } as any);
    const done = await install(inLibrary());
    expect(done.error).toContain('It takes 7 MB, and 6 MB are free.');
  });
});

describe('a good file is installed, and SideLink can read its settings again', () => {
  const pictures = { 'Art.bundle/Info.plist': Buffer.from(buildPlist({ CFBundleIdentifier: 'com.example.trail.art' })), 'Art.bundle/one.png': Buffer.from('x'), 'Frameworks/Look.framework/Info.plist': plist('org.look', 'Look'), 'Frameworks/Look.framework/one.png': Buffer.from('x') };

  it.each<[string, () => void, boolean, number]>([
    ['one that was signed before', () => trail({ 'embedded.mobileprovision': Buffer.from('an old profile'), '_CodeSignature/CodeResources': Buffer.from('an old list') }), false, 0],
    ['one that says it is for an iPhone', () => madeFor({ CFBundleSupportedPlatforms: ['iPhoneOS'], DTPlatformName: 'iphoneos', MinimumOSVersion: '17.4', UIDeviceFamily: [1, 2] }, { Trail: forSystem(2) }), false, 0],
    ['one with a program for a phone and one for a simulator', () => madeFor({ CFBundleSupportedPlatforms: ['iPhoneOS', 'iPhoneSimulator'] }, { Trail: manyProcessors([programThat({ cpu: INTEL }), forSystem(2)]) }), false, 0],
    ['one with a library that also brings a simulator', () => trail({ 'Frameworks/libMap.dylib': manyProcessors([programThat({ cpu: INTEL, type: 6 }), programThat({ type: 6 })]) }), false, 0],
    ['one with a watch app and folders of pictures', () => trail({ ...WRIST, ...pictures }), true, 0],
    ['one with extensions', () => trail({ ...extension('Share', SHARE), ...extension('More', 'com.example.trail.more') }), true, 2],
    ['the same without its extensions', () => trail({ ...extension('Share', SHARE), ...extension('More', 'com.example.trail.more') }), false, 0],
    ['one whose extensions have the same identifier, without them', () => trail({ ...extension('Share', SHARE), ...extension('More', SHARE) }), false, 0],
  ])('%s', async (_what, make, withExtensions, extensions) => {
    onAPhone();
    apple.slots = 2;
    make();
    const done = await install((await ctx.ipas.processUpload(file(), 'trail.ipa')).id, withExtensions);
    expect(done).toMatchObject({ status: 'completed', error: null });
    expect(apple.asked('createAppId')).toHaveLength(1 + extensions);
    expect(installed).toHaveLength(1);
    for (const recipe of [done.installRecipe, ctx.db.listInstalledApps()[0].installRecipe]) expect(parseInstallRecipe(recipe)?.extensions).toHaveLength(extensions);
  });
});

it.each<[string, Record<string, unknown>, string]>([
  ['a name of spaces to show', { CFBundleDisplayName: '   ', CFBundleName: 'Trail' }, 'Trail'],
  ['only names of spaces', { CFBundleDisplayName: '   ', CFBundleName: ' ' }, 'Unknown'],
])('an app with %s is installed, and SideLink can renew it', async (_what, info, name) => {
  onAPhone();
  apple.slots = 2;
  madeFor(info);
  expect((await ctx.ipas.processUpload(file(), 'trail.ipa')).bundleName).toBe(name);
  // An older SideLink saved the spaces.
  const ipaId = inLibrary([], { bundleName: '   ' });
  expect(ctx.ipas.get(ipaId)!.bundleName).toBe('Unknown');
  const done = await install(ipaId);
  expect(done).toMatchObject({ status: 'completed', error: null });
  const app = ctx.db.listInstalledApps()[0];
  expect(app).toMatchObject({ appName: name, installRecipe: { displayName: name } });
  expect(await install(ipaId, false, { operation: 'refresh', installedAppId: app.id, renewEarly: true })).toMatchObject({ status: 'completed', outcome: 'renewed' });
});

it('an app with extensions is renewed, and a renewal that cannot sign it costs nothing either', async () => {
  onAPhone();
  apple.slots = 2;
  trail({ ...extension('Share', SHARE), ...extension('More', 'com.example.trail.more') });
  const ipaId = (await ctx.ipas.processUpload(file(), 'trail.ipa')).id;
  expect(await install(ipaId, true)).toMatchObject({ status: 'completed', error: null });
  const renew = () => install(ipaId, true, { operation: 'refresh', installedAppId: ctx.db.listInstalledApps()[0].id, renewEarly: true });
  expect(await renew()).toMatchObject({ status: 'completed', outcome: 'renewed', error: null });
  expect(installed).toHaveLength(2);
  expect(apple.asked('createAppId')).toHaveLength(3);

  const before = apple.calls.length;
  vi.spyOn(fsPromises, 'copyFile').mockRejectedValueOnce(new Error('The disk is full'));
  expect(await renew()).toMatchObject({ status: 'failed', currentStep: 'validate', error: 'SideLink could not sign More.appex, a part of this app. The disk is full' });
  expect(apple.calls).toHaveLength(before);
  expect(installed).toHaveLength(2);
});

it('a review does not take a file that another one replaced on the disk', async () => {
  onAPhone();
  apple.slots = 2;
  trail();
  const ipaId = (await ctx.ipas.processUpload(file(), 'trail.ipa')).id;
  expect(await install(ipaId)).toMatchObject({ status: 'completed', error: null });
  const before = apple.calls.length;
  madeFor({ CFBundleShortVersionString: '2.5' });
  const review = { operation: 'repair', installedAppId: ctx.db.listInstalledApps()[0].id, repairArtifactSha256: await hashArtifact(file()) } as const;
  expect(await install(ipaId, false, review)).toMatchObject({ status: 'failed', currentStep: 'validate', error: expect.stringContaining('no longer has the file this app was installed from') });
  expect(apple.calls).toHaveLength(before);
  expect(installed).toHaveLength(1);
});

describe('which app a file holds', () => {
  it.each<[string, string]>([['Trail', 'Atlas'], ['Atlas', 'Trail']])('a file with %s and %s does not get into Library', async (...names) => {
    twoApps(names);
    await expect(ctx.ipas.processUpload(file(), 'two.ipa')).rejects.toMatchObject({ code: 'APP_FILE_SEVERAL_APPS', message: 'This file holds 2 apps: Atlas and Trail. SideLink takes one app per file. Get each of them as a file of its own.' });
    expect(ctx.ipas.list()).toEqual([]);
  });

  it('finds the second one also where the archive writes its folder in another way', async () => {
    twoApps(['Trail', 'Atlas']);
    rewrite((data) => Buffer.from(data.toString('latin1').replaceAll('Payload/Atlas.app', 'payload/./tla.app'), 'latin1'));
    await expect(ctx.ipas.processUpload(file(), 'two.ipa')).rejects.toMatchObject({ code: 'APP_FILE_SEVERAL_APPS' });
  });

  it.each<[string, Record<string, Buffer>, string]>([
    ['a watch app', WRIST, 'its watch app, because it cannot sign that.'],
    ['what the App Store leaves of a watch app', { 'com.apple.WatchPlaceholder/Wrist.app/Info.plist': plist('com.example.trail.watch', 'Wrist') }, 'its watch app, because it cannot sign that.'],
    ['a watch app and an App Clip', { ...WRIST, 'AppClips/Taste.app/Info.plist': plist('com.example.trail.Clip', 'Taste'), 'AppClips/Taste.app/Taste': realProgram(true) }, 'its watch app and App Clip, because it cannot sign them.'],
  ])('an app with %s in it is one app, and is installed without that', async (_what, more, words) => {
    trail({ ...more, 'Watch/face.png': Buffer.from('x') });
    // Left beside the app by the Mac somebody packed it on.
    const zip = new AdmZip(file());
    zip.addFile('Payload/._Trail.app', Buffer.from('x'));
    zip.writeZip(file());
    const ipa = await ctx.ipas.processUpload(file(), 'trail.ipa');
    const note = `SideLink installs this app without ${words} The rest of the app stays as it is.`;
    expect(ipa).toMatchObject({ bundleId: 'com.example.trail', bundleName: 'Trail', bundleShortVersion: '1.2', warnings: [note] });
    apple.slots = 2;

    const done = await install(ipa.id, true);
    expect(done).toMatchObject({ status: 'completed', error: null });
    expect(done.steps.filter((step) => step.note)).toMatchObject([{ name: 'validate', note }]);
    expect(getJobLogs(done.id).filter((line) => line.message === note)).toMatchObject([{ step: 'validate', level: 'warn' }]);
    expect(apple.asked('createAppId')).toHaveLength(1);
    const made = new AdmZip(installed[0]);
    const target = ctx.db.listInstalledApps()[0].bundleId;
    expect((parsePlistBuffer(made.readFile('Payload/Trail.app/Info.plist')!) as Record<string, unknown>).CFBundleIdentifier).toBe(target);
    expect(made.getEntries().filter(({ entryName }) => /Wrist|Taste|Placeholder|AppClips/.test(entryName))).toEqual([]);
    // A file beside it can belong to the app itself.
    expect(made.getEntry('Payload/Trail.app/Watch/face.png')).not.toBeNull();
    expect(made.getEntry('Payload/Trail.app/_CodeSignature/CodeResources')).not.toBeNull();
    expect(made.getEntries().filter(({ entryName }) => !entryName.startsWith('Payload/Trail.app/')).map(({ entryName }) => entryName)).toEqual(['Payload/']);
  });
});

describe('the unpacked app', () => {
  it('goes when nobody enters the code, and when the job is cancelled meanwhile', async () => {
    trail();
    const wants = (ms: number) => Object.assign(new Apple2FARequiredError('owner@example.com'), { end: new CodeEnd(Date.now() + ms) });
    const ipaId = inLibrary();
    // What the account says when the code has run out. While it says "active", the job goes on without one.
    ctx.db.updateAppleAccountStatus(accountId, 'unauthenticated', 'APPLE_2FA_REQUIRED');
    const soon = wants(300);
    soon.end.whenOver(() => (ctx.appleAccounts as any).notifyChange());
    vi.mocked(ctx.appleAccounts.refreshAuth).mockRejectedValueOnce(soon);
    expect(await install(ipaId)).toMatchObject({ status: 'failed', currentStep: 'authenticate', error: expect.stringContaining('No code was entered in time') });

    vi.mocked(ctx.appleAccounts.refreshAuth).mockRejectedValueOnce(wants(60_000));
    const job = await startInstallPipeline(ctx.pipelineDeps, { accountId, ipaId, deviceUdid: 'phone-1' });
    await vi.waitFor(() => expect(isJobWaitingFor2FA(job.id)).toBe(true));
    expect(leftovers()).toEqual([expect.stringMatching(new RegExp(`^sidelink-sign-${process.pid}-`))]);
    cancelJob(ctx.db, job.id);
    await vi.waitFor(() => expect(leftovers()).toEqual([]));
    expect(apple.calls).toEqual([]);
  });

  it('goes when Apple refuses, when signing fails and when the phone refuses', async () => {
    trail();
    const ipaId = inLibrary();
    apple.before = () => { throw new Error('Apple is away'); };
    expect(await install(ipaId)).toMatchObject({ status: 'failed', currentStep: 'provision' });
    apple.before = () => {};
    apple.slots = 2;
    vi.mocked(ctx.devices.installApp).mockRejectedValueOnce(new Error('The phone is full'));
    expect(await install(ipaId)).toMatchObject({ status: 'failed', currentStep: 'install', error: 'The phone is full' });
    // While it tries to sign, and after that in the real signing.
    const before = apple.calls.length;
    const copyFile = vi.spyOn(fsPromises, 'copyFile').mockRejectedValueOnce(new Error('The disk is full'));
    expect(await install(ipaId)).toMatchObject({ status: 'failed', currentStep: 'validate', error: 'SideLink could not sign this app. The disk is full' });
    expect(apple.calls).toHaveLength(before);
    copyFile.mockImplementationOnce(realCopyFile).mockRejectedValueOnce(new Error('The disk is full'));
    expect(await install(ipaId)).toMatchObject({ status: 'failed', currentStep: 'sign', error: 'SideLink could not sign this app. The disk is full' });
  });
});
