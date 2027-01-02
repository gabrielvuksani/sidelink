'use strict';

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const BLOCK = 512;

/**
 * Unpacks a .tar.gz into a folder. scripts/npx/pack.cjs makes these files, so
 * this reads only what that one writes: files, folders and links inside the folder.
 */
async function unpack(archive, folder, onDone = () => {}) {
  const packed = fs.createReadStream(archive);
  const source = packed.pipe(zlib.createGunzip());
  packed.once('error', (error) => source.destroy(error));
  let left = Buffer.alloc(0);
  let file = null;
  let toWrite = 0;
  let toSkip = 0;
  let ended = false;
  let done = 0;
  const links = [];

  const closeFile = () => {
    if (file !== null) fs.closeSync(file);
    file = null;
  };
  try {
    for await (const chunk of source) {
      done += chunk.length;
      onDone(done);
      left = left.length ? Buffer.concat([left, chunk]) : chunk;
      while (left.length > 0) {
        if (toWrite > 0) {
          const part = left.subarray(0, toWrite);
          for (let at = 0; at < part.length;) at += fs.writeSync(file, part, at);
          toWrite -= part.length;
          left = left.subarray(part.length);
          if (toWrite === 0) closeFile();
        } else if (toSkip > 0) {
          const part = Math.min(toSkip, left.length);
          toSkip -= part;
          left = left.subarray(part);
        } else {
          if (left.length < BLOCK) break;
          const header = readHeader(left.subarray(0, BLOCK));
          left = left.subarray(BLOCK);
          if (!header) {
            ended = true;
            continue;
          }
          const target = placeInside(folder, header.name);
          if (header.type === 'folder') {
            fs.mkdirSync(target, { recursive: true });
          } else if (header.type === 'link') {
            if (path.posix.isAbsolute(header.link)) throw wrongName(header.link);
            placeInside(folder, path.posix.join(path.posix.dirname(header.name), header.link));
            fs.symlinkSync(header.link, target);
            links.push(target);
          } else {
            file = fs.openSync(target, 'wx', header.runs ? 0o755 : 0o644);
            toWrite = header.size;
            toSkip = (BLOCK - (header.size % BLOCK)) % BLOCK;
            if (toWrite === 0) closeFile();
          }
        }
      }
    }
  } finally {
    closeFile();
  }
  if (!ended || toWrite > 0) throw new Error('The packed file ends too early');
  // A link to a link can lead somewhere else than its words say.
  const top = fs.realpathSync(folder) + path.sep;
  for (const link of links) {
    if (!fs.existsSync(link) || !fs.realpathSync(link).startsWith(top)) throw wrongName(path.relative(folder, link));
  }
}

function readHeader(block) {
  const text = (from, length) => {
    const field = block.subarray(from, from + length);
    const end = field.indexOf(0);
    return field.toString('utf8', 0, end < 0 ? length : end);
  };
  const number = (from, length) => parseInt(text(from, length), 8);
  if (block.every((byte) => byte === 0)) return null;
  const type = { 0: 'file', 2: 'link', 5: 'folder' }[text(156, 1)];
  if (!type) throw new Error(`The packed file has something else in it: ${text(0, 100)}`);
  const folder = text(345, 155);
  return {
    type,
    name: (folder ? `${folder}/` : '') + text(0, 100),
    link: text(157, 100),
    runs: (number(100, 8) & 0o100) !== 0,
    size: number(124, 12),
  };
}

const wrongName = (name) => new Error(`The packed file has a wrong name in it: ${name}`);

/** Throws for a name that would lead out of the folder. */
function placeInside(folder, name) {
  const parts = name.split('/').filter((part) => part !== '');
  if (path.posix.isAbsolute(name) || parts.length === 0 || parts.some((part) => part === '..' || /[\\:]/.test(part))) {
    throw wrongName(name);
  }
  return path.join(folder, ...parts);
}

module.exports = { BLOCK, unpack };
