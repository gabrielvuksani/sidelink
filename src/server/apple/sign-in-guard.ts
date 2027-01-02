// ─── The one way to Apple's sign-in ────────────────────────────────
// Apple locks accounts that sign in often, or with a wrong password. So whatever
// goes to Apple about an account goes through here, whoever asks: a page, a phone
// or a renewal. It looks and notes in one step, right before it sends, and it reads
// what the answer means for everybody. Nobody else keeps a copy of any of that.

import { scryptSync, timingSafeEqual } from 'node:crypto';
import { formatTime, formatWhen } from '../../shared/format-day';
import type { EncryptionProvider } from '../types';
import { AppleAuthError, SignInPausedError } from '../utils/errors';
import { ACCOUNT_LOCKED, accountLocked, NOT_SENT, notInSideLink, notReached, TOO_MANY_REQUESTS } from './apple-refusal';
import { savedAppleIdKey } from './code-request';
import type { Outcome, Sent, SignInNotes } from './sign-in-notes';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/**
 * People report locks after about a dozen sign-ins in an hour, and after 15 in a
 * minute. One sign-in with a code is two for Apple: before the code and after it.
 * So a day has room for two wrong passwords and two sign-ins with a code.
 */
const SIGN_INS = [{ within: HOUR_MS, most: 4 }, { within: DAY_MS, most: 6 }];
/** Each one is a new computer to Apple. */
const IDENTITIES = [{ within: HOUR_MS, most: 2 }, { within: DAY_MS, most: 4 }];
/** What counts for the computer and not for an account. */
const COMPUTER = 'this computer';

interface AnyErrand {
  /** Right before it goes out. Somebody can have removed the account while it got ready. */
  isWanted: () => boolean;
}
/**
 * What is about to go out. `of` is the number of what it belongs to, when that is counted already. Only `password`,
 * `question` and `identity` have a limit. `code` asks for a code or checks one.
 */
export type Errand = AnyErrand & (
  | { kind: 'password'; appleId: string; password: string; isAfterCode?: boolean; unlocked?: number | null }
  | { kind: 'code'; appleId: string }
  | { kind: 'token'; appleId: string; of: number }
  | { kind: 'teams'; appleId: string }
  | { kind: 'question' }
  | { kind: 'identity'; of?: number }
);

/** What Apple said, or that nothing reached it. `step` is how far a sign-in got, `reason` the system's word for no connection. */
export interface AppleAnswer { [field: string]: unknown; error?: unknown; error_code?: unknown; http_status?: unknown; step?: unknown; reason?: unknown }

/** One limit that holds now. */
interface Wait { until: number; error: () => AppleAuthError }

export class SignInGuard {
  constructor(private notes: SignInNotes, private encryption: EncryptionProvider) {}

  /** Throws when this must not go to Apple now. To spare what comes before it; `pass` looks again. */
  check(errand: Errand): void {
    if (!errand.isWanted()) throw notInSideLink();
    if (!belongsToAnother(errand)) this.notes.needSaved();
    const wait = this.look(errand);
    if (wait) throw wait.error();
  }

  /**
   * Sends it, unless a rule holds. Between looking and sending there is nothing to wait for, so nothing
   * can come in between. `sent` is the number of what it was counted as. Whoever sends a password or makes
   * an identity has to say how that ended, with `end`.
   */
  async pass<T extends object>(errand: Errand, send: () => Promise<T>): Promise<{ answer: T; sent: number }> {
    this.check(errand);
    // Before it is sent, so it also counts when no answer comes.
    const own = belongsToAnother(errand) ? 0 : this.notes.begin({ about: aboutOf(errand), kind: errand.kind, unlocked: errand.kind === 'password' ? errand.unlocked ?? null : null });
    const sent = own || ('of' in errand && errand.of) || 0;
    let answer: T;
    try {
      answer = await send();
    } catch (error) {
      // The program did not even start.
      if (own && error instanceof AppleAuthError && error.code === 'GSA_HELPER_SPAWN_FAILED') this.notes.takeBack(own);
      else this.end(own, 'unanswered');
      throw error;
    }
    const said = answer as AppleAnswer;
    const code = said.error ? Number(said.error_code ?? 0) : null;
    if (own && code === NOT_SENT && (errand.kind !== 'password' || said.step === 'init')) {
      this.notes.takeBack(own);
      throw notReached(String(said.reason ?? ''));
    }
    this.read(errand, code, said.http_status, sent);
    if (own && errand.kind !== 'password' && errand.kind !== 'identity') this.end(own, 'done');
    return { answer, sent };
  }

