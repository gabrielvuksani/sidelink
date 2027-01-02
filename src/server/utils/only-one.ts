// ─── One SideLink At A Time ─────────────────────────────────────────
// The desktop app, npx sidelink and the web server can share a data folder.
// Two of them on it would sign and renew against each other. So each start
// takes a lock on the folder first, and leaves a note where its page is.

import BetterSqlite3 from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { ensurePrivateDir } from './paths';

const LOCK_FILE = 'running.lock';
/** npx/lib/running.js reads this one. */
const NOTE_FILE = 'running.json';
/** npx/lib/running.js makes this one to ask for a stop. */
const STOP_FILE = 'running.stop';
const LOOK_MS = 500;

export interface RunningNote {
  /** Null while it is still starting. The file is then touched all the time, so that a crash does not look like a start. */
  url: string | null;
  version: string;
  startedBy: 'desktop' | 'npx' | 'web';
}

export interface DataFolderHold {
  /** It runs now, and this is where its page is. */
  announce(url: string): void;
  /** Calls back once when `npx sidelink stop` or `remove` asks for it. */
  onStopRequest(stop: () => void): void;
  /** A start that never announced itself leaves nothing behind. */
  release(): void;
  /**
   * Ends this program at once. While the system waits for an answer about the
   * key, process.exit() would wait for that answer too.
   */
  endProgram(): void;
}

/** What a start says when another SideLink holds the folder. */
export class RunsAlreadyError extends Error {
  constructor(readonly url: string | null) {
    super(`SideLink already runs on this computer${url ? `: ${url}` : ''}`);
    this.name = 'RunsAlreadyError';
  }
}

/** The folder cannot be written to, or it is on a drive that knows no locks. Then nobody can tell whether another SideLink uses it. */
export class DataFolderError extends Error {
  constructor(dataDir: string, reason: unknown) {
    super(`SideLink cannot use the folder ${dataDir} for its data: ${reason instanceof Error ? reason.message : String(reason)}.\nIt needs a folder on this computer that it may write to. SIDELINK_DATA_DIR says which one it takes.`);
    this.name = 'DataFolderError';
  }
}

/** Throws RunsAlreadyError when another SideLink runs on this folder. The system frees the lock even after a crash. */
export function holdDataFolder(dataDir: string, who: Omit<RunningNote, 'url'>): DataFolderHold {
  const madeFolder = !fs.existsSync(dataDir);
  const lockFile = path.join(dataDir, LOCK_FILE);
  const madeLock = !fs.existsSync(lockFile);
  let lock: BetterSqlite3.Database | undefined;
  try {
    ensurePrivateDir(dataDir);
    lock = new BetterSqlite3(lockFile, { timeout: 0 });
    lock.exec('BEGIN EXCLUSIVE');
  } catch (error) {
    lock?.close();
    if ((error as { code?: string }).code?.startsWith('SQLITE_BUSY')) throw new RunsAlreadyError(readPageAddress(dataDir));
    throw new DataFolderError(dataDir, error);
  }
  const held = lock;

  const note = path.join(dataDir, NOTE_FILE);
  const stopFile = path.join(dataDir, STOP_FILE);
  let announced = false;
  let onStop: (() => void) | undefined;
  const write = (url: string | null) => {
    // Renamed into place, so nobody reads half of it.
    fs.writeFileSync(`${note}.new`, JSON.stringify({ url, ...who } satisfies RunningNote), { mode: 0o600 });
    fs.renameSync(`${note}.new`, note);
  };
  // Left over from one that crashed.
  fs.rmSync(stopFile, { force: true });
  write(null);
  const watch = setInterval(() => {
    if (!announced) fs.utimesSync(note, new Date(), new Date());
    if (!onStop || !fs.existsSync(stopFile)) return;
    clearInterval(watch);
    onStop();
  }, LOOK_MS);
  watch.unref();

  const hold: DataFolderHold = {
    announce(url) {
      write(url);
      announced = true;
    },
    onStopRequest(stop) {
      onStop = stop;
    },
    release() {
      clearInterval(watch);
      if (!held.open) return;
      fs.rmSync(note, { force: true });
      fs.rmSync(stopFile, { force: true });
      held.close();
      if (announced) return;
      if (madeLock) fs.rmSync(lockFile, { force: true });
      if (madeFolder && fs.readdirSync(dataDir).length === 0) fs.rmdirSync(dataDir);
    },
    endProgram() {
      hold.release();
      process.kill(process.pid, 'SIGKILL');
    },
  };
  return hold;
}

/** Null while the other one is still starting. */
function readPageAddress(dataDir: string): string | null {
  try {
    return (JSON.parse(fs.readFileSync(path.join(dataDir, NOTE_FILE), 'utf8')) as RunningNote).url;
  } catch {
    return null;
  }
}
