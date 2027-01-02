// Apple's library comes from Apple, once, and only exactly the one SideLink knows.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const fetchPiece = vi.hoisted(() => vi.fn());
const known = vi.hoisted(() => ({ prints: [] as string[] }));
vi.mock('../src/server/apple/identity-connection', () => ({ fetchPiece }));
// The real fingerprints fit only Apple's files. Here the made-up ones count as those two.
vi.mock('node:crypto', async (original) => {
  const real = await original<typeof import('node:crypto')>();
  return { ...real, createHash: (kind: string) => {
    const hash = real.createHash(kind);
    const digest = hash.digest.bind(hash);
    return Object.assign(hash, { digest: (form: 'hex') => { const print = digest(form); return [PIECE, LIBRARY][known.prints.indexOf(print)] ?? print; } });
  } };
});
const PIECE = '8a6c068c95036326eb2d2885fa60912ed0f7229d0939ae92934a70a3bb6cf025';
const LIBRARY = '2eafc3c79c7f41a8afbfbeaaf23ee5dab5ad5bda55ec8e54dbc0ddf1d20ce630';

const NAME = './System/Library/PrivateFrameworks/CoreADI.framework/Versions/A/CoreADI';
const file = (name: string, contents: Buffer) => {
  const octal = (value: number, digits: number) => value.toString(8).padStart(digits, '0');
  return Buffer.concat([Buffer.from(`070707${'0'.repeat(53)}${octal(name.length + 1, 6)}${octal(contents.length, 11)}${name}\0`), contents]);
};
/** One library for two kinds of processor, the way Apple packs them. */
const both = (parts: Array<[number, string]>) => {
  const head = Buffer.alloc(8 + parts.length * 20);
  head.writeUInt32BE(0xcafebabe, 0);
  head.writeUInt32BE(parts.length, 4);
  let at = head.length;
  parts.forEach(([kind, contents], index) => {
    [kind, 3, at, contents.length, 12].forEach((value, field) => head.writeUInt32BE(value, 8 + index * 20 + field * 4));
    at += contents.length;
  });
  return Buffer.concat([head, ...parts.map(([, contents]) => Buffer.from(contents))]);
};
const piece = (...files: Buffer[]) => gzipSync(Buffer.concat([...files, file('TRAILER!!!', Buffer.alloc(0))]));
const GOOD = piece(file('./System', Buffer.alloc(0)), file('./other', Buffer.from('other')), file(NAME, both([[7, 'old half'], [0x01000007, 'the library']])));

let folder: string;
const sha = async (contents: Buffer | string) => (await vi.importActual<typeof import('node:crypto')>('node:crypto')).createHash('sha256').update(contents).digest('hex');
beforeEach(async () => {
  vi.resetModules();
  fetchPiece.mockReset().mockResolvedValue(GOOD);
  known.prints = [await sha(GOOD), await sha('the library')];
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-library-'));
  vi.stubEnv('SIDELINK_DATA_DIR', folder);
});
afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(folder, { recursive: true, force: true }); });
const get = async () => (await import('../src/server/apple/mac-library')).getMacLibrary();

it('is fetched once and then used from this computer', async () => {
  const library = await get();
  expect(path.dirname(library)).toBe(folder);
  expect(fs.readFileSync(library, 'utf8')).toBe('the library');
  expect(await get()).toBe(library);
  expect(fetchPiece).toHaveBeenCalledExactlyOnceWith({
    url: expect.stringMatching(/^https:\/\/secure-appldnld\.apple\.com\/.*iTunes12\.8\.3\.dmg$/), start: 184_678_769, length: 3_471_595,
  });
  if (process.platform !== 'win32') expect(fs.statSync(library).mode & 0o777).toBe(0o600);
});

it('is fetched again when somebody changed it', async () => {
  fs.writeFileSync(await get(), 'something else');
  expect(fs.readFileSync(await get(), 'utf8')).toBe('the library');
  expect(fetchPiece).toHaveBeenCalledTimes(2);
  // The other one keeps what is in it.
  const [name, kept, ...more] = fs.readdirSync(folder).sort();
  expect([name, kept, more]).toEqual(['apple-library-itunes-12.8.3', expect.stringMatching(/^apple-library-itunes-12\.8\.3\.damaged-\d+$/), []]);
  expect(fs.readFileSync(path.join(folder, kept!), 'utf8')).toBe('something else');
});

it('that is damaged takes no name that another damaged one has', async () => {
  const file = await get();
  fs.writeFileSync(file, 'something else');
  vi.useFakeTimers({ toFake: ['Date'], now: 946684800000 });
  try {
    fs.writeFileSync(`${file}.damaged-946684800000`, 'the first one');
    await get();
  } finally {
    vi.useRealTimers();
  }
  expect(fs.readdirSync(folder).sort().slice(1).map((name) => fs.readFileSync(path.join(folder, name), 'utf8'))).toEqual(['the first one', 'something else']);
});

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('that SideLink may not read stops with a sentence that says which file it is', async () => {
  const file = await get();
  fs.chmodSync(file, 0);
  await expect(get()).rejects.toMatchObject({ name: 'AppleRuntimeError', message: `SideLink cannot read a part from Apple that it needs (EACCES): ${file}`, action: expect.stringContaining('rename it') });
  expect(fetchPiece).toHaveBeenCalledTimes(1);
});

it('stays under its name when two ask for it at once', async () => {
  await Promise.all([get(), get()]);
  expect(fs.readdirSync(folder)).toEqual(['apple-library-itunes-12.8.3']);
});

it.each([
  ['another file', async () => { fetchPiece.mockResolvedValue(piece(file(NAME, both([[0x01000007, 'the library']])))); }, 'it is not the file SideLink knows'],
  ['another library in the right file', async () => { known.prints[1] = 'x'; }, 'it is not the library SideLink knows'],
  ['a file without it', async () => { const without = piece(); fetchPiece.mockResolvedValue(without); known.prints[0] = await sha(without); }, 'the library is not in the file'],
  ['only the old half', async () => { const old = piece(file(NAME, both([[7, 'old half']]))); fetchPiece.mockResolvedValue(old); known.prints[0] = await sha(old); }, 'the library has no part for Intel'],
  ['no answer', async () => { fetchPiece.mockRejectedValue(new Error('secure-appldnld.apple.com could not be reached (ENOTFOUND)')); }, 'secure-appldnld.apple.com could not be reached (ENOTFOUND)'],
])('is not kept when Apple sends %s', async (_name, change, words) => {
  await change();
  await expect(get()).rejects.toThrow(`SideLink could not get a part it needs from Apple: ${words}`);
  expect(fs.readdirSync(folder)).toEqual([]);
});
