// ─── Application Errors ─────────────────────────────────────────────
// Typed error hierarchy for the entire application.

import { randomUUID } from 'node:crypto';
import { FREE_ACCOUNT_LIMITS } from '../../shared/constants';
import { CODE_WAS_REPLACED } from '../../shared/apple-code';
import { CERTIFICATE_PAUSED } from '../../shared/certificate';
import { formatTime, formatWhen } from '../../shared/format-day';
import { CodeEnd } from '../apple/code-end';
import type { AppleTrustedPhoneNumber } from '../../shared/types';

export class AppError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly statusCode: number = 500,
    public readonly action?: string,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

/** What went wrong and what to do about it, for a person. */
export function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const action = error instanceof AppError ? error.action : undefined;
  if (!action) return error.message;
  return `${error.message}${/[.!?]$/.test(error.message) ? '' : '.'} ${action}`;
}

// ─── Saving Before Apple Is Asked ───────────────────────────────────

/** SideLink would forget that it asked, so it does not ask. */
export class CannotSaveError extends AppError {
  constructor() {
    super('CANNOT_SAVE', 'SideLink cannot save anything on this disk, so it asks Apple for nothing', 507, 'Make some room on it, or let SideLink write into its folder. Then try again.');
    this.name = 'CannotSaveError';
  }
}

export const isAboutTheDisk = (error: unknown) => /^SQLITE_(?:FULL|READONLY|IOERR|CANTOPEN|BUSY|LOCKED)/.test(String((error as { code?: unknown } | null)?.code));

/** Saves what has to be there before Apple is asked, or says that it cannot. */
export function saveFirst<T>(save: () => T): T {
  try {
    return save();
  } catch (error) {
    throw isAboutTheDisk(error) ? new CannotSaveError() : error;
  }
}

/** Apple never got the request, so its note goes. When the disk takes nothing the note stays, and SideLink only waits longer than it has to. */
export function putBack(save: () => void): void {
  try {
    save();
  } catch (error) {
    if (!isAboutTheDisk(error)) throw error;
  }
}

// ─── Apple Auth Errors ──────────────────────────────────────────────

export class AppleAuthError extends AppError {
  constructor(code: string, message: string, action?: string) {
    super(code, message, 401, action);
    this.name = 'AppleAuthError';
  }
}

/** SideLink waits by itself before it signs in again, so that Apple does not lock the account. */
export class SignInPausedError extends AppleAuthError {
  /** The code is another one when Apple itself has just asked for the pause. */
  constructor(message: string, public readonly until: string, action: string, code: 'APPLE_SIGN_IN_PAUSED' | 'APPLE_WANTS_A_PAUSE' = 'APPLE_SIGN_IN_PAUSED') {
    super(code, `${message} ${until}`, action);
    this.name = 'SignInPausedError';
  }
}

/** Apple has locked the account, or nobody knows. */
export class AccountLockedError extends AppleAuthError {
  constructor(message: string, action: string, code: 'APPLE_AUTH_ACCOUNT_LOCKED' | 'APPLE_END_UNKNOWN' = 'APPLE_AUTH_ACCOUNT_LOCKED') {
    super(code, message, action);
    this.name = 'AccountLockedError';
  }
}

/** Until when, from a saved message, or null when it is about something else. Only the words of an error are saved. */
export function signInPauseEnd(message: string | null | undefined): string | null {
  return / is possible at (\d{1,2}:\d{2}\s[AP]M(?: on \w+, \w+ \d{1,2})?)/.exec(message ?? '')?.[1] ?? null;
}

/** What became of the last code Apple was asked to send. */
export interface AppleCodeDelivery {
  /** The ID of a phone, or null when Apple has sent none. */
  sentTo: 'devices' | number | null;
  /** Why the newest one was not sent. */
  problem?: Error;
}

/** What can be wrong with a code while another one still helps. A waiting job keeps these words. */
export const CODE_PROBLEMS = {
  APPLE_2FA_INVALID_CODE: 'That code was wrong. Enter the newest code from Apple.',
  APPLE_2FA_NOT_CHECKED: 'SideLink could not reach Apple to check the code. Try again.',
  APPLE_2FA_ASKED_AGAIN: CODE_WAS_REPLACED,
  APPLE_2FA_OTHER_SIGN_IN: 'This code belongs to a newer sign-in with another password. Enter it where that one was started.',
} as const;

