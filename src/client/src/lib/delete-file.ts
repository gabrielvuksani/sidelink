import { api } from './api';
import { listIn } from './loads';
import { Store } from './store';
import { appOnDevice } from '../../../shared/account-removal';
import { endTime } from './time-left';
import { formatDay } from '../../../shared/format-day';
import type { InstalledApp, IpaArtifact } from '../../../shared/types';

/** "Notes on Alex's iPhone", for each app once. */
export const appsOnDevices = (apps: InstalledApp[]) => [...new Set(apps.map(appOnDevice))];
const names = (apps: InstalledApp[]) => new Intl.ListFormat('en-US').format(appsOnDevices(apps));

/** The question before deleting app files. It names the apps that need them. */
export function describeFileDeletion(files: Pick<IpaArtifact, 'id' | 'bundleName' | 'originalName'>[], apps: InstalledApp[]): string {
  const one = files.length === 1;
  const parts = [one ? `Delete "${files[0].bundleName ?? files[0].originalName}"?` : `Delete ${files.length} files?`];
  const affected = apps.filter((app) => files.some((file) => file.id === app.ipaId));
  const active = affected
    .filter((app) => app.status === 'active')
    .sort((left, right) => (endTime(left.expiresAt) ?? 0) - (endTime(right.expiresAt) ?? 0));
  const inactive = affected.filter((app) => app.status !== 'active');

  if (active.length > 0) {
    parts.push(`Without ${one ? 'this file' : 'these files'}, SideLink can no longer renew ${names(active)}.`);
    const first = endTime(active[0].expiresAt);
    if (first !== null && first > Date.now()) parts.push(`${active.length === 1 ? 'It stops' : 'The first stops'} working on ${formatDay(first)}.`);
  }
  if (inactive.length > 0) parts.push(`${names(inactive)} can no longer be reactivated.`);
  parts.push(affected.length > 0 ? 'You would have to upload the same file again.' : 'This cannot be undone.');
  return parts.join(' ');
}

/** One deletion at a time, from the press until it has ended, so its question stays about the files somebody chose first. */
export class FileDeletion {
  readonly isBusy = new Store(false);

  /** Looks which installed apps need these files, asks, and only then deletes. */
  async start(files: IpaArtifact[], ask: (question: { title: string; message: string; confirmLabel: string; danger: boolean }) => Promise<boolean>, remove: () => Promise<void>): Promise<void> {
    if (this.isBusy.get() || files.length === 0) return;
    this.isBusy.set(true);
    try {
      const installed = listIn(await api.listInstalledApps());
      if (await ask({
        title: files.length === 1 ? 'Delete file' : 'Delete files',
        message: describeFileDeletion(files, installed),
        confirmLabel: files.length === 1 ? 'Delete file' : `Delete ${files.length} files`,
        danger: true,
      })) await remove();
    } finally {
      this.isBusy.set(false);
    }
  }
}
