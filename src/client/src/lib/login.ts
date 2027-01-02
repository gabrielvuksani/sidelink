import { Store } from './store';

/** Another one each time somebody signs in. */
let login = {};
const endings = new Set<() => void>();

/** What to forget when somebody signs out, so that it is not there for whoever signs in next. */
export const onSignOut = (forget: () => void): void => { endings.add(forget); };

export function endLogin(): void {
  login = {};
  for (const forget of endings) forget();
}

/** Lasts as long as somebody is signed in, whichever page or window is open. */
export function loginStore<T>(empty: T): Store<T> {
  const store = new Store(empty);
  onSignOut(() => store.set(empty));
  return store;
}

export type Outcome<T> = { ok: true; value: T } | { ok: false; cause: unknown };

/** Does something for whoever is signed in now. Null when they signed out before it ended: then it is nobody's any more. */
export async function whileSignedIn<T>(work: () => Promise<T>): Promise<Outcome<T> | null> {
  const mine = login;
  const outcome = await work().then(
    (value): Outcome<T> => ({ ok: true, value }),
    (cause: unknown): Outcome<T> => ({ ok: false, cause }),
  );
  return login === mine ? outcome : null;
}
