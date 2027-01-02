import type { AccountNeed, Apple2FAChallenge, AppleCodeState } from '../../../shared/types';
import { api } from './api';

import { CODE_IS_OVER } from '../../../shared/apple-code';

export { CODE_IS_OVER, CODE_WAS_REPLACED, enterCodeText } from '../../../shared/apple-code';

/**
 * That a code is over helps only somebody who can sign in again. After a lock, or when a password has to be typed, the
 * account itself says what to do, and nothing may stand in front of that.
 */
export const helpfulProblem = (problem: string, needs: AccountNeed | null | undefined): string =>
  problem === CODE_IS_OVER && needs !== 'sign-in' ? '' : problem;

/**
 * After a refusal the server says what is left of the request: null when it is
 * over, and undefined when it did not say, for example without a connection.
 */
export function challengeAfter(error: unknown): Apple2FAChallenge | null | undefined {
  return (error as { data?: { data?: Apple2FAChallenge | null } } | null)?.data?.data;
}

/**
 * The same, and before anybody is told to start over it asks what became of the request: somebody can have signed in
 * meanwhile, or Apple has asked for another code.
 */
export async function afterRefusal(id: string | undefined, error: unknown): Promise<{ request: Apple2FAChallenge | null | undefined; isSignedIn: boolean }> {
  // It belongs to a sign-in with another password, so nothing can be entered for it here, however long it stays open.
  if ((error as { data?: { code?: string } } | null)?.data?.code === 'APPLE_2FA_OTHER_SIGN_IN') return { request: null, isSignedIn: false };
  const request = challengeAfter(error);
  const state = request === null && id !== undefined ? await api.getAppleCodeState(id).then(({ data }) => data, () => undefined) : undefined;
  return state ?? { request, isSignedIn: false };
}

export const isAnotherCode = (before: Apple2FAChallenge, now: Apple2FAChallenge): boolean => now.id !== before.id || now.codesSent !== before.codesSent;

/** Somebody waits on this screen for another code: after which one, and what stood in the field when they pressed. */
export interface CodePress { on: Apple2FAChallenge; code: string }

/**
 * What stays in the field when the request on the screen changes. What was typed for the code before does not work any
 * more. While somebody waits here for a new one they can have typed that already, so only what stood there when they
 * pressed goes.
 */
export function typedAfter(typed: string, before: Apple2FAChallenge, now: Apple2FAChallenge, press: CodePress | null): string {
  if (!isAnotherCode(before, now)) return typed;
  const waitedHere = press !== null && !isAnotherCode(press.on, before);
  return waitedHere && typed !== press.code ? typed : '';
}

/** Whether a screen has something new to say. How much time is left is no news. */
export const saysMore = (before: Apple2FAChallenge, now: Apple2FAChallenge): boolean =>
  isAnotherCode(before, now) || now.sentTo !== before.sentTo || now.problem !== before.problem;

/** After no answer nothing is known, and while the last check goes on there is no time left to wait for. So it asks again. */
const TRY_AGAIN_MS = 10_000;

/**
 * Asks SideLink, and never Apple, what can be entered for this request: now, when its time is over, and whenever
 * somebody calls `look`. `hear` gets every answer. After one without a request nothing more comes.
 */
export function watchCode(id: string, hear: (state: AppleCodeState) => void): { look: () => void; stop: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let newest = 0;
  let isWatching = true;
  const stop = () => { isWatching = false; clearTimeout(timer); };
  const look = () => {
    if (!isWatching) return;
    const own = ++newest;
    clearTimeout(timer);
    void api.getAppleCodeState(id).then(({ data }) => data, () => undefined).then((state) => {
      if (!isWatching || own !== newest) return;
      if (state && !state.request) stop();
      else timer = setTimeout(look, state?.request?.msLeft ? state.request.msLeft + 500 : TRY_AGAIN_MS);
      if (state) hear(state);
    });
  };
  look();
  return { look, stop };
}

/** People type and paste codes with spaces and dashes. */
export const cleanCode = (typed: string) => typed.replace(/\D/g, '').slice(0, 6);
