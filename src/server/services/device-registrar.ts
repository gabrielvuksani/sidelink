// ─── Device Registrar ────────────────────────────────────────────────
// Handles device registration with Apple Developer portal and local cache.

import { v4 as uuid } from 'uuid';
import type { DeviceRegistration } from '../../shared/types';
import type { AppleDeveloperServicesClient } from '../apple';
import type { Database } from '../state/database';
import { ProvisioningError, didAppleRefuse, wasNeverAsked } from '../utils/errors';

export class DeviceRegistrar {
  constructor(private db: Database) {}

  async ensureRegistered(
    client: AppleDeveloperServicesClient,
    accountId: string,
    teamId: string,
    udid: string,
    deviceName: string,
  ): Promise<DeviceRegistration> {
    const existing = this.db.getDeviceRegistration(accountId, udid);

    // Apple's list decides. A registration saved here may be gone there, and
    // one whose reply was lost may be there but not here.
    const findAtApple = async () => (await client.listDevices(teamId)).find((d) => d.deviceNumber === udid);
    const atApple = await findAtApple();
    if (existing && atApple && existing.teamId === teamId && existing.portalDeviceId === atApple.deviceId) {
      return existing;
    }

    // Apple knows a phone by its number, so asking again never uses a second place.
    const device = atApple ?? await client.registerDevice(teamId, udid, deviceName).catch(async (failure: Error) => {
      // Its list is late. The profile shows later whether the phone is in it.
      if (didAppleRefuse(failure) && /already exists/i.test(failure.message)) return { deviceId: '', name: deviceName };
      if (didAppleRefuse(failure) || wasNeverAsked(failure)) throw failure;
      const made = await findAtApple().catch(error => { if (wasNeverAsked(error)) throw error; return undefined; });
      if (made) return made;
      throw new ProvisioningError('DEVICE_NOT_LISTED', 'Apple does not show yet whether it registered this device. Try again in a few minutes.');
    });
    const reg: DeviceRegistration = {
      id: existing?.id ?? uuid(),
      accountId,
      teamId,
      udid,
      portalDeviceId: device.deviceId ?? '',
      deviceName: device.name ?? deviceName,
      registeredAt: new Date().toISOString(),
    };
    this.db.saveDeviceRegistration(reg);
    return this.db.getDeviceRegistration(accountId, udid) ?? reg;
  }
}
