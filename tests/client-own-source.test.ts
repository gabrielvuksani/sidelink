// What somebody types into their own source is never erased by reading it again or by saving it, and a save never
// erases what somebody else saved. These use the real list and the real calls, answered by hand.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { shown, wasChangedElsewhere } from '../src/client/src/lib/draft';
import { lists } from '../src/client/src/lib/lists';
import { endLogin } from '../src/client/src/lib/login';
import { NO_APP, parseManifestText, textOf, withApp } from '../src/client/src/lib/own-source';
import { lookAtOwn, ownEdits, reloadOwn, saveOwn, savedFields, savedText, typeApp, typeFields, typeText } from '../src/client/src/lib/own-source-edits';
import { readSourceManifest } from '../src/server/services/source-manifest';
import type { SourceManifest } from '../src/shared/types';
import { answerByHand } from './support/by-hand';

const SAVED: SourceManifest = { name: 'SideLink Self Hosted', sourceURL: '/api/sources/self-hosted', apps: [] };
const MINE: SourceManifest = { ...SAVED, name: 'Trail Apps' };
const OTHER: SourceManifest = { ...SAVED, subtitle: 'From the other window' };
const GET = 'GET /sources/self-hosted';
const PUT = 'PUT /sources/self-hosted';

describe('your own source', () => {
  let sideLink: ReturnType<typeof answerByHand>;
  const reads = () => sideLink.of(GET);
  const saves = () => sideLink.of(PUT);
  const here = () => { const now = lists.ownSource.get(); if (now.state !== 'loaded') throw new Error(now.state); return now.value; };
  const text = () => shown(savedText(here()), ownEdits.get().text).text;
  const fields = () => shown(savedFields(here()), ownEdits.get().fields);
  const isConflict = () => wasChangedElsewhere(savedText(here()), ownEdits.get().text);
  /** As the button does it. */
  const save = () => saveOwn(ownEdits.get().text.base ?? here().version);
  const look = async (source: SourceManifest, version: string) => {
    const reading = lists.ownSource.read();
    await reads().at(-1)!.answer(source, { version });
    await reading;
    lookAtOwn();
  };

  beforeEach(async () => { endLogin(); sideLink = answerByHand(); await look(SAVED, '"1"'); });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('follows what SideLink has while nothing is typed', async () => {
    await look(OTHER, '"2"');
    expect(text()).toBe(textOf(OTHER));
    expect(fields().subtitle).toBe('From the other window');
    expect(isConflict()).toBe(false);
  });

  it('keeps what was typed in the fields alone', async () => {
    typeFields({ name: 'Trail Apps' });
    await look(OTHER, '"2"');
    expect(fields()).toMatchObject({ name: 'Trail Apps', subtitle: 'From the other window' });
    // The fields are not saved by themselves, and the JSON is the new one. So nothing stands against it.
    expect(isConflict()).toBe(false);
  });

  it('keeps what was typed in the JSON, also when it is no JSON yet, and says that there is another one', async () => {
    typeText('{ "name": "Trail');
    expect(isConflict()).toBe(false);
    await look(OTHER, '"2"');
    expect(text()).toBe('{ "name": "Trail');
    expect(isConflict()).toBe(true);
    expect(await save()).toMatchObject({ ok: false, cause: { message: expect.stringContaining('not valid JSON') } });
    expect(saves()).toHaveLength(0);
  });

  it('has nothing to save when the old words are typed back, or when somebody else saved the same', async () => {
    typeText('x');
    typeFields({ name: 'Trail Apps' });
    typeText(textOf(SAVED));
    typeFields({ name: SAVED.name });
    expect(ownEdits.get()).toMatchObject({ text: { changes: {} }, fields: { changes: {} } });
    typeText(textOf(MINE));
    await look(MINE, '"2"');
    expect(ownEdits.get().text.changes).toEqual({});
  });

  it('says which version a save replaces, and keeps everything when another one is there', async () => {
    // Two windows were open. This one has not heard of the other one's save.
    typeText(textOf(MINE));
    const saving = save();
    expect(saves()[0]).toMatchObject({ body: MINE, headers: { 'If-Match': '"1"' } });
    await saves()[0].refuse(412, 'Your own source was changed somewhere else');
    await reads()[1].answer(OTHER, { version: '"2"' });
    expect(await saving).toMatchObject({ ok: false, cause: { status: 412 } });
    expect(text()).toBe(textOf(MINE));
    expect(isConflict()).toBe(true);

    // The question is about version 2. While it is open, somebody saves a third one.
    const replacing = saveOwn(here().version);
    expect(saves()[1].headers['If-Match']).toBe('"2"');
    await saves()[1].refuse(412, 'Your own source was changed somewhere else');
    await reads()[2].answer({ ...OTHER, name: 'Third' }, { version: '"3"' });
    expect(await replacing).toMatchObject({ ok: false });
    expect(text()).toBe(textOf(MINE));
    expect(here().source.name).toBe('Third');
    expect(isConflict()).toBe(true);

    const again = saveOwn(here().version);
    await saves()[2].answer(MINE, { version: '"4"' });
    await reads()[3].answer(MINE, { version: '"4"' });
    expect(await again).toEqual({ ok: true, value: { isChangedSince: false } });
    expect(isConflict()).toBe(false);
  });

  it('keeps what was typed while it was being saved, also when that is what stood there before', async () => {
    typeText(textOf(MINE));
    const saving = save();
    typeText(textOf(SAVED));
    typeFields({ name: 'Third name' });
    typeFields({ name: SAVED.name });
    await saves()[0].answer(MINE, { version: '"2"' });
    await reads()[1].answer(MINE, { version: '"2"' });
    await saving;
    expect(text()).toBe(textOf(SAVED));
    expect(fields().name).toBe(SAVED.name);
    // It stands on top of what was just saved here, and against nobody else.
    expect(isConflict()).toBe(false);
    expect(ownEdits.get().text.base).toBe('"2"');
  });

  it('keeps fields that are not in the JSON when only the JSON is saved', async () => {
    typeText(textOf(MINE));
    typeFields({ name: 'Trail Apps', subtitle: 'Walks' });
    const saving = save();
    await saves()[0].answer(MINE, { version: '"2"' });
    await reads()[1].answer(MINE, { version: '"2"' });
    await saving;
    expect(ownEdits.get()).toMatchObject({ text: { changes: {} }, fields: { changes: { subtitle: 'Walks' } }, doing: null });
  });

  it('does not put what was saved over what somebody else saved after it', async () => {
    typeText(textOf(MINE));
    const saving = save();
    await saves()[0].answer(MINE, { version: '"2"' });
    await reads()[1].answer(OTHER, { version: '"3"' });
    expect(await saving).toEqual({ ok: true, value: { isChangedSince: true } });
    expect(text()).toBe(textOf(OTHER));
  });

  it('shows what was saved when the look after it gets no answer', async () => {
    typeText(textOf(MINE));
    const saving = save();
    await saves()[0].answer(MINE, { version: '"2"' });
    await reads()[1].lose();
    await saving;
    expect(text()).toBe(textOf(MINE));
    expect(lists.ownSource.get()).toMatchObject({ problem: expect.any(String), value: { version: '"2"' } });
  });

  it('keeps what is typed while it is loaded again, and drops only what stood there before', async () => {
    typeText(textOf(MINE));
    typeFields({ subtitle: 'Walks' });
    const reloading = reloadOwn();
    typeFields({ name: 'Typed meanwhile' });
    await reads()[1].answer(OTHER, { version: '"2"' });
    await reloading;
    expect(text()).toBe(textOf(OTHER));
    expect(fields()).toMatchObject({ name: 'Typed meanwhile', subtitle: 'From the other window' });

    const again = reloadOwn();
    typeText(`${textOf(OTHER)} `);
    await reads()[2].lose();
    await again;
    expect(text()).toBe(`${textOf(OTHER)} `);
    expect(fields().name).toBe('Typed meanwhile');
  });

  it('is still there after looking something up on another page, and gone for whoever signs in next', async () => {
    const leave = lists.ownSource.subscribe(() => {});
    typeText(textOf(MINE));
    typeApp({ name: 'Notes' });
    leave();
    await look(SAVED, '"1"');
    expect(text()).toBe(textOf(MINE));
    const saving = save();
    endLogin();
    await saves()[0].answer(MINE, { version: '"2"' });
    await reads().at(-1)!.answer(MINE, { version: '"2"' });
    expect(await saving).toBeNull();
    expect(ownEdits.get()).toMatchObject({ text: { changes: {} }, app: NO_APP, doing: null });
    expect(lists.ownSource.get()).toEqual({ state: 'loading' });
  });
});

