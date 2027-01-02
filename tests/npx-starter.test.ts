// `npx sidelink`: bringing SideLink to a computer, and taking it away again.
// Every test has a home of its own, a made-up download, and no key store.
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { holdDataFolder, OldAppError, RunsAlreadyError } from '../src/server/utils/only-one';
import { resetData } from '../src/desktop/reset';
import { parseRecoveryArguments, recoverDashboardFile } from '../src/server/recover-dashboard';
import { KEY_NUMBER, keyMark, saveData as save } from './support/saved-data';

const { pack } = require('../scripts/npx/pack.cjs');
const { findChanged } = require('../scripts/check-public-files.cjs');
const { checkRelease, describe: describeFile, makeStarter } = require('../scripts/npx/pack-starter.cjs');
const { unpack } = require('../npx/lib/unpack.js');
const { NODE, anyProgram, hasSameNode, install: installSlowly, installedVersion, removeOthers } = require('../npx/lib/install.js');
const { deleteData } = require('../npx/lib/saved.js');
const { MADE, TICKET, checkFolder, hasData, isMade, markFolder, readMark, takenLock, usualDataFolder } = require('../npx/lib/folder.js');
const { dataFolder, fileForThisComputer, isOlder } = require('../npx/lib/system.js');
const { Problem, inWords } = require('../npx/lib/terminal.js');
const { aboutKey, canDelete, deleteEntry } = require('../npx/lib/key.js');
const { ask, remove } = require('../npx/lib/remove.js');
const { findRunning, isOldAppOpen, stop } = require('../npx/lib/running.js');
const login = require('../npx/lib/login.js');
const { holdData, inTurn } = require('../npx/lib/turn.js');

// The made-up downloads have no real Node, so nobody asks whether it runs.
const install = (folder: string, version: string, file: object, more = {}) => inTurn(folder, () => installSlowly(folder, version, file, { pauseMs: 1, holdMs: 1, refusal: () => null, ...more }), { begins: true });
const isWindows = process.platform === 'win32';
let root: string;
let data: string;
let said: string[];
let system: ReturnType<typeof vi.spyOn>;
const programs = (...names: string[]) => path.join(data, 'programs', ...names);
/** A turn that goes on until its end(). */
const takeTurn = (folder: string) => new Promise<{ end(): Promise<void> }>((resolve, reject) => {
  const turn: Promise<void> = inTurn(folder, () => new Promise<void>((done) => resolve({ end: () => { done(); return turn; } })), { begins: true });
  turn.catch(reject);
});

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink npx é 你 ')));
  for (const name of ['HOME', 'USERPROFILE']) vi.stubEnv(name, root);
  vi.stubEnv('APPDATA', path.join(root, 'AppData', 'Roaming'));
  vi.stubEnv('XDG_CONFIG_HOME', path.join(root, '.config'));
  vi.stubEnv('SIDELINK_DATA_DIR', undefined);
  vi.stubEnv('SIDELINK_DISABLE_KEYCHAIN', '1');
  data = usualDataFolder();
  said = [];
  vi.spyOn(console, 'log').mockImplementation((text = '') => { said.push(text); });
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  // What this computer starts at login is never asked for or changed.
  system = vi.spyOn(login.system, 'run').mockReturnValue({ status: 1, stdout: '' });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

