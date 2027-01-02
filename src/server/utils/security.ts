// ─── Security Middleware ──────────────────────────────────────────────
// Rate limiting, brute-force protection, and request sanitization.
// Zero external dependencies — uses in-memory token bucket.

import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import { sendBoundedRequestRejection } from './request-body';

// ── In-memory rate limiter (token bucket) ────────────────────────────

interface BucketEntry {
  tokens: number;
  lastRefill: number;
}

interface RateLimiterOptions {
  /** Max tokens (requests) per window */
  maxTokens: number;
  /** Refill rate: tokens per second */
  refillRate: number;
  /** Response message when rate limited */
  message?: string;
  /** Key extractor (default: IP address) */
  keyFn?: (req: Request, res: Response) => string;
  /** Consume an unread body when admission is rejected. */
  drainRejectedBody?: boolean;
  /** Stable machine-readable error code for boundary-specific limiters. */
  code?: string;
}

/**
 * Create a rate-limiting middleware using the token bucket algorithm.
 * Each unique key (default: IP) gets its own bucket.
 */
export function rateLimit(opts: RateLimiterOptions) {
  const { maxTokens, refillRate, message = 'That was too often. Wait a moment and try again.' } = opts;
  const keyFn = opts.keyFn ?? ((req: Request) => req.ip ?? req.socket.remoteAddress ?? 'unknown');
  const buckets = new Map<string, BucketEntry>();

  // Periodic cleanup to prevent memory leaks
  const CLEANUP_INTERVAL = 60_000;
  const STALE_THRESHOLD = 300_000; // 5 min
  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of buckets) {
      if (now - entry.lastRefill > STALE_THRESHOLD) buckets.delete(key);
    }
  }, CLEANUP_INTERVAL);
  cleanup.unref(); // Don't prevent process exit

  return (req: Request, res: Response, next: NextFunction) => {
    const key = keyFn(req, res);
    const now = Date.now();

    let entry = buckets.get(key);
    if (!entry) {
      entry = { tokens: maxTokens, lastRefill: now };
      buckets.set(key, entry);
    }

    // Refill tokens based on elapsed time
    // Wall clocks can move backwards after an NTP correction or a manual
    // adjustment. A rollback must never consume additional rate-limit tokens.
    const elapsed = Math.max(0, now - entry.lastRefill) / 1000;
    entry.tokens = Math.min(maxTokens, entry.tokens + elapsed * refillRate);
    entry.lastRefill = Math.max(entry.lastRefill, now);
    res.setHeader('X-RateLimit-Limit', String(maxTokens));

    if (entry.tokens < 1) {
      res.setHeader('X-RateLimit-Remaining', '0');
      const retryAfter = Math.ceil((1 - entry.tokens) / refillRate);
      res.setHeader('Retry-After', String(retryAfter));
      const payload = {
        ok: false,
        ...(opts.code ? { code: opts.code } : {}),
        error: message,
      };
      if (opts.drainRejectedBody) {
        void sendBoundedRequestRejection(req, res, 429, payload);
        return;
      }
      return res.status(429).json(payload);
    }

    entry.tokens -= 1;

    res.setHeader('X-RateLimit-Remaining', String(Math.floor(entry.tokens)));

    next();
  };
}

export const HELPER_RATE_LIMITS = Object.freeze({
  pairingAbuse: Object.freeze({ maxTokens: 60, windowSeconds: 60 }),
  pairingRedemption: Object.freeze({ maxTokens: 8, windowSeconds: 300 }),
  invalidToken: Object.freeze({ maxTokens: 240, windowSeconds: 60 }),
  authenticatedRead: Object.freeze({ maxTokens: 600, windowSeconds: 60 }),
  mutation: Object.freeze({ maxTokens: 60, windowSeconds: 60 }),
  sseConnectionsPerToken: 4,
});

export interface ConcurrentConnectionLimiter {
  activeCount(key: string): number;
  tryAcquire(key: string): (() => void) | null;
}

