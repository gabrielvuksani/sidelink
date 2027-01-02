// The two resets for contributors. They delete only after a typed yes or --force, say what goes, and take only what is
// SideLink's. They run here in a made-up home with a made-up key store.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import BetterSqlite3 from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { holdDataFolder } from '../src/server/utils/only-one';
import { canLink } from './support/can-link';
import { keyMark, saveData } from './support/saved-data';

const { inTurn } = require('../npx/lib/turn.js');

const SCRIPT = path.resolve(__dirname, '../scripts/reset.cjs');
const USUAL = ({ darwin: 'home/Library/Application Support/sidelink', win32: 'home/AppData/sidelink' } as Record<string, string>)[process.platform] ?? 'home/.config/sidelink';
const NUMBERS = ['0', '1', '2'].map((digit) => `${digit.repeat(8)}-aaaa-bbbb-cccc-${digit.repeat(12)}`);
let root: string;
let home: string;
let source: string;
let asked: string;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-reset-')));
  [home, source] = ['home', 'source'].map((name) => path.join(root, name));
  asked = path.join(root, 'asked.txt');
  for (const folder of ['source/tmp/desktop', USUAL, 'home/mine']) saveData(path.join(root, folder), { app: 'an app' });
  // Whatever asks the key store gets this answer instead: the last entry does not go. And it can say that somebody sits at the keyboard.
  fs.writeFileSync(path.join(root, 'made-up.cjs'), `
    require('node:child_process').execFile = (program, words, options, done) => {
      const entry = words.join(' ').match(/master-key[\\da-f-]*/)?.[0];
      // Only whether it runs.
      if (!entry) return done(null);
      require('node:fs').appendFileSync(${JSON.stringify(asked)}, entry + '\\n');
      done(entry.includes('2222') ? Object.assign(new Error('no'), { code: 1 }) : null);
    };
    // Something else gets the folder while the question is open.
    const readline = require('node:readline');
    const { createInterface } = readline;
    if (process.env.MEANWHILE) readline.createInterface = (...words) => { require('node:fs').writeFileSync(process.env.MEANWHILE, 'a letter'); return createInterface(...words); };
    if (process.env.SOMEBODY) for (const end of ['stdin', 'stdout']) Object.defineProperty(process[end], 'isTTY', { value: true });
  `);
});
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

const run = (words: string[], { answer, piped = '', env = {} }: { answer?: string; piped?: string; env?: Record<string, string> } = {}) => {
  const ended = spawnSync(process.execPath, ['--require', path.join(root, 'made-up.cjs'), SCRIPT, ...words], {
    cwd: source, input: answer ?? piped, encoding: 'utf8',
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData'), ...(answer === undefined ? {} : { SOMEBODY: '1' }), ...env } as NodeJS.ProcessEnv,
  });
  return { code: ended.status, said: ended.stdout + ended.stderr };
};
const isThere = (...parts: string[]) => fs.existsSync(path.join(root, ...parts));
const mark = (folder: string, text: string) => fs.writeFileSync(path.join(root, folder, '.master-key.fp'), text);

