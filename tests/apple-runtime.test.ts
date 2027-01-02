// Whether the parts for signing in to Apple start, without signing in.
import path from 'node:path';
import { beforeEach, expect, it, vi } from 'vitest';

const runCommand = vi.hoisted(() => vi.fn());
vi.mock('../src/server/utils/command', () => ({ runCommand }));
vi.mock('../src/server/utils/paths', async original => ({
  ...await original<typeof import('../src/server/utils/paths')>(),
  getPythonBinaryPath: () => '/python', getPythonPackagesPath: () => null, getScriptsPath: () => '/scripts',
  hasBundledPython: () => false, findBundledProgram: () => null, isPackaged: () => false,
}));
const helper = path.join('/scripts', 'identity-helper.py');

beforeEach(() => {
  vi.resetModules();
  runCommand.mockReset();
});

it.each([
  [{ exitCode: 0, stdout: '{"ok": true, "modules": {"unicorn": true}}' }, true],
  [{ exitCode: 1, stdout: '{"ok": false, "modules": {"unicorn": "ImportError: gone"}}' }, false],
])('checks the parts without asking Apple for a machine identity (%o)', async (answer, whole) => {
  runCommand.mockResolvedValue({ stderr: '', timedOut: false, durationMs: 1, ...answer });
  const { diagnoseAppleRuntime } = await import('../src/server/apple/runtime-diagnostics');
  expect((await diagnoseAppleRuntime()).checks.anisette).toBe(whole);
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
