// ─── The Parts of an App ────────────────────────────────────────────
// An iPhone loads only programs and libraries with a right signature, wherever they lie
// in the app. findParts is the one walk that finds them all. Both signers go through its
// list, so they never differ in what they sign. prepareApp makes that list before Apple is
// asked for anything, so a file that cannot be signed uses up no App ID and no certificate.

import path from 'node:path';
import fs from 'node:fs/promises';
import { nameInApp, withAppFile } from '../utils/app-file';
import { SigningError, describeError } from '../utils/errors';
import { parseMobileProvision, parsePlistFile, writePlistFile } from '../utils/plist';
import type { SigningParams } from '../types';
import { createSigningDir } from './leftovers';
import { MH_BUNDLE, MH_DYLIB, MH_EXECUTE, damaged, isForPhone, needRoomForSignature, readPrograms } from './macho';
import { assertPlainProgramNames, buildSigningEntitlements, rewriteBundleIdentifiers } from './signing-utils';

export interface AppPart {
  /** A folder that is signed as a whole, or a single library. */
  path: string;
  /** The program that carries the signature. For a single library that is the same file. */
  program: string;
  /** Whose profile goes into it: the one of the app, or the one made for this extension. */
  profile: 'app' | 'extension' | null;
}

const isExtension = (name: string) => name.endsWith('.appex');
const isApp = (name: string) => name.endsWith('.app');
/** Their program has the name of the folder when they name none. */
const TAKES_FOLDER_NAME = /\.(?:app|appex|framework|bundle|xpc)$/;
/** What holds a file like this instead of a program is broken. In other folders it can be anything. */
const NEEDS_PROGRAM = /\.(?:app|appex|framework)$/;

/** Names the part it went wrong with. A broken part never gets as far as the phone. */
export async function signPart<T>(partPath: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof SigningError && error.code === 'PART_NOT_SIGNED') throw error;
    throw new SigningError('PART_NOT_SIGNED', `SideLink could not sign ${nameInApp(path.basename(partPath))}, a part of this app. ${describeError(error)}`);
  }
}

/** The same for the app itself. */
export async function signApp<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw new SigningError('APP_NOT_SIGNED', `SideLink could not sign this app. ${describeError(error)}`);
  }
}

/**
 * Everything inside an app that needs a signature of its own. What is inside comes before
 * what holds it, because the outer signature covers the inner one.
 */
async function findParts(appPath: string, appProgram: string): Promise<AppPart[]> {
  const parts: AppPart[] = [];
  const holders = new Set([appProgram]);
  const look = async (folder: string, isInOtherApp: boolean): Promise<void> => {
    const entries = await fs.readdir(folder, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const place = path.join(folder, entry.name);
      if (entry.isDirectory()) {
        await signPart(place, async () => {
          const program = await findProgram(place);
          if (program) holders.add(program);
          await look(place, isInOtherApp || isApp(entry.name));
          if (program) {
            const profile = isExtension(entry.name) && !isInOtherApp ? 'extension' : 'app';
            parts.push({ path: place, program, profile: isExtension(entry.name) || isApp(entry.name) ? profile : null });
          } else if (isExtension(entry.name)) {
            throw missing();
          }
        });
      } else if (entry.isFile() && !holders.has(place) && await signPart(place, () => isLibrary(place))) {
        parts.push({ path: place, program: place, profile: null });
      }
    }
  };
  await look(appPath, false);
  return parts;
}

const missing = () => new SigningError('PROGRAM_MISSING', 'Its program is missing from the app file.');

/**
 * The program in an app, an extension, a framework or another folder, by the name in its
 * Info.plist. A phone loads exactly that one. The name comes from the disk, because Windows
 * and most Macs also find it when the Info.plist has other capitals. Null when there is
 * none, which is fine for a framework that only holds pictures. One that is damaged is an error.
 */
