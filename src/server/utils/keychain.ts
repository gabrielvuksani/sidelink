// ─── OS Keychain Integration ────────────────────────────────────────
// Uses the OS-level credential store for encryption key management.
// Falls back to the existing AES-256-GCM encryption with improved
// key derivation when keytar is unavailable.
//
// - macOS: Keychain Services
// - Windows: Credential Manager (DPAPI)
// - Linux: libsecret (GNOME Keyring / KWallet)
//
// ─── Fingerprint Sentinel ────────────────────────────────────────────
// Silent master-key drift — keychain returns a different value than the
// one that encrypted the data on disk — produces AES-GCM "Unsupported
// state or unable to authenticate data" errors mid-pipeline, which are
// extremely hard to debug in situ. To catch this at startup, we hash
// the active master key and persist the hash alongside the encrypted
// data as `<dataDir>/.master-key.fp`. On every subsequent boot the hash
// is recomputed from the currently-resolved key and compared to the
// on-disk fingerprint. A mismatch means either (a) the keychain entry
// was rotated or lost, or (b) the dataDir was copied from another
// machine. Either way we fail fast with a clear remediation message
// rather than let the pipeline crash downstream.

import BetterSqlite3 from 'better-sqlite3';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { EncryptionProvider } from '../types';
import { readLockedValues } from '../state/locked-values';
import { backupsIn, DATABASE, databaseAt, forgetOldKeys, isLeftAlone, readMark as readMarkIn, SERVICE, SHARED, writeMark as writeMarkIn, type KeyMark } from '../../shared/folder';
import { checkDeletion, deleteData, readAppFiles } from '../../shared/saved';
import { ensurePrivateDir } from './paths';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 16;
const TAG_LENGTH = 16;
// macOS keeps its question on the screen until somebody answers, and after a login
// nobody may be there yet. Elsewhere there may be no question to see, so a keychain
// without an answer counts as one that does not work.
const KEYTAR_TIMEOUT_MS = process.platform === 'darwin' ? 86_400_000 : 30_000;
const HINT_AFTER_MS = 15_000;

const SHORTEST_KEY = 16;

const DATA_IS_SAFE = 'Your apps, Apple Accounts and settings are safe. Do not delete them.';

/** SideLink does not start, because it has no key or not the right one. The message says what to do. */
export abstract class SavedKeyError extends Error {}

export class KeyFingerprintMismatchError extends SavedKeyError {
  constructor(dataDir: string, isSetByOwner: boolean) {
    super([
      ...(isSetByOwner ? [
        'SIDELINK_ENCRYPTION_KEY is not the key SideLink locked its saved data with.',
        '',
        'Set it to the key you used before. If you never set one, remove the setting and start SideLink again.',
      ] : [
        'SideLink has another key than the one its saved data was locked with.',
        '',
        `This happens when the entry "${SERVICE}" in the keychain was deleted or changed, or when the data folder came from another computer.`,
        '',
        'Put the old keychain entry back, or start SideLink with SIDELINK_ENCRYPTION_KEY set to the key you used before.',
      ]),
      '',
      `${DATA_IS_SAFE} They are in ${dataDir}`,
    ].join('\n'));
    this.name = 'KeyFingerprintMismatchError';
  }
}

export class KeyTooShortError extends SavedKeyError {
  constructor() {
    super([
      `SIDELINK_ENCRYPTION_KEY is too short. It needs at least ${SHORTEST_KEY} characters.`,
      '',
      'Set a longer one, or remove the setting and SideLink keeps its key in the keychain. If you used a longer key before, set that one.',
      '',
      DATA_IS_SAFE,
    ].join('\n'));
    this.name = 'KeyTooShortError';
  }
}

/** A new folder whose key would be unknown at the next start. */
export class KeyMarkError extends SavedKeyError {
  constructor(dataDir: string, cause: unknown) {
    const { code, message } = cause as NodeJS.ErrnoException;
    super(code === 'ENOSPC' || code === 'EDQUOT' ? [
      'The disk is full, so SideLink could not start.',
      '',
      'Make some room, then start SideLink again.',
    ].join('\n') : [
      `SideLink could not write into its data folder: ${message}`,
      '',
      `Make sure that you may write into ${dataDir}, then start SideLink again.`,
    ].join('\n'));
    this.name = 'KeyMarkError';
  }
}

