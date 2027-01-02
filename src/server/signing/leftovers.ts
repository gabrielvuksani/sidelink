// ─── Signing Work Folders ───────────────────────────────────────────
// Each run signs in its own private folder. The process ID in the name shows
// whether a folder belongs to a crash or to a SideLink that is still signing.

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { KEYCHAIN_FILE, readKeychainList, removeKeychain } from './signing-keychain';

const PREFIX = 'sidelink-sign-';

export function createSigningDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), `${PREFIX}${process.pid}-`));
}

/**
 * Call once at start, before anything is signed. Returns how many folders were
 * removed. A run that still works cleans up after itself.
 */
export async function removeSigningLeftovers(platform: NodeJS.Platform = process.platform): Promise<number> {
  const folders: string[] = [];
  const temp = await fs.realpath(os.tmpdir());
  for (const name of await fs.readdir(temp).catch(() => [])) {
    if (isLeftoverName(name) && await isOwnFolder(path.join(temp, name))) folders.push(path.join(temp, name));
  }

  if (platform === 'darwin') {
    try {
      for (const entry of await readKeychainList()) {
        const folder = path.dirname(entry);
        if (path.basename(entry) !== KEYCHAIN_FILE || !isLeftoverName(path.basename(folder))) continue;
        // macOS can list /var/folders as /private/var/folders. The folder itself may be gone already.
        const parent = await fs.realpath(path.dirname(folder)).catch(() => null);
        if (parent === temp) await removeKeychain(entry);
      }
    } catch (error) {
      console.warn(`[SIGNER] Could not check for old signing keychains: ${String(error)}`);
    }
  }

  let removed = 0;
  for (const folder of folders) {
    await fs.rm(folder, { recursive: true, force: true }).then(() => { removed++; }, (error) => {
      console.warn(`[SIGNER] Could not remove ${folder}: ${String(error)}`);
    });
  }
  return removed;
}

/** Only the names SideLink gives: with the process ID, or as older versions did without it. */
function isLeftoverName(name: string): boolean {
  const pid = name.match(/^sidelink-sign-(\d+)-[A-Za-z0-9]{6}$/)?.[1];
  if (pid) return Number(pid) === process.pid || !isRunning(Number(pid));
  return /^sidelink-sign-(?:[A-Za-z0-9]{6}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/.test(name);
}

async function isOwnFolder(folder: string): Promise<boolean> {
  const stat = await fs.lstat(folder).catch(() => null);
  return !!stat?.isDirectory() && (process.getuid === undefined || stat.uid === process.getuid());
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
