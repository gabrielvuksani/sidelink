// ─── Reset SideLink ─────────────────────────────────────────────────
// What a reset takes, and what it leaves. Settings and its question show the
// same facts that the deletion goes by.

import type { Session } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { chosenUploads, FolderError, SERVICE } from '../shared/folder';
import { deleteSaved, keyOf, type KeychainOptions } from '../server/utils/keychain';
import type { ResetScope } from '../shared/types';

export function resetScope(dataDir: string): ResetScope {
  return { dataDir, uploadDir: chosenUploads(dataDir), key: keyOf(dataDir) };
}

/** What a reset leaves that it would have taken. */
export interface ResetLeft {
  /** App files that SideLink does not know, and where they are. */
  unknown: { folder: string; count: number };
  /** The entries in the key store that did not go. New data never gets them. */
  keys: string[];
}

/** Call it with the lock of only-one.ts in hand. It throws at the first file that does not go, and then the key stays too. */
export async function resetData(dataDir: string, keychain?: KeychainOptions): Promise<ResetLeft> {
  const keys = await deleteSaved(dataDir, keychain);
  const folder = path.join(dataDir, 'uploads');
  const isOwn = fs.lstatSync(folder, { throwIfNoEntry: false })?.isDirectory() && !chosenUploads(dataDir);
  return { unknown: { folder, count: isOwn ? fs.readdirSync(folder).length : 0 }, keys };
}

/**
 * The window keeps the login in its own folder. Electron takes that out of it, and
 * nothing else: asked for more, it empties whole folders. So copies of pages and
 * pictures stay. The size of the window stays too, because only that file shows
 * that the folders of the window are not somebody else's.
 */
export const resetWindow = (session: Session): Promise<void> => session.clearStorageData({ storages: ['cookies', 'localstorage'] });

/** For the person who asked for the reset, or null when all of it is gone. */
export function aboutLeft({ unknown, keys }: ResetLeft): string | null {
  return [
    unknown.count > 0 && `SideLink does not know ${unknown.count === 1 ? 'one file' : `${unknown.count} files`} in its folder for app files, so it did not delete ${unknown.count === 1 ? 'it' : 'them'}. Look there yourself:\n${unknown.folder}`,
    keys.length > 0 && `The key store of this computer did not give up the key to the deleted data. Copies and backups of that data can still be opened with it. SideLink uses a new key, and tries to delete the old one at every start: ${SERVICE}, ${keys.join(', ')}`,
  ].filter(Boolean).join('\n\n') || null;
}

/** For when a reset stopped in the middle, or before its first step. */
export function aboutFailure(error: unknown, hasBegun = true): string {
  if (error instanceof FolderError) return error.message;
  const { path: file, code, message } = error as NodeJS.ErrnoException;
  if (!hasBegun) return `SideLink did not begin, because ${file ? `it could not look into this (${code}):\n${file}` : message}\n\nMake sure that you may open it. Then reset SideLink again.`;
  return [
    `SideLink stopped in the middle, because ${file ? `it could not delete this file (${code}):\n${file}` : message}`,
    'What is left still has its key. Close the program that uses that file, and make sure that you may change it. Then reset SideLink again.',
  ].join('\n\n');
}
