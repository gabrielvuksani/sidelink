import { beforeEach, describe, expect, it, vi } from 'vitest';
import community from '../src/server/data/community-sources.json';
import trusted from '../src/server/data/trusted-sources.json';

// The names below exist only here. download.test.ts covers what happens on the way.
vi.mock('undici', async (original) => ({ ...await original<object>(), fetch: (...args: Parameters<typeof fetch>) => fetch(...args) }));
vi.mock('node:dns/promises', () => ({ lookup: async (name: string) => [{ address: name === 'inside.example.com' || name.endsWith('.local') ? '192.168.1.5' : '93.184.216.34', family: 4 }] }));

type SourceRecord = {
  id: string;
  name: string;
  url: string;
  identifier: string | null;
  iconURL: string | null;
  enabled: boolean;
  isBuiltIn: boolean;
  cachedManifest: any;
  lastFetchedAt: string | null;
  createdAt: string;
};

function makeDb() {
  const sources: SourceRecord[] = [];

  return {
    listSources: vi.fn(() => sources),
    listSourcesWithManifest: vi.fn(() => sources),
    getSourceByUrl: vi.fn((url: string) => sources.find((s) => s.url === url) ?? null),
    getSource: vi.fn((id: string) => sources.find((s) => s.id === id) ?? null),
    upsertSource: vi.fn((source: SourceRecord) => {
      const idx = sources.findIndex((s) => s.id === source.id);
      if (idx >= 0) {
        sources[idx] = source;
      } else {
        sources.push(source);
      }
    }),
    saveSourceAnswer: vi.fn((id: string, cachedManifest: any, lastFetchedAt: string) => {
      const source = sources.find((s) => s.id === id);
      if (source) Object.assign(source, { name: cachedManifest.name, cachedManifest, lastFetchedAt });
    }),
    deleteSource: vi.fn((id: string) => {
      const idx = sources.findIndex((s) => s.id === id);
      if (idx >= 0) sources.splice(idx, 1);
    }),
    getSetting: vi.fn(() => null),
    setSetting: vi.fn(),
  };
}

