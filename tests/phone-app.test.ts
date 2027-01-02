// What the iPhone app tells people, read from its sources. Its own tests run on a Mac with Xcode.
import fs from 'node:fs';
import { expect, it } from 'vitest';
import { projectHelperError } from '../src/server/services/helper-error-projector';
import { AppError } from '../src/server/utils/errors';

const APP = 'ios-helper/SidelinkHelper/Sources/App';
const swift = fs.readdirSync(APP, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.swift'));
const read = (file: string) => fs.readFileSync(`${APP}/${file}`, 'utf8');

it('tells nobody to block Apple or to guess why an app is refused', () => {
  expect(swift.length).toBeGreaterThan(30);
  expect(swift.filter((file) => /ppq\.apple|NextDNS|AdGuard|Block Apple/i.test(read(file)))).toEqual([]);
});

// Small words in the plain colours of iOS are down to 2 to 1. Each colour of the app has a value for light and one for dark.
it('takes its colours from one place', () => {
  const plain = /(?<![\w)])(?:Color)?\.(?:orange|red|green|yellow|blue|pink|mint|teal|purple)\b/;
  expect(swift.filter((file) => !file.endsWith('DesignSystem.swift') && plain.test(read(file)))).toEqual([]);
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

// The computer has names of its own for what went wrong and sends the phone others. The app once waited for an inner one.
it('waits only for codes the computer really sends', () => {
  const server = (file: string) => fs.readFileSync(`src/server/${file}`, 'utf8');
  const routes = server('routes/helper.ts');
  const projector = server('services/helper-error-projector.ts');
  const sent = new Set([
    ...[...routes.matchAll(/code: '([A-Z0-9_]+)'/g)].map(([, code]) => code),
    // A constant that is called like its text.
    ...[...routes.matchAll(/code: ([A-Z0-9_]+),/g)].map(([, code]) => code),
    // What an exception becomes, and not what it was called before.
    ...[...projector.matchAll(/^  ([A-Z0-9_]+): '[^']+\.',$/gm)].map(([, code]) => code),
  ]);
  const known = swift.flatMap((file) => [...read(file).matchAll(/"([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)"/g)].map(([, code]) => code));
  expect(new Set(known).size).toBeGreaterThan(3);
  expect(known.filter((code) => !sent.has(code))).toEqual([]);
  expect(sent).not.toContain('IDEMPOTENCY_KEY_REUSED');
  expect(projectHelperError(new AppError('IDEMPOTENCY_KEY_REUSED', 'inner words', 409), 409).code).toBe('COMMAND_CONFLICT');
});