/** The same when the time for the code ran out while Apple looked at it. */
export const CODE_PROBLEMS_TOO_LATE: Record<string, string> = {
  APPLE_2FA_INVALID_CODE: 'That code was wrong, and there is no time left for another one. Sign in again to get a new code.',
  APPLE_2FA_NOT_CHECKED: 'SideLink could not reach Apple to check the code, and there is no time left to try again. Sign in again to get a new code.',
};

/** Apple wants a code. Everyone who signs in with this Apple ID can wait for it together. */
export class Apple2FARequiredError extends AppError {
  /** For a screen that asks whether this code can still be entered. */
  readonly id: string = randomUUID();
  readonly end: CodeEnd;
  delivery: AppleCodeDelivery = { sentTo: null };
  /** How many codes Apple has sent for it. What somebody typed before the newest one does not work any more. */
  codesSent = 0;

  constructor(
    public readonly authType: string,
    public readonly trustedPhoneNumbers: AppleTrustedPhoneNumber[] = [],
    isStillTaken?: () => boolean,
  ) {
    super('APPLE_2FA_REQUIRED', 'Apple wants a code', 409, 'Choose Sign in again on the page Apple Account, then try again.');
    this.name = 'Apple2FARequiredError';
    this.end = new CodeEnd(undefined, isStillTaken);
  }
}

export class AppleRuntimeError extends AppError {
  constructor(message: string, action?: string) {
    super('APPLE_RUNTIME_ERROR', message, 503, action);
    this.name = 'AppleRuntimeError';
  }
}

// ─── Provisioning Errors ────────────────────────────────────────────

export class ProvisioningError extends AppError {
  /** `appleCode` is the number Apple gave with a refusal. */
  constructor(code: string, message: string, action?: string, public readonly appleCode?: number) {
    super(code, message, 422, action);
    this.name = 'ProvisioningError';
  }
}

/** Apple sent a profile without SideLink's certificate. That alone does not say that the certificate is gone: unless it is new, it can be an old profile. */
export class ProfileWithoutCertificateError extends ProvisioningError {
  constructor(readonly isNew: boolean) {
    super('PROFILE_WITHOUT_CERTIFICATE', 'Apple sent a profile without the certificate SideLink uses now. Nothing was installed. Try again later.');
    this.name = 'ProfileWithoutCertificateError';
  }
}

/**
 * Apple does not show SideLink's certificate, so an app signed with it may not
 * open. SideLink ends nothing by itself here. Replace asks Apple about this one
 * certificate, and that has a clear answer.
 */
export class CertificateMissingError extends ProvisioningError {
  /** `reason` is what Apple said, in case it was about something else. */
  constructor(what: string, reason?: string) {
    super('PROFILE_CERTIFICATE_MISSING', `${what} Open the page Apple Account, replace the certificate there, and try again.${reason ? ` The reason: ${reason}` : ''}`);
    this.name = 'CertificateMissingError';
  }
}

/** The same for a job that failed. Only its words are saved. */
export function asksToReplaceCertificate(message: string | null | undefined): boolean {
  return !!message && message.includes('replace the certificate there');
}

const KEPT_BY_OLD_CERTIFICATE = 'An older certificate at Apple keeps this app from lasting longer.';

/**
 * Whether a renewal failed only because Apple gives nothing longer beside an older certificate. The app
 * lost nothing by that and SideLink goes on by itself, so nobody is told. Every other reason is told,
 * whatever the app waits for: the scheduler, Today, the webhook and the desktop notice all ask here.
 */
export function isKeptByOldCertificate(message: string | null | undefined): boolean {
  return !!message && message.startsWith(KEPT_BY_OLD_CERTIFICATE);
}

/**
 * Too early: the app cannot last longer now, and all apps of an account share the time when
 * SideLink tries that again. So Apple was asked nothing, and the message says when it goes on.
 * A task that meets this ends without a failure, and only its log keeps the words.
 */
