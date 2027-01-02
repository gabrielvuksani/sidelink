// A finished app looks for its new version by itself. A release has to hold all it asks for.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

const { checkUpdateFiles } = require('../scripts/check-update-files.cjs') as { checkUpdateFiles(folder: string, version: string): Promise<string[]> };

/** What `npx sidelink` downloads, one file for each system. */
const DOWNLOADS = Object.keys(require('../scripts/npx/systems.json').systems).map((system) => `sidelink-npx-1.2.3-${system}.tar.gz`);
let root: string;
let release: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-update-files-'));
  release = path.join(root, 'release');
});
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

const write = (place: string, content: string) => {
  fs.mkdirSync(path.dirname(path.join(root, place)), { recursive: true });
  fs.writeFileSync(path.join(root, place), content);
};
/** What the builds hand over, under the names electron-builder gives. */
function build(): void {
  const made = (folder: string, feed: string, names: string[], more: string[] = []) => {
    for (const name of [...names, ...more]) write(`artifacts/${folder}/${name}`, name);
    write(`artifacts/${folder}/${feed}`, ['version: 1.2.3', 'files:', ...names.flatMap((name) => [`  - url: ${name}`, `    sha512: ${crypto.createHash('sha512').update(name).digest('base64')}`]), ''].join('\n'));
  };
  made('sidelink-mac-arm64', 'latest-mac.yml', ['SideLink-1.2.3-arm64-mac.zip', 'SideLink-1.2.3-arm64.dmg'], ['SideLink-1.2.3-arm64-mac.zip.blockmap', 'SideLink-1.2.3-arm64.dmg.blockmap']);
  made('sidelink-mac-x64', 'latest-mac.yml', ['SideLink-1.2.3-mac.zip', 'SideLink-1.2.3.dmg']);
  made('sidelink-win', 'latest.yml', ['SideLink-Setup-1.2.3.exe'], ['SideLink-Setup-1.2.3.exe.blockmap', 'SideLink-1.2.3.exe']);
  made('sidelink-linux', 'latest-linux.yml', ['SideLink-1.2.3.AppImage', 'sidelink_1.2.3_amd64.deb']);
  for (const name of DOWNLOADS) write(`artifacts/${name.replace('-1.2.3-', '-').replace('.tar.gz', '')}/${name}`, name);
  for (const other of ['artifacts/sidelink-gnu-sources.zip', 'artifacts/sidelink-helper/SidelinkHelper.ipa', 'artifacts/sidelink-helper/SidelinkHelper.provenance.json', 'docs/source/apps/One.ipa']) write(other, 'x');
}
/** Runs the step of the real release that puts its files together. */
function putTogether(): void {
  const workflow = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'release.yml'), 'utf8');
  const step = workflow.match(/- name: Put the files of the release together\n[^]*?run: \|\n((?: {10}.*\n)+)/)![1];
  execFileSync('bash', ['-ec', step], { cwd: root, stdio: 'pipe' });
}

it.skipIf(process.platform === 'win32')('the release holds what the app on each system asks for, and what npx sidelink downloads', async () => {
  build();
  putTogether();
  expect(fs.readdirSync(release).filter((name) => name.includes('npx'))).toEqual(DOWNLOADS);
  expect(await checkUpdateFiles(release, '1.2.3')).toEqual([
    'latest-mac.yml', 'SideLink-1.2.3-arm64-mac.zip.blockmap', 'SideLink-1.2.3-arm64-mac.zip',
    'latest.yml', 'SideLink-Setup-1.2.3.exe.blockmap', 'SideLink-Setup-1.2.3.exe',
    'latest-linux.yml', 'SideLink-1.2.3.AppImage', 'sidelink_1.2.3_amd64.deb',
  ]);
});

it('stops a release that lacks any of it, and names the system and the file', async () => {
  build();
  fs.mkdirSync(release);
  for (const folder of ['sidelink-mac-arm64', 'sidelink-win', 'sidelink-linux']) fs.cpSync(path.join(root, 'artifacts', folder), release, { recursive: true });
  for (const name of await checkUpdateFiles(release, '1.2.3')) {
    const [from, away] = [path.join(release, name), path.join(root, 'away')];
    fs.renameSync(from, away);
    await expect(checkUpdateFiles(release, '1.2.3'), name).rejects.toThrow(`${name} is missing.`);
    fs.renameSync(away, from);
  }
  await expect(checkUpdateFiles(release, '1.2.4')).rejects.toThrow('Linux: latest-linux.yml is for version 1.2.3, not 1.2.4.');
  fs.writeFileSync(path.join(release, 'sidelink_1.2.3_amd64.deb'), 'another build');
  await expect(checkUpdateFiles(release, '1.2.3')).rejects.toThrow('Linux: sidelink_1.2.3_amd64.deb is not the file latest-linux.yml describes.');
});
