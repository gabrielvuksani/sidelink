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

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { EncryptionProvider } from '../types';
import { readLockedValues } from '../state/locked-values';
import { ensurePrivateDir } from './paths';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 16;
const TAG_LENGTH = 16;
// Long enough to type a password into the system's own window.
const KEYTAR_TIMEOUT_MS = 30_000;

const SERVICE_NAME = 'com.sidelink.secrets';
const ACCOUNT_NAME = 'master-key';
const FINGERPRINT_FILENAME = '.master-key.fp';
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
        `This happens when the entry "${SERVICE_NAME}" in the keychain was deleted or changed, or when the data folder came from another computer.`,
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

/** The keychain has the key to the saved data and does not hand it over. */
export class KeychainUnansweredError extends SavedKeyError {
  constructor(cause: unknown) {
    const system = process.platform === 'darwin' ? 'macOS' : 'Your computer';
    super([
      ...(cause instanceof KeychainTimeoutError ? [
        `${system} asked whether SideLink may use its saved key and has not had an answer.`,
        '',
        `Look for a window about the keychain and allow it${process.platform === 'darwin' ? ' (choose Always Allow)' : ''}. Then open SideLink again.`,
      ] : [
        `${system} did not give SideLink its saved key: ${cause instanceof Error ? cause.message : String(cause)}`,
        '',
        'Open SideLink again and allow it when asked.',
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

export function shouldBypassKeychain(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.SIDELINK_DISABLE_KEYCHAIN === '1'
    || env.SIDELINK_SMOKE_TEST === '1'
    || env.SIDELINK_UI_TEST === '1'
    || Boolean(env.VITEST);
}

export interface KeychainOptions {
  /** Stands in for the real keychain. Tests must not open that one. */
  keytar?: KeytarLike;
  timeoutMs?: number;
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
async function getMasterKey(dataDir: string | null, options: KeychainOptions): Promise<{ key: Buffer; source: 'env' | 'keychain' | 'machine' }> {
  if (cachedMasterKey && cachedMasterKeySource) {
    return { key: cachedMasterKey, source: cachedMasterKeySource };
  }
  const use = (key: Buffer, source: 'env' | 'keychain' | 'machine') => {
    cachedMasterKey = key;
    cachedMasterKeySource = source;
    return { key, source };
  };

  const setKey = readSetKey(dataDir);
  if (setKey) return use(setKey, 'env');

  if (!options.keytar && shouldBypassKeychain()) return use(deriveMachineKey(), 'machine');

  // 2. An earlier start could not use the keychain
  const fingerprint = readFingerprint(dataDir);
  const machineKey = deriveMachineKey();
  if (fingerprint === computeFingerprint(machineKey, 'machine')) return use(machineKey, 'machine');
  // A restored database can come without its fingerprint. Then its own secrets tell.
  const lockedValues = fingerprint === null ? lockedValuesIn(dataDir) : [];
  if (lockedValues.length > 0 && opensAny(machineKey, lockedValues)) return use(machineKey, 'machine');

  // 3. The keychain
  const hasSavedData = fingerprint !== null || (dataDir !== null && fs.existsSync(path.join(dataDir, 'sidelink.sqlite')));
  try {
    const keytar = options.keytar ?? loadKeytar();
    const timeoutMs = options.timeoutMs ?? KEYTAR_TIMEOUT_MS;
    const stored = await withKeytarTimeout(keytar.getPassword(SERVICE_NAME, ACCOUNT_NAME), timeoutMs);
    if (stored) return use(Buffer.from(stored, 'hex'), 'keychain');

    // Making a new key here would only hide that the old one is gone.
    if (fingerprint !== null || lockedValues.length > 0) throw new KeyFingerprintMismatchError(dataDir!, false);

    const newKey = crypto.randomBytes(32);
    await withKeytarTimeout(keytar.setPassword(SERVICE_NAME, ACCOUNT_NAME, newKey.toString('hex')), timeoutMs);
    console.log('[KEYCHAIN] Generated and stored new master key in OS keychain');
    return use(newKey, 'keychain');
  } catch (error) {
    if (error instanceof KeyFingerprintMismatchError) throw error;
    if (hasSavedData) throw new KeychainUnansweredError(error);
    console.warn('[KEYCHAIN] The keychain cannot be used, so SideLink uses a key made for this computer:', String(error).slice(0, 200));
    return use(machineKey, 'machine');
  }
}

/**
 * The key the owner set. The web server used to take keys of any length, and
 * ENCRYPTION_SECRET as an older name. Both still open the data they locked, and
 * neither locks anything new.
 */
function readSetKey(dataDir: string | null): Buffer | null {
  const toKey = (text: string) => crypto.createHash('sha256').update(text).digest();
  const wasUsed = (key: Buffer) => readFingerprint(dataDir) === computeFingerprint(key, 'env') || opensAny(key, lockedValuesIn(dataDir));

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

interface KeytarLike {
  getPassword(service: string, account: string): Promise<string | null>;
  setPassword(service: string, account: string, password: string): Promise<void>;
  deletePassword(service: string, account: string): Promise<boolean>;
}

class KeychainTimeoutError extends Error {}

function withKeytarTimeout<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new KeychainTimeoutError('No answer in time')), timeoutMs);
    timer.unref();
    operation.then(resolve, reject).finally(() => clearTimeout(timer));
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

function readFingerprint(dataDir: string | null): string | null {
  if (!dataDir) return null; // No data dir context (tests, smoke runs)
  try {
    return fs.readFileSync(path.join(dataDir, FINGERPRINT_FILENAME), 'utf8').trim();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    return null;
  }
}

/**
 * Checks the key before anything is opened or written, and marks the data folder
 * with it. The same mark as last time is enough. Without a mark the secrets in
 * the database tell. A key the owner set is judged by those too when the mark is
 * another one, because the web server used to lock data without leaving a mark.
 */
function verifyOrPersistFingerprint(dataDir: string | null, key: Buffer, source: string): void {
  if (!dataDir) return;
  const current = computeFingerprint(key, source);
  const existing = readFingerprint(dataDir);
  if (existing === current) return;

  const isSetByOwner = source === 'env';
  const lockedValues = lockedValuesIn(dataDir);
  if ((existing !== null && !isSetByOwner) || (lockedValues.length > 0 && !opensAny(key, lockedValues))) {
    throw new KeyFingerprintMismatchError(dataDir, isSetByOwner);
  }
  try {
    ensurePrivateDir(dataDir);
    fs.writeFileSync(path.join(dataDir, FINGERPRINT_FILENAME), current, { mode: 0o600 });
  } catch (err) {
    console.warn('[KEYCHAIN] Could not persist master-key fingerprint:', (err as Error).message);
  }
}

function lockedValuesIn(dataDir: string | null): string[] {
  return dataDir ? readLockedValues(path.join(dataDir, 'sidelink.sqlite')) : [];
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
  const { key, source } = await getMasterKey(dataDir ?? null, options);
  verifyOrPersistFingerprint(dataDir ?? null, key, source);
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
