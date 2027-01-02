import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const runCommand = vi.hoisted(() => vi.fn());
vi.mock('../src/server/utils/command', () => ({ runCommand }));
vi.mock('../src/server/utils/paths', () => ({
  hasBundledPython: () => false,
  findPmd3Executable: () => '/venv/bin/pymobiledevice3',
  getPythonBinaryPath: () => '/venv/bin/python',
  phoneRecordsEnv: () => ({ XDG_DATA_HOME: '/data' }),
}));

const result = (stdout: unknown, stderr = '') => ({
  exitCode: 0, stdout: JSON.stringify(stdout), stderr, timedOut: false, durationMs: 1,
});

describe('device discovery and native installation', () => {
  beforeEach(() => {
    vi.resetModules();
    runCommand.mockReset();
  });

  it('filters usbmux by ConnectionType without removed CLI flags', async () => {
    runCommand.mockImplementation(async (_cmd, { args }) => {
      if (args.includes('usbmux')) return result([
        { Identifier: 'usb-phone', DeviceName: 'USB', ConnectionType: 'USB' },
        { Identifier: 'wifi-phone', DeviceName: 'WiFi', ConnectionType: 'Network' },
      ]);
      return result({ DeviceName: 'Phone' });
    });
    const { ensurePmd3Available, listAllDevices } = await import('../src/server/adapters/device-adapter');
    const { devices } = await listAllDevices();
    expect(devices.map(d => [d.udid, d.transport])).toEqual([['usb-phone', 'usb'], ['wifi-phone', 'wifi']]);
    expect(runCommand.mock.calls[0][1].args).toEqual(['--no-color', 'usbmux', 'list']);
    await ensurePmd3Available();
    expect(runCommand.mock.calls.every(([, { env }]) => env.XDG_DATA_HOME === '/data')).toBe(true);
  });

  it('lists a phone once, over its cable, when it is there over Wi-Fi too', async () => {
    runCommand.mockImplementation(async (_cmd, { args }) => {
      if (args.includes('usbmux')) return result([
        { Identifier: 'phone', DeviceName: 'Phone', ConnectionType: 'Network' },
        { Identifier: 'phone', DeviceName: 'Phone', ConnectionType: 'USB' },
      ]);
      if (args.includes('remote')) return result([{ udid: 'phone', name: 'Phone', authState: { rawCase: 'authenticated' }, connectionState: { rawCase: 'connected' } }]);
      return result({ DeviceName: 'Phone' });
    });
    const { listAllDevices } = await import('../src/server/adapters/device-adapter');
    const { devices } = await listAllDevices();
    expect(devices).toEqual([expect.objectContaining({ udid: 'phone', transport: 'usb' })]);
    expect(devices[0].nativeTunnel).toBeUndefined();
  });

  describe('no device and no answer are two things', () => {
    const fails = (change: object = {}) => ({ ...result(null), stdout: '', exitCode: 1, ...change });
    const look = async () => (await import('../src/server/adapters/device-adapter')).listAllDevices();
    const platform = (name: string) => vi.spyOn(process, 'platform', 'get').mockReturnValue(name as NodeJS.Platform);
    afterEach(() => { vi.restoreAllMocks(); });

    it('an empty list is an answer', async () => {
      runCommand.mockResolvedValue(result([]));
      expect(await look()).toEqual({ devices: [], unanswered: [] });
    });

    it.each([
      ['it stops with an error and says nothing', fails(), /without saying why/],
      ['it stops with an error', fails({ stderr: 'ERROR Connection was terminated abruptly' }), /terminated abruptly/],
      ['it logs an error and exits with zero', fails({ exitCode: 0, stderr: 'ERROR Internal Error' }), /Internal Error/],
      ['it takes too long', fails({ timedOut: true }), /too long/],
      ['it sends no list', { ...result({}), stdout: '{}' }, /no list/],
      ['it sends nothing', { ...result(null), stdout: '' }, /JSON/],
    ])('no answer when %s', async (_name, answer, reason) => {
      platform('win32');
      runCommand.mockResolvedValue(answer);
      expect(await look()).toEqual({ devices: [], unanswered: [{ way: 'usbmux', reason: expect.stringMatching(reason) }] });
    });

    it('keeps what one way found when the other gives no answer', async () => {
      platform('darwin');
      runCommand.mockImplementation(async (_cmd, { args }) => args.includes('remote') ? fails({ stderr: 'ERROR no tunnels' })
        : args.includes('usbmux') ? result([{ Identifier: 'phone', ConnectionType: 'USB' }]) : result({ DeviceName: 'Phone' }));
      expect(await look()).toMatchObject({ devices: [{ udid: 'phone' }], unanswered: [{ way: 'native' }] });
    });

    // Linux starts usbmuxd with the first phone.
    it.each([['linux', 0], ['win32', 1]])('a missing usbmuxd on %s', async (name, unanswered) => {
      platform(name);
      runCommand.mockResolvedValue(fails({ stderr: "ERROR Failed to connect to usbmuxd socket. Make sure it's running." }));
      expect((await look()).unanswered).toHaveLength(unanswered);
    });

    it('reads the coloured log of Windows, and passes on only what went wrong', async () => {
      platform('win32');
      // As version 11.16.3 writes it there, also with --no-color.
      const says = (text: string) => 'D:\\a\\requests\\__init__.py:113: RequestsDependencyWarning: a version does not match!\r\n  warnings.warn(\r\n'
        + '\x1b[32m2027-01-01 05:01:20\x1b[0m \x1b[35mcomputer\x1b[0m \x1b[34mpymobiledevice3.__main__[1424]\x1b[0m '
        + `\x1b[1;30mERROR\x1b[0m \x1b[31m${text}\x1b[0m\r\n`;
      const { pairDevice } = await import('../src/server/adapters/device-adapter');
      for (const exitCode of [1, 0]) {
        runCommand.mockResolvedValue(fails({ exitCode, stderr: says('Connection was terminated abruptly') }));
        expect((await look()).unanswered).toEqual([{ way: 'usbmux', reason: 'Connection was terminated abruptly' }]);
        runCommand.mockResolvedValue(fails({ exitCode, stderr: says('User refused to trust this computer') }));
        await expect(pairDevice('phone')).rejects.toMatchObject({ code: 'DEVICE_PAIR_FAILED', message: 'The device was not paired: User refused to trust this computer' });
      }
    });

    it('does not read a phone without an answer as one without apps', async () => {
      const { listInstalledApps } = await import('../src/server/adapters/device-adapter');
      const route = { kind: 'usbmux', udid: 'phone' } as const;
      runCommand.mockResolvedValue(result({}));
      await expect(listInstalledApps(route)).resolves.toEqual([]);
      runCommand.mockResolvedValue(result({ 'com.demo': {} }));
      await expect(listInstalledApps(route)).resolves.toEqual(['com.demo']);
      for (const answer of [fails(), fails({ exitCode: 0 }), fails({ exitCode: 0, stdout: 'com.apple.mobile.installation_proxy is busy' })]) {
        runCommand.mockResolvedValue(answer);
        await expect(listInstalledApps(route)).rejects.toMatchObject({ code: 'DEVICE_APPS_UNREADABLE' });
      }
    });

    it('asks a phone to be trusted only when it said that it is not', async () => {
      platform('win32');
      vi.useFakeTimers();
      let info = result({ DeviceName: 'Phone' });
      runCommand.mockImplementation(async (_cmd, { args }) => args.includes('usbmux') ? result([{ Identifier: 'phone', ConnectionType: 'USB' }]) : info);
      const { listAllDevices, pairDevice } = await import('../src/server/adapters/device-adapter');
      const connection = async () => {
        vi.advanceTimersByTime(61_000);
        return (await listAllDevices()).devices[0].connection;
      };
      expect(await connection()).toBe('online');
      info = fails({ stderr: 'ERROR Connection was terminated abruptly' });
      expect(await connection()).toBe('online');
      info = fails({ stderr: 'ERROR Device is not paired' });
      expect(await connection()).toBe('unpaired');
      // Paired while an older look still waits for its answer.
      let answer = (_value: unknown) => {};
      vi.advanceTimersByTime(61_000);
      runCommand.mockImplementation(async (_cmd, { args }) => args.includes('usbmux') ? result([{ Identifier: 'phone', ConnectionType: 'USB' }])
        : args.includes('pair') ? result(null) : new Promise(resolve => { answer = resolve; }));
      const older = listAllDevices();
      await vi.advanceTimersByTimeAsync(0);
      await pairDevice('phone');
      runCommand.mockImplementation(async (_cmd, { args }) => args.includes('usbmux') ? result([{ Identifier: 'phone', ConnectionType: 'USB' }]) : result({ DeviceName: 'Phone' }));
      answer(info);
      expect((await older).devices[0].connection).toBe('online');
      expect((await listAllDevices()).devices[0].connection).toBe('online');
      vi.useRealTimers();
    });
  });

  it.runIf(process.platform === 'darwin')('discovers authenticated native devices without exposing daemon keys', async () => {
    runCommand.mockImplementation(async (_cmd, { args }) => result(args.includes('remote') ? [
      { udid: 'paired-phone', name: 'Paired phone', model: 'iPhone18,2',
        authState: { rawCase: 'authenticated' }, connectionState: { rawCase: 'available' },
        remoteUnlockHostKey: 'must-not-escape' },
      { udid: 'unpaired', name: 'Other', authState: { rawCase: 'unpaired' } },
      { udid: 'offline', name: 'Offline', authState: { rawCase: 'authenticated' },
        connectionState: { rawCase: 'unavailable' } },
    ] : []));
    const { listAllDevices } = await import('../src/server/adapters/device-adapter');
    const { devices } = await listAllDevices();
    expect(devices).toEqual([expect.objectContaining({
      udid: 'paired-phone', name: 'Paired phone', transport: 'wifi', paired: true, nativeTunnel: true,
    })]);
    expect(JSON.stringify(devices)).not.toContain('must-not-escape');
  });

  it.runIf(process.platform === 'darwin')('uses the native tunnel for a phone that usbmux lists over Wi-Fi too', async () => {
    runCommand.mockImplementation(async (_cmd, { args }) => {
      if (args.includes('remote')) return result([{ udid: 'phone', name: 'From the tunnel', authState: { rawCase: 'authenticated' }, connectionState: { rawCase: 'connected' } }]);
      if (args.includes('usbmux')) return result([{ Identifier: 'phone', DeviceName: 'My iPhone', ProductVersion: '27.0', ConnectionType: 'Network' }]);
      return { ...result(null), exitCode: 1 };
    });
    const { listAllDevices } = await import('../src/server/adapters/device-adapter');
    // The older route could not even read the phone, but its name and version are better.
    expect((await listAllDevices()).devices).toEqual([expect.objectContaining({ udid: 'phone', name: 'My iPhone', iosVersion: '27.0', nativeTunnel: true, paired: true, connection: 'online' })]);
  });

  it('does not call an app removed when the CLI logs an error with exit code zero', async () => {
    const { uninstallApp } = await import('../src/server/adapters/device-adapter');
    runCommand.mockResolvedValue(result(null, 'ERROR Device not found'));
    await expect(uninstallApp({ kind: 'native', udid: 'phone' }, 'com.demo')).rejects.toMatchObject({ code: 'APP_UNINSTALL_FAILED' });
    // pymobiledevice3 logs the same words for removing as for installing.
    runCommand.mockResolvedValue(result(null, 'INFO Installation succeed.'));
    await expect(uninstallApp({ kind: 'native', udid: 'phone' }, 'com.demo')).resolves.toBeUndefined();
    expect(runCommand.mock.calls[1][1].args).toEqual(['--no-color', 'apps', 'uninstall', 'com.demo', '--native', '--udid', 'phone']);
  });

  it('rejects a native install when the CLI logs an error with exit code zero', async () => {
    runCommand.mockResolvedValue(result(null, 'ERROR Device not found'));
    const { installApp } = await import('../src/server/adapters/device-adapter');
    await expect(installApp({ kind: 'native', udid: 'exact-udid' }, '/tmp/app.ipa')).rejects.toThrow();
    expect(runCommand.mock.calls[0][1].args).toEqual([
      '--no-color', 'apps', 'install', '/tmp/app.ipa', '--native', '--udid', 'exact-udid',
    ]);
  });

  it('requires a positive installation receipt', async () => {
    const { installApp } = await import('../src/server/adapters/device-adapter');
    runCommand.mockResolvedValue(result(null));
    await expect(installApp({ kind: 'native', udid: 'phone' }, '/tmp/app.ipa')).rejects.toThrow();
    runCommand.mockResolvedValue(result(null, 'INFO Installation succeed.'));
    await expect(installApp({ kind: 'native', udid: 'phone' }, '/tmp/app.ipa')).resolves.toBeUndefined();
  });

  it('verifies the exact bundle, version, and profile on the selected device', async () => {
    const { verifyInstalledApp } = await import('../src/server/adapters/device-adapter');
    const app = { CFBundleIdentifier: 'com.example.app', CFBundleShortVersionString: '1.0', CFBundleVersion: '10', ProfileValidated: true };
    runCommand.mockResolvedValue(result({ 'com.example.app': app }));
    await expect(verifyInstalledApp({ kind: 'native', udid: 'phone' }, 'com.example.app', '1.0', '10')).resolves.toMatchObject({ bundleId: 'com.example.app', bundleVersion: '10', profileValidated: true });
    expect(runCommand.mock.calls[0][1].args).toContain('--native');
    expect(runCommand.mock.calls[0][1].args.slice(-2)).toEqual(['--udid', 'phone']);
    for (const invalid of [{ ...app, ProfileValidated: false }, { ...app, CFBundleShortVersionString: '0.9' }, { ...app, CFBundleVersion: '9' }, { ...app, ProfileValidated: 'true' }, undefined]) {
      runCommand.mockResolvedValue(result({ 'com.example.app': invalid }));
      await expect(verifyInstalledApp({ kind: 'native', udid: 'phone' }, 'com.example.app', '1.0', '10')).rejects.toThrow();
    }
  });
});

