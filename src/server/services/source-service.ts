import { createHash } from 'node:crypto';
import { v4 as uuid } from 'uuid';
import type { SourceApp, SourceManifest, UserSource, UserSourceWithManifest } from '../../shared/types';
import type { Database } from '../state/database';
import { compareAppVersions, offeredVersion } from '../../shared/app-version';
import { AppError } from '../utils/errors';
import { fetchJsonWithLimit } from '../utils/fetch';
import { isLocalNetworkHost } from '../utils/network';
import { readSourceManifest } from './source-manifest';

const OFFICIAL_SOURCE_URL = 'https://raw.githubusercontent.com/gabrielvuksani/sidelink/main/docs/source/source.json';
/** SideLink offered its own source at this address as well. Nothing answers there, so it leads to the one above. */
const OLD_OFFICIAL_SOURCE_URL = 'https://gabrielvuksani.github.io/sidelink/source/source.json';

const NOTHING_SAVED: SourceManifest = {
  name: 'SideLink Self Hosted',
  identifier: 'com.sidelink.self-hosted',
  sourceURL: '/api/sources/self-hosted',
  apps: [],
};

/** The version is made from the content, as it goes out. */
export interface SelfHosted { source: SourceManifest; version: string }
const versioned = (source: SourceManifest): SelfHosted =>
  ({ source, version: `"${createHash('sha256').update(JSON.stringify(source)).digest('hex').slice(0, 32)}"` });

export class SourceService {
  /** One refresh per source at a time, so an older answer never replaces a newer one. */
  private readonly refreshing = new Map<string, Promise<UserSourceWithManifest>>();

  constructor(private readonly db: Database) {
    this.seedBuiltInSource();
  }

  list(): UserSource[] {
    return this.db.listSources();
  }

  listWithManifest(): UserSourceWithManifest[] {
    return this.db.listSourcesWithManifest();
  }

  async add(url: string, { enabled = true } = {}): Promise<UserSource> {
    const normalized = currentAddress(normalizeSourceUrl(url));
    const assertNew = () => {
      if (this.db.getSourceByUrl(normalized)) throw new AppError('SOURCE_EXISTS', 'You already have this source', 409);
    };
    assertNew();
    const manifest = await this.fetchManifest(normalized);
    // It can have been added twice at the same time.
    assertNew();
    const now = new Date().toISOString();
    const id = uuid();
    this.db.upsertSource({
      id,
      name: manifest.name,
      url: normalized,
      identifier: manifest.identifier ?? null,
      iconURL: manifest.iconURL ?? null,
      enabled,
      isBuiltIn: false,
      cachedManifest: manifest,
      lastFetchedAt: now,
      createdAt: now,
    });

    const source = this.db.getSource(id);
    if (!source) {
      throw new AppError('SOURCE_CREATE_FAILED', 'The source was not saved', 500);
    }
    return source;
  }

  /** SideLink's own source comes empty. It is fetched once in the background, and without an answer again at the next start. */
  async fetchOwnOnce(): Promise<void> {
    const own = this.db.getSourceByUrl(OFFICIAL_SOURCE_URL);
    if (own && !own.lastFetchedAt) await this.refresh(own.id).catch(() => {});
  }

  refresh(id: string): Promise<UserSourceWithManifest> {
    const underWay = this.refreshing.get(id);
    if (underWay) return underWay;
    const refresh = this.fetchAgain(id).finally(() => this.refreshing.delete(id));
    this.refreshing.set(id, refresh);
    return refresh;
  }

  private async fetchAgain(id: string): Promise<UserSourceWithManifest> {
    const find = () => {
      const source = this.db.getSource(id);
      if (!source) throw new AppError('SOURCE_NOT_FOUND', 'This source is no longer in SideLink', 404);
      return source;
    };
    const manifest = await this.fetchManifest(currentAddress(find().url));
    // Changes nothing when the source was removed while its address was asked.
    this.db.saveSourceAnswer(id, manifest, new Date().toISOString());
    return find();
  }

  remove(id: string): void {
    const source = this.db.getSource(id);
    if (!source) {
      throw new AppError('SOURCE_NOT_FOUND', 'This source is no longer in SideLink', 404);
    }
    if (source.isBuiltIn) {
      throw new AppError('SOURCE_BUILTIN', 'This source comes with SideLink and cannot be removed', 400);
    }
    this.db.deleteSource(id);
  }

  /**
   * Whether an app file has to come from the public Internet. A person can type
   * an address at home, and a source at home can name one. A public source that
   * does so may not reach into the home network, and neither may a name that
   * does not show where it leads.
   */
  mustBePublic(url: URL): boolean {
    if (!isLocalNetworkHost(url.hostname)) return true;
    const naming = this.db.listSourcesWithManifest().filter((source) => source.cachedManifest?.apps.some((app) =>
      [app.downloadURL, ...(app.versions ?? []).map((version) => version.downloadURL)].some((named) => named && URL.canParse(named) && new URL(named).href === url.href)));
    return naming.length > 0 && naming.every((source) => isPublicSource(source.url));
  }

