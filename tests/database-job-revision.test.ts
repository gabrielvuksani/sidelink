import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import BetterSqlite3 from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Database, SCHEMA_VERSION } from '../src/server/state/database';
import { listDashboardJobs } from '../src/server/utils/dashboard-jobs';
import type { InstallJob } from '../src/shared/types';
import type { EncryptionProvider } from '../src/server/types';
import { JOB_LOG_RETENTION } from '../src/server/state/job-log-retention';
import { JOB_ADMISSION_LIMITS } from '../src/server/pipeline/job-admission';
import { getInstallPipelineCommandFingerprint } from '../src/server/utils/idempotency';

const roots: string[] = [];
const encryption: EncryptionProvider = {
  encrypt: (value) => value,
  decrypt: (value) => value,
};

async function makeDatabase(): Promise<{ db: Database; dbPath: string }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sidelink-job-revision-'));
  roots.push(root);
  const dbPath = path.join(root, 'sidelink.db');
  return { db: new Database(dbPath, encryption), dbPath };
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe('database job revisions', () => {
  it('gives early renewals their own command fingerprint and leaves saved ones unchanged', () => {
    const command = { accountId: 'a', ipaId: 'i', deviceUdid: 'd', operation: 'refresh' as const, installedAppId: 'app' };
    const ordinary = getInstallPipelineCommandFingerprint(command);
    expect(ordinary).toBe('[1,"refresh","i","a","d","app",false,"randomized",null]');
    expect(getInstallPipelineCommandFingerprint({ ...command, renewEarly: false })).toBe(ordinary);
    expect(getInstallPipelineCommandFingerprint({ ...command, renewEarly: true })).not.toBe(ordinary);
    // Only a renewal can be early.
    expect(getInstallPipelineCommandFingerprint({ ...command, operation: 'reactivation', renewEarly: true }))
      .toBe(getInstallPipelineCommandFingerprint({ ...command, operation: 'reactivation' }));
  });

  it('selects only IPA lookup metadata without hydrating icon or entitlement blobs', async () => {
    const { db } = await makeDatabase();
    db.saveIpa({
      id: 'ipa-metadata-only',
      filename: 'metadata.ipa',
      originalName: 'Metadata.ipa',
      filePath: '/private/metadata.ipa',
      fileSize: 42,
      bundleId: 'com.example.metadata',
      bundleName: 'Metadata App',
      bundleVersion: '1',
      bundleShortVersion: '1.0',
      minOsVersion: null,
      iconData: 'SENTINEL_ICON_BLOB',
      entitlements: { secret: 'SENTINEL_ENTITLEMENT_BLOB' },
      warnings: ['SENTINEL_WARNING_BLOB'],
      extensions: [{ bundleId: 'com.example.metadata.extension', name: 'SENTINEL_EXTENSION_BLOB' }],
      uploadedAt: '2026-07-20T00:00:00.000Z',
    });
    const prepare = vi.spyOn((db as any).db, 'prepare');

    expect(db.listIpaMetadata()).toEqual([
      { id: 'ipa-metadata-only', bundleName: 'Metadata App' },
    ]);
    expect(db.getIpaMetadata('ipa-metadata-only')).toEqual({
      id: 'ipa-metadata-only',
      bundleName: 'Metadata App',
    });
    expect(db.getIpaMetadata('missing')).toBeNull();

    expect(prepare.mock.calls.map(([sql]) => sql)).toEqual([
      'SELECT id, bundle_name FROM ipas ORDER BY uploaded_at DESC',
      'SELECT id, bundle_name FROM ipas WHERE id = ?',
      'SELECT id, bundle_name FROM ipas WHERE id = ?',
    ]);
    const selectedSql = prepare.mock.calls.map(([sql]) => String(sql)).join('\n');
    expect(selectedSql).not.toMatch(/icon_data|entitlements|warnings|extensions|file_path/);
    db.close();
  });

  it('keeps exact-job logs isolated, capped, ordered, and durable across reopen', async () => {
    const { db, dbPath } = await makeDatabase();
    const accountId = db.upsertAppleAccount({
      appleId: 'job-logs@example.com',
      teamId: 'TEAM-LOGS',
      teamName: 'Job Logs',
      accountType: 'free',
      passwordEncrypted: '',
      cookiesJson: '{}',
      status: 'active',
    });
    db.saveIpa({
      id: 'ipa-job-logs',
      filename: 'Logs.ipa',
      originalName: 'Logs.ipa',
      filePath: '/tmp/Logs.ipa',
      fileSize: 1,
      bundleId: 'com.example.logs',
      bundleName: 'Logs',
      bundleVersion: '1',
      bundleShortVersion: '1.0',
      minOsVersion: null,
      iconData: null,
      entitlements: {},
      warnings: [],
      extensions: [],
      uploadedAt: '2026-01-01T00:00:00.000Z',
    });
    const makeLogJob = (id: string): InstallJob => ({
      id,
      accountId,
      ipaId: 'ipa-job-logs',
      deviceUdid: 'device-job-logs',
      includeExtensions: false,
      bundleIdStrategy: 'randomized',
      customDisplayName: null,
      receiptAppName: 'Logs',
      operation: 'install',
      installedAppId: null,
      outcomeReconciledAt: null,
      status: 'completed',
      currentStep: 'register',
      steps: [],
      error: null,
      revision: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: new Date().toISOString(),
    });
    db.createJob(makeLogJob('job-log-a'));
    db.createJob(makeLogJob('job-log-b'));

    for (let index = 0; index < 305; index += 1) {
      db.appendJobLog({
        id: `log-a-${String(index).padStart(3, '0')}`,
        jobId: 'job-log-a',
        step: 'sign',
        level: 'info',
        message: `line ${index}`,
        meta: { index },
        at: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
      });
    }
    db.appendJobLog({
      id: 'log-b-only',
      jobId: 'job-log-b',
      step: null,
      level: 'warn',
      message: 'other job',
      meta: null,
      at: '2026-01-01T00:00:00.000Z',
    });
    db.appendJobLog({
      id: 'log-b-after',
      jobId: 'job-log-b',
      step: null,
      level: 'info',
      message: 'same timestamp',
      meta: null,
      at: '2026-01-01T00:00:00.000Z',
    });
    db.close();

    const reopened = new Database(dbPath, encryption);
    const logsA = reopened.listJobLogs('job-log-a');
    expect(logsA).toHaveLength(300);
    expect(logsA[0]).toMatchObject({ id: 'log-a-005', message: 'line 5', meta: { index: 5 } });
    expect(logsA.at(-1)).toMatchObject({ id: 'log-a-304', message: 'line 304' });
    expect(reopened.listJobLogs('job-log-b')).toEqual([
      expect.objectContaining({ id: 'log-b-only', sequence: 1, message: 'other job' }),
      expect.objectContaining({ id: 'log-b-after', sequence: 2, message: 'same timestamp' }),
    ]);
    reopened.close();
  });

  it('backfills legacy same-millisecond logs in causal row order', async () => {
    const { db, dbPath } = await makeDatabase();
    const accountId = db.upsertAppleAccount({
      appleId: 'legacy-logs@example.com',
      teamId: 'TEAM-LEGACY-LOGS',
      teamName: 'Legacy Logs',
      accountType: 'free',
      passwordEncrypted: '',
      cookiesJson: '{}',
      status: 'active',
    });
    const now = '2026-07-20T12:00:00.000Z';
    db.createJob({
      id: 'legacy-log-job', accountId, ipaId: null, deviceUdid: 'legacy-device',
      includeExtensions: false, bundleIdStrategy: 'randomized', customDisplayName: null,
      receiptAppName: 'App',
      operation: 'install', installedAppId: null, outcomeReconciledAt: null,
      status: 'running', currentStep: null, steps: [], error: null, revision: 0,
      createdAt: now, updatedAt: now,
    });
    db.close();

    const legacy = new BetterSqlite3(dbPath);
    legacy.exec(`
      DROP TABLE job_logs;
      CREATE TABLE job_logs (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        step TEXT,
        level TEXT NOT NULL,
        message TEXT NOT NULL,
        meta TEXT,
        at TEXT NOT NULL,
        FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE
      );
      CREATE INDEX idx_job_logs_job_at ON job_logs(job_id, at DESC);
    `);
    const insert = legacy.prepare(`
      INSERT INTO job_logs (id, job_id, step, level, message, meta, at)
      VALUES (?, 'legacy-log-job', NULL, 'info', ?, NULL, ?)
    `);
    insert.run('z-first', 'first write', now);
    insert.run('a-second', 'second write', now);
    legacy.prepare("UPDATE settings SET value = '14' WHERE key = 'schema_version'").run();
    legacy.close();

    const migrated = new Database(dbPath, encryption);
    expect(migrated.listJobLogs('legacy-log-job')).toEqual([
      expect.objectContaining({ id: 'z-first', sequence: 1, message: 'first write' }),
      expect.objectContaining({ id: 'a-second', sequence: 2, message: 'second write' }),
    ]);
    expect(migrated.getSetting('schema_version')).toBe(String(SCHEMA_VERSION));
    migrated.close();
  });

  it('caps log bytes and prunes only terminal logs by job, age, and global budget', async () => {
    const { db, dbPath } = await makeDatabase();
    const accountId = db.upsertAppleAccount({
      appleId: 'retention@example.com',
      teamId: 'TEAM-RETENTION',
      teamName: 'Retention',
      accountType: 'free',
      passwordEncrypted: '',
      cookiesJson: '{}',
      status: 'active',
    });
    const now = new Date().toISOString();
    const makeJob = (id: string, status: InstallJob['status'], updatedAt = now): InstallJob => ({
      id,
      accountId,
      ipaId: null,
      deviceUdid: `device-${id}`,
      includeExtensions: false,
      bundleIdStrategy: 'randomized',
      customDisplayName: null,
      receiptAppName: 'App',
      operation: 'install',
      installedAppId: null,
      outcomeReconciledAt: null,
      status,
      currentStep: null,
      steps: [],
      error: null,
      revision: 0,
      createdAt: updatedAt,
      updatedAt,
    });
    db.createJob(makeJob('active-log-job', 'running', '2020-01-01T00:00:00.000Z'));
    db.createJob(makeJob('recent-terminal-log-job', 'completed'));
    db.createJob(makeJob('old-terminal-log-job', 'failed', '2020-01-01T00:00:00.000Z'));

    for (let index = 0; index < 5; index += 1) {
      db.appendJobLog({
        id: `active-${index}`, jobId: 'active-log-job', step: null, level: 'info',
        message: `active ${index}`, meta: null, at: now,
      }, 3);
      db.appendJobLog({
        id: `terminal-${index}`, jobId: 'recent-terminal-log-job', step: null, level: 'info',
        message: `terminal ${index}`, meta: null, at: now,
      }, 3);
    }
    db.appendJobLog({
      id: 'old-terminal', jobId: 'old-terminal-log-job', step: null, level: 'warn',
      message: 'expired history', meta: null, at: '2020-01-01T00:00:00.000Z',
    });
    db.appendJobLog({
      id: 'bounded-active', jobId: 'active-log-job', step: null, level: 'info',
      message: '🙂'.repeat(JOB_LOG_RETENTION.messageBytes),
      meta: { payload: 'x'.repeat(JOB_LOG_RETENTION.metaBytes) }, at: now,
    }, 3);

    expect(db.listJobLogs('active-log-job')).toHaveLength(6);
    expect(db.listJobLogs('recent-terminal-log-job')).toHaveLength(3);
    expect(db.listJobLogs('old-terminal-log-job')).toHaveLength(0);
    const bounded = db.listJobLogs('active-log-job').at(-1)!;
    expect(Buffer.byteLength(bounded.message, 'utf8')).toBeLessThanOrEqual(JOB_LOG_RETENTION.messageBytes);
    expect(bounded.meta).toEqual({ truncated: true });

    db.close();
    const raw = new BetterSqlite3(dbPath);
    const insert = raw.prepare(`
      INSERT INTO job_logs (id, job_id, sequence, step, level, message, meta, at)
      VALUES (?, 'recent-terminal-log-job', ?, NULL, 'info', 'bulk', NULL, ?)
    `);
    raw.transaction(() => {
      for (let index = 0; index < JOB_LOG_RETENTION.terminalRows + 5; index += 1) {
        insert.run(`bulk-${String(index).padStart(5, '0')}`, index + 6, now);
      }
    })();
    raw.close();

    const reopened = new Database(dbPath, encryption);
    expect(reopened.listJobLogs('recent-terminal-log-job', JOB_LOG_RETENTION.terminalRows + 20))
      .toHaveLength(JOB_LOG_RETENTION.terminalRows);
    expect(reopened.listJobLogs('active-log-job')).toHaveLength(6);
    reopened.appendJobLog({
      id: 'active-global-prune', jobId: 'active-log-job', step: null, level: 'info',
      message: 'trigger terminal cleanup', meta: null, at: now,
    });
    expect(reopened.listJobLogs('active-log-job')).toHaveLength(7);
    reopened.close();
  });

  it('keeps every active job in the bounded dashboard history', () => {
    const makeJob = (id: string, status: InstallJob['status'], updatedAt: string): InstallJob => ({
      id,
      ipaId: 'ipa-1',
      deviceUdid: 'device-1',
      accountId: 'account-1',
      includeExtensions: false,
      bundleIdStrategy: 'randomized',
      customDisplayName: null,
      receiptAppName: 'App',
      operation: 'install',
      installedAppId: null,
      outcomeReconciledAt: null,
      status,
      currentStep: null,
      steps: [],
      error: null,
      revision: 0,
      createdAt: updatedAt,
      updatedAt,
    });
    const recent = makeJob('recent', 'completed', '2026-07-20T12:00:00.000Z');
    const olderActive = makeJob('older-active', 'running', '2026-07-19T12:00:00.000Z');
    const duplicate = makeJob('duplicate', 'queued', '2026-07-18T12:00:00.000Z');
    const source = {
      listJobs: (filters?: { status?: string }) => {
        if (!filters?.status) return [recent, duplicate];
        if (filters.status === 'queued') return [duplicate];
        if (filters.status === 'running') return [olderActive];
        return [];
      },
    };

    expect(listDashboardJobs(source).map((job) => job.id)).toEqual([
      'recent',
      'older-active',
      'duplicate',
    ]);
  });

  it('keeps an old job that terminalized recently inside the dashboard window', async () => {
    const { db } = await makeDatabase();
    const accountId = db.upsertAppleAccount({
      appleId: 'dashboard-window@example.com',
      teamId: 'TEAM-WINDOW',
      teamName: 'Dashboard Window',
      accountType: 'free',
      passwordEncrypted: '',
      cookiesJson: '{}',
      status: 'active',
    });
    db.saveIpa({
      id: 'ipa-dashboard-window',
      filename: 'Window.ipa',
      originalName: 'Window.ipa',
      filePath: '/tmp/Window.ipa',
      fileSize: 1,
      bundleId: 'com.example.window',
      bundleName: 'Window',
      bundleVersion: '1',
      bundleShortVersion: '1.0',
      minOsVersion: null,
      iconData: null,
      entitlements: {},
      warnings: [],
      extensions: [],
      uploadedAt: '2026-01-01T00:00:00.000Z',
    });

    const makeJob = (id: string, createdAt: string, updatedAt = createdAt): InstallJob => ({
      id,
      ipaId: 'ipa-dashboard-window',
      deviceUdid: 'device-dashboard-window',
      accountId,
      includeExtensions: false,
      bundleIdStrategy: 'randomized',
      customDisplayName: null,
      receiptAppName: 'Window',
      operation: 'install',
      installedAppId: null,
      outcomeReconciledAt: null,
      status: 'failed',
      currentStep: 'install',
      steps: [],
      error: 'Recently terminalized',
      revision: 0,
      createdAt,
      updatedAt,
    });

    db.createJob(makeJob(
      'old-but-recently-failed',
      '2026-01-01T00:00:00.000Z',
      '2026-07-20T12:00:00.000Z',
    ));
    for (let index = 0; index < 51; index += 1) {
      const createdAt = new Date(Date.UTC(2026, 1, 1, index)).toISOString();
      db.createJob(makeJob(`newer-created-${String(index).padStart(2, '0')}`, createdAt));
    }

    const dashboardJobs = listDashboardJobs(db);
    expect(dashboardJobs).toHaveLength(50);
    expect(dashboardJobs[0].id).toBe('old-but-recently-failed');
    expect(dashboardJobs.map((job) => job.id)).toContain('old-but-recently-failed');
    db.close();
  });

  it('backfills immutable receipt names without revising jobs or retaining source dependencies', async () => {
    const { db, dbPath } = await makeDatabase();
    const accountId = db.upsertAppleAccount({
      appleId: 'receipt-labels@example.com',
      teamId: 'TEAM-RECEIPTS',
      teamName: 'Receipt Labels',
      accountType: 'free',
      passwordEncrypted: '',
      cookiesJson: '{}',
      status: 'active',
    });
    db.saveIpa({
      id: 'ipa-receipt-label',
      filename: 'Receipt.ipa',
      originalName: 'Receipt.ipa',
      filePath: '/tmp/Receipt.ipa',
      fileSize: 1,
      bundleId: 'com.example.receipt',
      bundleName: 'IPA Receipt Name',
      bundleVersion: '1',
      bundleShortVersion: '1.0',
      minOsVersion: null,
      iconData: null,
      entitlements: {},
      warnings: [],
      extensions: [],
      uploadedAt: '2026-01-01T00:00:00.000Z',
    });
    db.upsertInstalledApp({
      id: 'installed-receipt-label',
      deviceUdid: 'device-receipt-label',
      accountId,
      ipaId: 'ipa-receipt-label',
      status: 'active',
      bundleId: 'com.example.receipt.sidelink',
      originalBundleId: 'com.example.receipt',
      appName: 'Installed Receipt Name',
      appVersion: '1.0',
      certificateId: 'certificate-receipt-label',
      profileId: 'profile-receipt-label',
      signedIpaPath: '/tmp/signed-receipt.ipa',
      installedAt: '2026-01-01T00:00:00.000Z',
      expiresAt: '2026-01-08T00:00:00.000Z',
    });

    const makeLegacyJob = (
      id: string,
      customDisplayName: string | null,
      installedAppId: string | null,
      ipaId: string | null,
    ): InstallJob => ({
      id,
      accountId,
      ipaId,
      deviceUdid: 'device-receipt-label',
      includeExtensions: false,
      bundleIdStrategy: 'randomized',
      customDisplayName,
      receiptAppName: 'discarded-v16-value',
      operation: installedAppId ? 'refresh' : 'install',
      installedAppId,
      outcomeReconciledAt: null,
      status: 'completed',
      currentStep: 'register',
      steps: [],
      error: null,
      revision: 7,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:01:00.000Z',
    });
    db.createJob(makeLegacyJob(
      'receipt-custom',
      '  Custom Receipt Name  ',
      'installed-receipt-label',
      'ipa-receipt-label',
    ));
    db.createJob(makeLegacyJob(
      'receipt-installed',
      null,
      'installed-receipt-label',
      'ipa-receipt-label',
    ));
    db.createJob(makeLegacyJob('receipt-ipa', null, null, 'ipa-receipt-label'));
    db.createJob(makeLegacyJob('receipt-fallback', '   ', null, null));
    db.close();

    const schema15 = new BetterSqlite3(dbPath);
    schema15.exec('ALTER TABLE jobs DROP COLUMN receipt_app_name');
    schema15.prepare("UPDATE settings SET value = '15' WHERE key = 'schema_version'").run();
    schema15.close();

    const migrated = new Database(dbPath, encryption);
    expect(migrated.getSetting('schema_version')).toBe(String(SCHEMA_VERSION));
    expect(migrated.getJob('receipt-custom')).toMatchObject({
      receiptAppName: 'Custom Receipt Name',
      revision: 7,
    });
    expect(migrated.getJob('receipt-installed')).toMatchObject({
      receiptAppName: 'Installed Receipt Name',
      revision: 7,
    });
    expect(migrated.getJob('receipt-ipa')).toMatchObject({
      receiptAppName: 'IPA Receipt Name',
      revision: 7,
    });
    expect(migrated.getJob('receipt-fallback')).toMatchObject({
      receiptAppName: 'App',
      revision: 7,
    });

    migrated.deleteInstalledApp('installed-receipt-label');
    migrated.deleteIpa('ipa-receipt-label');
    expect(migrated.getJob('receipt-installed')).toMatchObject({
      ipaId: null,
      receiptAppName: 'Installed Receipt Name',
      revision: 7,
    });
    expect(migrated.getJob('receipt-ipa')).toMatchObject({
      ipaId: null,
      receiptAppName: 'IPA Receipt Name',
      revision: 7,
    });

    const attemptedRename = {
      ...migrated.getJob('receipt-ipa')!,
      receiptAppName: 'Changed After Admission',
      status: 'failed' as const,
    };
    migrated.updateJob(attemptedRename);
    expect(migrated.getJob('receipt-ipa')).toMatchObject({
      receiptAppName: 'IPA Receipt Name',
      revision: 8,
    });
    migrated.close();
  });

  it('migrates schema-12 jobs and atomically increments every later job change', async () => {
    const { db, dbPath } = await makeDatabase();
    const accountId = db.upsertAppleAccount({
      appleId: 'revision@example.com',
      teamId: 'TEAM123',
      teamName: 'Revision Team',
      accountType: 'free',
      passwordEncrypted: '',
      cookiesJson: '{}',
      status: 'active',
    });
    db.saveIpa({
      id: 'ipa-1',
      filename: 'Demo.ipa',
      originalName: 'Demo.ipa',
      filePath: '/tmp/Demo.ipa',
      fileSize: 1,
      bundleId: 'com.example.demo',
      bundleName: 'Demo',
      bundleVersion: '1',
      bundleShortVersion: '1.0',
      minOsVersion: null,
      iconData: null,
      entitlements: {},
      warnings: [],
      extensions: [],
      uploadedAt: '2026-01-01T00:00:00.000Z',
    });

    const updatedAt = '2026-01-01T00:00:00.000Z';
    const job = {
      id: 'job-1',
      accountId,
      ipaId: 'ipa-1',
      deviceUdid: 'device-1',
      includeExtensions: false,
      bundleIdStrategy: 'randomized' as const,
      customDisplayName: null,
      receiptAppName: 'Demo',
      operation: 'install' as const,
      installedAppId: null,
      outcomeReconciledAt: null,
      status: 'queued' as const,
      currentStep: null,
      steps: [],
      error: null,
      revision: 0,
      createdAt: updatedAt,
      updatedAt,
    };
    db.createJob(job);

    expect(db.getJob(job.id)).toMatchObject({ status: 'queued', revision: 0 });
    db.close();

    // Recreate the persisted shape of a schema-12 database and verify that
    // migration 13 backfills existing rows before the application reads them.
    const schema12 = new BetterSqlite3(dbPath);
    schema12.exec('ALTER TABLE jobs DROP COLUMN revision');
    schema12.prepare("UPDATE settings SET value = '12' WHERE key = 'schema_version'").run();
    schema12.close();

    const migrated = new Database(dbPath, encryption);
    expect(migrated.getSetting('schema_version')).toBe(String(SCHEMA_VERSION));
    expect(migrated.getJob(job.id)).toMatchObject({ status: 'queued', revision: 0 });

    const firstUpdate = { ...job, status: 'running' as const };
    migrated.updateJob(firstUpdate);
    expect(firstUpdate.revision).toBe(1);
    expect(migrated.getJob(job.id)).toMatchObject({ status: 'running', revision: 1 });

    // This copy intentionally carries the stale creation revision. The SQL
    // increment must advance the persisted value instead of trusting it.
    const staleUpdate = { ...job, status: 'waiting_2fa' as const };
    migrated.updateJob(staleUpdate);
    expect(staleUpdate.revision).toBe(2);
    expect(migrated.getJob(job.id)).toMatchObject({ status: 'waiting_2fa', revision: 2 });

    migrated.markJobOutcomeReconciled(job.id, updatedAt);
    expect(migrated.getJob(job.id)).toMatchObject({ outcomeReconciledAt: updatedAt, revision: 3 });
    migrated.close();
  });

  it('keeps unkeyed jobs distinct while atomically replaying keyed contenders and aliases', async () => {
    const { db, dbPath } = await makeDatabase();
    const accountId = db.upsertAppleAccount({
      appleId: 'idempotency@example.com',
      teamId: 'TEAM456',
      teamName: 'Idempotency Team',
      accountType: 'free',
      passwordEncrypted: '',
      cookiesJson: '{}',
      status: 'active',
    });
    db.saveIpa({
      id: 'ipa-idempotent',
      filename: 'Demo.ipa',
      originalName: 'Demo.ipa',
      filePath: '/tmp/Demo.ipa',
      fileSize: 1,
      bundleId: 'com.example.idempotent',
      bundleName: 'Demo',
      bundleVersion: '1',
      bundleShortVersion: '1.0',
      minOsVersion: null,
      iconData: null,
      entitlements: {},
      warnings: [],
      extensions: [],
      uploadedAt: '2026-01-01T00:00:00.000Z',
    });

    const makeJob = (id: string) => ({
      id,
      accountId,
      ipaId: 'ipa-idempotent',
      deviceUdid: 'device-idempotent',
      includeExtensions: false,
      bundleIdStrategy: 'randomized' as const,
      customDisplayName: null,
      receiptAppName: 'Demo',
      operation: 'install' as const,
      installedAppId: null,
      outcomeReconciledAt: null,
      status: 'queued' as const,
      currentStep: null,
      steps: [],
      error: null,
      revision: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    db.createJob(makeJob('unkeyed-1'));
    db.createJob(makeJob('unkeyed-2'));

    const fingerprint = '[1,"install","ipa-idempotent"]';
    const [first, contender] = await Promise.all([
      Promise.resolve().then(() => db.admitJob(
        makeJob('keyed-winner'),
        JOB_ADMISSION_LIMITS,
        { key: 'request-key-1', commandFingerprint: fingerprint },
      )),
      Promise.resolve().then(() => db.admitJob(
        makeJob('keyed-contender'),
        JOB_ADMISSION_LIMITS,
        { key: 'request-key-1', commandFingerprint: fingerprint },
      )),
    ]);

    expect([first.disposition, contender.disposition].sort()).toEqual(['created', 'replayed']);
    const durableIds = [first, contender]
      .filter((result) => result.disposition === 'created' || result.disposition === 'replayed')
      .map((result) => result.job.id);
    expect(new Set(durableIds)).toEqual(new Set(['keyed-winner']));
    expect(db.listJobs(undefined, -1).map((job) => job.id)).toEqual(
      expect.arrayContaining(['unkeyed-1', 'unkeyed-2', 'keyed-winner']),
    );
    expect(db.getJob('keyed-contender')).toBeNull();

    expect(db.admitJob(
      makeJob('conflicting-contender'),
      JOB_ADMISSION_LIMITS,
      {
        key: 'request-key-1',
        commandFingerprint: '[1,"refresh","ipa-idempotent"]',
      },
    )).toEqual({ disposition: 'conflict' });

    const active = makeJob('active-without-key');
    db.createJob(active);
    expect(db.bindJobIdempotencyKey(active.id, 'coalesced-key', fingerprint)).toMatchObject({
      disposition: 'replayed',
      job: { id: active.id },
    });
    expect(db.lookupIdempotentJob('coalesced-key', fingerprint)).toMatchObject({
      disposition: 'replayed',
      job: { id: active.id },
    });

    // A file in use cannot be deleted, so the jobs end first.
    for (const job of db.listJobs(undefined, -1)) db.updateJob({ ...job, status: 'completed' });
    db.deleteIpa('ipa-idempotent');
    expect(db.lookupIdempotentJob('request-key-1', fingerprint)).toMatchObject({
      disposition: 'replayed',
      job: { id: 'keyed-winner' },
    });

    db.close();
    const raw = new BetterSqlite3(dbPath, { readonly: true });
    const jobIndexes = raw.pragma('index_list(jobs)') as Array<{ name: string; unique: number }>;
    expect(jobIndexes).toContainEqual(expect.objectContaining({
      name: 'idx_jobs_idempotency_key',
      unique: 1,
    }));
    expect((raw.prepare('SELECT COUNT(*) AS count FROM jobs WHERE idempotency_key IS NULL').get() as any).count)
      .toBe(2);
    raw.close();
  });
});