async function findProgram(folder: string): Promise<string | null> {
  const plist = await parsePlistFile(path.join(folder, 'Info.plist')).catch(() => ({} as Record<string, unknown>));
  const name = plist['CFBundleExecutable'] || (TAKES_FOLDER_NAME.test(folder) ? path.basename(folder, path.extname(folder)) : '');
  if (!name) return null;
  const files = (await fs.readdir(folder, { withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => entry.name);
  const spell = (text: string) => text.normalize('NFC').toLowerCase();
  const found = files.find((file) => nameInApp(file) === String(name)) ?? files.find((file) => spell(nameInApp(file)) === spell(String(name)));
  if (!found) return null;
  const file = await readPrograms(path.join(folder, found));
  if (!file && NEEDS_PROGRAM.test(folder)) throw damaged();
  file?.programs.forEach(needRoomForSignature);
  return file && file.programs.length > 0 ? path.join(folder, found) : null;
}

/** Whether a phone would load this file. Xcode puts such a library next to the program in every debug build. */
async function isLibrary(file: string): Promise<boolean> {
  const found = await readPrograms(file);
  const isNamedSo = file.endsWith('.dylib');
  if (!found && isNamedSo) throw damaged();
  const isLoaded = Boolean(found?.programs.some(({ type }) => isNamedSo || [MH_EXECUTE, MH_DYLIB, MH_BUNDLE].includes(type)));
  if (isLoaded) found!.programs.forEach(needRoomForSignature);
  return isLoaded;
}

/**
 * Stops at a program that no iPhone or iPad starts, however well it is signed. A file for several
 * kinds of device needs only one that fits. Only for what the phone itself starts, because a
 * library may bring more than one.
 */
async function needProgramForPhone(whose: string, folder: string, program: string): Promise<void> {
  const wrong = (why: string) => new SigningError('NOT_FOR_IPHONE', `${whose} ${why} Get the app from another source.`);
  const plist = await parsePlistFile(path.join(folder, 'Info.plist')).catch(() => ({} as Record<string, unknown>));
  const listed = plist['CFBundleSupportedPlatforms'];
  const systems = (Array.isArray(listed) && listed.length > 0 ? listed : [plist['DTPlatformName'] || 'iPhoneOS']).map(String);
  if (!systems.some((name) => name.toLowerCase() === 'iphoneos')) throw wrong(`is made for ${new Intl.ListFormat('en').format(systems)}, and not for an iPhone or iPad.`);

  const programs = (await readPrograms(program))?.programs ?? [];
  if (!programs.some(({ type }) => type === MH_EXECUTE)) throw wrong('has a library as its program, and an iPhone cannot start that.');
  const fitting = programs.filter(isForPhone);
  if (fitting.length === 0) throw wrong('has a program for a simulator or another device, and not for an iPhone or iPad.');
  if (fitting.every(({ isLocked }) => isLocked)) {
    throw new SigningError('LOCKED_FOR_ACCOUNT', `${whose} is still locked for the App Store account it was loaded with, so an iPhone would not start it. Ask the people who made the app for a file without that lock.`);
  }
}

// ─── What Is Left Out ───────────────────────────────────────────────

/** Where an app keeps apps that something else than the iPhone runs, and what those are. */
const OTHER_APPS: Array<[folder: string, kind: string]> = [['Watch', 'watch app'], ['com.apple.WatchPlaceholder', 'watch app'], ['AppClips', 'App Clip']];

/** Which of them are in an app, from the names of its files as they are in the app itself. */
export function findOtherApps(files: readonly string[]): string[] {
  return [...new Set(OTHER_APPS.filter(([folder]) => files.some((file) => file.startsWith(`${folder}/`) && /^[^/]+\.app\//.test(file.slice(folder.length + 1)))).map(([, kind]) => kind))];
}

/** What people read about it, in Library and in the install. */
export function describeLeftOut(kinds: readonly string[]): string {
  return `SideLink installs this app without its ${new Intl.ListFormat('en').format(kinds)}, because it cannot sign ${kinds.length > 1 ? 'them' : 'that'}. The rest of the app stays as it is.`;
}

/**
 * Each of these needs a profile of its own, which SideLink does not ask Apple for. A watch app also
 * names the iPhone app it belongs to, and a phone refuses the whole app when that name is an old one.
 * The app for the iPhone runs without them, as on a phone without a watch.
 */
async function removeOtherApps(appPath: string): Promise<string[]> {
  const removed = new Set<string>();
  for (const [name, kind] of OTHER_APPS) {
    const folder = path.join(appPath, name);
    // Some apps keep other files in a folder with one of these names. Those stay.
    for (const entry of await fs.readdir(folder, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isDirectory() || !isApp(entry.name)) continue;
      await fs.rm(path.join(folder, entry.name), { recursive: true, force: true });
      removed.add(kind);
    }
    if (removed.has(kind)) await fs.rmdir(folder).catch(() => {});
  }
  return [...removed];
}

// ─── Before Signing ─────────────────────────────────────────────────

/** An app that lies unpacked in a folder of its own, looked through and ready to be signed. */
export interface PreparedApp {
  /** Everything SideLink needs on the disk to sign this app is in here. */
  workDir: string;
  /** Holds Payload. The signed app is packed from here. */
  unpackDir: string;
  path: string;
  program: string;
  parts: AppPart[];
  originalBundleId: string;
  /** What SideLink took out of it, for example "watch app". */
  leftOut: string[];
  /** Only what the app really says, because the answer of the phone is compared with it. */
  bundleVersion?: string;
  bundleShortVersion?: string;
  /** The oldest iOS it runs on, and the kinds of device it is for: 1 is an iPhone, 2 an iPad. */
  minimumOs?: string;
  deviceFamilies: number[];
  /** For whoever prepared the app, when it is installed or anything went wrong. */
  cleanup: () => Promise<void>;
}

/**
 * Unpacks an app and looks at all of it. What is wrong with a file comes out here, before
 * Apple is asked for anything. `extensions` are the identifiers that will get a profile.
 * With null the app goes without its extensions.
 */
export async function prepareApp(ipaPath: string, extensions: readonly string[] | null): Promise<PreparedApp> {
  const workDir = await createSigningDir();
  const cleanup = () => fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  try {
    const unpackDir = path.join(workDir, 'unpack');
    await fs.mkdir(unpackDir);
    const { info, appPath } = await withAppFile(ipaPath, async (file) => {
      const info = await file.readInfo();
      await needSpace(workDir, file.sizes, (await fs.stat(ipaPath)).size);
      return { info, appPath: await file.unpack(unpackDir) };
    });
    await assertPlainProgramNames(unpackDir);
    const originalBundleId = String(info['CFBundleIdentifier'] || '');
    if (!originalBundleId) throw new SigningError('APP_WITHOUT_ID', 'This app has no bundle ID, so no iPhone would take it. Get the app from another source.');
    if (info['ITSWatchOnlyContainer']) throw new SigningError('ONLY_FOR_A_WATCH', 'This app is only for an Apple Watch, and SideLink cannot install those.');
    const leftOut = await removeOtherApps(appPath);
    if (!extensions) {
      await fs.rm(path.join(appPath, 'PlugIns'), { recursive: true, force: true });
      await removeExtensions(appPath);
    }

    const program = await signApp(async () => {
      const found = await findProgram(appPath);
      if (!found) throw missing();
      return found;
    });
    await needProgramForPhone('This app', appPath, program);
    const parts = await findParts(appPath, program);
    await matchExtensions(parts.filter((part) => part.profile === 'extension'), originalBundleId, extensions ?? []);
    for (const part of [...parts, { path: appPath, program }]) if (part.path !== part.program) await correctProgramName(part.path, part.program);
    const declared = (key: string) => (info[key] ? String(info[key]) : undefined);
    const families = info['UIDeviceFamily'];
    return {
      workDir, unpackDir, path: appPath, program, parts, originalBundleId, leftOut, cleanup,
      bundleVersion: declared('CFBundleVersion'), bundleShortVersion: declared('CFBundleShortVersionString'),
      minimumOs: declared('MinimumOSVersion'), deviceFamilies: (Array.isArray(families) ? families : families ? [families] : []).map(Number),
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

/** The unpacked app, the largest file in it once more while that is signed, and the signed app. */
async function needSpace(folder: string, sizes: readonly number[], packed: number): Promise<void> {
  let [needed, largest] = [packed, 0];
  for (const size of sizes) {
    needed += size;
    largest = Math.max(largest, size);
  }
  needed += largest;
  const { bavail, bsize } = await fs.statfs(folder);
  const free = bavail * bsize;
  // What it takes is rounded up and what is free is rounded down, so the two never look the same.
  const say = (bytes: number, round: (value: number) => number) => (bytes < 1e9 ? `${round(bytes / 1e6)} MB` : `${round(bytes / 1e8) / 10} GB`);
  if (free < needed) throw new SigningError('NOT_ENOUGH_SPACE', `This computer has too little free space to sign this app. It takes ${say(needed, Math.ceil)}, and ${say(free, Math.floor)} are free.`, 'Make room and try again.');
}

const noProfile = (identifier: string | undefined) => new SigningError('EXTENSION_PROFILE_MISSING',
  `There is no profile for its identifier${identifier ? ` ${identifier}` : ''}. Install the app without extensions.`);

/**
 * What Apple takes in an identifier. It also says that capitals make no other one:
 * https://developer.apple.com/documentation/bundleresources/information-property-list/cfbundleidentifier
 */
const APPLE_TAKES = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*$/;

/**
 * Each extension costs an App ID. So those SideLink asks Apple for (`known`) have to be exactly
 * those in the app, one each. Apple gives a profile only for an identifier that begins with the
 * one of the app.
 */
async function matchExtensions(extensions: readonly AppPart[], appIdentifier: string, known: readonly string[]): Promise<void> {
  const taken = new Map<string, string>();
  for (const { path: place, program } of extensions) {
    await signPart(place, async () => {
      const identifier = await readIdentifier(place);
      if (!identifier?.startsWith(`${appIdentifier}.`) || !known.includes(identifier)) throw noProfile(identifier);
      if (!APPLE_TAKES.test(identifier.slice(appIdentifier.length + 1))) {
        throw new SigningError('EXTENSION_ID_REFUSED', `Apple takes only letters, digits, hyphens and dots in an identifier, and its identifier is ${identifier}. Install the app without extensions.`);
      }
      const other = taken.get(identifier.toLowerCase());
      if (other) throw new SigningError('EXTENSION_ID_TWICE', `It has the same identifier as ${other}, ${identifier}, and an iPhone takes each only once. Install the app without extensions.`);
      taken.set(identifier.toLowerCase(), nameInApp(path.basename(place)));
    });
    await needProgramForPhone(`${nameInApp(path.basename(place))}, a part of this app,`, place, program);
  }
  const left = known.filter((identifier) => !taken.delete(identifier.toLowerCase()));
  if (left.length > 0) throw new SigningError('EXTENSION_NOT_IN_APP', `SideLink knows an extension of this app that is not in its file: ${left.join(', ')}. Upload the file again.`);
}

/** Gives the app the identifiers Apple agreed to, and the name its owner chose. */
export async function renameApp(app: PreparedApp, { targetBundleId, customDisplayName }: SigningParams): Promise<void> {
  if (targetBundleId !== app.originalBundleId) await rewriteBundleIdentifiers(app.path, app.originalBundleId, targetBundleId);
  if (!customDisplayName) return;
  const infoPath = path.join(app.path, 'Info.plist');
  await writePlistFile(infoPath, { ...await parsePlistFile(infoPath), CFBundleDisplayName: customDisplayName, CFBundleName: customDisplayName });
}

/** A phone tells capitals apart, so the Info.plist has to say the name exactly as it is. */
async function correctProgramName(folder: string, program: string): Promise<void> {
  const infoPath = path.join(folder, 'Info.plist');
  const plist = await parsePlistFile(infoPath).catch(() => ({} as Record<string, unknown>));
  const name = nameInApp(path.basename(program));
  if (!plist['CFBundleExecutable'] || plist['CFBundleExecutable'] === name) return;
  await writePlistFile(infoPath, { ...plist, CFBundleExecutable: name });
}

/** Newer apps have extensions outside PlugIns too. Another app in this one keeps its own. */
async function removeExtensions(folder: string): Promise<void> {
  for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
    if (!entry.isDirectory() || isApp(entry.name)) continue;
    const place = path.join(folder, entry.name);
    if (isExtension(entry.name)) await fs.rm(place, { recursive: true, force: true });
    else await removeExtensions(place);
  }
}

// ─── Profiles ───────────────────────────────────────────────────────

export async function readIdentifier(folder: string): Promise<string | undefined> {
  const plist = await parsePlistFile(path.join(folder, 'Info.plist')).catch(() => ({} as Record<string, unknown>));
  return plist['CFBundleIdentifier'] ? String(plist['CFBundleIdentifier']) : undefined;
}

/** Puts the profile into an app or extension, and says what that allows it. */
export async function addProfile(folder: string, whose: 'app' | 'extension', params: SigningParams, more?: Record<string, unknown>): Promise<Record<string, unknown>> {
  const identifier = await readIdentifier(folder) ?? params.targetBundleId;
  const own = whose === 'extension' ? params.extensionProfiles?.find((entry) => entry.bundleId === identifier)?.profileData : params.provisioningProfileData;
  // With the one of the app, the phone would refuse it.
  if (!own) throw noProfile(identifier);
  const place = path.join(folder, 'embedded.mobileprovision');
  // codesign would sign the app all the same, with the profile as its program.
  const isProgram = [params.app, ...params.app.parts].some(({ program }) => program === place);
  if (isProgram || (await fs.stat(place).catch(() => null))?.isDirectory()) {
    throw new SigningError('PROFILE_PLACE_TAKEN', `It has a ${isProgram ? 'program' : 'folder'} with the name of the profile that belongs there. Get the app from another source.`);
  }
  await fs.writeFile(place, own);
  const allowed = (parseMobileProvision(own)['Entitlements'] || {}) as Record<string, unknown>;
  return buildSigningEntitlements(allowed, params.teamId, identifier, more);
}
