// ─── Open Code Requests ─────────────────────────────────────────────
// Apple is asked for a code once. Whoever signs in with the same Apple ID after
// that waits for the same code: a page, a phone and every job. Only "Send a new
// code" makes Apple send another one.

import { createHash, createHmac, randomBytes } from 'node:crypto';
import type { Apple2FARequiredError } from '../utils/errors';

export interface CodeRequest {
  /** As it was typed. */
  appleId: string;
  adsid: string;
  idmsToken: string;
  password: string;
  /** What everyone who waits for this code is told. */
  error: Apple2FARequiredError;
  /** Set when the code comes by SMS. Apple checks those with the phone that was asked. */
  smsPhoneId?: number;
}

/** At most one per Apple ID is open. */
const requests = new Map<string, CodeRequest>();
/** What a screen that still shows a request can ask about it, by its ID. It goes with the account. */
interface Asked { address: string; password: string; hasSignedIn: boolean }
const asked = new Map<string, Asked>();
const markKey = randomBytes(32);

/** People type the same Apple ID with other capitals. */
export function appleIdKey(appleId: string): string {
  return appleId.trim().toLowerCase();
}

/** For what is saved about an account. The address itself is not kept: people remove accounts, and the count has to stay. */
export function savedAppleIdKey(appleId: string): string {
  return createHash('sha256').update(`apple account ${appleIdKey(appleId)}`).digest('hex');
}

/** Tells two passwords apart without keeping either. */
export function markPassword(password: string): string {
  return createHmac('sha256', markKey).update(password).digest('base64');
}

export function openCodeRequest(appleId: string, request: CodeRequest): void {
  const address = appleIdKey(appleId);
  requests.set(address, request);
  asked.set(request.error.id, { address, password: request.password, hasSignedIn: false });
}

/** Whose request this was, open or not, and whether somebody has signed in since. */
export function recallCodeRequest(id: string): Asked | null {
  return asked.get(id) ?? null;
}

/** Somebody is signed in, with a code or without one. That ends every request that came before. */
export function endCodeRequests(appleId: string): void {
  const address = appleIdKey(appleId);
  requests.delete(address);
  for (const one of asked.values()) if (one.address === address) one.hasSignedIn = true;
}

/** The account is gone. One that is added later is another one. */
export function forgetCodeRequests(appleId: string): void {
  const address = appleIdKey(appleId);
  requests.delete(address);
  for (const [id, one] of asked) if (one.address === address) asked.delete(id);
}

/** The request that still waits for a code. With a password, only one made with that password. */
export function findCodeRequest(appleId: string, password?: string): CodeRequest | null {
  const key = appleIdKey(appleId);
  const request = requests.get(key);
  if (!request) return null;
  if (request.error.end.isOver) {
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
