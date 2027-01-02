// What the server and the desktop app use of npx/lib/folder.js.
import type BetterSqlite3 from 'better-sqlite3';
import type { RunningNote } from '../server/utils/only-one';

export const BACKUPS: string;
export const DATABASE: string;
export const LOCK: string;
export const NOTE: string;
export const STOP: string;
/** What lies in STOP to end the SideLink with this number. */
export function stopRequest(id: string): string;
/** The name of SideLink in the key store. */
export const SERVICE: string;
/** The entry that all folders from before 0.9.0 have. */
export const SHARED: string;

/** The person has to change something about a folder first. The message says what. */
export class FolderError extends Error { constructor(message: string, place?: string | string[]); }
export function cannotUse(folder: string, reason: unknown): FolderError;

/** Damaged databases that SideLink put aside. */
export function backupsIn(data: string): string[];
export function isDatabase(file: string): boolean;
/** What lies at the name of the database, together with what is beside it. `begun`: by a first start that was cut off. */
export type DatabaseKind = 'nothing' | 'own' | 'linked' | 'begun' | 'other';
export function databaseAt(file: string): DatabaseKind;
/** Before anybody opens it. Throws when it, or a file that SQLite uses with it, is not SideLink's. */
export function checkDatabase(file: string): Exclude<DatabaseKind, 'other'>;
/** The end of each name that SQLite uses beside a database. */
export const SIDES: string[];
/** The first name that nothing has yet. `nameAt` gets the time, and `sides` are what else has to be free with it. */
export function freeName(nameAt: (at: number) => string, sides?: string[]): string;
/** Behind every link. */
export function realPlace(file: string): string;
export function isSame(one: string, other: string): boolean;
/** The folder for app files when somebody chose another one than SideLink's own, or null. Throws when they cannot be there. */
export function chosenUploads(data: string): string | null;
/** Makes a folder that only SideLink fills and empties. Throws when somebody else has one under that name. */
export function makeFolder(folder: string): void;
/** What to tell when something of somebody else has a name that SideLink needs. */
export function isTaken(place: string): FolderError;
/** Takes the mark away, and the folder when nothing else is in it. */
export function giveUpFolder(folder: string): void;
/** Only when nothing is in it. */
export function deleteEmpty(folder: string): void;
export function hasData(data: string): boolean;
export function namesIn(folder: string): string[];
/** What is in a plain file. Null for everything else, also for a link. */
export function textOf(file: string): string | null;
/** All of it or nothing. */
export function writeWhole(file: string, contents: string | Buffer): void;

/** The first of these settings that somebody has set. An empty one is none. */
export function readSetting(names: string[], env?: NodeJS.ProcessEnv): string | undefined;
/** The folder of the desktop app, and of `npx sidelink` when nobody chose another one. */
export function usualDataFolder(): string;
/** Whether the desktop app is open, of any version. */
export function isAppOpen(): boolean;
export function numberOf(file: string): string | null;
export function readNote(data: string): RunningNote | null;
export function clearNotes(data: string): void;
export function isBusy(error: unknown): boolean;
/** Throws when somebody has it: isBusy. */
export function takeLock(Sqlite: typeof BetterSqlite3, data: string, waitMs: number): BetterSqlite3.Database;
/** The lock file goes too when nobody needs it any more. */
export function letGo(lock: BetterSqlite3.Database, data: string, takesFile: boolean): void;
/** Whether somebody holds the lock of this folder. Looking changes nothing. */
export function isHeld(Sqlite: typeof BetterSqlite3, data: string): boolean;

/** Whether the settings say that nobody may touch the key store. */
export function isLeftAlone(env?: NodeJS.ProcessEnv): boolean;
export interface KeyMark {
  /** The line about the key that counts, as it is in the mark. */
  active: string | null;
  /** Null without a mark, and while the key is being made. */
  fingerprint: string | null;
  kind: 'own' | 'shared' | 'none';
  /** The entry that only this folder has, also when its key never got there. */
  own: string | null;
  /** Whether something was locked with that entry. */
  isUsed: boolean;
  /** Entries that nothing needs, and that the key store can still have. */
  old: string[];
}
export function readMark(data: string): KeyMark;
/** Keeps the old entries, unless they are given too. */
export function writeMark(data: string, active: string | null, old?: string[]): void;
/** Says whether the key store has let go of that entry. Null when nobody may ask it. */
export type DeleteEntry = ((entry: string) => Promise<boolean>) | null;
/** Returns the entries that stay. Writes nothing once the folder is not held any more. */
export function forgetOldKeys(data: string, deleteEntry: DeleteEntry, isHeld?: () => boolean): Promise<string[]>;
