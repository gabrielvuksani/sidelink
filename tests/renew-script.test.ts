// The command line that renews one installation. Stops before it looks for a phone.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { Database } from '../src/server/state/database';
import { assertRenewed } from '../scripts/renewal-result';
import { holdDataFolder } from '../src/server/utils/only-one';
import { createEncryptionProvider } from './support/encryption';

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-renew-')); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

/** One app on two phones. Each has its own identity, as SideLink gives them. */
function seed({ reviewed = true, window = 0, hoursLeft = 1 } = {}): string[] {
  const db = new Database(path.join(root, 'sidelink.sqlite'), createEncryptionProvider('a made-up secret'));
  if (window) db.setSetting('scheduler_config', JSON.stringify({ refreshThresholdMs: window }));
  const accountId = db.upsertAppleAccount({ appleId: 'owner@example.com', teamId: 'TEAM', teamName: 'Personal', accountType: 'free', status: 'active', passwordEncrypted: '', cookiesJson: '' });
  const filePath = path.join(root, 'notes.ipa');
  fs.writeFileSync(filePath, 'made-up app');
  db.saveIpa({ id: 'ipa', filename: 'notes.ipa', originalName: 'notes.ipa', filePath, fileSize: 11, bundleId: 'com.example.notes', bundleName: 'Notes', bundleVersion: '7', bundleShortVersion: '1.2', minOsVersion: null, iconData: null, entitlements: {}, warnings: [], extensions: [], uploadedAt: '2026-01-01T00:00:00.000Z' });
  const ids = ['phone-1', 'phone-2'].map((phone) => {
    const bundleId = `com.sidelink.${phone}.notes`;
    db.saveAppId({ id: `id-${phone}`, accountId, teamId: 'TEAM', portalAppIdId: `portal-${phone}`, bundleId, name: 'Notes', originalBundleId: 'com.example.notes', createdAt: '2026-01-01T00:00:00.000Z' });
    return db.upsertInstalledApp({
      ipaId: 'ipa', accountId, deviceUdid: phone, status: 'active', bundleId, originalBundleId: 'com.example.notes', appName: 'Notes', appVersion: '1.2',
      certificateId: 'certificate', profileId: 'profile', signedIpaPath: '', installedAt: '2026-01-01T00:00:00.000Z', expiresAt: new Date(Date.now() + hoursLeft * 3_600_000).toISOString(),
      installRecipe: !reviewed ? null : {
        version: 1, accountId, teamId: 'TEAM', deviceUdid: phone, originalBundleId: 'com.example.notes', effectiveBundleId: bundleId, bundleIdStrategy: 'randomized',
        includeExtensions: false, extensions: [], customDisplayName: null, displayName: 'Notes', entitlementPolicy: 'profile-constrained-v1',
        artifact: { ipaId: 'ipa', sha256: 'a'.repeat(64), bundleVersion: '7', bundleShortVersion: '1.2' },
      },
    });
  });
  db.close();
  return ids;
}
/** The checksum is wrong on purpose, so the command ends right after it has accepted the installation. */
const run = (appId: string, phone: string, output: 'stdout' | 'stderr' = 'stderr') => spawnSync(process.execPath, ['--import', 'tsx', 'scripts/renew-installed-app.ts',
  '--app-id', appId, '--udid', phone, '--device-name', 'Phone', '--ipa-sha256', 'b'.repeat(64)], {
  encoding: 'utf8', env: { ...process.env, HOME: root, SIDELINK_DATA_DIR: root, SIDELINK_UPLOAD_DIR: path.join(root, 'apps'), SIDELINK_DISABLE_KEYCHAIN: '1' },
})[output];

it('accepts an installation on any phone, not only the first one', () => {
  const [first, second] = seed();
  expect(run(first, 'phone-1')).toMatch(/does not have the SHA-256/);
  expect(run(second, 'phone-2')).toMatch(/does not have the SHA-256/);
}, 60_000);

it('asks for the review when an older version saved no settings', () => {
  expect(run(seed({ reviewed: false })[0], 'phone-1')).toMatch(/Review its settings once/);
}, 60_000);

it('uses the renewal window that was saved', () => {
  const [first] = seed({ window: 2 * 3_600_000, hoursLeft: 10 });
  expect(run(first, 'phone-1', 'stdout')).toMatch(/not_due/);
  fs.rmSync(path.join(root, 'sidelink.sqlite'));
  const [again] = seed({ window: 12 * 3_600_000, hoursLeft: 10 });
  expect(run(again, 'phone-1')).toMatch(/does not have the SHA-256/);
}, 60_000);

it('takes the end date SideLink takes, and nothing without a look at the phone', () => {
  const at = (hours: number) => new Date(Date.UTC(2026, 5, 1, hours)).toISOString();
  const now = Date.parse(at(0));
  const app = (expiresAt: string, certificateEndedAt: string | null = null) => ({ deviceUdid: 'phone-1', expiresAt, certificateEndedAt }) as any;
  const seen = { verification: { deviceUdid: 'phone-1', profileValidated: true } } as any;
  const check = (before: any, after: any, job = seen) => () => assertRenewed(before, after, job, now);

  expect(check(app(at(5)), app(at(6)))).not.toThrow();
  for (const same of [5, 4]) {
    expect(check(app(at(5)), app(at(same)))).toThrow(/does not last longer than before/);
    // The old certificate had ended, so the app may not have opened any more.
    expect(check(app(at(5), at(0)), app(at(same)))).not.toThrow();
  }
  expect(check(app(at(5), at(0)), app(at(-1)))).toThrow(/does not last longer than before/);
  expect(check(app(at(5)), null)).toThrow(/does not last longer than before/);
  for (const verification of [null, { deviceUdid: 'phone-2', profileValidated: true }, { deviceUdid: 'phone-1', profileValidated: false }]) {
    expect(check(app(at(5), at(0)), app(at(6)), { verification })).toThrow(/could not check the app on the device/);
  }
});

it('does not start beside a SideLink that uses the same data', () => {
  const [first] = seed();
  const running = holdDataFolder(root, { version: '0.9.0', startedBy: 'desktop' });
  try {
    expect(run(first, 'phone-1')).toMatch(/SideLink already runs on this computer/);
  } finally { running.release(); }
  expect(run(first, 'phone-1')).toMatch(/does not have the SHA-256/);
}, 60_000);
