// The same download with another version in it, and another Node when given: next.cjs <archive> <version> <new archive> [node]
const fs = require('node:fs');
const path = require('node:path');
const { unpack } = require('../npx/lib/unpack.js');
const { pack } = require('../scripts/npx/pack.cjs');
const [archive, version, target, node] = process.argv.slice(2);
const folder = `${target} folder`;
fs.mkdirSync(folder);
unpack(archive, folder).then(() => {
  const about = path.join(folder, 'package.json');
  fs.writeFileSync(about, JSON.stringify({ ...JSON.parse(fs.readFileSync(about, 'utf8')), version }));
  if (node) fs.copyFileSync(node, path.join(folder, require('../npx/lib/install.js').NODE));
  return pack(folder, target);
}).then(() => fs.rmSync(folder, { recursive: true }));
