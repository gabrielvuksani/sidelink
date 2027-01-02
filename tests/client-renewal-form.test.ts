// The settings on the computer's page: automatic renewal, while a phone can change it too, the webhook, and the reset of the desktop app.
import { createElement, type FunctionComponent } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { shown, wasChangedElsewhere } from '../src/client/src/lib/draft';
import { lists } from '../src/client/src/lib/lists';
import { endLogin } from '../src/client/src/lib/login';
import { RenewalForm, savedRenewal } from '../src/client/src/lib/renewal-form';
import { answerByHand } from './support/by-hand';

const MINUTE = 60_000;
const on = { enabled: true, checkIntervalMs: 30 * MINUTE, lastCheckAt: null };
const off = { ...on, enabled: false };
const GET = 'GET /system/scheduler';
const POST = 'POST /system/scheduler';

describe('the renewal settings on the page', () => {
  let sideLink: ReturnType<typeof answerByHand>;
  let form: RenewalForm;
  const saved = () => { const now = lists.renewalSettings.get(); if (now.state !== 'loaded') throw new Error(now.state); return savedRenewal(now.value); };
  const seen = () => ({ ...shown(saved(), form.draft.get()), isConflict: wasChangedElsewhere(saved(), form.draft.get()) });
  /** What a phone or another page changes comes by itself. */
  const event = (settings: object) => { lists.renewalSettings.arrived(settings as never); form.look(); };

  beforeEach(() => { endLogin(); sideLink = answerByHand(); form = new RenewalForm(); event(on); });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('follow a change made on a phone', () => {
    event(off);
    expect(seen()).toEqual({ enabled: false, checkIntervalMs: 30 * MINUTE, isConflict: false });
  });

  it('keep what is not saved yet, say that something else changed, and send only what was changed here', () => {
    form.change({ checkIntervalMs: 45 * MINUTE });
    event(off);
    expect(seen()).toEqual({ enabled: false, checkIntervalMs: 45 * MINUTE, isConflict: true });
    void form.save();
    expect(sideLink.of(POST)[0].body).toEqual({ checkIntervalMs: 45 * MINUTE });
  });

  it('say nothing when only the time of the last check is new', () => {
    form.change({ enabled: false });
    event({ ...on, lastCheckAt: '2026-01-01T00:00:00.000Z' });
    expect(seen()).toEqual({ enabled: false, checkIntervalMs: 30 * MINUTE, isConflict: false });
  });

  it('have nothing left to save when the phone chose the same, or when it was taken back', () => {
    form.change({ enabled: false });
    event(off);
    expect(form.draft.get().changes).toEqual({});
    form.change({ enabled: true });
    form.change({ enabled: false });
    expect(form.draft.get().changes).toEqual({});
  });

  it.each([
    ['off', on, off],
    ['on', off, on],
  ])('stay as somebody else set them after they were saved here as %s', async (_name, before, mine) => {
    event(before);
    form.change({ enabled: mine.enabled });
    const saving = form.save();
    // SideLink has saved it and says so. Then a phone sets the opposite, and only then the answer to the save arrives.
    event(mine);
    event(before);
    await sideLink.of(POST)[0].answer(mine);
    await sideLink.of(GET)[0].answer(before);
    expect(await saving).toEqual({ ok: true, value: { isChangedSince: true } });
    expect(seen()).toMatchObject({ enabled: before.enabled, isConflict: false });
  });

  it('keep a switch that is turned back while it is being saved', async () => {
    form.change({ enabled: false });
    const saving = form.save();
    form.change({ enabled: true });
    event(off);
    await sideLink.of(POST)[0].answer(off);
    await sideLink.of(GET)[0].answer(off);
    expect(await saving).toEqual({ ok: true, value: { isChangedSince: false } });
    expect(seen()).toMatchObject({ enabled: true, isConflict: false });
    expect(form.draft.get().changes).toEqual({ enabled: true });
  });

  it('show what was saved when events and the look after it do not come', async () => {
    form.change({ enabled: false });
    const saving = form.save();
    await sideLink.of(POST)[0].answer(off);
    await sideLink.of(GET)[0].lose();
    await saving;
    expect(seen().enabled).toBe(false);
    expect(form.draft.get().changes).toEqual({});
  });

  it('keep the change when it was not saved', async () => {
    form.change({ enabled: false });
    const saving = form.save();
    await sideLink.of(POST)[0].refuse(500, 'Busy');
    await sideLink.of(GET)[0].answer(on);
    expect(await saving).toMatchObject({ ok: false });
    expect(seen()).toMatchObject({ enabled: false, isConflict: false });
  });
});

