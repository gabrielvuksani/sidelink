// ─── pymobiledevice3 Device Adapter ─────────────────────────────────
// Handles device discovery, info, pairing, app install, and profiles
// using pymobiledevice3. Supports both USB and Wi-Fi connections.
//
// Uses the bundled Python binary (sidelink-python --command pmd3)
// when available, with fallback to system `python3 -m pymobiledevice3`
// for development.

import { installError } from './install-error';
import { runCommand } from '../utils/command';
import { getPythonBinaryPath, hasBundledPython, findPmd3Executable, phoneRecordsEnv } from '../utils/paths';
import type { DeviceInfo, DeviceConnectionState, DeviceTransport } from '../../shared/types';
import { DeviceError } from '../utils/errors';
import { parseInstalledProfileList, type InstalledDeviceProfile } from '../services/device-profile-evidence';

const TIMEOUT = 30_000;

// ─── Pairing State Cache ────────────────────────────────────────────
// Caches validatePairing results to avoid spawning a subprocess for
// every device on every poll cycle (every 5-15 seconds).
const pairingCache = new Map<string, { paired: boolean; expiresAt: number }>();
const PAIRING_CACHE_TTL_MS = 60_000; // 1 minute

function getCachedPairingState(udid: string): boolean | undefined {
  const entry = pairingCache.get(udid);
  return entry && Date.now() <= entry.expiresAt ? entry.paired : undefined;
}

function setCachedPairingState(udid: string, paired: boolean): void {
  pairingCache.set(udid, { paired, expiresAt: Date.now() + PAIRING_CACHE_TTL_MS });
}

/** What pymobiledevice3 says about a phone that answers and does not trust this computer. */
const NOT_PAIRED = /not paired|refused to trust|dialog approval|password protected/i;

// ─── PMD3 Invocation Helper ─────────────────────────────────────────

/**
 * Cached resolution of the pymobiledevice3 invocation strategy.
 * Resolves once per process: CLI script (venv or system) → python -m fallback.
 */
let _pmd3Resolved: { cmd: string; useModule: boolean } | undefined;

function resolvePmd3(): { cmd: string; useModule: boolean } {
  if (_pmd3Resolved) return _pmd3Resolved;

  const cli = findPmd3Executable();
  if (cli) {
    _pmd3Resolved = { cmd: cli, useModule: false };
  } else {
    // Last resort: python3 -m pymobiledevice3 (may fail if not installed)
    _pmd3Resolved = { cmd: getPythonBinaryPath(), useModule: true };
  }
  return _pmd3Resolved;
}

/**
 * Build cmd + args to invoke pymobiledevice3 correctly.
 *
 * Resolution priority:
 *   1. Bundled sidelink-python binary (packaged Electron app)
 *   2. Standalone CLI (venv or system pip install, resolved by findPmd3Executable)
 *   3. python3 -m pymobiledevice3 fallback
 *
 * Global flags (--no-color) are prepended before subcommands.
 */
function pmd3Args(...subcommandAndArgs: string[]): { cmd: string; args: string[] } {
  if (hasBundledPython()) {
    return {
      cmd: getPythonBinaryPath(),
      args: ['--command', 'pmd3', ...subcommandAndArgs],
    };
  }

  const { cmd, useModule } = resolvePmd3();
  return {
    cmd,
    args: useModule
      ? ['-m', 'pymobiledevice3', '--no-color', ...subcommandAndArgs]
      : ['--no-color', ...subcommandAndArgs],
  };
}

// ─── Routes ─────────────────────────────────────────────────────────

/** How to reach a phone: over USB or usbmux, macOS's own tunnel, or a Wi-Fi address. */
export type DeviceRoute = { udid: string } & (
  | { kind: 'usbmux' }
  | { kind: 'native' }
  | { kind: 'rsd'; host: string; port: number }
);

async function routeArgs(route: DeviceRoute): Promise<string[]> {
  if (route.kind === 'rsd') {
    // pymobiledevice3 ignores --udid next to --rsd, so check whose address it is.
    await verifyRsdDevice(route.host, route.port, route.udid);
    return ['--rsd', route.host, String(route.port)];
  }
  return [...(route.kind === 'native' ? ['--native'] : []), '--udid', route.udid];
}

