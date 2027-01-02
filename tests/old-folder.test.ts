// Somebody's data folder from the released version 0.8.6: it opens, and it can be removed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { makeReleasedDatabase } from './support/released-database';
const login = require('../npx/lib/login.js');
const { remove } = require('../npx/lib/remove.js');

let root: string;
let data: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-old-folder-'));
  data = path.join(root, 'sidelink');
  vi.stubEnv('SIDELINK_DATA_DIR', data);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(login.system, 'run').mockReturnValue({ status: 1, stdout: '', stderr: '' });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

/** As a new program, which does not know the key yet. */
const start = async (dataDir: string) => {
  vi.resetModules();
  const { createAppContextAsync } = await import('../src/server/context');
  return createAppContextAsync({ dataDir, allowPhysicalDeviceIO: false });
};

it.each([
  ['with its mark', (whole: string) => whole],
  ['without a mark', () => null],
  ['with a mark that was cut off', (whole: string) => whole.slice(0, 20)],
  ['with an empty mark', () => ''],
])('opens, keeps a damaged database that was put aside, and goes with all of it when somebody asks: %s', async (_what, mark) => {
  // The fingerprint of the key on this computer. 0.8.6 wrote only that.
  const other = path.join(root, 'other');
  (await start(other)).shutdown();
  const made = mark(fs.readFileSync(path.join(other, '.master-key.fp'), 'utf8').slice(0, 64));

  fs.mkdirSync(path.join(data, 'corrupt-backups'), { recursive: true });
  makeReleasedDatabase(path.join(data, 'sidelink.sqlite'), (db) => db.exec("INSERT INTO apple_accounts (id, apple_id, team_id, team_name, created_at) VALUES ('here', 'owner@example.com', 'TEAM', 'Personal', '2026-09-22')"));
  const backup = path.join(data, 'corrupt-backups', 'sidelink.sqlite.2026-09-22T10-11-12-131Z');
  fs.copyFileSync(path.join(data, 'sidelink.sqlite'), backup);
  fs.writeFileSync(path.join(data, 'window-state.json'), JSON.stringify({ x: 1, y: 2, width: 900, height: 700, isMaximized: false }, null, 2));
  if (made !== null) fs.writeFileSync(path.join(data, '.master-key.fp'), made);

  for (const time of ['first', 'second']) {
    const ctx = await start(data);
    expect(ctx.db.prepare('SELECT apple_id FROM apple_accounts').all(), time).toEqual([{ apple_id: 'owner@example.com' }]);
    ctx.shutdown();
  }
  expect(fs.existsSync(backup)).toBe(true);
  await remove({ withData: true });
  expect(fs.readdirSync(data)).toEqual(['window-state.json']);
});