  appsForSource(id: string): SourceApp[] {
    const source = this.db.getSource(id);
    if (!source) {
      throw new AppError('SOURCE_NOT_FOUND', 'This source is no longer in SideLink', 404);
    }
    return source.cachedManifest?.apps ?? [];
  }

  combined(): SourceManifest {
    const sources = this.db.listSourcesWithManifest().filter((source) => source.enabled);
    const appsByBundle = new Map<string, SourceApp>();

    for (const source of sources) {
      const apps = source.cachedManifest?.apps ?? [];
      for (const app of apps) {
        const existing = appsByBundle.get(app.bundleIdentifier);
        if (!existing) {
          appsByBundle.set(app.bundleIdentifier, app);
          continue;
        }
        // The newest one counts, whichever source comes first.
        if (isNewer(app, existing)) {
          appsByBundle.set(app.bundleIdentifier, app);
        }
      }
    }

    return {
      name: 'SideLink Combined Sources',
      identifier: 'com.sidelink.sources.combined',
      sourceURL: '/api/sources/combined',
      apps: Array.from(appsByBundle.values()),
    };
  }

  getManifest(id: string): SourceManifest {
    const source = this.db.getSource(id);
    if (!source) {
      throw new AppError('SOURCE_NOT_FOUND', 'This source is no longer in SideLink', 404);
    }
    if (!source.cachedManifest) {
      throw new AppError('SOURCE_MANIFEST_MISSING', 'SideLink has nothing from this source yet. Refresh it', 404);
    }
    return source.cachedManifest;
  }

  getSelfHostedManifest(): SourceManifest | null {
    const raw = this.db.getSetting('self_hosted_source_manifest');
    if (!raw) return null;
    let saved: SourceManifest;
    try {
      saved = JSON.parse(raw);
    } catch {
      return null;
    }
    try {
      return readSourceManifest(saved);
    } catch {
      // An older SideLink checked less. Its owner has to see it to correct it.
      return saved;
    }
  }

  setSelfHostedManifest(manifest: unknown): void {
    this.db.setSetting('self_hosted_source_manifest', JSON.stringify(readSourceManifest(manifest)));
  }

  /** What others get as the person's own source, empty before the first save, and which version that is. */
  getSelfHosted(): SelfHosted {
    return versioned(this.getSelfHostedManifest() ?? NOTHING_SAVED);
  }

  /** Replaces the version somebody has seen, and no other. Nothing in here waits, so none can come in between. */
  replaceSelfHosted(manifest: unknown, seen: string): SelfHosted {
    const next = versioned(readSourceManifest(manifest));
    const { version } = this.getSelfHosted();
    // The same again loses nothing, such as a save that is sent once more because its answer got lost.
    if (seen !== version && next.version !== version) {
      throw new AppError('SOURCE_CHANGED', 'Your own source was changed somewhere else in the meantime, so this was not saved', 412);
    }
    this.setSelfHostedManifest(next.source);
    return next;
  }

  private seedBuiltInSource(): void {
    const existing = this.db.getSourceByUrl(OFFICIAL_SOURCE_URL);
    if (existing) return;

    const now = new Date().toISOString();
    const fallback: SourceManifest = {
      name: 'SideLink Official',
      identifier: 'com.sidelink.official',
      sourceURL: OFFICIAL_SOURCE_URL,
      apps: [],
    };

    this.db.upsertSource({
      id: uuid(),
      name: fallback.name,
      url: OFFICIAL_SOURCE_URL,
      identifier: fallback.identifier ?? null,
      iconURL: fallback.iconURL ?? null,
      enabled: true,
      isBuiltIn: true,
      cachedManifest: fallback,
      lastFetchedAt: null,
      createdAt: now,
    });
  }

  private async fetchManifest(url: string): Promise<SourceManifest> {
    const payload = await fetchJsonWithLimit<unknown>(url, {
      contextLabel: 'The source',
      publicOnly: isPublicSource(url),
      timeoutMs: 20_000,
      maxBytes: 2 * 1024 * 1024,
      errorStatusCode: 400,
      headers: {
        Accept: 'application/json',
        'User-Agent': 'SideLink/desktop-source-fetch',
      },
    });
    return readSourceManifest(payload);
  }
}

function currentAddress(url: string): string {
  return url === OLD_OFFICIAL_SOURCE_URL ? OFFICIAL_SOURCE_URL : url;
}

/** The same rule as for an app file: only an address that says it is at home may lead there. */
function isPublicSource(url: string): boolean {
  return !isLocalNetworkHost(new URL(url).hostname);
}

function isNewer(a: SourceApp, b: SourceApp): boolean {
  const { version } = offeredVersion(a);
  const { version: other } = offeredVersion(b);
  return version !== null && (other === null || compareAppVersions(version, other) > 0);
}

function normalizeSourceUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    throw new AppError('SOURCE_INVALID_URL', 'This is not a web address', 400);
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new AppError('SOURCE_INVALID_PROTOCOL', 'The address has to begin with https:// or http://', 400);
  }

  if (parsed.protocol === 'http:' && !isLocalNetworkHost(parsed.hostname)) {
    throw new AppError('SOURCE_HTTP_NONLOCAL', 'An address with http:// works only on your home network. Use https://', 400);
  }

  return parsed.toString();
}