export class CertificateNotYetError extends ProvisioningError {
  constructor(waitsFor: 'certificate-retry' | 'old-certificate', atMs: number) {
    const time = formatTime(atMs);
    if (waitsFor === 'old-certificate') super('CERT_NOT_YET', `${KEPT_BY_OLD_CERTIFICATE} SideLink tries again at ${time}.`);
    else super('CERT_NOT_YET', `SideLink has no new signing certificate yet, and this app already lasts as long as the one it has. SideLink asks Apple again at ${time}.`,
      'If you do not want to wait, press Replace on the page Apple Account.');
    this.name = 'CertificateNotYetError';
  }
}

/** Somebody pressed too often, so Apple was asked nothing. */
export class CertificatePausedError extends AppError {
  constructor(untilMs: number) {
    super('CERT_PAUSED', `${CERTIFICATE_PAUSED} ${formatWhen(untilMs)}`, 429, 'The pause keeps Apple from getting too many requests.');
    this.name = 'CertificatePausedError';
  }
}

/** What it says, with the time, from a saved message. Null when that is about something else. */
export function certificatePauseIn(message: string | null | undefined): string | null {
  return new RegExp(`^${CERTIFICATE_PAUSED} \\d{1,2}:\\d{2}\\s[AP]M(?: on \\w+, \\w+ \\d{1,2})?`).exec(message ?? '')?.[0] ?? null;
}

/**
 * Apple gave a profile that lasts only until `expiresAt`. That can still be longer than the
 * app lasts now. When it is new, Apple gives none that lasts longer. Else it is an old one.
 */
export class ShortProfileError extends ProvisioningError {
  constructor(readonly expiresAt: number, readonly isNew: boolean) {
    super('PROFILE_NOT_ADVANCED', isNew
      ? `${KEPT_BY_OLD_CERTIFICATE} Nothing was installed.`
      : 'Apple only offered a profile that does not last longer than the one in use. Nothing was installed. Try again later.');
    this.name = 'ShortProfileError';
  }
}

/** The same when SideLink wanted to end that certificate and Apple gave no clear answer. It says both, and is the same kind of failure as before. */
export function keptByOldCertificate(failure: unknown): ProvisioningError {
  const code = failure instanceof AppError ? failure.code : 'APPLE_NO_ANSWER';
  return new ProvisioningError(code, `${KEPT_BY_OLD_CERTIFICATE} SideLink could not end that one, because Apple gave no clear answer. Nothing was installed.`);
}

/**
 * Apple was asked and did not clearly say yes or no: no connection, half an
 * answer, or a fault on its side. Nobody knows whether it did what was asked, so
 * this is never taken as a yes, and never as "it did not happen".
 */
export class AppleNoAnswerError extends ProvisioningError {
  /** `wantsPause` when Apple had too many requests. Asking again at once makes that worse. */
  constructor(reason: string, readonly wantsPause = false) {
    super('APPLE_NO_ANSWER', `SideLink got no clear answer from Apple (${reason}). Try again in a few minutes.`);
    this.name = 'AppleNoAnswerError';
  }
}

/** Refusals SideLink acts on. The numbers are the ones AltSign and Apple's own messages use. */
const APPLE_REFUSALS = {
  certificateSlotsFull: [7460],
  appIdLimit: [9120],
  appIdTaken: [9400, 9401],
  /** There is no such certificate. */
  certificateGone: [7252],
} as const;

export function isAppleRefusal(error: unknown, kind: keyof typeof APPLE_REFUSALS): boolean {
  const code = (error as { appleCode?: number } | null)?.appleCode;
  return code !== undefined && (APPLE_REFUSALS[kind] as readonly number[]).includes(code);
}

export function isExpiredDeveloperSessionError(error: unknown): boolean {
  if (!(error instanceof ProvisioningError)) return false;
  const normalized = `${error.code} ${error.message}`.toLowerCase();
  return error.code === 'APPLE_SESSION_EXPIRED'
    || normalized.includes('session has expired')
    || error.appleCode === 1100 || /\bcode: 1100\b/.test(normalized);
}

