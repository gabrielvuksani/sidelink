// Puts the server, the page and the start file of now into a download from before: newest.cjs <archive>
const fs = require('node:fs'), path = require('node:path');
const { unpack } = require('../npx/lib/unpack.js'), { pack } = require('../scripts/npx/pack.cjs');
const archive = path.resolve(process.argv[2]), folder = `${archive} folder`;
fs.mkdirSync(folder);
unpack(archive, folder).then(() => {
  for (const part of ['server', 'shared', 'client']) { fs.rmSync(path.join(folder, 'dist', part), { recursive: true }); fs.cpSync(path.join('code', part), path.join(folder, 'dist', part), { recursive: true }); }
  fs.copyFileSync('scripts/npx/start.js', path.join(folder, 'start.js'));
  return pack(folder, archive);
}).then(() => { fs.rmSync(folder, { recursive: true }); console.log('packed', fs.statSync(archive).size); });