/** Track finite concurrent leases with idempotent release and per-key isolation. */
export function createConcurrentConnectionLimiter(maxConnections: number): ConcurrentConnectionLimiter {
  if (!Number.isSafeInteger(maxConnections) || maxConnections < 1) {
    throw new Error('Concurrent connection limit must be a positive integer');
  }
  const counts = new Map<string, number>();

  return Object.freeze({
    activeCount(key: string): number {
      return counts.get(key) ?? 0;
    },
    tryAcquire(key: string): (() => void) | null {
      const current = counts.get(key) ?? 0;
      if (current >= maxConnections) return null;
      counts.set(key, current + 1);

      let released = false;
      return () => {
        if (released) return;
        released = true;
        const active = counts.get(key) ?? 0;
        if (active <= 1) counts.delete(key);
        else counts.set(key, active - 1);
      };
    },
  });
}

// ── Pre-configured limiters ──────────────────────────────────────────

/** Auth endpoints: 20 attempts per minute */
export const authRateLimit = rateLimit({
  maxTokens: 20,
  refillRate: 20 / 60,  // 20 tokens per 60 seconds
  message: 'Too many tries to sign in. Wait a minute.',
});

/** Everything that goes to Apple's sign-in: 5 a minute, whichever form it comes from */
const APPLE_SIGN_INS = { maxTokens: 5, refillRate: 5 / 60, message: 'Too many tries to sign in to Apple. Wait a minute.' };
export const appleAuthRateLimit = rateLimit(APPLE_SIGN_INS);

/** The same for each paired phone. */
export function createHelperAppleRateLimit() {
  return rateLimit({ ...APPLE_SIGN_INS, keyFn: (_req, res) => String(res.locals.helperTokenDigest ?? 'missing'), code: 'RATE_LIMITED' });
}

/** Helper pairing: short-code redemption is intentionally tighter */
export function createHelperPairRateLimit() {
  return rateLimit({
    maxTokens: HELPER_RATE_LIMITS.pairingRedemption.maxTokens,
    refillRate: HELPER_RATE_LIMITS.pairingRedemption.maxTokens
      / HELPER_RATE_LIMITS.pairingRedemption.windowSeconds,
    message: 'Too many tries to pair. Wait a few minutes.',
    drainRejectedBody: true,
    code: 'RATE_LIMITED',
  });
}

/** All-method pairing abuse admission, separate from code redemption attempts. */
export function createHelperPairAbuseRateLimit() {
  return rateLimit({
    maxTokens: HELPER_RATE_LIMITS.pairingAbuse.maxTokens,
    refillRate: HELPER_RATE_LIMITS.pairingAbuse.maxTokens
      / HELPER_RATE_LIMITS.pairingAbuse.windowSeconds,
    message: 'Too many tries to pair. Wait a moment and try again.',
    drainRejectedBody: true,
    code: 'RATE_LIMITED',
  });
}

/** Helper requests are token-authenticated later, so bound invalid-token probing first. */
export function createHelperPreAuthRateLimit() {
  return rateLimit({
    maxTokens: HELPER_RATE_LIMITS.invalidToken.maxTokens,
    refillRate: HELPER_RATE_LIMITS.invalidToken.maxTokens
      / HELPER_RATE_LIMITS.invalidToken.windowSeconds,
    message: 'The iPhone app asked too often. Wait a moment and try again.',
    drainRejectedBody: true,
    code: 'RATE_LIMITED',
  });
}

/** Authenticated reads are isolated by the verified one-way helper-token digest. */
export function createHelperReadRateLimit() {
  return rateLimit({
    maxTokens: HELPER_RATE_LIMITS.authenticatedRead.maxTokens,
    refillRate: HELPER_RATE_LIMITS.authenticatedRead.maxTokens
      / HELPER_RATE_LIMITS.authenticatedRead.windowSeconds,
    message: 'The iPhone app asked too often. Wait a moment and try again.',
    keyFn: (_req, res) => String(res.locals.helperTokenDigest ?? 'missing'),
    drainRejectedBody: true,
    code: 'RATE_LIMITED',
  });
}

/** Mutations are keyed by a one-way token digest after helper authentication. */
export function createHelperMutationRateLimit() {
  return rateLimit({
    maxTokens: HELPER_RATE_LIMITS.mutation.maxTokens,
    refillRate: HELPER_RATE_LIMITS.mutation.maxTokens
      / HELPER_RATE_LIMITS.mutation.windowSeconds,
    message: 'The iPhone app asked for too much at once. Wait until something is done, then try again.',
    keyFn: (_req, res) => String(res.locals.helperTokenDigest ?? 'missing'),
    drainRejectedBody: true,
    code: 'RATE_LIMITED',
  });
}

