// Somebody's database from the released version 0.8.6 has to open, also when rows in it lost what they belong to.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import BetterSqlite3 from 'better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { Database, SCHEMA_VERSION } from '../src/server/state/database';
import { createEncryptionProvider } from './support/encryption';
import { makeReleasedDatabase } from './support/released-database';

// Old lines of a task that has ended are deleted anyway.
const AT = new Date(Date.now() - 86_400_000).toISOString();
const LATER = '2099-01-01T00:00:00.000Z';
let root: string;
let file: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-old-database-'));
  file = path.join(root, 'sidelink.sqlite');
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
const open = () => new Database(file, createEncryptionProvider('a made-up secret'));

/** One of everything that belongs to something else, for what is there and for what is gone. */
function fill(db: BetterSqlite3.Database): void {
  db.exec(`INSERT INTO apple_accounts (id, apple_id, team_id, team_name, created_at) VALUES ('here', 'owner@example.com', 'TEAM', 'Personal', '${AT}');`);
  for (const account of ['here', 'gone']) {
    db.exec(`
      INSERT INTO certificates VALUES ('certificate ${account}', '${account}', 'TEAM', '1', 'c', 'PEM', 'KEY', '1', '${LATER}', NULL, '${AT}');
      INSERT INTO app_ids VALUES ('id 1 ${account}', '${account}', 'TEAM', '1', 'com.saved', 'Notes', 'com.notes', '${AT}'), ('id 2 ${account}', '${account}', 'TEAM', '2', 'com.saved', 'Notes', 'com.notes', '${LATER}');
      INSERT INTO provisioning_profiles VALUES ('profile ${account}', '${account}', 'TEAM', '1', 'id 2 ${account}', 'com.saved', '', NULL, '${LATER}', '${AT}'), ('profile of no app id ${account}', '${account}', 'TEAM', '2', 'gone', 'com.saved', '', NULL, '${LATER}', '${AT}');
      INSERT INTO device_registrations VALUES ('phone ${account}', '${account}', 'TEAM', 'phone', '1', 'Phone', '${AT}');
      INSERT INTO bundle_id_mappings VALUES ('mapping ${account}', '${account}', 'TEAM', 'phone', 'com.notes', 'com.saved', 'randomized', 'Notes', '${AT}');
      INSERT INTO installed_apps VALUES ('app ${account}', 'phone', '${account}', 'gone', 'active', 'com.saved', 'com.notes', 'Notes', '7', 'certificate ${account}', 'profile ${account}', '', '${AT}', '${LATER}', NULL, 0);
      INSERT INTO jobs VALUES ('job ${account}', 'gone', 'phone', '${account}', 'completed', NULL, '[]', NULL, '${AT}', '${AT}', 0, 'randomized', NULL);
      INSERT INTO job_logs VALUES ('line 1 ${account}', 'job ${account}', NULL, 'info', 'first', NULL, '${AT}'), ('line 2 ${account}', 'job ${account}', NULL, 'info', 'second', NULL, '${AT}');
    `);
  }
  db.exec(`INSERT INTO job_logs VALUES ('lost 1', 'deleted', NULL, 'info', 'lost', NULL, '${AT}'), ('lost 2', 'deleted', NULL, 'info', 'lost', NULL, '${AT}'), ('lost 3', 'another', NULL, 'info', 'lost', NULL, '${AT}');`);
}

it.each(['from 0.8.6', 'after an update that stopped there'])('opens when log lines have lost their task, says how many it left out and keeps the others: %s', (from) => {
  makeReleasedDatabase(file, fill);
  if (from !== 'from 0.8.6') {
    // Each step is saved on its own, so the update that could not go on left the database at step 14.
    const old = new BetterSqlite3(file);
    for (const column of ["operation TEXT NOT NULL DEFAULT 'install'", 'installed_app_id TEXT', 'outcome_reconciled_at TEXT', 'revision INTEGER NOT NULL DEFAULT 0', 'idempotency_key TEXT']) old.exec(`ALTER TABLE jobs ADD COLUMN ${column}`);
    old.exec("CREATE TABLE job_idempotency_receipts (idempotency_key TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE, command_fingerprint TEXT NOT NULL, created_at TEXT NOT NULL); UPDATE settings SET value = '14' WHERE key = 'schema_version'");
    old.close();
  }
  for (const time of ['first', 'second']) {
    const db = open();
    expect(db.getSetting('schema_version'), time).toBe(String(SCHEMA_VERSION));
    expect(db.prepare('SELECT job_id, sequence, message FROM job_logs ORDER BY job_id, sequence').all()).toEqual(['gone', 'here'].flatMap((account) => [
      { job_id: `job ${account}`, sequence: 1, message: 'first' }, { job_id: `job ${account}`, sequence: 2, message: 'second' }]));
    expect(db.listLogs().filter(({ code }) => code === 'TASK_LOG_WITHOUT_TASK')).toEqual([expect.objectContaining({ level: 'warn', message: 'Log lines of tasks that are no longer in SideLink were left out: 3' })]);
    // Nothing else is lost, whether what it belongs to is there or not.
    expect(db.prepare('SELECT (SELECT COUNT(*) FROM installed_apps) AS apps, (SELECT COUNT(*) FROM jobs) AS jobs, (SELECT COUNT(*) FROM certificates) AS certificates, (SELECT COUNT(*) FROM provisioning_profiles) AS profiles').get())
      .toEqual({ apps: 2, jobs: 2, certificates: 2, profiles: 4 });
    db.close();
  }
});

it('says nothing about left out lines when none were', () => {
  makeReleasedDatabase(file, () => {});
  const db = open();
  expect(db.listLogs()).toEqual([]);
  db.close();
});
