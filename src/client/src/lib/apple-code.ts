import type { Apple2FAChallenge } from '../../../shared/types';

export { enterCodeText } from '../../../shared/apple-code';

/**
 * After a refusal the server says what is left of the request: null when it is
 * over, and undefined when it did not say, for example without a connection.
 */
export function challengeAfter(error: unknown): Apple2FAChallenge | null | undefined {
  return (error as { data?: { data?: Apple2FAChallenge | null } } | null)?.data?.data;
}

/** People type and paste codes with spaces and dashes. */
export const cleanCode = (typed: string) => typed.replace(/\D/g, '').slice(0, 6);