/** The keychain has the key to the saved data and does not hand it over. */
export class KeychainUnansweredError extends SavedKeyError {
  constructor(cause: unknown) {
    const system = process.platform === 'darwin' ? 'macOS' : 'Your computer';
    super([
      ...(cause instanceof KeychainTimeoutError ? [
        `${system} asked whether SideLink may use its saved key and has not had an answer.`,
        '',
        `${process.platform === 'darwin'
          ? `Look for a window that says SideLink wants to use ${SERVICE}, and choose Always Allow. If it names another program, choose Deny.`
          : 'Look for a window about the keychain and allow it.'} Then open SideLink again.`,
      ] : [
        `${system} did not give SideLink its saved key: ${cause instanceof Error ? cause.message : String(cause)}`,
        '',
        `Open SideLink again. ${WAIT_HINT}`,
      ]),
      '',
      DATA_IS_SAFE,
    ].join('\n'));
    this.name = 'KeychainUnansweredError';
  }
}

// ─── Key Management ─────────────────────────────────────────────────

/** Cached master key to avoid repeated keychain reads */
let cachedMasterKey: Buffer | null = null;

/** Track which source produced the cached key — surfaced in error messages. */
let cachedMasterKeySource: 'env' | 'keychain' | 'machine' | null = null;

/** The entry in the key store that it came from. */
let cachedMasterKeyAccount: string | undefined;

export interface KeychainOptions {
  /** Stands in for the real keychain. Tests must not open that one. */
  keytar?: KeytarLike;
  timeoutMs?: number;
  /** Hears what the person has to do, when the keychain has not answered for a while. Without this, the terminal shows it. */
  onWait?: (hint: string) => void;
  /** Whether this program still holds the folder. An answer can come after that. */
  isHeld?: () => boolean;
}

/**
 * Get or generate the master encryption key.
 *
 * Priority:
 *   1. The key the owner set, whatever else is set
 *   2. The machine-derived key, when that is what the saved data was locked with
 *   3. OS keychain (persistent, secure)
 *   4. The machine-derived key, on a first start without a keychain
 *
 * Saved data never gets another key. When the right one cannot be had, this
 * throws and SideLink stops.
 */
async function getMasterKey(dataDir: string | null, options: KeychainOptions): Promise<{ key: Buffer; source: 'env' | 'keychain' | 'machine'; account?: string }> {
  if (cachedMasterKey && cachedMasterKeySource) {
    return { key: cachedMasterKey, source: cachedMasterKeySource, account: cachedMasterKeyAccount };
  }
  const use = (key: Buffer, source: 'env' | 'keychain' | 'machine', account?: string) => {
    cachedMasterKey = key;
    cachedMasterKeySource = source;
    cachedMasterKeyAccount = account;
    return { key, source, account };
  };

  const setKey = readSetKey(dataDir);
  if (setKey) return use(setKey, 'env');

  if (!options.keytar && isLeftAlone()) return use(deriveMachineKey(), 'machine');

  // 2. An earlier start could not use the keychain
  const mark = readMark(dataDir);
  const { fingerprint } = mark;
  const machineKey = deriveMachineKey();
  if (fingerprint === computeFingerprint(machineKey, 'machine')) return use(machineKey, 'machine');
  // A restored database can come without its fingerprint. Then its own secrets tell.
  const lockedValues = fingerprint === null ? lockedValuesIn(dataDir) : [];
  if (lockedValues.length > 0 && opensAny(machineKey, lockedValues)) return use(machineKey, 'machine');

  // 3. The keychain
  // A mark without data is from a first start that was cut off. Its entry may be there, but nothing is lost without it. After a reset no mark counts.
  const hasData = hasDatabase(dataDir);
  const mayHaveEntry = hasData || mark.kind !== 'none';
  try {
    const keytar = options.keytar ?? loadKeytar();
    const timeoutMs = options.timeoutMs ?? KEYTAR_TIMEOUT_MS;
    const onWait = options.onWait ?? ((hint: string) => console.error(hint));
    if (mayHaveEntry) {
      const inTime = <T>(answer: Promise<T>) => withKeytarTimeout(answer, timeoutMs, onWait);
      const found = await findEntry(keytar, mark, readableSecrets(dataDir), inTime);
      if (found) return use(Buffer.from(found.password, 'hex'), 'keychain', mark.old.includes(found.account) ? await moveEntry(keytar, dataDir!, mark, found, inTime) : found.account);
      // Making a new key here would only hide that the old one is gone.
      if (hasData && (fingerprint !== null || lockedValues.length > 0)) throw new KeyFingerprintMismatchError(dataDir!, false);
    }

    const newKey = crypto.randomBytes(32);
    // Somebody had set a key by hand, and older copies can still need the entry from before.
    const isOfCopies = mark.kind === 'none' && mark.isUsed;
    const newAccount = (isOfCopies ? null : mark.own) ?? `${SHARED}-${crypto.randomUUID()}`;
    // The number first. Then the folder knows of the entry, whatever happens on the way: no answer in time, a full disk or the end of this program.
    writeMark(dataDir, `new ${numberOf(newAccount)}`);
    await withKeytarTimeout(keytar.setPassword(SERVICE, newAccount, newKey.toString('hex')), timeoutMs, onWait);
    saveMark(dataDir, newKey, 'keychain', newAccount);
    console.log('[KEYCHAIN] Generated and stored new master key in OS keychain');
    return use(newKey, 'keychain', newAccount);
  } catch (error) {
    if (error instanceof SavedKeyError) throw error;
    if (hasData || (mayHaveEntry && fingerprint !== null)) throw new KeychainUnansweredError(error);
    console.warn('[KEYCHAIN] The keychain cannot be used, so SideLink uses a key made for this computer:', String(error).slice(0, 200));
    return use(machineKey, 'machine');
  }
}

