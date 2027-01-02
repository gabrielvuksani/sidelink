#!/usr/bin/env node

// Makes the npm package of `npx sidelink` once the release exists:
//
//   node scripts/npx/pack-starter.cjs <folder with the four sidelink-npx files>
//
// It writes the checksum of each file into the package, gets what is public to
// check that it is the same, and leaves dist/npx/sidelink-<version>.tgz to publish.
// With --from <address> the files are expected there, and nothing is asked.

const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { archiveName } = require('./pack.cjs');
const { systems } = require('./systems.json');

const ROOT = path.resolve(__dirname, '..', '..');
const { version } = require('../../package.json');
const RELEASE = `https://github.com/gabrielvuksani/sidelink/releases/download/v${version}`;

/** What npx/lib needs to know about a file before it is there. All of it comes from the file itself. */
function describe(archive, system, from) {
  const content = fs.readFileSync(archive);
  return {
    url: `${from}/${path.basename(archive)}`,
    size: content.length,
    // The last four bytes of a .gz file say how much comes out of it.
    unpackedSize: content.readUInt32LE(content.length - 4),
    sha256: crypto.createHash('sha256').update(content).digest('hex'),
    ...(systems[system].glibc ? { glibc: systems[system].glibc } : {}),
  };
}

/** Puts the package together in a folder. */
function makeStarter(folder, files) {
  fs.rmSync(folder, { recursive: true, force: true });
  // Not cpSync: on Windows, Node 22 writes to a wrong place when the folder has letters like é in its name.
  const source = path.join(ROOT, 'npx');
  for (const entry of fs.readdirSync(source, { recursive: true, withFileTypes: true }).filter((found) => found.isFile())) {
    const target = path.join(folder, path.relative(source, entry.parentPath), entry.name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(entry.parentPath, entry.name), target);
  }
  fs.copyFileSync(path.join(ROOT, 'LICENSE'), path.join(folder, 'LICENSE'));
  const about = JSON.parse(fs.readFileSync(path.join(folder, 'package.json'), 'utf8'));
  // Only this copy may be published.
  delete about.private;
  fs.writeFileSync(path.join(folder, 'package.json'), `${JSON.stringify({ ...about, version }, null, 2)}\n`);
  fs.writeFileSync(path.join(folder, 'downloads.json'), `${JSON.stringify({ version, files }, null, 2)}\n`);
}

async function checkRelease(files) {
  for (const { url, sha256 } of Object.values(files)) {
    const answer = await fetch(url);
    if (!answer.ok) throw new Error(`The release does not have this file: ${url} (${answer.status})`);
    const sum = crypto.createHash('sha256');
    for await (const part of answer.body) sum.update(part);
    if (sum.digest('hex') !== sha256) throw new Error(`The release has another file than this one: ${url}`);
  }
}

async function main([folder, ...options]) {
  if (!folder) throw new Error('Say in which folder the sidelink-npx files are');
  const from = options[0] === '--from' ? options[1] : null;
  const files = Object.fromEntries(Object.keys(systems).map((system) => [
    system, describe(path.join(folder, archiveName(version, system)), system, from ?? RELEASE),
  ]));
  if (!from) await checkRelease(files);
  const output = path.join(ROOT, 'dist', 'npx');
  const starter = path.join(output, 'starter');
  makeStarter(starter, files);
  // npm is a script on Windows, and only a shell runs those.
  execFileSync('npm', ['pack', './starter'], { cwd: output, stdio: 'inherit', shell: process.platform === 'win32' });
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

module.exports = { checkRelease, describe, makeStarter };
