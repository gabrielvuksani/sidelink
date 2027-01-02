// A reset deletes only after a typed yes or --force, and says what goes. It runs here in a made-up home with a made-up key store.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPTS = path.resolve(__dirname, '../scripts');
let root: string;
let home: string;
let source: string;
let keys: string;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-reset-')));
  [home, source] = ['home', 'source'].map((name) => path.join(root, name));
  keys = path.join(root, 'keys.log');
  for (const folder of [path.join(source, 'tmp/desktop/uploads'), path.join(home, '.config/sidelink'), path.join(home, 'mine')]) fs.mkdirSync(folder, { recursive: true });
  for (const file of [path.join(source, 'tmp/desktop/sidelink.sqlite'), path.join(home, '.config/sidelink/sidelink.sqlite'), path.join(home, 'mine/sidelink.sqlite')]) fs.writeFileSync(file, 'x');
  // Whatever asks for the keychain gets this one. And it can say that somebody sits at the keyboard.
  fs.writeFileSync(path.join(root, 'made-up.cjs'), `
    const Module = require('node:module');
    const load = Module._load;
    const note = (call) => async (...args) => { require('node:fs').appendFileSync(${JSON.stringify(keys)}, call + ' ' + args.join(' ') + '\\n'); return true; };
    Module._load = function (name, ...rest) { return name === 'keytar' ? { deletePassword: note('delete'), getPassword: note('get') } : load.call(this, name, ...rest); };
    if (process.env.SOMEBODY) for (const end of ['stdin', 'stdout']) Object.defineProperty(process[end], 'isTTY', { value: true });
  `);
});
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

const run = (script: string, { args = [], answer, piped = '', env = {} }: { args?: string[]; answer?: string; piped?: string; env?: Record<string, string> } = {}) => {
  const ended = spawnSync(process.execPath, ['--require', path.join(root, 'made-up.cjs'), path.join(SCRIPTS, script), ...args], {
    cwd: source, input: answer ?? piped, encoding: 'utf8',
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData'), ...(answer === undefined ? {} : { SOMEBODY: '1' }), ...env } as NodeJS.ProcessEnv,
  });
  return { code: ended.status, said: ended.stdout + ended.stderr };
};
const isThere = (...parts: string[]) => fs.existsSync(path.join(root, ...parts));

describe.each([
  ['reset-dev.cjs', ['source/tmp/desktop/sidelink.sqlite'], ['home/.config/sidelink/sidelink.sqlite', 'home/mine/sidelink.sqlite']],
  ['reset-fresh.cjs', ['source/tmp/desktop/sidelink.sqlite', 'home/.config/sidelink/sidelink.sqlite'], ['home/mine/sidelink.sqlite']],
])('%s', (script, goes, stays) => {
  const isUntouched = () => [...goes, ...stays].every((file) => isThere(file));

  it.each([
    ['nobody is at the keyboard', {}],
    ['a build computer runs it', { env: { CI: 'true' } }],
    ['a program types the yes', { piped: 'yes\n' }],
    ['the answer is no', { answer: 'no\n' }],
    ['the answer is only a letter', { answer: 'y\n' }],
    ['there is no answer', { answer: '' }],
  ])('deletes nothing when %s', (_, options) => {
    const { code, said } = run(script, options);
    expect(code).toBe(1);
    expect(said).toContain('nothing was deleted');
    expect(isUntouched()).toBe(true);
  });

  it.each([['a typed yes', { answer: 'yes\n' }], ['--force', { args: ['--force'] }]])('names what goes and deletes only that after %s', (_, options) => {
    const { code, said } = run(script, options);
    expect(code).toBe(0);
    const named = said.split('\n').filter((line) => line.startsWith('  ')).map((line) => path.relative(root, line.trim()).replaceAll(path.sep, '/'));
    expect(goes.filter((file) => !named.some((target) => file === target || file.startsWith(`${target}/`)))).toEqual([]);
    expect(stays.filter((file) => named.some((target) => file.startsWith(target)))).toEqual([]);
    expect(goes.filter((file) => isThere(file))).toEqual([]);
    expect(stays.filter((file) => !isThere(file))).toEqual([]);
    expect(isThere('source/tmp/desktop/uploads')).toBe(true);
  });

  it('never touches the key that other folders may need', () => {
    run(script, { args: ['--force'] });
    expect(fs.existsSync(keys)).toBe(false);
  });
});
