// Gives the official Node for the Mac a signature of SideLink's own.
//
// The key store of macOS knows a program by its signature. With the one of the
// Node project, everything that runs in the official Node could read SideLink's
// key, also a program hidden in some npm package. With this one only this file can.
//
// macOS asks people again when the signature changes. So it has to come out the
// same on every computer, and codesign makes another one on each macOS. This
// takes over the checksums of the official signature, changes only whose it is,
// and writes it into the same place. Nothing else in the file changes.

const crypto = require('node:crypto');
const fs = require('node:fs');

const IDENTIFIER = 'com.sidelink.node';
const LC_CODE_SIGNATURE = 0x1d;
const SIGNATURE = 0xfade0cc0;
const REQUIREMENTS = 0xfade0c01;
const CERTIFICATES = 0xfade0b01;
/** Which part is what. */
const DIRECTORY_SLOT = 0;
const REQUIREMENTS_SLOT = 2;
const CERTIFICATES_SLOT = 0x10000;
const IS_ADHOC = 0x2;
const HASH = 32;
/** The fixed part of a code directory in version 0x20500. */
const DIRECTORY_HEAD = 96;

function signNode(program) {
  const file = fs.readFileSync(program);
  const place = findSignature(file);
  const parts = readParts(place);
  // Nobody vouches for it and nothing is required of it. That is what makes it ad hoc.
  parts.set(REQUIREMENTS_SLOT, blob(REQUIREMENTS, Buffer.alloc(4)));
  parts.set(CERTIFICATES_SLOT, blob(CERTIFICATES, Buffer.alloc(0)));
  parts.set(DIRECTORY_SLOT, renamed(parts.get(DIRECTORY_SLOT), parts.get(REQUIREMENTS_SLOT)));

  const signature = join(parts);
  if (signature.length > place.length) throw new Error('The new signature does not fit in the place of the old one');
  place.fill(0);
  signature.copy(place);
  fs.writeFileSync(program, file);
}

/** The part of the file that has the signature. */
function findSignature(file) {
  let at = 32;
  for (let left = file.readUInt32LE(16); left > 0; left -= 1) {
    if (file.readUInt32LE(at) === LC_CODE_SIGNATURE) {
      const start = file.readUInt32LE(at + 8);
      return file.subarray(start, start + file.readUInt32LE(at + 12));
    }
    at += file.readUInt32LE(at + 4);
  }
  throw new Error('This Node has no signature');
}

function readParts(place) {
  return new Map(Array.from({ length: place.readUInt32BE(8) }, (_, number) => {
    const start = place.readUInt32BE(16 + number * 8);
    return [place.readUInt32BE(12 + number * 8), Buffer.from(place.subarray(start, start + place.readUInt32BE(start + 4)))];
  }));
}

/** The same code directory under SideLink's name. */
function renamed(directory, requirements) {
  const [version, hashesAt, specials, pages] = [8, 16, 24, 28].map((at) => directory.readUInt32BE(at));
  if (version !== 0x20500 || directory[36] !== HASH) throw new Error('This Node is signed in another way than the ones before');
  const head = Buffer.from(directory.subarray(0, DIRECTORY_HEAD));
  const name = Buffer.from(`${IDENTIFIER}\0`);
  const hashes = Buffer.from(directory.subarray(hashesAt - specials * HASH, hashesAt + pages * HASH));
  // Those before the pages count backwards.
  crypto.createHash('sha256').update(requirements).digest().copy(hashes, (specials - REQUIREMENTS_SLOT) * HASH);
  head.writeUInt32BE(head.length + name.length + hashes.length, 4);
  head.writeUInt32BE(directory.readUInt32BE(12) | IS_ADHOC, 12);
  head.writeUInt32BE(head.length + name.length + specials * HASH, 16);
  head.writeUInt32BE(head.length, 20);
  head.writeUInt32BE(0, 48); // no team
  return Buffer.concat([head, name, hashes]);
}

function blob(kind, content) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(kind, 0);
  head.writeUInt32BE(head.length + content.length, 4);
  return Buffer.concat([head, content]);
}

function join(parts) {
  const slots = [...parts].sort(([left], [right]) => left - right);
  const index = Buffer.alloc(4 + slots.length * 8);
  index.writeUInt32BE(slots.length, 0);
  let start = 8 + index.length;
  slots.forEach(([slot, content], number) => {
    index.writeUInt32BE(slot, 4 + number * 8);
    index.writeUInt32BE(start, 8 + number * 8);
    start += content.length;
  });
  return blob(SIGNATURE, Buffer.concat([index, ...slots.map(([, content]) => content)]));
}

module.exports = { signNode };
