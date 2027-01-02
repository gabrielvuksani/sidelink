import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  ensureDesktopRuntimeDataDirectory,
  resolveDesktopRuntimePolicy,
} from '../src/desktop/runtime-mode';

const defaultUserDataDir = path.resolve('/profiles', 'real-sidelink');

describe('desktop runtime policy', () => {
  it.each([
    [{ SIDELINK_UI_TEST: '1' }, 'SIDELINK_DATA_DIR is required'],
    [
      { SIDELINK_UI_TEST: '1', SIDELINK_DATA_DIR: defaultUserDataDir },
      'must not use the default Electron userData directory',
    ],
  ])('fails closed when UI-test data is not isolated', (env, message) => {
    expect(() => resolveDesktopRuntimePolicy(env, defaultUserDataDir)).toThrow(message);
  });

  it('keeps an interactive window while forcing isolated loopback-only startup', () => {
    const policy = resolveDesktopRuntimePolicy(
      {
        SIDELINK_UI_TEST: '1',
        SIDELINK_DATA_DIR: './ui-test-profile',
        SIDELINK_HOST: '0.0.0.0',
        SIDELINK_PORT: '4010',
      },
      defaultUserDataDir,
      '/tmp/sidelink-acceptance',
    );

    expect(policy).toMatchObject({
      mode: 'ui-test',
      isolatedDataDir: path.resolve('/tmp/sidelink-acceptance', 'ui-test-profile'),
      host: '127.0.0.1',
      port: 0,
      exitAfterStartupCheck: false,
      windowCloseBehavior: 'quit',
      integrations: {
        protocolRegistration: false,
        fileOpenHandlers: false,
        backgroundServices: false,
        physicalDeviceIO: false,
        autoUpdater: false,
        tray: false,
        globalShortcut: false,
      },
    });
  });

  it('creates a nonexistent isolated profile before Electron adopts it', () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-runtime-'));
    const isolatedDataDir = path.join(rootDir, 'nested', 'profile');

    try {
      const policy = resolveDesktopRuntimePolicy(
        {
          SIDELINK_UI_TEST: '1',
          SIDELINK_DATA_DIR: isolatedDataDir,
        },
        defaultUserDataDir,
      );

      expect(fs.existsSync(isolatedDataDir)).toBe(false);
      ensureDesktopRuntimeDataDirectory(policy);
      expect(fs.statSync(isolatedDataDir).isDirectory()).toBe(true);
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('leaves production startup unrestricted and host/port selection unchanged', () => {
    expect(resolveDesktopRuntimePolicy({}, defaultUserDataDir)).toEqual({
      mode: 'production',
      isolatedDataDir: undefined,
      host: undefined,
      port: undefined,
      exitAfterStartupCheck: false,
      windowCloseBehavior: 'hide-to-tray',
      integrations: {
        protocolRegistration: true,
        fileOpenHandlers: true,
        backgroundServices: true,
        physicalDeviceIO: true,
        autoUpdater: true,
        tray: true,
        globalShortcut: true,
      },
    });
  });

  it('preserves smoke-test precedence and lifecycle semantics', () => {
    expect(resolveDesktopRuntimePolicy({
      SIDELINK_SMOKE_TEST: '1',
      SIDELINK_UI_TEST: '1',
      SIDELINK_DATA_DIR: './smoke-profile',
    }, defaultUserDataDir)).toEqual({
      mode: 'smoke',
      isolatedDataDir: './smoke-profile',
      host: '127.0.0.1',
      port: 0,
      exitAfterStartupCheck: true,
      windowCloseBehavior: 'hide-to-tray',
      integrations: {
        protocolRegistration: false,
        fileOpenHandlers: true,
        backgroundServices: false,
        physicalDeviceIO: true,
        autoUpdater: true,
        tray: true,
        globalShortcut: true,
      },
    });
  });
});
