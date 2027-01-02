// What the tray looks like on a Mac, what its menu says, and what it goes by.
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { inflateSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const tray = vi.hoisted(() => ({ menu: [] as any[], icon: '' }));
vi.mock('electron', () => ({
  app: { isPackaged: false }, BrowserWindow: { getAllWindows: () => [] }, ipcMain: {}, shell: {},
  Menu: { buildFromTemplate: (template: any[]) => template },
  nativeImage: { createFromPath: (file: string) => { tray.icon = file; return {}; }, createEmpty: () => ({}) },
  Tray: class { setToolTip() {} on() {} destroy() {} setContextMenu(menu: any[]) { tray.menu = menu; } },
}));
import { createNotices } from '../src/desktop/notices';
import { createTray, destroyTray, updateTrayMenu } from '../src/desktop/tray';
import { readTrayLists } from '../src/desktop/tray-lists';

const jobs = (...statuses: string[]) => statuses.map((status) => ({ status })) as any;
const says = () => tray.menu.filter((item) => item.enabled === false).map((item) => item.label);

describe('the menu', () => {
  beforeEach(() => { createTray(); });
  afterEach(() => destroyTray());

  it.each([
    ['nothing at all', null, null, ['Devices: Not Known', 'In Progress: Not Known', 'Code Needed: Not Known', 'Status: Not Known']],
    ['only the devices', [{}, {}], null, ['Devices: 2', 'In Progress: Not Known', 'Code Needed: Not Known', 'Status: Not Known']],
    ['only the tasks', null, jobs('completed', 'failed'), ['Devices: Not Known', 'Nothing in Progress', 'No Code Needed', 'Status: Idle']],
    ['tasks that run', [], jobs('queued', 'running', 'completed'), ['Devices: 0', 'In Progress: 2', 'No Code Needed', 'Status: Busy']],
    ['a task that waits for a code', [], jobs('waiting_2fa', 'running'), ['Devices: 0', 'In Progress: 2', 'Waiting for a Code: 1', 'Status: Needs You']],
  ])('with %s', (_name, devices, tasks, labels) => {
    updateTrayMenu({ devices: devices as any, jobs: tasks });
    expect(says()).toEqual(labels);
  });
});

/** The pixels of a PNG with colour and transparency, as [red, green, blue, alpha]. */
function readPixels(file: string): { width: number; height: number; pixels: number[][] } {
  const png = fs.readFileSync(file);
  const [width, height] = [png.readUInt32BE(16), png.readUInt32BE(20)];
  expect([png[24], png[25], png[28]]).toEqual([8, 6, 0]);
  const parts: Buffer[] = [];
  for (let at = 8; at < png.length; at += 12 + png.readUInt32BE(at)) if (png.toString('latin1', at + 4, at + 8) === 'IDAT') parts.push(png.subarray(at + 8, at + 8 + png.readUInt32BE(at)));
  const data = inflateSync(Buffer.concat(parts));
  const line = width * 4;
  const out = Buffer.alloc(line * height);
  for (let y = 0; y < height; y += 1) for (let x = 0; x < line; x += 1) {
    const left = x < 4 ? 0 : out[y * line + x - 4]; const up = y === 0 ? 0 : out[(y - 1) * line + x]; const corner = x < 4 || y === 0 ? 0 : out[(y - 1) * line + x - 4];
    const near = [left, up, corner].sort((a, b) => Math.abs(left + up - corner - a) - Math.abs(left + up - corner - b))[0];
    out[y * line + x] = data[y * (line + 1) + 1 + x] + [0, left, up, (left + up) >> 1, near][data[y * (line + 1)]];
  }
  return { width, height, pixels: Array.from({ length: width * height }, (_, index) => [...out.subarray(index * 4, index * 4 + 4)]) };
}

it('a Mac gets a shape for its menu bar, black on nothing, in both sizes', () => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
  createTray();
  destroyTray();
  vi.restoreAllMocks();
  // Electron takes the colours out only when the name says so.
  expect(tray.icon).toMatch(/Template\.png$/);
  for (const [file, size] of [[tray.icon, 16], [tray.icon.replace('.png', '@2x.png'), 32]] as const) {
    const { width, height, pixels } = readPixels(file);
    expect([width, height]).toEqual([size, size]);
    expect(pixels.filter(([red, green, blue, alpha]) => alpha > 0 && red + green + blue > 0)).toEqual([]);
    // Two links, and not a plate with something on it: most of it is clear, also in the middle of each.
    const isClear = (x: number, y: number) => pixels[Math.floor(y * size) * size + Math.floor(x * size)][3] === 0;
    expect(pixels.filter(([, , , alpha]) => alpha === 0).length).toBeGreaterThan(pixels.length / 2);
    expect(pixels.filter(([, , , alpha]) => alpha > 200).length).toBeGreaterThan(pixels.length / 8);
    expect([isClear(.28, .5), isClear(.72, .55)]).toEqual([true, true]);
  }
});

it('a list that does not come is not an empty one', async () => {
  const server = http.createServer((request, response) => {
    if (request.url === '/api/devices') response.writeHead(422).end(JSON.stringify({ ok: false, error: 'no answer' }));
    else if (request.url === '/api/install/jobs') response.end('not JSON');
    else response.end(JSON.stringify({ ok: true, data: [{ id: request.headers.authorization }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  expect(await readTrayLists(url, { Authorization: 'me' })).toEqual({ devices: null, jobs: null, apps: [{ id: 'me' }] });
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  expect(await readTrayLists(url, {})).toEqual({ devices: null, jobs: null, apps: null });
});

it('a code that was asked for is told once, also when the lists did not come in between', () => {
  const next = createNotices(0, { isRepeatedFailure: () => false, renewalWindowMs: () => 0, waitsForDevice: () => false });
  const waiting = [{ id: 'job', status: 'waiting_2fa', accountId: 'a', operation: 'install', receiptAppName: 'Notes', updatedAt: '2026-06-01T00:00:00.000Z' }] as any;
  expect(next(waiting, [], 1)).toHaveLength(1);
  expect(next([], [], 2)).toEqual([]);
  expect(next(waiting, [], 3)).toEqual([]);
  expect(next([{ ...waiting[0], status: 'completed' }], [], 4)).toEqual([{ title: 'Install complete', body: 'Notes is on your device' }]);
});
