// What shows that a data folder is SideLink's, as small as it can be.
import fs from 'node:fs';
import path from 'node:path';
import BetterSqlite3 from 'better-sqlite3';

export const KEY_NUMBER = '01234567-89ab-4cde-8f01-23456789abcd';
/** The mark of a key, for example with ` ${KEY_NUMBER}` or ` none`. */
export const keyMark = (more = '') => `${'ab'.repeat(32)}${more}`;

/** A database that knows these app files, and puts them into `uploads`. */
export function saveData(folder: string, appFiles: Record<string, string> = {}): void {
  fs.mkdirSync(path.join(folder, 'uploads'), { recursive: true });
  const db = new BetterSqlite3(path.join(folder, 'sidelink.sqlite'));
  db.exec('CREATE TABLE IF NOT EXISTS apple_accounts (id TEXT); CREATE TABLE IF NOT EXISTS ipas (filename TEXT, file_size INTEGER);');
  for (const [name, content] of Object.entries(appFiles)) {
    fs.writeFileSync(path.join(folder, 'uploads', name), content);
    db.prepare('INSERT INTO ipas VALUES (?, ?)').run(name, Buffer.byteLength(content));
  }
  db.close();
}

/** As a crash leaves a database, or a copy of an open one: what is new is only in the file beside it, `-wal` or `-journal`. */
export function saveCrashed(file: string, statements: string[], beside: '-wal' | '-journal' = '-wal'): void {
  const source = `${file}.made-here`;
  const db = new BetterSqlite3(source);
  if (beside === '-wal') db.pragma('journal_mode = WAL');
  for (const statement of statements) db.exec(statement);
  // What a change is about to take away is in there first.
  if (beside === '-journal') db.exec('CREATE TABLE gone (one TEXT); DROP TABLE gone; VACUUM; BEGIN; ' + db.prepare('SELECT name FROM sqlite_master').pluck().all().map((name) => `DROP TABLE "${String(name)}";`).join(' '));
  const last = fs.readFileSync(source + beside);
  if (beside === '-journal') db.exec('COMMIT');
  fs.copyFileSync(source, file);
  fs.writeFileSync(file + beside, last);
  db.close();
  for (const side of ['', '-wal', '-shm', '-journal']) fs.rmSync(source + side, { force: true });
}

/** As somebody does who only looks. What was beside it is in it after that. */
export function openOnce(file: string): void {
  const db = new BetterSqlite3(file);
  db.prepare('SELECT count(*) FROM sqlite_master').get();
  db.close();
  if (fs.existsSync(`${file}-wal`)) throw new Error('It did not move');
}

/** What src/server/state/database.ts writes into a new database, one after the other, before the table that shows whose it is. */
export function firstTables(): string[] {
  const code = fs.readFileSync(path.resolve(__dirname, '../../src/server/state/database.ts'), 'utf8');
  const [all] = code.split('CREATE TABLE IF NOT EXISTS apple_accounts')[0]!.split(/(?=CREATE TABLE IF NOT EXISTS settings)/).slice(-1);
  return all!.split(';').map((one) => one.trim()).filter(Boolean);
}

/** Every app file there, also half of one. */
export const uploadsIn = (ctx: { uploadDir: string; unfinishedDir: string }): string[] => [
  ...fs.readdirSync(ctx.uploadDir).filter((name) => name !== 'unfinished'),
  ...fs.readdirSync(ctx.unfinishedDir).filter((name) => name !== 'made-by-sidelink.txt'),
];
