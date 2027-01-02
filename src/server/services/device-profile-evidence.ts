// ─── Device Profile Evidence ────────────────────────────────────────
// Compares the provisioning profiles SideLink issued with the profiles the
// phone reports as installed, so recorded expiry can come from the device.

import type { DeviceProfileCheck, DeviceProfileIdentity, InstallVerification } from '../../shared/types';
import { DeviceError } from '../utils/errors';
import { parseMobileProvision } from '../utils/plist';

export interface InstalledDeviceProfile extends DeviceProfileIdentity {
  provisionedDevices: string[];
}

/** Device dates arrive without an offset; plist dates are always UTC. */
function toIsoDate(value: unknown): string {
  const text = value instanceof Date ? value.toISOString() : String(value ?? '');
  const utc = /[zZ]|[+-]\d{2}:?\d{2}$/.test(text) ? text : `${text}Z`;
  const parsed = Date.parse(utc);
  if (!Number.isFinite(parsed)) throw new Error(`Invalid profile date: ${text}`);
  return new Date(parsed).toISOString();
}

function identityFrom(plist: Record<string, unknown>): DeviceProfileIdentity {
  const entitlements = (plist['Entitlements'] ?? {}) as Record<string, unknown>;
  const uuid = String(plist['UUID'] ?? '');
  const applicationIdentifier = String(entitlements['application-identifier'] ?? '');
  if (!uuid || !applicationIdentifier) throw new Error('Profile is missing its UUID or application identifier');
  return { uuid, applicationIdentifier, expiresAt: toIsoDate(plist['ExpirationDate']) };
}

export function expectedDeviceProfile(profileDataBase64: string): DeviceProfileIdentity {
  return identityFrom(parseMobileProvision(Buffer.from(profileDataBase64, 'base64')));
}

/** Parse `pymobiledevice3 provision list` JSON. */
export function parseInstalledProfileList(value: unknown): InstalledDeviceProfile[] {
  if (!Array.isArray(value)) throw new Error('Device did not return a profile list');
  return value.map((entry) => {
    const plist = (entry ?? {}) as Record<string, unknown>;
    const devices = plist['ProvisionedDevices'];
    return {
      ...identityFrom(plist),
      provisionedDevices: Array.isArray(devices) ? devices.map(String) : [],
    };
  });
}

export function compareDeviceProfiles(
  expected: readonly DeviceProfileIdentity[],
  installed: readonly InstalledDeviceProfile[],
  deviceUdid: string,
): DeviceProfileCheck {
  if (expected.length === 0) throw new Error('At least one issued profile is required');
  const byUuid = new Map(installed.map(profile => [profile.uuid.toUpperCase(), profile]));
  const missing: string[] = [];
  for (const issued of expected) {
    const found = byUuid.get(issued.uuid.toUpperCase());
    if (!found) {
      missing.push(issued.uuid);
      continue;
    }
    if (found.applicationIdentifier !== issued.applicationIdentifier
      || Date.parse(found.expiresAt) !== Date.parse(issued.expiresAt)
      || (found.provisionedDevices.length > 0 && !found.provisionedDevices.includes(deviceUdid))) {
      throw new DeviceError('DEVICE_PROFILE_MISMATCH', 'The device has another profile for this app than the one SideLink made.');
    }
  }
  if (missing.length > 0) return { status: 'not_found', missing };
  const earliest = Math.min(...expected.map(profile => Date.parse(profile.expiresAt)));
  return { status: 'matched', expiresAt: new Date(earliest).toISOString(), profiles: [...expected] };
}

export type DeviceProfileEvidence = Pick<InstallVerification, 'profileExpirySource' | 'deviceProfileCheck' | 'deviceProfiles'>;

/**
 * Confirm issued profiles on the phone where the device supports it. A read
 * failure or an unlisted profile keeps the issued-profile source and says why;
 * only a contradicting device profile fails the installation.
 */
export async function confirmDeviceProfiles(
  readInstalled: () => Promise<InstalledDeviceProfile[]>,
  issuedProfileData: readonly string[],
  deviceUdid: string,
): Promise<DeviceProfileEvidence> {
  let expected: DeviceProfileIdentity[];
  let installed: InstalledDeviceProfile[];
  try {
    expected = issuedProfileData.map(expectedDeviceProfile);
    installed = await readInstalled();
  } catch {
    return { profileExpirySource: 'issued-profile', deviceProfileCheck: 'unavailable' };
  }
  const check = compareDeviceProfiles(expected, installed, deviceUdid);
  return check.status === 'matched'
    ? { profileExpirySource: 'device-profile', deviceProfiles: check.profiles }
    : { profileExpirySource: 'issued-profile', deviceProfileCheck: 'not_found' };
}
