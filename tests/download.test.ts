// Downloads that are passed on to another address, against a real server on this computer.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { downloadToFileWithLimit, fetchJsonWithLimit } from '../src/server/utils/fetch';

const PUBLIC = [{ address: '93.184.216.34', family: 4 as const }];
const HERE = [{ address: '127.0.0.1', family: 4 as const }];
let root: string;
let server: http.Server;
let port: number;
let asked: string[];
let answer: (url: string, response: http.ServerResponse) => void;

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-download-'));
  asked = [];
  answer = (_url, response) => response.end('the app');
  server = http.createServer((request, response) => { asked.push(`${request.headers.host} ${request.url}`); answer(request.url!, response); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(root, { recursive: true, force: true });
});

const target = () => path.join(root, 'app.ipa');
const download = (url: string, options: object = {}) => downloadToFileWithLimit(url, target(), { contextLabel: 'App download', maxBytes: 1000, ...options });
const passOn = (to: string, status = 302) => { answer = (_url, response) => { response.writeHead(status, { Location: to }); response.end(); }; };

describe('a download', () => {
  it('from an address in the home network that a person typed in still works', async () => {
    await download(`http://localhost:${port}/app.ipa`);
    expect(fs.readFileSync(target(), 'utf8')).toBe('the app');
  });

  it('connects to the address that was checked, not to a later answer for the same name', async () => {
    const resolver = vi.fn(async () => HERE);
    await download(`http://files.example.test:${port}/app.ipa`, { resolver });
    expect(resolver).toHaveBeenCalledTimes(1);
    expect(asked).toEqual([`files.example.test:${port} /app.ipa`]);
  });

  it.each([
    ['this computer by name', () => `https://localhost:${port}/secret`],
    ['this computer by address', () => `https://127.0.0.1:${port}/secret`],
    ['this computer, IPv6', () => `https://[::1]:${port}/secret`],
    ['the home network', () => 'https://192.168.1.1/admin'],
    ['a cloud machine\'s own data', () => 'https://169.254.169.254/latest'],
    ['a name that leads home', () => `https://inside.example.test:${port}/secret`],
    ['the same server without https', () => `/secret`],
    ['a page without https', () => 'http://files.example.test/app.ipa'],
    ['something that is not a web page', () => 'file:///etc/passwd'],
    ['an address with a password in it', () => 'https://user:pass@files.example.test/app.ipa'],
  ])('is never passed on to %s', async (_what, to) => {
    passOn(to());
    const resolver = async (name: string) => (name === 'inside.example.test' ? HERE : name === 'localhost' ? HERE : PUBLIC);
    await expect(download(`http://localhost:${port}/app.ipa`, { resolver })).rejects.toMatchObject({ code: 'REMOTE_REDIRECT_REFUSED' });
    expect(asked).toEqual([`localhost:${port} /app.ipa`]);
    expect(fs.existsSync(target())).toBe(false);
  });

  /** Stands in for public servers: what each address answers. */
  const web = (pages: Record<string, { to?: string; body?: string }>) => {
    const visited: string[] = [];
    const fetchFn = vi.fn(async (url: URL) => {
      visited.push(url.href);
      const page = pages[url.href];
      return page?.to ? new Response(null, { status: 302, headers: { Location: page.to } }) : new Response(page?.body ?? null, { status: page ? 200 : 404 });
    });
    return { visited, options: { fetchFn, resolver: vi.fn(async () => PUBLIC) } };
  };

  it('follows GitHub to where the file really is', async () => {
    const { visited, options } = web({
      'https://github.com/a/b/releases/download/v1/App.ipa': { to: 'https://objects.example.test/file?token=1' },
      'https://objects.example.test/file?token=1': { to: '/moved' },
      'https://objects.example.test/moved': { body: 'the app' },
    });
    await download('https://github.com/a/b/releases/download/v1/App.ipa', options);
    expect(visited).toHaveLength(3);
    // Every address on the way is looked up and checked.
    expect((options.resolver.mock.calls as unknown[][]).map(([name]) => name)).toEqual(['github.com', 'objects.example.test', 'objects.example.test']);
    expect(fs.readFileSync(target(), 'utf8')).toBe('the app');
  });

  it('stops after five times', async () => {
    const chain = (length: number) => web(Object.fromEntries(Array.from({ length: length + 1 }, (_, index) =>
      [`https://files.example.test/${index}`, index < length ? { to: `/${index + 1}` } : { body: 'the app' }])));
    await expect(download('https://files.example.test/0', chain(5).options)).resolves.toBeUndefined();
    const six = chain(6);
    await expect(download('https://files.example.test/0', six.options)).rejects.toMatchObject({ code: 'REMOTE_REDIRECT_REFUSED' });
    expect(six.visited).toHaveLength(6);
  });

  it('says so when a server answers with an error or the name does not exist', async () => {
    answer = (_url, response) => { response.statusCode = 404; response.end('no'); };
    await expect(download(`http://localhost:${port}/app.ipa`)).rejects.toMatchObject({ code: 'REMOTE_DOWNLOAD_FAILED' });
    await expect(download('https://nowhere.example.test/', { resolver: async () => { throw new Error('ENOTFOUND'); } })).rejects.toMatchObject({ code: 'REMOTE_REQUEST_FAILED' });
  });

  it('stops in time when a server never answers', async () => {
    answer = () => {};
    await expect(download(`http://localhost:${port}/app.ipa`, { timeoutMs: 100 })).rejects.toMatchObject({ code: 'REMOTE_TIMEOUT' });
  });
});

