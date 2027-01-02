// Packs a folder into the kind of .tar.gz that npx/lib/unpack.js reads. The same
// folder always gives the same file: sorted, without times, owners or extras.

const fs = require('node:fs');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const zlib = require('node:zlib');
const { BLOCK } = require('../../npx/lib/unpack.js');

const TYPES = { file: '0', link: '2', folder: '5' };

function listFolder(folder, prefix = '') {
  return fs.readdirSync(path.join(folder, prefix), { withFileTypes: true })
    .sort((left, right) => (left.name < right.name ? -1 : 1))
    .flatMap((entry) => {
      const name = prefix + entry.name;
      const place = path.join(folder, name);
      if (entry.isSymbolicLink()) return [{ name, type: 'link', link: fs.readlinkSync(place).split(path.sep).join('/'), size: 0 }];
      if (entry.isDirectory()) return [{ name, type: 'folder', size: 0 }, ...listFolder(folder, `${name}/`)];
      const { mode, size } = fs.statSync(place);
      return [{ name, type: 'file', place, size, runs: (mode & 0o100) !== 0 }];
    });
}

function headerOf({ name, type, link = '', size, runs }) {
  const block = Buffer.alloc(BLOCK);
  const cut = name.length > 100 ? name.lastIndexOf('/', 155) : -1;
  const [folder, rest] = cut > 0 ? [name.slice(0, cut), name.slice(cut + 1)] : ['', name];
  // eslint-disable-next-line no-control-regex
  if (rest.length > 100 || link.length > 100 || /[^\x20-\x7e]/.test(name + link)) throw new Error(`This name does not fit into the packed file: ${name}`);
  const octal = (value, length) => `${value.toString(8).padStart(length - 1, '0')}\0`;
  block.write(rest, 0);
  block.write(octal(runs || type !== 'file' ? 0o755 : 0o644, 8), 100);
  block.write(octal(0, 8), 108);
  block.write(octal(0, 8), 116);
  block.write(octal(size, 12), 124);
  block.write(octal(0, 12), 136);
  block.write(' '.repeat(8), 148);
  block.write(TYPES[type], 156);
  block.write(link, 157);
  block.write('ustar\x0000', 257);
  block.write(folder, 345);
  const sum = block.reduce((total, byte) => total + byte, 0);
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return block;
}

async function pack(folder, archive) {
  const entries = listFolder(folder);
  await pipeline(async function* () {
    for (const entry of entries) {
      yield headerOf(entry);
      if (entry.type !== 'file') continue;
      yield* fs.createReadStream(entry.place);
      const rest = entry.size % BLOCK;
      if (rest > 0) yield Buffer.alloc(BLOCK - rest);
    }
    yield Buffer.alloc(BLOCK * 2);
  }, zlib.createGzip({ level: 9 }), fs.createWriteStream(archive));
  return entries;
}

/** The name of a download on the release page. */
const archiveName = (version, system) => `sidelink-npx-${version}-${system}.tar.gz`;

module.exports = { archiveName, pack };
