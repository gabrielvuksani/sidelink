import { loginStore, whileSignedIn, type Outcome } from './login';
import { sentence } from './plain-words';
import type { Store } from './store';

const NO_UPLOAD = { file: null as { name: string; size: number } | null, isRunning: false, percent: 0, problem: '' };
const NO_IMPORT = { isOpen: false, link: '', isRunning: false, problem: '' };

/** An upload and an import go on when Library is left. What became of them is kept here, for when somebody comes back. */
export const upload = loginStore(NO_UPLOAD);
export const linkImport = loginStore(NO_IMPORT);

/** Runs one upload. Null when whoever started it has signed out since: nobody is told of it then. */
export async function runUpload<T>(file: { name: string; size: number }, send: (onPercent: (percent: number) => void) => Promise<T>, explain: (cause: unknown) => string): Promise<Outcome<T> | null> {
  const mine = { name: file.name, size: file.size };
  upload.set({ ...NO_UPLOAD, file: mine, isRunning: true });
  const outcome = await whileSignedIn(() => send((percent) => {
    if (upload.get().file === mine) upload.set({ ...upload.get(), percent });
  }));
  if (outcome) upload.set(outcome.ok ? NO_UPLOAD : { ...NO_UPLOAD, file: mine, problem: explain(outcome.cause) });
  return outcome;
}

/** Runs one import. The next link can be typed meanwhile, so only the one that was sent is cleared. Null after signing out. */
export async function runLinkImport<T>(send: (link: string) => Promise<T>, explain: (cause: unknown) => string): Promise<Outcome<T> | null> {
  const link = linkImport.get().link.trim();
  linkImport.set({ ...linkImport.get(), isRunning: true, problem: '' });
  const outcome = await whileSignedIn(() => send(link));
  if (!outcome) return null;
  const now = linkImport.get();
  const isSameLink = now.link.trim() === link;
  if (!outcome.ok) {
    const problem = explain(outcome.cause);
    linkImport.set({ ...now, isOpen: true, isRunning: false, problem: isSameLink ? problem : `${sentence(problem)} That was ${link}` });
  } else {
    linkImport.set(isSameLink ? NO_IMPORT : { ...now, isRunning: false });
  }
  return outcome;
}

type Work = Readonly<Record<string, { isRunning: boolean; problem: string }>>;

/** Other things that take a while and end in Library: apps from a source, by bundle ID, and the iPhone app. */
export const sourceImports = loginStore<Work>({});
export const iphoneApp = loginStore<Work>({});

/** Runs one of them, each only once at a time. What went wrong stays until the next try. Null after signing out, or when it runs already. */
export async function runWork<T>(store: Store<Work>, what: string, work: () => Promise<T>, explain: (cause: unknown) => string): Promise<Outcome<T> | null> {
  if (store.get()[what]?.isRunning) return null;
  const say = (isRunning: boolean, problem: string) => store.set({ ...store.get(), [what]: { isRunning, problem } });
  say(true, '');
  const outcome = await whileSignedIn(work);
  if (outcome) say(false, outcome.ok ? '' : explain(outcome.cause));
  return outcome;
}
