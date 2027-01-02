import { describe, expect, it } from 'vitest';
import {
  compareDeviceProfiles,
  confirmDeviceProfiles,
  expectedDeviceProfile,
  parseInstalledProfileList,
} from '../src/server/services/device-profile-evidence';

const UDID = '00008150-TEST';
const profileData = (uuid: string, appId: string, expires: string) => Buffer.from(
  `0\u0082junk<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>`
  + `<key>UUID</key><string>${uuid}</string>`
  + `<key>ExpirationDate</key><date>${expires}</date>`
  + `<key>Entitlements</key><dict><key>application-identifier</key><string>${appId}</string></dict>`
  + `</dict></plist>trailing-signature`,
  'latin1',
).toString('base64');

const installed = (uuid: string, appId: string, expires: string, devices = [UDID]) => ({
  UUID: uuid,
  ExpirationDate: expires,
  Entitlements: { 'application-identifier': appId },
  ProvisionedDevices: devices,
  DeveloperCertificates: [{ $hex: 'abcd' }],
});

describe('issued profile identity', () => {
  it('reads the UUID, app identifier and expiry the phone should hold', () => {
    expect(expectedDeviceProfile(profileData('AAAA-1', 'TEAM.com.demo', '2026-09-29T10:10:00Z'))).toEqual({
      uuid: 'AAAA-1', applicationIdentifier: 'TEAM.com.demo', expiresAt: '2026-09-29T10:10:00.000Z',
    });
  });

  it('rejects a profile without the identity needed for comparison', () => {
    expect(() => expectedDeviceProfile(profileData('', 'TEAM.com.demo', '2026-09-29T10:10:00Z'))).toThrow();
  });
});

describe('installed profile list from the device', () => {
  it('treats offset-free device dates as UTC and keeps only comparison fields', () => {
    expect(parseInstalledProfileList([installed('AAAA-1', 'TEAM.com.demo', '2026-09-29T10:10:00')])).toEqual([{
      uuid: 'AAAA-1', applicationIdentifier: 'TEAM.com.demo', expiresAt: '2026-09-29T10:10:00.000Z', provisionedDevices: [UDID],
    }]);
  });

  it('rejects output that is not a profile list', () => {
    for (const invalid of [null, {}, [{ UUID: 'x' }], [{ ...installed('A', 'T.a', 'not a date') }]]) {
      expect(() => parseInstalledProfileList(invalid)).toThrow();
    }
  });
});

describe('device profile comparison', () => {
  const main = { uuid: 'AAAA-1', applicationIdentifier: 'TEAM.com.demo', expiresAt: '2026-09-29T10:10:00.000Z' };
  const extension = { uuid: 'BBBB-2', applicationIdentifier: 'TEAM.com.demo.widget', expiresAt: '2026-09-29T10:09:00.000Z' };
  const onDevice = (...profiles: typeof main[]) => profiles.map(p => ({ ...p, provisionedDevices: [UDID] }));

  it('confirms every issued profile on the phone and reports the earliest device expiry', () => {
    const stale = { uuid: 'OLD-0', applicationIdentifier: 'TEAM.com.demo', expiresAt: '2026-09-22T10:10:00.000Z' };
    expect(compareDeviceProfiles([main, extension], onDevice(stale, main, extension), UDID)).toEqual({
      status: 'matched', expiresAt: extension.expiresAt, profiles: [main, extension],
    });
  });

  it('matches UUIDs regardless of letter case', () => {
    expect(compareDeviceProfiles([main], onDevice({ ...main, uuid: 'aaaa-1' }), UDID).status).toBe('matched');
  });

  it('reports a missing issued profile instead of claiming device expiry', () => {
    expect(compareDeviceProfiles([main, extension], onDevice(main), UDID)).toEqual({ status: 'not_found', missing: ['BBBB-2'] });
  });

  it('fails closed when the same profile disagrees with what was issued', () => {
    for (const contradiction of [
      { ...main, expiresAt: '2026-09-28T10:10:00.000Z' },
      { ...main, applicationIdentifier: 'TEAM.com.other' },
    ]) {
      expect(() => compareDeviceProfiles([main], onDevice(contradiction), UDID)).toThrow(/another profile for this app than the one SideLink made/);
    }
    expect(() => compareDeviceProfiles([main], [{ ...main, provisionedDevices: ['someone-else'] }], UDID)).toThrow(/another profile for this app than the one SideLink made/);
  });

  it('requires at least one issued profile to compare', () => {
    expect(() => compareDeviceProfiles([], onDevice(main), UDID)).toThrow();
  });
});

describe('installation profile evidence', () => {
  const issued = profileData('AAAA-1', 'TEAM.com.demo', '2026-09-29T10:10:00Z');
  const listed = (uuid: string) => parseInstalledProfileList([installed(uuid, 'TEAM.com.demo', '2026-09-29T10:10:00')]);

  it('records device-confirmed expiry when the phone holds the issued profile', async () => {
    await expect(confirmDeviceProfiles(async () => listed('AAAA-1'), [issued], UDID)).resolves.toEqual({
      profileExpirySource: 'device-profile',
      deviceProfiles: [{ uuid: 'AAAA-1', applicationIdentifier: 'TEAM.com.demo', expiresAt: '2026-09-29T10:10:00.000Z' }],
    });
  });

  it('keeps the issued source and states why when the phone cannot confirm it', async () => {
    await expect(confirmDeviceProfiles(async () => { throw new Error('misagent unavailable'); }, [issued], UDID))
      .resolves.toEqual({ profileExpirySource: 'issued-profile', deviceProfileCheck: 'unavailable' });
    await expect(confirmDeviceProfiles(async () => listed('OTHER'), [issued], UDID))
      .resolves.toEqual({ profileExpirySource: 'issued-profile', deviceProfileCheck: 'not_found' });
  });

  it('fails when the device contradicts the issued profile', async () => {
    const contradicting = async () => parseInstalledProfileList([installed('AAAA-1', 'TEAM.com.demo', '2026-09-28T10:10:00')]);
    await expect(confirmDeviceProfiles(contradicting, [issued], UDID)).rejects.toThrow(/another profile for this app than the one SideLink made/);
  });
});
