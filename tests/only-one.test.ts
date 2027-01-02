// The desktop app and npx sidelink share a data folder, so only one of them may run on it.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { holdDataFolder, RunsAlreadyError, runningId } from '../src/server/utils/only-one';
import { FolderError } from '../src/shared/folder';
import { saveData } from './support/saved-data';

let root: string;
let data: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-only-one-'));
  data = path.join(root, 'data');
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
const hold = () => holdDataFolder(data, { version: '0.9.0', startedBy: 'npx' });
const note = () => JSON.parse(fs.readFileSync(path.join(data, 'running.json'), 'utf8'));

it('lets nobody else on the folder, and says where the page is', () => {
  const first = hold();
  expect(hold).toThrow(RunsAlreadyError);
  first.announce('http://localhost:4010');
  expect(hold).toThrow('SideLink already runs on this computer: http://localhost:4010');
  first.release();
  hold().release();
});

it('is free again after a crash, and takes nothing over from it', async () => {
  const crashing = spawn(process.execPath, ['--import', 'tsx', '-e', `
    const hold = require('./src/server/utils/only-one').holdDataFolder(${JSON.stringify(data)}, { version: '0.9.0', startedBy: 'npx' });
    hold.announce('http://localhost:4010');
    console.log('holds'); setInterval(() => {}, 1000);`], { cwd: path.resolve(__dirname, '..'), stdio: ['ignore', 'pipe', 'inherit'] });
  await once(crashing.stdout, 'data');
  expect(hold).toThrow(RunsAlreadyError);
  crashing.kill('SIGKILL');
  await once(crashing, 'exit');
  const next = hold();
  const { dev, ino } = fs.statSync(path.join(data, 'running.lock'), { bigint: true });
  expect(note()).toEqual({ id: runningId(), lock: `${dev}:${ino}`, url: null, version: '0.9.0', startedBy: 'npx' });
  next.release();
});

it('stops when somebody asks for it, and only once', async () => {
  const holding = hold();
  const stop = vi.fn();
  holding.onStopRequest(stop);
  // For the one before, which had ended already.
  fs.writeFileSync(path.join(data, 'running.stop'), 'stop SideLink another number');
  await new Promise((resolve) => setTimeout(resolve, 700));
  expect(stop).not.toHaveBeenCalled();
  fs.writeFileSync(path.join(data, 'running.stop'), `stop SideLink ${note().id}`);
  await vi.waitFor(() => expect(stop).toHaveBeenCalledTimes(1), 5_000);
  await new Promise((resolve) => setTimeout(resolve, 700));
  expect(stop).toHaveBeenCalledTimes(1);
  holding.release();
  expect(fs.existsSync(path.join(data, 'running.stop'))).toBe(false);
});

it('leaves its lock file where it is, also after a start that failed', () => {
  hold().release();
  expect(fs.readdirSync(data)).toEqual(['running.lock']);
  const file = fs.statSync(path.join(data, 'running.lock')).ino;
  hold().release();
  expect(fs.statSync(path.join(data, 'running.lock')).ino).toBe(file);
});

/** SideLink in a process of its own. Says what happened, and ends when it is told to. */
function another(before = '', tries = false) {
  const child = spawn(process.execPath, ['--import', 'tsx', '-e', `
    const fs = require('node:fs');
    const { holdDataFolder, RunsAlreadyError } = require('./src/server/utils/only-one');
    const say = (text) => fs.writeSync(1, text + '\\n');
    ${before}
    (async () => {
      for (;;) {
        try {
          const hold = holdDataFolder(${JSON.stringify(data)}, { version: '0.9.0', startedBy: 'npx' });
          say('holds');
          process.stdin.once('data', () => { hold.release(); process.exit(); });
          return;
        } catch (error) {
          if (!(error instanceof RunsAlreadyError)) { say(String(error)); process.exit(1); }
          if (!${tries}) { say('refused'); process.exit(); }
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      }
    })();`], { cwd: path.resolve(__dirname, '..'), stdio: ['pipe', 'pipe', 'inherit'] });
  const ended = once(child, 'exit');
  let output = '';
  child.stdout.on('data', (part) => { output += part; });
  return { says: (text: string) => vi.waitFor(() => expect(output).toContain(text), 15_000), end: async () => { child.stdin.write('x'); await ended; }, ended };
}

it('writes nothing into the folder any more once it has let go', () => {
  const holding = hold();
  expect(holding.isHeld()).toBe(true);
  holding.release();
  expect(holding.isHeld()).toBe(false);
  // As when the page is ready only after somebody has quit.
  holding.announce('http://localhost:4010');
  expect(fs.existsSync(path.join(data, 'running.json'))).toBe(false);
});

it('has one owner when one start takes it over from another, and a third one comes', async () => {
  // A never announced itself. Where it deletes the lock file, it waits, so that B can come in between.
  const a = another("const rm = fs.rmSync; fs.rmSync = (file, ...rest) => { if (String(file).endsWith('running.lock')) { say('deletes the lock file'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2_000); } return rm(file, ...rest); };");
  await a.says('holds');
  const b = another('', true);
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  await a.end();
  await b.says('holds');
  const c = another();
  await c.says('refused');
  await c.ended;
  await b.end();
}, 40_000);

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('does not start where it may not write, and says which folder that is', () => {
  fs.chmodSync(root, 0o500);
  try {
    expect(hold).toThrow(FolderError);
    expect(hold).toThrow(`SideLink cannot use ${data} for its data`);
  } finally { fs.chmodSync(root, 0o700); }
});

