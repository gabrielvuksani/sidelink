export interface RequestKey {
  what: string;
  key: string;
}

/**
 * The key for sending `what`. The same choice keeps its key, so a request whose
 * answer got lost can be sent again without doing the work twice.
 *
 * Browsers only offer `crypto.randomUUID` on https and localhost, not on a page
 * opened over home Wi-Fi.
 */
export function keyFor(previous: RequestKey | null, what: string): RequestKey {
  if (previous?.what === what) return previous;
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return { what, key: Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('') };
}