async function runPmd3(command: string[], timeoutMs = TIMEOUT) {
  const { cmd, args } = pmd3Args(...command);
  const result = await runCommand(cmd, { args, timeoutMs, env: phoneRecordsEnv() });
  // On Windows its log has colours, whatever it was told.
  const stderr = result.stderr.replace(/\x1b\[[0-9;]*m/g, '');
  // pymobiledevice3 can log an error and still exit with status zero.
  return { ...result, stderr, failed: result.exitCode !== 0 || result.timedOut || /\bERROR\b/.test(stderr) };
}

/** The last error in its log, without the clock and the warnings before it. */
function lastError(stderr: string): string {
  return stderr.split(/\bERROR\b/).pop()!.trim().slice(-200);
}

async function runOnDevice(route: DeviceRoute, command: string[], timeoutMs = TIMEOUT) {
  return runPmd3([...command, ...await routeArgs(route)], timeoutMs);
}

/** It logs these words once the phone has finished installing or removing an app. */
function isConfirmed(result: { failed: boolean; stdout: string; stderr: string }): boolean {
  return !result.failed && /Installation succeed\./.test(result.stderr + result.stdout);
}

// ─── Availability Check ─────────────────────────────────────────────

/**
 * Check if pymobiledevice3 is installed and accessible.
 */
export async function ensurePmd3Available(): Promise<void> {
  const { cmd, args } = pmd3Args('--help');
  const result = await runCommand(cmd, { args, timeoutMs: 10_000, env: phoneRecordsEnv() });
  if (result.exitCode !== 0 && !result.stdout.includes('pymobiledevice3')) {
    throw new DeviceError(
      'PMD3_NOT_FOUND',
      'SideLink needs pymobiledevice3 to talk to your devices, and it is not installed',
    );
  }
}

// ─── Device Discovery ───────────────────────────────────────────────

/** What one look found. A way without an answer says nothing about the phones it leads to. */
export interface DeviceLook {
  devices: DeviceInfo[];
  /** usbmux has the phones on a cable and the older Wi-Fi route, macOS has its own tunnels. */
  unanswered: Array<{ way: 'usbmux' | 'native'; reason: string }>;
}

/** Looks for phones on a cable and over Wi-Fi. */
export async function listAllDevices(): Promise<DeviceLook> {
  const unanswered: DeviceLook['unanswered'] = [];
  const ask = async (way: 'usbmux' | 'native', look: () => Promise<DeviceInfo[]>): Promise<DeviceInfo[]> => {
    try {
      return await look();
    } catch (error) {
      unanswered.push({ way, reason: error instanceof Error ? error.message : String(error) });
      return [];
    }
  };
  const [devices, tunnels] = await Promise.all([
    ask('usbmux', listUsbmuxDevices),
    process.platform === 'darwin' ? ask('native', browseNativeDevices) : [],
  ]);

  const known = new Map(devices.map(device => [device.udid, device]));
  for (const tunnel of tunnels) {
    const listed = known.get(tunnel.udid);
    if (!listed) devices.push(tunnel);
    // usbmux can list the same phone on its older Wi-Fi route. It knows the
    // name and version, but the tunnel is the way that works.
    else if (listed.transport === 'wifi') Object.assign(listed, { nativeTunnel: true, paired: true, connection: 'online' });
  }
  return { devices, unanswered };
}

/** What a list has to look like. Anything else is no answer, and not an empty list. */
function readList(result: { failed: boolean; stdout: string; stderr: string; timedOut: boolean }): any[] {
  if (result.failed) throw new Error(result.timedOut ? 'It took too long' : lastError(result.stderr) || 'It stopped without saying why');
  const list: unknown = JSON.parse(result.stdout);
  if (!Array.isArray(list)) throw new Error('It sent no list');
  return list;
}

/**
 * The phones usbmux knows, on a cable or over Wi-Fi. The answer is an array of
 * objects with keys like ConnectionType, DeviceName, Identifier, ProductType
 * and ProductVersion.
 */
async function listUsbmuxDevices(): Promise<DeviceInfo[]> {
  const result = await runPmd3(['usbmux', 'list']);
  // Linux starts usbmuxd with the first phone on a cable, and ends it with the last.
  if (process.platform === 'linux' && /connect to usbmuxd/.test(result.stderr)) return [];
  const entries = readList(result).filter(entry => entry && ['USB', 'Network'].includes(entry.ConnectionType));
  // A phone on a cable can be there over Wi-Fi as well. The cable is the better way.
  const byUdid = new Map<string, any>();
  for (const entry of entries.sort((left, right) => Number(right.ConnectionType === 'USB') - Number(left.ConnectionType === 'USB'))) {
    const udid = entry.Identifier || entry.UniqueDeviceID || entry.SerialNumber;
    if (udid && !byUdid.has(udid)) byUdid.set(udid, entry);
  }
  return Promise.all([...byUdid].map(([udid, entry]) => describeDevice(udid, entry)));
}

/** The phones macOS reaches through its own authenticated tunnels. */
async function browseNativeDevices(): Promise<DeviceInfo[]> {
  const entries = readList(await runPmd3(['remote', 'browse', '--native', '--timeout', '1'], 10_000));
  return entries.filter(entry => entry && typeof entry.udid === 'string' && entry.udid
    && entry.authState?.rawCase === 'authenticated'
    && ['available', 'connected'].includes(entry.connectionState?.rawCase))
    // The daemon response includes pairing secrets. Only project display fields.
    .map(entry => ({
      udid: entry.udid,
      name: typeof entry.name === 'string' ? entry.name : 'Unnamed device',
      model: typeof entry.model === 'string' ? entry.model : 'Unknown',
      productType: typeof entry.model === 'string' ? entry.model : 'Unknown',
      iosVersion: 'Unknown', connection: 'online', transport: 'wifi',
      wifiAddress: null, paired: true, nativeTunnel: true,
    }));
}

// ─── Device Info ────────────────────────────────────────────────────

/**
 * Get detailed information about a specific device.
 */
export async function getDeviceInfo(udid: string): Promise<Record<string, string>> {
  const result = await runPmd3(['lockdown', 'info', '--udid', udid]);

  if (result.failed) {
    throw new DeviceError(
      'DEVICE_INFO_FAILED',
      `SideLink could not read what device ${udid} is: ${lastError(result.stderr)}`,
    );
  }

  // pymobiledevice3 lockdown info outputs JSON
  try {
    const parsed = JSON.parse(result.stdout);
    const info: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      info[k] = String(v);
    }
    return info;
  } catch {
    // Fallback: parse key: value output
    const info: Record<string, string> = {};
    for (const line of result.stdout.split('\n')) {
      const match = line.match(/^\s*(\S[^:]*?):\s+(.+)$/);
      if (match) {
        info[match[1].trim()] = match[2].trim();
      }
    }
    return info;
  }
}

