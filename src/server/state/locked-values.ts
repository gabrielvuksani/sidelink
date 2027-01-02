// Reads the values in a saved database that only the right key can open, before
// anything else opens that file.
import BetterSqlite3 from 'better-sqlite3';
import { checkDatabase } from '../../shared/folder';
import { DatabaseDamagedError, isRecoverableDatabaseCorruption } from './database';

const LOCKED = [
  ['apple_accounts', 'password_encrypted'],
  ['certificates', 'private_key_pem_enc'],
  ['certificate_requests', 'private_key_pem_enc'],
] as const;

/** Empty for a database that is not there yet or holds no secrets. Throws when it cannot be read. */
export function readLockedValues(file: string): string[] {
  if (checkDatabase(file) === 'nothing') return [];
  let db: BetterSqlite3.Database | undefined;
  try {
    const opened = db = new BetterSqlite3(file, { fileMustExist: true });
    const hasTable = opened.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?");
    return LOCKED.filter(([table]) => hasTable.get(table)).flatMap(([table, column]) =>
      opened.prepare(`SELECT ${column} FROM ${table} WHERE ${column} <> ''`).pluck().all() as string[]);
  } catch (error) {
    throw isRecoverableDatabaseCorruption(error) ? new DatabaseDamagedError(file) : error;
  } finally {
    db?.close();
  }
}