/** Classify one authenticated helper request using the mounted helper-relative path. */
export function isHelperMutationRequest(
  req: Pick<Request, 'method' | 'path' | 'query'>,
): boolean {
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
    return true;
  }
  if (req.method === 'OPTIONS') return false;
  const normalizedPath = req.path.toLowerCase().replace(/\/+$/, '') || '/';
  return normalizedPath === '/app-ids' && req.query.sync === 'true';
}

/** One digest-scoped admission gate, mounted after helper auth and before parsers. */
export function createHelperAuthenticatedRateLimit() {
  const readRateLimit = createHelperReadRateLimit();
  const mutationRateLimit = createHelperMutationRateLimit();
  return (req: Request, res: Response, next: NextFunction) => (
    isHelperMutationRequest(req)
      ? mutationRateLimit(req, res, next)
      : readRateLimit(req, res, next)
  );
}

/** File upload: 10 per 5 minutes */
export const uploadRateLimit = rateLimit({
  maxTokens: 10,
  refillRate: 10 / 300,
  message: 'Too many uploads. Wait a moment and upload again.',
});

/** General API: 240 requests per minute */
export const generalRateLimit = rateLimit({
  maxTokens: 240,
  refillRate: 240 / 60,
  message: 'That was too often. Wait a moment and try again.',
});

// ── Input sanitization helpers ───────────────────────────────────────

/**
 * Sanitize string input: trim, remove null bytes, limit length.
 */
export function sanitizeString(input: unknown, maxLength = 1000): string | undefined {
  if (typeof input !== 'string') return undefined;
  return input
    .trim()
    .replace(/\0/g, '')  // Remove null bytes
    .slice(0, maxLength);
}

/**
 * Validate that a string looks like an email address.
 */
export function isValidEmail(input: string): boolean {
  // Simple but effective email regex — not RFC 5322 compliant, but good enough
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input) && input.length <= 254;
}

/**
 * Validate a UUID v4 string.
 */
export function isValidUUID(input: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input);
}

/**
 * Validate a UDID (40 hex chars for classic, or UUID format for newer devices).
 */
export function isValidUDID(input: string): boolean {
  return /^[0-9a-fA-F]{40}$/.test(input) || /^[0-9a-fA-F]{8}-[0-9a-fA-F]{16}$/.test(input);
}


// CSRF Protection (double-submit cookie)
interface CsrfOptions {
  skipPaths?: string[];
  /** Callers that proved who they are in a way no other page can make a browser do. */
  isTrusted?: (req: Request) => boolean;
}
export function csrfProtection(opts: CsrfOptions = {}) {
  if (process.env.NODE_ENV === 'test') return (_req: Request, _res: Response, next: NextFunction) => next();
  const skip = (opts.skipPaths ?? []).map(path => normalizePath(path));
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.cookies || !req.cookies._csrf) {
      const token = crypto.randomBytes(24).toString('base64url');
      res.cookie('_csrf', token, { sameSite: 'strict', path: '/' });
    }
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method) || opts.isTrusted?.(req)) return next();
    const requestPaths = [req.path, req.baseUrl + req.path, req.originalUrl]
      .map(path => normalizePath(path));
    if (requestPaths.some(path => skip.some(skipPath => path === skipPath || path.startsWith(skipPath + '/')))) {
      return next();
    }
    const cookieToken = req.cookies._csrf as string | undefined;
    const headerToken = req.headers['x-csrf-token'] as string | undefined;
    if (!cookieToken || !headerToken ||
        cookieToken.length !== headerToken.length ||
        !crypto.timingSafeEqual(Buffer.from(cookieToken), Buffer.from(headerToken))) {
      return res.status(403).json({ ok: false, error: 'This page is too old. Reload it and try again.' });
    }
    next();
  };
}

function normalizePath(path: string): string {
  const withoutQuery = path.split('?')[0] ?? path;
  return withoutQuery.replace(/\/+$/, '') || '/';
}
