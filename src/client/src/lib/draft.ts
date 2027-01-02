import type { Load } from './loads';
import { whileSignedIn, type Outcome } from './login';

/** What SideLink has, and which version of it that is. */
export interface Saved<T> { values: T; version: string }

/**
 * What somebody changed on a page and has not saved. Only this is kept. Everything else comes from what
 * SideLink has, so reading that again never takes the place of what somebody typed.
 */
export interface Draft<T> {
  changes: Partial<T>;
  /** The version SideLink had when the changes began. */
  base: string | null;
  /** What is being saved or dropped right now. Until that has ended, nobody knows what is a change and what is not. */
  sent: Partial<T> | null;
}

export const NO_DRAFT: Draft<any> = { changes: {}, base: null, sent: null };

export const hasChanges = (draft: Draft<any>): boolean => Object.keys(draft.changes).length > 0;
export const isUnderWay = (draft: Draft<any>): boolean => draft.sent !== null;
export const shown = <T extends object>(saved: Saved<T>, draft: Draft<T>): T => ({ ...saved.values, ...draft.changes });

/** Somebody else saved it while there were changes here. */
export const wasChangedElsewhere = (saved: Saved<any>, draft: Draft<any>): boolean => hasChanges(draft) && !isUnderWay(draft) && draft.base !== saved.version;

const without = <T extends object>(changes: Partial<T>, others: Partial<T>): Partial<T> =>
  Object.fromEntries(Object.entries(changes).filter(([key, value]) => !(key in others) || others[key as keyof T] !== value)) as Partial<T>;

/** What is the same as what SideLink has is no change. */
export function tidy<T extends object>(saved: Saved<T>, draft: Draft<T>): Draft<T> {
  if (isUnderWay(draft)) return draft;
  const changes = without(draft.changes, saved.values);
  return Object.keys(changes).length > 0 ? { ...draft, changes } : NO_DRAFT;
}

export const typeInto = <T extends object>(saved: Saved<T>, draft: Draft<T>, part: Partial<T>): Draft<T> =>
  tidy(saved, { ...draft, changes: { ...draft.changes, ...part }, base: draft.base ?? saved.version });

export const startSending = <T>(draft: Draft<T>, sent: Partial<T> = draft.changes): Draft<T> => ({ ...draft, sent });

/** It was saved or dropped. Only that is gone. What was typed since then stays, also when it is what stood there before. */
export const afterSending = <T extends object>(saved: Saved<T>, draft: Draft<T>, base = draft.base): Draft<T> =>
  tidy(saved, { changes: without(draft.changes, draft.sent ?? {}), base, sent: null });

/** It was not saved or dropped, so all of it stays. */
export const notSent = <T extends object>(saved: Saved<T>, draft: Draft<T>): Draft<T> => tidy(saved, { ...draft, sent: null });

/**
 * Saves something, and then asks how things are, because somebody else can have changed them since. The answer
 * to the save itself counts only when that fails and nothing came in the meantime. Null after signing out.
 */
export async function saveAndAskAgain<T>(load: Load<T>, save: () => Promise<T>): Promise<Outcome<T> | null> {
  const before = load.get();
  const done = await whileSignedIn(async () => {
    const outcome = await whileSignedIn(save);
    if (!outcome) return null;
    const now = await load.read();
    if (outcome.ok && now.state === 'loaded' && now.problem !== null && before.state === 'loaded' && now.value === before.value) load.arrivedInPart(outcome.value, now.problem);
    return outcome;
  });
  return done?.ok ? done.value : null;
}
