import type { Apple2FAChallenge } from './types';

export const CODE_IS_OVER = 'That code is no longer valid. Sign in again to get a new one.';

export const CODE_WAS_REPLACED = 'Apple sent another code. Enter that one.';

/** Says where to look for the code. Null while nobody knows yet. */
export function enterCodeText(challenge: Pick<Apple2FAChallenge, 'sentTo' | 'trustedPhoneNumbers'> | null): string {
  if (!challenge) return 'Enter the 6-digit code from Apple.';
  if (challenge.sentTo === null) return 'Apple has not sent a code yet.';
  if (challenge.sentTo === 'devices') return 'Enter the 6-digit code shown on your other Apple devices.';
  const phone = challenge.trustedPhoneNumbers.find((entry) => entry.id === challenge.sentTo);
  return phone
    ? `Enter the 6-digit code Apple sent by SMS to ${phone.numberWithDialCode}.`
    : 'Enter the 6-digit code Apple sent you by SMS.';
}
