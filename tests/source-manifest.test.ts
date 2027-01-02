// What a source may look like, and what becomes of one that does not.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { projectHelperSources } from '../src/server/services/helper-source-projector';
import { readSourceManifest } from '../src/server/services/source-manifest';
import { startTestServer, type TestServer } from './support/test-server';

vi.mock('undici', async (original) => ({ ...await original<object>(), fetch: (...args: Parameters<typeof fetch>) => fetch(...args) }));
vi.mock('node:dns/promises', () => ({ lookup: async () => [{ address: '93.184.216.34', family: 4 }] }));

const trail = (change: object = {}) => ({ name: 'Trail', bundleIdentifier: 'com.example.trail', version: '1.2', downloadURL: 'https://apps.example.com/trail.ipa', ...change });
const source = (change: object = {}, app: object = {}) => ({ name: 'North', apps: [trail(app)], ...change });
const answers = (body: unknown) => vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body))));
const ADDRESS = 'https://north.example.com/source.json';

describe('reading a source', () => {
  it.each([
    ['a version that is a number', { version: 2.4 }, /version of Trail/],
    ['versions that are no list', { versions: { version: '1.2' } }, /versions of Trail/],
    ['a version entry that is nothing', { versions: [null] }, /versions of Trail/],
    ['a version entry with a number', { versions: [{ version: 2.4, downloadURL: 'https://a.example.com' }] }, /versions of Trail/],
    ['a version entry without a file', { versions: [{ version: '1.2' }] }, /versions of Trail/],
    ['no file at all', { downloadURL: undefined }, /no versions and no downloadURL/],
  ])('refuses %s and names the app', (_name, app, reason) => {
    expect(() => readSourceManifest(source({}, app))).toThrow(expect.objectContaining({ code: 'SOURCE_INVALID_APP', message: expect.stringMatching(reason) }));
  });

  it('leaves out what has another type and is not needed', () => {
    const read = readSourceManifest(source(
      { iconURL: 5, subtitle: 'For walks', featuredApps: 'com.example.trail', news: [{ title: 'New', date: 2026, caption: 'Hello' }], extra: { stays: true } },
      { size: '12', category: 'games', screenshots: { iphone: 'https://a.example.com/1.png' }, patreon: { tiers: 'all' }, appPermissions: 'none', versions: [{ version: '1.2', downloadURL: 'https://a.example.com', buildVersion: 41, size: 9 }] },
    ));
    expect(read).toEqual({
      name: 'North', subtitle: 'For walks', news: [{ title: 'New', caption: 'Hello' }], extra: { stays: true },
      apps: [{ ...trail(), category: 'games', versions: [{ version: '1.2', downloadURL: 'https://a.example.com', size: 9 }] }],
    });
  });

  it('takes the ways AltStore writes pictures and permissions', () => {
    const screenshots = ['https://a.example.com/1.png', { imageURL: 'https://a.example.com/2.png', width: 2, height: 3 }];
    const [app] = readSourceManifest(source({}, { screenshots, appPermissions: { entitlements: ['app-groups', { name: 'push', usageDescription: 'News' }], privacy: [{ name: 'Camera' }] } })).apps;
    expect(app.screenshots).toEqual(screenshots);
    expect(app.appPermissions).toEqual({ entitlements: ['app-groups', 'push'], privacy: [{ name: 'Camera' }] });
  });
});