describe('a mistake in the JSON', () => {
  const app = { name: 'Maps', bundleIdentifier: 'a.b.c' };
  const link = 'https://example.com/maps.ipa';
  const parse = (change: object) => parseManifestText(JSON.stringify({ name: 'Trail Apps', apps: [{ ...app, ...change }] }));

  it.each([
    ['a version that is nothing', { versions: [null] }],
    ['a version that is nothing beside a link', { versions: [null], downloadURL: link }],
    ['one of several versions that is nothing', { versions: [{ version: '1.0', downloadURL: link }, null] }],
    ['a version without a number', { versions: [{ downloadURL: link }] }],
    ['a version without a link', { versions: [{ version: '1.0' }], downloadURL: link }],
    ['versions that are no list', { versions: 'none', downloadURL: link }],
    ['a number that is no text', { version: 2.4, downloadURL: link }],
    ['no version and no link', {}],
  ])('is %s', (_name, change) => {
    expect(parse(change)).toBeNull();
    // The server says the same, so neither takes what the other refuses.
    expect(() => readSourceManifest({ name: 'Trail Apps', apps: [{ ...app, ...change }] })).toThrow();
  });

  it.each([
    ['only a link, as older sources have it', { downloadURL: link }],
    ['a list of versions', { versions: [{ version: '1.0', downloadURL: link }] }],
    ['no list and a link', { versions: null, downloadURL: link }],
  ])('is not %s', (_name, change) => {
    expect(parse(change)?.apps).toHaveLength(1);
    expect(() => readSourceManifest({ name: 'Trail Apps', apps: [{ ...app, ...change }] })).not.toThrow();
  });
});

