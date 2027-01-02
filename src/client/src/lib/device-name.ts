import { lists } from './lists';
import { useLoad, valueOf } from './loads';

export { deviceText } from '../../../shared/account-removal';

/** For a question that removes something. */
export const deviceInFull = (udid: string, name: string | null | undefined): string => `${name || 'A device that is not connected'} (${udid})`;

/** What a device is called, also while it is away, when an app on it is known. */
export function useDeviceName(): (udid: string) => string | null {
  const devices = valueOf(useLoad(lists.devices), null)?.found ?? [];
  const apps = valueOf(useLoad(lists.apps), []);
  return (udid) => devices.find((device) => device.udid === udid)?.name || apps.find((app) => app.deviceUdid === udid)?.deviceName || null;
}
