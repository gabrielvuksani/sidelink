import path from 'node:path';
import { beforeEach, expect, it, vi } from 'vitest';

const runCommand = vi.hoisted(() => vi.fn());
const bundled = vi.hoisted(() => ({ value: false, missing: '' }));
vi.mock('../src/server/utils/command', () => ({ runCommand }));
vi.mock('../src/server/utils/paths', () => ({
  getDefaultDataDir: () => '/data',
  getPythonBinaryPath: () => '/python',
  getPythonPackagesPath: () => null,
  getScriptsPath: () => '/scripts',
  hasBundledPython: () => bundled.value,
  findBundledProgram: (name: string) => (bundled.value && name !== bundled.missing ? `/app/${name}` : null),
  isPackaged: () => false,
}));

const headers = { 'X-Apple-I-MD': 'otp', 'X-Apple-I-MD-M': 'machine' };
const statePath = path.join('/data', 'anisette.provisioning');

beforeEach(() => {
  vi.resetModules();
  runCommand.mockReset();
  runCommand.mockResolvedValue({ exitCode: 0, stdout: JSON.stringify(headers), stderr: '', timedOut: false, durationMs: 1 });
  bundled.value = false;
  bundled.missing = '';
});

it.each([
  [false, '/python', [path.join('/scripts', 'anisette-helper.py')]],
  [true, '/app/sidelink-identity', []],
])('signs in with the machine identity saved in the data folder (packaged: %s)', async (packaged, program, args) => {
  bundled.value = packaged;
  const { getAnisetteData } = await import('../src/server/apple/anisette');
  await expect(getAnisetteData()).resolves.toMatchObject(headers);
  expect(runCommand).toHaveBeenCalledExactlyOnceWith(program, expect.objectContaining({
    args, env: expect.objectContaining({ SIDELINK_ANISETTE_STATE_PATH: statePath }),
  }));
});

it('says so when the packaged app has lost the program', async () => {
  bundled.value = true;
  bundled.missing = 'sidelink-identity';
  const { getAnisetteData } = await import('../src/server/apple/anisette');
  await expect(getAnisetteData()).rejects.toThrow(/sidelink-identity/);
  expect(runCommand).not.toHaveBeenCalled();
});

it.each([
  [{ exitCode: 0, stdout: '{"ok": true, "modules": {"unicorn": true}}' }, true],
  [{ exitCode: 1, stdout: '{"ok": false, "modules": {"unicorn": "ImportError: gone"}}' }, false],
])('checks the parts without asking Apple for a machine identity (%o)', async (answer, whole) => {
  runCommand.mockResolvedValue({ stderr: '', timedOut: false, durationMs: 1, ...answer });
  const { diagnoseAppleRuntime } = await import('../src/server/apple/runtime-diagnostics');
  expect((await diagnoseAppleRuntime()).checks.anisette).toBe(whole);
  const helper = path.join('/scripts', 'anisette-helper.py');
  expect(runCommand.mock.calls.map(([, { args }]) => args).filter(([script]) => script === helper)).toEqual([[helper, '--check']]);
});

it.each([
  ['answers', { exitCode: 0, stdout: '{"error": true, "error_code": -101}' }, true],
  ['ends before it has read the question', { exitCode: 1, stdout: '' }, false],
])('checks the part that signs in without signing in: it %s', async (_name, answer, works) => {
  runCommand.mockImplementation(async (_program: string, { args, input }: { args: string[]; input?: string }) => {
    if (args.includes('--check')) return { exitCode: 0, stdout: '{"ok": true}', stderr: '' };
    expect(JSON.parse(input!)).toEqual({ command: '__invalid_command__' });
    return { stderr: '', ...answer };
  });
  const { diagnoseAppleRuntime } = await import('../src/server/apple/runtime-diagnostics');
  expect(await diagnoseAppleRuntime()).toMatchObject({ ready: works, checks: { anisette: true, gsaDispatch: works } });
});

it('says so in the log when a damaged identity was replaced', async () => {
  const warn = vi.fn();
  const { setAuthLogger } = await import('../src/server/apple/auth-logger');
  setAuthLogger({ info: vi.fn(), warn, error: vi.fn() });
  runCommand.mockResolvedValue({
    exitCode: 0, stdout: JSON.stringify(headers), timedOut: false, durationMs: 1,
    stderr: 'urllib3 noise\n[sidelink] The saved Apple machine identity was damaged.\n',
  });
  const { getAnisetteData } = await import('../src/server/apple/anisette');
  await getAnisetteData();
  expect(warn.mock.calls.map(([message]) => message)).toEqual(['The saved Apple machine identity was damaged.']);
});
