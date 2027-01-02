import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { Writable } from 'node:stream';
import BetterSqlite3 from 'better-sqlite3';
import { SCHEMA_VERSION } from '../src/server/state/database';
import { recoverDashboardAdmin } from '../src/server/services/auth-service';

const USAGE = `Set a new password for a SideLink login. Your apps and Apple Accounts stay as they are.

  npm run auth:recover -- --db /absolute/path/to/sidelink.sqlite --username owner

Quit SideLink first. Enter the new password twice at the hidden prompt.
For a trusted password manager pipe, add --password-stdin (one line, no confirmation).
Passwords are never accepted in command arguments or environment variables.
The database has to exist already. This changes nothing else in it.`;

export interface RecoveryArguments {
  dbPath: string;
  username: string;
  passwordStdin: boolean;
}

export function parseRecoveryArguments(args: string[]): RecoveryArguments {
  let dbPath: string | undefined;
  let username: string | undefined;
  let passwordStdin = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--db' && dbPath === undefined) dbPath = args[++i];
    else if (arg === '--username' && username === undefined) username = args[++i];
    else if (arg === '--password-stdin' && !passwordStdin) passwordStdin = true;
    else throw new Error('SideLink does not know these options. See --help. Never put a password in the command.');
  }
  if (!dbPath || !path.isAbsolute(dbPath)) throw new Error('--db needs the full path of the database');
  if (!username || username.startsWith('--')) throw new Error('--username needs the username of the SideLink login');
  return { dbPath, username, passwordStdin };
}

/** Opens exactly the supplied file, without startup, migration, or keychain side effects. */
export async function recoverDashboardFile(dbPath: string, username: string, password: string): Promise<void> {
  if (!path.isAbsolute(dbPath)) throw new Error('Give the full path of the database');
  const stat = fs.statSync(dbPath);
  if (!stat.isFile()) throw new Error('There is no database at this path');
  if (process.getuid && stat.uid !== process.getuid()) {
    throw new Error('Run this as the user of this computer who owns the database');
  }

  const db = new BetterSqlite3(dbPath, { fileMustExist: true });
  try {
    const integrity = db.pragma('quick_check', { simple: true });
    if (integrity !== 'ok') throw new Error('The database is damaged. Nothing was changed');
    const row = db.prepare("SELECT value FROM settings WHERE key = 'schema_version'").get() as { value: string } | undefined;
    const version = Number(row?.value);
    if (!Number.isInteger(version) || version < 1 || version > SCHEMA_VERSION) {
      throw new Error('This database is from another version of SideLink. Use the command of that version');
    }
    // Fail before the password update if this is not a complete auth schema.
    db.prepare('SELECT id, username, password_hash, role FROM users LIMIT 0').all();
    db.prepare('SELECT user_id FROM sessions LIMIT 0').all();
    db.prepare('SELECT username FROM auth_attempts LIMIT 0').all();

    await recoverDashboardAdmin({
      prepare: (sql: string) => db.prepare(sql),
      runInTransaction: <T>(fn: () => T): T => db.transaction(fn).immediate(),
    }, username, password);
  } finally {
    db.close();
  }
}

function hiddenPassword(prompt: string): Promise<string> {
  if (!process.stdin.isTTY || !process.stderr.isTTY) {
    throw new Error('Run this in a terminal, or use --password-stdin');
  }
  const silentOutput = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const input = readline.createInterface({ input: process.stdin, output: silentOutput, terminal: true });
  // Enable readline's raw terminal mode before inviting input; otherwise a
  // sufficiently fast paste could be echoed by the terminal itself.
  process.stderr.write(prompt);
  return new Promise((resolve, reject) => {
    let answered = false;
    input.once('SIGINT', () => input.close());
    input.once('close', () => {
      process.stderr.write('\n');
      if (!answered) reject(new Error('Cancelled. Nothing was changed'));
    });
    input.question('', (answer) => {
      answered = true;
      input.close();
      resolve(answer);
    });
  });
}

async function passwordFromStdin(): Promise<string> {
  if (process.stdin.isTTY) throw new Error('--password-stdin needs a pipe. Leave it out to type the password');
  process.stdin.setEncoding('utf8');
  let input = '';
  for await (const chunk of process.stdin) {
    input += chunk.toString('utf8');
    if (Buffer.byteLength(input) > 1024) throw new Error('The password is too long');
  }
  const password = input.replace(/\r?\n$/, '');
  if (/[\r\n]/.test(password)) throw new Error('Give the password on one line');
  return password;
}

async function main(): Promise<void> {
  if (process.argv.slice(2).length === 1 && process.argv[2] === '--help') {
    console.log(USAGE);
    return;
  }
  const args = parseRecoveryArguments(process.argv.slice(2));
  const password = args.passwordStdin ? await passwordFromStdin() : await hiddenPassword('New SideLink password: ');
  if (!args.passwordStdin && password !== await hiddenPassword('Confirm new password: ')) {
    throw new Error('The passwords do not match. Nothing was changed');
  }
  await recoverDashboardFile(args.dbPath, args.username, password);
  console.log('The password is changed. This login is signed out everywhere.');
  console.log('Restart SideLink and sign in with the same username and your new password.');
}

if (require.main === module) {
  void main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'The password was not changed');
    process.exitCode = 1;
  });
}