  /**
   * Too many requests can come with a number of its own beside it. Then both count, and the number says more.
   * Not about a code: none can be entered before the pause is over.
   */
  private read(errand: Errand, code: number | null, httpStatus: unknown, sent: number): void {
    const isPause = code === TOO_MANY_REQUESTS || httpStatus === TOO_MANY_REQUESTS;
    const isLock = code === ACCOUNT_LOCKED && 'appleId' in errand;
    if (!isPause && !isLock) return;
    const isMore = isPause && !isLock && errand.kind !== 'code' && code !== null && code !== TOO_MANY_REQUESTS;
    this.notes.hear(sent, { outcome: isLock ? 'locked' : isMore ? 'taken' : 'refused', isPause });
    if (isLock) throw accountLocked();
    // What the number says comes with `end`.
    if (!isMore) throw this.newPause(errand);
  }

  /** How it went. Only `saved` lets SideLink sign in by itself again. */
  end(sent: number, outcome: Outcome, password?: { appleId: string; password: string }): void {
    this.notes.hear(sent, { outcome, refusedPassword: password ? this.encryption.encrypt(markOf(password)) : null });
  }

  /**
   * Until when nothing may sign in to this account, or null when it may now. The one answer for every page, phone
   * and renewal. Without an account only the pause for the computer, because that one holds for codes as well.
   */
  pausedUntil(appleId?: string): number | null {
    return latest([this.pauseWait(), appleId === undefined ? null : this.signInLimit(appleId, 2)])?.until ?? null;
  }

  /**
   * Why SideLink may not sign in by itself, or null when it may: the last sign-in ended
   * well, with a saved session, and began more than a day ago. Somebody's account was
   * locked after three times in 36 hours. An account that has none here may try once.
   */
  whyNotByItself(appleId: string): 'APPLE_SESSION_ENDED' | 'APPLE_NOT_SAVED' | 'GSA_UNANSWERED' | null {
    const last = this.about(savedAppleIdKey(appleId), 'password').at(-1);
    if (!last) return null;
    if (last.outcome === 'unanswered') return 'GSA_UNANSWERED';
    if (last.outcome === 'taken') return 'APPLE_NOT_SAVED';
    return last.outcome === 'saved' && last.sentAt <= Date.now() - DAY_MS ? null : 'APPLE_SESSION_ENDED';
  }

  /**
   * The lock that still holds, or null. Each time Apple locks the account it has another number. When SideLink
   * was cut off nobody knows whether Apple did, and that needs the same word from its owner.
   */
  lockOf(appleId: string): { number: number; isCertain: boolean } | null {
    const rows = this.about(savedAppleIdKey(appleId));
    const last = rows.filter(({ id, outcome }) => (outcome === 'locked' || outcome === 'unknown') && !rows.some(({ unlocked }) => unlocked !== null && unlocked >= id)).at(-1);
    return last ? { number: last.id, isCertain: last.outcome === 'locked' } : null;
  }

  // ─── The rules ──────────────────────────────────────────────────

  private about(who: string, kind?: Errand['kind']): Sent[] {
    return this.notes.all().filter((row) => row.about === who && (kind === undefined || row.kind === kind));
  }

  /** The rule that holds longest, so that its time is the one that counts. */
  private look(errand: Errand): Wait | null {
    if (errand.kind === 'question') {
      return latest([this.pauseWait(), this.limit(COMPUTER, 'question', SIGN_INS, 1, 'SideLink asked Apple several times whether it takes this computer. The next time is possible at', 'Your password was not sent.')]);
    }
    if (errand.kind === 'identity') {
      return latest([this.pauseWait(), errand.of ? null : this.limit(COMPUTER, 'identity', IDENTITIES, 1, 'SideLink asked Apple for a new identity several times. The next time is possible at', 'If it happens again then, look for a newer SideLink.')]);
    }
    const lock = this.lockOf(errand.appleId);
    // Only the person can say that it is over, and only about the lock they saw.
    if (lock && (errand.kind !== 'password' || errand.unlocked !== lock.number)) throw accountLocked(lock.isCertain);
    // Apple has let this one in already. To stop it now would only cost another password.
    if (errand.kind === 'token' || errand.kind === 'teams') return null;
    if (errand.kind === 'code') return this.pauseWait();
    // The one after a code has a place kept for it, so nobody enters a code and then has to wait.
    return latest([this.pauseWait(), this.signInLimit(errand.appleId, errand.isAfterCode ? 1 : 2), this.samePassword(errand)]);
  }