/** A made-up download. It is large enough to arrive in more than one piece. */
async function makeDownload(version: string, node: string | Buffer = crypto.randomBytes(600_000)) {
  const folder = path.join(root, `made ${version}`);
  fs.mkdirSync(path.join(folder, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(folder, NODE), node, { mode: 0o755 });
  fs.writeFileSync(path.join(folder, 'start.js'), `// ${version}`);
  const archive = path.join(root, `${version}.tar.gz`);
  await pack(folder, archive);
  return archive;
}

type Answer = (request: http.IncomingMessage, response: http.ServerResponse, content: Buffer) => void;
const giveAll: Answer = (request, response, content) => {
  const from = Number(request.headers.range?.match(/bytes=(\d+)-/)?.[1] ?? 0);
  if (from > 0) response.writeHead(206, { 'Content-Range': `bytes ${from}-${content.length - 1}/${content.length}` });
  response.end(content.subarray(from));
};
async function serve(archive: string, answer: Answer, use: (file: { url: string; size: number; sha256: string; unpackedSize: number }, asked: string[]) => Promise<void>) {
  const asked: string[] = [];
  const content = fs.readFileSync(archive);
  const server = http.createServer((request, response) => {
    asked.push(request.headers.range ?? 'all');
    answer(request, response, content);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await use(describeFile(archive, 'darwin-x64', `http://127.0.0.1:${(server.address() as AddressInfo).port}`), asked);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}
/** Every file and folder in there. */
const allOf = (folder: string): string[] => fs.readdirSync(folder, { withFileTypes: true }).flatMap((entry) => (
  [entry.name, ...(entry.isDirectory() ? allOf(path.join(folder, entry.name)).map((name) => `${entry.name}/${name}`) : [])])).sort();
const installNow = async (version: string) => serve(await makeDownload(version), giveAll, (file) => install(data, version, file));

describe('the packed file', () => {
  it('comes out as it went in', async () => {
    const [from, to] = [path.join(root, 'from'), path.join(root, 'to')];
    const deep = path.join('a'.repeat(60), 'b'.repeat(60), 'c'.repeat(40));
    fs.mkdirSync(path.join(from, path.dirname(deep)), { recursive: true });
    fs.mkdirSync(path.join(from, 'empty folder'));
    fs.writeFileSync(path.join(from, deep), crypto.randomBytes(200_001));
    fs.writeFileSync(path.join(from, 'empty'), '');
    fs.writeFileSync(path.join(from, 'runs'), 'x'.repeat(512), { mode: 0o755 });
    if (!isWindows) fs.symlinkSync(path.join('..', 'runs'), path.join(from, 'empty folder', 'link'));
    await pack(from, path.join(root, 'one.tar.gz'));
    await pack(from, path.join(root, 'two.tar.gz'));
    expect(fs.readFileSync(path.join(root, 'one.tar.gz')).equals(fs.readFileSync(path.join(root, 'two.tar.gz')))).toBe(true);

    fs.mkdirSync(to);
    await unpack(path.join(root, 'one.tar.gz'), to);
    const list = (folder: string) => (fs.readdirSync(folder, { recursive: true }) as string[]).sort();
    expect(list(to)).toEqual(list(from));
    expect(fs.readFileSync(path.join(to, deep)).equals(fs.readFileSync(path.join(from, deep)))).toBe(true);
    if (isWindows) return;
    expect(fs.statSync(path.join(to, 'runs')).mode & 0o777).toBe(0o755);
    expect(fs.statSync(path.join(to, 'empty')).mode & 0o777).toBe(0o644);
    expect(fs.readlinkSync(path.join(to, 'empty folder', 'link'))).toBe('../runs');
  });

  it.skipIf(isWindows)('has only links to other files in it', async () => {
    const bad = {
      'up and out': ['../../elsewhere'],
      'a complete path': ['/etc/hosts'],
      'nothing there': ['missing'],
      // Each of the two stays inside by its words, but the second one goes through the first.
      'through another link': ['../deep/er/folder', 'link/../../../../outside'],
    };
    for (const [name, links] of Object.entries(bad)) {
      const [from, to, archive] = ['from', 'to', 'bad.tar.gz'].map((part) => path.join(root, name, part));
      for (const folder of ['inside', 'deep/er/folder']) fs.mkdirSync(path.join(from, folder), { recursive: true });
      fs.mkdirSync(to);
      fs.writeFileSync(path.join(root, name, 'outside'), '');
      links.forEach((link, index) => fs.symlinkSync(link, path.join(from, 'inside', index === 0 ? 'link' : `link${index}`)));
      await pack(from, archive);
      await expect(unpack(archive, to), name).rejects.toThrow('wrong name');
    }
  });
});

it.skipIf(isWindows)('writes nothing through a link that leads out of the folder', async () => {
  const { gunzipSync, gzipSync } = require('node:zlib');
  const [link, file, to] = ['link', 'file', 'to'].map((name) => path.join(root, name));
  for (const folder of [link, path.join(file, 'inside'), to]) fs.mkdirSync(folder, { recursive: true });
  // The packed file has only room for a short address.
  const outside = fs.mkdtempSync('/tmp/sl-');
  fs.symlinkSync(outside, path.join(link, 'inside'));
  fs.writeFileSync(path.join(file, 'inside', 'bad'), 'bad');
  for (const folder of [link, file]) await pack(folder, `${folder}.tar.gz`);
  // First the link, and then a file behind it. The packer never makes that, so the two are put together here.
  const [first, second] = [link, file].map((folder) => gunzipSync(fs.readFileSync(`${folder}.tar.gz`)) as Buffer);
  fs.writeFileSync(path.join(root, 'both.tar.gz'), gzipSync(Buffer.concat([first.subarray(0, -1024), second])));
  try {
    await expect(unpack(path.join(root, 'both.tar.gz'), to)).rejects.toThrow('wrong name');
    expect(fs.readdirSync(outside)).toEqual([]);
  } finally {
    fs.rmSync(outside, { recursive: true });
  }
});

it('says nothing on the same line as progress, also when that never reached its end', () => {
  const { say, showProgress } = require('../npx/lib/terminal.js');
  const wasTerminal = process.stdout.isTTY;
  process.stdout.isTTY = true;
  try {
    showProgress('Unpacking', 10_000_000)(9_000_000);
  } finally {
    process.stdout.isTTY = wasTerminal;
  }
  say('Something else');
  say('And more');
  expect(said).toEqual(['', 'Something else', 'And more']);
});

it('keeps progress on one line in a narrow window, and does not say every megabyte', () => {
  const { showProgress } = require('../npx/lib/terminal.js');
  const before = [process.stdout.isTTY, process.stdout.columns] as const;
  const write = vi.mocked(process.stdout.write);
  const seen: Record<number, string[]> = {};
  try {
    process.stdout.isTTY = true;
    for (const columns of [32, 80]) {
      process.stdout.columns = columns;
      write.mockClear();
      const show = showProgress('Downloading SideLink', 148_000_000);
      for (let done = 0; done <= 148_000_000; done += 250_000) show(done);
      seen[columns] = write.mock.calls.map(([text]) => String(text));
    }
  } finally {
    [process.stdout.isTTY, process.stdout.columns] = before as [boolean, number];
  }
  for (const [columns, lines] of Object.entries(seen)) {
    expect(lines.length).toBeLessThanOrEqual(21);
    for (const line of lines) expect(line.replace(/\r|\x1b\[K/g, '').length).toBeLessThan(Number(columns));
  }
  expect(seen[32].at(-1)).toBe('\r148 of 148 MB\x1b[K');
  expect(seen[80].at(-1)).toBe('\rDownloading SideLink  148 of 148 MB\x1b[K');
  expect(said[0]).toBe('Downloading SideLink');
});

it('breaks lines between words, and never inside a command', () => {
  const { say } = require('../npx/lib/terminal.js');
  const before = process.stdout.columns;
  process.stdout.columns = 40;
  try {
    say('SideLink starts by itself. To turn that off: npx sidelink login off');
    say('  ~/a/folder/with/a/name/that/is/longer/than/the/window\nshort');
  } finally {
    process.stdout.columns = before;
  }
  expect(said).toEqual([
    'SideLink starts by itself. To turn that\noff: npx sidelink login off',
    '  ~/a/folder/with/a/name/that/is/longer/than/the/window\nshort',
  ]);
  process.stdout.columns = 52;
  try {
    say('SideLink starts by itself. To turn that off: npx sidelink login off');
  } finally {
    process.stdout.columns = before;
  }
  expect(said.at(-1)).toBe('SideLink starts by itself. To turn that off:\nnpx sidelink login off');
});

it('fits every line of the help into a narrow window, each text below its command', () => {
  const help = (columns: number) => {
    const script = `process.stdout.columns = ${columns}; process.argv[2] = 'help'; require(${JSON.stringify(path.resolve(__dirname, '../npx/sidelink.js'))});`;
    return spawnSync(process.execPath, ['-e', script, 'x'], { encoding: 'utf8' }).stdout;
  };
  for (const columns of [32, 50, 80]) expect(Math.max(...help(columns).split('\n').map((line) => line.length))).toBeLessThanOrEqual(columns);
  expect(help(32)).toContain('\n  stop\n      Stops SideLink\n');
  expect(help(80)).toContain('\n  stop               Stops SideLink\n');
});

it('keeps a folder with a space in its name in one piece', () => {
  const { say } = require('../npx/lib/terminal.js');
  const before = process.stdout.columns;
  const folder = path.join('/somewhere', 'Application Support', 'sidelink');
  try {
    for (const width of [50, undefined]) {
      process.stdout.columns = width as number;
      say(`Your accounts are still in ${inWords(folder)}. Run this again.`);
    }
  } finally {
    process.stdout.columns = before;
  }
  expect(said).toEqual([`Your accounts are still in\n${folder}. Run this\nagain.`, `Your accounts are still in ${folder}. Run this again.`]);
});

describe('installing', () => {
  it('puts everything into the data folder, and switches to a newer version', async () => {
    expect(installedVersion(data)).toBe(null);
    await installNow('0.9.0');
    expect(installedVersion(data)).toBe('0.9.0');
    expect(fs.readdirSync(programs()).sort()).toEqual(['0.9.0', 'current', MADE]);

    await installNow('0.10.0');
    expect(installedVersion(data)).toBe('0.10.0');
    expect(fs.existsSync(programs('0.9.0', 'start.js'))).toBe(true);
    expect(hasSameNode(data, '0.9.0', '0.10.0')).toBe(false);
    fs.copyFileSync(programs('0.9.0', NODE), programs('0.10.0', NODE));
    expect(hasSameNode(data, '0.9.0', '0.10.0')).toBe(true);
    await removeOthers(data, '0.10.0');
    expect(fs.readdirSync(programs()).sort()).toEqual(['0.10.0', 'current', MADE]);
  });

  it('throws a wrong file away and keeps the version that is there', async () => {
    await installNow('0.9.0');
    await serve(await makeDownload('0.9.1'), giveAll, async (file) => {
      await expect(install(data, '0.9.1', { ...file, sha256: '0'.repeat(64) })).rejects.toThrow('not the file SideLink published');
    });
    expect(installedVersion(data)).toBe('0.9.0');
    expect(fs.readdirSync(programs()).sort()).toEqual(['0.9.0', 'current', MADE]);
  });

  it('goes on by itself where the connection broke off', async () => {
    let cuts = 0;
    const cutOnce: Answer = (request, response, content) => {
      if (cuts++ > 0) return giveAll(request, response, content);
      response.writeHead(200, { 'Content-Length': content.length });
      response.write(content.subarray(0, 250_000), () => setTimeout(() => response.destroy(), 100));
    };
    await serve(await makeDownload('0.9.0'), cutOnce, async (file, asked) => {
      await install(data, '0.9.0', file);
      expect(asked).toEqual(['all', 'bytes=250000-']);
    });
    expect(installedVersion(data)).toBe('0.9.0');
  });

  it('goes on the next time when the connection stays away', async () => {
    const archive = await makeDownload('0.9.0');
    let cuts = 0;
    const cutAlways: Answer = (_request, response, content) => {
      if (cuts++ > 0) return void response.destroy();
      response.writeHead(200, { 'Content-Length': content.length });
      response.write(content.subarray(0, 250_000), () => setTimeout(() => response.destroy(), 100));
    };
    await serve(archive, cutAlways, async (file) => {
      await expect(install(data, '0.9.0', file)).rejects.toThrow('and it goes on from there.\nCheck your connection and run the same command again.');
    });
    expect(installedVersion(data)).toBe(null);
    await serve(archive, giveAll, async (file, asked) => {
      await install(data, '0.9.0', file);
      expect(asked).toEqual(['bytes=250000-']);
    });
    expect(installedVersion(data)).toBe('0.9.0');
  });

  it('follows the address where GitHub really keeps its files, also in the middle', async () => {
    const moved: Answer = (request, response, content) => {
      if (request.url === '/kept') return giveAll(request, response, content);
      response.writeHead(302, { Location: '/kept' });
      response.end();
    };
    for (const have of [0, 250_000]) {
      const archive = await makeDownload(`0.9.${have}`);
      markFolder(programs());
      if (have > 0) fs.writeFileSync(programs(`0.9.${have}.download`), fs.readFileSync(archive).subarray(0, have));
      await serve(archive, moved, async (file, asked) => {
        await install(data, `0.9.${have}`, file);
        expect(asked).toEqual(have > 0 ? ['bytes=250000-', 'bytes=250000-'] : ['all', 'all']);
      });
      expect(installedVersion(data)).toBe(`0.9.${have}`);
    }
  });

  it('starts over when the server cannot go on in the middle', async () => {
    markFolder(programs());
    fs.writeFileSync(programs('0.9.0.download'), 'part of something else');
    await serve(await makeDownload('0.9.0'), (_request, response, content) => response.end(content), async (file) => install(data, '0.9.0', file));
    expect(installedVersion(data)).toBe('0.9.0');
  });

  it('changes nothing when the disk is full', async () => {
    const room = vi.spyOn(fs, 'statfsSync').mockReturnValue({ bavail: 1, bsize: 4096 } as never);
    await serve(await makeDownload('0.9.0'), giveAll, async (file, asked) => {
      await expect(install(data, '0.9.0', file)).rejects.toThrow('not enough room');
      expect(asked).toEqual([]);
      // Somebody else can also fill it while SideLink unpacks.
      room.mockReturnValue({ bavail: 1e9, bsize: 4096 } as never);
      const write = vi.spyOn(fs, 'writeSync').mockImplementation(() => { throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); });
      await expect(install(data, '0.9.0', file)).rejects.toThrow('not enough room');
      write.mockRestore();
    });
    expect(fs.existsSync(data)).toBe(false);
  });

  it('keeps half a download when there is no room for the rest, so the next try can go on', async () => {
    const half = programs('0.9.0.download');
    markFolder(programs());
    fs.writeFileSync(half, 'half of it');
    vi.spyOn(fs, 'statfsSync').mockReturnValue({ bavail: 1, bsize: 4096 } as never);
    await serve(await makeDownload('0.9.0'), giveAll, async (file) => {
      await expect(install(data, '0.9.0', file)).rejects.toThrow('not enough room');
    });
    expect(fs.readFileSync(half, 'utf8')).toBe('half of it');
  });

  it('takes away half a version that stands in the way before it looks for room', async () => {
    markFolder(programs());
    fs.mkdirSync(programs('0.9.0.new'));
    fs.writeFileSync(programs('0.9.0.new', NODE), 'half of it');
    vi.spyOn(fs, 'statfsSync').mockImplementation(() => ({ bavail: fs.existsSync(programs('0.9.0.new')) ? 1 : 1_000_000, bsize: 4096 }) as never);
    await installNow('0.9.0');
    expect(installedVersion(data)).toBe('0.9.0');
  });

  it('says so when the disk is full at the very first step too, and begins again in the same folder', async () => {
    data = path.join(root, 'of my own');
    vi.stubEnv('SIDELINK_DATA_DIR', data);
    const full = () => { throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC', syscall: 'write' }); };
    const steps: Array<['mkdirSync' | 'writeFileSync' | 'openSync' | 'renameSync', string]> = [['openSync', 'window-'], ['mkdirSync', 'programs'], ['writeFileSync', MADE], ['renameSync', 'current.']];
    await serve(await makeDownload('0.9.0'), giveAll, async (file) => {
      for (const [step, name] of steps) {
        const act = fs[step] as (...words: unknown[]) => unknown;
        const spy = vi.spyOn(fs, step as 'mkdirSync').mockImplementation((...words: unknown[]) => {
          if (!path.basename(String(words[0])).startsWith(name)) return act(...words) as undefined;
          // Some of it can be there already.
          if (step === 'writeFileSync') fs.closeSync(fs.openSync(String(words[0]), 'a'));
          return full();
        });
        await expect(install(data, '0.9.0', file), step).rejects.toThrow('There is not enough room on this disk.');
        spy.mockRestore();
        // Also when the version was there already, and only the switch to it was missing.
        expect(fs.existsSync(data), step).toBe(false);
        checkFolder(data);
      }
      await install(data, '0.9.0', file);
    });
    expect(installedVersion(data)).toBe('0.9.0');
  });

  it.skipIf(isWindows || process.getuid?.() === 0)('says so when it may not write into the folder', async () => {
    data = path.join(root, 'of my own');
    fs.mkdirSync(data, { mode: 0o500 });
    await expect(installNow('0.9.0')).rejects.toThrow(/^SideLink cannot use .* for its data: EACCES\. Nothing was changed\.\nIt needs a folder on this computer that it may write to/);
    fs.chmodSync(data, 0o700);
  });

  it('throws away a file that is too large, and says what to do', async () => {
    const tooMuch: Answer = (_request, response, content) => response.end(Buffer.concat([content, Buffer.alloc(200_000)]));
    await serve(await makeDownload('0.9.0'), tooMuch, async (file) => {
      await expect(install(data, '0.9.0', file)).rejects.toThrow(/thrown away. Nothing was changed.\nRun the same command again/);
    });
    expect(fs.existsSync(data)).toBe(false);
    await installNow('0.9.0');
  });

  it('leaves nothing of a version that it could not switch to, and never takes away one that counts', async () => {
    await installNow('0.9.0');
    const before = allOf(data);
    // Nobody can lock the folder with this one.
    fs.writeFileSync(path.join(data, 'running.lock'), 'a letter');
    await expect(installNow('0.10.0')).rejects.toThrow(/Nothing was changed\./);
    expect(allOf(data).filter((name) => name !== 'running.lock')).toEqual(before.filter((name) => name !== 'running.lock'));
    fs.rmSync(path.join(data, 'running.lock'));
    // A virus scanner has the download, right after the switch.
    const rm = fs.promises.rm;
    const spy = vi.spyOn(fs.promises, 'rm').mockImplementation(async (file, options) => {
      if (String(file).endsWith('.download')) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
      return rm(file, options);
    });
    await installNow('0.10.0');
    spy.mockRestore();
    expect([installedVersion(data), fs.existsSync(programs('0.10.0', 'start.js'))]).toEqual(['0.10.0', true]);
  });

  // What is there before can be the one program that can still delete a key. A removal has taken its start.js away by then.
  describe.each<[string, () => Promise<void>]>([
    ['nothing', async () => {}],
    ['the program that waits for a key', async () => {
      await installNow('0.9.0');
      fs.rmSync(programs('0.9.0', 'start.js'));
      fs.writeFileSync(programs('0.9.0', 'the one from before'), '');
    }],
    ['an older version that counts', () => installNow('0.8.9')],
    ['half a download of another version', async () => {
      markFolder(programs());
      fs.writeFileSync(programs('0.9.1.download'), 'half of it');
    }],
  ])('takes back what it brought, and nothing else, when there was %s', (_what, make) => {
    const refuse = (step: 'renameSync' | 'rmSync', fits: (...names: string[]) => boolean) => {
      const act = fs[step] as (...words: unknown[]) => void;
      return vi.spyOn(fs, step as 'renameSync').mockImplementation((...words: unknown[]) => {
        if (fits(...words.slice(0, 2).map((word) => path.basename(String(word))))) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        act(...words);
      });
    };
    const FAILURES: Record<string, { answer?: Answer; wrongSum?: boolean; more?: object; break?: () => unknown; keepsDownload?: boolean }> = {
      'the server is busy': { answer: (_request, response) => { response.writeHead(503); response.end(); } },
      'the server gives an empty file': { answer: (_request, response) => response.end() },
      'the connection breaks off': { answer: (_request, response, content) => { response.writeHead(200, { 'Content-Length': content.length }); response.write(content.subarray(0, 250_000), () => setTimeout(() => response.destroy(), 20)); }, keepsDownload: true },
      'the file is a wrong one': { wrongSum: true },
      'the disk is full': { break: () => vi.spyOn(fs, 'statfsSync').mockReturnValue({ bavail: 1, bsize: 4096 } as never) },
      'the computer does not let it run': { more: { refusal: () => 'SIGKILL' } },
      'the folder from before does not go aside': { break: () => refuse('renameSync', (from, to) => from === '0.9.0' && to === '0.9.0.old') },
      'the new folder does not get its name': { break: () => refuse('renameSync', (from, to) => from === '0.9.0.new' && to === '0.9.0') },
      'nobody can lock the folder with it': { break: () => fs.writeFileSync(path.join(data, 'running.lock'), 'a letter') },
      'the switch cannot be written down': { break: () => refuse('renameSync', (_from, to) => to === 'current') },
    };
    it.each(Object.keys(FAILURES))('and %s', async (failure) => {
      const { answer = giveAll, wrongSum, more, break: breakIt, keepsDownload } = FAILURES[failure]!;
      await make();
      // The lock stays wherever somebody has once looked whether SideLink runs.
      const seen = () => (fs.existsSync(data) ? allOf(data).filter((name) => name !== 'running.lock') : []);
      const before = seen();
      const counts = installedVersion(data);
      const archive = await makeDownload('0.9.0');
      await serve(archive, answer, async (file) => {
        fs.mkdirSync(data, { recursive: true });
        if (breakIt) breakIt();
        const trying = install(data, '0.9.0', wrongSum ? { ...file, sha256: '0'.repeat(64) } : file, more);
        // Without a folder from before, nothing has to go aside.
        if (failure === 'the folder from before does not go aside' && !before.includes('programs/0.9.0')) return void await trying;
        await expect(trying).rejects.toThrow();
        vi.mocked(fs.renameSync).mockRestore?.();
        fs.rmSync(path.join(data, 'running.lock'), { force: true });
        const left = [...before, ...(keepsDownload ? [...(before.includes('programs') ? [] : ['programs', `programs/${MADE}`]), 'programs/0.9.0.download'] : [])];
        expect(seen()).toEqual(left.sort());
        expect(installedVersion(data)).toBe(counts);
      });
      // And then it goes on, whatever was left.
      vi.restoreAllMocks();
      vi.spyOn(console, 'log').mockImplementation(() => {});
      vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      await serve(archive, giveAll, (file) => install(data, '0.9.0', file));
      expect(installedVersion(data)).toBe('0.9.0');
      expect(allOf(programs()).filter((name) => /\.(old|new)$|^0\.9\.0\.download|from before/.test(name))).toEqual([]);
    });
  });

  // Windows refuses to rename a folder while any program has something in it open. SideLink waits ten seconds for that, and here twenty times nothing.
  describe('while another program holds on to something for too long', () => {
    const KEPT = 'the one from before';
    /** From now on each of these is refused: a rename by both names, a deletion by its one. */
    const hold = (...steps: string[]) => {
      const tries: string[] = [];
      const refuse = (step: string, file: unknown) => {
        if (!steps.includes(step)) return;
        tries.push(step);
        throw Object.assign(new Error('EPERM'), { code: 'EPERM', path: String(file) });
      };
      const [rename, { rm }] = [fs.renameSync, fs.promises];
      vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        refuse(`${path.basename(String(from))} to ${path.basename(String(to))}`, from);
        rename(from, to);
      });
      vi.spyOn(fs.promises, 'rm').mockImplementation(async (file, options) => {
        if (fs.existsSync(file)) refuse(path.basename(String(file)), file);
        await rm(file, options);
      });
      return tries;
    };
    const letGo = () => { for (const spied of [fs.renameSync, fs.promises.rm]) vi.mocked(spied as typeof fs.renameSync).mockRestore(); };
    const seen = () => allOf(data).filter((name) => name !== 'running.lock');
    const inside = (name: string) => inWords(programs(name)).replaceAll('\0', ' ');
    const HELPS = '\nClose the program that uses it, or wait a moment. Then run the same command again.';
    const tryIt = async (more = {}, answer = giveAll) => {
      const error = await serve(await makeDownload('0.9.0'), answer, (file) => install(data, '0.9.0', file, more)).then(() => null, (reason: Error) => reason);
      return [error instanceof Problem, error?.message.replaceAll('\0', ' ')];
    };
    beforeEach(async () => {
      // As a removal leaves it that waits for a key, with an older version that counts.
      await installNow('0.8.9');
      fs.cpSync(programs('0.8.9'), programs('0.9.0'), { recursive: true });
      fs.rmSync(programs('0.9.0', 'start.js'));
      fs.writeFileSync(programs('0.9.0', KEPT), '');
    });
    afterEach(async () => {
      // Whatever was left, the next try goes on with it, and with the download that is here.
      letGo();
      const asked: string[] = [];
      await serve(path.join(root, '0.9.0.tar.gz'), (request, response, content) => { asked.push(String(request.url)); giveAll(request, response, content); }, (file) => install(data, '0.9.0', file));
      expect([installedVersion(data), allOf(programs()).filter((name) => /\.(old|new|download)|from before/.test(name))]).toEqual(['0.9.0', []]);
    });

    it.each([
      ['0.9.0 to 0.9.0.old', '0.9.0'],
      ['0.9.0.new to 0.9.0', '0.9.0.new'],
    ])('says what it could not change, that nothing was changed, and what helps: %s', async (step, name) => {
      const before = seen();
      const tries = hold(step);
      expect(await tryIt()).toEqual([true, `SideLink could not change ${inside(name)} (EPERM). Nothing was changed.${HELPS}`]);
      expect(tries).toEqual(Array(20).fill(step));
      // What has come is fine, so it need not come again.
      expect([seen(), installedVersion(data)]).toEqual([[...before, 'programs/0.9.0.download'].sort(), '0.8.9']);
    });

    it('says the same of half a version that an older try left there', async () => {
      fs.mkdirSync(programs('0.9.0.new'));
      const before = seen();
      hold('0.9.0.new');
      // It was there before, so that is no change.
      expect(await tryIt()).toEqual([true, `SideLink could not change ${inside('0.9.0.new')} (EPERM). Nothing was changed.${HELPS}`]);
      expect([seen(), installedVersion(data)]).toEqual([before, '0.8.9']);
    });

    it('brings back what was there before also when what came does not go, and says what is left', async () => {
      hold('0.9.0.new to 0.9.0', '0.9.0.new');
      expect(await tryIt()).toEqual([true, `SideLink could not change ${inside('0.9.0.new')} (EPERM). Only this is not as it was yet: ${inside('0.9.0.new')} (EPERM). The next try puts that right.${HELPS}`]);
      expect([fs.existsSync(programs('0.9.0', KEPT)), fs.existsSync(programs('0.9.0.old')), installedVersion(data)]).toEqual([true, false, '0.8.9']);
    });

    it('does not say that nothing was changed when what was there before does not come back, and keeps it', async () => {
      const tries = hold('0.9.0.new to 0.9.0', '0.9.0.old to 0.9.0');
      expect(await tryIt()).toEqual([true, `SideLink could not change ${inside('0.9.0.new')} (EPERM). Only this is not as it was yet: ${inside('0.9.0.old')} (EPERM). The next try puts that right.${HELPS}`]);
      expect(tries).toHaveLength(40);
      expect([fs.existsSync(programs('0.9.0.old', KEPT)), fs.existsSync(programs('0.9.0.new')), installedVersion(data)]).toEqual([true, false, '0.8.9']);
    });

    it('keeps the first reason, and never throws away the one from before for a new one that does not count', async () => {
      // Nobody can lock the folder with the new one, and then that one does not go.
      fs.writeFileSync(path.join(data, 'running.lock'), 'a letter');
      hold('0.9.0 to 0.9.0.new');
      const [, says] = await tryIt();
      expect(says).toContain(`Only this is not as it was yet: ${inside('0.9.0')} (EPERM). The next try puts that right.\nIt needs a folder on this computer`);
      expect(says).not.toContain('Nothing was changed.');
      expect([fs.existsSync(programs('0.9.0', 'start.js')), fs.existsSync(programs('0.9.0.old', KEPT)), installedVersion(data)]).toEqual([true, true, '0.8.9']);
      fs.rmSync(path.join(data, 'running.lock'));
    });

    it('adds what is left to a reason that says nothing of the kind', async () => {
      let running: ReturnType<typeof holdDataFolder> | undefined;
      hold('0.9.0 to 0.9.0.new');
      const said = await tryIt({}, (...words) => { running ??= holdDataFolder(data, { version: '0.8.9', startedBy: 'npx' }); giveAll(...words); });
      running!.release();
      expect(said).toEqual([true, `SideLink was started meanwhile, so this did not switch to 0.9.0.\nStop that one, then run this again.\nOnly this is not as it was yet: ${inside('0.9.0')} (EPERM). The next try puts that right.`]);
    });

    it('says in the words of the first reason what is left', async () => {
      hold('0.9.0.new');
      expect(await tryIt({ refusal: () => 'SIGKILL' })).toEqual([true, `${process.platform === 'darwin' ? 'macOS' : 'This computer'} does not let SideLink run (SIGKILL). Only this is not as it was yet: ${inside('0.9.0.new')} (EPERM). The next try puts that right.\nTo go on with the version you have: npx sidelink@0.8.9`]);
    });
  });

  it('brings back the folder from before when a try was cut off while it was aside', async () => {
    await installNow('0.9.0');
    fs.rmSync(programs('0.9.0', 'start.js'));
    fs.renameSync(programs('0.9.0'), programs('0.9.0.old'));
    await serve(await makeDownload('0.9.0'), (_request, response) => response.destroy(), async (file) => {
      await expect(install(data, '0.9.0', file)).rejects.toThrow();
    });
    expect(allOf(programs())).toEqual(['0.9.0', `0.9.0/${NODE}`, '0.9.0/dist', 'current', MADE].sort());
    // The same, a moment later: the new one is there, and nothing has switched to it.
    fs.mkdirSync(programs('0.9.0.old'));
    fs.writeFileSync(programs('0.9.0.old', 'the one from before'), '');
    await installNow('0.9.0');
    expect([installedVersion(data), allOf(programs()).filter((name) => name.includes('old') || name.includes('before'))]).toEqual(['0.9.0', []]);
  });

  it('does not blame the connection when the server is busy', async () => {
    const busy: Answer = (_request, response) => { response.writeHead(503); response.end(); };
    await serve(await makeDownload('0.9.0'), busy, async (file) => {
      await expect(install(data, '0.9.0', file)).rejects.toThrow(/has a fault right now \(503\). Your connection is fine. Nothing was changed.\nRun the same command again in a few minutes.$/);
    });
    expect(fs.existsSync(data)).toBe(false);
  });
});

describe('two windows at once', () => {
  const lib = (name: string) => JSON.stringify(path.resolve(__dirname, '..', 'npx', 'lib', name));
  /** A window of its own that takes its turn, and says so. */
  async function otherWindow() {
    const child = spawn(process.execPath, ['-e', `require(${lib('turn.js')}).inTurn(${JSON.stringify(data)}, () => new Promise((done) => { console.log('works'); process.stdin.once('data', done); }), { begins: true }).catch((error) => console.log(error.message)).then(() => process.exit());`], { stdio: ['pipe', 'pipe', 'inherit'] });
    const ended = new Promise((resolve) => child.once('exit', resolve));
    let output = '';
    child.stdout.on('data', (part) => { output += part; });
    await vi.waitFor(() => expect(output).not.toBe(''), 15_000);
    return { child, output: () => output.trim(), ended };
  }
  const tickets = () => (fs.existsSync(data) ? fs.readdirSync(data) : []).filter((name) => TICKET.test(name));

  it('only one of them installs, also when its window stands still and its ticket is old', async () => {
    markFolder(programs());
    const first = await otherWindow();
    // Ctrl+Z at a question, or a computer that slept. No clock may count then.
    if (!isWindows) {
      fs.utimesSync(path.join(data, tickets()[0]!), new Date(0), new Date(0));
      first.child.kill('SIGSTOP');
    }
    await expect(installNow('0.9.0')).rejects.toThrow('Another window is changing SideLink right now: it installs, removes or sets something. Finish there or close that window');
    await expect(remove({ withData: true })).rejects.toThrow('Another window');
    expect(tickets()).toHaveLength(1);
    if (!isWindows) first.child.kill('SIGCONT');
    first.child.stdin.write('x');
    await first.ended;
    await installNow('0.9.0');
    expect(installedVersion(data)).toBe('0.9.0');
  }, 20_000);

  it('one that was killed is in nobody\'s way, and one that lost its number neither', async () => {
    const first = await otherWindow();
    first.child.kill('SIGKILL');
    await first.ended;
    // These numbers are taken by programs that know nothing of the ticket, and it is as new as can be.
    for (const pid of [process.pid, process.ppid, 1]) fs.writeFileSync(path.join(data, `window-${pid}-${crypto.randomUUID()}`), '');
    await installNow('0.9.0');
    expect(tickets()).toEqual([]);
  }, 20_000);

  it('one wins when two come at the very same moment, whichever name comes first', async () => {
    for (let round = 0; round < 6; round += 1) {
      const open = fs.openSync;
      let second: ReturnType<typeof takeTurn> | undefined;
      let isFirst = true;
      // The second one makes its ticket right behind the first, before either of them looks.
      const spy = vi.spyOn(fs, 'openSync').mockImplementation((file, ...rest) => {
        const ticket = open(file, ...rest);
        if (isFirst && String(file).includes('window-')) {
          isFirst = false;
          second = takeTurn(data);
        }
        return ticket;
      });
      const first = takeTurn(data);
      spy.mockRestore();
      const turns = await Promise.allSettled([first, second!]);
      const winners = turns.filter((turn) => turn.status === 'fulfilled');
      expect(winners).toHaveLength(1);
      await (winners[0] as PromiseFulfilledResult<{ end(): Promise<void> }>).value.end();
      expect(tickets()).toEqual([]);
    }
  }, 30_000);

  it('one wins when many come at once', async () => {
    for (let round = 0; round < 3; round += 1) {
      const windows = await Promise.all([1, 2, 3, 4].map(otherWindow));
      expect(windows.filter((one) => one.output() === 'works')).toHaveLength(1);
      for (const one of windows) if (one.output() === 'works') one.child.stdin.write('x');
      await Promise.all(windows.map((one) => one.ended));
      expect(tickets()).toEqual([]);
    }
  }, 60_000);

  it('a removal waits for nobody either, and deletes nothing of an installation', async () => {
    markFolder(programs());
    fs.writeFileSync(programs('0.9.0.download'), 'half');
    const first = await otherWindow();
    await expect(remove({ withData: true })).rejects.toThrow('Another window');
    expect(fs.readdirSync(programs()).sort()).toEqual(['0.9.0.download', MADE].sort());
    first.child.stdin.write('x');
    await first.ended;
  });
});

describe('a computer that does not let SideLink run', () => {
  /** Ends at once and says nothing, like a program that macOS does not trust. */
  const killed = '#!/bin/sh\nkill -9 $$\n';

  it('gets no half installation, and the person reads what to do', async () => {
    await serve(await makeDownload('0.9.0'), giveAll, async (file) => {
      const problem = await install(data, '0.9.0', file, { refusal: undefined }).catch((error: Error) => error);
      expect(problem.message).toMatch(/does not let SideLink run/);
      expect(problem.message).toContain('https://github.com/gabrielvuksani/sidelink/releases/latest');
    });
    expect(fs.existsSync(data)).toBe(false);
    // An empty folder that somebody made for it stays.
    fs.mkdirSync(data, { recursive: true });
    await serve(await makeDownload('0.9.1'), (_request, response) => { response.statusCode = 404; response.end(); }, async (file) => {
      await expect(install(data, '0.9.1', file)).rejects.toThrow('does not give out this file');
    });
    expect(fs.readdirSync(data)).toEqual([]);
  });

  it.skipIf(isWindows)('keeps the version that runs, and says how to start it', async () => {
    await installNow('0.9.0');
    await serve(await makeDownload('0.9.1', killed), giveAll, async (file) => {
      await expect(install(data, '0.9.1', file, { refusal: undefined })).rejects.toThrow('does not let SideLink run (SIGKILL). Nothing was changed.\nTo go on with the version you have: npx sidelink@0.9.0');
    });
    expect(installedVersion(data)).toBe('0.9.0');
    expect(fs.readdirSync(programs()).sort()).toEqual(['0.9.0', 'current', MADE]);
  });

  it('does not hear "This is what it said" when it said nothing', async () => {
    const { version } = require('../package.json');
    markFolder(programs());
    fs.mkdirSync(programs(version));
    fs.writeFileSync(programs('current'), `${version}\n`);
    fs.writeFileSync(programs(version, NODE), isWindows ? crypto.randomBytes(600_000) : killed, { mode: 0o755 });
    fs.writeFileSync(programs(version, 'start.js'), '');
    makeStarter(path.join(root, 'starter'), {});
    const { status, stdout, stderr } = spawnSync(process.execPath, [path.join(root, 'starter', 'sidelink.js')], { encoding: 'utf8' });
    expect(status).toBe(1);
    expect(stdout).toBe('Starting SideLink\n');
    expect(stderr).toBe([
      `SideLink did not start (${isWindows ? 'UNKNOWN' : 'SIGKILL'}).`,
      'To get its files again: npx sidelink remove, then npx sidelink. Your accounts and apps stay.',
      'If that does not help, use the desktop app: https://github.com/gabrielvuksani/sidelink/releases/latest',
      '',
    ].join('\n'));
  });
});

/** A real SideLink lock in a process of its own. */
async function holder(then = '') {
  const child = spawn(process.execPath, ['--import', 'tsx', '-e', `
    const hold = require('./src/server/utils/only-one').holdDataFolder(${JSON.stringify(data)}, { version: '0.9.0', startedBy: 'npx' });
    ${then}
    console.log('holds'); setInterval(() => {}, 1000);`], { cwd: path.resolve(__dirname, '..'), stdio: ['ignore', 'pipe', 'inherit'] });
  const ended = new Promise((resolve) => child.once('exit', resolve));
  await new Promise((resolve) => child.stdout.once('data', resolve));
  return { child, ended };
}
const starter = (...words: string[]) => {
  makeStarter(path.join(root, 'starter'), {});
  return spawnSync(process.execPath, [path.join(root, 'starter', 'sidelink.js'), ...words], { encoding: 'utf8' });
};

describe('a SideLink that already runs', () => {
  /** Something that answers like SideLink, at a port of its own. Without a number it never answers. */
  async function answering(runningId: string | null, use: (url: string) => Promise<void>) {
    const other = http.createServer((_request, response) => {
      if (runningId) response.end(JSON.stringify({ ok: true, data: { version: '0.9.0', setupComplete: true, runningId } }));
    });
    await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve));
    try { await use(`http://localhost:${(other.address() as AddressInfo).port}`); } finally {
      other.closeAllConnections();
      await new Promise((resolve) => other.close(resolve));
    }
  }
  const noteIn = (folder: string) => path.join(folder, 'running.json');
  const idIn = (folder: string) => JSON.parse(fs.readFileSync(noteIn(folder), 'utf8')).id;
  const hold = (startedBy: 'npx' | 'desktop' | 'renewal' = 'npx', folder = data) => holdDataFolder(folder, { version: '0.9.0', startedBy });
  /** What stays when one that ran had to end at once. */
  function crash(url: string) {
    const crashing = hold();
    crashing.announce(url);
    const note = fs.readFileSync(noteIn(data));
    crashing.release();
    fs.writeFileSync(noteIn(data), note);
  }

  it('is only the one of this folder, and not whoever answers at its old address', async () => {
    const running = hold();
    await answering(idIn(data), async (url) => {
      running.announce(url);
      expect(await findRunning(data)).toMatchObject({ url, startedBy: 'npx' });
    });
    running.release();
    await answering('of somebody else', async (url) => {
      crash(url);
      expect(await findRunning(data)).toBe(null);
      // To look changes nothing. Whoever takes the folder next takes the note away.
      expect(fs.existsSync(noteIn(data))).toBe(true);
      hold().release();
      expect(fs.existsSync(noteIn(data))).toBe(false);
    });
  }, 20_000);

  it('is not the one of the folder that this one was copied from', async () => {
    const copy = path.join(root, 'copy');
    const running = hold();
    await answering(idIn(data), async (url) => {
      running.announce(url);
      // Not with cpSync: on Windows that ends Node itself when a name has letters like these in it.
      save(copy);
      for (const name of ['running.json', 'running.lock']) fs.copyFileSync(path.join(data, name), path.join(copy, name));
      expect(await findRunning(copy)).toBe(null);
      fs.copyFileSync(noteIn(data), noteIn(copy));
      // The desktop app reads it the same way.
      const removal = await holdData(copy, null, 0);
      expect(fs.existsSync(noteIn(copy))).toBe(false);
      fs.copyFileSync(noteIn(data), noteIn(copy));
      expect(() => hold('desktop', copy)).toThrow(expect.objectContaining({ url: null, startedBy: null }));
      await removal.end(false);
      expect(await findRunning(data)).toMatchObject({ url });
      if (isWindows) return;
      // One that was moved is still the same, and its SideLink goes on.
      fs.renameSync(data, `${data} moved`);
      expect(await findRunning(`${data} moved`)).toMatchObject({ url });
      fs.renameSync(`${data} moved`, data);
    });
    running.release();
  }, 20_000);

  it('has no page any more when it crashed and a removal is at work', async () => {
    save(data);
    crash('http://localhost:4010');
    const removal = await holdData(data, null, 0);
    expect(() => hold('desktop')).toThrow(expect.objectContaining({ url: null, startedBy: null, message: expect.stringContaining('such as a removal') }));
    expect(starter()).toMatchObject({ status: 1, stderr: expect.stringContaining("Something else uses SideLink's data right now") });
    expect(starter('stop')).toMatchObject({ status: 1, stdout: '', stderr: expect.stringContaining("Something else uses SideLink's data right now") });
    await removal.end(false);
    expect(starter('stop')).toMatchObject({ status: 0, stdout: 'SideLink does not run.\n' });
  }, 20_000);

  it('runs for as long as it has the folder, whatever the clock says and however long an answer takes', async () => {
    const running = hold();
    fs.utimesSync(noteIn(data), new Date(0), new Date(0));
    expect(await findRunning(data)).toMatchObject({ id: idIn(data), url: null, isSilent: false });
    await answering(null, async (url) => {
      running.announce(url);
      expect(await findRunning(data)).toMatchObject({ id: idIn(data), url, isSilent: true });
      // Here the test itself would have to answer, so nobody does.
      expect(starter()).toMatchObject({ status: 1, stderr: expect.stringMatching(/already runs on this computer, but it does not answer right now. Nothing was started. Its page: .*\n.*npx sidelink stop/) });
    });
    running.release();
    // One that crashed while it was starting, when the clock was an hour ahead.
    crash('http://localhost:1');
    fs.writeFileSync(noteIn(data), fs.readFileSync(noteIn(data), 'utf8').replace('"http://localhost:1"', 'null'));
    fs.utimesSync(noteIn(data), new Date(Date.now() + 3_600_000), new Date(Date.now() + 3_600_000));
    expect(await findRunning(data)).toBe(null);
  }, 30_000);

  it('can be stopped and seen also when its note names no address', async () => {
    const running = hold();
    running.onStopRequest(() => running.release());
    running.announce('http://:4010');
    expect(await findRunning(data)).toMatchObject({ startedBy: 'npx', isSilent: true });
    await (await stop(data, { id: idIn(data) })).end(false);
    expect(await findRunning(data)).toBe(null);
  }, 20_000);

  it.skipIf(isWindows)('is no desktop app when its mark names no program', async () => {
    fs.mkdirSync(data, { recursive: true });
    for (const number of ['0', '', 'x', '1.5']) {
      fs.symlinkSync(`my-computer-${number}`, path.join(data, 'SingletonLock'));
      expect([number, await isOldAppOpen(data)]).toEqual([number, false]);
      fs.rmSync(path.join(data, 'SingletonLock'));
    }
  });

  it('is not claimed when the folder cannot be locked: then the person reads why', async () => {
    save(data);
    fs.mkdirSync(path.join(data, 'running.lock'));
    await expect(remove({ withData: true })).rejects.toThrow(/^SideLink cannot use .* for its data: running\.lock there is not from SideLink\. Nothing was changed\./);
    expect(() => hold()).toThrow(/running\.lock is not from SideLink/);
    expect(fs.readdirSync(data).sort()).toEqual(['running.lock', 'sidelink.sqlite', 'uploads']);
  });

  it('can be a renewal from a terminal, which everybody waits for', async () => {
    save(data);
    const renewal = hold('renewal');
    await expect(remove({ withData: true })).rejects.toThrow('SideLink renews an app right now, so nothing was changed.\nWait until that is done, then run this again.');
    expect(fs.readdirSync(data)).toEqual(expect.arrayContaining(['running.json', 'sidelink.sqlite', 'uploads']));
    renewal.release();
  });

  it('can be a desktop app from before 0.9.0, which Electron\'s own mark tells, also when this folder is another one', async () => {
    const usual = usualDataFolder();
    fs.mkdirSync(usual, { recursive: true });
    let file = 0;
    // On Windows the app keeps this file for itself, and elsewhere a link names its number.
    if (isWindows) file = fs.openSync(path.join(usual, 'lockfile'), fs.constants.O_RDWR | fs.constants.O_CREAT | 0x10000000);
    else fs.symlinkSync(`my-computer-${process.pid}`, path.join(usual, 'SingletonLock'));
    for (const folder of [usual, path.join(root, 'of my own')]) {
      data = folder;
      save(data);
      vi.stubEnv('SIDELINK_DATA_DIR', data);
      expect(await findRunning(data)).toBe(null);
      expect(await isOldAppOpen(data)).toBe(true);
      // What starts at login asks the server and not the starter.
      expect(() => hold()).toThrow(OldAppError);
      for (const [words, says] of [[[], 'Nothing was started.\nQuit the app, then run this again. If you do not see it, open it once and quit it.'], [['stop'], 'Quit it there.'], [['remove', '--with-data'], 'Nothing was deleted.\nQuit the app']] as const) {
        expect(starter(...words)).toMatchObject({ status: 1, stderr: expect.stringContaining(says) });
      }
      expect(fs.existsSync(path.join(data, 'sidelink.sqlite'))).toBe(true);
    }
    // A newer app says by its lock which folder it has, so the other one is free.
    const newer = hold('desktop', usual);
    expect(await isOldAppOpen(data)).toBe(false);
    hold().release();
    await remove({ withData: true });
    expect(fs.existsSync(data)).toBe(false);
    newer.release();
    // One that crashed can leave its mark.
    if (isWindows) fs.closeSync(file);
    else {
      fs.rmSync(path.join(usual, 'SingletonLock'));
      fs.symlinkSync(`my-computer-${spawnSync(process.execPath, ['-e', '']).pid}`, path.join(usual, 'SingletonLock'));
    }
    expect(await isOldAppOpen(data)).toBe(false);
    hold().release();
  }, 40_000);
});

