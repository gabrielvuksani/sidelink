// ─── App Files ──────────────────────────────────────────────────────
// An app file (.ipa) is a zip archive, and it comes from a stranger. This is the only
// place that opens or writes one: for an upload, and for the look at the whole app before
// it is signed. Files go through in pieces, so a large app needs no more memory than a small
// one, and SideLink keeps answering meanwhile. What comes out is counted, because the
// sizes an archive names can be lies.

import { createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { crc32 } from 'node:zlib';
import yauzl from 'yauzl';
import yazl from 'yazl';
import { AppFileError } from './errors';
import { parsePlistBuffer } from './plist';

/**
 * The App Store takes no app for an iPhone that is larger than 4 GB when unpacked. Below both
 * numbers the signed file is also a plain zip archive: not every reader knows the form for
 * larger ones. Folders count as files there.
 */
export const APP_FILE_LIMITS = { unpackedBytes: 4_000_000_000, files: 65_000 };
export type AppFileLimits = typeof APP_FILE_LIMITS;

/** For what SideLink itself looks at: an Info.plist, a profile, an icon. */
const LONGEST_READ = 16 * 1024 * 1024;
/** A phone takes no longer one. */
const LONGEST_NAME = 1024;

interface Entry { name: string; isFolder: boolean; isLink: boolean; rights: number; zipped: yauzl.Entry }

const broken = (why: string) => new AppFileError('APP_FILE_BROKEN', `This app file is broken${why}. Download it again.`);
const tooLarge = (limits: AppFileLimits) => new AppFileError('APP_FILE_TOO_LARGE',
  `This app is too large. SideLink takes apps up to ${limits.unpackedBytes / 1e9} GB when unpacked, with up to ${limits.files.toLocaleString('en-US')} files.`);

/** Opens an app file, and closes it when the work is done. */
export async function withAppFile<T>(filePath: string, work: (app: AppFile) => Promise<T>, limits: AppFileLimits = APP_FILE_LIMITS): Promise<T> {
  // The names are read below. yauzl alone would take them for the old DOS alphabet whenever
  // the archive does not say which one it is.
  const zip = await yauzl.openPromise(filePath, { autoClose: false, lazyEntries: true, decodeStrings: false, validateEntrySizes: false })
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code) throw error;
      throw new AppFileError('APP_FILE_BROKEN', 'This app file is broken or was only partly downloaded: it does not open as a zip archive. Download it again.');
    });
  try {
    return await work(new AppFile(zip, await listEntries(zip, limits), limits));
  } finally {
    zip.close();
  }
}

/** A disk that fails says what is wrong itself. What the zip library says is not for people. */
const inPlainWords = (error: unknown, why: string) => (
  error instanceof AppFileError || /^E[A-Z]+$/.test((error as NodeJS.ErrnoException).code ?? '') ? error : broken(why));

async function listEntries(zip: yauzl.ZipFile, limits: AppFileLimits): Promise<Entry[]> {
  const entries: Entry[] = [];
  const links: Entry[] = [];
  let bytes = 0;
  const add = (entry: Entry) => {
    (entry.isLink ? links : entries).push(entry);
    bytes += entry.zipped.uncompressedSize;
    if (entries.length + links.length > limits.files || bytes > limits.unpackedBytes) throw tooLarge(limits);
  };
  try {
    for await (const zipped of zip.eachEntry()) add(readEntry(zipped));
  } catch (error) {
    throw inPlainWords(error, '');
  }
  if (links.length > 0) await followLinks(zip, links, entries, add);
  return entries;
}

/**
 * A link to a file becomes a copy of that file. For a phone that is the same, and Windows
 * can keep it too. One that leads nowhere is left out, because nobody can open it.
 */
