const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** What Renew All did, in one or two sentences. */
export function describeRefreshAll(result: { triggered: number; alreadyRunning: number; needsReview: number; errors: string[] } | undefined): string {
  const { triggered = 0, alreadyRunning = 0, needsReview = 0, errors = [] } = result ?? {};
  const parts = [count(triggered, 'app', 'apps') + ' queued' + (alreadyRunning > 0 ? `, ${alreadyRunning} already running` : '')];
  if (needsReview > 0) parts.push(count(needsReview, 'app was left out. Today says what it needs', 'apps were left out. Today says what they need'));
  if (errors.length > 0) parts.push(count(errors.length, 'app', 'apps') + ' could not be started');
  return parts.map(part => `${part}.`).join(' ');
}
