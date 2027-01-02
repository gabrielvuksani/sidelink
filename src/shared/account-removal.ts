import { formatDay } from './format-day';
import type { InstalledApp } from './types';

/** Devices of one model begin with the same number, so its end is what tells two of them apart. */
const endOf = (udid: string) => udid.length > 12 ? `…${udid.slice(-6)}` : udid;

/** For a list, where the name and the end of the number are enough. */
export const deviceText = (udid: string, name: string | null | undefined): string => `${name || 'Device'} (${endOf(udid)})`;

/** "Notes on Alex's iPhone". */
export const appOnDevice = (app: InstalledApp): string =>
  `${app.appName || app.originalBundleId}${app.deviceUdid ? ` on ${deviceText(app.deviceUdid, app.deviceName)}` : ''}`;

export interface AccountRemoval {
  message: string;
  /** Everything that is deleted for good. */
  losses: string[];
}

function lastDay(app: InstalledApp): string {
  if (app.status !== 'active') return ', which is deactivated now';
  const end = Date.parse(app.expiresAt);
  if (!Number.isFinite(end)) return '';
  return end > Date.now() ? `, which works until ${formatDay(end)}` : ', which has expired';
}

/** What it costs to remove an Apple Account. The question on the computer and the one on the phone say the same. */
export function describeAccountRemoval(account: { id: string; appleId: string }, installed: InstalledApp[]): AccountRemoval {
  const apps = installed.filter((app) => app.accountId === account.id);
  const before = apps.length > 0
    ? 'The apps stay on your devices and work until they expire, but SideLink can no longer renew them.'
    : 'No app in SideLink needs it.';
  return {
    message: `Remove ${account.appleId}? ${before} It deletes for good what is below, and signing in again does not bring it back.`,
    losses: [
      ...new Set(apps.map((app) => `The install settings of ${appOnDevice(app)}${lastDay(app)}`)),
      'Everything in Activity that was done with this Apple Account',
      'Its saved password, certificates and App IDs in SideLink',
    ],
  };
}
