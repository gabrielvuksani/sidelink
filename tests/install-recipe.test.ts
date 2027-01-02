import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Database } from '../src/server/state/database';
import { parseInstallRecipe, recipeForInstalledApp } from '../src/server/services/install-recipe';
import type { InstalledApp, InstallJob, InstallRecipe } from '../src/shared/types';

const roots: string[] = [];
const encryption = { encrypt: (value: string) => value, decrypt: (value: string) => value };
const artifactHash = createHash('sha256').update('test ipa').digest('hex');
const recipe: InstallRecipe = {
  version: 1, accountId: 'account', teamId: 'TEAM', deviceUdid: 'phone', originalBundleId: 'com.demo',
  effectiveBundleId: 'com.random.saved', bundleIdStrategy: 'randomized', includeExtensions: true,
  extensions: [{ originalBundleId: 'com.demo.widget', effectiveBundleId: 'com.random.saved.widget' }],
  customDisplayName: 'Reader', displayName: 'Reader', entitlementPolicy: 'profile-constrained-v1',
  artifact: { ipaId: 'ipa', sha256: artifactHash, bundleVersion: '10', bundleShortVersion: '1.0' },
};

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});

async function setup() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sidelink-recipe-'));
  roots.push(root);
  const dbPath = path.join(root, 'db.sqlite');
  const db = new Database(dbPath, encryption);
  const accountId = db.upsertAppleAccount({ appleId: 'recipe@example.com', teamId: 'TEAM', teamName: 'Test', accountType: 'free', status: 'active', passwordEncrypted: '', cookiesJson: '{}' });
  const filePath = path.join(root, 'original.ipa');
  await fs.writeFile(filePath, 'test ipa');
  db.saveIpa({ id: 'ipa', filename: 'original.ipa', originalName: 'Original.ipa', filePath, fileSize: 8,
    bundleId: 'com.demo', bundleName: 'Original', bundleVersion: '10', bundleShortVersion: '1.0', minOsVersion: null,
    iconData: null, entitlements: {}, warnings: [], extensions: [{ bundleId: 'com.demo.widget', name: 'Widget' }], uploadedAt: new Date().toISOString() });
  const app: InstalledApp = { id: 'installed', accountId, deviceUdid: 'phone', ipaId: 'ipa', status: 'active',
    bundleId: recipe.effectiveBundleId, originalBundleId: recipe.originalBundleId, appName: 'Reader', appVersion: '1.0',
    certificateId: 'certificate', profileId: 'profile', signedIpaPath: '/temporary.ipa',
    installedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
    installRecipe: { ...recipe, accountId } };
  return { root, db, dbPath, accountId, app, filePath };
}

describe('durable install recipes', () => {
  it('rejects unknown versions, invalid options, extension ambiguity and missing artifact identity', () => {
    expect(parseInstallRecipe(recipe)).toEqual(recipe);
    for (const invalid of [null, '{', { ...recipe, version: 2 }, { ...recipe, includeExtensions: 'true' },
      { ...recipe, includeExtensions: false }, { ...recipe, extensions: [recipe.extensions[0], recipe.extensions[0]] },
      { ...recipe, artifact: { ...recipe.artifact, sha256: 'unknown' } }, { ...recipe, entitlementPolicy: 'future' }]) {
      expect(parseInstallRecipe(invalid)).toBeNull();
    }
  });

  it('knows that the team an app was installed with is no longer used, and that it is again', async () => {
    const { db, app, accountId } = await setup();
    db.upsertInstalledApp(app as any);
    const use = (teamId: string) => { db.updateAppleAccountTeam(accountId, { teamId, teamName: 'Test', accountType: 'free' }); return db.getInstalledApp(app.id); };
    expect(use('OTHER')).toMatchObject({ mustInstallAgain: 'other-team', renewalRepairRequired: true });
    expect(use('TEAM')).toMatchObject({ mustInstallAgain: null, renewalRepairRequired: false });
    db.close();
  });

  it('persists the complete recipe across restart and marks missing or mismatched legacy intent for repair', async () => {
    const { db, dbPath, app } = await setup();
    db.upsertInstalledApp(app as any);
    db.close();
    const reopened = new Database(dbPath, encryption);
    expect(reopened.getInstalledApp(app.id)).toMatchObject({ installRecipe: app.installRecipe, renewalRepairRequired: false });
    const stored = reopened.getInstalledApp(app.id)!;
    expect(recipeForInstalledApp({ ...stored, bundleId: 'com.wrong' })).toBeNull();
    reopened.prepare("UPDATE installed_apps SET install_recipe_json = ? WHERE id = ?").run('{broken', app.id);
    expect(reopened.getInstalledApp(app.id)).toMatchObject({ installRecipe: null, renewalRepairRequired: true });
    reopened.close();
  });

  it('rolls back app registration if terminal receipt persistence fails', async () => {
    const { db, app } = await setup();
    db.upsertInstalledApp(app as any);
    const before = db.getInstalledApp(app.id);
    expect(() => db.runInTransaction(() => {
      db.upsertInstalledApp({ ...app, expiresAt: new Date(Date.now() + 14 * 86_400_000).toISOString() } as any);
      throw new Error('terminal receipt write failed');
    })).toThrow('terminal receipt write failed');
    expect(db.getInstalledApp(app.id)).toEqual(before);
    db.close();
  });

  it('retains no-op outcomes and repair command identity across restart', async () => {
    const { db, dbPath, accountId } = await setup();
    const job: InstallJob = {
      id: 'job', ipaId: 'ipa', accountId, deviceUdid: 'phone', includeExtensions: true, bundleIdStrategy: 'randomized',
      customDisplayName: 'Reader', receiptAppName: 'Reader', operation: 'refresh', installedAppId: 'installed',
      outcomeReconciledAt: null, status: 'queued', currentStep: null, steps: [], error: null, revision: 0,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), repairArtifactSha256: artifactHash,
    };
    db.createJob(job);
    job.status = 'completed'; job.outcome = 'not_needed'; job.outcomeReason = 'not_due';
    db.updateJob(job);
    db.close();
    const reopened = new Database(dbPath, encryption);
    expect(reopened.getJob('job')).toMatchObject({ outcome: 'not_needed', outcomeReason: 'not_due', repairArtifactSha256: artifactHash });
    reopened.close();
  });

  it('rejects a higher or different schema without migration or replacement', async () => {
    for (const [version, missingColumn] of [['99', null], ['17', 'outcome'], ['18', 'outcome'], ['18', 'renew_early']]) {
      const { db, dbPath } = await setup();
      db.setSetting('schema_version', version!);
      if (missingColumn) db.prepare(`ALTER TABLE jobs DROP COLUMN ${missingColumn}`).run();
      db.close();
      const bytes = await fs.readFile(dbPath);
      expect(() => new Database(dbPath, encryption)).toThrow(missingColumn ? /from another kind of SideLink/ : /A newer SideLink made this database/);
      expect(await fs.readFile(dbPath)).toEqual(bytes);
    }
  });
});
