// ─── Request Validation ──────────────────────────────────────────────
// Lightweight typed request validators for API routes.
// No external deps — uses the security helpers + typed assertions.

import type { Request, Response, NextFunction } from 'express';
import type { SchedulerConfig } from '../../shared/types';
import { checkSchedulerSettings } from '../services/scheduler-config';
import { ValidationError } from './errors';
import { sanitizeString, isValidEmail } from './security';

// ── Generic validator middleware factory ──────────────────────────────

type ValidatorFn = (body: Record<string, unknown>) => Record<string, unknown>;

/**
 * Create an Express middleware that validates req.body using the given
 * validator function. On success, replaces req.body with the validated
 * (sanitized) result. On failure, responds with 400.
 */
export function validateBody(validator: ValidatorFn) {
  return (req: Request, res: Response, next: NextFunction) => {
    try {
      const body = typeof req.body === 'object' && req.body !== null ? req.body : {};
      req.body = validator(body as Record<string, unknown>);
      next();
    } catch (err) {
      if (err instanceof ValidationError) {
        return res.status(400).json({ ok: false, error: err.message });
      }
      next(err);
    }
  };
}

// ── Field helpers ────────────────────────────────────────────────────

function requireString(obj: Record<string, unknown>, field: string, opts?: { maxLength?: number; label?: string }): string {
  const raw = obj[field];
  const clean = sanitizeString(raw, opts?.maxLength ?? 500);
  if (!clean || clean.length === 0) {
    throw new ValidationError(`${opts?.label ?? field} is required`);
  }
  return clean;
}

function optionalString(obj: Record<string, unknown>, field: string, opts?: { maxLength?: number }): string | undefined {
  const raw = obj[field];
  if (raw === undefined || raw === null || raw === '') return undefined;
  return sanitizeString(raw, opts?.maxLength ?? 500);
}

function requireNumber(obj: Record<string, unknown>, field: string, opts?: { min?: number; max?: number; label?: string }): number {
  const raw = obj[field];
  const num = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN;
  if (isNaN(num) || !isFinite(num)) {
    throw new ValidationError(`${opts?.label ?? field} must be a number`);
  }
  if (opts?.min !== undefined && num < opts.min) {
    throw new ValidationError(`${opts?.label ?? field} must be at least ${opts.min}`);
  }
  if (opts?.max !== undefined && num > opts.max) {
    throw new ValidationError(`${opts?.label ?? field} must be at most ${opts.max}`);
  }
  return num;
}

function requireSafeInteger(
  obj: Record<string, unknown>,
  field: string,
  opts?: { min?: number; max?: number; label?: string },
): number {
  const value = requireNumber(obj, field, opts);
  if (!Number.isSafeInteger(value)) {
    throw new ValidationError(`${opts?.label ?? field} must be a whole number`);
  }
  return value;
}

function readExpectedJobVersion(body: Record<string, unknown>) {
  return {
    expectedRevision: requireSafeInteger(body, 'expectedRevision', {
      min: 0,
      max: Number.MAX_SAFE_INTEGER,
      label: 'Expected revision',
    }),
    expectedUpdatedAt: requireString(body, 'expectedUpdatedAt', {
      maxLength: 64,
      label: 'Expected update time',
    }),
  };
}

function optionalBoolean(obj: Record<string, unknown>, field: string): boolean | undefined {
  const raw = obj[field];
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === 'boolean') return raw;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return undefined;
}

/** Also used for imported settings, so both follow the same rules. */
export function requireSchedulerSettings(input: Record<string, unknown>): Partial<SchedulerConfig> {
  const { settings, invalid } = checkSchedulerSettings(input);
  if (invalid.length > 0) throw new ValidationError(`These schedule settings are not allowed: ${invalid.join(', ')}`);
  return settings;
}

// ── Route-specific validators ────────────────────────────────────────

