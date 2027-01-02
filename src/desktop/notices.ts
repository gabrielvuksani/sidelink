import type { InstallJob, InstallJobOperation, InstalledApp } from '../shared/types';
import { isInstallJobTerminal } from '../shared/job-lifecycle';
import { isKeptByOldCertificate } from '../server/utils/errors';
import { expiryNotice } from './expiry-notice';

export interface DesktopNotice {
  title: string;
  body: string;
}

/** What a job is called, and what is true when it has worked. */
const WORDS: Record<InstallJobOperation, [string, string]> = {
  install: ['Install', 'is on your device'],
  refresh: ['Renewal', 'is renewed'],
  repair: ['Renewal', 'is renewed'],
  reactivation: ['Reactivation', 'is back on your device'],
};

/**
 * Turns each look at the jobs and apps into the notices for what changed since
 * the last one. What ended before `startedAt` is old news.
 */
export function createNotices(startedAt: number, scheduler: {
  /** The same app failed again for the same reason, which was already told. */
  isRepeatedFailure(job: InstallJob): boolean;
  renewalWindowMs(): number;
  /** Its renewal is due and waits until SideLink can reach the device. */
  waitsForDevice(installedAppId: string): boolean;
}) {
  const lastStatus = new Map<string, InstallJob['status']>();
  const warned = new Set<string>();

  return (jobs: InstallJob[], apps: InstalledApp[], now: number): DesktopNotice[] => {
    const notices: DesktopNotice[] = [];

    // Jobs of one Apple account share one code request.
    const waiting = jobs.filter((job) => job.status === 'waiting_2fa');
    for (const accountId of new Set(waiting.map((job) => job.accountId))) {
      const sharing = waiting.filter((job) => job.accountId === accountId);
      if (sharing.some((job) => lastStatus.get(job.id) === 'waiting_2fa')) continue;
      notices.push({ title: 'Apple needs a code', body: `Open SideLink and enter the code to go on with ${sharing[0].receiptAppName || 'your app'}.` });
    }

    for (const job of jobs) {
      const before = lastStatus.get(job.id);
      lastStatus.set(job.id, job.status);
      const justEnded = isInstallJobTerminal(job.status)
        && (before ? !isInstallJobTerminal(before) : Date.parse(job.updatedAt) >= startedAt);
      // A review and a reactivation do not pass through the scheduler, so the reason is asked here as well.
      if (!justEnded || job.outcome === 'not_needed' || isKeptByOldCertificate(job.error) || scheduler.isRepeatedFailure(job)) continue;
      const [what, done] = WORDS[job.operation] ?? WORDS.refresh;
      const name = job.receiptAppName || 'App';
      notices.push(job.status === 'completed'
        ? { title: `${what} complete`, body: `${name} ${done}` }
        : { title: `${what} failed`, body: job.error ? `${name}: ${job.error}` : name });
    }

    for (const app of apps) {
      const key = `${app.id} ${app.expiresAt} ${app.certificateEndedAt ?? ''}`;
      const notice = warned.has(key) ? null : expiryNotice(app, now, scheduler.renewalWindowMs(), scheduler.waitsForDevice(app.id));
      if (!notice) continue;
      warned.add(key);
      notices.push(notice);
    }
    return notices;
  };
}
