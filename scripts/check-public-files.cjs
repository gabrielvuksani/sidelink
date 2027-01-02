#!/usr/bin/env node

// A release never changes a file that is public: people have its checksum, in the
// npm package for example. Stops when the release of this tag already has a file
// with one of these names and another content. The same content may come again.
//
//   node scripts/check-public-files.cjs <tag> <folder ...>

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const RELEASES = 'https://api.github.com/repos/gabrielvuksani/sidelink/releases/tags';
/** GitHub writes a dot for every character it does not want in a name. */
const publicName = (file) => path.basename(file).replace(/[^\w.+@-]/g, '.');
const sumOf = (content) => `sha256:${crypto.createHash('sha256').update(content).digest('hex')}`;

async function findChanged(tag, files, releases = RELEASES, token = process.env.GITHUB_TOKEN) {
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  const answer = await fetch(`${releases}/${tag}`, { headers });
  if (answer.status === 404) return [];
  if (!answer.ok) throw new Error(`GitHub does not say what ${tag} has already (${answer.status})`);
  const { assets } = await answer.json();
  const changed = [];
  for (const { name, digest, browser_download_url: address } of assets) {
    const ours = files.filter((file) => publicName(file) === name);
    if (ours.length === 0) continue;
    const there = digest ?? sumOf(Buffer.from(await (await fetch(address)).arrayBuffer()));
    if (!ours.some((file) => sumOf(fs.readFileSync(file)) === there)) changed.push(name);
  }
  return changed;
}

async function main([tag, ...folders]) {
  const files = folders.flatMap((folder) => fs.readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name)));
  if (!tag || files.length === 0) throw new Error('Say which tag, and in which folders the files are');
  const changed = await findChanged(tag, files);
  if (changed.length > 0) throw new Error(`These files are public already, with another content: ${changed.join(', ')}. Make a new version instead.`);
  console.log(`Nothing that is public changes. Looked at ${files.length} files.`);
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}

module.exports = { findChanged };