/** Apple looked at the question and said no. */
export function didAppleRefuse(error: unknown): boolean {
  return (error as { appleCode?: number } | null)?.appleCode !== undefined && !isExpiredDeveloperSessionError(error);
}

/** The job was cancelled or its phone is gone, so SideLink did not send the next change. Other jobs go on. */
export function isJobStopped(error: unknown): boolean {
  return error instanceof PipelineError || error instanceof DeviceError;
}

/**
 * Apple never looked at the question: the session was over, Apple wants a code first, the
 * job stopped, somebody pressed too often, or a part of SideLink failed before anything was sent. So everything at Apple is as
 * it was, and that says nothing about what was asked. These are all there are. What
 * SideLink says itself, for example that it could not check, comes after a question.
 */
export function wasNeverAsked(error: unknown): boolean {
  return isExpiredDeveloperSessionError(error) || isJobStopped(error) || error instanceof AppleRuntimeError
    || error instanceof Apple2FARequiredError || error instanceof AppleAuthError
    || error instanceof CertificatePausedError || error instanceof CannotSaveError;
}

export class WeeklyAppIdLimitError extends ProvisioningError {
  constructor() {
    super(
      'APP_ID_WEEKLY_LIMIT_REACHED',
      `Apple says this Apple Account has reached its weekly App ID limit. A free Apple Account can make ${FREE_ACCOUNT_LIMITS.maxNewAppIdsPerWeek} new App IDs in seven days, and each app and each extension needs one. Try again in a few days, or install without extensions.`,
    );
    this.name = 'WeeklyAppIdLimitError';
  }
}

// ─── Device Errors ──────────────────────────────────────────────────

export class DeviceError extends AppError {
  constructor(code: string, message: string, action?: string) {
    super(code, message, 422, action);
    this.name = 'DeviceError';
  }
}

export class DeviceBusyError extends AppError {
  constructor() {
    super('DEVICE_BUSY', 'SideLink is still busy with this device. Nothing was changed. Try again when it is done.', 409);
    this.name = 'DeviceBusyError';
  }
}

// ─── Signing Errors ─────────────────────────────────────────────────

export class SigningError extends AppError {
  constructor(code: string, message: string, action?: string) {
    super(code, message, 500, action);
    this.name = 'SigningError';
  }
}

// ─── Pipeline Errors ────────────────────────────────────────────────

export class PipelineError extends AppError {
  constructor(code: string, message: string, action?: string) {
    super(code, message, 500, action);
    this.name = 'PipelineError';
  }
}

// ─── Not Found ──────────────────────────────────────────────────────

const GONE = {
  app: 'This app is no longer in Apps',
  file: 'This app file is no longer in Library',
  account: 'This Apple Account is no longer in SideLink',
};

/** Somebody removed it, maybe a moment ago and in another window. */
export class NotFoundError extends AppError {
  constructor(what: keyof typeof GONE) {
    super('NOT_FOUND', GONE[what], 404);
    this.name = 'NotFoundError';
  }
}

// ─── Validation ─────────────────────────────────────────────────────

export class ValidationError extends AppError {
  constructor(message: string) {
    super('VALIDATION_ERROR', message, 400);
    this.name = 'ValidationError';
  }
}

/** An app file SideLink cannot use. The message says why and what to do. */
export class AppFileError extends AppError {
  constructor(code: 'APP_FILE_BROKEN' | 'APP_FILE_CHANGED' | 'APP_FILE_NO_APP' | 'APP_FILE_SEVERAL_APPS' | 'APP_FILE_TOO_LARGE', message: string) {
    super(code, message, 400);
    this.name = 'AppFileError';
  }
}

// ─── Auth ───────────────────────────────────────────────────────────

export class AuthError extends AppError {
  constructor(message: string = 'Sign in to SideLink first', statusCode = 401) {
    super('AUTH_REQUIRED', message, statusCode);
    this.name = 'AuthError';
  }
}

export class LockoutError extends AppError {
  constructor(minutesRemaining: number) {
    super(
      'ACCOUNT_LOCKED',
      `The password was wrong too often. Try again in ${minutesRemaining} minutes.`,
      429,
    );
    this.name = 'LockoutError';
  }
}
