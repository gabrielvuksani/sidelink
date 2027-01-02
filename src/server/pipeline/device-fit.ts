import type { DeviceInfo } from '../../shared/types';
import type { PreparedApp } from '../signing';
import { PipelineError } from '../utils/errors';

const IPHONE = 1;
const IPAD = 2;
/** An iPad also runs what is made for an iPhone. */
const familiesOf = (productType: string): number[] => (
  productType.startsWith('iPad') ? [IPHONE, IPAD] : /^i(?:Phone|Pod)/.test(productType) ? [IPHONE] : []);

/** "17.10" is newer than "17.9". */
function isOlder(version: string, than: string): boolean {
  const [left, right] = [version, than].map((text) => text.split('.').map(Number));
  for (let index = 0; index < right.length; index++) {
    const [have, need] = [left[index] ?? 0, right[index]];
    if (have !== need) return have < need;
  }
  return false;
}

/** Stops an app that this device would refuse. What SideLink does not know about one of them stops nothing. */
export function needFittingDevice(app: Pick<PreparedApp, 'minimumOs' | 'deviceFamilies'>, device: Partial<Pick<DeviceInfo, 'name' | 'iosVersion' | 'productType'>>): void {
  const isVersion = (text: string | undefined): text is string => /^\d+(?:\.\d+)*$/.test(text ?? '');
  if (isVersion(app.minimumOs) && isVersion(device.iosVersion) && isOlder(device.iosVersion, app.minimumOs)) {
    throw new PipelineError('DEVICE_TOO_OLD', `This app needs iOS ${app.minimumOs}, and ${device.name} has ${device.iosVersion}. Update the device, or get an older version of the app.`);
  }
  const fitting = familiesOf(device.productType ?? '');
  if (fitting.length > 0 && app.deviceFamilies.length > 0 && !app.deviceFamilies.some((family) => fitting.includes(family))) {
    throw new PipelineError('OTHER_KIND_OF_DEVICE', `This app is ${app.deviceFamilies.includes(IPAD) ? 'only for an iPad' : 'for another kind of device'}, and ${device.name} is an ${fitting.includes(IPAD) ? 'iPad' : 'iPhone'}.`);
  }
}