it.skipIf(isWindows)('has stopped, and did not fail, when Ctrl+C comes while SideLink is still starting', async () => {
  const { version } = require('../package.json');
  const starts = path.join(root, 'starts');
  markFolder(programs());
  fs.mkdirSync(programs(version));
  fs.writeFileSync(programs('current'), `${version}\n`);
  fs.symlinkSync(process.execPath, programs(version, NODE));
  fs.writeFileSync(programs(version, 'start.js'), `process.once('disconnect', () => process.exit(0)); require('fs').writeFileSync(${JSON.stringify(starts)}, '');`);
  makeStarter(path.join(root, 'starter'), {});

  const starter = spawn(process.execPath, [path.join(root, 'starter', 'sidelink.js')], { stdio: ['ignore', 'pipe', 'inherit'] });
  let output = '';
  starter.stdout.on('data', (chunk: Buffer) => { output += chunk; });
  const ended = new Promise((resolve) => starter.once('exit', resolve));
  await vi.waitFor(() => expect(fs.existsSync(starts)).toBe(true), 10_000);
  // As a removal in another window does it.
  fs.rmSync(programs('last-start.log'));
  starter.kill('SIGINT');
  expect(await ended).toBe(0);
  expect(output).toBe('Starting SideLink\n\nSideLink has stopped.\n');
});

