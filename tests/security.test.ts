// ─── Security Utilities Tests ─────────────────────────────────────────

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';
import {
  createConcurrentConnectionLimiter,
  createHelperReadRateLimit,
  HELPER_RATE_LIMITS,
  sanitizeString,
  isValidEmail,
  isValidUUID,
  isValidUDID,
  rateLimit,
} from '../src/server/utils/security';

const require = createRequire(path.join(process.cwd(), 'tests', 'security.test.ts'));

function versionAtLeast(actual: string, minimum: string): boolean {
  const actualParts = actual.split('.').map(Number);
  const minimumParts = minimum.split('.').map(Number);
  for (let index = 0; index < Math.max(actualParts.length, minimumParts.length); index += 1) {
    const actualPart = actualParts[index] ?? 0;
    const minimumPart = minimumParts[index] ?? 0;
    if (actualPart !== minimumPart) return actualPart > minimumPart;
  }
  return true;
}

describe('upload parser security floors', () => {
  it('keeps the IPA archive parser above the crafted-allocation fix', () => {
    const version = require('adm-zip/package.json').version as string;
    expect(versionAtLeast(version, '0.6.0')).toBe(true);
  });

  it('keeps the multipart parser above the nested-field and abort-cleanup fixes', () => {
    const version = require('multer/package.json').version as string;
    expect(versionAtLeast(version, '2.2.0')).toBe(true);
  });
});

