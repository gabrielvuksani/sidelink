import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hashArtifact } from '../src/server/services/install-recipe';
import { getInstallRepairInfo, repairInstalledApp } from '../src/server/services/shared-backend';
import { installAgainText } from '../src/shared/renewal-due';

const startInstallPipeline = vi.hoisted(() => vi.fn(async (_deps: unknown, params: unknown) => params));
vi.mock('../src/server/pipeline', () => ({ startInstallPipeline }));
const roots: string[] = [];
afterEach(async () => { vi.clearAllMocks(); await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true }))); });

async function setup() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sidelink-repair-')); roots.push(root);
  const filePath = path.join(root, 'demo.ipa'); await fs.writeFile(filePath, 'original');
  const artifactSha256 = createHash('sha256').update('original').digest('hex');
  const app = { id: 'installed', ipaId: 'ipa', accountId: 'account', deviceUdid: 'phone', originalBundleId: 'com.demo', bundleId: 'com.random.existing', appName: 'My Reader', appVersion: '10', renewalRepairRequired: true };
  const ipa = { id: 'ipa', bundleId: 'com.demo', bundleName: 'Demo', bundleVersion: '10', bundleShortVersion: '1.0', filePath, extensions: [{ bundleId: 'com.demo.ext', name: 'Widget', secret: 'MUST_NOT_ESCAPE' }] };
  const ctx = { db: { getInstalledApp: vi.fn(() => app), getBundleIdMapping: vi.fn(() => ({ strategy: 'randomized' })), getJobByIdempotencyKey: vi.fn(() => null), listJobs: vi.fn(() => []) }, ipas: { get: vi.fn(() => ipa), checkFileOf: async () => hashArtifact(filePath) }, devices: { get: vi.fn(() => ({ name: 'Named Phone' })) }, appleAccounts: { get: vi.fn(() => ({ teamId: 'TEAM' })) }, pipelineDeps: {} } as any;
  return { ctx, app, ipa, filePath, artifactSha256 };
}

describe('explicit legacy repair', () => {
  it('returns a narrowly scoped artifact confirmation without host paths or extension extras', async () => {
    const { ctx, artifactSha256 } = await setup();
    const info = await getInstallRepairInfo(ctx, 'installed');
    expect(info).toMatchObject({ repairRequired: true, unavailableReason: null, deviceName: 'Named Phone', bundleId: 'com.random.existing', artifact: { sha256: artifactSha256, version: '1.0', extensions: [{ bundleId: 'com.demo.ext', name: 'Widget' }] } });
    expect(JSON.stringify(info)).not.toMatch(/filePath|MUST_NOT_ESCAPE/);
  });

  it('offers nothing to review when the app has another team, and says the one thing that helps', async () => {
    const { ctx, app, artifactSha256 } = await setup();
    ctx.db.getInstalledApp.mockReturnValue({ ...app, mustInstallAgain: 'other-team' } as any);
    expect(await getInstallRepairInfo(ctx, 'installed')).toMatchObject({ artifact: null, unavailableReason: installAgainText('other-team') });
    await expect(repairInstalledApp(ctx, 'installed', { artifactSha256, includeExtensions: true })).rejects.toThrow(installAgainText('other-team'));
  });

  it('requires an explicit extension choice and rejects a changed reviewed artifact before admission', async () => {
    const { ctx, artifactSha256, filePath } = await setup();
    await expect(repairInstalledApp(ctx, 'installed', { artifactSha256 })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await fs.writeFile(filePath, 'changed');
    await expect(repairInstalledApp(ctx, 'installed', { artifactSha256, includeExtensions: true })).rejects.toMatchObject({ code: 'INSTALL_REPAIR_REQUIRED' });
    expect(startInstallPipeline).not.toHaveBeenCalled();
  });

  it('derives the target and identity from the installed record rather than client input', async () => {
    const { ctx, artifactSha256 } = await setup();
    await repairInstalledApp(ctx, 'installed', { artifactSha256, includeExtensions: true, deviceUdid: 'wrong-phone', bundleId: 'wrong-bundle' }, 'repair-key');
    expect(startInstallPipeline).toHaveBeenCalledWith(ctx.pipelineDeps, { accountId: 'account', ipaId: 'ipa', deviceUdid: 'phone', operation: 'repair', installedAppId: 'installed', includeExtensions: true, bundleIdStrategy: 'randomized', customDisplayName: 'My Reader', repairArtifactSha256: artifactSha256, idempotencyKey: 'repair-key' });
  });

  it('preserves idempotent repair replay while rejecting changed choices', async () => {
    const { ctx, artifactSha256 } = await setup();
    const job = { id: 'job', operation: 'repair', installedAppId: 'installed', includeExtensions: true, repairArtifactSha256: artifactSha256 };
    ctx.db.getJobByIdempotencyKey.mockReturnValue(job);
    await expect(repairInstalledApp(ctx, 'installed', { artifactSha256, includeExtensions: true }, 'repair-key')).resolves.toEqual(job);
    await expect(repairInstalledApp(ctx, 'installed', { artifactSha256, includeExtensions: false }, 'repair-key')).rejects.toMatchObject({ code: 'INSTALL_REPAIR_REQUIRED' });
    expect(startInstallPipeline).not.toHaveBeenCalled();
  });

  it('reports missing or mismatched original artifacts without silently substituting a different IPA', async () => {
    const { ctx, ipa } = await setup();
    ipa.bundleVersion = '11';
    expect(await getInstallRepairInfo(ctx, 'installed')).toMatchObject({ artifact: null, unavailableReason: 'The saved file is version 1.0 (build 11). This app was installed from build 10.' });
    Object.assign(ipa, { bundleId: 'com.other', bundleVersion: '10' });
    expect(await getInstallRepairInfo(ctx, 'installed')).toMatchObject({ artifact: null, unavailableReason: expect.any(String) });
    ctx.ipas.get.mockReturnValue(null);
    expect(await getInstallRepairInfo(ctx, 'installed')).toMatchObject({ artifact: null, unavailableReason: expect.stringContaining('no longer has the file') });
  });
});
