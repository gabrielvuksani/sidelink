// When somebody sets the clock, what SideLink noted about Apple moves along, and what it notes after that does not.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Database } from '../src/server/state/database';
import { createEncryptionProvider } from './support/encryption';
import { noteSignIn } from './support/sign-ins';
import { setClock } from './support/time';

let db: Database;
let folder: string;
const setDisk = (isFull: boolean) => (db as any).db.pragma(`query_only = ${isFull ? 1 : 0}`);
beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2027-01-05T10:00:00'), toFake: ['Date'] });
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-noted-'));
  db = new Database(path.join(folder, 'db.sqlite'), createEncryptionProvider('a made-up secret'));
});
afterEach(() => {
  db.close();
  vi.useRealTimers();
  fs.rmSync(folder, { recursive: true, force: true });
});

it.each([25 * 60, -25 * 60])('by %d minutes: the old one stays as long ago as it was, and the new one is now', (minutes) => {
  const notes = [
    { add: () => db.addCertificatePress('a'), list: () => db.listCertificatePresses('a') },
    { add: () => noteSignIn(db, 'a', { outcome: 'refused', isPause: true }), list: () => db.listAppleSignIns().map(({ sentAt }) => sentAt) },
    { add: () => {}, list: () => db.listAppleSignIns().map(({ pausedAt }) => pausedAt!) },
  ];
  for (const { add } of notes) add();
  vi.setSystemTime(Date.now() + 10 * 60_000);
  setClock(minutes);
  for (const { add } of notes) add();
  for (const { list } of notes) expect(list().map((at) => Date.now() - at).sort((a, b) => b - a)).toEqual([10 * 60_000, 0]);
});

it('what is about to go to Apple is on the disk itself first, and nothing else waits for that', () => {
  const sqlite = (db as any).db;
  const waits = () => [sqlite.pragma('synchronous', { simple: true }), sqlite.pragma('fullfsync', { simple: true })];
  const prepare = sqlite.prepare.bind(sqlite);
  const seen: Array<[string, unknown]> = [];
  vi.spyOn(sqlite, 'prepare').mockImplementation(((sql: string) => {
    const statement = prepare(sql);
    if (/^INSERT/.test(sql)) { const run = statement.run.bind(statement); statement.run = (...values: unknown[]) => { seen.push([/INTO (\w+)/.exec(sql)![1], waits()]); return run(...values); }; }
    return statement;
  }) as never);
  noteSignIn(db, 'a');
  db.addCertificatePress('a');
  expect(seen).toEqual([['apple_sign_ins', [2, 1]], ['certificate_presses', [1, 0]]]);
  // Also when the disk takes nothing.
  setDisk(true);
  expect(() => noteSignIn(db, 'a')).toThrow();
  setDisk(false);
  expect(waits()).toEqual([1, 0]);
});

it('while the disk takes nothing people can still look, and nothing is noted beside times that are off', () => {
  noteSignIn(db, 'a');
  setDisk(true);
  setClock(-25 * 60);
  expect(db.listAppleSignIns()).toHaveLength(1);
  expect(db.listInstalledApps()).toEqual([]);
  expect(() => noteSignIn(db, 'a')).toThrow();
  setDisk(false);
  noteSignIn(db, 'a');
  expect(db.listAppleSignIns().map(({ sentAt }) => Date.now() - sentAt)).toEqual([0, 0]);
});
