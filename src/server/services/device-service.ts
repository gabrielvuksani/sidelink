// ─── Device Service ──────────────────────────────────────────────────
// Wraps the pymobiledevice3 adapter with caching, polling, and
// event emission for the rest of the application.

import * as pmd3 from '../adapters/device-adapter';
import type { DeviceLook, DeviceRoute } from '../adapters/device-adapter';
import type { DeviceInfo, InstallVerification } from '../../shared/types';
import type { LogService } from './log-service';
import { LOG_CODES } from '../../shared/constants';
import { DeviceError } from '../utils/errors';
import type { InstalledDeviceProfile } from './device-profile-evidence';

/** Older than this, a look says nothing about now. The computer was asleep, or the look after it hangs. */
const JUST_NOW_MS = 60_000;

export interface DeviceServiceOptions {
  allowPhysicalDeviceIO?: boolean;
}

export class DeviceService {
  private devices: Map<string, DeviceInfo> = new Map();
  private pollTimer: NodeJS.Timeout | null = null;
  private looking: Promise<DeviceInfo[]> | null = null;
  private hasLooked = false;
  private lookedAtMs = 0;
  /** Why the last look could not see everything. */
  problem: DeviceError | null = null;
  private listeners: Array<(devices: DeviceInfo[]) => void> = [];

  constructor(
    private logs: LogService,
    private readonly options: DeviceServiceOptions = {},
  ) {}

