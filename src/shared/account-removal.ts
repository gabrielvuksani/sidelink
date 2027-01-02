import { formatDay, formatWhen } from './format-day';
import type { AppleAccount, InstalledApp } from './types';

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

/** SideLink keeps these after the removal, so that nobody removes an account to get rid of them. */
function whatStays({ status, lock, signInPausedUntil }: Pick<AppleAccount, 'status' | 'lock' | 'signInPausedUntil'>): string {
  // After a sign-in that was cut off nobody knows whether there is one.
  if (lock) return ` ${status === 'locked' ? 'It stays locked at Apple' : 'If Apple has locked it, it stays locked'}, also when you add it again.`;
  return signInPausedUntil ? ` When you add it again, you can still sign in only after ${formatWhen(signInPausedUntil)}.` : '';
}

/** What it costs to remove an Apple Account. The question on the computer and the one on the phone say the same. */
export function describeAccountRemoval(account: Pick<AppleAccount, 'id' | 'appleId' | 'status' | 'lock' | 'signInPausedUntil'>, installed: InstalledApp[]): AccountRemoval {
  const apps = installed.filter((app) => app.accountId === account.id);
  const before = apps.length > 0
    ? 'The apps stay on your devices and work until they expire, but SideLink can no longer renew them.'
    : 'No app in SideLink needs it.';
  return {
    message: `Remove ${account.appleId}? ${before} It deletes for good what is below, and signing in again does not bring it back.${whatStays(account)}`,
    losses: [
      ...new Set(apps.map((app) => `The install settings of ${appOnDevice(app)}${lastDay(app)}`)),
      ...(account.status === 'requires_2fa' ? ['The sign-in that is waiting for a code from Apple'] : []),
      'Everything in Activity that was done with this Apple Account',
      'Its saved password, certificates and App IDs in SideLink',
    ],
  };
}
