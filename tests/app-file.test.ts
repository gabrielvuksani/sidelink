// An app file comes from a stranger. What SideLink takes from one, and what it refuses.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { APP_FILE_LIMITS, withAppFile, writeAppFile } from '../src/server/utils/app-file';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-app-file-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

/** Writes an archive. `change` can then break it. */
function archive(files: Record<string, Buffer | string>, change: (zip: AdmZip) => void = () => {}, bytes: (data: Buffer) => Buffer = (data) => data): string {
  const zip = new AdmZip();
  for (const [name, content] of Object.entries(files)) zip.addFile(name, Buffer.from(content));
  change(zip);
  const file = path.join(dir, 'made.ipa');
  fs.writeFileSync(file, bytes(zip.toBuffer()));
  return file;
}
const replaceAll = (data: Buffer, from: string, to: string) => Buffer.from(data.toString('latin1').replaceAll(from, to), 'latin1');
/** The place of the first entry in the list at the end of the archive, which is what programs go by. */
const listed = (data: Buffer) => data.indexOf(Buffer.from('504b0102', 'hex'));
const linksTo = (...names: string[]) => (zip: AdmZip) => { for (const name of names) zip.getEntry(name)!.header.attr = (0o120777 << 16) >>> 0; };
const unpack = (file: string, limits = APP_FILE_LIMITS) => withAppFile(file, (app) => app.unpack(path.join(dir, 'out')), limits);
const unpacked = () => fs.readdirSync(path.join(dir, 'out'), { recursive: true, encoding: 'utf8' }).map((name) => name.split(path.sep).join('/')).sort();

beforeEach(() => { fs.mkdirSync(path.join(dir, 'out')); });