// ─── Device Pairing ─────────────────────────────────────────────────

/**
 * Pair with a device (equivalent to "Trust This Computer").
 */
export async function pairDevice(udid: string): Promise<void> {
  const result = await runPmd3(['lockdown', 'pair', '--udid', udid], 60_000);

  if (result.failed) {
    throw new DeviceError(
      'DEVICE_PAIR_FAILED',
      `The device was not paired: ${lastError(result.stderr)}`,
      'Unlock it, tap Trust when it asks, and try again.',
    );
  }
  setCachedPairingState(udid, true);
}

/**
 * Validate that a device is paired. Uses a 60-second TTL cache to
 * avoid spawning a subprocess on every poll cycle.
 */
export async function validatePairing(udid: string): Promise<boolean> {
  const cached = getCachedPairingState(udid);
  if (cached !== undefined) return cached;
  const before = pairingCache.get(udid);

  // validate-pair doesn't exist in pymobiledevice3 v7+.
  // Use `lockdown info` as a proxy — if it succeeds and returns JSON, the device is paired.
  const result = await runPmd3(['lockdown', 'info', '--udid', udid]);
  const paired = !result.failed && result.stdout.trim().length > 0;
  // It was paired while this was asked, or it did not answer. Then what was known counts.
  const now = pairingCache.get(udid);
  if (now !== before || (!paired && !NOT_PAIRED.test(result.stderr))) return now?.paired ?? false;
  setCachedPairingState(udid, paired);
  return paired;
}

