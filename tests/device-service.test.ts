import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { DeviceLook } from '../src/server/adapters/device-adapter';
import type { DeviceInfo } from '../src/shared/types';

const listAllDevices = vi.fn(async (): Promise<DeviceLook> => ({ devices: [], unanswered: [] }));
const finds = (...devices: DeviceInfo[]): DeviceLook => ({ devices, unanswered: [] });
const installApp = vi.fn(async () => {});
const verifyInstalledApp = vi.fn(async () => ({ bundleId: 'com.demo', bundleVersion: '12', bundleShortVersion: '1.2', profileValidated: true as const }));
const listInstalledProfiles = vi.fn(async () => []);
const ensurePmd3Available = vi.fn(async () => {});
const pairDevice = vi.fn(async () => {});
const uninstallApp = vi.fn(async () => {});
const listInstalledApps = vi.fn(async () => [] as string[]);

vi.mock('../src/server/adapters/device-adapter', () => ({
  listAllDevices,
  installApp,
  listInstalledProfiles,
  verifyInstalledApp,
  ensurePmd3Available,
  pairDevice,
  uninstallApp,
  listInstalledApps,
}));

function makeLogger() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };
}

describe('DeviceService install routing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('uses USB install for usb transport', async () => {
    const { DeviceService } = await import('../src/server/services/device-service');
    listAllDevices.mockResolvedValueOnce(finds(
      {
        udid: 'usb-1',
        name: 'USB Phone',
        model: 'iPhone',
        productType: 'iPhone15,2',
        iosVersion: '18.0',
        connection: 'online',
        transport: 'usb',
        wifiAddress: null,
        paired: true,
      },
    ));

    const service = new DeviceService(makeLogger() as any);
    await service.refresh();
    await service.installApp('usb-1', '/tmp/app.ipa');

    expect(installApp).toHaveBeenCalledWith({ kind: 'usbmux', udid: 'usb-1' }, '/tmp/app.ipa');
  });

  it('uses Wi-Fi RSD install when endpoint is available', async () => {
    const { DeviceService } = await import('../src/server/services/device-service');
    listAllDevices.mockResolvedValueOnce(finds(
      {
        udid: 'wifi-1',
        name: 'WiFi Phone',
        model: 'iPhone',
        productType: 'iPhone15,2',
        iosVersion: '18.0',
        connection: 'online',
        transport: 'wifi',
        wifiAddress: '192.168.1.20:58783',
        paired: true,
      },
    ));

    const service = new DeviceService(makeLogger() as any);
    await service.refresh();
    await service.installApp('wifi-1', '/tmp/app.ipa');

    const route = { kind: 'rsd', udid: 'wifi-1', host: '192.168.1.20', port: 58783 };
    expect(installApp).toHaveBeenCalledWith(route, '/tmp/app.ipa');
    await service.verifyInstalledApp('wifi-1', 'com.demo', '1.2', '12');
    expect(verifyInstalledApp).toHaveBeenCalledWith(route, 'com.demo', '1.2', '12');
  });

  it('uses the authenticated native tunnel and exact UDID for install and strict readback', async () => {
    const { DeviceService } = await import('../src/server/services/device-service');
    listAllDevices.mockResolvedValueOnce(finds({ udid: 'native-1', name: 'Named Phone', model: 'iPhone', productType: 'iPhone15,2', iosVersion: '27.0', connection: 'online', transport: 'wifi', wifiAddress: null, paired: true, nativeTunnel: true }));
    const service = new DeviceService(makeLogger() as any);
    await service.refresh();
    await service.installApp('native-1', '/tmp/app.ipa');
    const route = { kind: 'native', udid: 'native-1' };
    expect(installApp).toHaveBeenCalledWith(route, '/tmp/app.ipa');
    await expect(service.verifyInstalledApp('native-1', 'com.demo', '1.2', '12')).resolves.toMatchObject({ deviceUdid: 'native-1', deviceName: 'Named Phone', profileValidated: true, profileExpirySource: 'issued-profile' });
    expect(verifyInstalledApp).toHaveBeenCalledWith(route, 'com.demo', '1.2', '12');
  });

  it.each([
    ['usb', null, undefined, { kind: 'usbmux', udid: 'phone' }],
    ['wifi', '192.168.1.20:58783', undefined, { kind: 'rsd', udid: 'phone', host: '192.168.1.20', port: 58783 }],
    ['wifi', '192.168.1.20:58783', true, { kind: 'native', udid: 'phone' }],
  ] as const)('installs, reads back, lists and removes on the same route (%s, %s, native %s)', async (transport, wifiAddress, nativeTunnel, route) => {
    const { DeviceService } = await import('../src/server/services/device-service');
    listAllDevices.mockResolvedValueOnce(finds({ udid: 'phone', name: 'Phone', model: 'iPhone', productType: 'iPhone15,2', iosVersion: '18.0', connection: 'online', transport, wifiAddress, paired: true, nativeTunnel }));
    const service = new DeviceService(makeLogger() as any);
    await service.refresh();
    await service.installApp('phone', '/tmp/app.ipa');
    await service.verifyInstalledApp('phone', 'com.demo', '1.2', '12');
    await service.readInstalledProfiles('phone');
    await service.listInstalledApps('phone');
    await service.uninstallApp('phone', 'com.demo');
    for (const call of [installApp, verifyInstalledApp, listInstalledProfiles, listInstalledApps, uninstallApp]) {
      expect((call.mock.calls as unknown[][]).map(([first]) => first)).toEqual([route]);
    }
  });

  it('falls back to UDID install if Wi-Fi endpoint is missing', async () => {
    const { DeviceService } = await import('../src/server/services/device-service');
    listAllDevices.mockResolvedValueOnce(finds(
      {
        udid: 'wifi-2',
        name: 'WiFi Phone',
        model: 'iPhone',
        productType: 'iPhone15,2',
        iosVersion: '18.0',
        connection: 'online',
        transport: 'wifi',
        wifiAddress: null,
        paired: true,
      },
    ));

    const service = new DeviceService(makeLogger() as any);
    await service.refresh();
    await service.installApp('wifi-2', '/tmp/app.ipa');

    expect(installApp).toHaveBeenCalledWith({ kind: 'usbmux', udid: 'wifi-2' }, '/tmp/app.ipa');
  });

  it('blocks every physical device adapter boundary in isolated UI-test mode', async () => {
    const { DeviceService } = await import('../src/server/services/device-service');
    const service = new DeviceService(makeLogger() as any, { allowPhysicalDeviceIO: false });

    service.startPolling(1);
    service.stopPolling();

    await expect(service.checkAvailability()).resolves.toBe(false);
    await expect(service.refresh()).resolves.toEqual([]);
    await expect(service.pair('00008140-000000000000001C')).rejects.toMatchObject({ code: 'DEVICE_IO_DISABLED' });
    await expect(service.installApp('00008140-000000000000001C', '/tmp/app.ipa')).rejects.toMatchObject({ code: 'DEVICE_IO_DISABLED' });
    await expect(service.uninstallApp('00008140-000000000000001C', 'com.example.app')).rejects.toMatchObject({ code: 'DEVICE_IO_DISABLED' });
    await expect(service.listInstalledApps('00008140-000000000000001C')).rejects.toMatchObject({ code: 'DEVICE_IO_DISABLED' });

    await expect(service.verifyInstalledApp('device-1', 'com.demo', '1.2', '12')).rejects.toMatchObject({ code: 'DEVICE_IO_DISABLED' });
    expect(verifyInstalledApp).not.toHaveBeenCalled();
    expect(ensurePmd3Available).not.toHaveBeenCalled();
    expect(listAllDevices).not.toHaveBeenCalled();
    expect(pairDevice).not.toHaveBeenCalled();
    expect(installApp).not.toHaveBeenCalled();
    expect(uninstallApp).not.toHaveBeenCalled();
    expect(listInstalledApps).not.toHaveBeenCalled();
  });
});