describe('what somebody types', () => {
  it('is taken at its word: a folder behind a command is not what it is about, so nothing happens to either', () => {
    const [chosen, typed] = ['chosen', 'typed'].map((name) => path.join(root, name));
    for (const folder of [chosen, typed]) {
      fs.mkdirSync(folder);
      fs.writeFileSync(path.join(folder, 'sidelink.sqlite'), 'accounts');
    }
    vi.stubEnv('SIDELINK_DATA_DIR', chosen);
    const wrong = [
      ['remove', typed, '--with-data'], ['remove', '--with-data', typed], ['remove', '--with-dat'], ['remove', '--with-data', '--no-open'],
      ['stop', typed], ['stop', '--with-data'], ['login', 'of'], ['login', 'off', typed], ['password', 'owner', typed],
      ['--with-data'], ['--no-opne'], ['start', typed], [typed], ['toString'],
    ];
    for (const words of wrong) {
      const { status, stderr, stdout } = starter(...words);
      expect(status, words.join(' ')).toBe(1);
      expect(stderr, words.join(' ')).toMatch(/does not know ".+"\. Nothing was changed\.\n/);
      expect(stdout, words.join(' ')).toBe('');
      for (const folder of [chosen, typed]) expect(fs.readdirSync(folder), words.join(' ')).toEqual(['sidelink.sqlite']);
    }
    expect(starter('remove', typed, '--with-data').stderr).toBe([
      `npx sidelink remove does not know "${typed}". Nothing was changed.`,
      `This would be about ${inWords(chosen).replaceAll('\0', ' ')}. For another folder, set SIDELINK_DATA_DIR to it first.`,
      'What you can type: npx sidelink help',
      '',
    ].join('\n'));
    // Only somebody who can have meant a folder reads about folders.
    for (const [words, isAbout] of [[['remove', '--with-dat'], false], [['uninstall'], false], [[typed], true], [['stop', 'typed'], true]] as const) {
      expect(starter(...words).stderr.includes('SIDELINK_DATA_DIR'), words.join(' ')).toBe(isAbout);
    }
    expect(starter('remove', '--help')).toMatchObject({ status: 0, stdout: expect.stringContaining('Usage: npx sidelink') });
    expect(starter('login').status).toBe(0);
  });
});

describe('this computer', () => {
  it('knows which version is older', () => {
    expect([isOlder('0.9.0', '0.10.0'), isOlder('0.10.0', '0.9.9'), isOlder('0.9.0', '0.9.0'), isOlder('2.36', '2.39'), isOlder('0', '2.39')])
      .toEqual([true, false, false, true, true]);
  });

  it('says in words when SideLink cannot run here', () => {
    expect(() => fileForThisComputer({ files: {} })).toThrow('Intel or AMD processor');
    const every = (file: object) => Object.fromEntries(['darwin-arm64', `${process.platform}-${process.arch}`].map((name) => [name, file]));
    expect(() => fileForThisComputer({ files: every({ glibc: '99.0' }) })).toThrow('Ubuntu 24.04, Debian 13');
  });

  it.runIf(process.platform === 'darwin')('needs macOS 13', () => {
    const files = { 'darwin-arm64': { url: 'here' }, 'darwin-x64': { url: 'here' } };
    const release = vi.spyOn(os, 'release').mockReturnValue('21.6.0'); // macOS 12
    expect(() => fileForThisComputer({ files })).toThrow('SideLink needs macOS 13 or newer');
    release.mockReturnValue('22.0.0');
    expect(fileForThisComputer({ files })).toEqual({ url: 'here' });
  });
});

/** What the systems would answer, without touching this computer. Windows keeps one line for each name. */
function madeUpRegistry() {
  const lines = new Map<string, string>();
  system.mockImplementation(((_program: string, [what, key, ...words]: string[]) => {
    const after = (flag: string) => words[words.indexOf(flag) + 1];
    const id = `${key} ${words.includes('/v') ? after('/v') : ''}`;
    if (what === 'add') lines.set(id, after('/d'));
    if (what === 'delete') return { status: lines.delete(id) ? 0 : 1, stderr: '' };
    if (what === 'query') {
      const found = [...lines].filter(([name, value]) => name.startsWith(`${key} `) && (!words.includes('/f') || value === after('/f')));
      return { status: found.length > 0 || !words.includes('/f') ? 0 : 1, stderr: '', stdout: `\r\n${key}\r\n${found.map(([name, value]) => `    ${name.slice(key!.length + 1)}    REG_SZ    ${value}\r\n`).join('')}` };
    }
    return { status: 0, stderr: '' };
  }) as never);
  return lines;
}

describe('the start at login', () => {
  const other = () => path.join(root, 'another folder');
  const entry = (lines: Map<string, string>) => (isWindows ? [...lines.values()].join() : fs.existsSync(login.where()) ? fs.readFileSync(login.where(), 'utf8') : '');

  it('is one entry for this person, and gone afterwards', async () => {
    const lines = madeUpRegistry();
    await installNow('0.9.0');
    expect([login.isOn(data), login.isTaken(data)]).toEqual([false, false]);
    login.turnOn(data);
    expect([login.isOn(data), login.isTaken(data)]).toEqual([true, false]);
    expect(entry(lines)).toContain(path.join(fs.realpathSync.native(programs()), 'SideLink'));
    login.turnOff(data);
    expect(login.isOn(data)).toBe(false);
    expect(entry(lines)).toBe('');
  });

  it('of another folder is left alone by this one: not shown, replaced, ended or deleted', async () => {
    const lines = madeUpRegistry();
    markFolder(path.join(other(), 'programs'));
    login.turnOn(other());
    const before = entry(lines);
    await installNow('0.9.0');
    save(data);
    expect([login.isOn(data), login.isTaken(data)]).toEqual([false, true]);
    expect(() => login.turnOn(data)).toThrow('Another SideLink folder on this computer starts at login already');
    login.turnOff(data);
    system.mockClear();
    await remove({ withData: true });
    expect(said.join()).not.toContain('starts it when you log in');
    expect(system.mock.calls.filter(([, [what]]: any) => ['bootout', 'delete'].includes(what))).toEqual([]);
    expect(entry(lines)).toBe(before);
    expect(login.isOn(other())).toBe(true);
  });

  it('says in words when Windows cannot even run what changes it', () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    markFolder(programs());
    system.mockImplementation(((_program: string, [what]: string[]) => (what === 'add' ? { error: new Error('spawn reg ENOENT'), status: null, stderr: null } : { status: 0, stdout: '' })) as never);
    expect(() => login.turnOn(data)).toThrow('Windows did not change what starts at login: spawn reg ENOENT');
  });

  it.runIf(isWindows)('goes by its name and its command together, and by what Windows really said', async () => {
    const lines = madeUpRegistry();
    const run = String.raw`HKCU\Software\Microsoft\Windows\CurrentVersion\Run`;
    await installNow('0.9.0');
    login.turnOn(data);
    const ours = lines.get(`${run} SideLink`)!;
    // Somebody gave our line another name, and our name is now the one of another folder.
    lines.set(`${run} SideLink of mine`, ours);
    lines.set(`${run} SideLink`, 'another folder');
    expect([login.isOn(data), login.isTaken(data)]).toEqual([false, true]);
    login.turnOff(data);
    login.forget(data);
    expect([...lines.values()]).toEqual(expect.arrayContaining([ours, 'another folder']));

    // As a real Windows says it, in English and in German.
    const answers = (list: object, around: object) => system.mockImplementation(((_program: string, [, key]: string[]) => (key === run ? list : around)) as never);
    const denied = { status: 1, stdout: '', stderr: 'FEHLER: Zugriff verweigert\r\r\n' };
    const missing = { status: 1, stdout: '', stderr: 'ERROR: The system was unable to find the specified registry key or value.\r\n' };
    const around = (...names: string[]) => ({ status: 0, stderr: '', stdout: names.map((name) => `HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\${name}\r\n`).join('') });
    answers(missing, around('Explorer', 'RunOnce'));
    expect([login.isOn(data), login.isTaken(data)]).toEqual([false, false]);
    for (const [list, all] of [[denied, around('Run', 'RunOnce')], [denied, denied], [{ error: new Error('spawnSync reg ENOENT'), status: null, stdout: null, stderr: null }, {}]] as const) {
      answers(list, all);
      expect(() => login.isOn(data)).toThrow('SideLink cannot see what starts at login on this computer');
      expect(() => login.turnOn(data)).toThrow('Nothing was changed.');
    }
  });

  it('is not taken for missing when it cannot be read: nothing is changed there, and a removal says where to look', async () => {
    await installNow('0.9.0');
    save(data);
    if (isWindows) system.mockReturnValue({ status: 1, stdout: '', stderr: 'ERROR: Access is denied.' });
    else fs.mkdirSync(login.where(), { recursive: true });
    expect(() => login.turnOff(data)).toThrow('SideLink cannot see what starts at login on this computer');
    await remove({ withData: true });
    expect(said.at(-2)).toBe(`SideLink could not see whether it starts at login. If it does, take this away: ${inWords(login.where())}`.replaceAll('\0', ' '));
    expect(said.at(-1)).toBe('SideLink is off this computer, and its folder is gone.');
    if (!isWindows) expect(fs.existsSync(login.where())).toBe(true);
  });

  it.runIf(process.platform === 'darwin')('ends only the job that macOS started from this folder', async () => {
    await installNow('0.9.0');
    login.turnOn(data);
    for (const [folder, calls] of [[other(), 0], [data, 1]] as const) {
      login.turnOn(data);
      system.mockReset().mockReturnValue({ status: 0, stdout: `program = ${path.join(folder, 'programs', 'SideLink')}\n` });
      login.forget(data);
      expect(system.mock.calls.filter(([, [what]]: any) => what === 'bootout')).toHaveLength(calls);
    }
  });
});

