import { AccountLockedError, AppleAuthError } from '../utils/errors';

/**
 * Apple does not take the identity of this computer, or something that belongs
 * to it. 403 is how Apple's front door turns a computer away.
 */
const IDENTITY_REFUSED = new Set([403, 433, -22405, -22410, -22411, -22421, -29002, -29003, -29004, -80044, -80045, -80046, -332000]);

export const isIdentityRefusal = (code: number) => IDENTITY_REFUSED.has(code);

/** What Apple says to an address nobody has. Also to a request that lacks something Apple wants to know. */
export const NOBODY_HAS_THIS_ADDRESS = -20970;
export const ACCOUNT_LOCKED = -20209;
export const TOO_MANY_REQUESTS = 429;
/** Not from Apple: nothing was sent. The helper program knows it by the same number. */
export const NOT_SENT = -7;

export const notInSideLink = () => new AppleAuthError('APPLE_ACCOUNT_NOT_FOUND', 'This Apple Account is no longer in SideLink');

/** It is not certain when SideLink was cut off before it heard Apple's answer. */
export function accountLocked(isCertain = true): AccountLockedError {
  if (!isCertain) return new AccountLockedError(
    'SideLink was cut off during the last sign-in and does not know whether Apple has locked this Apple Account',
    'Sign in at account.apple.com. If Apple says that it is locked, unlock it first and wait about ten minutes. Then sign in here again.',
    'APPLE_END_UNKNOWN',
  );
  return new AccountLockedError(
    'Apple has locked this Apple Account',
    'Unlock it at iforgot.apple.com and wait about ten minutes. SideLink asks Apple nothing about it until you say that it is unlocked.',
  );
}

/** The words for a number that says the same at every step, or null. Asking again changes nothing. */
export function knownRefusal(code: number): AppleAuthError | null {
  if (code === NOBODY_HAS_THIS_ADDRESS) {
    return new AppleAuthError(
      'APPLE_REFUSES_SIGN_IN',
      `Apple did not take the sign-in, and did not look at your password (${code})`,
      'Check the address of your Apple Account. If it is right, look for a newer SideLink.',
    );
  }
  if (isIdentityRefusal(code)) {
    return new AppleAuthError(
      'APPLE_REFUSES_IDENTITY',
      `Apple did not accept this computer (${code}). It is not about your password`,
      'Wait a day, or look for a newer SideLink.',
    );
  }
  return null;
}

/** `reason` is the system's own word for it. A certificate nobody trusts is something else than no internet. */
export function notReached(reason = ''): AppleAuthError {
  return new AppleAuthError('GSA_NOT_REACHED', `SideLink could not reach Apple${reason && ` (${reason})`}`, 'Check the internet connection and try again.');
}
