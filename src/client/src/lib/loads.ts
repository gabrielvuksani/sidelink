import { useSyncExternalStore } from 'react';
import { getErrorMessage } from './errors';

/**
 * The answer to something SideLink was asked for. What came can only be read where it is known to have
 * come, so a page cannot call something empty, or count it as 0, when it only did not load.
 */
export type Loaded<T> =
  | { state: 'loading' }
  | { state: 'failed'; problem: string }
  /** With a `problem`, the last look failed and the value is from before. It was asked for `at` that time, so it is no newer than that. */
  | { state: 'loaded'; value: T; at: number; problem: string | null };

const LOADING: Loaded<never> = { state: 'loading' };
/** How long an answer nobody looks at any more is kept, so that going back to a page shows it at once. */
const KEEP_MS = 5 * 60_000;

type LoadOptions<T> = {
  /** Puts a new answer together with what is here. Without it the new one takes the place of the old one. */
  join?: (answer: T, before: T | undefined) => T;
  /** What is said of something that is still shown after a failed look. */
  whenOld?: string;
  /** After a failed look it cannot be used until another one succeeds, also when its page was left in between. */
  staysUnsure?: boolean;
};

/**
 * One thing to ask for, and the last answer. The request runs in here, so its failure is never left out.
 * It lives outside the pages, so that every page and window shows the same answer.
 */
export class Load<T> {
  private now: Loaded<T> = LOADING;
  private readonly watchers = new Set<() => void>();
  private asked = 0;
  private answered = 0;
  private underWay = 0;
  /** The newest look that failed. An answer to an earlier one does not say how things have been since. */
  private failure: { turn: number; problem: string } | null = null;
  /** Changes made while an answer was on its way. That answer may not know of them yet. */
  private meanwhile: { asked: number; next: (value: T) => T }[] = [];
  private forgetting: ReturnType<typeof setTimeout> | undefined;
  readonly whenOld: string;

  /** `what` is the subject of a sentence: "Your app files". */
  constructor(readonly what: string, private readonly request: () => Promise<T>, private readonly options: LoadOptions<T> = {}) {
    this.whenOld = options.whenOld ?? 'What you see here is from before.';
  }

  readonly get = (): Loaded<T> => this.now;

  get isUnderWay(): boolean { return this.underWay > 0; }

  get isWatched(): boolean { return this.watchers.size > 0; }

  readonly subscribe = (watcher: () => void): (() => void) => {
    clearTimeout(this.forgetting);
    this.watchers.add(watcher);
    return () => {
      this.watchers.delete(watcher);
      if (this.isWatched) return;
      // The next page that shows it asks again, and only that answer says how it is then.
      if (!this.options.staysUnsure) {
        this.failure = null;
        if (this.now.state === 'failed') this.now = LOADING;
        else if (this.now.state === 'loaded' && this.now.problem !== null) this.now = { ...this.now, problem: null };
      }
      this.forgetting = setTimeout(this.forget, KEEP_MS);
    };
  };

  /** Asks SideLink. It never throws: what went wrong is in the answer. */
  readonly read = (join = this.options.join): Promise<Loaded<T>> => this.take(this.request, join);

  /** The same, asked in another way. */
  async take(request: () => Promise<T>, join = this.options.join): Promise<Loaded<T>> {
    const turn = ++this.asked;
    const askedAt = Date.now();
    this.underWay += 1;
    try {
      const answer = await request();
      if (turn > this.answered) {
        this.answered = turn;
        const joined = join ? join(answer, valueOf(this.now, undefined)) : answer;
        const value = this.meanwhile.filter((change) => change.asked >= turn).reduce((before, change) => change.next(before), joined);
        this.set({ state: 'loaded', value, at: askedAt, problem: this.failure && this.failure.turn > turn ? this.failure.problem : null });
      }
    } catch (error: unknown) {
      // An earlier request that fails says nothing about the one after it.
      if (turn === this.asked && turn > this.answered) {
        const problem = getErrorMessage(error);
        this.failure = { turn, problem };
        this.set(this.now.state === 'loaded' ? { ...this.now, problem } : { state: 'failed', problem });
      }
    } finally {
      this.underWay -= 1;
      if (!this.isUnderWay) this.meanwhile = [];
    }
    return this.now;
  }

  /** SideLink sent it without being asked, or as the answer to something else. It is newer than what was asked before. */
  readonly arrived = (value: T): void => {
    this.answered = this.asked;
    this.set({ state: 'loaded', value, at: Date.now(), problem: null });
  };

  /**
   * Changes what is here. That does not make an old answer new, and not a missing one known. An answer that is
   * on its way is changed too when it comes, so doing it twice has to come to the same.
   */
  readonly change = (next: (value: T) => T): void => {
    if (this.isUnderWay) this.meanwhile.push({ asked: this.asked, next });
    if (this.now.state === 'loaded') this.set({ ...this.now, value: next(this.now.value) });
  };

  /** Only this much of it is known, because the rest did not load. */
  readonly arrivedInPart = (value: T, problem: string): void => this.set({ state: 'loaded', value, at: Date.now(), problem });

  /** An answer that is still on its way no longer counts either. */
  readonly forget = (): void => {
    clearTimeout(this.forgetting);
    this.answered = this.asked;
    this.failure = null;
    this.set(LOADING);
  };

  private set(next: Loaded<T>) {
    this.now = next;
    for (const watcher of this.watchers) watcher();
  }
}

/** What is known of it now. The page draws again when that changes. */
export const useLoad = <T>(load: Load<T>): Loaded<T> => useSyncExternalStore(load.subscribe, load.get, load.get);

/** The value, or something else while there is none. For looking things up, never for an empty text or a number. */
export const valueOf = <T, O>(loaded: Loaded<T>, otherwise: O): T | O => loaded.state === 'loaded' ? loaded.value : otherwise;

export const problemOf = (loaded: Loaded<unknown>): string | null => loaded.state === 'loading' ? null : loaded.problem;

/** What can only be said when both are here. */
export function both<A, B>(a: Loaded<A>, b: Loaded<B>): Loaded<[A, B]> {
  if (a.state === 'loaded' && b.state === 'loaded') return { state: 'loaded', value: [a.value, b.value], at: Math.min(a.at, b.at), problem: a.problem ?? b.problem };
  const problem = a.state === 'failed' ? a.problem : b.state === 'failed' ? b.problem : null;
  return problem === null ? LOADING : { state: 'failed', problem };
}

/** A number on a page. */
export function countText<T>(loaded: Loaded<T>, count: (value: T) => number): string {
  if (loaded.state === 'loaded') return String(count(loaded.value));
  return loaded.state === 'loading' ? '…' : 'Not known';
}

/** The list in an answer. An answer without one is a failure, and not "nothing yet". */
export function listIn<T>(response: { data?: T[] }): T[] {
  if (!Array.isArray(response.data)) throw new Error('SideLink sent an answer without a list');
  return response.data;
}
