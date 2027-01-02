// ─── One SideLink At A Time ─────────────────────────────────────────
// The desktop app, npx sidelink and the web server can share a data folder.
// Two of them on it would sign and renew against each other. So each start
// takes a lock on the folder first, and leaves a note where its page is.

import BetterSqlite3 from 'better-sqlite3';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { cannotUse, clearNotes, deleteEmpty, FolderError, hasData, isAppOpen, isBusy, isHeld, isSame, letGo, LOCK, NOTE, numberOf, readNote, STOP, stopRequest, takeLock, textOf, usualDataFolder, writeWhole } from '../../shared/folder';
import { checkPlaces } from '../../shared/saved';

const LOOK_MS = 500;
/** Somebody can only be looking whether the folder is free. */
const LOOKS_TAKE_MS = 1_000;

export interface RunningNote {
  /** Another one for every start. See runningId(). */
  id: string;
  /** The lock it belongs to. A copy of the folder has another one, so there this note is about nobody. */
  lock: string | null;
  /** Null while it is still starting. */
  url: string | null;
  version: string;
  /** A renewal is scripts/renew-installed-app.ts: it has no page, listens to no stop and ends by itself. */
  startedBy: 'desktop' | 'npx' | 'web' | 'renewal';
}

export interface DataFolderHold {
  /** It runs now, and this is where its page is. */
  announce(url: string): void;
  /** Calls back once when `npx sidelink stop` or `remove` asks for it. */
  onStopRequest(stop: () => void): void;
  /** Nobody may write into the folder after that, also not something that only took long. */
  isHeld(): boolean;
  release(): void;
  /**
   * Ends this program at once. While the system waits for an answer about the
   * key, process.exit() would wait for that answer too.
   */
  endProgram(): void;
}

/** What a start says when another SideLink holds the folder. */
export class RunsAlreadyError extends Error {
  constructor(readonly url: string | null, readonly startedBy: RunningNote['startedBy'] | null = null) {
    super(startedBy === 'renewal' ? 'SideLink renews an app right now. Wait until that is done, then start it again.'
      : startedBy === null ? "Something else uses SideLink's data right now, such as a removal or a new password. Try again in a moment."
      : `SideLink already runs on this computer${url ? `: ${url}` : ''}`);
    this.name = 'RunsAlreadyError';
  }
}

/** The desktop app from before 0.9.0 is open. */
export class OldAppError extends Error {
  constructor() {
    super('The SideLink desktop app is open, and only one of the two can run.\nQuit the app, then start SideLink again. If you do not see it, open it once and quit it.');
    this.name = 'OldAppError';
  }
}

export class RemovedError extends FolderError {}

/** `npx sidelink remove` deletes that file first, so what was on its way then must not make the folder again. */
export function throwWhenRemoved(): void {
  const startFile = process.env.SIDELINK_STARTED_FROM;
  if (startFile && !fs.existsSync(startFile)) throw new RemovedError('`npx sidelink remove` took SideLink off this computer while it started.');
}

let ownId: string | null = null;

/**
 * The number in the note of this SideLink. /api/health says it too, so that
 * `npx sidelink` can tell the one of its own folder from any other at that
 * address. Everybody in the home network can read it, so nothing may ever be
 * allowed because somebody knows it.
 */
export const runningId = (): string | null => ownId;

/** `windowDir` is where the desktop app keeps its window. What is in there beside the data is not of somebody else. */
export interface Starter extends Pick<RunningNote, 'version' | 'startedBy'> { windowDir?: string }

/**
 * The one way to the data. It makes sure that the folder is SideLink's, and that
 * nobody else works there: the system frees the lock even after a crash. Something
 * short, which has no page and cannot be stopped, is nobody (`null`) and leaves no
 * note. Whatever it throws, the message says what to do.
 */
export function holdDataFolder(dataDir: string, who: Starter | null): DataFolderHold {
  const look = () => {
    throwWhenRemoved();
    checkPlaces(dataDir, who?.windowDir !== undefined && isSame(who.windowDir, dataDir));
    if (isOldAppOpen(dataDir, who)) throw new OldAppError();
  };
  // Now, so that nothing new comes into a folder that is not right. And with the lock in hand, because only then it stays true.
  look();
  let lock: BetterSqlite3.Database;
  try {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    lock = takeLock(BetterSqlite3, dataDir, LOOKS_TAKE_MS);
  } catch (error) {
    if (!isBusy(error)) {
      throwWhenRemoved();
      throw cannotUse(dataDir, error);
    }
    const note = readNote(dataDir);
    throw new RunsAlreadyError(note?.url ?? null, note?.startedBy ?? null);
  }
  try {
    clearNotes(dataDir);
    look();
  } catch (error) {
    // A removal had the lock until now. Then this one has made the file again, and maybe the folder.
    const isRemoved = error instanceof RemovedError;
    letGo(lock, dataDir, isRemoved && !hasData(dataDir));
    if (isRemoved) deleteEmpty(dataDir);
    throw error;
  }

  const id = crypto.randomUUID();
  if (who) ownId = id;
  const write = (url: string | null) => {
    if (!who || !lock.open) return;
    const { version, startedBy } = who;
    writeWhole(path.join(dataDir, NOTE), JSON.stringify({ id, lock: numberOf(path.join(dataDir, LOCK)), url, version, startedBy } satisfies RunningNote));
  };
  let onStop: (() => void) | undefined;
  write(null);
  const watch = setInterval(() => {
    if (!onStop || textOf(path.join(dataDir, STOP)) !== stopRequest(id)) return;
    clearInterval(watch);
    onStop();
  }, LOOK_MS);
  watch.unref();

  const hold: DataFolderHold = {
    announce: write,
    onStopRequest(stop) {
      onStop = stop;
    },
    isHeld: () => lock.open,
    release() {
      clearInterval(watch);
      if (!lock.open) return;
      clearNotes(dataDir);
      lock.close();
    },
    endProgram() {
      hold.release();
      process.kill(process.pid, 'SIGKILL');
    },
  };
  return hold;
}

/**
 * A desktop app from before 0.9.0 takes no lock, and its data can be in any
 * folder. But Electron marks the usual one while it is open. Only a newer app that
 * holds the lock there and says so itself counts as another. What runs from source
 * on a folder of its own has nothing to do with it.
 */
function isOldAppOpen(dataDir: string, who: Starter | null): boolean {
  if (who?.startedBy === 'desktop' || !isAppOpen()) return false;
  const usual = usualDataFolder();
  if ((who?.startedBy === 'web' || who?.startedBy === 'renewal') && !isSame(dataDir, usual)) return false;
  return !(readNote(usual)?.startedBy === 'desktop' && isHeld(BetterSqlite3, usual));
}