describe('installed profile readback', () => {
  beforeEach(() => { vi.resetModules(); runCommand.mockReset(); });

  it('skips a version the app does not declare but still checks everything else', async () => {
    const { verifyInstalledApp } = await import('../src/server/adapters/device-adapter');
    const app = { CFBundleIdentifier: 'com.example.app', CFBundleVersion: '10', ProfileValidated: true };
    runCommand.mockResolvedValue(result({ 'com.example.app': app }));
    await expect(verifyInstalledApp({ kind: 'native', udid: 'phone' }, 'com.example.app', undefined, '10')).resolves.toMatchObject({ bundleShortVersion: '' });
    runCommand.mockResolvedValue(result({ 'com.example.app': { ...app, ProfileValidated: false } }));
    await expect(verifyInstalledApp({ kind: 'native', udid: 'phone' }, 'com.example.app', undefined, '10')).rejects.toThrow();
  });

  it('lists device profiles through the same route and rejects failed or malformed output', async () => {
    const { listInstalledProfiles } = await import('../src/server/adapters/device-adapter');
    runCommand.mockResolvedValue(result([{ UUID: 'P-1', ExpirationDate: '2026-09-29T10:10:00', Entitlements: { 'application-identifier': 'T.com.demo' }, ProvisionedDevices: ['phone'] }]));
    await expect(listInstalledProfiles({ kind: 'native', udid: 'phone' })).resolves.toEqual([
      { uuid: 'P-1', applicationIdentifier: 'T.com.demo', expiresAt: '2026-09-29T10:10:00.000Z', provisionedDevices: ['phone'] },
    ]);
    expect(runCommand.mock.calls[0][1].args).toEqual(['--no-color', 'provision', 'list', '--native', '--udid', 'phone']);
    runCommand.mockResolvedValue(result(null, 'ERROR misagent unavailable'));
    await expect(listInstalledProfiles({ kind: 'native', udid: 'phone' })).rejects.toThrow(/could not read the profiles/);
    runCommand.mockResolvedValue({ ...result(null), stdout: 'not json' });
    await expect(listInstalledProfiles({ kind: 'native', udid: 'phone' })).rejects.toThrow(/could not read what the device says about its profiles/);
  });
});

