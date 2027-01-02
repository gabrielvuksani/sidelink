import type { SourceApp, SourceManifest } from '../../../shared/types';

/** The fields above the JSON of somebody's own source. */
export interface SourceFields {
  name: string;
  identifier: string;
  subtitle: string;
  description: string;
  website: string;
  iconURL: string;
  headerURL: string;
  tintColor: string;
  sourceURL: string;
}

export const textOf = (source: SourceManifest): string => JSON.stringify(source, null, 2);

export const fieldsOf = (source: SourceManifest): SourceFields => ({
  name: source.name ?? '',
  identifier: source.identifier ?? '',
  subtitle: source.subtitle ?? '',
  description: source.description ?? '',
  website: source.website ?? '',
  iconURL: source.iconURL ?? '',
  headerURL: source.headerURL ?? '',
  tintColor: source.tintColor ?? '',
  sourceURL: source.sourceURL ?? '/api/sources/self-hosted',
});

export interface SourceAppDraft {
  name: string;
  bundleIdentifier: string;
  developerName: string;
  version: string;
  downloadURL: string;
  iconURL: string;
  localizedDescription: string;
}

export const NO_APP: SourceAppDraft = { name: '', bundleIdentifier: '', developerName: '', version: '', downloadURL: '', iconURL: '', localizedDescription: '' };

/**
 * The source in a text, or null when there is a mistake in it. It goes by the same rules as the server
 * (source-manifest.ts there), so whatever can be saved can be changed here. The text itself is never rewritten.
 */
export function parseManifestText(raw: string): SourceManifest | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isSourceManifestShape(parsed)) return null;
  return parsed as SourceManifest;
}

function isSourceManifestShape(value: unknown): value is SourceManifest {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  const isText = (text: unknown): text is string => typeof text === 'string';
  const isFilled = (text: unknown) => isText(text) && text.trim().length > 0;
  if (!isFilled(candidate.name)) return false;
  if (!Array.isArray(candidate.apps)) return false;
  for (const app of candidate.apps) {
    if (!app || typeof app !== 'object') return false;
    const { name, bundleIdentifier, version, versions, downloadURL } = app as Record<string, unknown>;
    if (!isFilled(name) || !isFilled(bundleIdentifier) || !isText(version ?? '')) return false;
    // All of them, and before the link beside them counts: what is none is a mistake, whatever else is there.
    const entries = versions ?? [];
    if (!Array.isArray(entries) || !entries.every((entry) => isText(entry?.version) && isText(entry?.downloadURL))) return false;
    if (entries.length === 0 && !isFilled(downloadURL)) return false;
  }
  return true;
}

/** Newest first, as the list of versions is kept. */
const isOlder = (a: string, b: string) => a.localeCompare(b, 'en', { numeric: true }) < 0;

/**
 * Adds an app, or changes the one with the same bundle ID. Only what was typed changes: its other texts
 * and its other versions stay. Without a version the link is for the newest one.
 */
export function withApp(source: SourceManifest, draft: SourceAppDraft): SourceManifest {
  const typed = Object.fromEntries(Object.entries(draft).map(([key, value]) => [key, value.trim()]).filter(([, value]) => value !== '')) as Partial<SourceAppDraft>;
  const { version, downloadURL = '', ...texts } = typed;
  const before = source.apps.find((app) => app.bundleIdentifier === typed.bundleIdentifier);
  const versions = before?.versions ?? (before?.downloadURL ? [{ version: before.version ?? '1.0.0', downloadURL: before.downloadURL }] : []);
  const number = version ?? versions[0]?.version ?? '1.0.0';
  const at = versions.findIndex((entry) => entry.version === number || isOlder(entry.version, number));
  const isKnown = versions[at]?.version === number;
  const next = [...versions];
  next.splice(at < 0 ? versions.length : at, isKnown ? 1 : 0, { ...(isKnown ? versions[at] : {}), version: number, downloadURL });
  const app: SourceApp = {
    ...before, name: '', bundleIdentifier: '', ...texts,
    // Older readers look only at these. They are about the newest version.
    version: next[0].version, downloadURL: next[0].downloadURL,
    versions: next,
  };
  if (before && before.version !== app.version) {
    delete app.versionDate;
    delete app.versionDescription;
    delete app.size;
  }
  return { ...source, apps: before ? source.apps.map((entry) => entry === before ? app : entry) : [...source.apps, app] };
}