export const validators = {
  /** POST /api/auth/setup — { username, password, setupCode? } */
  authSetup: validateBody((body) => {
    const username = requireString(body, 'username', { maxLength: 64, label: 'Username' });
    const password = requireString(body, 'password', { maxLength: 128, label: 'Password' });
    if (password.length < 8) throw new ValidationError('The password needs at least 8 characters');
    if (!/^[a-zA-Z0-9_-]+$/.test(username)) throw new ValidationError('The username can have letters, numbers, - and _');
    const setupCode = typeof body.setupCode === 'string' ? body.setupCode.slice(0, 32) : '';
    return { username, password, ...(setupCode ? { setupCode } : {}) };
  }),

  /** POST /api/auth/login — { username, password } */
  authLogin: validateBody((body) => ({
    username: requireString(body, 'username', { maxLength: 64 }),
    password: requireString(body, 'password', { maxLength: 128 }),
  })),

  /** POST /api/auth/password — { currentPassword, newPassword } */
  authPassword: validateBody((body) => {
    const newPassword = requireString(body, 'newPassword', { maxLength: 128, label: 'New password' });
    if (newPassword.length < 8) throw new ValidationError('The new password needs at least 8 characters');
    return {
      currentPassword: requireString(body, 'currentPassword', { maxLength: 128, label: 'Current password' }),
      newPassword,
    };
  }),

  /** POST /api/apple/signin — { appleId, password }, and { isUnlocked, lock } for the lock that its owner says is over */
  appleSignIn: validateBody((body) => {
    const appleId = requireString(body, 'appleId', { maxLength: 254, label: 'Apple Account' });
    if (!isValidEmail(appleId)) throw new ValidationError('Enter the email address of your Apple Account');
    return {
      appleId,
      password: requireString(body, 'password', { maxLength: 256, label: 'Password' }),
      unlocked: body.isUnlocked === true && Number.isSafeInteger(body.lock) ? body.lock as number : null,
    };
  }),

  /** POST /api/apple/2fa — { appleId, password, code, requestId? } */
  apple2FA: validateBody((body) => {
    const code = requireString(body, 'code', { maxLength: 6, label: 'The code from Apple' });
    if (!/^\d{6}$/.test(code)) throw new ValidationError('The code from Apple has 6 digits');
    return {
      appleId: requireString(body, 'appleId', { maxLength: 254 }),
      password: requireString(body, 'password', { maxLength: 256 }),
      code,
      requestId: optionalString(body, 'requestId', { maxLength: 64 }),
    };
  }),

  /** POST /api/apple/accounts/:id/reauth/2fa — { code, requestId? } */
  apple2FACode: validateBody((body) => {
    const code = requireString(body, 'code', { maxLength: 6, label: 'The code from Apple' });
    if (!/^\d{6}$/.test(code)) throw new ValidationError('The code from Apple has 6 digits');
    return { code, requestId: optionalString(body, 'requestId', { maxLength: 64 }) };
  }),

  /** POST /api/apple/2fa/sms — { appleId, phoneNumberId|phoneId } */
  appleSMS: validateBody((body) => {
    const phoneIdField = body.phoneId !== undefined ? 'phoneId' : 'phoneNumberId';
    return {
      appleId: requireString(body, 'appleId', { maxLength: 254 }),
      phoneId: requireNumber(body, phoneIdField, { min: 0, max: 100, label: 'Phone ID' }),
      requestId: optionalString(body, 'requestId', { maxLength: 64 }),
    };
  }),

  /** POST /api/apple/2fa/resend — { appleId, requestId? } */
  appleResend: validateBody((body) => ({
    appleId: requireString(body, 'appleId', { maxLength: 254 }),
    requestId: optionalString(body, 'requestId', { maxLength: 64 }),
  })),

  /** POST /api/install — { accountId, ipaId, deviceUdid, includeExtensions? } */
  startInstall: validateBody((body) => {
    const bundleIdStrategy = optionalString(body, 'bundleIdStrategy', { maxLength: 32 });
    if (bundleIdStrategy && bundleIdStrategy !== 'deterministic' && bundleIdStrategy !== 'randomized') {
      throw new ValidationError('Bundle ID strategy must be deterministic or randomized');
    }

    return {
      accountId: requireString(body, 'accountId', { maxLength: 64, label: 'An Apple Account' }),
      ipaId: requireString(body, 'ipaId', { maxLength: 64, label: 'An app file' }),
      deviceUdid: requireString(body, 'deviceUdid', { maxLength: 64, label: 'A device' }),
      includeExtensions: optionalBoolean(body, 'includeExtensions') ?? false,
      bundleIdStrategy: bundleIdStrategy ?? 'randomized',
      customDisplayName: optionalString(body, 'customDisplayName', { maxLength: 50 }),
    };
  }),

  /** POST /api/install/jobs/:id/cancel — exact rendered receipt version */
  jobCommand: validateBody((body) => readExpectedJobVersion(body)),

  /** POST /api/install/jobs/:id/2fa — code, requestId? and the exact rendered receipt version */
  jobTwoFA: validateBody((body) => {
    const code = requireString(body, 'code', { maxLength: 6, label: 'The code from Apple' });
    if (!/^\d{6}$/.test(code)) throw new ValidationError('The code from Apple has 6 digits');
    return { code, requestId: optionalString(body, 'requestId', { maxLength: 64 }), ...readExpectedJobVersion(body) };
  }),

  /** POST /api/system/scheduler — { enabled?, checkIntervalMs?, refreshThresholdMs? } */
  /** POST /api/helper/automatic-renewal — { enabled }. How often SideLink looks is set on the computer. */
  automaticRenewal: validateBody((body) => {
    if (typeof body.enabled !== 'boolean' || Object.keys(body).length !== 1) throw new ValidationError('Choose on or off');
    return { enabled: body.enabled };
  }),

  schedulerUpdate: validateBody((body) => ({ ...requireSchedulerSettings(body) })),
};
