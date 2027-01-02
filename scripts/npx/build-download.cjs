#!/usr/bin/env node

// Builds the one file that `npx sidelink` brings to a computer like this one:
// Node, the server, the page, the packages the server needs, the Python programs
// and the phone app. It needs, as the release makes them (.github/workflows/release.yml):
//   npm run build, python python-bundle/build.py --onedir, and npm rebuild better-sqlite3 keytar
//   helper/SidelinkHelper.ipa and its receipt helper/SidelinkHelper.provenance.json, built from these same
//     sources: npm run helper:artifact on a Mac, or both files from the workflow run of this commit
//   on Linux the glibc of systems.json, which is the one of Ubuntu 24.04

const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const { builtinModules } = require('node:module');
const path = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');
const { verifyHelperProvenance } = require('../write-helper-provenance.cjs');
const { NODE } = require('../../npx/lib/install.js');
const { archiveName, pack } = require('./pack.cjs');
const { signNode } = require('./sign-node.cjs');
const { nodeVersion, systems } = require('./systems.json');

const ROOT = path.resolve(__dirname, '..', '..');
const { version } = require('../../package.json');
const SYSTEM = `${process.platform}-${process.arch}`;
const OUTPUT = path.join(ROOT, 'dist', 'npx');
/** Only there to get or build a native part when the package is installed. */
const ONLY_TO_INSTALL = new Set(['prebuild-install', 'node-addon-api']);
/** Windows stops at 260 letters, and the data folder of a person with a long name takes 80 of them. */
const LONGEST_NAME = 180;

/** Tries again, because one bad moment of the network would stop a whole release. */
async function getFile(address, tries = 4) {
  try {
    const answer = await fetch(address);
    if (!answer.ok) throw new Error(`${address} answered ${answer.status}`);
    return Buffer.from(await answer.arrayBuffer());
  } catch (error) {
    if (tries === 1) throw error;
    console.log(`Trying again: ${error.cause?.message ?? error.message}`);
    await wait(10_000);
    return getFile(address, tries - 1);
  }
}

async function addNode(folder) {
  const { node, sha256 } = systems[SYSTEM];
  const name = `node-v${nodeVersion}-${node}`;
  const content = await getFile(`https://nodejs.org/dist/v${nodeVersion}/${name}`);
  const sum = crypto.createHash('sha256').update(content).digest('hex');
  if (sum !== sha256) throw new Error(`${name} is not the file in systems.json: ${sum}`);

  const work = path.join(OUTPUT, 'node');
  fs.rmSync(work, { recursive: true, force: true });
  fs.mkdirSync(work, { recursive: true });
  fs.writeFileSync(path.join(work, name), content);
  const inside = name.replace(/\.(tar\.gz|zip)$/, '');
  const program = process.platform === 'win32' ? 'node.exe' : 'bin/node';
  // The tar of Windows also reads zip files. Git brings another one, which does not.
  const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar';
  execFileSync(tar, ['-xf', name, `${inside}/${program}`, `${inside}/LICENSE`], { cwd: work });
  fs.copyFileSync(path.join(work, inside, program), path.join(folder, NODE));
  if (process.platform === 'darwin') {
    signNode(path.join(folder, NODE));
    execFileSync('codesign', ['--verify', '--strict', path.join(folder, NODE)], { stdio: 'inherit' });
  }
  fs.copyFileSync(path.join(work, inside, 'LICENSE'), path.join(folder, 'node-LICENSE.txt'));
  fs.rmSync(work, { recursive: true, force: true });
}

function addServer(folder) {
  for (const part of ['server', 'shared', 'client']) fs.cpSync(path.join(ROOT, 'dist', part), path.join(folder, 'dist', part), { recursive: true });
  for (const name of ['LICENSE', 'NOTICE']) fs.copyFileSync(path.join(ROOT, name), path.join(folder, name));
  fs.copyFileSync(path.join(__dirname, 'start.js'), path.join(folder, 'start.js'));
  fs.writeFileSync(path.join(folder, 'package.json'), `${JSON.stringify({ name: 'sidelink', version, private: true }, null, 2)}\n`);
}

