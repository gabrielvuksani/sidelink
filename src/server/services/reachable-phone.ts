import type { DeviceInfo } from '../../shared/types';
import { DeviceError } from '../utils/errors';
import type { DeviceService } from './device-service';

type Phone = Pick<DeviceInfo, 'connection' | 'isUncertain'>;

/** The one rule for whether SideLink can put an app on this phone now. Being shown is not enough, it has to be seen just now. */
export function isReachable(phone: Phone | undefined): boolean {
  return phone !== undefined && phone.connection !== 'unpaired' && !phone.isUncertain;
}

/**
 * Before anything that costs something at Apple, and before the phone itself. Without a clear answer
 * from the last look SideLink looks once more, and stops when it still cannot tell.
 */
export async function findReachable(devices: Pick<DeviceService, 'get' | 'refresh' | 'problem'>, udid: string): Promise<void> {
  // What went wrong with this look is in what it leaves behind.
  if (devices.get(udid)?.isUncertain) await devices.refresh().catch(() => {});
  const phone = devices.get(udid);
  if (isReachable(phone)) return;
  if (!phone) throw new DeviceError('DEVICE_NOT_CONNECTED', 'The device is not connected. Connect it with a cable, or bring it to the same Wi-Fi, and try again.');
  if (!phone.isUncertain) throw new DeviceError('DEVICE_NOT_PAIRED', 'The device is not paired with this computer. Pair it on the page Devices, and try again.');
  throw new DeviceError(devices.problem?.code ?? 'DEVICE_LIST_FAILED', 'SideLink could not check whether the device is still connected, so it stopped',
    devices.problem?.code === 'DEVICE_LIST_NEEDS_ITUNES' ? devices.problem.action : 'Connect the device again with a cable, and try again.');
}