  /** Apple's "too many requests" is about this computer, so it holds for every account. When SideLink was cut off it can have been that. */
  private pauseWait(): Wait | null {
    return latest(this.notes.all().map(({ outcome, sentAt, pausedAt }): Wait | null => {
      const until = (pausedAt ?? (outcome === 'unknown' ? sentAt : 0)) + HOUR_MS;
      if (until <= Date.now()) return null;
      return { until, error: () => pausedAt === null
        ? new SignInPausedError('SideLink was cut off while it asked Apple, and waits in case that was too often. The next sign-in is possible at', formatWhen(until), 'Your password was not sent.')
        : new SignInPausedError('Apple wants SideLink to wait. The next sign-in is possible at', formatWhen(until), 'Trying more often makes it take longer.') };
    }));
  }

  /** The error for a pause that has just begun. An older limit can hold longer. */
  private newPause(errand: Errand): AppleAuthError {
    const until = Math.max(this.pauseWait()?.until ?? 0, 'appleId' in errand ? this.pausedUntil(errand.appleId) ?? 0 : 0);
    return new SignInPausedError('Apple wants SideLink to wait. The next sign-in is possible at', formatWhen(until), 'Trying more often makes it take longer.', 'APPLE_WANTS_A_PAUSE');
  }

  private signInLimit(appleId: string, needed: number): Wait | null {
    return this.limit(savedAppleIdKey(appleId), 'password', SIGN_INS, needed, 'SideLink has signed in to Apple with this account several times. The next time is possible at', 'Too many sign-ins make Apple lock the account.');
  }

  private samePassword(errand: { appleId: string; password: string }): Wait | null {
    const refused = this.about(savedAppleIdKey(errand.appleId), 'password').filter(({ sentAt, refusedPassword }) => refusedPassword !== null && sentAt > Date.now() - DAY_MS);
    if (refused.length === 0) return null;
    const mark = markOf(errand);
    const same = refused.filter(({ refusedPassword }) => this.isSame(refusedPassword!, mark)).at(-1);
    if (!same) return null;
    const until = same.sentAt + DAY_MS;
    return { until, error: () => new AppleAuthError(
      'APPLE_AUTH_SAME_PASSWORD',
      `Apple refused this password at ${formatTime(same.sentAt)}, so SideLink does not send it again`,
      `Type another one. If you are sure that it is right, try it again after ${formatWhen(until)}: Apple refuses some right passwords for a day or two.`,
    ) };
  }

  /** Holds until there is room for this many more. */
  private limit(who: string, kind: Errand['kind'], limits: typeof SIGN_INS, needed: number, message: string, action: string): Wait | null {
    const times = this.about(who, kind).map(({ sentAt }) => sentAt).sort((a, b) => a - b);
    const ends = limits.map(({ within, most }) => {
      const recent = times.filter((time) => time > Date.now() - within);
      const tooMany = recent.length - (most - needed);
      return tooMany > 0 ? recent[tooMany - 1] + within : 0;
    });
    const until = Math.max(...ends);
    return until > 0 ? { until, error: () => new SignInPausedError(message, formatWhen(until), action) } : null;
  }

  private isSame(encrypted: string, mark: string): boolean {
    try {
      return timingSafeEqual(Buffer.from(this.encryption.decrypt(encrypted)), Buffer.from(mark));
    } catch {
      return false;
    }
  }
}

/** It is part of something that has its row already, or nothing can be lost when it is cut off. */
const belongsToAnother = (errand: Errand) => errand.kind === 'teams' || ('of' in errand && errand.of !== undefined);

const aboutOf = (errand: Errand) => ('appleId' in errand ? savedAppleIdKey(errand.appleId) : COMPUTER);

function latest(waits: Array<Wait | null>): Wait | null {
  return waits.reduce((longest, wait) => (wait && wait.until > (longest?.until ?? 0) ? wait : longest), null);
}

/** Says whether two passwords are the same, and cannot be turned back into one. */
function markOf({ appleId, password }: { appleId: string; password: string }): string {
  return scryptSync(password, savedAppleIdKey(appleId), 32).toString('base64');
}