describe('strict Wi-Fi installation and readback', () => {
  beforeEach(() => { vi.resetModules(); runCommand.mockReset(); });

  it('checks RSD device identity and reads back through the endpoint used to install', async () => {
    const { installApp, verifyInstalledApp } = await import('../src/server/adapters/device-adapter');
    runCommand.mockImplementation(async (_cmd, { args }) => {
      if (args.includes('rsd-info')) return result({ Properties: { UniqueDeviceID: 'phone' } });
      if (args.includes('install')) return result(null, 'INFO Installation succeed.');
      return result({ 'com.demo': { CFBundleIdentifier: 'com.demo', CFBundleVersion: '10', CFBundleShortVersionString: '1.0', ProfileValidated: true } });
    });
    await installApp({ kind: 'rsd', udid: 'phone', host: '192.168.1.2', port: 4567 }, '/tmp/a.ipa');
    await verifyInstalledApp({ kind: 'rsd', udid: 'phone', host: '192.168.1.2', port: 4567 }, 'com.demo', '1.0', '10');
    expect(runCommand.mock.calls.map(([, options]) => options.args)).toEqual([
      ['--no-color', 'remote', 'rsd-info', '--rsd', '192.168.1.2', '4567'],
      ['--no-color', 'apps', 'install', '/tmp/a.ipa', '--rsd', '192.168.1.2', '4567'],
      ['--no-color', 'remote', 'rsd-info', '--rsd', '192.168.1.2', '4567'],
      ['--no-color', 'apps', 'query', 'com.demo', '--rsd', '192.168.1.2', '4567'],
    ]);
  });

  it('refuses to install or query an RSD endpoint belonging to another phone', async () => {
    const { installApp, verifyInstalledApp } = await import('../src/server/adapters/device-adapter');
    runCommand.mockResolvedValue(result({ Properties: { UniqueDeviceID: 'other-phone' } }));
    await expect(installApp({ kind: 'rsd', udid: 'phone', host: 'host', port: 1 }, '/tmp/a.ipa')).rejects.toMatchObject({ code: 'DEVICE_IDENTITY_MISMATCH' });
    await expect(verifyInstalledApp({ kind: 'rsd', udid: 'phone', host: 'host', port: 1 }, 'com.demo', '1.0', '10')).rejects.toMatchObject({ code: 'DEVICE_IDENTITY_MISMATCH' });
    expect(runCommand.mock.calls.every(([, options]) => options.args.includes('rsd-info'))).toBe(true);
  });

  it.each([
    { exitCode: 0, stderr: 'ERROR Installation failed', timedOut: false },
    { exitCode: 0, stderr: '', timedOut: false },
    { exitCode: 0, stderr: 'INFO Installation succeed.', timedOut: true },
    { exitCode: 1, stderr: 'INFO Installation succeed.', timedOut: false },
  ])('rejects ambiguous USB and RSD install receipts: %o', async invalid => {
    const { installApp } = await import('../src/server/adapters/device-adapter');
    runCommand.mockImplementation(async (_cmd, { args }) => args.includes('rsd-info')
      ? result({ Properties: { UniqueDeviceID: 'phone' } }) : { ...result(null), ...invalid });
    await expect(installApp({ kind: 'usbmux', udid: 'phone' }, '/tmp/a.ipa')).rejects.toThrow();
    await expect(installApp({ kind: 'rsd', udid: 'phone', host: 'host', port: 1 }, '/tmp/a.ipa')).rejects.toThrow();
  });
});
