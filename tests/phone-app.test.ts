// What the iPhone app tells people, read from its sources. Its own tests run on a Mac with Xcode.
import fs from 'node:fs';
import { expect, it } from 'vitest';

const APP = 'ios-helper/SidelinkHelper/Sources/App';
const swift = fs.readdirSync(APP, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.swift'));
const read = (file: string) => fs.readFileSync(`${APP}/${file}`, 'utf8');

it('tells nobody to block Apple or to guess why an app is refused', () => {
  expect(swift.length).toBeGreaterThan(30);
  expect(swift.filter((file) => /ppq\.apple|NextDNS|AdGuard|Block Apple/i.test(read(file)))).toEqual([]);
});

it('says what the camera is for, also when the project is made anew', () => {
  const text = /<key>NSCameraUsageDescription<\/key>\s*<string>(.+)<\/string>/.exec(read('Info.plist'))?.[1];
  expect(text).toMatch(/^SideLink .+\.$/);
  expect(fs.readFileSync('ios-helper/SidelinkHelper/project.yml', 'utf8')).toContain(`NSCameraUsageDescription: ${text}`);
});

it('asks for an app file by what the computer takes', () => {
  const limit = /maxIpaFileSizeBytes: 2 \*\* 31 - 1/.test(fs.readFileSync('src/shared/constants.ts', 'utf8'));
  expect(limit).toBe(true);
  expect(read('Coordinators/HelperViewModel+Import.swift')).toContain('largestAppFile = 2_147_483_647');
});
