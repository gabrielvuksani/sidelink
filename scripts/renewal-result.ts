import type { InstallJob, InstalledApp } from '../src/shared/types';
import { hasToLastLonger } from '../src/shared/renewal-due';

/** Throws unless a finished job really renewed this installation, by the same rules as SideLink itself. */
export function assertRenewed(before: InstalledApp, after: InstalledApp | null, job: Pick<InstallJob, 'verification'>, now = Date.now()): void {
  const mustPass = hasToLastLonger(before) ? Date.parse(before.expiresAt) : now;
  if (!after || !(Date.parse(after.expiresAt) > mustPass)) {
    throw new Error('The renewal finished, but the app does not last longer than before');
  }
  if (job.verification?.deviceUdid !== before.deviceUdid || job.verification.profileValidated !== true) {
    throw new Error('The renewal finished, but SideLink could not check the app on the device');
  }
}
