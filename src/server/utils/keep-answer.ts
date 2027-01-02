import fs from 'node:fs';

const RETRY_MS = 60_000;

/** Changes when a file is replaced, edited or removed. */
export function markOf(file: string): string {
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  return stat ? `${file} ${stat.mtimeMs} ${stat.size}` : `${file} missing`;
}

/**
 * Asks again only when what the answer came from has changed. A bad answer can
 * have a passing reason, so that one is kept for a minute.
 */
export function keepAnswer<T>(ask: () => Promise<T>, basis: () => string, isGood: (answer: T) => boolean): () => Promise<T> {
  let kept: { basis: string; until: number; answer: Promise<T> } | null = null;
  return () => {
    const now = basis();
    if (kept && kept.basis === now && Date.now() < kept.until) return kept.answer;
    const entry = { basis: now, until: Infinity, answer: ask() };
    kept = entry;
    const keepBriefly = () => { entry.until = Date.now() + RETRY_MS; };
    entry.answer.then((answer) => { if (!isGood(answer)) keepBriefly(); }, keepBriefly);
    return entry.answer;
  };
}
