import type { SettingsImport, SourceManifest } from '../../shared/types';
import type { AppContext } from '../context';
import { AppError, describeError, ValidationError } from '../utils/errors';
import { readSourceManifest } from './source-manifest';

interface SavedSource {
  name: string;
  url: string;
  enabled: boolean;
}

/** What a settings file says about sources. One that is damaged is refused as a whole, so nothing of it is imported. */
export function readSavedSources(config: Record<string, unknown>): { sources: SavedSource[]; own: SourceManifest | null } {
  const { sources = [], selfHostedSource: own = null } = config;
  if (!Array.isArray(sources)) throw new ValidationError('The list of sources in this file is damaged. Nothing was imported.');
  return {
    sources: sources.map((entry) => {
      const { url, name = url, enabled = true } = (entry ?? {}) as Record<string, unknown>;
      if (typeof url !== 'string' || !url.trim() || typeof name !== 'string' || typeof enabled !== 'boolean') {
        throw new ValidationError('A source in this file is damaged. Nothing was imported.');
      }
      return { url, name, enabled };
    }),
    own: own === null ? null : readOwn(own),
  };
}

function readOwn(own: unknown): SourceManifest {
  try {
    return readSourceManifest(own);
  } catch (error) {
    throw new ValidationError(`Your own source in this file cannot be used: ${(error as Error).message}. Nothing was imported.`);
  }
}

/** Adds what is missing. What is here already stays as it is, also the person's own source when the file has another one. */
export async function importSources(
  ctx: Pick<AppContext, 'sources'>,
  { sources, own }: ReturnType<typeof readSavedSources>,
): Promise<Omit<SettingsImport, 'sourcesImported' | 'renewalSettings'>> {
  const result: Awaited<ReturnType<typeof importSources>> = { added: [], existing: [], failed: [], ownSource: null };
  const answers = await Promise.allSettled(sources.map(({ url, enabled }) => ctx.sources.add(url, { enabled })));
  for (const [index, answer] of answers.entries()) {
    const { name } = sources[index];
    if (answer.status === 'fulfilled') result.added.push(answer.value.name);
    else if (answer.reason instanceof AppError && answer.reason.code === 'SOURCE_EXISTS') result.existing.push(name);
    else result.failed.push({ name, reason: describeError(answer.reason) });
  }

  if (own) {
    const here = ctx.sources.getSelfHostedManifest();
    const describe = (source: SourceManifest) => ({ name: source.name, appCount: source.apps.length });
    if (!here) ctx.sources.setSelfHostedManifest(own);
    result.ownSource = {
      state: !here ? 'added' : JSON.stringify(here) === JSON.stringify(own) ? 'same' : 'different',
      inFile: describe(own),
      here: describe(here ?? own),
      version: ctx.sources.getSelfHosted().version,
    };
  }
  return result;
}