describe('an app put into your own source', () => {
  const trail = {
    name: 'Trail', bundleIdentifier: 'com.example.trail', subtitle: 'Walks', tintColor: '#123456', version: '1.9', versionDate: '2026-01-01', size: 5,
    downloadURL: 'https://example.com/19.ipa',
    versions: [{ version: '1.9', downloadURL: 'https://example.com/19.ipa', date: '2026-01-01' }, { version: '1.8', downloadURL: 'https://example.com/18.ipa' }],
  };
  const other = { name: 'Other', bundleIdentifier: 'com.example.other', downloadURL: 'https://example.com/other.ipa' };
  const source: SourceManifest = { ...SAVED, apps: [trail, other] };
  const put = (change: object) => withApp(source, { ...NO_APP, name: 'Trail', bundleIdentifier: 'com.example.trail', downloadURL: 'https://example.com/new.ipa', ...change });

  it('keeps its other texts and versions, and every other app', () => {
    const { apps } = put({ version: '1.10' });
    expect(apps[0]).toMatchObject({ subtitle: 'Walks', tintColor: '#123456', version: '1.10', downloadURL: 'https://example.com/new.ipa' });
    expect(apps[0].versions).toEqual([{ version: '1.10', downloadURL: 'https://example.com/new.ipa' }, ...trail.versions]);
    expect(apps[1]).toBe(other);
  });

  it('says nothing about a new version that was only true of the one before', () => {
    expect(put({ version: '1.10' }).apps[0]).not.toHaveProperty('size');
    expect(put({ version: '1.10' }).apps[0]).not.toHaveProperty('versionDate');
  });

  it('changes the newest version when none is typed', () => {
    const { apps } = put({});
    expect(apps[0].versions).toEqual([{ ...trail.versions[0], downloadURL: 'https://example.com/new.ipa' }, trail.versions[1]]);
    expect(apps[0]).toMatchObject({ version: '1.9', downloadURL: 'https://example.com/new.ipa', size: 5 });
  });

  it('does not offer an older version as the newest', () => {
    const { apps } = put({ version: '1.2' });
    expect(apps[0].versions?.map(({ version }) => version)).toEqual(['1.9', '1.8', '1.2']);
    expect(apps[0]).toMatchObject({ version: '1.9', downloadURL: trail.downloadURL });
  });

  it('is added when it is new, without the fields that were left empty', () => {
    const { apps } = withApp(source, { ...NO_APP, name: ' Notes ', bundleIdentifier: 'com.example.notes', downloadURL: 'https://example.com/notes.ipa' });
    expect(apps).toHaveLength(3);
    expect(apps[2]).toEqual({
      name: 'Notes', bundleIdentifier: 'com.example.notes', version: '1.0.0', downloadURL: 'https://example.com/notes.ipa',
      versions: [{ version: '1.0.0', downloadURL: 'https://example.com/notes.ipa' }],
    });
  });
});