it('does not start when the folder cannot be locked, because two could run there then', () => {
  fs.mkdirSync(path.join(data, 'running.lock'), { recursive: true });
  expect(hold).toThrow(FolderError);
  fs.rmdirSync(path.join(data, 'running.lock'));
  // What SQLite says on a drive that knows no locks.
  vi.spyOn(BetterSqlite3.prototype, 'exec').mockImplementation(() => { throw Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR_LOCK' }); });
  expect(hold).toThrow(FolderError);
  expect(fs.existsSync(path.join(data, 'running.json'))).toBe(false);
});

// Windows does not delete a file that somebody has open.
it.skipIf(process.platform === 'win32')('begins again when a removal deletes the lock file at the same moment', () => {
  hold().release();
  const exec = BetterSqlite3.prototype.exec;
  vi.spyOn(BetterSqlite3.prototype, 'exec').mockImplementationOnce(function (this: BetterSqlite3.Database, sql) {
    fs.rmSync(path.join(data, 'running.lock'));
    return exec.call(this, sql);
  });
  const second = hold();
  expect(hold).toThrow(RunsAlreadyError);
  second.release();
});

it('keeps its lock when the same program tries once more', async () => {
  const first = hold();
  expect(hold).toThrow(RunsAlreadyError);
  // Another program looks, because this one would know its own lock.
  const other = another();
  await other.says('refused');
  await other.ended;
  first.release();
});

it('is nobody when it is something short: it leaves no note, and a start waits for it', () => {
  const short = holdDataFolder(data, null);
  expect(fs.existsSync(path.join(data, 'running.json'))).toBe(false);
  expect(hold).toThrow("Something else uses SideLink's data right now");
  short.release();
  hold().release();
});

it('holds up everything that opens the data, also the commands for maintenance, and then they leave nothing', async () => {
  const { createAppContextAsync } = await import('../src/server/context');
  const removal = holdDataFolder(data, null);
  const before = fs.readdirSync(data);
  await expect(createAppContextAsync({ dataDir: data })).rejects.toThrow(RunsAlreadyError);
  expect(fs.readdirSync(data)).toEqual(before);
  removal.release();
  const ctx = await createAppContextAsync({ dataDir: data, allowPhysicalDeviceIO: false });
  expect(hold).toThrow(RunsAlreadyError);
  ctx.shutdown();
  hold().release();
});

it('tells what tries the old keys again when the folder is let go', async () => {
  const keychain = await import('../src/server/utils/keychain');
  const retry = vi.spyOn(keychain, 'retryOldKeys').mockResolvedValue(undefined);
  const { createAppContextAsync } = await import('../src/server/context');
  const ctx = await createAppContextAsync({ dataDir: data, allowPhysicalDeviceIO: false });
  const [folder, options] = retry.mock.calls[0]!;
  expect([folder, options?.isHeld?.()]).toEqual([data, true]);
  ctx.shutdown();
  expect(options?.isHeld?.()).toBe(false);
});

describe('a start from npx that waits while a removal has the folder', () => {
  /** `fs.mkdirSync` is the first thing after the look and before the lock. */
  function removedMeanwhile(takes: string[]) {
    const startFile = path.join(data, 'programs', '0.9.0', 'start.js');
    fs.mkdirSync(path.dirname(startFile), { recursive: true });
    fs.writeFileSync(startFile, '');
    fs.writeFileSync(path.join(data, 'programs', 'made-by-sidelink.txt'), 'SideLink made this folder.');
    vi.stubEnv('SIDELINK_STARTED_FROM', startFile);
    const make = fs.mkdirSync;
    vi.spyOn(fs, 'mkdirSync').mockImplementationOnce((...words) => {
      for (const name of takes) fs.rmSync(path.join(data, name), { recursive: true });
      return make(...words);
    });
  }

  it('does not begin again in the folder that is gone, and leaves nothing', () => {
    saveData(data);
    removedMeanwhile(['.']);
    expect(hold).toThrow('took SideLink off this computer while it started');
    expect(fs.existsSync(data)).toBe(false);
  });

  it('does not run without its programs, and leaves the data that the person kept', () => {
    saveData(data);
    removedMeanwhile(['programs']);
    expect(hold).toThrow('took SideLink off this computer while it started');
    expect(fs.readdirSync(data).sort()).toEqual(['running.lock', 'sidelink.sqlite', 'uploads']);
  });
});

it('leaves what somebody put under the names of its notes while it ran', () => {
  const running = hold();
  const names = ['running.json', 'running.stop'];
  for (const name of names) fs.writeFileSync(path.join(data, name), 'mine');
  running.release();
  for (const name of names) expect(fs.readFileSync(path.join(data, name), 'utf8')).toBe('mine');
});

it('has another number for every start, and says who started it', () => {
  const first = hold();
  const number = runningId();
  expect(note().id).toBe(number);
  try { hold(); } catch (error) { expect(error).toMatchObject({ url: null, startedBy: 'npx' }); }
  // The one that was refused changes nothing for the one that runs.
  expect(runningId()).toBe(number);
  first.release();
  const next = hold();
  expect(runningId()).not.toBe(number);
  next.release();
});