describe('removing', () => {
  it('keeps accounts and apps unless told otherwise', async () => {
    await installNow('0.9.0');
    save(data);
    await remove({ withData: false });
    expect(fs.readdirSync(data).sort()).toEqual(['running.lock', 'sidelink.sqlite', 'uploads']);
    expect(said.at(-1)).toContain('Your accounts and apps are still in');
    await remove({ withData: true });
    expect(fs.existsSync(data)).toBe(false);
    await remove({ withData: true });
    expect(said.at(-1)).toBe('SideLink is not on this computer.');
  });

  /** Every file in a folder with what is in it, and who may open it. */
  const everything = (folder: string) => Object.fromEntries((fs.readdirSync(folder, { recursive: true }) as string[]).sort().map((name) => {
    const stat = fs.lstatSync(path.join(folder, name));
    return [name, [stat.mode, stat.isFile() ? fs.readFileSync(path.join(folder, name), 'utf8') : 'folder']];
  }));
  /** What people have under names that SideLink uses too. */
  function fillWithOwnFiles(folder: string) {
    for (const name of ['letter.txt', 'programs/holiday/itinerary', 'programs/0.9.0/notes', 'uploads/family.jpg', 'uploads/app.ipa', 'anisette recipes.txt', 'running.jsonl', 'corrupt-backups/disk.img', 'Cache/mine']) {
      fs.mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
      fs.writeFileSync(path.join(folder, name), `my ${name}`);
    }
    fs.chmodSync(folder, 0o755);
  }

  it('never touches a folder that SideLink did not make, and does not start there', async () => {
    data = path.join(root, 'Documents');
    vi.stubEnv('SIDELINK_DATA_DIR', data);
    fillWithOwnFiles(data);
    const before = everything(data);
    for (const withData of [false, true]) await remove({ withData });
    expect(said).toEqual(Array(2).fill(`SideLink is not in ${inWords(data)}.`.replaceAll('\0', ' ')));
    makeStarter(path.join(root, 'starter'), {});
    const { status, stderr } = spawnSync(process.execPath, [path.join(root, 'starter', 'sidelink.js')], { encoding: 'utf8' });
    expect([status, stderr]).toEqual([1, expect.stringMatching(/because it has other things in it. Nothing was changed.\nSet SIDELINK_DATA_DIR to a new or an empty folder.\n$/)]);
    expect(everything(data)).toEqual(before);
    expect(fs.statSync(data).mode & 0o777).toBe(isWindows ? 0o666 : 0o755);
  });

  it('refuses a home, a file, the top of a disk, a link to other things and an empty setting', () => {
    const [link, file, empty] = ['link', 'file', 'empty'].map((name) => path.join(root, name)) as [string, string, string];
    fs.mkdirSync(empty);
    fs.symlinkSync(empty, link, 'junction');
    fs.writeFileSync(file, '');
    for (const [folder, reason] of [[root, 'has other things in it'], [file, 'cannot use'], [path.parse(root).root, 'has other things in it']]) expect(() => checkFolder(folder)).toThrow(reason);
    for (const folder of [empty, link, path.join(root, 'new'), usualDataFolder()]) checkFolder(folder);
    // What a first start leaves that was cut off.
    fs.mkdirSync(path.join(empty, 'programs'));
    fs.writeFileSync(path.join(empty, `window-1-${crypto.randomUUID()}`), '');
    fs.writeFileSync(path.join(empty, 'running.lock'), '');
    checkFolder(empty);
    // A folder of somebody else with the same name, and a file that only looks like one of those.
    for (const name of ['programs/notes.txt', `window-1-${KEY_NUMBER}`, 'running.lock']) {
      fs.writeFileSync(path.join(empty, name), 'a letter');
      for (const folder of [empty, link]) expect(() => checkFolder(folder), name).toThrow('has other things in it');
      fs.rmSync(path.join(empty, name));
    }
    // One that SideLink used before goes on, also behind a link and with other things in it.
    save(empty);
    fs.writeFileSync(path.join(empty, 'notes.txt'), 'a letter');
    checkFolder(link);
    for (const setting of ['', '  ']) {
      vi.stubEnv('SIDELINK_DATA_DIR', setting);
      expect(dataFolder).toThrow('SIDELINK_DATA_DIR is set, but it is empty');
    }
  });

  it('asks in the usual place whose the files are, and speaks of another folder only for another program', () => {
    // The desktop app was opened once, and never got as far as its window.
    for (const name of ['Cache/one', 'Code Cache/one', 'Local State', 'Preferences', 'blob_storage/one']) {
      fs.mkdirSync(path.dirname(path.join(data, name)), { recursive: true });
      fs.writeFileSync(path.join(data, name), '{}');
    }
    const { status, stderr } = starter();
    expect([status, stderr]).toEqual([1, [
      `SideLink cannot tell whose files are in ${inWords(data).replaceAll('\0', ' ')}: ${fs.readdirSync(data).slice(0, 3).join(', ')} and 2 more. Nothing was changed.`,
      'If you have the SideLink desktop app, open it once and quit it, then run this again.',
      'If you do not have it any more, rename that folder, then run this again.',
      'If another program needs that folder, set SIDELINK_DATA_DIR to a new one.',
      '',
    ].join('\n')]);
    // The size of its window shows that the app was here, also after a removal that left only the window.
    fs.writeFileSync(path.join(data, 'window-state.json'), JSON.stringify({ x: 0, y: 0, width: 1360, height: 900, isMaximized: false }, null, 2));
    checkFolder(data);
  });

  it('takes only what SideLink wrote from a folder of today that has more in it, and names the rest', async () => {
    data = path.join(root, 'Documents');
    vi.stubEnv('SIDELINK_DATA_DIR', data);
    fillWithOwnFiles(data);
    fs.rmSync(programs(), { recursive: true });
    const before = everything(data);
    save(data, { ['0a'.repeat(16)]: 'an app', 'helper-1700000000000.ipa': 'the iPhone app' });
    await installNow('0.9.0');
    fs.writeFileSync(programs('mine.txt'), 'mine');
    await remove({ withData: true });
    fs.rmSync(programs('mine.txt'));
    fs.rmdirSync(programs());
    expect(everything(data)).toEqual(before);
    expect(said.at(-2)).toMatch(/^These are still in .*Documents: /);
    for (const name of ['Cache', 'anisette recipes.txt', 'letter.txt', 'uploads']) expect(said.at(-2)).toContain(name);
    expect(said.at(-1)).toBe('They are not from SideLink, or it cannot tell.');
  });

  it('leaves the window of the desktop app to the desktop app, and the next start goes on there', async () => {
    const ofWindow = ['Cache/Cache_Data/one', 'Cookies', 'Local State', 'Network/one'];
    save(data);
    for (const name of ofWindow) {
      fs.mkdirSync(path.dirname(path.join(data, name)), { recursive: true });
      fs.writeFileSync(path.join(data, name), 'of the window');
    }
    fs.writeFileSync(path.join(data, 'window-state.json'), JSON.stringify({ x: 0, y: 0, width: 1360, height: 900, isMaximized: false }, null, 2));
    await remove({ withData: true });
    expect(fs.readdirSync(data).sort()).toEqual(['Cache', 'Cookies', 'Local State', 'Network', 'window-state.json']);
    expect(said.at(-1)).toBe('They belong to the window of the desktop app, or are not from SideLink. If you do not have that app any more, you can delete the folder yourself.');
    await remove({ withData: true });
    expect(said.at(-1)).toBe('SideLink is not on this computer.');
    await installNow('0.9.0');
    await remove({ withData: true });
    expect(fs.readdirSync(data)).toHaveLength(5);
  });

  it('knows a folder by its damaged database that was put aside, and says what it is', async () => {
    const backup = path.join(data, 'corrupt-backups', 'sidelink.sqlite.2026-12-31T10-00-00-000Z');
    fs.mkdirSync(path.dirname(backup), { recursive: true });
    fs.writeFileSync(backup, 'a letter');
    await remove({ withData: true });
    expect(said.at(-1)).toBe('SideLink is not on this computer.');
    save(path.join(root, 'damaged'));
    fs.copyFileSync(path.join(root, 'damaged', 'sidelink.sqlite'), backup);
    fs.writeFileSync(path.join(data, 'apple-identity.json'), JSON.stringify({ host: 'made up', identity: 'made up', routing: '1', client: {}, madeAt: '2026-12-31', takenAt: null }, null, 2));
    checkFolder(data);
    await remove({ withData: true });
    expect(said).toContain('A damaged database of SideLink is here, which SideLink put aside:');
    expect(fs.existsSync(data)).toBe(false);
  });

  const appFile = '0a'.repeat(16);

  it.skipIf(isWindows || process.getuid?.() === 0)('says which folder it may not read, and keeps the key for what is in it', async () => {
    save(data, { [appFile]: 'an app' });
    fs.writeFileSync(path.join(data, '.master-key.fp'), keyMark());
    fs.chmodSync(path.join(data, 'uploads'), 0);
    await expect(remove({ withData: true })).rejects.toThrow('uploads could not be deleted (EACCES)');
    expect(fs.readdirSync(data)).toEqual(expect.arrayContaining(['.master-key.fp', 'sidelink.sqlite', 'uploads']));
    fs.chmodSync(path.join(data, 'uploads'), 0o700);
    await remove({ withData: true });
    expect(fs.existsSync(data)).toBe(false);
  });

  it('says that the folder is gone, and never that nothing is left', async () => {
    save(data);
    await remove({ withData: true });
    expect(said.at(-1)).toBe('SideLink is off this computer, and its folder is gone.');
    // An app file that the database knows is not here, so the person chose another folder.
    save(data, { [appFile]: 'an app' });
    fs.rmSync(path.join(data, 'uploads'), { recursive: true });
    await remove({ withData: true });
    expect(said.at(-1)).toContain('with SIDELINK_UPLOAD_DIR, that one stays too');
  });

  it.skipIf(isWindows)('names a file that it cannot delete, and gets to the end the next time', async () => {
    await installNow('0.9.0');
    save(data, { [appFile]: 'an app', ['0b'.repeat(16)]: 'another' });
    fs.writeFileSync(path.join(data, '.master-key.fp'), keyMark());
    fs.chmodSync(path.join(data, 'uploads'), 0o500);
    // Windows waits for a file that is in use, so the first one is enough.
    const rm = vi.spyOn(fs.promises, 'rm');
    await expect(remove({ withData: true })).rejects.toThrow(/uploads.* could not be deleted \(E[A-Z]+\), so some of SideLink is still there.\nClose the program that uses it, then run this again./);
    expect(rm).toHaveBeenCalledTimes(1);
    rm.mockRestore();
    // Its own Node is still found, although nothing can start from there any more.
    expect([installedVersion(data), anyProgram(data)?.node]).toEqual([null, programs('0.9.0', NODE)]);
    fs.chmodSync(path.join(data, 'uploads'), 0o700);
    await remove({ withData: true });
    expect(fs.existsSync(data)).toBe(false);
  });

  /** Files, folders, and links as links. */
  const put = (folder: string, names: string[]) => {
    for (const name of names) {
      fs.mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
      fs.writeFileSync(path.join(folder, name), name);
    }
  };

  it('waits for a file that Windows still holds on to, and not in a way that multiplies', async () => {
    save(data);
    const busy = Object.assign(new Error('busy'), { code: 'EBUSY' });
    const rm = vi.spyOn(fs.promises, 'rm').mockRejectedValueOnce(busy).mockRejectedValueOnce(busy);
    await remove({ withData: true });
    expect(rm.mock.calls).toEqual(Array(3).fill([path.join(data, 'sidelink.sqlite.deleted'), { force: true }]));
    expect(fs.existsSync(data)).toBe(false);
  });

  it('never touches the folder that somebody chose for app files, also when nobody says any more that it was chosen', async () => {
    for (const isSaid of [true, false]) {
      // After a reset, the number of the next key is there.
      for (const [clear, left] of [[() => remove({ withData: true }), ['Cache']], [() => resetData(data), ['.master-key.fp', 'Cache']]] as const) {
        const chosen = path.join(data, 'Cache', 'my archive');
        save(data, { [appFile]: 'an app' });
        fs.renameSync(path.join(data, 'uploads'), path.join(data, 'moved'));
        fs.mkdirSync(path.dirname(chosen));
        fs.renameSync(path.join(data, 'moved'), chosen);
        fs.writeFileSync(path.join(chosen, 'letter.txt'), 'a letter');
        vi.stubEnv('SIDELINK_UPLOAD_DIR', isSaid ? chosen : undefined);
        await clear();
        expect(fs.readdirSync(chosen).sort()).toEqual([appFile, 'letter.txt']);
        expect(fs.readdirSync(data).filter((name) => name !== 'running.lock').sort()).toEqual(left);
        fs.rmSync(data, { recursive: true });
      }
    }
  });

  it('neither deletes nor starts anything in a folder "programs" that SideLink did not make, also not behind a link', async () => {
    const mine = ['programs/0.9.0/start.js', `programs/0.9.0/${NODE}`, 'programs/current', 'programs/tmp/notes', 'programs/SideLink'];
    const elsewhere = path.join(root, 'elsewhere');
    await installNow('0.9.0');
    fs.renameSync(programs(), elsewhere);
    const before = allOf(elsewhere);
    for (const isLink of [false, true]) {
      fs.rmSync(data, { recursive: true, force: true });
      save(data);
      if (isLink) fs.symlinkSync(elsewhere, programs(), 'junction');
      else put(data, mine);
      fs.writeFileSync(path.join(isLink ? elsewhere : programs(), 'current'), '0.9.0');
      expect([installedVersion(data), anyProgram(data)]).toEqual([null, undefined]);
      await expect(installNow('0.9.0')).rejects.toThrow(/programs is not from SideLink[^]*Rename it, then try again/);
      await remove({ withData: true });
      expect(fs.readdirSync(data)).toEqual(['programs']);
      if (!isLink) expect(allOf(data).filter((name) => mine.includes(name))).toEqual([...mine].sort());
      expect(said.at(-2)).toMatch(/These are still in .*: programs$/);
    }
    expect(allOf(elsewhere)).toEqual(before);
  });

  it.skipIf(isWindows)('keeps the key when the database is only a link, because the real one still needs it', async () => {
    save(path.join(root, 'real'));
    const real = path.join(root, 'real', 'sidelink.sqlite');
    fs.mkdirSync(data, { recursive: true });
    fs.writeFileSync(path.join(data, '.master-key.fp'), keyMark());
    fs.symlinkSync(real, path.join(data, 'sidelink.sqlite'));
    const says = /sidelink\.sqlite is only a link\. [^]* so nothing was deleted\./;
    await installNow('0.9.0');
    login.turnOn(data);
    await expect(remove({ withData: true })).rejects.toThrow(says);
    // Every reason to refuse comes before the first thing that goes.
    expect([installedVersion(data), login.isOn(data)]).toEqual(['0.9.0', true]);
    await expect(resetData(data)).rejects.toThrow(says);
    expect(fs.readdirSync(data)).toEqual(expect.arrayContaining(['.master-key.fp', 'sidelink.sqlite']));
    expect(fs.existsSync(real)).toBe(true);
    // SideLink itself works with it.
    holdDataFolder(data, { version: '0.9.0', startedBy: 'npx' }).release();
  });

  it.skipIf(isWindows)('keeps both places in one piece when the data is on another disk, so each can be copied', () => {
    const real = path.join(root, 'on another disk', 'my own.sqlite');
    save(data);
    fs.mkdirSync(path.dirname(real));
    fs.renameSync(path.join(data, 'sidelink.sqlite'), real);
    fs.symlinkSync(real, path.join(data, 'sidelink.sqlite'));
    makeStarter(path.join(root, 'starter'), {});
    const narrow = path.join(root, 'narrow.cjs');
    fs.writeFileSync(narrow, "Object.defineProperty(process.stdout, 'columns', { value: 40 });");
    const { status, stdout, stderr } = spawnSync(process.execPath, ['--require', path.resolve(__dirname, 'support/no-system.cjs'), '--require', narrow, path.join(root, 'starter', 'sidelink.js'), 'remove', '--with-data'], { encoding: 'utf8' });
    expect([status, stdout]).toEqual([1, '']);
    // The home of this person is written as ~.
    for (const place of [path.join(data, 'sidelink.sqlite'), real]) expect(stderr.split('\n')).toContainEqual(expect.stringContaining(place.replace(root, '~')));
  });

  it('counts what the Finder of a Mac leaves in a folder as nothing', async () => {
    put(data, ['.DS_Store', 'programs/.DS_Store']);
    await installNow('0.9.0');
    save(data);
    put(data, ['uploads/.DS_Store']);
    await remove({ withData: true });
    expect(said.at(-1)).toBe('SideLink is off this computer, and its folder is gone.');
    expect(fs.existsSync(data)).toBe(false);
  });

  it('takes its turn before it asks, so no first start can begin meanwhile', async () => {
    save(data);
    let other: Promise<string> | undefined;
    vi.mocked(console.log).mockImplementation((text = '') => {
      said.push(text);
      if (!text.startsWith('Your SideLink login')) return;
      // It may still come next, once everything is gone.
      other = takeTurn(data).then((turn) => {
        const seen = fs.existsSync(path.join(data, 'sidelink.sqlite')) ? 'works beside the removal' : 'comes next';
        void turn.end();
        return seen;
      }, (error: Error) => error.message);
    });
    await remove({ withData: true });
    expect(await other).toMatch(/^comes next$|^Another window is changing SideLink right now/);
    expect(fs.existsSync(path.join(data, 'sidelink.sqlite'))).toBe(false);
  });

  it('leaves nothing behind when somebody presses Ctrl+C at the question', async () => {
    save(data);
    const window = spawn(process.execPath, ['-e', `require(${JSON.stringify(path.resolve(__dirname, '..', 'npx', 'lib', 'turn.js'))}).inTurn(${JSON.stringify(data)}, () => process.exit(130));`], { stdio: 'inherit' });
    expect(await new Promise((resolve) => window.once('exit', resolve))).toBe(130);
    expect(fs.readdirSync(data).sort()).toEqual(['sidelink.sqlite', 'uploads']);
  });

  it('says that copies are lost too, but only when the key goes with the data', async () => {
    save(data);
    vi.stubEnv('SIDELINK_DISABLE_KEYCHAIN', undefined);
    for (const name of ['VITEST', 'SIDELINK_SMOKE_TEST', 'SIDELINK_UI_TEST']) vi.stubEnv(name, '');
    const says = async () => {
      said = [];
      expect(await ask(data, true)).toBe(true);
      return said.join().includes('Copies and backups of this folder cannot be opened after that.');
    };
    for (const [more, isSaid] of [[` ${KEY_NUMBER}`, true], ['', false], [' none', false], [" ');evil('", false]] as const) {
      fs.writeFileSync(path.join(data, '.master-key.fp'), keyMark(more));
      expect(await says(), more).toBe(isSaid);
    }
    fs.writeFileSync(path.join(data, '.master-key.fp'), keyMark(` ${KEY_NUMBER}`));
    vi.stubEnv('SIDELINK_DISABLE_KEYCHAIN', '1');
    expect(await says()).toBe(false);
  });

  describe('the key', () => {
    const own = `master-key-${KEY_NUMBER}`;
    /** A key store with these entries, and what deletes one on this system. */
    function keyStore(accounts: string[], refuses = false) {
      const entries = new Set(accounts);
      const run = vi.fn((_program: string, words: string[]) => {
        const account = words.join(' ').match(/master-key(-[\da-f-]{36})?/)?.[0] ?? '';
        return Promise.resolve({ status: refuses ? 1 : entries.delete(account) ? 0 : 44 });
      });
      return { entries, run };
    }
    const write = (text: string) => fs.writeFileSync(path.join(data, '.master-key.fp'), text);
    const program = { node: 'SideLink', folder: '.' };
    /** The made-up one cannot run. This one can, and it has the part that asks the key store. */
    function makeItRun() {
      fs.rmSync(programs('0.9.0', NODE));
      if (isWindows) fs.linkSync(process.execPath, programs('0.9.0', NODE));
      else fs.writeFileSync(programs('0.9.0', NODE), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`, { mode: 0o755 });
      fs.mkdirSync(programs('0.9.0', 'node_modules'));
      fs.writeFileSync(programs('0.9.0', 'node_modules', 'keytar.js'), 'exports.deletePassword = async () => true;');
    }
    /** As a removal does it. Returns what the person reads. */
    async function forget({ run }: { run: ReturnType<typeof keyStore>['run'] }) {
      const { kind } = readMark(data);
      return aboutKey(kind, (await deleteData(data, [], (entry: string) => deleteEntry(entry, program, run))).keysLeft, program, false);
    }
    beforeEach(() => {
      fs.mkdirSync(data, { recursive: true });
      vi.stubEnv('SIDELINK_DISABLE_KEYCHAIN', undefined);
      vi.stubEnv('VITEST', '');
    });

    it('goes when only this folder has it, and another folder keeps its own', async () => {
      write(keyMark(` ${KEY_NUMBER}`));
      const store = keyStore(['master-key', own, 'master-key-of-another']);
      expect(await forget(store)).toBe(null);
      expect([...store.entries]).toEqual(['master-key', 'master-key-of-another']);
      expect(fs.readdirSync(data)).toEqual([]);
    });

    it('stays when older folders share it, and the person reads how to take it away', async () => {
      write(keyMark());
      const store = keyStore(['master-key']);
      expect(await forget(store)).toMatch(/All SideLink folders from before 0\.9\.0 share it, and so do their copies and backups, so it stays\. Once you need none of them[^]*(security|cmdkey|secret-tool)/);
      expect([...store.entries]).toEqual(['master-key']);
      expect(fs.readdirSync(data)).toEqual([]);
    });

    it('is noted when the key store does not let go of it, so the next removal tries again', async () => {
      write(keyMark(` ${KEY_NUMBER}`));
      expect(await forget(keyStore([own], true))).toMatch(new RegExp(`still in your computer's key store\\. It can still open copies and backups of the folder\\.\nSideLink has noted it in the folder\\. Run this again to try once more, or delete it with:\n.*${own}$`));
      // Nothing that comes later ever gets this key again.
      expect(readMark(data)).toMatchObject({ isThere: true, kind: 'none', own: null, old: [own] });
      expect(hasData(data)).toBe(true);
      // `npx sidelink remove` comes back to it without a question.
      expect(await ask(data, false)).toBe(true);
      expect(await forget(keyStore([own]))).toBe(null);
      expect(hasData(data)).toBe(false);
    });

    it('is not taken without a question when the data is not here any more, because a backup can need it', async () => {
      write(keyMark(` ${KEY_NUMBER}`));
      await remove({ withData: false });
      expect(said).toContain('The key to SideLink data that is not here any more is still here. A copy or a backup of that data needs it:');
      expect(said).toContain('It stays. To delete it too: npx sidelink remove --with-data');
      expect(said.at(-1)).toMatch(/^SideLink is off this computer\. The key to your data is still in .*\. To delete it too, run this again\.$/);
      expect(readMark(data)).toMatchObject({ kind: 'own', own });
    });

    it('is not called all that is left when a database is there that nobody can read', async () => {
      write(keyMark(` ${KEY_NUMBER}`));
      fs.writeFileSync(path.join(data, 'sidelink.sqlite'), 'zeros');
      await expect(remove({ withData: true })).rejects.toThrow('or SideLink cannot tell whose it is. So nothing was deleted.');
      // A removal that refuses announces nothing before.
      expect(said).toEqual([]);
      await remove({ withData: false });
      expect(said).toContain('Your SideLink login, Apple Accounts, apps and keys are here:');
      expect(said.join()).not.toContain('not here any more');
      expect(readMark(data)).toMatchObject({ kind: 'own', own });
    });

    it.each([['the shared one', ''], ['none in the key store', ' none']])('needs no question when only the note about it is left: %s', async (_which, more) => {
      write(keyMark(more));
      await remove({ withData: false });
      expect(said.join()).not.toContain('To delete');
      expect(fs.existsSync(data)).toBe(false);
    });

    // From here, a key store that is not there and one that refuses look the same.
    it.each([['is missing', true], ['refuses', true], ['came later', false]])('is not spoken of when nothing was locked with it, and the key store %s', async (_which, refuses) => {
      write(keyMark(` none ${KEY_NUMBER}`));
      const store = keyStore([], refuses);
      expect(await forget(store)).toBe(null);
      // One try, and then the folder needs no note about it.
      expect(store.run).toHaveBeenCalledTimes(1);
      expect(fs.readdirSync(data)).toEqual([]);
    });

    it('goes too when it came into the key store too late to be used', async () => {
      write(keyMark(` none ${KEY_NUMBER}`));
      const store = keyStore([own]);
      expect(await forget(store)).toBe(null);
      expect([...store.entries]).toEqual([]);
    });

    it('is not spoken of when this folder never had one in the key store', async () => {
      write(keyMark(' none'));
      const store = keyStore(['master-key']);
      expect(await forget(store)).toBe(null);
      expect(store.run).not.toHaveBeenCalled();
    });

    it('is not asked for when a setting says so, and the person reads which one stays', async () => {
      write(keyMark(` ${KEY_NUMBER}`));
      save(data);
      vi.stubEnv('SIDELINK_DISABLE_KEYCHAIN', '1');
      await remove({ withData: true });
      expect(fs.readdirSync(data)).toEqual(['.master-key.fp']);
      expect(readMark(data).old).toEqual([own]);
      expect(said.at(-1)).toMatch(new RegExp(`because a setting tells SideLink to leave the key store alone[^]*Run this again without that setting, or delete it with:\n.*${own}$`));
    });

    it('keeps its programs for as long as it waits, because on some computers only they can delete it', async () => {
      await installNow('0.9.0');
      makeItRun();
      write(keyMark(` ${KEY_NUMBER}`));
      save(data);
      vi.stubEnv('SIDELINK_DISABLE_KEYCHAIN', '1');
      await remove({ withData: true });
      // A Mac has its own program for that, and SideLink never asks the one that it brought.
      if (process.platform === 'darwin') {
        expect(fs.readdirSync(data)).toEqual(['.master-key.fp']);
        expect(said.at(-1)).toContain('SideLink has noted it in the folder. ');
        return;
      }
      expect(fs.readdirSync(data).sort()).toEqual(['.master-key.fp', 'programs']);
      // They only wait there: nothing starts any more.
      expect([installedVersion(data), anyProgram(data)?.node]).toEqual([null, programs('0.9.0', NODE)]);
      expect(said.at(-1)).toContain('SideLink has noted it in the folder, and its programs stay there until the key is gone.');
      expect(said.join()).not.toMatch(/started again meanwhile|They are not from SideLink/);
      // The key store has let go of it.
      fs.rmSync(path.join(data, '.master-key.fp'));
      await remove({ withData: false });
      expect(fs.existsSync(data)).toBe(false);
    });

    describe('in a program of its own, where nothing real is asked', () => {
      let asked: string;
      /** Types `npx sidelink` with these words. */
      let go: (words: string[], more?: Record<string, string>) => unknown;
      const lastAsked = () => JSON.parse(fs.readFileSync(asked, 'utf8').trim().split('\n').at(-1)!) as [string, string];
      beforeEach(async () => {
        await installNow('0.9.0');
        write(keyMark(` ${KEY_NUMBER}`));
        save(data);
        makeStarter(path.join(root, 'starter'), {});
        asked = path.join(root, 'asked.txt');
        const made = path.join(root, 'key-store.cjs');
        // Answers for every program that could ask the key store, so none of them runs.
        fs.writeFileSync(made, `require('node:child_process').execFile = (program, words, _options, done) => {
          // As Windows does it at once when a program is damaged.
          if (process.env.DAMAGED && require('node:path').isAbsolute(program)) throw Object.assign(new Error('spawn EFTYPE'), { code: 'EFTYPE' });
          // Only whether it runs.
          if (words.at(-1) === "require('keytar')") return done(null, '');
          require('node:fs').appendFileSync(${JSON.stringify(asked)}, JSON.stringify([program, words.join(' ')]) + '\\n');
          done(process.env.LETS_GO ? null : Object.assign(new Error('no'), { code: 1 }), '');
        };`);
        go = (words, more = {}) => spawnSync(process.execPath, ['--require', path.resolve(__dirname, 'support/no-system.cjs'), '--require', made, path.join(root, 'starter', 'sidelink.js'), ...words],
          { encoding: 'utf8', env: { ...process.env, SIDELINK_DISABLE_KEYCHAIN: undefined, VITEST: undefined, ...more } as NodeJS.ProcessEnv });
      });

      it('goes with the next removal, which asks the program that stayed, and then nothing is left', () => {
        const stay = process.platform !== 'darwin';
        expect(go(['remove', '--with-data'])).toMatchObject({ status: 0, stdout: expect.stringContaining(`SideLink has noted it in the folder${stay ? ', and its programs' : '. '}`) });
        expect(fs.readdirSync(data).sort()).toEqual(['.master-key.fp', ...(stay ? ['programs'] : [])]);
        expect(go(['remove'], { LETS_GO: '1' })).toMatchObject({ status: 0, stderr: '' });
        expect(fs.existsSync(data)).toBe(false);
        expect(lastAsked()[1]).toContain(own);
        // macOS has a program for it on every Mac.
        if (process.platform !== 'darwin') expect(lastAsked()[0]).toBe(programs('0.9.0', NODE));
      });

      it('goes with what the system has for it when that program is damaged', () => {
        expect(go(['remove', '--with-data'], { LETS_GO: '1', DAMAGED: '1' })).toMatchObject({ status: 0, stderr: '' });
        expect(fs.existsSync(data)).toBe(false);
        expect(lastAsked()).toEqual([({ darwin: 'security', win32: 'cmdkey' } as Record<string, string>)[process.platform] ?? 'secret-tool', expect.stringContaining(own)]);
      });
    });

    it('is not asked for twice when a program could ask and was told no', async () => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
      const run = vi.fn(async () => ({ status: 1 }));
      expect(await deleteEntry(own, program, run)).toBe(false);
      expect(run).toHaveBeenCalledTimes(1);
      // One that cannot run says nothing, so the system is asked.
      run.mockResolvedValueOnce({ status: null } as never).mockResolvedValueOnce({ status: 0 });
      expect(await deleteEntry(own, program, run)).toBe(true);
      expect(run.mock.calls.at(-1)![0 as never]).toBe('secret-tool');
    });

    it('is asked for from the system when the program runs and its part for the key store is gone or damaged', async () => {
      await installNow('0.9.0');
      makeItRun();
      const own_ = { node: programs('0.9.0', NODE), folder: programs('0.9.0') };
      const exits = async () => spawnSync(process.execPath, asks.mock.calls[0]![1] as string[], { cwd: own_.folder }).status;
      for (const platform of ['linux', 'win32'] as const) {
        vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
        for (const damage of [null, () => fs.writeFileSync(programs('0.9.0', 'node_modules', 'keytar.js'), 'throw new Error("damaged")'), () => fs.rmSync(programs('0.9.0', 'node_modules', 'keytar.js'))]) {
          damage?.();
          asks.mockReset().mockImplementation(async (name: string) => ({ status: name === own_.node ? await exits() : 0 }));
          expect(await deleteEntry(own, own_, asks)).toBe(true);
          expect(asks.mock.calls.slice(1).map(([name]) => name)).toEqual(damage ? [platform === 'linux' ? 'secret-tool' : 'cmdkey'] : []);
        }
        fs.writeFileSync(programs('0.9.0', 'node_modules', 'keytar.js'), 'exports.deletePassword = async () => true;');
      }
    });
    const asks = vi.fn<(name: string, words: string[]) => Promise<{ status: number | null }>>();

    it('needs the programs only where they can do what the system cannot', async () => {
      await installNow('0.9.0');
      makeItRun();
      const own_ = { node: programs('0.9.0', NODE), folder: programs('0.9.0') };
      const platform = vi.spyOn(process, 'platform', 'get');
      const on = async (name: NodeJS.Platform) => { platform.mockReturnValue(name); return canDelete(own_); };
      expect([await on('linux'), await on('win32'), await on('darwin'), await canDelete(undefined)]).toEqual([true, true, false, false]);
      fs.rmSync(programs('0.9.0', 'node_modules', 'keytar.js'));
      expect(await on('linux')).toBe(false);
    });

    it.each(['gone', 'damaged'])('keeps no programs that cannot delete it, as when a virus scanner was at one: %s', async (state) => {
      // What is in this one is no program.
      await installNow('0.9.0');
      if (state === 'gone') fs.rmSync(programs('0.9.0', NODE));
      write(keyMark(` ${KEY_NUMBER}`));
      save(data);
      vi.stubEnv('SIDELINK_DISABLE_KEYCHAIN', '1');
      await remove({ withData: true });
      expect(fs.readdirSync(data)).toEqual(['.master-key.fp']);
      expect(said.at(-1)).toContain('SideLink has noted it in the folder. ');
    });

    it('counts as gone on Windows when it was not there, in every language', async () => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const says = (delete_: number | null, list: { status: number | null; said?: string }) => deleteEntry(own, undefined, (_program: string, [word]: string[]) => Promise.resolve(word!.startsWith('/list') ? list : { status: delete_ }));
      // As Windows Server 2025 writes it, and the same in German.
      const target = `com.sidelink.secrets/${own}`;
      for (const [title, none, labels] of [['Currently stored credentials for', 'NONE', ['Target', 'User']], ['Gespeicherte Anmeldeinformationen fuer', 'KEINE', ['Ziel', 'Benutzer']]] as const) {
        expect(await says(1, { status: 0, said: `\r\n${title} ${target}:\r\n\r\n* ${none} *\r\n` })).toBe(true);
        expect(await says(1, { status: 0, said: `\r\n${title} ${target}:\r\n\r\n    ${labels[0]}: ${target}\n    Type: Generic \r\n    ${labels[1]}: ${own}\r\n    \r\n` })).toBe(false);
      }
      expect(await says(0, { status: null })).toBe(true);
      // Nobody knows.
      expect(await says(1, { status: null })).toBe(false);
      expect(await says(null, { status: 0, said: '' })).toBe(false);
      // A list that does not even name what it is about says nothing.
      expect(await says(1, { status: 0, said: '' })).toBe(false);
    });

    it('needs secret-tool on Linux once the programs are gone, and the person reads where it comes from', () => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
      const tools = path.join(root, 'tools');
      fs.mkdirSync(tools);
      vi.stubEnv('PATH', tools);
      const words = (program_?: object) => aboutKey('own', [own], program_, false).split('\n').slice(1).join('\n');
      const [noted, missing] = ['SideLink has noted it in the folder. ', 'To delete it, SideLink now needs secret-tool, which is not on this computer. It comes with the package libsecret-tools, or with libsecret on Fedora and Arch. Install that first. '];
      const rest = (how: string) => `Run this again ${how}, or delete it with:\n\0\0secret-tool\0clear\0service\0com.sidelink.secrets\0account\0${own}`;
      expect(words()).toBe(noted + missing + rest('to try once more'));
      expect(words(program)).toBe(noted + rest('to try once more'));
      vi.stubEnv('SIDELINK_DISABLE_KEYCHAIN', '1');
      expect(words()).toBe(noted + missing + rest('without that setting'));
      fs.writeFileSync(path.join(tools, 'secret-tool'), '');
      expect(words()).toBe(noted + rest('without that setting'));
    });

    it('goes with a mark that version 0.8.6 could only write in part', async () => {
      for (const text of ['', 'ab'.repeat(20)]) {
        save(data);
        write(text);
        await remove({ withData: true });
        expect(fs.existsSync(data), JSON.stringify(text)).toBe(false);
      }
    });

    it.runIf(process.platform === 'darwin')('can wait for an open question, and the person reads what to choose', async () => {
      write(keyMark(` ${KEY_NUMBER}`));
      const run = vi.fn().mockResolvedValueOnce({ status: null }).mockResolvedValueOnce({ status: 0 });
      expect(await forget({ run })).toBe(null);
      expect(said.join()).toContain('choose Deny');
    });
  });

  describe('while something still uses the data', () => {
    it.skipIf(isWindows)('deletes nothing when that one stands still, which then stops when it goes on', async () => {
      save(data);
      const { child, ended } = await holder('hold.onStopRequest(() => { hold.release(); process.exit(); });');
      // It does not answer and its note grows old, but it lives.
      child.kill('SIGSTOP');
      fs.utimesSync(path.join(data, 'running.json'), new Date(0), new Date(0));
      await expect(remove({ withData: true })).rejects.toThrow('SideLink was asked to stop, but it still runs. Nothing was deleted.');
      expect(fs.readdirSync(data).sort()).toEqual(expect.arrayContaining(['running.lock', 'sidelink.sqlite', 'uploads']));
      child.kill('SIGCONT');
      await ended;
      await remove({ withData: true });
      expect(fs.existsSync(data)).toBe(false);
    }, 30_000);

    it('finishes a removal that was cut off, without a question', async () => {
      save(data);
      fs.renameSync(path.join(data, 'sidelink.sqlite'), path.join(data, 'sidelink.sqlite.deleted'));
      await remove({ withData: false });
      expect(said.join('\n')).toContain('Your SideLink data was being deleted, and that was cut off. The rest goes now:');
      expect(said.join()).not.toContain('They stay');
      expect(fs.existsSync(data)).toBe(false);
    });

    it('deletes everything when that one crashed', async () => {
      save(data);
      const { child, ended } = await holder();
      child.kill('SIGKILL');
      await ended;
      await remove({ withData: true });
      expect(fs.existsSync(data)).toBe(false);
    }, 30_000);

    it('writes over nothing that somebody put where the request to stop has its place', async () => {
      save(data);
      const { child, ended } = await holder('hold.onStopRequest(() => { hold.release(); process.exit(); });');
      const mine = path.join(data, 'running.stop');
      fs.writeFileSync(mine, 'my list');
      for (const words of [['stop'], ['remove', '--with-data']]) expect(starter(...words)).toMatchObject({ status: 1, stderr: expect.stringContaining('running.stop is not from SideLink') });
      expect(fs.readFileSync(mine, 'utf8')).toBe('my list');
      expect(fs.existsSync(path.join(data, 'sidelink.sqlite'))).toBe(true);
      child.kill('SIGKILL');
      await ended;
    }, 30_000);

    it('asks it in one go, and leaves nothing behind when the disk is full', async () => {
      save(data);
      const write = fs.writeFileSync;
      vi.spyOn(fs, 'writeFileSync').mockImplementation((file, text, options) => {
        write(file, String(text).slice(0, 5), options);
        throw Object.assign(new Error('full'), { code: 'ENOSPC' });
      });
      expect(() => stop(data, { id: KEY_NUMBER })).toThrow('full');
      expect(fs.readdirSync(data).filter((name) => name.includes('stop'))).toEqual([]);
    });

    it('stops one that runs, and waits until it has let go', async () => {
      save(data);
      const { ended } = await holder('hold.onStopRequest(() => setTimeout(() => { hold.release(); process.exit(); }, 500));');
      await remove({ withData: true });
      await ended;
      expect(fs.existsSync(data)).toBe(false);
    }, 30_000);

    it('stops one too that started right after the removal had looked', async () => {
      save(data);
      const read = fs.lstatSync;
      const look = vi.spyOn(fs, 'lstatSync').mockImplementation(((file: fs.PathLike, ...more: []) => {
        if (!String(file).endsWith('running.json') || !new Error().stack!.includes('findRunning')) return read(file, ...more);
        look.mockRestore();
        const hold = holdDataFolder(data, { version: '0.9.0', startedBy: 'npx' });
        hold.onStopRequest(() => hold.release());
        throw Object.assign(new Error('not there yet'), { code: 'ENOENT' });
      }) as typeof fs.lstatSync);
      await remove({ withData: true });
      expect(look).not.toBe(fs.lstatSync);
      expect(fs.existsSync(data)).toBe(false);
    }, 30_000);

    it('takes a file of the lock that goes in between for none of somebody else', () => {
      fs.mkdirSync(data, { recursive: true });
      const journal = path.join(data, 'running.lock-journal');
      fs.writeFileSync(journal, '');
      const read = fs.lstatSync;
      let isGone = false;
      vi.spyOn(fs, 'lstatSync').mockImplementation(((file: fs.PathLike, ...more: []) => {
        const entry = read(file, ...more);
        // Right after the first look at it.
        if (file === journal && !isGone) {
          isGone = true;
          fs.rmSync(journal);
        }
        return entry;
      }) as typeof fs.lstatSync);
      expect(takenLock(data)).toBeUndefined();
      expect(isGone).toBe(true);
      fs.writeFileSync(journal, 'a letter');
      expect(takenLock(data)).toBe(journal);
    });

    it('looks only once more when one started right after the removal had looked', async () => {
      save(data);
      const read = fs.lstatSync;
      let looks = 0;
      let hold: ReturnType<typeof holdDataFolder> | undefined;
      vi.spyOn(fs, 'lstatSync').mockImplementation(((file: fs.PathLike, ...more: []) => {
        if (!String(file).endsWith('running.json') || !new Error().stack!.includes('findRunning')) return read(file, ...more);
        looks += 1;
        if (hold) return read(file, ...more);
        hold = holdDataFolder(data, { version: '0.9.0', startedBy: 'npx' });
        throw Object.assign(new Error('not there yet'), { code: 'ENOENT' });
      }) as typeof fs.lstatSync);
      const other = path.join(root, 'another folder');
      const one = holdDataFolder(other, { version: '0.9.0', startedBy: 'npx' });
      hold = one;
      await findRunning(other);
      one.release();
      const inOneLook = looks;
      [looks, hold] = [0, undefined];
      const removing = remove({ withData: true });
      await vi.waitFor(() => expect(hold).toBeDefined());
      hold!.onStopRequest(() => hold!.release());
      await removing;
      expect(fs.existsSync(data)).toBe(false);
      // The first one came to nothing at its first step.
      expect(looks).toBe(1 + inOneLook);
    }, 30_000);

    it.skipIf(isWindows)('stops the one it asked, also while the desktop app is open to say that it cannot run', async () => {
      save(data);
      const { ended } = await holder('hold.onStopRequest(() => { hold.release(); process.exit(); });');
      fs.symlinkSync(`my-computer-${process.pid}`, path.join(data, 'SingletonLock'));
      const lock = await stop(data, await findRunning(data));
      await ended;
      await lock.end(false);
      // Nobody can tell here whether that app uses the data now.
      await expect(remove({ withData: true })).rejects.toThrow('The SideLink desktop app is open and can use this data. Nothing was deleted.');
    }, 30_000);

    it('says at once when the lock is somebody else\'s, and does not wait for that to change', async () => {
      save(data);
      fs.writeFileSync(path.join(data, 'running.lock'), 'a letter');
      const begun = performance.now();
      await expect(holdData(data, null, 15_000)).rejects.toThrow('running.lock there is not from SideLink');
      expect(performance.now() - begun).toBeLessThan(10_000);
    }, 30_000);

    it('lets nobody start while it deletes', async () => {
      save(data);
      const lock = await holdData(data, null, 0);
      expect(lock).toMatchObject({ end: expect.any(Function) });
      expect(() => holdDataFolder(data, { version: '0.9.0', startedBy: 'npx' })).toThrow(RunsAlreadyError);
      await lock.end(true);
      expect(fs.existsSync(path.join(data, 'running.lock'))).toBe(false);
      const next = holdDataFolder(data, { version: '0.9.0', startedBy: 'npx' });
      expect(await holdData(data, null, 0)).toBe('busy');
      next.release();
    }, 30_000);
  });
});

