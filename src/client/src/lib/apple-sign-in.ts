import { api } from './api';
import { challengeAfter } from './apple-code';
import { getErrorMessage } from './errors';
import { lists } from './lists';
import { Store } from './store';
import type { Apple2FAChallenge } from '../../../shared/types';

const START = { step: 'form' as 'form' | 'code', challenge: null as Apple2FAChallenge | null, code: '', error: '', isBusy: false };

const codeRequestIn = (answer: unknown): Apple2FAChallenge | null => (answer as Apple2FAChallenge | null | undefined)?.requires2FA ? answer as Apple2FAChallenge : null;

/**
 * One sign-in to Apple, from the password to the code. The code goes with the account and the password that
 * were sent for it, whatever is typed by then, and an answer that comes after leaving it changes nothing here.
 */
export class AppleSignIn {
  readonly state = new Store(START);
  private attempt: { appleId: string; password: string } | null = null;

  /** True when it signed in. Otherwise the state says what comes next. */
  async start(appleId: string, password: string): Promise<boolean> {
    const attempt = { appleId, password };
    this.attempt = attempt;
    this.state.set({ ...START, isBusy: true });
    try {
      const { data } = await api.appleSignIn(appleId, password);
      const challenge = codeRequestIn(data);
      return challenge ? this.askForCode(attempt, challenge) : this.finish(attempt);
    } catch (cause: unknown) {
      const challenge = codeRequestIn((cause as { data?: unknown } | null)?.data ?? cause);
      if (challenge) return this.askForCode(attempt, challenge);
      if (this.attempt === attempt) this.leave(getErrorMessage(cause, 'Signing in did not work'));
      return false;
    }
  }

  async sendCode(): Promise<boolean> {
    const { attempt } = this;
    const { code, isBusy } = this.state.get();
    if (!attempt || isBusy) return false;
    this.change({ isBusy: true, error: '' });
    try {
      await api.submitApple2FA({ ...attempt, code });
      return this.finish(attempt);
    } catch (cause: unknown) {
      if (this.attempt !== attempt) return false;
      const error = getErrorMessage(cause, 'The code was not accepted');
      const next = challengeAfter(cause);
      if (next === null) this.leave(error);
      else this.change({ isBusy: false, code: '', error, ...(next ? { challenge: next } : {}) });
      return false;
    }
  }

  readonly typeCode = (code: string): void => this.change({ code });

  /** Another code was asked for. Null when only a new sign-in helps. */
  readonly receiveChallenge = (challenge: Apple2FAChallenge | null, reason = ''): void => {
    if (challenge) this.change({ challenge, error: '' });
    else this.leave(reason);
  };

  /** Back to the password. The attempt and its password are gone. */
  readonly leave = (error = ''): void => {
    this.attempt = null;
    this.state.set({ ...START, error });
  };

  private askForCode(attempt: object, challenge: Apple2FAChallenge): false {
    if (this.attempt === attempt) this.state.set({ ...START, step: 'code', challenge });
    return false;
  }

  private finish(attempt: object): boolean {
    // Signed in is signed in, also when nobody waits for it here any more.
    void lists.accounts.read();
    if (this.attempt !== attempt) return false;
    this.leave();
    return true;
  }

  private change(part: Partial<typeof START>) { this.state.set({ ...this.state.get(), ...part }); }
}