// The type check that covers the tests knows no JSX, so it must not follow these.
const paths = ['../src/client/src/pages/SettingsPage'];
const inBrowser = () => { vi.stubGlobal('window', { location: { hostname: 'localhost', origin: 'http://localhost:4010' } }); };
afterEach(() => { vi.unstubAllGlobals(); });

describe('the panel for the webhook', () => {
  const panel = async (props: object) => {
    inBrowser();
    const { WebhookPanel } = await import(paths[0]) as { WebhookPanel: FunctionComponent<Record<string, unknown>> };
    return renderToStaticMarkup(createElement(WebhookPanel, { saved: null, problem: null, onRetry: async () => {}, ...props }));
  };

  it.each([
    ['it is loading', {}, /Webhook<.*Loading/s],
    ['it did not come', { problem: 'SideLink did not answer' }, /Webhook<.*role="alert".*The saved address did not load\. SideLink did not answer\..*Try again/s],
  ])('has no field and no Save while %s, so nobody can remove an address they have not seen', async (_name, props, words) => {
    const html = await panel(props);
    expect(html).toMatch(words);
    expect(html).not.toMatch(/<input|>Save<|>Clear</);
  });

  it('has both once the address is there, also when there is none yet', async () => {
    expect(await panel({ saved: 'https://example.com/hook' })).toMatch(/<input[^>]*value="https:\/\/example\.com\/hook".*>Save<.*>Clear</s);
    const none = await panel({ saved: '' });
    expect(none).toMatch(/<input[^>]*value="".*>Save</s);
    expect(none).not.toMatch(/>Clear</);
  });
});

describe('the panel for a reset', () => {
  const scope = { dataDir: '/data/sidelink', uploadDir: null, key: 'own' };
  const panel = async (props: object) => {
    inBrowser();
    const { ResetPanel } = await import(paths[0]) as { ResetPanel: FunctionComponent<Record<string, unknown>> };
    return renderToStaticMarkup(createElement(ResetPanel, { scope: null, problem: null, onRetry: async () => {}, ...props }));
  };

  it('has no button until the app has said what goes, and can ask again', async () => {
    const waits = await panel({});
    expect(waits).toMatch(/Reset SideLink<.*Loading/s);
    const failed = await panel({ problem: 'The app did not answer.' });
    expect(failed).toMatch(/role="alert".*The list of what goes did not load\. The app did not answer\..*Try again/s);
    for (const html of [waits, failed]) expect(html).not.toMatch(/sl-btn-danger|Deleted/);
  });

  it('says which folder goes, and that the key does only when it is one of its own', async () => {
    expect(await panel({ scope })).toMatch(/Passwords and keys.*\/data\/sidelink.*sl-btn-danger/s);
    const older = await panel({ scope: { dataDir: '/data/sidelink', uploadDir: '/apps', key: 'shared' } });
    expect(older).toMatch(/>Passwords<.*The app files in \/apps stay.*The key in the key store of your computer stays/s);
  });
});

describe('the panel for automatic renewal', () => {
  it('is there before its settings are', async () => {
    inBrowser();
    const { default: SettingsPage } = await import(paths[0]) as { default: FunctionComponent };
    expect(renderToStaticMarkup(createElement(MemoryRouter, null, createElement(SettingsPage)))).toMatch(/Automatic renewal<.*Loading/s);
  });
});