describe('the time an answer has', () => {
  const pieces = (every: number, count: number) => {
    answer = (_url, response) => {
      response.writeHead(200);
      let sent = 0;
      const timer = setInterval(() => {
        response.write('x');
        if (++sent === count) { clearInterval(timer); response.end(); }
      }, every);
      response.on('close', () => clearInterval(timer));
    };
  };
  const local = () => `http://localhost:${port}/app.ipa`;
  const readJson = (options: object) => fetchJsonWithLimit(local(), { contextLabel: 'Source', ...options });
  const TIMEOUT = { code: 'REMOTE_TIMEOUT', message: expect.stringMatching(/took too long/) };

  it('goes on after the first line of the answer', async () => {
    answer = (_url, response) => { response.writeHead(200); response.write('{"half":'); };
    await expect(readJson({ timeoutMs: 150 })).rejects.toMatchObject(TIMEOUT);
    await expect(download(local(), { timeoutMs: 150 })).rejects.toMatchObject(TIMEOUT);
    expect(fs.existsSync(target())).toBe(false);
  });

  it('is over for a body that comes too late, whatever it says', async () => {
    let signal!: AbortSignal;
    const fetchFn = async (_url: URL, init: RequestInit) => {
      signal = init.signal!;
      return new Response(new ReadableStream({ start: (controller) => { setTimeout(() => { try { controller.enqueue(new TextEncoder().encode('{}')); controller.close(); } catch { /* Nobody reads it any more. */ } }, 160); } }));
    };
    await expect(readJson({ timeoutMs: 25, fetchFn, resolver: async () => PUBLIC })).rejects.toMatchObject(TIMEOUT);
    expect(signal.aborted).toBe(true);
  });

  it('is short for a source in all, and starts again with every piece of a large file', async () => {
    pieces(60, 10);
    await expect(readJson({ timeoutMs: 300 })).rejects.toMatchObject(TIMEOUT);
    await download(local(), { timeoutMs: 300 });
    expect(fs.readFileSync(target(), 'utf8')).toBe('x'.repeat(10));
  });

  it('a download that breaks off leaves nothing behind', async () => {
    answer = (_url, response) => { response.writeHead(200, { 'Content-Length': 100 }); response.write('half'); setTimeout(() => response.destroy(), 50); };
    await expect(download(local())).rejects.toMatchObject({ code: 'REMOTE_REQUEST_FAILED' });
    expect(fs.existsSync(target())).toBe(false);
    answer = (_url, response) => response.end('x'.repeat(2000));
    await expect(download(local())).rejects.toMatchObject({ code: 'REMOTE_RESPONSE_TOO_LARGE' });
    expect(fs.existsSync(target())).toBe(false);
  });
});

describe('a file that opens late', () => {
  const open = fs.open;
  let opened: Promise<void>;
  beforeEach(() => {
    opened = new Promise((resolve) => {
      vi.spyOn(fs, 'open').mockImplementation(((...args: Parameters<typeof open>) => {
        const done = args.pop() as unknown as (...result: unknown[]) => void;
        setTimeout(() => { Reflect.apply(open, fs, [...args, (...result: unknown[]) => { done(...result); resolve(); }]); }, 100);
      }) as never);
    });
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it.each<[string, (response: http.ServerResponse) => void, string, number?]>([
    ['is refused before its first piece', (response) => { response.end('x'.repeat(2000)); }, 'REMOTE_RESPONSE_TOO_LARGE'],
    ['breaks off at once', (response) => { response.writeHead(200, { 'Content-Length': 100 }); response.write('half', () => response.destroy()); }, 'REMOTE_REQUEST_FAILED'],
    ['turns out to be too large', (response) => { response.write('x'.repeat(2000)); }, 'REMOTE_RESPONSE_TOO_LARGE'],
    ['takes too long', (response) => { response.write('half'); }, 'REMOTE_TIMEOUT', 60],
  ])('does not come back after a download that %s', async (_what, send, code, timeoutMs = 5_000) => {
    answer = (_url, response) => send(response);
    await expect(download(`http://localhost:${port}/app.ipa`, { timeoutMs })).rejects.toMatchObject({ code });
    // A refused one never opens it.
    await Promise.race([opened, new Promise((resolve) => setTimeout(resolve, 200))]);
    expect(fs.existsSync(target())).toBe(false);
  });
});

describe('a source that must be on the public Internet', () => {
  it('is not read when its name leads to the home network', async () => {
    await expect(fetchJsonWithLimit('https://source.example.test/source.json', { contextLabel: 'Source', publicOnly: true, resolver: async () => [...PUBLIC, ...HERE] }))
      .rejects.toMatchObject({ code: 'REMOTE_PRIVATE_ADDRESS' });
  });
});
