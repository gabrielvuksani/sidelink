// Export and import of the settings: a round trip through the real server, and what the page makes of the answer.
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { endLogin } from '../src/client/src/lib/login';
import { importNote, importSettings, replaceOwnSource, settingsImport } from '../src/client/src/lib/settings-import';
import type { SettingsImport } from '../src/shared/types';
import { answerByHand, settle } from './support/by-hand';
import { startTestServer, type TestServer } from './support/test-server';

vi.mock('undici', async (original) => ({ ...await original<object>(), fetch: (...args: Parameters<typeof fetch>) => fetch(...args) }));
vi.mock('node:dns/promises', () => ({ lookup: async () => [{ address: '93.184.216.34', family: 4 }] }));

const source = (name: string, count = 1) => ({ name, apps: Array.from({ length: count }, (_, index) => ({ name: `App ${index}`, bundleIdentifier: `com.example.a${index}`, version: '1.0', downloadURL: 'https://apps.example.com/a.ipa' })) });
const address = (name: string) => `https://${name}.example.com/source.json`;

describe('the server', () => {
  let sidelink: TestServer;
  let silent: string[];
  beforeEach(async () => {
    sidelink = await startTestServer();
    silent = [];
    vi.stubGlobal('fetch', vi.fn(async (url: URL) => {
      const name = new URL(url).hostname.split('.')[0];
      if (silent.includes(name)) throw new Error('no internet');
      return new Response(JSON.stringify(source(name)));
    }));
  });
  afterEach(() => { sidelink.close(); vi.unstubAllGlobals(); });
  const exportAll = async () => (await sidelink.request.get('/api/system/export-config').set(sidelink.page)).body.data;
  const importAll = (config: unknown) => sidelink.request.post('/api/system/import-config').set(sidelink.page).send(config as object);
  const mine = () => sidelink.ctx.sources.list().filter((entry) => !entry.isBuiltIn).map(({ name, enabled }) => [name, enabled]).sort();

  it('brings everything back, a source that was off as off', async () => {
    const { sources, scheduler, db } = sidelink.ctx;
    // Both at the same moment. They still stay in the order they were added.
    vi.setSystemTime(Date.now());
    await sources.add(address('north'));
    await sources.add(address('quiet'), { enabled: false });
    vi.useRealTimers();
    sources.setSelfHostedManifest(source('Mine', 2));
    scheduler.updateConfig({ checkIntervalMs: 7_200_000 });
    const file = await exportAll();
    for (const { id, isBuiltIn } of sources.list()) if (!isBuiltIn) sources.remove(id);
    db.setSetting('self_hosted_source_manifest', '');
    scheduler.updateConfig({ checkIntervalMs: 3_600_000 });

    const { body } = await importAll(file);
    expect(body.data).toEqual({
      sourcesImported: 2, added: ['north', 'quiet'], existing: ['SideLink Official'], failed: [], renewalSettings: true,
      ownSource: { state: 'added', inFile: { name: 'Mine', appCount: 2 }, here: { name: 'Mine', appCount: 2 }, version: sources.getSelfHosted().version },
    });
    expect(mine()).toEqual([['north', true], ['quiet', false]]);
    expect((await sidelink.request.get('/api/sources/self-hosted')).body).toEqual(source('Mine', 2));
    expect(scheduler.getSnapshot().checkIntervalMs).toBe(7_200_000);
    // The same file again finds everything in its place.
    expect((await importAll(file)).body.data).toMatchObject({ added: [], failed: [], ownSource: { state: 'same' } });
  });

  it('says which source did not answer, and adds the others', async () => {
    silent = ['south'];
    const { body } = await importAll({ version: 1, sources: [{ name: 'North', url: address('north') }, { name: 'South', url: address('south') }, { name: 'Odd', url: 'ftp://odd' }] });
    expect(body.data).toMatchObject({ added: ['north'], failed: [{ name: 'South', reason: 'The source could not be reached' }, { name: 'Odd', reason: expect.stringMatching(/https:/) }], ownSource: null, renewalSettings: false });
    expect(mine()).toEqual([['north', true]]);
  });

  it('leaves another own source alone', async () => {
    sidelink.ctx.sources.setSelfHostedManifest(source('South', 3));
    const { body } = await importAll({ version: 1, selfHostedSource: source('North') });
    expect(body.data.ownSource).toEqual({ state: 'different', inFile: { name: 'North', appCount: 1 }, here: { name: 'South', appCount: 3 }, version: (await sidelink.request.get('/api/sources/self-hosted')).headers.etag });
    expect(sidelink.ctx.sources.getSelfHostedManifest()?.name).toBe('South');
  });

  it.each([
    ['a list of sources that is none', { sources: {} }, /list of sources/],
    ['a source without an address', { sources: [{ name: 'North', url: 'x' }, { name: 'South' }] }, /A source in this file is damaged/],
    ['a source that is nothing', { sources: [null] }, /A source in this file is damaged/],
    ['an own source with a mistake', { selfHostedSource: { name: 'Mine' } }, /Your own source in this file.*no list of apps/],
    ['bad renewal settings', { schedulerConfig: { checkIntervalMs: 'often' } }, /./],
  ])('changes nothing for a file with %s', async (_name, change, reason) => {
    const { scheduler } = sidelink.ctx;
    const before = scheduler.getSnapshot().checkIntervalMs;
    const good = { version: 1, sources: [{ name: 'North', url: address('north') }], selfHostedSource: source('Mine'), schedulerConfig: { checkIntervalMs: before * 2 } };
    const answer = await importAll({ ...good, ...change });
    expect(answer.status).toBe(400);
    expect(answer.body.error).toMatch(reason);
    expect(mine()).toEqual([]);
    expect(sidelink.ctx.sources.getSelfHostedManifest()).toBeNull();
    expect(scheduler.getSnapshot().checkIntervalMs).toBe(before);
  });
});