describe.each([
  ['npm run reset', [], ['source/tmp/desktop'], [USUAL, 'home/mine']],
  ['npm run reset:fresh', ['--fresh'], ['source/tmp/desktop', USUAL], ['home/mine']],
] as Array<[string, string[], string[], string[]]>)('%s', (_command, words, goes, stays) => {
  const isUntouched = () => [...goes, ...stays].every((folder) => isThere(folder, 'sidelink.sqlite') && isThere(folder, 'uploads', 'app'));

  it.each([
    ['nobody is at the keyboard', {}],
    ['a build computer runs it', { env: { CI: 'true' } }],
    ['a program types the yes', { piped: 'yes\n' }],
    ['the answer is no', { answer: 'no\n' }],
    ['the answer is only a letter', { answer: 'y\n' }],
    ['there is no answer', { answer: '' }],
  ])('deletes nothing when %s', (_, options) => {
    const { code, said } = run([...words], options);
    expect(code).toBe(1);
    expect(said).toContain('nothing was deleted');
    expect(isUntouched()).toBe(true);
  });

  it.each([['a typed yes', { answer: 'yes\n' }, []], ['--force', {}, ['--force']]])('names what goes and deletes only that after %s', (_, options, more) => {
    const { code, said } = run([...words, ...more], options);
    expect([code, said]).toEqual([0, expect.any(String)]);
    const named = said.split('\n').filter((line) => line.startsWith('  ')).map((line) => path.relative(root, line.trim()).replaceAll(path.sep, '/'));
    expect(named.sort()).toEqual([...goes].sort());
    for (const folder of goes) expect(isThere(folder), folder).toBe(false);
    for (const folder of stays) expect(isThere(folder, 'sidelink.sqlite') && isThere(folder, 'uploads', 'app'), folder).toBe(true);
    // Nobody asked the key store: these folders have no key of their own, and another one may need the shared one.
    expect(fs.existsSync(asked)).toBe(false);
  });

  it('leaves a folder alone where SideLink runs', () => {
    const running = holdDataFolder(path.join(root, goes[0]), { version: '0.9.0', startedBy: 'web' });
    expect(run([...words, '--force'])).toMatchObject({ code: 1, said: expect.stringContaining('SideLink runs there. Quit it first') });
    expect(isThere(goes[0], 'sidelink.sqlite') && isThere(goes[0], 'uploads', 'app')).toBe(true);
    running.release();
    expect(run([...words, '--force']).code).toBe(0);
    expect(isThere(goes[0])).toBe(false);
  });

  it('waits for nobody who changes something there right now, and changes nothing beside them', async () => {
    await inTurn(path.join(root, goes[0]), () => {
      expect(run([...words, '--force'])).toMatchObject({ code: 1, said: expect.stringContaining('Another window is changing SideLink right now') });
    });
    expect(isUntouched()).toBe(true);
  });

  it('looks again after the yes, and writes nothing into a folder that is not SideLink\'s any more', () => {
    const file = path.join(root, goes[0], 'sidelink.sqlite');
    expect(run([...words], { answer: 'yes\n', env: { MEANWHILE: file } })).toMatchObject({ code: 1, said: expect.stringContaining('because nothing in there shows any more that it is from SideLink') });
    expect([fs.readFileSync(file, 'utf8'), fs.readdirSync(path.join(root, goes[0])).sort()]).toEqual(['a letter', ['sidelink.sqlite', 'uploads']]);
  });

  it.skipIf(!canLink).each(['sidelink.sqlite-shm', 'sidelink.sqlite.deleted'])('deletes nothing, writes nothing through it and does not even open the database, where a link has a name that SideLink needs: %s', (name) => {
    // As SideLink keeps it. Only then SQLite uses that name.
    const database = new BetterSqlite3(path.join(root, goes[0], 'sidelink.sqlite'));
    database.pragma('journal_mode = WAL');
    database.close();
    fs.writeFileSync(path.join(root, 'letter.txt'), 'a letter');
    fs.symlinkSync(path.join(root, 'letter.txt'), path.join(root, goes[0], name));
    const before = fs.readdirSync(path.join(root, goes[0]));
    expect(run([...words, '--force'])).toMatchObject({ code: 1, said: expect.stringContaining(`${name} is not from SideLink`) });
    // To open it leaves files beside it.
    expect(fs.readdirSync(path.join(root, goes[0])).filter((one) => one !== 'running.lock')).toEqual(before);
    expect([fs.readFileSync(path.join(root, 'letter.txt'), 'utf8'), isThere(goes[0], 'sidelink.sqlite'), isThere(goes[0], 'uploads', 'app')]).toEqual(['a letter', true, true]);
  });

  it('leaves what is not from SideLink, and a folder that nothing shows to be SideLink\'s', () => {
    fs.writeFileSync(path.join(root, goes[0], 'uploads', 'family.jpg'), 'a photo');
    const { code, said } = run([...words, '--force']);
    expect([code, said]).toEqual([0, expect.stringMatching(/These are still in .*: uploads\nThey are not from SideLink, or it cannot tell\./)]);
    expect(fs.readdirSync(path.join(root, goes[0], 'uploads'))).toEqual(['family.jpg']);
    fs.writeFileSync(path.join(root, goes[0], 'sidelink.sqlite'), 'a letter');
    expect(run([...words, '--force'])).toMatchObject({ code: 0, said: expect.stringMatching(/shows that it is from SideLink, so it stays[^]*there is nothing to delete/) });
    expect(fs.readdirSync(path.join(root, goes[0])).sort()).toEqual(['sidelink.sqlite', 'uploads']);
  });
});

it('a reset takes the key that only a folder has, and asks for no other', () => {
  const dev = 'source/tmp/desktop';
  for (const folder of [dev, USUAL]) mark(folder, keyMark(` ${NUMBERS[0]}`));
  expect(run(['--fresh', '--force'])).toMatchObject({ code: 0, said: expect.not.stringContaining('key store') });
  expect(fs.readFileSync(asked, 'utf8').trim().split('\n')).toEqual(Array(2).fill(`master-key-${NUMBERS[0]}`));
  fs.rmSync(asked);
  // Not in the key store, and the one that older folders share.
  for (const [more, says] of [[' none', false], ['', true]] as const) {
    saveData(path.join(root, dev));
    mark(dev, keyMark(more));
    expect(run(['--force']).said.includes('All SideLink folders from before 0.9.0 share it')).toBe(says);
  }
  expect(fs.existsSync(asked)).toBe(false);
});

// From here, a key store that is not there and one that refuses look the same: the last number gets a no.
it.each([['is missing or refuses', NUMBERS[2]!], ['came later', NUMBERS[0]!]])('nobody hears of a key that nothing was locked with, when the key store %s', (_which, number) => {
  for (const folder of ['source/tmp/desktop', USUAL]) mark(folder, keyMark(` none ${number}`));
  const { code, said } = run(['--fresh', '--force']);
  expect([code, said]).toEqual([0, expect.not.stringMatching(/key store|The key to/)]);
  expect(fs.readFileSync(asked, 'utf8')).toBe(`master-key-${number}\n`.repeat(2));
  for (const folder of ['source/tmp/desktop', USUAL]) expect(isThere(folder), folder).toBe(false);
});

it('a key that stays is noted in its folder, so the next reset tries again', () => {
  const dev = 'source/tmp/desktop';
  const note = () => fs.readFileSync(path.join(root, dev, '.master-key.fp'), 'utf8');
  mark(dev, keyMark(` ${NUMBERS[2]}`));
  const switchedOff = run(['--force'], { env: { SIDELINK_DISABLE_KEYCHAIN: '1' } });
  expect(switchedOff).toMatchObject({ code: 0, said: expect.stringMatching(new RegExp(`because a setting tells SideLink to leave the key store alone[^]*master-key-${NUMBERS[2]}`)) });
  expect([fs.existsSync(asked), fs.readdirSync(path.join(root, dev)), note()]).toEqual([false, ['.master-key.fp'], `old ${NUMBERS[2]}`]);
  for (let round = 1; round <= 2; round += 1) {
    expect(run(['--force'])).toMatchObject({ code: 1, said: expect.stringContaining("The key to the deleted data is still in your computer's key store") });
    expect(fs.readFileSync(asked, 'utf8').trim().split('\n')).toHaveLength(round);
    expect(note()).toBe(`old ${NUMBERS[2]}`);
  }
});
