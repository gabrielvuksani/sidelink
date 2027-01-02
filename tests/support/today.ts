import type { AppContext } from '../../src/server/context';
import { readDailyOperationsSnapshot } from '../../src/server/services/daily-operations-service';

/** Everything the first screen asks somebody to do, as one text. */
export async function readToday(ctx: AppContext): Promise<string> {
  return (await readDailyOperationsSnapshot(ctx)).actions.map(({ title, detail }) => `${title}. ${detail}`).join('\n');
}
