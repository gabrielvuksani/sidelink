import fs from 'node:fs';
import path from 'node:path';
import BetterSqlite3 from 'better-sqlite3';

/** A new database as the released version 0.8.6 made it. Nothing looks whether its rows belong together, as in a damaged one. */
export function makeReleasedDatabase(file: string, fill: (db: BetterSqlite3.Database) => void): void {
  const db = new BetterSqlite3(file);
  db.pragma('foreign_keys = OFF');
  db.exec(fs.readFileSync(path.join(__dirname, 'database-0.8.6.sql'), 'utf8'));
  fill(db);
  db.close();
}