/**
 * The entry that the mark names. The secrets in the database have the last word:
 * it can come from a backup, without its mark or beside the mark of a later one.
 * When no entry opens them, the one that fits the mark is still right, also under
 * another number, as for a copy of a folder whose key has moved. SideLink then starts,
 * and the person signs in to Apple again.
 */
async function findEntry(keytar: KeytarLike, { kind, own, fingerprint }: KeyMark, secrets: string[], inTime: <T>(answer: Promise<T>) => Promise<T>) {
  const opens = ({ password }: { password: string }) => opensAny(Buffer.from(password, 'hex'), secrets);
  const account = kind === 'own' ? own! : SHARED;
  const password = await inTime(keytar.getPassword(SERVICE, account));
  const named = password ? { account, password } : undefined;
  if (named && (secrets.length === 0 || opens(named))) return named;
  // Then nothing says which one it would be.
  if (secrets.length === 0 && fingerprint === null) return undefined;
  const others = await inTime(keytar.findCredentials(SERVICE));
  const fits = (one?: { password: string }) => one !== undefined && computeFingerprint(Buffer.from(one.password, 'hex'), 'keychain') === fingerprint;
  return others.find(opens) ?? [named, ...others].find(fits);
}

/**
 * Somebody has put back data whose key was to be deleted. The key store was asked for
 * that, and can still do it. So the key gets another entry, and only then the old one
 * goes. The new number is noted as an old one first, in case this is cut off. Returns
 * the entry that counts now: when the key store takes no new one, that is the old one.
 */
async function moveEntry(keytar: KeytarLike, dataDir: string, { active, old }: KeyMark, { account, password }: { account: string; password: string }, inTime: <T>(answer: Promise<T>) => Promise<T>): Promise<string> {
  const moved = `${SHARED}-${crypto.randomUUID()}`;
  try {
    writeMarkIn(dataDir, active, [...old, moved]);
    await inTime(keytar.setPassword(SERVICE, moved, password));
    writeMarkIn(dataDir, `${computeFingerprint(Buffer.from(password, 'hex'), 'keychain')} ${numberOf(moved)}`, old);
    return moved;
  } catch (error) {
    console.warn('[KEYCHAIN] The key could not move to a new entry yet:', String(error).slice(0, 200));
    return account;
  }
}

/**
 * The key the owner set. The web server used to take keys of any length, and
 * ENCRYPTION_SECRET as an older name. Both still open the data they locked, and
 * neither locks anything new.
 */
function readSetKey(dataDir: string | null): Buffer | null {
  const toKey = (text: string) => crypto.createHash('sha256').update(text).digest();
  const wasUsed = (key: Buffer) => readMark(dataDir).fingerprint === computeFingerprint(key, 'env') || opensAny(key, lockedValuesIn(dataDir));

  const { SIDELINK_ENCRYPTION_KEY: current, ENCRYPTION_SECRET: older } = process.env;
  if (current) {
    const key = toKey(current);
    if (current.length < SHORTEST_KEY && !wasUsed(key)) throw new KeyTooShortError();
    return key;
  }
  if (!older) return null;
  const key = toKey(older);
  if (wasUsed(key)) return key;
  console.warn('[KEYCHAIN] ENCRYPTION_SECRET is not used, because the saved data was not locked with it. Set SIDELINK_ENCRYPTION_KEY to choose a key.');
  return null;
}

function getMasterKeySync(): Buffer {
  if (!cachedMasterKey) throw new Error('initKeychain() has to choose and check the key first.');
  return cachedMasterKey;
}

/**
 * Derive a machine-local encryption key with improved key stretching.
 * Uses PBKDF2 with 100,000 iterations (versus old single SHA-256).
 */