describe('rateLimit', () => {
  it('does not refill before a rolled-back clock recovers past its high-water mark', () => {
    let now = 100_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const limiter = rateLimit({ maxTokens: 1, refillRate: 1 });
    const request = { ip: 'clock-test' } as any;

    const run = () => {
      const headers = new Map<string, string>();
      let status = 200;
      let admitted = false;
      const response = {
        setHeader(name: string, value: string) {
          headers.set(name.toLowerCase(), String(value));
        },
        status(value: number) {
          status = value;
          return response;
        },
        json() {
          return response;
        },
      } as any;
      limiter(request, response, () => { admitted = true; });
      return { admitted, headers, status };
    };

    try {
      expect(run()).toMatchObject({ admitted: true, status: 200 });

      now = 50_000;
      expect(run()).toMatchObject({ admitted: false, status: 429 });

      now = 60_000;
      expect(run()).toMatchObject({ admitted: false, status: 429 });

      now = 100_500;
      const partial = run();
      expect(partial).toMatchObject({ admitted: false, status: 429 });
      expect(partial.headers.get('x-ratelimit-remaining')).toBe('0');

      now = 101_000;
      expect(run()).toMatchObject({ admitted: true, status: 200 });
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('bounds authenticated helper reads per verified token without sharing tokens', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_774_694_400_000);
    const limiter = createHelperReadRateLimit();
    const request = {
      destroyed: false,
      ip: 'shared-lan-address',
      readableEnded: true,
    } as any;

    const run = (helperTokenDigest: string) => {
      const headers = new Map<string, string>();
      const result: {
        admitted: boolean;
        body?: unknown;
        headers: Map<string, string>;
        status: number;
      } = { admitted: false, headers, status: 200 };
      const response = {
        locals: { helperTokenDigest },
        setHeader(name: string, value: string) {
          headers.set(name.toLowerCase(), String(value));
        },
        status(value: number) {
          result.status = value;
          return response;
        },
        json(value: unknown) {
          result.body = value;
          return response;
        },
      } as any;
      limiter(request, response, () => { result.admitted = true; });
      return result;
    };

    for (let index = 0; index < HELPER_RATE_LIMITS.authenticatedRead.maxTokens; index += 1) {
      expect(run('token-a')).toMatchObject({ admitted: true, status: 200 });
    }
    const limited = run('token-a');
    await Promise.resolve();
    expect(limited).toMatchObject({
      admitted: false,
      body: {
        ok: false,
        code: 'RATE_LIMITED',
        error: 'The iPhone app asked too often. Wait a moment and try again.',
      },
      status: 429,
    });
    expect(limited.headers.get('x-ratelimit-limit'))
      .toBe(String(HELPER_RATE_LIMITS.authenticatedRead.maxTokens));
    expect(limited.headers.get('x-ratelimit-remaining')).toBe('0');
    expect(run('token-b')).toMatchObject({ admitted: true, status: 200 });
    nowSpy.mockRestore();
  });
});

describe('createConcurrentConnectionLimiter', () => {
  it('enforces an exact per-token boundary and releases every lease at most once', () => {
    const limiter = createConcurrentConnectionLimiter(HELPER_RATE_LIMITS.sseConnectionsPerToken);
    const releases = Array.from(
      { length: HELPER_RATE_LIMITS.sseConnectionsPerToken },
      () => limiter.tryAcquire('token-a'),
    );

    expect(releases.every((release) => typeof release === 'function')).toBe(true);
    expect(limiter.activeCount('token-a')).toBe(HELPER_RATE_LIMITS.sseConnectionsPerToken);
    expect(limiter.tryAcquire('token-a')).toBeNull();

    const tokenBRelease = limiter.tryAcquire('token-b');
    expect(tokenBRelease).toBeTypeOf('function');
    expect(limiter.activeCount('token-b')).toBe(1);

    releases[0]!();
    releases[0]!();
    expect(limiter.activeCount('token-a')).toBe(HELPER_RATE_LIMITS.sseConnectionsPerToken - 1);
    const replacement = limiter.tryAcquire('token-a');
    expect(replacement).toBeTypeOf('function');
    expect(limiter.activeCount('token-a')).toBe(HELPER_RATE_LIMITS.sseConnectionsPerToken);

    for (const release of releases.slice(1)) release!();
    replacement!();
    tokenBRelease!();
    expect(limiter.activeCount('token-a')).toBe(0);
    expect(limiter.activeCount('token-b')).toBe(0);
  });
});

describe('sanitizeString', () => {
  it('trims whitespace', () => {
    expect(sanitizeString('  hello  ')).toBe('hello');
  });

  it('removes null bytes', () => {
    expect(sanitizeString('he\0llo')).toBe('hello');
  });

  it('truncates to maxLength', () => {
    expect(sanitizeString('abcdefgh', 5)).toBe('abcde');
  });

  it('returns undefined for non-string input', () => {
    expect(sanitizeString(123)).toBeUndefined();
    expect(sanitizeString(null)).toBeUndefined();
    expect(sanitizeString(undefined)).toBeUndefined();
    expect(sanitizeString({})).toBeUndefined();
  });

  it('handles empty strings', () => {
    expect(sanitizeString('')).toBe('');
    expect(sanitizeString('   ')).toBe('');
  });
});

describe('isValidEmail', () => {
  it('accepts valid emails', () => {
    expect(isValidEmail('user@example.com')).toBe(true);
    expect(isValidEmail('user.name@domain.co.uk')).toBe(true);
    expect(isValidEmail('a@b.cc')).toBe(true);
  });

  it('rejects invalid emails', () => {
    expect(isValidEmail('')).toBe(false);
    expect(isValidEmail('not-an-email')).toBe(false);
    expect(isValidEmail('@domain.com')).toBe(false);
    expect(isValidEmail('user@')).toBe(false);
    expect(isValidEmail('user @domain.com')).toBe(false);
  });

  it('rejects emails over 254 chars', () => {
    const longEmail = 'a'.repeat(250) + '@b.cc';
    expect(isValidEmail(longEmail)).toBe(false);
  });
});

describe('isValidUUID', () => {
  it('accepts valid UUID v4', () => {
    expect(isValidUUID('12345678-1234-4123-8123-123456789abc')).toBe(true);
    expect(isValidUUID('00000000-0000-4000-a000-000000000000')).toBe(true);
  });

  it('rejects non-v4 UUIDs', () => {
    expect(isValidUUID('12345678-1234-1234-1234-123456789abc')).toBe(false); // version 1
    expect(isValidUUID('not-a-uuid')).toBe(false);
    expect(isValidUUID('')).toBe(false);
  });
});

describe('isValidUDID', () => {
  it('accepts 40-char hex UDIDs', () => {
    expect(isValidUDID('a'.repeat(40))).toBe(true);
    expect(isValidUDID('0123456789abcdef0123456789ABCDEF01234567')).toBe(true);
  });

  it('accepts UUID-style UDIDs (newer devices)', () => {
    expect(isValidUDID('00008110-001234560A12401E')).toBe(true);
  });

  it('rejects invalid UDIDs', () => {
    expect(isValidUDID('too-short')).toBe(false);
    expect(isValidUDID('')).toBe(false);
    expect(isValidUDID('g'.repeat(40))).toBe(false); // not hex
  });
});
