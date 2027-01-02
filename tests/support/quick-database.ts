// For files with hundreds of tests that each need a database of their own. Making one takes
// more than twenty steps, and each waits for the disk. So it is made once, and each test gets a copy.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Database } from '../../src/server/state/database';
import { createEncryptionProvider } from './encryption';

const open = (file: string) => new Database(file, createEncryptionProvider('a made-up secret'));
let empty: Buffer | undefined;

function makeEmpty(): Buffer {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-empty-'));
  try {
    const file = path.join(folder, 'empty.sqlite');
    open(file).close();
    return fs.readFileSync(file);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
}

/** Opens the database in this file, as after a restart. When there is none yet, it starts with an empty one. */
export function openQuickly(file: string): Database {
  if (!fs.existsSync(file)) fs.writeFileSync(file, empty ??= makeEmpty());
  const db = open(file);
  // Nothing here has to outlive a crash of the computer.
  db.prepare('PRAGMA synchronous = OFF').run();
  return db;
}