function deriveMachineKey(): Buffer {
  const seed = `sidelink:${os.hostname()}:${os.userInfo().username}:machine-key`;
  // Use PBKDF2 for proper key stretching
  return crypto.pbkdf2Sync(seed, 'sidelink-salt-v2', 100_000, 32, 'sha256');
}

export interface KeytarLike {
  getPassword(service: string, account: string): Promise<string | null>;
  setPassword(service: string, account: string, password: string): Promise<void>;
  deletePassword(service: string, account: string): Promise<boolean>;
  findCredentials(service: string): Promise<Array<{ account: string; password: string }>>;
}

class KeychainTimeoutError extends Error {}

const WAIT_HINT = process.platform === 'darwin'
  ? `If macOS says that SideLink wants to use ${SERVICE}, enter the password of your Mac and choose Always Allow. If it names another program, choose Deny.`
  : 'If your computer asks about its keychain or keyring, unlock it for SideLink.';

function withKeytarTimeout<T>(operation: Promise<T>, timeoutMs: number, onWait: (hint: string) => void = () => {}): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new KeychainTimeoutError('No answer in time')), timeoutMs);
    const hint = setTimeout(() => onWait(WAIT_HINT), HINT_AFTER_MS);
    for (const each of [timer, hint]) each.unref();
    operation.then(resolve, reject).finally(() => {
      clearTimeout(timer);
      clearTimeout(hint);
    });
  });
}

function loadKeytar(): KeytarLike {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('keytar') as KeytarLike;
}

// ─── Fingerprint sentinel ───────────────────────────────────────────

function computeFingerprint(key: Buffer, source: string): string {
  // Include the source in the fingerprint so a keychain→machine fallback
  // can't silently be mistaken for a valid key swap.
  return crypto.createHash('sha256')
    .update('sidelink-key-fp-v1')
    .update(source)
    .update(key)
    .digest('hex');
}

/** Without a folder, as in tests, there is none. */
const readMark = (dataDir: string | null): KeyMark => (dataDir ? readMarkIn(dataDir) : { active: null, fingerprint: null, kind: 'none', own: null, isUsed: false, old: [] });
const numberOf = (account: string) => account.slice(SHARED.length + 1);

export const keyOf = (dataDir: string): KeyMark['kind'] => readMark(dataDir).kind;

/** Whether anybody could miss something. Also one that was damaged and put aside counts, because somebody can put it back. */
const hasDatabase = (dataDir: string | null): boolean => dataDir !== null && (!['nothing', 'begun'].includes(databaseAt(path.join(dataDir, DATABASE))) || backupsIn(dataDir).length > 0);

/** While nobody answers, SideLink has no window yet. */
const FORGET_TIMEOUT_MS = 60_000;

/** Resolves with whether the key store has no such entry any more. It can still let go of it later, so nobody may use that entry again. */
const deletesEntry = ({ keytar, timeoutMs = FORGET_TIMEOUT_MS }: KeychainOptions) => (!keytar && isLeftAlone() ? null : async (entry: string): Promise<boolean> => {
  try {
    // It says false when there is no such entry.
    await withKeytarTimeout((keytar ?? loadKeytar()).deletePassword(SERVICE, entry), timeoutMs);
    return true;
  } catch {
    return false;
  }
});

/**
 * For "Reset SideLink", and for a deletion that was cut off. The key that only this
 * folder has goes with the data. The shared one stays: another folder can need it, and
 * nobody can know that. The folder gets the number of its next key at once, because
 * nothing else may show that it is still SideLink's. Returns the entries that the key
 * store did not give up.
 */
export async function deleteSaved(dataDir: string, options: KeychainOptions = {}): Promise<string[]> {
  // Before anybody opens the database.
  checkDeletion(dataDir);
  return (await deleteData(dataDir, readAppFiles(BetterSqlite3, dataDir), deletesEntry(options), true)).keysLeft;
}

/** Every start tries those again, and nobody waits for it. The one that counts now stays, whatever the list says. */
export const retryOldKeys = (dataDir: string, options: KeychainOptions = {}): Promise<unknown> => {
  const deleteEntry = deletesEntry(options);
  return forgetOldKeys(dataDir, deleteEntry && (async (entry) => entry !== cachedMasterKeyAccount && deleteEntry(entry)), options.isHeld)
    .catch((error) => console.warn(`[KEYCHAIN] ${(error as Error).message}`));
};

/**
 * Checks the key before anything is opened or written, and marks the data folder
 * with it. The same mark as last time is enough. Otherwise the secrets in the
 * database tell: it can come from a backup without its mark, and the web server
 * used to lock data without leaving one. Without secrets, another mark counts
 * against every key but one the owner set, as long as there is a database.
 *
 * A copy of a folder whose key has moved still names the entry from before. It gets
 * the right name, so later the right one goes with the data.
 */