describe('the page', () => {
  const IMPORT = 'POST /system/import-config';
  const PUT = 'PUT /sources/self-hosted';
  const GET = 'GET /sources/self-hosted';
  const nothing: SettingsImport = { sourcesImported: 0, added: [], existing: [], failed: [], ownSource: null, renewalSettings: false };
  const different: SettingsImport = { ...nothing, added: ['Trail apps'], ownSource: { state: 'different', inFile: { name: 'North', appCount: 1 }, here: { name: 'South', appCount: 3 }, version: '"1"' } };
  const file = async () => JSON.stringify({ version: 1, selfHostedSource: source('North') });
  let sideLink: ReturnType<typeof answerByHand>;
  const importing = async (answer: SettingsImport) => {
    const done = importSettings(file);
    await settle();
    await sideLink.of(IMPORT).at(-1)!.answer(answer);
    return done;
  };
  beforeEach(() => { endLogin(); sideLink = answerByHand(); });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('says what was added, what was there already and what failed', async () => {
    const { parts } = (await importing({ sourcesImported: 2, added: ['North', 'Trail apps'], existing: ['SideLink Official'], failed: [{ name: 'South', reason: 'The source could not be reached' }, { name: 'Odd', reason: 'This is not a web address' }], renewalSettings: true,
      ownSource: { state: 'added', inFile: { name: 'Mine', appCount: 1 }, here: { name: 'Mine', appCount: 1 }, version: '"1"' } }))!;
    expect(parts).toEqual([
      { label: 'Added', items: ['North', 'Trail apps'] }, { label: 'Already there', items: ['SideLink Official'] },
      { label: 'Not added', items: ['South: The source could not be reached', 'Odd: This is not a web address'], isProblem: true },
      { label: 'Your own source', items: ['Mine, added'] }, { label: 'Renewal settings', items: ['Now as in the file'] },
    ]);
    const html = await result({ parts });
    const shown = [...html.matchAll(/<dt[^>]*>(.*?)<\/dt><dd[^>]*>(.*?)<\/dd>/g)].map(([, label, items]) => ({ label, items: items.split(/<\/?p[^>]*>/).filter(Boolean) }));
    expect(shown).toEqual(parts.map(({ label, items }) => ({ label, items })));
    expect(html).toMatch(/^<div role="status">/);
  });

  it('asks before it replaces the own source, and only then does it', async () => {
    const { parts, question } = (await importing(different))!;
    expect(parts).toEqual([{ label: 'Added', items: ['Trail apps'] }]);
    expect(await result({ parts, question })).toMatch(/Here you have &quot;South&quot; with 3 apps\. The file has &quot;North&quot; with 1 app\. Yours stays unless you replace it\..*Replace mine/s);
    expect(sideLink.of(PUT)).toHaveLength(0);

    const replacing = replaceOwnSource(question!);
    expect(settingsImport.get().isReplacing).toBe(true);
    expect(sideLink.of(PUT)[0]).toMatchObject({ body: source('North'), headers: { 'If-Match': '"1"' } });
    await sideLink.of(PUT)[0].answer(source('North'), { version: '"2"' });
    await sideLink.of(GET)[0].answer(source('North'), { version: '"2"' });
    await replacing;
    expect(settingsImport.get()).toMatchObject({ question: null, isReplacing: false, parts: [{ label: 'Added' }, { label: 'Your own source', items: ['North, replaced the one that was here'] }] });
  });

  it('replaces nothing when somebody changed the own source while the question was open, and asks about that one', async () => {
    const { question } = (await importing(different))!;
    const replacing = replaceOwnSource(question!);
    await sideLink.of(PUT)[0].refuse(412, 'Your own source was changed somewhere else in the meantime, so this was not saved');
    await sideLink.of(GET)[0].answer(source('East', 4), { version: '"2"' });
    await replacing;
    const next = settingsImport.get();
    expect(await result(next)).toMatch(/so this was not saved\.<.*Here you have &quot;East&quot; with 4 apps\./s);
    void replaceOwnSource(next.question!);
    expect(sideLink.of(PUT)[1].headers['If-Match']).toBe('"2"');
  });

  it('goes on when Settings is left, and what came of it is there until the next import', async () => {
    const first = importSettings(file);
    await settle();
    // Nobody looks at it meanwhile. It is asked for when somebody comes back.
    expect(settingsImport.get()).toMatchObject({ isRunning: true, parts: [] });
    await sideLink.of(IMPORT)[0].answer({ ...nothing, failed: [{ name: 'South', reason: 'No answer' }] });
    const done = (await first)!;
    expect(importNote(done)).toEqual(['warning', expect.stringContaining('Not everything was imported')]);
    expect(settingsImport.get()).toMatchObject({ isRunning: false, parts: [{ label: 'Not added', items: ['South: No answer'] }] });
    void importSettings(file);
    expect(settingsImport.get()).toMatchObject({ isRunning: true, parts: [] });
  });

  it('tells nothing of an import to whoever signs in next', async () => {
    const old = importSettings(file);
    await settle();
    endLogin();
    const mine = importSettings(file);
    await settle();
    await sideLink.of(IMPORT)[0].answer(different);
    expect(await old).toBeNull();
    expect(settingsImport.get()).toMatchObject({ isRunning: true, parts: [], question: null });
    await sideLink.of(IMPORT)[1].answer({ ...nothing, added: ['Mine'] });
    await mine;
    expect(settingsImport.get()).toMatchObject({ isRunning: false, parts: [{ label: 'Added', items: ['Mine'] }] });
  });

  it('says so when the file is none of SideLink, when it has nothing in it, and when no answer came', async () => {
    expect((await importSettings(async () => 'hello'))!.parts).toEqual([{ label: 'Not imported', items: ['This file does not hold SideLink settings'], isProblem: true }]);
    expect(sideLink.asked).toHaveLength(0);
    expect((await importing(nothing))!.parts).toEqual([expect.objectContaining({ label: 'Nothing to import' })]);
    const lost = importSettings(file);
    await settle();
    await sideLink.of(IMPORT)[1].lose();
    // It may have arrived, so the page does not say that it did not.
    expect((await lost)!.parts).toEqual([{ label: 'Not known', items: [expect.stringMatching(/did not answer.*may have been imported all the same/)], isProblem: true }]);
    const refused = importSettings(file);
    await settle();
    await sideLink.of(IMPORT)[2].refuse(400, 'A source in this file is damaged. Nothing was imported.');
    expect((await refused)!.parts).toEqual([{ label: 'Not imported', items: ['A source in this file is damaged. Nothing was imported.'], isProblem: true }]);
  });
});

async function result(props: object): Promise<string> {
  vi.stubGlobal('window', { location: { hostname: 'localhost', origin: 'http://localhost:4010', search: '' } });
  // The type check that covers the tests knows no JSX, so it must not follow this.
  const page = '../src/client/src/pages/SettingsPage';
  const { ImportResult } = await import(page);
  return renderToStaticMarkup(createElement(ImportResult, props));
}