/** What the compiled server asks for, and what those packages ask for. */
function addPackages(folder) {
  const wanted = importedPackages(path.join(ROOT, 'dist', 'server')).map((name) => [name, ROOT]);
  const places = new Set();
  while (wanted.length > 0) {
    const [name, from] = wanted.pop();
    const place = findPackage(name, from);
    if (places.has(place)) continue;
    places.add(place);
    const { dependencies = {} } = JSON.parse(fs.readFileSync(path.join(place, 'package.json'), 'utf8'));
    wanted.push(...Object.keys(dependencies).filter((needed) => !ONLY_TO_INSTALL.has(needed)).map((needed) => [needed, place]));
  }
  for (const place of places) {
    if (/electron/i.test(place.slice(ROOT.length))) throw new Error(`Nothing of Electron belongs in here: ${place}`);
    const isNative = fs.existsSync(path.join(place, 'binding.gyp'));
    fs.cpSync(place, path.join(folder, path.relative(ROOT, place)), {
      recursive: true,
      dereference: true,
      filter: (file) => {
        const name = path.relative(place, file).split(path.sep).join('/');
        if (name === '') return true;
        if (/(^|\/)node_modules$|\.d\.[cm]?ts$|\.map$/.test(name)) return false;
        return !isNative || /^(package\.json|licen[cs]e.*|lib(\/.*)?|build|build\/Release|build\/Release\/[^/]+\.node)$/i.test(name);
      },
    });
  }
  return [...places].map((place) => path.relative(ROOT, place));
}

function importedPackages(folder) {
  const names = new Set();
  for (const file of fs.readdirSync(folder, { recursive: true }).filter((name) => name.endsWith('.js'))) {
    const code = fs.readFileSync(path.join(folder, file), 'utf8').replace(/^\s*(\/\/|\*).*$/gm, '');
    for (const [, name] of code.matchAll(/\brequire\(["']([^."'][^"']*)["']\)/g)) {
      if (!name.startsWith('node:') && !builtinModules.includes(name)) names.add(name.split('/').slice(0, name.startsWith('@') ? 2 : 1).join('/'));
    }
  }
  return [...names];
}

function findPackage(name, from) {
  for (let folder = from; ; folder = path.dirname(folder)) {
    const place = path.join(folder, 'node_modules', name);
    if (fs.existsSync(path.join(place, 'package.json'))) return place;
    if (folder === ROOT) throw new Error(`The server needs ${name}, and it is not installed`);
  }
}

/** build.py leaves each program that programs.py names, with its licences, and nothing else. */
function addPythonPrograms(folder) {
  const built = path.join(ROOT, 'python-bundle', 'dist', SYSTEM);
  const names = fs.readdirSync(built).filter((name) => name.endsWith('-LICENSES.txt')).map((name) => name.replace(/-LICENSES\.txt$/, ''));
  if (names.length === 0) throw new Error(`There are no Python programs in ${built}`);
  for (const name of names) {
    if (!fs.statSync(path.join(built, name)).isDirectory()) throw new Error(`${name} is one file. Build it with --onedir, so that it does not unpack itself elsewhere.`);
    fs.cpSync(path.join(built, name), path.join(folder, 'python', name), { recursive: true, verbatimSymlinks: true });
    fs.copyFileSync(path.join(built, `${name}-LICENSES.txt`), path.join(folder, 'python', `${name}-LICENSES.txt`));
  }
  return names;
}

function addPhoneApp(folder) {
  const app = path.join(ROOT, 'helper', 'SidelinkHelper.ipa');
  if (!verifyHelperProvenance(ROOT, app)) throw new Error('helper/SidelinkHelper.ipa was not built from these sources');
  fs.mkdirSync(path.join(folder, 'helper'));
  fs.copyFileSync(app, path.join(folder, 'helper', 'SidelinkHelper.ipa'));
}

async function main() {
  if (!systems[SYSTEM]) throw new Error(`There is no download for ${SYSTEM}`);
  const { glibc } = systems[SYSTEM];
  if (glibc && process.report.getReport().header.glibcVersionRuntime !== glibc) {
    throw new Error(`The starter tells people that they need glibc ${glibc}. Build this on a Linux with exactly that one, or change systems.json.`);
  }
  const folder = path.join(OUTPUT, SYSTEM);
  fs.rmSync(folder, { recursive: true, force: true });
  fs.mkdirSync(folder, { recursive: true });
  await addNode(folder);
  addServer(folder);
  const packages = addPackages(folder);
  const programs = addPythonPrograms(folder);
  addPhoneApp(folder);

  const archive = path.join(OUTPUT, archiveName(version, SYSTEM));
  const entries = await pack(folder, archive);
  const longest = entries.map(({ name }) => name).sort((left, right) => right.length - left.length)[0];
  if (longest.length > LONGEST_NAME) throw new Error(`This name is too long for Windows: ${longest}`);
  const megabytes = (bytes) => `${Math.round(bytes / 1_000_000)} MB`;
  console.log(`Packages: ${packages.length}. Python programs: ${programs.join(', ')}. Longest name: ${longest.length}`);
  console.log(`${path.relative(ROOT, archive)}: ${megabytes(fs.statSync(archive).size)}, unpacked ${megabytes(entries.reduce((total, { size }) => total + size, 0))}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
