// The list of apps SideLink offers. It is made from the app files, and a listing that leaves something out is not written.
// It runs in a made-up repository, so the real lists stay as they are.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { buildPlist } from '../src/server/utils/plist';
import examples from './app-versions.json';

const REPO = path.resolve(__dirname, '..');
const RAW = 'https://raw.githubusercontent.com/gabrielvuksani/sidelink/main';
let root: string;
const at = (...parts: string[]) => path.join(root, ...parts);
const write = (file: string, content: string | Buffer) => { fs.mkdirSync(path.dirname(at(file)), { recursive: true }); fs.writeFileSync(at(file), content); };
const png = (kind = 'IHDR') => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]), Buffer.from(kind, 'latin1')]);

function appFile(file: string, info: object, extension?: object) {
  const zip = new AdmZip();
  const plist = (extra: object) => Buffer.from(buildPlist({ CFBundleIdentifier: 'com.example.trail', CFBundleName: 'Trail', CFBundleShortVersionString: '1.0', ...extra } as never));
  zip.addFile('Payload/Trail.app/Info.plist', plist(info));
  if (extension) zip.addFile('Payload/Trail.app/PlugIns/Widget.appex/Info.plist', plist(extension));
  write(`docs/source/apps/${file}.ipa`, zip.toBuffer());
}
const listing = (file: string, change: object) => write(`docs/source/apps/${file}.json`, JSON.stringify({ name: 'Trail', ...change }));
const make = () => {
  const { status, stderr } = spawnSync(process.execPath, [at('scripts/generate-source.cjs')], { encoding: 'utf8', env: { ...process.env, NODE_PATH: path.join(REPO, 'node_modules') } });
  return { status, stderr, list: fs.existsSync(at('docs/source.json')) ? JSON.parse(fs.readFileSync(at('docs/source.json'), 'utf8')) : null };
};

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-source-list-'));
  write('scripts/generate-source.cjs', fs.readFileSync(path.join(REPO, 'scripts/generate-source.cjs')));
  write('src/shared/app-version.ts', fs.readFileSync(path.join(REPO, 'src/shared/app-version.ts')));
  write('build/icons/icon-1024.png', png());
});
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

it('is written when every permission is named and every picture is there', () => {
  write('docs/pictures/trail.png', png());
  appFile('Trail', { NSCalendarsFullAccessUsageDescription: 'x', NSPhotoLibraryUsageDescription: 'x' }, { NSLocationWhenInUseUsageDescription: 'x' });
  listing('Trail', { iconURL: `${RAW}/docs/pictures/trail.png`, appPermissions: { entitlements: [], privacy: ['Calendars: Trips.', 'Photo Library: Pictures.', 'Location: Nearby.'] } });
  const { status, list } = make();
  expect(status).toBe(0);
  expect(list.apps.map((app: { name: string }) => app.name)).toEqual(['Trail']);
});

it.each([
  ['a permission is not named', () => { appFile('Trail', { NSCameraUsageDescription: 'x' }); listing('Trail', { appPermissions: { privacy: ['Calendars: Trips.'] } }); }, /Trail: the app asks for NSCameraUsageDescription/],
  ['an extension asks for it', () => { appFile('Trail', {}, { NSLocationWhenInUseUsageDescription: 'x' }); }, /NSLocationWhenInUseUsageDescription/],
  ['the picture is missing', () => { appFile('Trail', {}); listing('Trail', { iconURL: `${RAW}/docs/pictures/trail.png` }); }, /Trail: the picture docs\/pictures\/trail\.png is missing/],
  ['browsers cannot show the picture', () => { appFile('Trail', {}); write('docs/pictures/trail.png', png('CgBI')); listing('Trail', { iconURL: `${RAW}/docs/pictures/trail.png` }); }, /Apple's own PNG format/],
])('is not written when %s', (_name, prepare, why) => {
  prepare();
  const { status, stderr, list } = make();
  expect(status).toBe(1);
  expect(stderr).toMatch(why);
  expect(list).toBeNull();
});

it('goes by the newest version of an app', () => {
  appFile('Trail-1', { NSCameraUsageDescription: 'x' });
  appFile('Trail-2', { CFBundleShortVersionString: '2.0' });
  expect(make()).toMatchObject({ status: 0, list: { apps: [{ versions: [{ version: '2.0' }, { version: '1.0' }] }] } });
});

it('puts versions in the same order as the computer and the iPhone app', () => {
  examples.order.forEach((pair, index) => pair.forEach((version, place) => {
    appFile(`Pair${index}-${place}`, { CFBundleIdentifier: `com.example.pair${index}`, CFBundleShortVersionString: version });
  }));
  const { status, list } = make();
  expect(status).toBe(0);
  const made = list.apps.map((app: { bundleIdentifier: string; versions: { version: string }[] }) => [app.bundleIdentifier, app.versions.map(({ version }) => version)]);
  expect(Object.fromEntries(made)).toEqual(Object.fromEntries(examples.order.map(([older, newer], index) => [`com.example.pair${index}`, [newer, older]])));
});

it('the listings in this repository are complete', () => {
  for (const folder of ['docs/source/apps', 'docs/.vitepress/public/source', 'helper', 'build/icons']) fs.cpSync(path.join(REPO, folder), at(folder), { recursive: true });
  const { status, stderr, list } = make();
  expect(stderr).toBe('');
  expect(status).toBe(0);
  const contrail = list.apps.find((app: { name: string }) => app.name === 'Contrail');
  expect(contrail.appPermissions.privacy.join()).toMatch(/Location/);
});
