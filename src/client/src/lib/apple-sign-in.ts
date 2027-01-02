import { api } from './api';
import { afterRefusal } from './apple-code';
import { getErrorMessage } from './errors';
import { lists } from './lists';
import { Store } from './store';
import type { Apple2FAChallenge } from '../../../shared/types';

/** The first time a part has to be downloaded as well. */
export const SIGNING_IN = 'Signing in to Apple. The first time this can take a minute, and longer on a slow connection.';

const START = { step: 'form' as 'form' | 'code', challenge: null as Apple2FAChallenge | null, code: '', error: '', isBusy: false, isSending: false };

/**
 * Apple locked the account with this address. SideLink asks Apple nothing about it until its owner says that this
 * is over. Each lock has a number, and the tick belongs to that one: a new lock needs a new tick. It is not certain
 * when SideLink was cut off before it heard Apple's answer.
 */
export interface AppleLock { appleId: string; number: number; isCertain: boolean; isNew: boolean; isTicked: boolean }

const codeRequestIn = (answer: unknown): Apple2FAChallenge | null => (answer as Apple2FAChallenge | null | undefined)?.requires2FA ? answer as Apple2FAChallenge : null;

/**
 * One sign-in to Apple, from the password to the code. The code goes with the account and the password that
 * were sent for it, whatever is typed by then, and an answer that comes after leaving it changes nothing here.
 */
export class AppleSignIn {
  readonly state: Store<typeof START & { lock: AppleLock | null }>;
  private attempt: { appleId: string; password: string } | null = null;

  /** `known` is the lock that the account already shows. */
  constructor(known: Pick<AppleLock, 'appleId' | 'number' | 'isCertain'> | null = null) {
    const lock: AppleLock | null = known && { ...known, isNew: false, isTicked: false };
    this.state = new Store({ ...START, lock });
  }

  /** True when it signed in. Otherwise the state says what comes next. */
  async start(appleId: string, password: string): Promise<boolean> {
    const attempt = { appleId, password };
    this.attempt = attempt;
    this.change({ ...START, isBusy: true });
    const lock = this.lockOn(appleId);
    try {
      const { data } = await api.appleSignIn(appleId, password, lock?.isTicked ? lock.number : null);
      const challenge = codeRequestIn(data);
      return challenge ? this.askForCode(attempt, challenge) : this.finish(attempt);
    } catch (cause: unknown) {
      const challenge = codeRequestIn((cause as { data?: unknown } | null)?.data ?? cause);
      if (challenge) return this.askForCode(attempt, challenge);
      if (this.attempt === attempt) this.leave(getErrorMessage(cause, 'Signing in did not work'), cause);
      return false;
    }
  }

  async sendCode(): Promise<boolean> {
    const { attempt } = this;
    const { code, challenge, isBusy, isSending } = this.state.get();
    if (!attempt || isBusy || isSending) return false;
    this.change({ isBusy: true, error: '' });
    try {
      await api.submitApple2FA({ ...attempt, code, requestId: challenge?.id });
      return this.finish(attempt);
    } catch (cause: unknown) {
      const { request, isSignedIn } = await afterRefusal(challenge?.id, cause);
      if (this.attempt !== attempt) return false;
      if (isSignedIn) return this.finish(attempt);
      const error = getErrorMessage(cause, 'The code was not accepted');
      if (request === null) this.leave(error, cause);
      else this.change({ isBusy: false, code: '', error, lock: this.lockAfter(cause), ...(request ? { challenge: request } : {}) });
      return false;
    }
  }

  readonly typeCode = (code: string): void => this.change({ code });

  /** A new code is on its way, and until it is here none can be sent. */
  readonly noteSending = (isSending: boolean): void => this.change({ isSending });

  /** Another code was asked for. Null when only a new sign-in helps. */
  readonly receiveChallenge = (challenge: Apple2FAChallenge | null, reason = '', refusal?: unknown): void => {
    if (challenge) this.change({ challenge, error: '', lock: this.lockAfter(refusal) });
    else this.leave(reason, refusal);
  };

  /** Another address in the same form is another account. */
  readonly lockOn = (appleId: string): AppleLock | null => {
    const { lock } = this.state.get();
    return lock?.appleId === appleId ? lock : null;
  };

  readonly tickLock = (isTicked: boolean): void => {
    const { lock } = this.state.get();
    if (lock) this.change({ lock: { ...lock, isTicked } });
  };

  /** Back to the password. The attempt and its password are gone. `refusal` is what SideLink answered. */
  readonly leave = (error = '', refusal?: unknown): void => {
    const lock = this.lockAfter(refusal);
    this.attempt = null;
    this.change({ ...START, error, lock });
  };

  /** Whatever SideLink refuses names the lock that holds. */
  private lockAfter(refusal: unknown): AppleLock | null {
    const { lock: number, isLocked: isCertain = true } = (refusal as { data?: { lock?: number | null; isLocked?: boolean } } | null | undefined)?.data ?? {};
    if (number === undefined || !this.attempt) return this.state.get().lock;
    if (number === null) return null;
    const { appleId } = this.attempt;
    const before = this.lockOn(appleId);
    return { appleId, number, isCertain, isNew: number !== before?.number, isTicked: number === before?.number && before.isTicked };
  }

  private askForCode(attempt: object, challenge: Apple2FAChallenge): false {
    if (this.attempt === attempt) this.change({ ...START, step: 'code', challenge });
    return false;
  }

  private finish(attempt: object): boolean {
    // Signed in is signed in, also when nobody waits for it here any more.
    void lists.accounts.read();
    if (this.attempt !== attempt) return false;
    this.leave();
    return true;
  }

  private change(part: Partial<ReturnType<typeof this.state.get>>) { this.state.set({ ...this.state.get(), ...part }); }
}
