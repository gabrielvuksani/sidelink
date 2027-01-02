// What Sources says when it shows no apps, drawn without a browser.
import { createElement, type FunctionComponent } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { lists } from '../src/client/src/lib/lists';

// The type check that covers the tests knows no JSX, so it must not follow these.
const paths = ['../src/client/src/pages/SourcesPage', '../src/client/src/components/Toast', '../src/client/src/components/ConfirmModal'];
beforeEach(() => { vi.stubGlobal('window', { location: { hostname: 'localhost', origin: 'http://localhost:4010' } }); });
afterEach(() => { vi.unstubAllGlobals(); });

const source = (change: object) => ({ id: 'own', name: 'SideLink Official', url: 'https://example.com/source.json', enabled: true, isBuiltIn: true, appCount: 0, lastFetchedAt: null, ...change });
const draw = async (sources: object[]) => {
  const [{ default: Page }, { ToastProvider }, { ConfirmProvider }] = await Promise.all(paths.map((path) => import(path)));
  lists.sources.arrived(sources as never);
  lists.sourceApps.arrived([]);
  return renderToStaticMarkup([ToastProvider, ConfirmProvider].reduce((inside, Around) => createElement(Around as FunctionComponent<any>, null, inside), createElement(MemoryRouter, null, createElement(Page))));
};

it.each([
  ['a source that is there but was never loaded', [source({})], 'Not loaded yet', 'press Refresh'],
  ['a source that was loaded and is empty', [source({ lastFetchedAt: '2026-07-20T12:00:00.000Z' })], 'No apps here', 'Add a source'],
  ['one that is switched off', [source({ enabled: false })], 'No apps here', 'Add a source'],
  ['none', [], 'No apps here', 'Add a source'],
])('names the next step that helps with %s', async (_, sources, title, step) => {
  const html = await draw(sources);
  expect(html).toContain(title);
  expect(html).toContain(step);
});
