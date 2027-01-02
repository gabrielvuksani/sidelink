// The desktop app and npx sidelink share a data folder, so only one of them may run on it.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { DataFolderError, holdDataFolder, RunsAlreadyError } from '../src/server/utils/only-one';

let root: string;
let data: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-only-one-'));
  data = path.join(root, 'data');
});
afterEach(() => vi.restoreAllMocks());
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
const hold = () => holdDataFolder(data, { version: '0.9.0', startedBy: 'npx' });
const note = () => JSON.parse(fs.readFileSync(path.join(data, 'running.json'), 'utf8'));

it('lets nobody else on the folder, and says where the page is', () => {
  const first = hold();
  expect(hold).toThrow(new RunsAlreadyError(null));
  first.announce('http://localhost:4010');
  expect(hold).toThrow('SideLink already runs on this computer: http://localhost:4010');
  first.release();
  hold().release();
});

it('keeps its note fresh while it is still starting, so that a crash does not look like a start', async () => {
  const starting = hold();
  expect(note()).toEqual({ url: null, version: '0.9.0', startedBy: 'npx' });
  const longAgo = new Date(Date.now() - 60_000);
  fs.utimesSync(path.join(data, 'running.json'), longAgo, longAgo);
  await vi.waitFor(() => expect(Date.now() - fs.statSync(path.join(data, 'running.json')).mtimeMs).toBeLessThan(2_000), 5_000);
  starting.release();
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
  expect(note()).toEqual({ url: null, version: '0.9.0', startedBy: 'npx' });
  next.release();
});

it('stops when somebody asks for it, and only once', async () => {
  const holding = hold();
  const stop = vi.fn();
  holding.onStopRequest(stop);
  fs.writeFileSync(path.join(data, 'running.stop'), '');
  await vi.waitFor(() => expect(stop).toHaveBeenCalledTimes(1), 5_000);
  await new Promise((resolve) => setTimeout(resolve, 700));
  expect(stop).toHaveBeenCalledTimes(1);
  holding.release();
  expect(fs.existsSync(path.join(data, 'running.stop'))).toBe(false);
});

it('leaves nothing behind after a start that failed', () => {
  hold().release();
  expect(fs.existsSync(data)).toBe(false);
  fs.mkdirSync(data);
  hold().release();
  expect(fs.readdirSync(data)).toEqual([]);
});

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('does not start where it may not write, and says which folder that is', () => {
  fs.chmodSync(root, 0o500);
  try {
    expect(hold).toThrow(DataFolderError);
    expect(hold).toThrow(`SideLink cannot use the folder ${data} for its data`);
  } finally { fs.chmodSync(root, 0o700); }
});

it('does not start when the folder cannot be locked, because two could run there then', () => {
  fs.mkdirSync(path.join(data, 'running.lock'), { recursive: true });
  expect(hold).toThrow(DataFolderError);
  fs.rmdirSync(path.join(data, 'running.lock'));
  // What SQLite says on a drive that knows no locks.
  vi.spyOn(BetterSqlite3.prototype, 'exec').mockImplementation(() => { throw Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR_LOCK' }); });
  expect(hold).toThrow(DataFolderError);
  expect(fs.existsSync(path.join(data, 'running.json'))).toBe(false);
});
