// ─── Open Code Requests ─────────────────────────────────────────────
// Apple is asked for a code once. Whoever signs in with the same Apple ID after
// that waits for the same code: a page, a phone and every job. Only "Send a new
// code" makes Apple send another one.

import { createHmac, randomBytes } from 'node:crypto';
import { Apple2FARequiredError } from '../utils/errors';

export interface CodeRequest {
  adsid: string;
  idmsToken: string;
  password: string;
  /** What everyone who waits for this code is told. */
  error: Apple2FARequiredError;
  /** Set when the code comes by SMS. Apple checks those with the phone that was asked. */
  smsPhoneId?: number;
  /** Apple took the code, but signing in after it did not work yet. */
  accepted?: boolean;
}

/** At most one per Apple ID. */
const requests = new Map<string, CodeRequest>();
const markKey = randomBytes(32);

/** People type the same Apple ID with other capitals. */
export function appleIdKey(appleId: string): string {
  return appleId.trim().toLowerCase();
}

/** Tells two passwords apart without keeping either. */
export function markPassword(password: string): string {
  return createHmac('sha256', markKey).update(password).digest('base64');
}

export function openCodeRequest(appleId: string, request: CodeRequest): void {
  requests.set(appleIdKey(appleId), request);
}

/** The request that still waits for a code. With a password, only one made with that password. */
export function findCodeRequest(appleId: string, password?: string): CodeRequest | null {
  const key = appleIdKey(appleId);
  const request = requests.get(key);
  if (!request) return null;
  if (request.error.expiresAt <= Date.now()) {
    requests.delete(key);
    return null;
  }
  return password === undefined || request.password === markPassword(password) ? request : null;
}

/** Forgets this request, unless a newer sign-in has already replaced it. */
export function closeCodeRequest(appleId: string, request: Apple2FARequiredError): void {
  const key = appleIdKey(appleId);
  if (requests.get(key)?.error === request) requests.delete(key);
}
