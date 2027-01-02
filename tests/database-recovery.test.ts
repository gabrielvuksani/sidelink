import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Database, DatabaseQuarantinedError, isRecoverableDatabaseCorruption } from '../src/server/state/database';
import { backupsIn } from '../src/shared/folder';
import type { EncryptionProvider } from '../src/server/types';
import { canLink } from './support/can-link';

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

const TABLES = 'SQLite format 3\0 damaged, CREATE TABLE apple_accounts (';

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
    const dbPath = path.join(root, 'sidelink.sqlite');
    await fs.mkdir(dbPath);

    expect(() => new Database(dbPath, encryption)).toThrow();
    expect((await fs.stat(dbPath)).isDirectory()).toBe(true);
    await expect(fs.access(path.join(root, 'corrupt-backups'))).rejects.toThrow();
  });

  it('quarantines confirmed corruption and refuses silent replacement on this and later startups', async () => {
    const root = await makeRoot();
    const dbPath = path.join(root, 'sidelink.sqlite');
    await fs.writeFile(dbPath, TABLES);

    expect(() => new Database(dbPath, encryption)).toThrow(DatabaseQuarantinedError);
    await expect(fs.access(dbPath)).rejects.toThrow();
    expect(() => new Database(dbPath, encryption)).toThrow(DatabaseQuarantinedError);
    await expect(fs.access(dbPath)).rejects.toThrow();

    const backups = await fs.readdir(path.join(root, 'corrupt-backups'));
    expect(backups.some((name) => name.startsWith('sidelink.sqlite.'))).toBe(true);
  });

  // The second one looks like a new one until SQLite opens it.
  it.each(['nothing of SideLink can be seen', `SQLite format 3\0${'\0'.repeat(84)}\r${'\0'.repeat(500)}`])('leaves one where it is that nobody could recognise later, however often it starts: %j', async (content) => {
    const root = await makeRoot();
    const dbPath = path.join(root, 'sidelink.sqlite');
    await fs.writeFile(dbPath, content);
    for (let start = 0; start < 2; start += 1) expect(() => new Database(dbPath, encryption)).toThrow('sidelink.sqlite is not from SideLink, or it is too damaged to tell.');
    expect([await fs.readdir(root), await fs.readFile(dbPath, 'utf8')]).toEqual([['sidelink.sqlite'], content]);
  });
});

it.each(['my own copy', 'SQLite format 3\0 CREATE TABLE apple_accounts ('])('starts beside a copy that somebody put there under another name: %j', async (content) => {
  const root = await makeRoot();
  const mine = path.join(root, 'corrupt-backups', 'sidelink.sqlite.old');
  await fs.mkdir(path.dirname(mine));
  await fs.writeFile(mine, content);
  new Database(path.join(root, 'sidelink.sqlite'), encryption).close();
  expect(await fs.readFile(mine, 'utf8')).toBe(content);
});

it.skipIf(!canLink)('a damaged database on another disk stays there, and the person reads where it is and what to do, however often it starts', async () => {
  const root = await makeRoot();
  const dbPath = path.join(root, 'sidelink.sqlite');
  const real = path.join(await fs.realpath(await makeRoot()), 'my.sqlite');
  await fs.writeFile(real, TABLES);
  await fs.symlink(real, dbPath);
  for (let start = 0; start < 2; start += 1) {
    expect(() => new Database(dbPath, encryption)).toThrow(`SideLink's database is damaged. SideLink left it as it is: ${real}. Bring back an older copy that works, then start SideLink again.\nIf you have no such copy, delete the link that leads to it: ${dbPath}. SideLink then starts empty.`);
  }
  expect([await fs.readdir(root), await fs.readFile(real, 'latin1')]).toEqual([['sidelink.sqlite'], TABLES]);
  await fs.unlink(dbPath);
  new Database(dbPath, encryption).close();
  expect(await fs.readFile(real, 'latin1')).toBe(TABLES);
});

