import fs from 'node:fs';
import path from 'node:path';
import { DEFAULTS } from '../shared/constants';

export interface DesktopIntegrationPolicy {
  protocolRegistration: boolean;
  fileOpenHandlers: boolean;
  backgroundServices: boolean;
  physicalDeviceIO: boolean;
  autoUpdater: boolean;
  tray: boolean;
  globalShortcut: boolean;
}

export interface DesktopRuntimePolicy {
  mode: 'production' | 'smoke' | 'ui-test';
  isolatedDataDir: string | undefined;
  host: '127.0.0.1' | undefined;
  port: 0 | undefined;
  exitAfterStartupCheck: boolean;
  windowCloseBehavior: 'hide-to-tray' | 'quit';
  integrations: DesktopIntegrationPolicy;
}

const PRODUCTION_INTEGRATIONS: DesktopIntegrationPolicy = {
  protocolRegistration: true,
  fileOpenHandlers: true,
  backgroundServices: true,
  physicalDeviceIO: true,
  autoUpdater: true,
  tray: true,
  globalShortcut: true,
};

const UI_TEST_INTEGRATIONS: DesktopIntegrationPolicy = {
  protocolRegistration: false,
  fileOpenHandlers: false,
  backgroundServices: false,
  physicalDeviceIO: false,
  autoUpdater: false,
  tray: false,
  globalShortcut: false,
};

function comparablePath(value: string, cwd: string): string {
  let resolved = path.resolve(cwd, value);
  try {
    resolved = fs.realpathSync.native(resolved);
  } catch {
    // A new isolated directory does not exist until Electron creates it.
  }
  return process.platform === 'win32' || process.platform === 'darwin'
    ? resolved.toLowerCase()
    : resolved;
}

/** Paired iPhones look for SideLink on the same port every time. */
export function desktopPort(policy: Pick<DesktopRuntimePolicy, 'port'>, env: NodeJS.ProcessEnv): number {
  if (policy.port !== undefined) return policy.port;
  const chosen = Number(env.SIDELINK_PORT || env.SIDELINK_DESKTOP_PORT || DEFAULTS.port);
  return Number.isInteger(chosen) && chosen >= 0 && chosen <= 65_535 ? chosen : DEFAULTS.port;
}

export function isDesktopUiTestMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.SIDELINK_SMOKE_TEST !== '1' && env.SIDELINK_UI_TEST === '1';
}

export function ensureDesktopRuntimeDataDirectory(policy: DesktopRuntimePolicy): void {
  if (!policy.isolatedDataDir) return;
  fs.mkdirSync(policy.isolatedDataDir, { recursive: true });
}

export function resolveDesktopRuntimePolicy(
  env: NodeJS.ProcessEnv,
  defaultUserDataDir: string,
  cwd = process.cwd(),
): DesktopRuntimePolicy {
  if (env.SIDELINK_SMOKE_TEST === '1') {
    const smokeDataDir = env.SIDELINK_DATA_DIR;
    if (!smokeDataDir) {
      throw new Error('SIDELINK_DATA_DIR is required in desktop smoke-test mode');
    }
    return {
      mode: 'smoke',
      isolatedDataDir: smokeDataDir,
      host: '127.0.0.1',
      port: 0,
      exitAfterStartupCheck: true,
      windowCloseBehavior: 'hide-to-tray',
      integrations: {
        ...PRODUCTION_INTEGRATIONS,
        protocolRegistration: false,
        backgroundServices: false,
      },
    };
  }

  if (!isDesktopUiTestMode(env)) {
    return {
      mode: 'production',
      isolatedDataDir: undefined,
      host: undefined,
      port: undefined,
      exitAfterStartupCheck: false,
      windowCloseBehavior: 'hide-to-tray',
      integrations: { ...PRODUCTION_INTEGRATIONS },
    };
  }

  const configuredDataDir = env.SIDELINK_DATA_DIR?.trim();
  if (!configuredDataDir) {
    throw new Error('SIDELINK_DATA_DIR is required in desktop UI-test mode');
  }

  const isolatedDataDir = path.resolve(cwd, configuredDataDir);
  if (comparablePath(isolatedDataDir, cwd) === comparablePath(defaultUserDataDir, cwd)) {
    throw new Error('Desktop UI-test mode must not use the default Electron userData directory');
  }

  return {
    mode: 'ui-test',
    isolatedDataDir,
    host: '127.0.0.1',
    port: 0,
    exitAfterStartupCheck: false,
    windowCloseBehavior: 'quit',
    integrations: { ...UI_TEST_INTEGRATIONS },
  };
}