describe('a source that is not written correctly', () => {
  let sidelink: TestServer;
  beforeEach(async () => { sidelink = await startTestServer(); });
  afterEach(() => { sidelink.close(); vi.unstubAllGlobals(); });
  const send = (method: 'post' | 'get', path: string) => sidelink.request[method](path).set(sidelink.page);

  it('is not added, and a refresh keeps what was good before', async () => {
    answers(source({}, { version: 2.4 }));
    expect((await send('post', '/api/sources').send({ url: ADDRESS })).body).toEqual({ ok: false, error: expect.stringMatching(/version of Trail/) });
    answers(source());
    const { id } = (await send('post', '/api/sources').send({ url: ADDRESS })).body.data;
    answers(source({}, { versions: { version: '9' } }));
    expect((await send('post', `/api/sources/${id}/refresh`)).status).toBe(400);
    expect(sidelink.ctx.sources.getManifest(id).apps).toEqual([trail()]);
  });

  it.each([
    ['numbers for versions', JSON.stringify(source({ name: 'Old' }, { version: 2.4 }))],
    ['an object for versions', JSON.stringify(source({ name: 'Old' }, { versions: {} }))],
    ['half a list', '{"name":"Old","apps":['],
  ])('saved by an older SideLink with %s, it asks for a refresh and stops nothing else', async (_name, saved) => {
    const { db, sources } = sidelink.ctx;
    const row = { identifier: null, iconURL: null, enabled: true, isBuiltIn: false, lastFetchedAt: '2026-01-01T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z' };
    db.upsertSource({ ...row, id: 'good', name: 'Good', url: ADDRESS, cachedManifest: source() as any });
    db.upsertSource({ ...row, id: 'bad', name: 'Bad', url: 'https://old.example.com/source.json', cachedManifest: source() as any });
    db.prepare("UPDATE app_sources SET cached_manifest = ? WHERE id = 'bad'").run(saved);

    expect((await send('get', '/api/install/apps/updates')).body).toEqual({ ok: true, data: [] });
    expect((await send('get', '/api/sources/combined')).body.data.apps).toEqual([trail()]);
    const forPhone = (await sidelink.request.get('/api/helper/sources').set(sidelink.phone)).body.data;
    expect(forPhone).toEqual(JSON.parse(JSON.stringify(projectHelperSources(sources.listWithManifest()))));
    expect(forPhone.find((entry: any) => entry.id === 'good').cachedManifest.apps).toHaveLength(1);
    // Its row says "Not loaded yet. Press Refresh".
    expect(sources.list().find((entry) => entry.id === 'bad')).toMatchObject({ name: 'Bad', lastFetchedAt: null, appCount: 0 });
  });

  it('stays there for its owner to correct when it is their own', async () => {
    sidelink.ctx.db.setSetting('self_hosted_source_manifest', JSON.stringify(source({}, { version: 2.4 })));
    expect((await sidelink.request.get('/api/sources/self-hosted')).body.apps).toEqual([trail({ version: 2.4 })]);
  });
});

describe('a refresh that takes long', () => {
  let sidelink: TestServer;
  let answer: (body: unknown) => void;
  let id: string;
  beforeEach(async () => {
    sidelink = await startTestServer();
    answers(source());
    id = (await sidelink.ctx.sources.add(ADDRESS)).id;
  });
  afterEach(() => { sidelink.close(); vi.unstubAllGlobals(); });
  const wait = () => {
    const request = vi.fn(() => new Promise<Response>((resolve) => { answer = (body) => resolve(new Response(JSON.stringify(body))); }));
    vi.stubGlobal('fetch', request);
    return request;
  };

  it('does not bring back a source that was removed meanwhile, nor overwrite one added again', async () => {
    const { sources } = sidelink.ctx;
    const request = wait();
    const refresh = sources.refresh(id);
    await vi.waitFor(() => expect(request).toHaveBeenCalled());
    const old = answer;
    sources.remove(id);
    answers(source({ name: 'Added again' }));
    await sources.add(ADDRESS);
    old(source({ name: 'Late' }));
    await expect(refresh).rejects.toMatchObject({ code: 'SOURCE_NOT_FOUND' });
    expect(sources.list().filter((entry) => !entry.isBuiltIn).map((entry) => entry.name)).toEqual(['Added again']);
  });

  it('is shared by everybody who asks, and leaves alone what was changed meanwhile', async () => {
    const { sources, db } = sidelink.ctx;
    const request = wait();
    const both = [sources.refresh(id), sources.refresh(id)];
    await vi.waitFor(() => expect(request).toHaveBeenCalled());
    db.prepare('UPDATE app_sources SET enabled = 0 WHERE id = ?').run(id);
    answer(source({ name: 'Newer' }));
    expect((await Promise.all(both)).map((entry) => [entry.name, entry.enabled])).toEqual([['Newer', false], ['Newer', false]]);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('adds a source once when two ask for it', async () => {
    const { sources } = sidelink.ctx;
    sources.remove(id);
    const results = await Promise.allSettled([sources.add(ADDRESS), sources.add(ADDRESS)]);
    expect(results.map((result) => result.status === 'fulfilled' ? 'added' : result.reason.code).sort()).toEqual(['SOURCE_EXISTS', 'added']);
  });
});
