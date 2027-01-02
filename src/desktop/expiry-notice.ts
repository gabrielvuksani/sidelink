import { formatDay, formatHoursLeft } from '../shared/format-day';
import { isEndKnown, isRenewalDue, whatHelps } from '../shared/renewal-due';
import type { InstalledApp } from '../shared/types';

const HOUR_MS = 3_600_000;
/** SideLink renews an app by itself when its certificate ends. When that worked, there is nothing to tell. */
const TIME_TO_RENEW_MS = HOUR_MS / 4;

type ExpiringApp = Pick<InstalledApp, 'appName' | 'bundleId' | 'expiresAt' | 'status' | 'renewalRepairRequired' | 'sourceFileMissing' | 'mustInstallAgain' | 'certificateEndedAt'>;

const WHAT_TO_DO = {
  'install-again': 'install it again. The new app starts without its data, so save that first',
  file: 'upload its file again',
  review: 'review its settings',
};

/** The desktop notice to show for an app close to expiry, or null when there is none. With its device away, only its owner can help. */
export function expiryNotice(app: ExpiringApp, now: number, renewalWindowMs: number, isDeviceAway = false): { title: string; body: string } | null {
  // Taken off the phone, so nothing stops working.
  if (app.status !== 'active') return null;
  const hoursLeft = (Date.parse(app.expiresAt) - now) / HOUR_MS;
  const name = app.appName || app.bundleId;

  // SideLink skips these, so the notice goes out when a renewal would have.
  const help = whatHelps(app);
  if (help) {
    if (!isRenewalDue(app, renewalWindowMs, now)) return null;
    const when = app.certificateEndedAt ? 'may not open any more' : !isEndKnown(app) ? 'may stop working at any time'
      : hoursLeft > 0 ? `stops working on ${formatDay(app.expiresAt)}` : 'has expired';
    return { title: 'App will not renew', body: `${name} ${when}. Open SideLink and ${WHAT_TO_DO[help]}.` };
  }

  if (app.certificateEndedAt) {
    if (now - Date.parse(app.certificateEndedAt) < TIME_TO_RENEW_MS) return null;
    return { title: 'App may not open', body: `${name} may not open until it is renewed. Open SideLink to see what it waits for.` };
  }
  if (!(hoursLeft > 0 && hoursLeft <= 24)) return null;
  const unlock = isDeviceAway ? '. Unlock the device it is on, and connect that with a cable or bring it to the same Wi-Fi.' : '';
  return { title: 'App expiring soon', body: `${name} expires ${formatHoursLeft(hoursLeft * HOUR_MS)}${unlock}` };
}
