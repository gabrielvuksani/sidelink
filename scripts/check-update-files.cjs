#!/usr/bin/env node
// Each finished app looks for a new version by itself. This goes through what it asks for,
// on each system, and stops a release that lacks any of it. The names come from the updater
// that is inside the apps, so they cannot differ from what it really asks for.
// Usage: check-update-files.cjs <folder with all files of the release>

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { Provider, parseUpdateInfo, resolveFiles } = require('electron-updater/out/providers/Provider');

const APPS = [
  { system: 'macOS', platform: 'darwin', downloads: ['.zip'], loadsParts: true },
  { system: 'Windows', platform: 'win32', downloads: ['.exe'], loadsParts: true },
  // The AppImage and the installed package have an updater each. A list of the parts is inside these files.
  { system: 'Linux', platform: 'linux', downloads: ['.AppImage', '.deb'], loadsParts: false },
];

async function sha512(file) {
  const hash = crypto.createHash('sha512');
  await pipeline(fs.createReadStream(file), hash);
  return hash.digest('base64');
}

async function checkUpdateFiles(folder, version) {
  const problems = [];
  const asked = [];
  // The only Linux apps there are.
  process.env.TEST_UPDATER_ARCH = 'x64';
  for (const { system, platform, downloads, loadsParts } of APPS) {
    const missing = (name) => {
      asked.push(name);
      const isThere = fs.existsSync(path.join(folder, name));
      if (!isThere) problems.push(`${system}: ${name} is missing.`);
      return !isThere;
    };
    const feed = `${new Provider({ platform }).getDefaultChannelName()}.yml`;
    if (missing(feed)) continue;
    const update = parseUpdateInfo(fs.readFileSync(path.join(folder, feed), 'utf8'), feed, feed);
    if (update.version !== version) problems.push(`${system}: ${feed} is for version ${update.version}, not ${version}.`);
    // The app asks GitHub for a name with - where the file has a space.
    const files = resolveFiles(update, new URL('https://github.com/'), (name) => name.replaceAll(' ', '-'));
    for (const kind of downloads) {
      const file = files.find(({ url }) => url.pathname.endsWith(kind));
      if (!file) {
        problems.push(`${system}: ${feed} names no ${kind} file.`);
        continue;
      }
      const name = decodeURIComponent(path.posix.basename(file.url.pathname));
      if (loadsParts) missing(`${name}.blockmap`);
      if (!missing(name) && await sha512(path.join(folder, name)) !== file.info.sha512) problems.push(`${system}: ${name} is not the file ${feed} describes.`);
    }
  }
  if (problems.length > 0) throw new Error(`An app would not find its update.\n${problems.join('\n')}`);
  return asked;
}

if (require.main === module) {
  checkUpdateFiles(process.argv[2], require('../package.json').version).then(
    (asked) => console.log(`Every app finds its update. They ask for ${asked.join(', ')}.`),
    (error) => { console.error(error.message); process.exitCode = 1; },
  );
}

module.exports = { checkUpdateFiles };
