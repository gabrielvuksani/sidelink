// Never uses 4010 itself: a free port picked by the system stands in for it.
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { listenOnFreePort } from '../src/server/utils/listen';
import { desktopPort, resolveDesktopRuntimePolicy } from '../src/desktop/runtime-mode';
import { DEFAULTS } from '../src/shared/constants';

const open: Array<http.Server | net.Server> = [];
afterEach(() => Promise.all(open.splice(0).map((server) => new Promise((resolve) => server.close(resolve)))));
const listen = async (port: number) => {
  const server = http.createServer((_request, response) => response.end('SideLink'));
  open.push(server);
  return listenOnFreePort(server, port, '127.0.0.1');
};
async function otherProgram(): Promise<number> {
  const server = net.createServer((socket) => socket.end());
  open.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

describe('the port', () => {
  it('is the wanted one when it is free, also after a restart', async () => {
    const wanted = await otherProgram();
    await new Promise((resolve) => open.pop()!.close(resolve));
    expect(await listen(wanted)).toEqual({ port: wanted, taken: false });
    await new Promise((resolve) => open.pop()!.close(resolve));
    expect(await listen(wanted)).toEqual({ port: wanted, taken: false });
  });

  it('is another one when a program has the wanted one, and that is reported', async () => {
    const wanted = await otherProgram();
    const result = await listen(wanted);
    expect(result).toEqual({ port: expect.any(Number), taken: true });
    expect(result.port).toBeGreaterThan(wanted);
    expect(await (await fetch(`http://127.0.0.1:${result.port}`)).text()).toBe('SideLink');
  });

  it('is any free one for a test run, without a report', async () => {
    expect(await listen(0)).toEqual({ port: expect.any(Number), taken: false });
  });

  it('of the desktop app is the one iPhones know, unless a setting says otherwise', () => {
    const policy = resolveDesktopRuntimePolicy({}, '/profiles/real');
    expect(desktopPort(policy, {})).toBe(DEFAULTS.port);
    expect(desktopPort(policy, { SIDELINK_PORT: '5000' })).toBe(5000);
    expect(desktopPort(policy, { SIDELINK_DESKTOP_PORT: '5001' })).toBe(5001);
    // An empty one is none.
    expect(desktopPort(policy, { SIDELINK_PORT: ' ', SIDELINK_DESKTOP_PORT: '5001' })).toBe(5001);
    for (const wrong of ['', 'abc', '-1', '70000', '1.5']) expect(desktopPort(policy, { SIDELINK_PORT: wrong })).toBe(DEFAULTS.port);
    const test = resolveDesktopRuntimePolicy({ SIDELINK_UI_TEST: '1', SIDELINK_DATA_DIR: '/tmp/x' }, '/profiles/real');
    expect(desktopPort(test, { SIDELINK_PORT: '5000' })).toBe(0);
  });
});
