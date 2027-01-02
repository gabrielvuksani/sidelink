import crypto from 'node:crypto';
import type { AppContext } from '../context';

const PAIRING_CODE_KEY = 'helper_pairing_code_sha256';
const PAIRING_EXPIRES_KEY = 'helper_pairing_expires_at';
// Historical storage of the raw helper token — kept so existing deployments
// keep authenticating. `HELPER_TOKEN_HASH_KEY` is the new, hashed form.
const HELPER_TOKEN_KEY = 'helper_token';
const HELPER_TOKEN_HASH_KEY = 'helper_token_sha256';
const HELPER_PAIRED_AT_KEY = 'helper_paired_at';

const CODE_TTL_MS = 60_000;

type HelperTokenRotationListener = (currentTokenDigest: string) => void;

const helperTokenRotationListeners = new WeakMap<AppContext, Set<HelperTokenRotationListener>>();

function hashCode(code: string): string {
  return crypto.createHash('sha256').update(code).digest('hex');
}

function createToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

function timingSafeDigestEqual(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(Buffer.from(left), Buffer.from(right));
}

function notifyHelperTokenRotation(ctx: AppContext, currentTokenDigest: string): void {
  const listeners = helperTokenRotationListeners.get(ctx);
  if (!listeners) return;

  for (const listener of [...listeners]) {
    try {
      listener(currentTokenDigest);
    } catch (error) {
      console.warn('[helper-pairing] Token rotation listener error:', error);
    }
  }
}

/**
 * Return the SHA-256 of the currently authorised helper token, or null
 * if pairing has not happened yet. The raw token never leaves the
 * pairing flow — the middleware authenticates by re-hashing the
 * inbound header and comparing hashes with timingSafeEqual.
 *
 * During migration: if only the legacy plaintext token setting exists,
 * we transparently hash it once and persist the hashed form. That way
 * existing paired iOS helpers keep working across the upgrade without
 * user action.
 */
export function getHelperTokenHash(ctx: AppContext): string | null {
  const stored = ctx.db.getSetting(HELPER_TOKEN_HASH_KEY);
  if (stored) return stored;

  const legacyPlain = ctx.db.getSetting(HELPER_TOKEN_KEY);
  if (legacyPlain) {
    const hashed = hashCode(legacyPlain);
    ctx.db.setSetting(HELPER_TOKEN_HASH_KEY, hashed);
    // Best-effort wipe of the legacy plaintext row.
    ctx.db.setSetting(HELPER_TOKEN_KEY, '');
    return hashed;
  }

  const envToken = process.env.SIDELINK_HELPER_TOKEN?.trim();
  if (envToken) return hashCode(envToken);

  return null;
}

/**
 * Timing-safe check that the raw token from the `x-sidelink-helper-token`
 * header corresponds to the currently-paired helper. Returns false for
 * any shape mismatch, including empty tokens or unpaired state.
 */
export function verifyHelperToken(ctx: AppContext, presentedToken: string | null | undefined): boolean {
  return getVerifiedHelperTokenDigest(ctx, presentedToken) !== null;
}

/**
 * Authenticate a raw helper bearer and return only its one-way identity.
 * Long-lived transports retain this digest so they can be revoked without
 * retaining the raw credential in another object graph.
 */
export function getVerifiedHelperTokenDigest(
  ctx: AppContext,
  presentedToken: string | null | undefined,
): string | null {
  if (!presentedToken || typeof presentedToken !== 'string') return null;
  const expected = getHelperTokenHash(ctx);
  if (!expected) return null;
  const actual = hashCode(presentedToken);
  return timingSafeDigestEqual(actual, expected) ? actual : null;
}

export function isCurrentHelperTokenDigest(ctx: AppContext, tokenDigest: string): boolean {
  const expected = getHelperTokenHash(ctx);
  return expected !== null && timingSafeDigestEqual(tokenDigest, expected);
}

/** Subscribe a long-lived helper transport to bearer rotation. */
export function onHelperTokenRotation(
  ctx: AppContext,
  listener: HelperTokenRotationListener,
): () => void {
  let listeners = helperTokenRotationListeners.get(ctx);
  if (!listeners) {
    listeners = new Set();
    helperTokenRotationListeners.set(ctx, listeners);
  }
  listeners.add(listener);

  return () => {
    listeners?.delete(listener);
    if (listeners?.size === 0) helperTokenRotationListeners.delete(ctx);
  };
}

/** Takes every phone's access away, and any code still open for a new one. */
export function revokeHelperAccess(ctx: AppContext): void {
  for (const key of [HELPER_TOKEN_HASH_KEY, HELPER_TOKEN_KEY, HELPER_PAIRED_AT_KEY, PAIRING_CODE_KEY, PAIRING_EXPIRES_KEY]) {
    ctx.db.setSetting(key, '');
  }
  notifyHelperTokenRotation(ctx, '');
}

