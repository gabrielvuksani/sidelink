// What everybody who asks for devices is told when a phone, or the program that looks for it, gives no answer.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readDailyOperationsSnapshot } from '../src/server/services/daily-operations-service';
import { startTestServer, type TestServer } from './support/test-server';

const runCommand = vi.hoisted(() => vi.fn());
vi.mock('../src/server/utils/command', async (original) => ({ ...await original<object>(), runCommand }));

const says = (value: unknown) => ({ exitCode: 0, stdout: JSON.stringify(value), stderr: '', timedOut: false, durationMs: 1 });
const SILENCE = { exitCode: 1, stdout: '', stderr: '', timedOut: false, durationMs: 1 };
const phone = { Identifier: '00008140-000000000000001C', DeviceName: 'Phone', ConnectionType: 'USB' };
let answers: { devices: object; apps: object };
let sidelink: TestServer;

beforeEach(async () => {
  sidelink = await startTestServer();
  (sidelink.ctx.devices as any).options.allowPhysicalDeviceIO = true;
  answers = { devices: says([]), apps: says({}) };
  runCommand.mockImplementation(async (_cmd, { args }) => args.includes('usbmux') ? answers.devices
    : args.includes('apps') ? answers.apps : args.includes('remote') ? says([]) : says({ DeviceName: 'Phone' }));
});
afterEach(() => { vi.restoreAllMocks(); sidelink.close(); });

const find = () => sidelink.request.post('/api/devices/refresh').set(sidelink.page);
const get = (path: string, who = sidelink.page) => sidelink.request.get(path).set(who);
const today = async () => (await readDailyOperationsSnapshot(sidelink.ctx)).actions.find((action) => action.id === 'device-unavailable')?.title;
/** How many are connected, on Today and in the report of the desktop app. */
const connected = async () => [(await readDailyOperationsSnapshot(sidelink.ctx)).fleet.devices, (await get('/api/system/desktop-health')).body.data.devices].map(({ online }) => online);

it('no device is an empty list', async () => {
  expect((await find()).body).toEqual({ ok: true, data: [] });
  expect((await get('/api/devices')).body).toEqual({ ok: true, data: [] });
  expect(await today()).toBe('Connect your iPhone or iPad');
});

it('no answer is a failure, on every page and on the phone', async () => {
  answers.devices = SILENCE;
  for (const answer of [await find(), await get('/api/devices')]) {
    expect(answer.status).toBe(422);
    expect(answer.body).toEqual({ ok: false, error: expect.stringMatching(/^SideLink could not look for devices\./) });
  }
  expect((await get('/api/helper/devices', sidelink.phone)).body).toEqual({ ok: false, code: 'DEVICE_LIST_FAILED', error: 'Your computer could not look for devices. Try again in a moment.' });
  expect((await get('/api/system/desktop-health')).body.data.readiness.issues).toContain('SideLink could not look for devices.');
  expect(await today()).toBe('SideLink could not look for devices');
});

it('on Windows without iTunes, the page and the phone say what is missing', async () => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
  answers.devices = { ...SILENCE, stderr: "ERROR Failed to connect to usbmuxd socket. Make sure it's running." };
  expect((await find()).body.error).toBe('SideLink could not look for devices. On Windows it needs iTunes from Apple.');
  const answer = await get('/api/helper/devices', sidelink.phone);
  expect(answer.status).toBe(422);
  expect(answer.body).toEqual({ ok: false, code: 'DEVICE_LIST_NEEDS_ITUNES', error: 'Your computer could not look for devices. On Windows it needs iTunes from Apple.' });
});

it('a device that was there stays, with a word about the look that failed', async () => {
  answers.devices = says([phone]);
  expect((await find()).body.data).toHaveLength(1);
  expect([await connected(), await today()]).toEqual([[1, 1], undefined]);
  answers.devices = SILENCE;
  expect((await find()).status).toBe(422);
  // It is shown, but nobody can tell whether it is connected.
  expect([await connected(), await today()]).toEqual([[0, 0], 'SideLink could not look for devices']);
  expect((await get('/api/system/desktop-health')).body.data.readiness.issues).toContain('SideLink could not look for devices.');
  expect((await get('/api/devices')).body).toEqual({ ok: true, data: [expect.objectContaining({ name: 'Phone' })], problem: expect.stringMatching(/could not look/) });
});

it('a device that does not answer is not one without apps', async () => {
  answers.devices = says([phone]);
  await find();
  const ask = () => get(`/api/devices/${phone.Identifier}/capabilities`);
  expect((await ask()).body).toMatchObject({ ok: true, data: { totalAppsInstalled: 0, hasLiveContainer: false } });
  answers.apps = SILENCE;
  expect((await ask()).body).toEqual({ ok: false, error: expect.stringMatching(/could not read which apps/) });
  expect((await get(`/api/helper/devices/${phone.Identifier}/all-apps`, sidelink.phone)).body).toMatchObject({ ok: false, code: 'DEVICE_UNAVAILABLE' });
});