it('a first start says that another window is at work, also when it sees only half of what that one makes', async () => {
  await inTurn(data, async () => {
    fs.mkdirSync(programs());
    fs.writeFileSync(programs(`${MADE}.${KEY_NUMBER}.new`), 'SideLink');
    await expect(inTurn(data, () => {}, { begins: true })).rejects.toThrow('Another window is changing SideLink right now');
  }, { begins: true });
  // Nobody is there any more.
  await expect(inTurn(data, () => {}, { begins: true })).rejects.toThrow(/SideLink (cannot tell whose files are in|does not use) /);
});

it.skipIf(isWindows || process.getuid?.() === 0)('a first start says which folder it may not read', async () => {
  fs.mkdirSync(data, { recursive: true });
  fs.chmodSync(data, 0o000);
  try {
    await expect(inTurn(data, () => {}, { begins: true })).rejects.toThrow(`SideLink cannot use ${data}`);
  } finally {
    fs.chmodSync(data, 0o700);
  }
});

describe('what changes while somebody waits for the turn', () => {
  const hold = (startedBy: 'npx' | 'desktop' = 'npx', folder = data) => holdDataFolder(folder, { version: '0.9.0', startedBy });
  const { version } = require('../package.json');
  /** A version whose program only notes that it was started. */
  function bring(number: string) {
    markFolder(programs());
    fs.mkdirSync(programs(number), { recursive: true });
    if (isWindows) fs.linkSync(process.execPath, programs(number, NODE));
    else fs.writeFileSync(programs(number, NODE), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`, { mode: 0o755 });
    fs.writeFileSync(programs(number, 'start.js'), `require('fs').writeFileSync(${JSON.stringify(path.join(root, 'started'))}, ${JSON.stringify(number)});`);
    fs.writeFileSync(programs('current'), `${number}\n`);
  }
  /** Electron's own mark of an open app. */
  function openApp() {
    fs.mkdirSync(usualDataFolder(), { recursive: true });
    if (!isWindows) fs.symlinkSync(`my-computer-${process.pid}`, path.join(usualDataFolder(), 'SingletonLock'));
  }
  /** Types `npx sidelink` with these words. Right before it is its turn, `change` happens. Returns what it says. */
  async function meanwhile(words: readonly string[], change: () => unknown) {
    makeStarter(path.join(root, 'starter'), {});
    const pause = fs.mkdtempSync(path.join(root, 'pause '));
    const before = ['no-system.cjs', 'pause-at-turn.cjs'].flatMap((name) => ['--require', path.resolve(__dirname, 'support', name)]);
    const child = spawn(process.execPath, [...before, path.join(root, 'starter', 'sidelink.js'), ...words], { env: { ...process.env, SIDELINK_TEST_PAUSE: pause } });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (part) => { output += part; });
    const ended = new Promise((resolve) => child.once('close', resolve));
    await vi.waitFor(() => expect(fs.existsSync(path.join(pause, 'waits'))).toBe(true), 10_000);
    await change();
    fs.writeFileSync(path.join(pause, 'goes on'), '');
    await ended;
    return output;
  }
  beforeEach(() => { data = path.join(root, 'of my own'); vi.stubEnv('SIDELINK_DATA_DIR', data); });

  it('a newer version that came is started, and no older one takes its place', async () => {
    bring('0.0.1');
    await meanwhile([], () => bring('99.0.0'));
    expect(fs.readFileSync(path.join(root, 'started'), 'utf8')).toBe('99.0.0');
    expect(fs.readFileSync(programs('current'), 'utf8')).toBe('99.0.0\n');
  }, 30_000);

  it('a SideLink that was started is not started again, and keeps its password and its version', async () => {
    bring(version);
    for (const [words, says] of [[[], 'SideLink is already starting on this computer.'], [['password'], 'SideLink runs. Stop it first']] as const) {
      let running: ReturnType<typeof hold> | undefined;
      expect(await meanwhile(words, () => { running = hold(); })).toContain(says);
      running!.release();
    }
    expect(fs.existsSync(path.join(root, 'started'))).toBe(false);
  }, 30_000);

  it('what another window does right after the turn costs nobody a file, and the person reads what to do', async () => {
    bring(version);
    const [log, mine] = [programs('last-start.log'), path.join(root, 'mine.txt')];
    fs.writeFileSync(mine, 'mine');
    // The turn ends when the ticket goes.
    const after = path.join(root, 'after.cjs');
    fs.writeFileSync(after, `const fs = require('node:fs'); const { rmSync } = fs; fs.rmSync = (file, ...rest) => { rmSync(file, ...rest); if (/window-\\d+-/.test(file)) { rmSync(${JSON.stringify(log)}, { force: true }); ${isWindows ? '' : `fs.symlinkSync(${JSON.stringify(mine)}, ${JSON.stringify(log)});`} } };`);
    makeStarter(path.join(root, 'starter'), {});
    const start = () => spawnSync(process.execPath, ['--require', after, path.join(root, 'starter', 'sidelink.js')], { encoding: 'utf8' });
    if (!isWindows) start();
    expect(fs.readFileSync(mine, 'utf8')).toBe('mine');
    fs.rmSync(log, { force: true });
    // As a removal does it while SideLink waits for the folder.
    fs.writeFileSync(programs(version, 'start.js'), `try { require('fs').rmSync(${JSON.stringify(log)}); } catch {} process.exit(1);`);
    const { stderr } = starter();
    expect(stderr).toContain('SideLink did not start (code 1).\nTo get its files again: npx sidelink remove');
    expect(stderr).not.toContain('a mistake in SideLink');
  }, 30_000);

  it('a SideLink that starts during the download keeps its version, and the person reads why', async () => {
    await installNow('0.9.0');
    let running: ReturnType<typeof hold> | undefined;
    const archive = await makeDownload('0.10.0');
    await serve(archive, (request, response, content) => { running ??= hold(); giveAll(request, response, content); }, async (file) => {
      await expect(install(data, '0.10.0', file)).rejects.toThrow('SideLink was started meanwhile, so this did not switch to 0.10.0.\nStop that one, then run this again.');
    });
    expect([installedVersion(data), fs.readdirSync(programs()).sort()]).toEqual(['0.9.0', ['0.10.0.download', '0.9.0', 'current', MADE]]);
    running!.release();
    // What came is still there, so the next one needs no download.
    await serve(archive, giveAll, async (file, asked) => {
      await install(data, '0.10.0', file);
      expect(asked).toEqual([]);
    });
    expect(installedVersion(data)).toBe('0.10.0');
  }, 30_000);

  it('a desktop app from before 0.9.0 that was opened stops a start, a new password and a removal', async () => {
    if (isWindows) return;
    bring(version);
    save(data);
    for (const words of [[], ['password'], ['remove', '--with-data']]) {
      expect(await meanwhile(words, openApp), words.join()).toContain('The SideLink desktop app is open');
      fs.rmSync(path.join(usualDataFolder(), 'SingletonLock'));
    }
    expect(fs.existsSync(path.join(data, 'sidelink.sqlite'))).toBe(true);
  }, 40_000);

  it('a removal leaves nothing to start at login, and the next removal says that nothing is here', async () => {
    for (const [words, says] of [[['login', 'on'], 'SideLink is not on this computer yet'], [['remove'], 'SideLink is not in']] as const) {
      bring(version);
      expect(await meanwhile(words, () => fs.rmSync(programs(), { recursive: true }))).toContain(says);
      expect(fs.existsSync(login.where())).toBe(false);
    }
  }, 30_000);

  it('the start at login goes with a removal, also when it was turned on at the question', async () => {
    const lines = madeUpRegistry();
    await installNow('0.9.0');
    save(data);
    vi.mocked(console.log).mockImplementation((text = '') => {
      said.push(text);
      if (text.startsWith('Your SideLink login')) login.turnOn(data);
    });
    await remove({ withData: true });
    expect(login.isOn(data)).toBe(false);
    expect(isWindows ? lines.size : fs.existsSync(login.where())).toBe(isWindows ? 0 : false);
  });

  it.skipIf(isWindows)('the folder of the system for the start at login stays, and the person hears of it when it is empty', async () => {
    const folder = path.dirname(login.where());
    for (const others of [[], ['of-another-program']]) {
      await installNow('0.9.0');
      login.turnOn(data);
      for (const name of others) fs.writeFileSync(path.join(folder, name), '');
      said.length = 0;
      await remove({ withData: true });
      expect(fs.readdirSync(folder)).toEqual(others);
      expect(said.some((line) => line.startsWith('The folder for what starts at login is empty now: '))).toBe(others.length === 0);
    }
  });

  it.skipIf(isWindows)('only a desktop app that says so itself is a new one, and not whoever has the usual folder', async () => {
    for (const folder of [data, usualDataFolder()]) save(folder);
    // SideLink from npx has the usual folder, and the app that is open is an old one on this folder.
    const other = hold('npx', usualDataFolder());
    openApp();
    expect(await isOldAppOpen(data)).toBe(true);
    expect(() => hold()).toThrow(OldAppError);
    await expect(recoverDashboardFile(path.join(data, 'sidelink.sqlite'), 'owner', 'New owner passphrase!')).rejects.toThrow(OldAppError);
    await expect(remove({ withData: true })).rejects.toThrow('The SideLink desktop app is open and can use this data. Nothing was deleted.');
    expect(fs.existsSync(path.join(data, 'sidelink.sqlite'))).toBe(true);
    other.release();
    const app = hold('desktop', usualDataFolder());
    expect(await isOldAppOpen(data)).toBe(false);
    hold().release();
    app.release();
  }, 30_000);

  it.skipIf(isWindows)('a folder is one and the same, whichever way the start at login gets there', async () => {
    await installNow('0.9.0');
    const link = path.join(root, 'a link');
    fs.symlinkSync(data, link);
    for (const [on, off] of [[data, link], [link, data]] as const) {
      login.turnOn(on);
      expect([login.isOn(off), login.isTaken(off)]).toEqual([true, false]);
      expect(fs.readFileSync(login.where(), 'utf8')).toContain(programs('SideLink'));
      login.turnOff(off);
      expect(login.isOn(on)).toBe(false);
    }
    // An entry from before the folder was moved, with a link at its old place.
    login.turnOn(data);
    fs.writeFileSync(login.where(), fs.readFileSync(login.where(), 'utf8').replace(data, link));
    expect([login.isOn(data), login.isTaken(data)]).toEqual([true, false]);
  });

  it('a new password before there is any login says so at once', () => {
    bring(version);
    expect(starter('password')).toMatchObject({ status: 1, stderr: 'There is no SideLink login yet. Start SideLink once, then you can create one: npx sidelink\n' });
  });

  it.skipIf(isWindows)('no command runs for the administrator, whose files the person could not change', () => {
    makeStarter(path.join(root, 'starter'), {});
    const admin = path.join(root, 'admin.cjs');
    fs.writeFileSync(admin, 'process.getuid = () => 0;');
    for (const words of [[], ['login', 'on'], ['login', 'off'], ['stop'], ['password'], ['remove', '--with-data']]) {
      const { status, stderr } = spawnSync(process.execPath, ['--require', admin, path.join(root, 'starter', 'sidelink.js'), ...words], { encoding: 'utf8', env: { ...process.env, SUDO_USER: 'owner' } });
      expect([words.join(), status, stderr]).toEqual([words.join(), 1, 'Run SideLink without sudo. It is only for you and needs no administrator.\n']);
    }
    expect(fs.existsSync(data)).toBe(false);
  });

  it.skipIf(isWindows)('a username that begins with a hyphen is one word for the program that sets the password', async () => {
    bring(version);
    save(data);
    const words = path.join(root, 'words.json');
    fs.writeFileSync(programs(version, NODE), `#!/bin/sh\n[ "$(basename "$1")" = hold.js ] && exec "${process.execPath}" "$@"\nexec "${process.execPath}" -e 'require("fs").writeFileSync(${JSON.stringify(words)}, JSON.stringify(process.argv.slice(2)))' "$@"\n`, { mode: 0o755 });
    makeStarter(path.join(root, 'starter'), {});
    const somebody = path.join(root, 'somebody.cjs');
    fs.writeFileSync(somebody, "for (const end of ['stdin', 'stdout']) Object.defineProperty(process[end], 'isTTY', { value: true });");
    spawnSync(process.execPath, ['--require', somebody, path.join(root, 'starter', 'sidelink.js'), 'password'], { input: '--owner\n', encoding: 'utf8' });
    expect(parseRecoveryArguments(JSON.parse(fs.readFileSync(words, 'utf8')))).toEqual({ dbPath: path.join(data, 'sidelink.sqlite'), username: '--owner', passwordStdin: false });
  });
});

