// ─── Apple's library for machine identities ────────────────────────
// SideLink does not come with it. Each computer fetches it once from Apple's own
// download server: it is inside the installer of iTunes 12.8.3 for Mac, and one
// piece of 3.5 MB is enough. Everything about it is fixed, so a changed file is
// refused and nothing else is ever run.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { freeName } from '../../shared/folder';
import { AppleRuntimeError } from '../utils/errors';
import { getDefaultDataDir, writePrivateFile } from '../utils/paths';
import { fetchPiece, type ApplePiece } from './identity-connection';

/** Where the piece is. https://support.apple.com/kb/DL1977 has the whole file. */
const PIECE: ApplePiece = {
  url: 'https://secure-appldnld.apple.com/itunes12/041-56365-20210413-79A5AC6D-6B0A-46EC-B399-5A381183E3BE/iTunes12.8.3.dmg',
  start: 184_678_769,
  length: 3_471_595,
};
const PIECE_SHA256 = '8a6c068c95036326eb2d2885fa60912ed0f7229d0939ae92934a70a3bb6cf025';
/** scripts/mac_library.py knows this library by the same fingerprint, and only this one. */
const LIBRARY_SHA256 = '2eafc3c79c7f41a8afbfbeaaf23ee5dab5ad5bda55ec8e54dbc0ddf1d20ce630';
const NAME_IN_PIECE = 'System/Library/PrivateFrameworks/CoreADI.framework/Versions/A/CoreADI';
const INTEL_64 = 0x01000007;

const sha256 = (contents: Buffer) => createHash('sha256').update(contents).digest('hex');

/** The library on this computer, fetched first when it is not here yet. */
export async function getMacLibrary(): Promise<string> {
  const file = path.join(getDefaultDataDir(), 'apple-library-itunes-12.8.3');
  const isWhole = () => fs.existsSync(file) && sha256(fs.readFileSync(file)) === LIBRARY_SHA256;
  try {
    if (isWhole()) return file;
  } catch (error) {
    throw new AppleRuntimeError(`SideLink cannot read a part from Apple that it needs (${(error as NodeJS.ErrnoException).code}): ${file}`, 'Make sure that you may open this file, or rename it. Then try again.');
  }
  try {
    const piece = await fetchPiece(PIECE);
    if (sha256(piece) !== PIECE_SHA256) throw new Error('it is not the file SideLink knows');
    const library = takeLibraryOut(piece);
    if (sha256(library) !== LIBRARY_SHA256) throw new Error('it is not the library SideLink knows');
    // A damaged one, or one from somebody else, only gets another name.
    if (fs.existsSync(file) && !isWhole()) fs.renameSync(file, freeName((at) => `${file}.damaged-${at}`));
    writePrivateFile(file, library);
    return file;
  } catch (error) {
    throw new AppleRuntimeError(`SideLink could not get a part it needs from Apple: ${(error as Error).message}`, 'Check the internet connection and try again.');
  }
}

/** The piece is a packed archive (cpio), and the library in it has one half for each kind of processor. */
export function takeLibraryOut(piece: Buffer): Buffer {
  const both = findInArchive(gunzipSync(piece), NAME_IN_PIECE);
  for (let entry = 8; entry < 8 + both.readUInt32BE(4) * 20; entry += 20) {
    const start = both.readUInt32BE(entry + 8);
    if (both.readUInt32BE(entry) === INTEL_64) return both.subarray(start, start + both.readUInt32BE(entry + 12));
  }
  throw new Error('the library has no part for Intel');
}

/** Each file has a head of 76 octal digits, then its name and its contents. */
function findInArchive(archive: Buffer, wanted: string): Buffer {
  const octal = (from: number, to: number) => Number.parseInt(archive.toString('latin1', from, to), 8);
  for (let at = 0; archive.toString('latin1', at, at + 6) === '070707';) {
    const contents = at + 76 + octal(at + 59, at + 65);
    const size = octal(at + 65, at + 76);
    // The name ends with a zero.
    if (archive.toString('utf8', at + 76, contents - 1).replace(/^\.\//, '') === wanted && size > 0) return archive.subarray(contents, contents + size);
    at = contents + size;
  }
  throw new Error('the library is not in the file');
}