describe('unpacking an app file', () => {
  it('takes only what lies in Payload, and reads names as UTF-8 also when the archive does not say so', async () => {
    const file = archive({ 'payload/A.app/Grüße.txt': 'hello', 'Symbols/x': 'x', '__MACOSX/._A.app': 'x' }, undefined, (data) => {
      // The mark that says "these names are UTF-8". Many app files lack it.
      for (let at = listed(data); at >= 0; at = data.indexOf(Buffer.from('504b0102', 'hex'), at + 4)) data.writeUInt16LE(data.readUInt16LE(at + 8) & ~0x800, at + 8);
      return data;
    });
    await unpack(file);
    expect(unpacked()).toEqual(['Payload', 'Payload/A.app', 'Payload/A.app/Grüße.txt']);
    expect(fs.readFileSync(path.join(dir, 'out', 'Payload', 'A.app', 'Grüße.txt'), 'utf8')).toBe('hello');
  });

  it('reads names that a program on Windows wrote in the old DOS alphabet', async () => {
    const file = archive({ 'Payload/A.app/Gr__e.txt': 'hello' }, undefined, (data) => {
      const changed = replaceAll(data, 'Gr__e', 'Gr\u0081\u00e1e');
      changed.writeUInt16LE(changed.readUInt16LE(listed(changed) + 8) & ~0x800, listed(changed) + 8);
      return changed;
    });
    await unpack(file);
    expect(unpacked()).toContain('Payload/A.app/Grüße.txt');
  });

  it('stops at an app that is too large, before anything is unpacked', async () => {
    const file = archive({ 'Payload/A.app/film': Buffer.alloc(2_000_000), 'Payload/A.app/other': Buffer.alloc(2_000_000) });
    expect(fs.statSync(file).size).toBeLessThan(10_000);
    await expect(unpack(file, { unpackedBytes: 3_000_000, files: 10 })).rejects.toMatchObject({ code: 'APP_FILE_TOO_LARGE', message: expect.stringContaining('This app is too large.') });
    expect(unpacked()).toEqual([]);
  });

  it('stops while unpacking when the archive lied about a size', async () => {
    const file = archive({ 'Payload/A.app/film': Buffer.alloc(20_000_000) }, undefined, (data) => { data.writeUInt32LE(5, listed(data) + 24); return data; });
    await expect(unpack(file, { unpackedBytes: 1_000_000, files: 10 })).rejects.toMatchObject({ code: 'APP_FILE_TOO_LARGE' });
    expect(fs.statSync(path.join(dir, 'out', 'Payload', 'A.app', 'film')).size).toBeLessThanOrEqual(1_000_000);
  });

  it('stops at an app with too many files, and says both limits', async () => {
    const files = Object.fromEntries(Array.from({ length: 11 }, (_, index) => [`Payload/A.app/${index}`, 'x']));
    await expect(unpack(archive(files), { ...APP_FILE_LIMITS, files: 10 })).rejects.toThrow('This app is too large. SideLink takes apps up to 4 GB when unpacked, with up to 10 files.');
  });

  it('counts the folders too, also those the archive does not list', async () => {
    const files = Object.fromEntries(Array.from({ length: 6 }, (_, index) => [`Payload/A.app/${index}/file`, 'x']));
    await expect(unpack(archive(files), { ...APP_FILE_LIMITS, files: 10 })).rejects.toMatchObject({ code: 'APP_FILE_TOO_LARGE' });
  });

  it.each<[string, () => string, string]>([
    ['has an Info.plist no app has', () => archive({ 'Payload/A.app/PlugIns/B.appex/Info.plist': Buffer.alloc(17 << 20) }), 'Payload/A.app/PlugIns/B.appex/Info.plist is far too large'],
    ['is cut off', () => archive({ 'Payload/A.app/a': crypto.randomBytes(5000) }, undefined, (data) => data.subarray(0, 3000)), 'it does not open as a zip archive'],
    ['has a damaged file', () => archive({ 'Payload/A.app/a': crypto.randomBytes(5000) }, (zip) => { zip.getEntries()[0].header.method = 0; }, (data) => { data[2000] ^= 1; return data; }), ': Payload/A.app/a is damaged'],
    ['has a file that does not unpack', () => archive({ 'Payload/A.app/a': 'x'.repeat(5000) }, undefined, (data) => { data.fill(0xff, 50, 60); return data; }), ': Payload/A.app/a cannot be read'],
    ['holds a file twice', () => archive({ 'Payload/A.app/a1': 'one', 'Payload/A.app/a2': 'two' }, undefined, (data) => replaceAll(data, 'app/a2', 'app/a1')), 'cannot keep apart: Payload/A.app/a1 and Payload/A.app/a1'],
    ['holds a file and a folder of one name', () => archive({ 'Payload/A.app/a': 'one', 'Payload/A.app/b/c': 'two' }, undefined, (data) => replaceAll(data, 'app/b/c', 'app/a/c')), 'cannot keep apart: Payload/A.app/a and Payload/A.app/a/'],
    ['holds a link that leads out of it', () => archive({ 'Payload/A.app/a': '/etc/passwd' }, linksTo('Payload/A.app/a')), 'Payload/A.app/a in it is a link that leads out of the app'],
    ['holds a link that climbs out of it', () => archive({ 'Payload/A.app/a': '../../../../etc/passwd' }, linksTo('Payload/A.app/a')), 'Payload/A.app/a in it is a link that leads out of the app'],
    ['holds a link to a folder', () => archive({ 'Payload/A.app/a': 'Folder', 'Payload/A.app/Folder/b': 'x' }, linksTo('Payload/A.app/a')), 'Payload/A.app/a in it is a link to a whole folder'],
    ['says its names are UTF-8, and they are not', () => archive({ 'Payload/A.app/abc': 'x' }, undefined, (data) => { const changed = replaceAll(data, 'app/abc', 'app/a\u00ffc'); changed.writeUInt16LE(changed.readUInt16LE(listed(changed) + 8) | 0x800, listed(changed) + 8); return changed; }), 'a name in it cannot be read'],
  ])('stops at one that %s', async (_what, make, words) => {
    await expect(unpack(make())).rejects.toMatchObject({ code: 'APP_FILE_BROKEN', message: expect.stringContaining(words) });
  });

  it.each(['../../escape', 'Payload/../../../escape', '/tmp/escape-now', 'C:\\escape-now', 'Payload/A.app/..\\..\\..\\escape'])('never writes outside its folder: %s', async (name) => {
    const stand = 'Payload/A.app/'.padEnd(name.length, 'x').slice(0, name.length);
    const file = archive({ [stand]: 'x' }, undefined, (data) => replaceAll(data, stand, name));
    await expect(unpack(file)).rejects.toMatchObject({ code: 'APP_FILE_BROKEN', message: expect.stringContaining('unsafe name') });
    expect(unpacked()).toEqual([]);
  });

  it('makes a copy of the file a link leads to, also over another link, and leaves out one that leads nowhere', async () => {
    const lib = 'Payload/A.app/Frameworks';
    const file = archive({
      [`${lib}/lib.12.dylib`]: 'the library', [`${lib}/lib.dylib`]: 'lib.12.dylib', 'Payload/A.app/lib': './Frameworks/lib.dylib',
      'Payload/A.app/nowhere': 'gone', 'Payload/A.app/round': 'about', 'Payload/A.app/about': 'round',
    }, linksTo(`${lib}/lib.dylib`, 'Payload/A.app/lib', 'Payload/A.app/nowhere', 'Payload/A.app/round', 'Payload/A.app/about'));
    await unpack(file);
    expect(unpacked()).toEqual(['Payload', 'Payload/A.app', lib, `${lib}/lib.12.dylib`, `${lib}/lib.dylib`, 'Payload/A.app/lib']);
    for (const name of ['Frameworks/lib.dylib', 'lib']) {
      expect(fs.lstatSync(path.join(dir, 'out', 'Payload', 'A.app', name)).isFile()).toBe(true);
      expect(fs.readFileSync(path.join(dir, 'out', 'Payload', 'A.app', name), 'utf8')).toBe('the library');
    }
  });

  it('counts what links add', async () => {
    const files = Object.fromEntries([['film', Buffer.alloc(1_000_000)], ...Array.from({ length: 5 }, (_, index) => [`copy-${index}`, 'film'])].map(([name, content]) => [`Payload/A.app/${name}`, content]));
    const file = archive(files, linksTo(...Object.keys(files).slice(1)));
    await expect(unpack(file, { unpackedBytes: 5_000_000, files: 100 })).rejects.toMatchObject({ code: 'APP_FILE_TOO_LARGE' });
  });

  it('keeps names that differ only in capitals apart, or stops where the disk cannot', async () => {
    const work = unpack(archive({ 'Payload/A.app/Icon.png': 'one', 'Payload/A.app/icon.png': 'two' }));
    if (process.platform === 'linux') {
      await work;
      expect(unpacked()).toEqual(expect.arrayContaining(['Payload/A.app/Icon.png', 'Payload/A.app/icon.png']));
    } else {
      await expect(work).rejects.toThrow('This app file holds two things that this computer cannot keep apart: Payload/A.app/Icon.png and Payload/A.app/icon.png.');
    }
  });

  it('keeps names that Windows does not take, and gives them back', async () => {
    // Real apps have such names: a jailbreak tool holds packages with a colon.
    const names = ['key_1:0.deb', 'what?', 'a<b>c|d*"', 'end.', 'end ', 'aux.png', 'NUL', 'com1.x', 'folder:/con', 'auxiliary.png', 'con-tent'].map((name) => `Payload/A.app/${name}`);
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    try {
      await unpack(archive(Object.fromEntries(names.map((name) => [name, `in ${name}`]))));
      for (const name of unpacked()) expect(name).not.toMatch(/[<>:"|?*]|[. ](?:\/|$)|(?:^|\/)(?:con|prn|aux|nul|com\d|lpt\d)(?:[./]|$)/i);
      const file = path.join(dir, 'again.ipa');
      await writeAppFile(path.join(dir, 'out'), file, new Set());
      const again = new AdmZip(file);
      for (const name of names) expect(again.getEntry(name)?.getData().toString(), name).toBe(`in ${name}`);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('reads one file, but not one that is far too large for what it is', async () => {
    const file = archive({ 'Payload/A.app/Info.plist': 'small', 'Payload/A.app/bomb': Buffer.alloc(17 << 20) });
    await withAppFile(file, async (app) => {
      expect([...app.files].sort()).toEqual(['Payload/A.app/Info.plist', 'Payload/A.app/bomb']);
      expect((await app.read('Payload/A.app/Info.plist')).toString()).toBe('small');
      await expect(app.read('Payload/A.app/bomb')).rejects.toThrow('Payload/A.app/bomb is far too large');
    });
  });
});

describe('writing an app file', () => {
  it('keeps every byte and every folder, says which files may run, and needs little memory for a large app', async () => {
    const app = path.join(dir, 'in', 'Payload', 'A.app');
    fs.mkdirSync(path.join(app, 'empty'), { recursive: true });
    const film = crypto.randomBytes(48 << 20);
    const checksum = (data: Buffer) => crypto.createHash('sha256').update(data).digest('hex');
    fs.writeFileSync(path.join(app, 'film'), film);
    fs.writeFileSync(path.join(app, 'A'), 'program');
    const expected = checksum(film);

    const before = process.memoryUsage().arrayBuffers;
    let most = 0;
    let turns = 0;
    const watch = setInterval(() => { turns++; most = Math.max(most, process.memoryUsage().arrayBuffers - before); }, 5);
    const file = path.join(dir, 'written.ipa');
    await writeAppFile(path.join(dir, 'in'), file, new Set([path.join(app, 'A')]));
    await unpack(file);
    clearInterval(watch);

    expect(unpacked()).toEqual(['Payload', 'Payload/A.app', 'Payload/A.app/A', 'Payload/A.app/empty', 'Payload/A.app/film']);
    expect(checksum(fs.readFileSync(path.join(dir, 'out', 'Payload', 'A.app', 'film')))).toBe(expected);
    const rights = Object.fromEntries(new AdmZip(file).getEntries().map((entry) => [entry.entryName, (entry.header.attr >>> 16).toString(8)]));
    expect(rights).toMatchObject({ 'Payload/A.app/A': '100755', 'Payload/A.app/film': '100644', 'Payload/A.app/empty/': '40755' });
    // The film is never held as a whole, not even once.
    expect(most).toBeLessThan(film.length);
    // And others got their turn all the while.
    expect(turns).toBeGreaterThan(20);
  });

  it('stops when a file cannot be read, and leaves nothing half done unsaid', async () => {
    await expect(writeAppFile(path.join(dir, 'nothing'), path.join(dir, 'x.ipa'), new Set())).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
