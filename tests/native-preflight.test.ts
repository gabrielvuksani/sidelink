import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const root = process.cwd();
const require = createRequire(path.join(root, 'tests/native-preflight.test.ts'));

function runPreflight(script: string, options: {
  runtimeChecks: boolean[];
  prebuildAvailable?: boolean;
  nodeVersion?: string;
}) {
  const checks = [...options.runtimeChecks];
  const spawnSync = vi.fn((_command: string, args: string[]) => {
    if (args[0] === '-e') {
      return { status: checks.shift() ? 0 : 1, stdout: '', stderr: 'native ABI mismatch' };
    }
    return { status: 0 };
  });
  const installPrebuild = vi.fn(() => options.prebuildAvailable ?? false);
  const rmSync = vi.fn();
  const versionSource = fs.readFileSync(path.join(root, 'scripts/check-node-version.cjs'), 'utf8');
  const versionModule = { exports: {} as { assertSupportedNodeVersion: () => void } };
  const contextProcess = {
    ...process,
    versions: { ...process.versions, node: options.nodeVersion ?? '22.23.1' },
  };
  vm.runInNewContext(versionSource, {
    require: () => require('../package.json'),
    module: versionModule,
    process: contextProcess,
  });

  const run = () => vm.runInNewContext(fs.readFileSync(path.join(root, 'scripts', script), 'utf8'), {
    require: (name: string) => {
      if (name === 'node:child_process') return { spawnSync };
      if (name === 'node:fs') return { existsSync: () => true, rmSync };
      if (name === 'electron') return '/fixture/electron';
      if (name === './install-native-prebuild.cjs') return { installPrebuild };
      if (name === './check-node-version.cjs') return versionModule.exports;
      return require(name);
    },
    __dirname: path.join(root, 'scripts'),
    process: contextProcess,
    console: { log: vi.fn(), warn: vi.fn() },
  });

  return { run, spawnSync, installPrebuild, rmSync };
}

describe('native runtime preflight', () => {
  it('rejects an unsupported host Node before rebuilding or replacing a binding', () => {
    const fixture = runPreflight('node-native-preflight.cjs', {
      runtimeChecks: [], nodeVersion: '26.4.0',
    });
    expect(fixture.run).toThrow('SideLink requires Node >=22.12 <23; found 26.4.0');
    expect(fixture.spawnSync).not.toHaveBeenCalled();
    expect(fixture.installPrebuild).not.toHaveBeenCalled();
    expect(fixture.rmSync).not.toHaveBeenCalled();
  });

  it('leaves a working Electron binding in place without rebuilding', () => {
    const fixture = runPreflight('desktop-native-preflight.cjs', { runtimeChecks: [true] });
    fixture.run();
    expect(fixture.spawnSync).toHaveBeenCalledTimes(1);
    expect(fixture.installPrebuild).not.toHaveBeenCalled();
    expect(fixture.spawnSync.mock.calls[0][0]).toBe('/fixture/electron');
  });

  it('repairs a Node-to-Electron mismatch using only the Electron prebuild', () => {
    const fixture = runPreflight('desktop-native-preflight.cjs', {
      runtimeChecks: [false, true], prebuildAvailable: true,
    });
    fixture.run();
    expect(fixture.installPrebuild).toHaveBeenCalledWith('electron');
    expect(fixture.spawnSync.mock.calls.every(([, args]) => args[0] === '-e')).toBe(true);
  });

  it('uses the Electron dependency rebuild when no working prebuild exists', () => {
    const fixture = runPreflight('desktop-native-preflight.cjs', { runtimeChecks: [false, true] });
    fixture.run();
    const rebuilds = fixture.spawnSync.mock.calls.filter(([, args]) => args[0] !== '-e');
    expect(rebuilds).toEqual([['npm', ['run', 'desktop:deps'], expect.anything()]]);
  });

  it('reports a failed Electron repair instead of accepting a host Node rebuild', () => {
    const fixture = runPreflight('desktop-native-preflight.cjs', { runtimeChecks: [false, false] });
    expect(fixture.run).toThrow('Native module mismatch persists after the Electron rebuild');
    expect(fixture.spawnSync.mock.calls.filter(([, args]) => args[0] !== '-e'))
      .toEqual([['npm', ['run', 'desktop:deps'], expect.anything()]]);
  });

  it('restores the host Node prebuild after an Electron run', () => {
    const fixture = runPreflight('node-native-preflight.cjs', {
      runtimeChecks: [false, true], prebuildAvailable: true,
    });
    fixture.run();
    expect(fixture.installPrebuild).toHaveBeenCalledWith('node');
    expect(fixture.rmSync).not.toHaveBeenCalled();
  });
});

describe('bundled native prebuild identity', () => {
  function fixture(versionedBundleExists: boolean) {
    const copyFileSync = vi.fn();
    const module = { exports: {} as { installPrebuild: (runtime: string) => boolean } };
    vm.runInNewContext(fs.readFileSync(path.join(root, 'scripts/install-native-prebuild.cjs'), 'utf8'), {
      require: (name: string) => {
        if (name === 'node:fs') return {
          existsSync: (file: string) => !file.includes('better-sqlite3-12.9.0') || versionedBundleExists,
          mkdirSync: vi.fn(),
          copyFileSync,
        };
        if (name === 'node:child_process') return { spawnSync: () => ({ status: 0, stdout: '140' }) };
        if (name === 'electron') return '/fixture/electron';
        if (name === 'better-sqlite3/package.json') return { version: '12.9.0' };
        return require(name);
      },
      module,
      __dirname: path.join(root, 'scripts'),
      process: { platform: 'darwin', arch: 'arm64', versions: { modules: '127' }, env: {} },
      console: { log: vi.fn(), warn: vi.fn() },
    });
    return { ...module.exports, copyFileSync };
  }

  it('does not install a legacy ABI-compatible binary with no package version', () => {
    const installer = fixture(false);
    expect(installer.installPrebuild('node')).toBe(false);
    expect(installer.copyFileSync).not.toHaveBeenCalled();
  });

  it.each([['node', '127'], ['electron', '140']])('selects the exact package version and %s ABI', (runtime, abi) => {
    const installer = fixture(true);
    expect(installer.installPrebuild(runtime)).toBe(true);
    expect(installer.copyFileSync).toHaveBeenCalledWith(
      path.join(root, 'prebuilds', 'better-sqlite3-12.9.0', 'darwin-arm64', `better_sqlite3.node.${runtime}-abi-${abi}`),
      path.join(root, 'node_modules', 'better-sqlite3', 'build', 'Release', 'better_sqlite3.node'),
    );
  });
});
