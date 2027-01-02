// What the server and the desktop app use of npx/lib/saved.js.
import type BetterSqlite3 from 'better-sqlite3';
import type { DeleteEntry } from './folder';

/** Before SideLink writes anything. Throws when the folder, or a name there that SideLink needs, is somebody else's. */
export function checkPlaces(data: string, isOfWindow?: boolean): void;
/** Throws when something speaks against deleteData(), before anything else goes. */
export function checkDeletion(data: string): void;
/** The app files that the database knows, or null when nobody can read it. */
export function readAppFiles(Sqlite: typeof BetterSqlite3, data: string): Array<{ name: string; size: number }> | null;
/** Everything, and then its key. Throws at the first thing that does not go. Returns how many of the app files are in another folder, and the keys that stay. When the folder `goesOn`, it has the number of its next key then. */
export function deleteData(data: string, appFiles: Array<{ name: string; size: number }> | null, deleteEntry: DeleteEntry, goesOn?: boolean): Promise<{ elsewhere: number; keysLeft: string[] }>;
/** Somebody has agreed to delete the data, and that was cut off. */
export function isHalfDeleted(data: string): boolean;
/** What a start that was cut off left of an upload. */
export function deleteUnfinished(folder: string): void;
