import type { ReactNode } from 'react';
import { problemOf, useLoad, type Load, type Loaded } from '../lib/loads';
import { sentence } from '../lib/plain-words';
import { ErrorBox } from './ErrorBox';

/** `what` is the subject of a sentence: "Your app files". */
export function LoadError({ what, problem, whenOld, onRetry, className }: {
  what: string;
  problem: string;
  /** What is said of something from before that is still shown. */
  whenOld?: string | null;
  onRetry: () => Promise<unknown>;
  className?: string;
}) {
  return (
    <ErrorBox
      message={[`${what} did not load.`, sentence(problem), whenOld].filter(Boolean).join(' ')}
      onRetry={onRetry}
      className={className}
    />
  );
}

/** One box for a page that asks for several things, so that a lost connection is said once. */
export function LoadErrors({ of: loads, className }: { of: Load<any>[]; className?: string }) {
  // Each has to be watched, whether it failed or not.
  const answers = loads.map(useLoad);
  const failed = loads.filter((_, index) => problemOf(answers[index]) !== null);
  if (failed.length === 0) return null;
  const names = failed.map(({ what }, index) => index === 0 ? what : what.replace(/^(Your|The)\b/, (word) => word.toLowerCase()));
  const isAnyOld = failed.some((load) => load.get().state === 'loaded');
  return (
    <LoadError
      what={names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`}
      problem={problemOf(failed[0].get())!}
      whenOld={isAnyOld ? (failed.length === 1 ? failed[0].whenOld : 'What you still see of that is from before.') : null}
      onRetry={() => Promise.all(failed.map((load) => load.read()))}
      className={className}
    />
  );
}

/**
 * The one place that decides what stands where a list belongs, so that a failed request
 * never looks like an empty list: `empty` is drawn only after a good answer with nothing in it.
 */
export function LoadedList<T>({ from, now: shown, isEmpty = (value) => Array.isArray(value) && value.length === 0, isErrorElsewhere = false, onRetry, loading, failed = null, empty, children }: {
  from: Load<T>;
  /** What is known, when that is not only what came from there. */
  now?: Loaded<T>;
  isEmpty?: (value: T) => boolean;
  /** The page has a LoadErrors that names it. */
  isErrorElsewhere?: boolean;
  onRetry?: () => Promise<unknown>;
  loading: ReactNode;
  /** Stands where the list would, beside the error. */
  failed?: ReactNode;
  empty: ReactNode;
  children: (value: T) => ReactNode;
}) {
  const own = useLoad(from);
  const now = shown ?? own;
  const hasList = now.state === 'loaded' && !isEmpty(now.value);
  const problem = problemOf(now);
  return (
    <>
      {problem !== null && !isErrorElsewhere && (
        <LoadError what={from.what} problem={problem} whenOld={hasList ? from.whenOld : null} onRetry={onRetry ?? (() => from.read())} />
      )}
      {hasList ? children(now.value) : problem !== null ? failed : now.state === 'loaded' ? empty : loading}
    </>
  );
}