// ─── App Installation ───────────────────────────────────────────────

/**
 * Install an IPA on a device.
 */
export async function installApp(route: DeviceRoute, ipaPath: string): Promise<void> {
  const result = await runOnDevice(route, ['apps', 'install', ipaPath], route.kind === 'usbmux' ? 180_000 : 300_000);
  if (!isConfirmed(result)) {
    throw installError(result.stderr.trim() || result.stdout.trim());
  }
}

/**
 * Read back the exact installed bundle after a renewal. Versions are compared
 * only when the app declares them; an undefined expectation is not checked.
 */
export async function verifyInstalledApp(
  route: DeviceRoute, bundleId: string, version: string | undefined, buildVersion?: string,
): Promise<{ bundleId: string; bundleVersion: string; bundleShortVersion: string; profileValidated: true }> {
  const result = await runOnDevice(route, ['apps', 'query', bundleId]);
  if (result.failed) {
    throw new DeviceError('APP_VERIFY_FAILED', 'SideLink could not check the app on the device');
  }
  let app: Record<string, unknown> | undefined;
  try {
    app = JSON.parse(result.stdout)?.[bundleId];
  } catch {
    throw new DeviceError('APP_VERIFY_FAILED', 'SideLink could not read what the device says about the app');
  }
  if (app?.CFBundleIdentifier !== bundleId
    || (version !== undefined && app.CFBundleShortVersionString !== version)
    || (buildVersion !== undefined && app.CFBundleVersion !== buildVersion)
    || app.ProfileValidated !== true) {
    throw new DeviceError('APP_VERIFY_FAILED', 'The app on the device is not the one SideLink installed');
  }
  return {
    bundleId,
    bundleVersion: String(app.CFBundleVersion ?? ''),
    bundleShortVersion: String(app.CFBundleShortVersionString ?? ''),
    profileValidated: true,
  };
}

/** List provisioning profiles installed on the device (misagent). */
export async function listInstalledProfiles(route: DeviceRoute): Promise<InstalledDeviceProfile[]> {
  const result = await runOnDevice(route, ['provision', 'list']);
  if (result.failed) {
    throw new DeviceError('PROFILE_READ_FAILED', 'SideLink could not read the profiles on the device');
  }
  try {
    return parseInstalledProfileList(JSON.parse(result.stdout));
  } catch {
    throw new DeviceError('PROFILE_READ_FAILED', 'SideLink could not read what the device says about its profiles');
  }
}

async function verifyRsdDevice(host: string, port: number, expectedUdid: string): Promise<void> {
  const result = await runPmd3(['remote', 'rsd-info', '--rsd', host, String(port)]);
  if (result.failed) {
    throw new DeviceError('DEVICE_IDENTITY_MISMATCH', 'SideLink could not check which device answers over Wi-Fi');
  }
  try {
    if (JSON.parse(result.stdout)?.Properties?.UniqueDeviceID === expectedUdid) return;
  } catch { /* Invalid metadata is not device identity evidence. */ }
  throw new DeviceError('DEVICE_IDENTITY_MISMATCH', 'Another device answered over Wi-Fi');
}

/**
 * Uninstall an app from a device.
 */
export async function uninstallApp(route: DeviceRoute, bundleId: string): Promise<void> {
  const result = await runOnDevice(route, ['apps', 'uninstall', bundleId]);
  if (!isConfirmed(result)) {
    throw new DeviceError(
      'APP_UNINSTALL_FAILED',
      `${bundleId} could not be taken off the device: ${installError(result.stderr.trim() || result.stdout.trim()).message}`,
    );
  }
}