describe('looking for devices', () => {
  const phone = (udid: string, change: Partial<DeviceInfo> = {}): DeviceInfo => ({ udid, name: udid, model: 'iPhone', productType: 'iPhone15,2', iosVersion: '18.0', connection: 'online', transport: 'usb', wifiAddress: null, paired: true, ...change });
  const noAnswer = (...ways: Array<'usbmux' | 'native'>): DeviceLook => ({ devices: [], unanswered: ways.map(way => ({ way, reason: `${way} is silent` })) });
  /** A look that ends when the test says so. */
  const later = () => {
    let end!: (look: DeviceLook) => void;
    listAllDevices.mockImplementationOnce(() => new Promise(resolve => { end = resolve; }));
    return (look: DeviceLook) => end(look);
  };
  const start = async () => {
    const { DeviceService } = await import('../src/server/services/device-service');
    const logs = makeLogger();
    return { logs, service: new DeviceService(logs as any) };
  };
  const names = (devices: DeviceInfo[]) => devices.map(device => device.udid);
  beforeEach(() => { vi.clearAllMocks(); listAllDevices.mockReset(); });

  it('happens once at a time, so an older answer never undoes a newer one', async () => {
    const { service, logs } = await start();
    const first = later();
    const second = later();
    const one = service.refresh();
    await vi.waitFor(() => expect(listAllDevices).toHaveBeenCalledTimes(1));
    const two = service.refresh();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(listAllDevices).toHaveBeenCalledTimes(1);
    first(finds());
    await vi.waitFor(() => expect(listAllDevices).toHaveBeenCalledTimes(2));
    // Asked while the first one ran, so it gets a look that began after it asked.
    second(finds(phone('just plugged in')));
    expect(names(await two)).toEqual(['just plugged in']);
    await one;
    expect(names(service.list())).toEqual(['just plugged in']);
    expect(logs.info.mock.calls.map(([code]) => code)).toEqual(['DEVICE_CONNECTED']);
  });

  it('says that it got no answer, and takes no phone away for it', async () => {
    const { service, logs } = await start();
    const seen: string[][] = [];
    service.onChange(devices => seen.push(names(devices)));
    listAllDevices.mockResolvedValueOnce(noAnswer('usbmux'));
    await expect(service.refresh()).rejects.toMatchObject({ code: 'DEVICE_LIST_FAILED' });
    await expect(service.known()).rejects.toMatchObject({ code: 'DEVICE_LIST_FAILED' });

    listAllDevices.mockResolvedValueOnce(finds(phone('a')));
    expect(names(await service.refresh())).toEqual(['a']);
    listAllDevices.mockResolvedValue(noAnswer('usbmux'));
    await expect(service.refresh()).rejects.toMatchObject({ code: 'DEVICE_LIST_FAILED' });
    await expect(service.refresh()).rejects.toMatchObject({ code: 'DEVICE_LIST_FAILED' });
    expect(names(await service.known())).toEqual(['a']);
    expect(service.problem).not.toBeNull();

    listAllDevices.mockResolvedValueOnce(finds());
    await expect(service.refresh()).resolves.toEqual([]);
    await expect(service.known()).resolves.toEqual([]);
    expect(service.problem).toBeNull();
    // The first look without an answer is news: the phone stays, and nobody knows whether it is there.
    expect(seen).toEqual([['a'], ['a'], []]);
    expect(logs.info.mock.calls.map(([code]) => code)).toEqual(['DEVICE_CONNECTED', 'DEVICE_DISCONNECTED']);
    // Each problem is in the log once, and not with every look.
    expect(logs.warn).toHaveBeenCalledTimes(2);
  });

  it('keeps only the phones of the way that gave no answer', async () => {
    const { service } = await start();
    listAllDevices.mockResolvedValueOnce(finds(phone('cable'), phone('tunnel', { transport: 'wifi', nativeTunnel: true })));
    await service.refresh();
    listAllDevices.mockResolvedValueOnce({ devices: [phone('other')], unanswered: [{ way: 'native', reason: 'silent' }] });
    expect(names(await service.refresh())).toEqual(['other', 'tunnel']);
  });

  it('waits for the first look before it says that there is none', async () => {
    const { service } = await start();
    const end = later();
    service.startPolling(60_000);
    const asked = service.known();
    end(finds(phone('a')));
    expect(names(await asked)).toEqual(['a']);
    service.stopPolling();
  });

  it('a pairing that worked stays one when the next look fails', async () => {
    const { service } = await start();
    listAllDevices.mockResolvedValueOnce(noAnswer('usbmux'));
    await expect(service.pair('a')).resolves.toBeUndefined();
  });
});