/** As far as where SQLite counts what is in it, and not further. */
const CUT_OFF = Buffer.concat([Buffer.from('SQLite format 3\0'), Buffer.alloc(84), Buffer.from([13, 0])]);
it.each([['words', Buffer.from('not a sqlite database')], ['the beginning of one', CUT_OFF]])('a file that is not a database of SideLink stays as it is, and the person reads why: %s', async (_what, original) => {
  const root = await makeRoot();
  const dbPath = path.join(root, 'sidelink.sqlite');
  await fs.writeFile(dbPath, original);
  const { createAppContextAsync } = await import('../src/server/context');
  await expect(createAppContextAsync({ dataDir: root })).rejects.toThrow('because it has other things in it. Nothing was changed.');
  await fs.writeFile(path.join(root, '.master-key.fp'), 'ab'.repeat(32));
  await expect(createAppContextAsync({ dataDir: root })).rejects.toThrow(/sidelink\.sqlite is not from SideLink, or it is too damaged to tell\. [^]*\nRename it, then try again\. SideLink then starts empty\. Your file stays as it is\.$/);
  expect(await fs.readFile(dbPath)).toEqual(original);
  expect((await fs.readdir(root)).sort()).toEqual(['.master-key.fp', 'sidelink.sqlite']);
});

describe('a damaged database beside something of somebody else in the folder for those', () => {
  const at = '2026-12-31T10:00:00.000Z';
  const LETTER = 'a letter to my grandmother';
  async function damaged(content: string) {
    const root = await makeRoot();
    const dbPath = path.join(root, 'sidelink.sqlite');
    const letter = path.join(root, 'corrupt-backups', 'sidelink.sqlite.2026-12-31T10-00-00-000Z');
    await fs.mkdir(path.dirname(letter));
    await fs.writeFile(letter, LETTER);
    await fs.writeFile(dbPath, content);
    return { root, dbPath, letter };
  }
  afterEach(() => { vi.useRealTimers(); });

  it('is put aside without making the other one SideLink\'s, or writing over it', async () => {
    const { root, dbPath, letter } = await damaged(TABLES);
    // The same moment, as after somebody has set the clock back.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(at) });
    expect(() => new Database(dbPath, encryption)).toThrow(DatabaseQuarantinedError);
    const mine = `${letter.slice(0, -4)}001Z`;
    expect(backupsIn(root)).toEqual([mine]);
    expect([await fs.readFile(letter, 'utf8'), await fs.readFile(mine, 'latin1')]).toEqual([LETTER, TABLES]);
    expect(() => new Database(dbPath, encryption)).toThrow(DatabaseQuarantinedError);
  });

  it.skipIf(!canLink)('is put aside without writing over a link that leads nowhere', async () => {
    const { root, dbPath, letter } = await damaged(TABLES);
    await fs.unlink(letter);
    await fs.symlink(path.join(root, 'on a disk that is away'), letter);
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(at) });
    expect(() => new Database(dbPath, encryption)).toThrow(DatabaseQuarantinedError);
    expect([(await fs.lstat(letter)).isSymbolicLink(), backupsIn(root)]).toEqual([true, [`${letter.slice(0, -4)}001Z`]]);
  });

  it('stays where it is when that folder is a file or a link, and the person reads what is in the way', async () => {
    const { root, dbPath, letter } = await damaged(TABLES);
    const place = path.dirname(letter);
    const elsewhere = path.join(await makeRoot(), 'mine');
    await fs.rename(place, elsewhere);
    for (const make of [() => fs.writeFile(place, LETTER), () => fs.symlink(elsewhere, place, 'junction')]) {
      await make();
      expect(() => new Database(dbPath, encryption)).toThrow(/corrupt-backups is not from SideLink, [^]*\nRename it, then try again\.$/);
      expect([await fs.readFile(dbPath, 'latin1'), await fs.readdir(elsewhere)]).toEqual([TABLES, [path.basename(letter)]]);
      await fs.unlink(place);
    }
    expect(await fs.readdir(root)).toEqual(['sidelink.sqlite']);
  });
});