/**
 * List installed apps on a device.
 */
export async function listInstalledApps(route: DeviceRoute): Promise<string[]> {
  const result = await runOnDevice(route, ['apps', 'list']);
  let apps: unknown = null;
  try {
    if (!result.failed) apps = JSON.parse(result.stdout);
  } catch { /* No list is no answer, and not a phone without apps. */ }
  if (!apps || typeof apps !== 'object') {
    throw new DeviceError('DEVICE_APPS_UNREADABLE', 'SideLink could not read which apps are on the device', 'Unlock it and try again.');
  }
  return Array.isArray(apps) ? apps.map(String) : Object.keys(apps);
}

// ─── Helpers ────────────────────────────────────────────────────────

/**
 * Fetch battery and storage metrics for a paired device.
 * Best-effort: returns nulls on failure to avoid blocking device discovery.
 */
async function fetchDeviceMetrics(udid: string): Promise<{
  batteryLevel: number | null;
  diskTotalBytes: number | null;
  diskAvailableBytes: number | null;
}> {
  try {
    const info = await getDeviceInfo(udid);
    const batteryLevel = info['BatteryCurrentCapacity']
      ? Number(info['BatteryCurrentCapacity'])
      : null;
    const diskTotalBytes = info['TotalDiskCapacity']
      ? Number(info['TotalDiskCapacity'])
      : null;
    const diskAvailableBytes = info['TotalDataAvailable']
      ? Number(info['TotalDataAvailable'])
      : null;
    return {
      batteryLevel: batteryLevel !== null && !Number.isNaN(batteryLevel) ? batteryLevel : null,
      diskTotalBytes: diskTotalBytes !== null && !Number.isNaN(diskTotalBytes) ? diskTotalBytes : null,
      diskAvailableBytes: diskAvailableBytes !== null && !Number.isNaN(diskAvailableBytes) ? diskAvailableBytes : null,
    };
  } catch {
    return { batteryLevel: null, diskTotalBytes: null, diskAvailableBytes: null };
  }
}

/**
 * usbmux list already gives us some info. Using it directly avoids an extra
 * lockdown call for every device.
 */
async function describeDevice(udid: string, entry: any): Promise<DeviceInfo> {
  const transport: DeviceTransport = entry.ConnectionType === 'USB' ? 'usb' : 'wifi';
  const productType = entry.ProductType || 'Unknown';
  const paired = await validatePairing(udid);
  // Fetch battery/storage for paired devices (best-effort)
  const metrics = paired
    ? await fetchDeviceMetrics(udid)
    : { batteryLevel: null, diskTotalBytes: null, diskAvailableBytes: null };
  return {
    udid,
    name: entry.DeviceName || 'Unnamed device',
    model: productType,
    productType,
    iosVersion: entry.ProductVersion || 'Unknown',
    connection: paired ? 'online' : 'unpaired',
    transport,
    wifiAddress: transport === 'wifi' ? extractWifiAddress(entry) : null,
    paired,
    ...metrics,
  };
}

function extractWifiAddress(entry: Record<string, unknown>): string | null {
  const host = pickFirstString(entry, [
    'RSDAddress',
    'rsdAddress',
    'Address',
    'Host',
    'Hostname',
    'RemoteAddress',
  ]);

  const port = pickFirstPort(entry, [
    'RSDPort',
    'rsdPort',
    'Port',
    'RemotePort',
  ]);

  if (!host || !port) return null;
  return `${host}:${port}`;
}

function pickFirstString(entry: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const value = entry[key];
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }
  return null;
}

function pickFirstPort(entry: Record<string, unknown>, keys: string[]): number | null {
  for (const key of keys) {
    const value = entry[key];
    const asNumber = typeof value === 'number'
      ? value
      : (typeof value === 'string' ? Number.parseInt(value, 10) : Number.NaN);

    if (!Number.isNaN(asNumber) && asNumber >= 1 && asNumber <= 65535) {
      return asNumber;
    }
  }
  return null;
}
