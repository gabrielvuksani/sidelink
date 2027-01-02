import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppIdManager } from '../src/server/services/app-id-manager';
import { DeviceRegistrar } from '../src/server/services/device-registrar';
import { Database } from '../src/server/state/database';

const plain = { encrypt: (value: string) => value, decrypt: (value: string) => value };
const LONG_AGO = '2020-01-01T00:00:00.000Z';
const bundleId = 'com.sidelink.notes.existing';

let root: string;
let db: Database;
let accountId: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-registration-'));
  db = new Database(path.join(root, 'test.sqlite'), plain as any);
  accountId = db.upsertAppleAccount({
    appleId: 'owner@example.com', teamId: 'TEAM', teamName: 'Personal', accountType: 'free', status: 'active',
    passwordEncrypted: '', cookiesJson: '[]', sessionId: '',
  } as any);
});
afterEach(() => {
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('App ID recovery', () => {
  function fixture(atApple: Array<{ appIdId: string; identifier: string; name: string }>) {
    const client = {
      listAppIds: vi.fn(async () => atApple),
      createAppId: vi.fn(async () => ({ appIdId: 'created', identifier: bundleId, name: 'Notes' })),
    };
    const run = () => new AppIdManager(db, { warn: vi.fn() } as any)
      .ensureAppId(client as any, accountId, 'TEAM', 'com.example.notes', 'Notes', bundleId);
    return { client, run };
  }
  const known = () => db.saveAppId({
    id: 'local', accountId, teamId: 'TEAM', portalAppIdId: 'old', bundleId,
    name: 'Notes', originalBundleId: 'com.example.notes', createdAt: LONG_AGO,
  });

  it('keeps a registration Apple still has', async () => {
    known();
    const { client, run } = fixture([{ appIdId: 'old', identifier: bundleId, name: 'Notes' }]);
    expect(await run()).toMatchObject({ id: 'local', portalAppIdId: 'old', createdAt: LONG_AGO });
    expect(client.createAppId).not.toHaveBeenCalled();
  });

  it('adopts a replacement without changing the installed bundle identity', async () => {
    known();
    const { client, run } = fixture([{ appIdId: 'replacement', identifier: bundleId, name: 'Notes' }]);
    expect(await run()).toMatchObject({ id: 'local', bundleId, portalAppIdId: 'replacement' });
    expect(db.listAppIds(accountId, 'TEAM')).toMatchObject([{ id: 'local', portalAppIdId: 'replacement', createdAt: LONG_AGO }]);
    expect(client.createAppId).not.toHaveBeenCalled();
  });

  it('recreates a registration Apple removed under the same bundle ID', async () => {
    known();
    const { client, run } = fixture([]);
    expect(await run()).toMatchObject({ id: 'local', bundleId, portalAppIdId: 'created' });
    expect(client.createAppId).toHaveBeenCalledExactlyOnceWith('TEAM', bundleId, 'SL Notes');
    const [saved] = db.listAppIds(accountId, 'TEAM');
    expect(saved).toMatchObject({ id: 'local', portalAppIdId: 'created' });
    // It uses one of the week's ten, so it has to count as new.
    expect(db.countAppIdsCreatedSince(accountId, 'TEAM', new Date(Date.now() - 86_400_000).toISOString())).toBe(1);
  });

  it('adopts one Apple has and this computer does not, without spending a new one', async () => {
    const { client, run } = fixture([{ appIdId: 'at-apple', identifier: bundleId, name: 'Notes' }]);
    expect(await run()).toMatchObject({ bundleId, portalAppIdId: 'at-apple' });
    expect(client.createAppId).not.toHaveBeenCalled();
  });

  it('changes nothing when Apple cannot be asked', async () => {
    known();
    const { client, run } = fixture([]);
    client.listAppIds.mockRejectedValue(new Error('session expired'));
    await expect(run()).rejects.toThrow('session expired');
    expect(client.createAppId).not.toHaveBeenCalled();
    expect(db.listAppIds(accountId, 'TEAM')).toMatchObject([{ portalAppIdId: 'old' }]);
  });
});

describe('phone registration recovery', () => {
  function fixture(atApple: Array<{ deviceId: string; deviceNumber: string; name: string }>) {
    const client = {
      listDevices: vi.fn(async () => atApple),
      registerDevice: vi.fn(async () => ({ deviceId: 'new', deviceNumber: 'phone-a', name: 'Phone A' })),
    };
    const run = () => new DeviceRegistrar(db).ensureRegistered(client as any, accountId, 'TEAM', 'phone-a', 'Phone A');
    return { client, run };
  }
  const known = (teamId = 'TEAM') => db.saveDeviceRegistration({
    id: 'local', accountId, teamId, udid: 'phone-a', portalDeviceId: 'old', deviceName: 'Phone A', registeredAt: LONG_AGO,
  });

  it('keeps a registration Apple still has', async () => {
    known();
    const { client, run } = fixture([{ deviceId: 'old', deviceNumber: 'phone-a', name: 'Phone A' }]);
    expect(await run()).toMatchObject({ id: 'local', portalDeviceId: 'old', registeredAt: LONG_AGO });
    expect(client.registerDevice).not.toHaveBeenCalled();
  });

  it('registers only the requested phone again when Apple no longer has it', async () => {
    known();
    const { client, run } = fixture([{ deviceId: 'other', deviceNumber: 'phone-b', name: 'Phone B' }]);
    await run();
    expect(client.registerDevice).toHaveBeenCalledExactlyOnceWith('TEAM', 'phone-a', 'Phone A');
    const saved = db.getDeviceRegistration(accountId, 'phone-a')!;
    expect(saved).toMatchObject({ id: 'local', portalDeviceId: 'new' });
    // A newer date makes the next profile include the phone again.
    expect(saved.registeredAt).not.toBe(LONG_AGO);
  });

  it('adopts a phone Apple registered when the reply was lost, and corrects an old team', async () => {
    known('OLDTEAM');
    const { client, run } = fixture([{ deviceId: 'at-apple', deviceNumber: 'phone-a', name: 'Phone A' }]);
    await run();
    expect(client.registerDevice).not.toHaveBeenCalled();
    expect(db.getDeviceRegistration(accountId, 'phone-a')).toMatchObject({ teamId: 'TEAM', portalDeviceId: 'at-apple' });
  });

  it('changes nothing when Apple cannot be asked', async () => {
    known();
    const { client, run } = fixture([]);
    client.listDevices.mockRejectedValue(new Error('offline'));
    await expect(run()).rejects.toThrow('offline');
    expect(client.registerDevice).not.toHaveBeenCalled();
    expect(db.getDeviceRegistration(accountId, 'phone-a')).toMatchObject({ portalDeviceId: 'old' });
  });
});