export function getHelperTokenSource(ctx: AppContext): 'db' | 'env' | 'none' {
  if (ctx.db.getSetting(HELPER_TOKEN_HASH_KEY) || ctx.db.getSetting(HELPER_TOKEN_KEY)) return 'db';
  if (process.env.SIDELINK_HELPER_TOKEN?.trim()) return 'env';
  return 'none';
}

export function getHelperPairingState(ctx: AppContext): {
  paired: boolean;
  tokenSource: 'db' | 'env' | 'none';
  /** Set in SIDELINK_HELPER_TOKEN, so a reset does not end it. */
  staysAfterReset: boolean;
  pairedAt: string | null;
  pairingCodeExpiresAt: string | null;
  pairingCodeActive: boolean;
} {
  const tokenSource = getHelperTokenSource(ctx);
  const expiresAt = ctx.db.getSetting(PAIRING_EXPIRES_KEY);
  const expiresAtMs = expiresAt ? Date.parse(expiresAt) : Number.NaN;

  return {
    paired: getHelperTokenHash(ctx) !== null,
    tokenSource,
    staysAfterReset: Boolean(process.env.SIDELINK_HELPER_TOKEN?.trim()),
    pairedAt: tokenSource === 'db' ? ctx.db.getSetting(HELPER_PAIRED_AT_KEY) : null,
    pairingCodeExpiresAt: expiresAt,
    pairingCodeActive: Number.isFinite(expiresAtMs) && expiresAtMs > Date.now(),
  };
}

type PairingCode = { code: string; expiresAt: string; ttlMs: number };

/** The code that is open, to show it again. Only its hash is saved, so nobody can be shown it after a restart. */
const openCodes = new WeakMap<AppContext, string>();

/** The open code, or a new one when there is none. A second look may not end a code that somebody is just typing. */
export function showPairingCode(ctx: AppContext): PairingCode {
  const code = openCodes.get(ctx);
  const expiresAt = ctx.db.getSetting(PAIRING_EXPIRES_KEY);
  const ttlMs = expiresAt ? Date.parse(expiresAt) - Date.now() : 0;
  if (code && expiresAt && ttlMs > 0 && ctx.db.getSetting(PAIRING_CODE_KEY) === hashCode(code)) return { code, expiresAt, ttlMs };
  return createPairingCode(ctx);
}

/** A new code. The one before it no longer works. */
export function createPairingCode(ctx: AppContext): PairingCode {
  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  const expiresAt = new Date(Date.now() + CODE_TTL_MS).toISOString();

  ctx.db.setSetting(PAIRING_CODE_KEY, hashCode(code));
  ctx.db.setSetting(PAIRING_EXPIRES_KEY, expiresAt);
  openCodes.set(ctx, code);

  return { code, expiresAt, ttlMs: CODE_TTL_MS };
}

export function consumePairingCode(ctx: AppContext, code: string): { token: string } | null {
  const currentHash = ctx.db.getSetting(PAIRING_CODE_KEY);
  const expiresAt = ctx.db.getSetting(PAIRING_EXPIRES_KEY);
  if (!currentHash || !expiresAt) return null;

  const expires = Date.parse(expiresAt);
  if (Number.isNaN(expires) || expires <= Date.now()) {
    return null;
  }

  const incomingHash = hashCode(code);
  if (incomingHash.length !== currentHash.length || !crypto.timingSafeEqual(Buffer.from(incomingHash), Buffer.from(currentHash))) {
    return null;
  }

  const token = createToken();
  // Persist ONLY the hash. The caller returns the raw token to the iOS
  // helper exactly once over the pairing response; a filesystem read of
  // sidelink.sqlite must never surface the bearer.
  const tokenDigest = hashCode(token);
  ctx.db.setSetting(HELPER_TOKEN_HASH_KEY, tokenDigest);
  // Clear any legacy plaintext row that may have existed on this install.
  ctx.db.setSetting(HELPER_TOKEN_KEY, '');
  ctx.db.setSetting(HELPER_PAIRED_AT_KEY, new Date().toISOString());

  // One-time use code.
  ctx.db.setSetting(PAIRING_CODE_KEY, hashCode(createToken()));
  ctx.db.setSetting(PAIRING_EXPIRES_KEY, new Date().toISOString());

  // Established helper transports are bound to the credential that opened
  // them. Notify synchronously so the old stream is unsubscribed before this
  // rotation returns and before any subsequent state event can be delivered.
  notifyHelperTokenRotation(ctx, tokenDigest);

  return { token };
}