  /**
   * Check if pymobiledevice3 is available.
   */
  async checkAvailability(): Promise<boolean> {
    if (!this.physicalDeviceIOEnabled) return false;
    try {
      await pmd3.ensurePmd3Available();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Start periodic device polling.
   */
  startPolling(intervalMs: number = 5_000): void {
    if (!this.physicalDeviceIOEnabled) return;
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => void this.look(), intervalMs);
    // Also do an immediate refresh
    void this.look();
  }

  /**
   * Stop device polling.
   */
  stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  /**
   * Looks for devices now, and says so when there was no answer. A look that
   * already runs may have missed what was just plugged in, so this waits for it
   * and looks again.
   */
  async refresh(): Promise<DeviceInfo[]> {
    if (!this.physicalDeviceIOEnabled) return [];
    await this.looking;
    const found = await this.look();
    if (found.length === 0 && this.problem) throw this.problem;
    return this.list();
  }

  /**
   * The devices for somebody who asks. An empty list means that there is none:
   * this waits for the first look, and fails when SideLink could not find out.
   */
  async known(): Promise<DeviceInfo[]> {
    if (!this.hasLooked) await this.looking;
    if (this.devices.size === 0 && this.problem) throw this.problem;
    return this.list();
  }

  /** One look at a time, so a late answer never undoes a newer one. Gives what this look itself found. */
  private look(): Promise<DeviceInfo[]> {
    this.looking ??= this.lookOnce().finally(() => { this.looking = null; });
    return this.looking;
  }

  private async lookOnce(): Promise<DeviceInfo[]> {
    const { devices, unanswered } = await pmd3.listAllDevices();
    this.hasLooked = true;
    this.lookedAtMs = Date.now();
    this.noteProblem(unanswered);

    const freshMap = new Map(devices.map(d => [d.udid, d]));
    for (const [udid, device] of this.devices) {
      // Without an answer nobody knows whether it is gone.
      const isUnknown = unanswered.some(({ way }) => way === (device.nativeTunnel ? 'native' : 'usbmux'));
      if (!freshMap.has(udid) && isUnknown) freshMap.set(udid, { ...device, isUncertain: true });
    }
    const isAnyLost = [...freshMap].some(([udid, device]) => device.isUncertain && !this.devices.get(udid)?.isUncertain);

    // Detect connect/disconnect events
    for (const [udid, device] of freshMap) {
      if (!this.devices.has(udid)) {
        this.logs.info(LOG_CODES.DEVICE_CONNECTED, `Device connected: ${device.name}`, {
          udid, transport: device.transport,
        });
      }
    }
    for (const [udid, device] of this.devices) {
      if (!freshMap.has(udid)) {
        this.logs.info(LOG_CODES.DEVICE_DISCONNECTED, `Device disconnected: ${device.name}`, {
          udid,
        });
      }
    }

    this.devices = freshMap;
    // With no answer at all there is nothing new to tell, except that nobody knows any more where a phone is.
    if (devices.length > 0 || unanswered.length === 0 || isAnyLost) this.notifyListeners(this.list());
    return devices;
  }

  /** The log gets a problem once, and not again with every look. */
  private noteProblem(unanswered: DeviceLook['unanswered']): void {
    const before = this.problem;
    const reason = unanswered.map((entry) => entry.reason).join(' ');
    const needsItunes = process.platform === 'win32' && /usbmuxd/.test(reason);
    this.problem = unanswered.length === 0 ? null : new DeviceError(
      needsItunes ? 'DEVICE_LIST_NEEDS_ITUNES' : 'DEVICE_LIST_FAILED',
      'SideLink could not look for devices',
      needsItunes ? 'On Windows it needs iTunes from Apple.' : 'Try again in a moment.',
    );
    if (this.problem && !before) this.logs.warn(LOG_CODES.DEVICE_LOOK_FAILED, `SideLink could not look for devices everywhere: ${reason}`);
  }

  /**
   * Get all currently known devices. Empty also when SideLink could not find out, see `known`.
   * One it did not see just now says so, see `reachable-phone.ts` for what that means.
   */
  list(): DeviceInfo[] {
    const isOld = Math.abs(Date.now() - this.lookedAtMs) > JUST_NOW_MS;
    return Array.from(this.devices.values(), device => (isOld ? { ...device, isUncertain: true } : device));
  }

  /**
   * Get a specific device by UDID.
   */
  get(udid: string): DeviceInfo | undefined {
    return this.list().find(device => device.udid === udid);
  }

  /**
   * Pair with a device.
   */
  async pair(udid: string): Promise<void> {
    this.assertPhysicalDeviceIOEnabled();
    await pmd3.pairDevice(udid);
    this.logs.info(LOG_CODES.DEVICE_PAIRED, `Device paired: ${udid}`, { udid });
    // The pairing worked, whatever the next look says.
    await this.refresh().catch(() => {});
  }

  /**
   * Install an IPA on a device.
   */
  async installApp(udid: string, ipaPath: string): Promise<void> {
    await pmd3.installApp(this.routeTo(udid), ipaPath);
  }

  async uninstallApp(udid: string, bundleId: string): Promise<void> {
    await pmd3.uninstallApp(this.routeTo(udid), bundleId);
  }

  async verifyInstalledApp(udid: string, bundleId: string, version: string | undefined, buildVersion: string | undefined): Promise<InstallVerification> {
    const route = this.routeTo(udid);
    const device = this.connectedDevice(udid);
    const result = await pmd3.verifyInstalledApp(route, bundleId, version, buildVersion);
    return { ...result, deviceUdid: udid, deviceName: device.name, verifiedAt: new Date().toISOString(), profileExpirySource: 'issued-profile' };
  }

  async readInstalledProfiles(udid: string): Promise<InstalledDeviceProfile[]> {
    const route = this.routeTo(udid);
    this.connectedDevice(udid);
    return pmd3.listInstalledProfiles(route);
  }

  async listInstalledApps(udid: string): Promise<string[]> {
    return pmd3.listInstalledApps(this.routeTo(udid));
  }

  /** The one place that decides how to reach a phone, whatever is done with it. */
  private routeTo(udid: string): DeviceRoute {
    this.assertPhysicalDeviceIOEnabled();
    const device = this.get(udid);
    if (device?.nativeTunnel) return { kind: 'native', udid };
    const address = device?.transport === 'wifi' ? parseWifiEndpoint(device.wifiAddress) : null;
    return address ? { kind: 'rsd', udid, ...address } : { kind: 'usbmux', udid };
  }

  private connectedDevice(udid: string): DeviceInfo {
    const device = this.get(udid);
    if (!device) throw new DeviceError('DEVICE_NOT_CONNECTED', 'The device is no longer connected. Connect it and try again');
    return device;
  }

  /**
   * Subscribe to device list changes.
   */
  onChange(listener: (devices: DeviceInfo[]) => void): () => void {
    this.listeners.push(listener);
    return () => {
      this.listeners = this.listeners.filter(l => l !== listener);
    };
  }

  private notifyListeners(devices: DeviceInfo[]): void {
    for (const listener of this.listeners) {
      try { listener(devices); } catch (err) {
        console.warn('[device-service] Listener error:', err);
      }
    }
  }

  private get physicalDeviceIOEnabled(): boolean {
    return this.options.allowPhysicalDeviceIO !== false;
  }

  private assertPhysicalDeviceIOEnabled(): void {
    if (this.physicalDeviceIOEnabled) return;
    throw new DeviceError(
      'DEVICE_IO_DISABLED',
      'Physical device access is disabled in interactive UI-test mode.',
    );
  }
}

function parseWifiEndpoint(wifiAddress: string | null): { host: string; port: number } | null {
  if (!wifiAddress) return null;

  // Supports common host:port forms (including IPv6 without brackets by
  // splitting on the final colon).
  const match = wifiAddress.match(/^(.*):(\d{1,5})$/);
  if (!match) return null;

  const host = match[1].trim();
  const port = Number.parseInt(match[2], 10);
  if (!host || Number.isNaN(port) || port < 1 || port > 65535) return null;

  return { host, port };
}
