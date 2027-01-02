// One damaged value in the database must not stop everything that is beside it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { recoverStalledJobs } from '../src/server/pipeline';
import { Database } from '../src/server/state/database';
import type { InstallJob } from '../src/shared/types';
import { createEncryptionProvider } from './support/encryption';

const NOW = '2026-06-01T00:00:00.000Z';
const logs = { info() {}, warn() {}, error() {}, debug() {} } as any;
let root: string;
let db: Database;
let accountId: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-damaged-'));
  db = new Database(path.join(root, 'test.sqlite'), createEncryptionProvider('a made-up secret'));
  accountId = db.upsertAppleAccount({ appleId: 'owner@example.com', teamId: 'TEAM', teamName: 'Personal', accountType: 'free', status: 'active', passwordEncrypted: 'x', cookiesJson: '[]' });
});
afterEach(() => {
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

const step = { name: 'validate' as const, status: 'running' as const, startedAt: NOW, completedAt: null, error: null };
const job = (id: string): InstallJob => ({
  id, accountId, ipaId: null, deviceUdid: 'phone', includeExtensions: false, bundleIdStrategy: 'randomized', customDisplayName: null, receiptAppName: 'Notes',
  operation: 'install', installedAppId: null, outcomeReconciledAt: null, status: 'running', currentStep: 'validate', steps: [step], error: null, revision: 0, createdAt: NOW, updatedAt: NOW,
});

it.each(['{}', '5', '"validate"', '[null]', '[{"name":"validate"}]', '[{'])('a job with the steps %s ends like the others when SideLink starts', (steps) => {
  for (const id of ['damaged', 'good']) db.createJob(job(id));
  db.prepare("UPDATE jobs SET steps_json = ? WHERE id = 'damaged'").run(steps);
  expect(recoverStalledJobs(db, logs)).toBe(2);
  const ended = { status: 'failed', error: expect.stringMatching(/Start it again/) };
  expect(db.getJob('damaged')).toMatchObject({ ...ended, steps: [] });
  expect(db.getJob('good')).toMatchObject({ ...ended, steps: [{ name: 'validate', status: 'failed' }] });
});

it('reads everything else in a row with a damaged value', () => {
  db.createJob(job('job'));
  db.appendJobLog({ id: 'line', jobId: 'job', step: null, level: 'info', message: 'Hello', meta: { a: 1 }, at: NOW });
  db.appendLog({ id: 'log', level: 'info', code: 'X', message: 'Hello', meta: { a: 1 }, at: NOW });
  db.saveIpa({ id: 'ipa', filename: 'a.ipa', originalName: 'a.ipa', filePath: 'a.ipa', fileSize: 1, bundleId: 'com.a', bundleName: 'Notes', bundleVersion: '7', bundleShortVersion: '1.2', minOsVersion: null, iconData: null,
    entitlements: { a: 1 }, warnings: ['old'], extensions: [{ bundleId: 'com.a.x', name: 'X' }], uploadedAt: NOW });
  const app = db.upsertInstalledApp({ ipaId: 'ipa', accountId, deviceUdid: 'phone', status: 'active', bundleId: 'com.a', originalBundleId: 'com.a', appName: 'Notes', appVersion: '7',
    certificateId: 'c', profileId: 'p', signedIpaPath: '', installedAt: NOW, expiresAt: NOW, installRecipe: null });
  expect(db.getIpa('ipa')).toMatchObject({ entitlements: { a: 1 }, warnings: ['old'], extensions: [{ name: 'X' }] });
  expect([db.listJobLogs('job')[0].meta, db.listLogs()[0].meta]).toEqual([{ a: 1 }, { a: 1 }]);

  for (const [table, column] of [['jobs', 'verification_json'], ['job_logs', 'meta'], ['logs', 'meta'], ['installed_apps', 'verification_json'], ['ipas', 'entitlements'], ['ipas', 'warnings'], ['ipas', 'extensions']]) {
    db.prepare(`UPDATE ${table} SET ${column} = '{"half'`).run();
  }
  expect(db.listJobs()).toMatchObject([{ id: 'job', verification: null }]);
  expect(db.listJobLogs('job')).toMatchObject([{ message: 'Hello', meta: null }]);
  expect(db.listLogs()).toMatchObject([{ message: 'Hello', meta: null }]);
  expect(db.getInstalledApp(app)).toMatchObject({ appName: 'Notes', verification: null });
  expect(db.listIpas()).toMatchObject([{ bundleName: 'Notes', entitlements: {}, warnings: [], extensions: [] }]);
});
