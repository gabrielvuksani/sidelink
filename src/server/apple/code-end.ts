import { DEFAULTS } from '../../shared/constants';
import { Moment } from '../utils/clock-watch';

/**
 * When nobody can use a code from Apple any more: its time is over, or Apple has refused this computer since. Its time is
 * the time to begin: a check that began in time keeps the request open for everybody, until that check and the sign-in
 * after it have ended. The open requests, the timer, the accounts and every job that waits ask here, so none of them can
 * say something else.
 */
export class CodeEnd extends Moment {
  private isInUse = false;

  /** `isStillTaken` says whether Apple still takes the identity that this sign-in began with. No other one can end it. */
  constructor(ms = Date.now() + DEFAULTS.appleCodeTtlMs, private readonly isStillTaken: () => boolean = () => true) { super(ms); }

  /** Apple has refused this computer since. Then also the right code is worth nothing. */
  get isLost(): boolean {
    return !this.isStillTaken();
  }

  /** A check or the sign-in after it goes on right now. */
  get isHeld(): boolean {
    return this.isInUse;
  }

  /** Whether the code is still good then, for example once a pause is over. */
  isAfter(time: number): boolean {
    return this.isInUse || (time < this.at && !this.isLost);
  }

  get isOver(): boolean {
    return !this.isAfter(Date.now());
  }

  /** How long somebody can still begin. Nothing, while the last check goes on. */
  get msLeft(): number {
    return Math.max(0, this.at - Date.now());
  }

  /** For the check of a code and the sign-in after it. Whoever begins looks right before whether it is over. */
  async holdWhile<T>(work: () => Promise<T>): Promise<T> {
    this.isInUse = true;
    try {
      return await work();
    } finally {
      this.isInUse = false;
    }
  }

  /** Calls back when it is over. Timers stand still while the computer sleeps, so this one looks again. */
  whenOver(then: () => void): void {
    if (this.isOver) return then();
    setTimeout(() => this.whenOver(then), Math.min(this.msLeft || 1_000, 15_000)).unref();
  }
}