function verifyOrPersistFingerprint(dataDir: string | null, key: Buffer, source: string, account?: string): void {
  if (!dataDir) return;
  const current = computeFingerprint(key, source);
  const { fingerprint: existing, kind, own } = readMark(dataDir);
  const isNamed = source !== 'keychain' || account === undefined || (account === SHARED ? kind === 'shared' : own === account);
  if (existing === current && isNamed) return;

  const isSetByOwner = source === 'env';
  const lockedValues = lockedValuesIn(dataDir);
  if (lockedValues.length > 0 ? !opensAny(key, lockedValues) : existing !== null && existing !== current && !isSetByOwner && hasDatabase(dataDir)) {
    throw new KeyFingerprintMismatchError(dataDir, isSetByOwner);
  }
  try {
    saveMark(dataDir, key, source, account);
  } catch (error) {
    // What is saved already opens with this key, so the next start finds it again.
    if (!hasDatabase(dataDir)) throw error;
    console.warn('[KEYCHAIN] Could not persist master-key fingerprint:', (error as Error).message);
  }
}

function saveMark(dataDir: string | null, key: Buffer, source: string, account = SHARED): void {
  // A key that is not in the key store: an earlier try can have left the entry there all the same.
  const { own, isUsed } = readMark(dataDir);
  const words = source === 'keychain' ? [numberOf(account)] : ['none', own ? numberOf(own) : '', isUsed ? 'used' : ''];
  writeMark(dataDir, [computeFingerprint(key, source), ...words].filter(Boolean).join(' '));
}

/** What the words mean: npx/lib/folder.js */
function writeMark(dataDir: string | null, words: string): void {
  if (!dataDir) return;
  try {
    ensurePrivateDir(dataDir);
    writeMarkIn(dataDir, words);
  } catch (error) {
    throw new KeyMarkError(dataDir, error);
  }
}

function lockedValuesIn(dataDir: string | null): string[] {
  return dataDir ? readLockedValues(path.join(dataDir, DATABASE)) : [];
}

/** Empty for a database that cannot be read, because that is dealt with later. */
function readableSecrets(dataDir: string | null): string[] {
  try {
    return lockedValuesIn(dataDir);
  } catch {
    return [];
  }
}

function opensAny(key: Buffer, values: string[]): boolean {
  return values.some((value) => {
    try {
      decryptWith(key, value);
      return true;
    } catch {
      return false;
    }
  });
}

// ─── Initialization ─────────────────────────────────────────────────

/**
 * Initialize the keychain and cache the master key.
 *
 * Pass `dataDir` to activate the fingerprint sentinel. On first run the
 * fingerprint file is created; on subsequent runs a mismatch throws
 * `KeyFingerprintMismatchError` before any pipeline code runs.
 */
export async function initKeychain(dataDir?: string, options: KeychainOptions = {}): Promise<void> {
  const { key, source, account } = await getMasterKey(dataDir ?? null, options);
  verifyOrPersistFingerprint(dataDir ?? null, key, source, account);
}

// ─── Encryption Provider ────────────────────────────────────────────

/**
 * Create an EncryptionProvider backed by the OS keychain.
 * initKeychain() has to run first.
 */
export function createKeychainEncryptionProvider(): EncryptionProvider {
  return {
    encrypt(plaintext: string): string {
      const key = getMasterKeySync();
      const iv = crypto.randomBytes(IV_LENGTH);
      const cipher = crypto.createCipheriv(ALGORITHM, key, iv);

      const encrypted = Buffer.concat([
        cipher.update(plaintext, 'utf8'),
        cipher.final(),
      ]);

      const tag = cipher.getAuthTag();
      const combined = Buffer.concat([iv, tag, encrypted]);
      return combined.toString('base64');
    },

    decrypt(ciphertext: string): string {
      return decryptWith(getMasterKeySync(), ciphertext);
    },
  };
}

function decryptWith(key: Buffer, ciphertext: string): string {
  const combined = Buffer.from(ciphertext, 'base64');

  const iv = combined.subarray(0, IV_LENGTH);
  const tag = combined.subarray(IV_LENGTH, IV_LENGTH + TAG_LENGTH);
  const encrypted = combined.subarray(IV_LENGTH + TAG_LENGTH);

  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv, { authTagLength: TAG_LENGTH });
  decipher.setAuthTag(tag);

  const decrypted = Buffer.concat([
    decipher.update(encrypted),
    decipher.final(),
  ]);

  return decrypted.toString('utf8');
}