describe('a release', () => {
  const sum = (content: string) => crypto.createHash('sha256').update(content).digest('hex');
  /** GitHub with these public files. */
  async function github(files: Record<string, string>, use: (address: string) => Promise<void>) {
    const server = http.createServer((request, response) => {
      const name = decodeURIComponent(request.url!.slice(1));
      if (name === 'tags/v0.9.0') return response.end(JSON.stringify({ assets: Object.entries(files).map(([file, content]) => ({ name: file, digest: `sha256:${sum(content)}` })) }));
      if (!(name in files)) response.statusCode = 404;
      response.end(files[name]);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try { await use(`http://127.0.0.1:${(server.address() as AddressInfo).port}`); } finally { server.close(); }
  }

  it('packs the npm package only for what is really public, not for a file of the same length', async () => {
    const files = (address: string) => ({ 'darwin-arm64': { url: `${address}/one.tar.gz`, size: 3, sha256: sum('one') } });
    await github({ 'one.tar.gz': 'one' }, async (address) => { await checkRelease(files(address)); });
    await github({ 'one.tar.gz': 'two' }, async (address) => { await expect(checkRelease(files(address))).rejects.toThrow('another file'); });
    await github({}, async (address) => { await expect(checkRelease(files(address))).rejects.toThrow('404'); });
  });

  it('may try the same files again, and stops when a public one would change', async () => {
    const ours = Object.entries({ 'SideLink Setup.exe': 'app', 'new.tar.gz': 'new', 'latest.yml': 'news' }).map(([name, content]) => {
      fs.writeFileSync(path.join(root, name), content);
      return path.join(root, name);
    });
    const changed = async (files: Record<string, string>) => {
      let found: string[] = [];
      await github(files, async (address) => { found = await findChanged('v0.9.0', ours, `${address}/tags`, undefined); });
      return found;
    };
    expect(await changed({})).toEqual([]);
    expect(await changed({ 'SideLink.Setup.exe': 'app', 'only-there.ipa': 'x' })).toEqual([]);
    expect(await changed({ 'SideLink.Setup.exe': 'App', 'latest.yml': 'news' })).toEqual(['SideLink.Setup.exe']);
    await github({}, async (address) => { expect(await findChanged('v0.9.1', ours, `${address}/tags`, undefined)).toEqual([]); });
  });
});

it('publishes a package that runs nothing by itself and needs nothing', () => {
  const folder = path.join(root, 'starter');
  makeStarter(folder, {});
  const about = JSON.parse(fs.readFileSync(path.join(folder, 'package.json'), 'utf8'));
  expect(about).toMatchObject({ name: 'sidelink', version: require('../package.json').version, bin: { sidelink: 'sidelink.js' } });
  for (const key of ['scripts', 'dependencies', 'optionalDependencies', 'private']) expect(about).not.toHaveProperty(key);
  // The one in the repository cannot be published by accident.
  expect(require('../npx/package.json').private).toBe(true);
});