describe('SourceService', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects duplicate source URLs', async () => {
    const db = makeDb();
    const { SourceService } = await import('../src/server/services/source-service');
    const service = new SourceService(db as any);

    const manifestBody = JSON.stringify({
      name: 'Test Source',
      identifier: 'test.source',
      apps: [{ name: 'Demo', bundleIdentifier: 'com.demo.app', downloadURL: 'https://example.com/app.ipa' }],
    });
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      headers: new Headers({ 'content-length': String(manifestBody.length) }),
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(manifestBody));
          controller.close();
        },
      }),
    })));

    await service.add('https://example.com/source.json');
    await expect(service.add('https://example.com/source.json')).rejects.toMatchObject({
      code: 'SOURCE_EXISTS',
    });
  });

  it('reads a source over https only from the public Internet, and one in the home network over http', async () => {
    const { SourceService } = await import('../src/server/services/source-service');
    const service = new SourceService(makeDb() as any);
    const manifest = { name: 'Home', identifier: 'home', apps: [] };
    const request = vi.fn(async () => new Response(JSON.stringify(manifest)));
    vi.stubGlobal('fetch', request);

    await expect(service.add('https://inside.example.com/source.json')).rejects.toMatchObject({ code: 'REMOTE_PRIVATE_ADDRESS' });
    expect(request).not.toHaveBeenCalled();
    await expect(service.add('http://192.168.1.5:8080/source.json')).resolves.toMatchObject({ name: 'Home' });
    await expect(service.add('http://example.com/source.json')).rejects.toMatchObject({ code: 'SOURCE_HTTP_NONLOCAL' });
  });

  it('fetches its own source once by itself, and without an answer again at the next start', async () => {
    const db = makeDb();
    const { SourceService } = await import('../src/server/services/source-service');
    const request = vi.fn(async (): Promise<Response> => { throw new Error('no internet'); });
    vi.stubGlobal('fetch', request);
    const own = () => db.listSources()[0];

    await expect(new SourceService(db as any).fetchOwnOnce()).resolves.toBeUndefined();
    expect(request).toHaveBeenCalledTimes(1);
    expect(own()).toMatchObject({ isBuiltIn: true, lastFetchedAt: null });

    request.mockImplementation(async () => new Response(JSON.stringify({ name: 'SideLink Official', apps: [{ name: 'Demo', bundleIdentifier: 'com.demo.app', downloadURL: 'https://example.com/app.ipa' }] })));
    await new SourceService(db as any).fetchOwnOnce();
    expect(own()).toMatchObject({ lastFetchedAt: expect.any(String), cachedManifest: { apps: [{ name: 'Demo' }] } });
    await new SourceService(db as any).fetchOwnOnce();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('leads the old address of its own source to the new list, and whoever has added it keeps it', async () => {
    const db = makeDb();
    const { SourceService } = await import('../src/server/services/source-service');
    const service = new SourceService(db as any);
    const OLD = 'https://gabrielvuksani.github.io/sidelink/source/source.json';
    const app = (version: string) => ({ name: 'SideLink', bundleIdentifier: 'com.sidelink.ioshelper', version, downloadURL: 'https://example.com/app.ipa' });
    db.upsertSource({ id: 'old', name: 'SideLink Official', url: OLD, identifier: 'com.sidelink.official', iconURL: null, enabled: true, isBuiltIn: false,
      cachedManifest: { name: 'SideLink Official', apps: [app('0.1.0')] }, lastFetchedAt: '2026-03-08T12:00:00.000Z', createdAt: '2026-03-08T12:00:00.000Z' });
    const request = vi.fn(async (_url: unknown) => new Response(JSON.stringify({ name: 'SideLink Official', apps: [app('1.1.2')] })));
    vi.stubGlobal('fetch', request);

    // What was saved is still there before anybody presses Refresh.
    expect(service.list().map((source) => source.id)).toContain('old');
    expect(service.combined().apps).toMatchObject([{ version: '0.1.0' }]);
    await expect(service.refresh('old')).resolves.toMatchObject({ url: OLD, isBuiltIn: false, cachedManifest: { apps: [{ version: '1.1.2' }] } });
    expect(String(request.mock.calls[0][0])).toBe('https://raw.githubusercontent.com/gabrielvuksani/sidelink/main/docs/source/source.json');
    await service.refresh(db.listSources().find((source) => source.isBuiltIn)!.id);
    expect(service.combined().apps).toHaveLength(1);

    // Adding it by hand brings no second one, because SideLink's own is always there.
    service.remove('old');
    await expect(service.add(OLD)).rejects.toMatchObject({ code: 'SOURCE_EXISTS' });
    expect(service.list()).toHaveLength(1);
  });

  it('offers no source twice', () => {
    const offered = [...trusted, ...community as typeof trusted];
    for (const field of ['id', 'name', 'url'] as const) expect(new Set(offered.map((source) => source[field])).size).toBe(offered.length);
  });

  it('validates manifest shape when adding a source', async () => {
    const db = makeDb();
    const { SourceService } = await import('../src/server/services/source-service');
    const service = new SourceService(db as any);

    const brokenBody = JSON.stringify({ name: 'Broken Source' });
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      headers: new Headers({ 'content-length': String(brokenBody.length) }),
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(brokenBody));
          controller.close();
        },
      }),
    })));

    await expect(service.add('https://example.com/broken.json')).rejects.toMatchObject({
      code: 'SOURCE_INVALID_MANIFEST',
    });
  });

  it.each([
    ['https://nas.local/source.json', true], ['http://nas.local/source.json', true], ['https://192.168.1.5/source.json', true], ['https://localhost/source.json', true],
    ['https://inside.example.com/source.json', false], ['https://127.example.com/source.json', true], ['http://127.example.com/source.json', false],
  ])('adds and refreshes %s: %s', async (url, works) => {
    const { SourceService } = await import('../src/server/services/source-service');
    const service = new SourceService(makeDb() as any);
    const manifest = JSON.stringify({ name: 'Home', apps: [{ name: 'Demo', bundleIdentifier: 'com.demo.app', downloadURL: 'https://nas.local/demo.ipa' }] });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(manifest)));
    if (!works) return expect(service.add(url)).rejects.toMatchObject({ statusCode: 400 });
    const { id } = await service.add(url);
    await expect(service.refresh(id)).resolves.toMatchObject({ url });
    // What a source at home names may be at home too. A name that only starts like a home address is not.
    expect(service.mustBePublic(new URL('https://nas.local/demo.ipa'))).toBe(url.includes('example.com'));
  });
});