async function followLinks(zip: yauzl.ZipFile, links: Entry[], entries: readonly Entry[], add: (entry: Entry) => void): Promise<void> {
  const leadsTo = new Map<string, string>();
  for (const link of links) {
    const place = (await readAll(zip, link, LONGEST_NAME)).toString();
    const target = path.posix.join(path.posix.dirname(link.name), place);
    if (path.posix.isAbsolute(place) || !target.startsWith('Payload/')) throw broken(`: ${link.name} in it is a link that leads out of the app`);
    leadsTo.set(link.name, target);
  }
  const files = new Map(entries.map((entry) => [entry.name, entry]));
  const folders = new Set(entries.flatMap(({ name }) => [...name.matchAll(/\//g)].map(({ index }) => name.slice(0, index))));
  for (const { name } of links) {
    let target = leadsTo.get(name)!;
    // As many as a system follows before it takes them for a circle.
    for (let steps = 0; leadsTo.has(target) && steps < 40; steps++) target = leadsTo.get(target)!;
    const file = files.get(target);
    if (file) add({ ...file, name });
    else if (folders.has(target)) {
      throw new AppFileError('APP_FILE_BROKEN', `SideLink cannot sign this app, because ${name} in it is a link to a whole folder. Get the app from another source.`);
    }
  }
}

async function readAll(zip: yauzl.ZipFile, entry: Entry, longest: number): Promise<Buffer> {
  const pieces: Buffer[] = [];
  let size = 0;
  for await (const piece of contentOf(zip, entry)) {
    size += piece.length;
    if (size > longest) throw broken(`: ${entry.name} is far too large`);
    pieces.push(piece);
  }
  return Buffer.concat(pieces);
}

/** The bytes of one file, checked against the checksum next to it. */
async function* contentOf(zip: yauzl.ZipFile, { name, zipped }: Entry): AsyncGenerator<Buffer> {
  let checksum = 0;
  try {
    for await (const piece of await zip.openReadStreamPromise(zipped)) {
      checksum = crc32(piece as Buffer, checksum);
      yield piece as Buffer;
    }
  } catch (error) {
    throw inPlainWords(error, `: ${name} cannot be read`);
  }
  if (checksum !== zipped.crc32) throw broken(`: ${name} is damaged`);
}

const SAYS_UTF8 = 0x800;

/** Most programs write UTF-8, and many do not say so. On Windows some write the old DOS alphabet. */
function readName(zipped: yauzl.Entry): string {
  const raw = zipped.fileName as unknown as Buffer;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(raw);
  } catch {
    if (zipped.generalPurposeBitFlag & SAYS_UTF8) throw broken(': a name in it cannot be read');
    return yauzl.getFileNameLowLevel(zipped.generalPurposeBitFlag, raw, zipped.extraFields, false);
  }
}

function readEntry(zipped: yauzl.Entry): Entry {
  // Some Windows programs write \ between the names.
  let name = readName(zipped).replaceAll('\\', '/');
  if (yauzl.validateFileName(name) || name.includes('\0') || name.length > LONGEST_NAME) throw broken(`: it holds a file with the unsafe name ${JSON.stringify(name.slice(0, 80))}`);
  const isFolder = name.endsWith('/');
  // One name for each place, or one app could look like two and two like one.
  name = name.split('/').filter((part) => part && part !== '.').join('/') + (isFolder ? '/' : '');
  // A phone knows only this spelling.
  name = name.replace(/^payload\//i, 'Payload/').replace(/^(Payload\/[^/]+\/)info\.plist$/i, '$1Info.plist');
  const mode = zipped.externalFileAttributes >>> 16;
  return { name, isFolder, isLink: name.startsWith('Payload/') && (mode & 0o170000) === 0o120000, rights: mode & 0o777, zipped };
}

const standIn = (sign: string) => String.fromCharCode(0xf000 + sign.charCodeAt(0));

/**
 * The name of a file or folder on this disk. Windows does not take some signs, a dot or space
 * at the end, and the names of old devices. Each such letter gets a stand-in from a range that
 * is kept free for this. Cygwin and WSL do the same.
 */
function nameOnDisk(name: string): string {
  if (process.platform !== 'win32') return name;
  return name
    .replace(/[<>:"|?*\u0001-\u001f]|[. ]$/g, standIn)
    .replace(/^(?:con|prn|aux|nul|com\d|lpt\d)(?=\.|$)/i, (device) => standIn(device) + device.slice(1));
}

/** The name it has in the app. */
export function nameInApp(onDisk: string): string {
  if (process.platform !== 'win32') return onDisk;
  return onDisk.replace(/[\uf000-\uf07f]/g, (sign) => String.fromCharCode(sign.charCodeAt(0) - 0xf000));
}

export class AppFile {
  constructor(
    private readonly zip: yauzl.ZipFile,
    private readonly entries: Entry[],
    private readonly limits: AppFileLimits,
  ) {}

  /** The names of all files in it, with / between the folders. */
  get files(): string[] {
    return this.entries.filter((entry) => !entry.isFolder).map((entry) => entry.name);
  }

  /**
   * The folder of the app, for example Payload/Trail.app. Whoever needs to know which app
   * this is asks here, so all of them mean the same one.
   */
  get app(): string {
    const apps = new Set(this.entries.flatMap(({ name }) => name.match(/^Payload\/[^/]+\.app(?=\/)/i) ?? []));
    if (apps.size === 1) return [...apps][0];
    if (apps.size > 1) {
      const names = [...apps].map((app) => app.slice('Payload/'.length, -'.app'.length));
      const listed = names.length > 5 ? [...names.slice(0, 5), `${names.length - 5} more`] : names;
      throw new AppFileError('APP_FILE_SEVERAL_APPS',
        `This file holds ${names.length} apps: ${new Intl.ListFormat('en').format(listed)}. SideLink takes one app per file. Get each of them as a file of its own.`);
    }
    if (this.files.length === 0) throw new AppFileError('APP_FILE_BROKEN', 'This app file is empty: there is nothing in the zip archive. Download it again.');
    const topLevel = [...new Set(this.files.map((file) => file.split('/', 1)[0]))];
    const found = topLevel.slice(0, 5).join(', ') + (topLevel.length > 5 ? ` and ${topLevel.length - 5} more` : '');
    throw new AppFileError(
      'APP_FILE_NO_APP',
      `There is no app in this file. An app file holds Payload/*.app/Info.plist, and this one holds ${found}. `
      + 'It may be an Xcode archive or an app folder that was zipped by hand.',
    );
  }

  /** What the app says about itself. */
  async readInfo(): Promise<Record<string, unknown>> {
    const file = await this.read(`${this.app}/Info.plist`);
    try {
      return parsePlistBuffer(file);
    } catch {
      throw new AppFileError('APP_FILE_BROKEN', 'The app in this file is broken: its Info.plist cannot be read. Download it again.');
    }
  }

  /** How large each file in it says it is. */
  get sizes(): number[] {
    return this.entries.map(({ zipped }) => zipped.uncompressedSize);
  }

  /** One small file. */
  async read(name: string): Promise<Buffer> {
    const entry = this.entries.find((candidate) => candidate.name === name);
    if (!entry) throw broken(`: ${name} is missing`);
    return readAll(this.zip, entry, LONGEST_READ);
  }

  /** Puts the app into a folder, and says where it is. A signed app needs nothing of what lies beside it. */
  async unpack(folder: string): Promise<string> {
    const { app } = this;
    // On these two, names that differ only in capitals are the same file.
    const spell = (name: string) => (process.platform === 'linux' ? name : name.normalize('NFC').toLowerCase());
    const taken = new Map<string, string>();
    /** Whether the folder is new. A second file at the same place is an error. */
    const take = (name: string, isFolder: boolean) => {
      const label = isFolder ? `${name}/` : name;
      const other = taken.get(spell(name));
      if (other === undefined) {
        taken.set(spell(name), label);
        if (taken.size > this.limits.files) throw tooLarge(this.limits);
      } else if (!isFolder || other !== label) {
        throw new AppFileError('APP_FILE_BROKEN', `This app file holds two things that this computer cannot keep apart: ${other} and ${label}.`);
      }
      return other === undefined;
    };
    let left = this.limits.unpackedBytes;
    for (const entry of this.entries) {
      if (!entry.name.startsWith(`${app}/`)) continue;
      const names = entry.name.split('/').filter(Boolean);
      const onDisk = names.map(nameOnDisk);
      for (let depth = 1; depth < names.length + (entry.isFolder ? 1 : 0); depth++) {
        if (take(names.slice(0, depth).join('/'), true)) await fs.mkdir(path.join(folder, ...onDisk.slice(0, depth)));
      }
      if (entry.isFolder) continue;
      take(names.join('/'), false);
      // Signing reads these as a whole.
      const longest = /(?:^|\/)info\.plist$/i.test(entry.name) ? LONGEST_READ : Infinity;
      const content = contentOf(this.zip, entry);
      const limits = this.limits;
      await pipeline(async function* () {
        let size = 0;
        for await (const piece of content) {
          size += piece.length;
          left -= piece.length;
          if (left < 0) throw tooLarge(limits);
          if (size > longest) throw broken(`: ${entry.name} is far too large`);
          yield piece;
        }
      }, createWriteStream(path.join(folder, ...onDisk), { flags: 'wx', mode: (entry.rights || 0o644) | 0o600 }));
    }
    return path.join(folder, ...app.split('/').map(nameOnDisk));
  }
}

/**
 * Writes an app file from a folder that holds Payload. Only these files may run, as on a phone.
 * Without a target it goes through all of it and keeps nothing. Then nothing is made smaller,
 * because that takes most of the time and no file can stop it.
 */
export async function writeAppFile(folder: string, target: string | null, programs: ReadonlySet<string>): Promise<void> {
  const zip = new yazl.ZipFile();
  const output = zip.outputStream as NodeJS.ReadableStream & { destroy(error: Error): void };
  zip.on('error', (error) => output.destroy(error as Error));
  const add = async (from: string, name: string): Promise<void> => {
    zip.addEmptyDirectory(name, { mode: 0o40755 });
    for (const entry of await fs.readdir(from, { withFileTypes: true })) {
      const place = path.join(from, entry.name);
      const inside = `${name}/${nameInApp(entry.name)}`;
      if (entry.isDirectory()) await add(place, inside);
      else zip.addFile(place, inside, { mode: programs.has(place) ? 0o100755 : 0o100644, compress: target !== null });
    }
  };
  const nowhere = () => new Writable({ write: (_piece, _encoding, done) => done() });
  const written = pipeline(output, target === null ? nowhere() : createWriteStream(target, { flags: 'wx' }));
  await Promise.all([written, add(path.join(folder, 'Payload'), 'Payload').then(() => zip.end(), (error: Error) => { output.destroy(error); throw error; })]);
}

/** A large file in pieces that keep the disk busy and the page alive. */
export const readPieces = (file: string, range: { start?: number; end?: number } = {}) => createReadStream(file, { ...range, highWaterMark: 256 * 1024 });
