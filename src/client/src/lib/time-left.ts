/** How long something still lasts, in the same words on every page. Hours on the last days, because "1d" could mean twenty minutes there. */
export function timeLeft(expiresAt: string, now = Date.now()): string {
  const end = endTime(expiresAt);
  if (end === null) return END_NOT_KNOWN;
  const hours = Math.floor((end - now) / 3_600_000);
  if (hours < 1) return '<1h left';
  if (hours < 24) return `${hours}h left`;
  const days = Math.floor(hours / 24);
  return days <= 3 ? `${days}d ${hours % 24}h left` : `${days}d left`;
}

export const END_NOT_KNOWN = 'End date not known';

/** Null when what is saved is no date. Then nothing can be counted from it, and nobody knows how long it works. */
export function endTime(expiresAt: string): number | null {
  const end = Date.parse(expiresAt);
  return Number.isFinite(end) ? end : null;
}
