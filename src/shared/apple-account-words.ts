// Why an Apple Account waits for its owner. The computer, the pages and the
// phone show the same words. The codes come from the server's own errors.
import { formatWhen } from './format-day';
import type { AccountNeed } from './types';

/** What an account can remember, by the code of the error. */
export const REASONS: Record<string, string> = {
  APPLE_NEW_WAY: 'SideLink signs in to Apple in a new way. Apple asks for a new code once. Your apps and certificates stay.',
  APPLE_NO_IDENTITY: 'Apple no longer takes the identity of your computer. SideLink makes a new one when you sign in, and Apple asks for a new code.',
  APPLE_AUTH_INVALID_CREDENTIALS: 'Apple refused the saved password. SideLink does not send it again.',
  APPLE_AUTH_ACCOUNT_NOT_FOUND: 'Apple does not know this Apple Account.',
  APPLE_AUTH_ACCOUNT_LOCKED: 'Apple has locked this Apple Account. Unlock it at iforgot.apple.com, then wait about ten minutes.',
  APPLE_REFUSES_SIGN_IN: 'Apple did not take the last sign-in, and did not look at the password. Look for a newer SideLink.',
  APPLE_REFUSES_IDENTITY: 'Apple did not accept your computer. It is not about your password.',
  APPLE_WANTS_A_PAUSE: 'Apple did not take the last sign-in, because it got too many from your computer.',
  APPLE_SESSION_ENDED: 'Apple ended the last sign-in. By itself, SideLink signs in at most once a day, and not after one that did not work.',
  APPLE_SIGN_IN_NOT_FINISHED: 'Apple took the code, but the sign-in did not finish.',
  APPLE_NOT_SAVED: 'Apple took the last sign-in, but SideLink did not save it.',
  APPLE_END_UNKNOWN: 'SideLink was cut off during the last sign-in and does not know what Apple said. Sign in at account.apple.com. If Apple says there that the account is locked, unlock it first.',
  APPLE_NO_TEAM: 'Apple shows no team for this Apple Account, so SideLink cannot sign apps with it.',
  GSA_UNANSWERED: 'Apple did not answer the last sign-in.',
  APPLE_DECRYPT_FAILED: 'SideLink can no longer read the saved password of this Apple Account. Enter it once more.',
  APPLE_2FA_REQUIRED: 'Nobody entered the code from Apple.',
  APPLE_2FA_FAILED: 'Apple did not accept the code.',
  APPLE_2FA_OTHER_SIGN_IN: 'Apple wants a code for a sign-in with another password. Enter that password once more, and then the code.',
};
const SAME_AS: Record<string, string> = {
  APPLE_IDENTITY_REFUSED: 'APPLE_NO_IDENTITY',
  APPLE_AUTH_SAME_PASSWORD: 'APPLE_AUTH_INVALID_CREDENTIALS',
};
const BY_STATUS: Record<string, string> = {
  active: '',
  requires_2fa: 'Apple wants a code.',
  session_expired: REASONS.APPLE_AUTH_INVALID_CREDENTIALS,
  locked: REASONS.APPLE_AUTH_ACCOUNT_LOCKED,
  unauthenticated: 'Apple did not let SideLink sign in.',
};

type Waiting = { status: string; statusReason?: string | null; signInPausedUntil?: string | null };

/** A few sentences, or nothing for an account that works. */
export function whyAccountWaits({ status, statusReason, signInPausedUntil }: Waiting): string {
  if (status === 'active') return '';
  const reason = statusReason ?? '';
  const why = REASONS[SAME_AS[reason] ?? reason] ?? BY_STATUS[status] ?? BY_STATUS.unauthenticated;
  // After a lock its owner has other things to do first.
  return signInPausedUntil && status !== 'locked' ? `${why} You can ${status === 'requires_2fa' ? 'enter it' : 'sign in again'} after ${formatWhen(signInPausedUntil)}.` : why;
}

/** Everything that can be said there. So new words here are known everywhere. */
export const WHY_ACCOUNTS_WAIT = [...Object.values(REASONS), ...Object.values(BY_STATUS)].filter((why) => why !== '');

/** Whether a failure says one of these. */
export function saysWhyAccountWaits(message: string): boolean {
  return WHY_ACCOUNTS_WAIT.some((why) => message.startsWith(why));
}

/** Apple does not know the address, so that is what to look at, and not the password. */
export const isAboutTheAddress = (waitsBecause = ''): boolean => waitsBecause.startsWith(REASONS.APPLE_AUTH_ACCOUNT_NOT_FOUND);

/** What its owner has to do, or null for an account that works. Every button goes by this. */
export function whatAccountNeeds({ status, statusReason }: Waiting): AccountNeed | null {
  if (status === 'active') return null;
  if (status === 'locked' || statusReason === 'APPLE_END_UNKNOWN') return 'unlock';
  // What is saved cannot work, so there has to be something to type.
  if (status === 'session_expired' || ['APPLE_AUTH_ACCOUNT_NOT_FOUND', 'APPLE_2FA_OTHER_SIGN_IN', 'APPLE_DECRYPT_FAILED'].includes(statusReason ?? '')) return 'password';
  return status === 'requires_2fa' ? 'code' : 'sign-in';
}
