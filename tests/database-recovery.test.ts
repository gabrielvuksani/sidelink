import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Database, DatabaseQuarantinedError, isRecoverableDatabaseCorruption } from '../src/server/state/database';
import type { EncryptionProvider } from '../src/server/types';

const roots: string[] = [];
const encryption: EncryptionProvider = {
  encrypt: (value) => value,
  decrypt: (value) => value,
};

async function makeRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sidelink-database-recovery-'));
  roots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe('database recovery', () => {
  it('recognizes only SQLite corruption classes as recoverable', () => {
    expect(isRecoverableDatabaseCorruption({ code: 'SQLITE_CORRUPT' })).toBe(true);
    expect(isRecoverableDatabaseCorruption({ code: 'SQLITE_NOTADB' })).toBe(true);
    expect(isRecoverableDatabaseCorruption({ code: 'SQLITE_BUSY' })).toBe(false);
    expect(isRecoverableDatabaseCorruption({ code: 'SQLITE_CANTOPEN' })).toBe(false);
    expect(isRecoverableDatabaseCorruption({ code: 'ERR_DLOPEN_FAILED' })).toBe(false);
  });

  it('fails closed without moving a database path on a non-corruption open error', async () => {
    const root = await makeRoot();
    const dbPath = path.join(root, 'sidelink.db');
    await fs.mkdir(dbPath);

    expect(() => new Database(dbPath, encryption)).toThrow();
    expect((await fs.stat(dbPath)).isDirectory()).toBe(true);
    await expect(fs.access(path.join(root, 'corrupt-backups'))).rejects.toThrow();
  });

  it('quarantines confirmed corruption and refuses silent replacement on this and later startups', async () => {
    const root = await makeRoot();
    const dbPath = path.join(root, 'sidelink.db');
    await fs.writeFile(dbPath, 'not a sqlite database');

    expect(() => new Database(dbPath, encryption)).toThrow(DatabaseQuarantinedError);
    await expect(fs.access(dbPath)).rejects.toThrow();
    expect(() => new Database(dbPath, encryption)).toThrow(DatabaseQuarantinedError);
    await expect(fs.access(dbPath)).rejects.toThrow();

    const backups = await fs.readdir(path.join(root, 'corrupt-backups'));
    expect(backups.some((name) => name.startsWith('sidelink.db.'))).toBe(true);
  });
});

describe('desktop launcher corruption boundary', () => {
  it('stops before migration while leaving corrupt database bytes in place', async () => {
    const { spawnSync } = await import('node:child_process');
    const root = await makeRoot();
    const dbPath = path.join(root, 'sidelink.sqlite');
    const original = Buffer.from('not a sqlite database');
    await fs.writeFile(dbPath, original);
    const result = spawnSync(process.execPath, ['scripts/desktop-easy-launch.cjs', '--setup-only'], {
      cwd: process.cwd(), env: { ...process.env, SIDELINK_DATA_DIR: root }, encoding: 'utf8',
    });
    expect(result.status).not.toBe(0);
    // Most Windows computers do not have the tool that looks first. SideLink itself then finds the damage.
    const hasTool = !spawnSync('sqlite3', ['-version']).error;
    expect(result.stderr).toContain(hasTool ? 'automatic replacement is disabled' : "SideLink's database is damaged");
    expect(await fs.readFile(dbPath)).toEqual(original);
    await expect(fs.access(path.join(root, 'corrupt-backups'))).rejects.toThrow();
  }, 60_000);
});
