import type { InstallJob, JobStatus } from '../../shared/types';

type OperationalJobSource = {
  listJobs: (
    filters?: {
      accountId?: string;
      deviceUdid?: string;
      status?: string;
      orderBy?: 'created' | 'updated';
    },
    limit?: number,
  ) => InstallJob[];
};

const ACTIVE_STATUSES: JobStatus[] = ['queued', 'running', 'waiting_2fa'];

function updatedAt(job: InstallJob): number {
  const value = new Date(job.updatedAt || job.createdAt).getTime();
  return Number.isFinite(value) ? value : 0;
}

function createdAt(job: InstallJob): number {
  const value = new Date(job.createdAt).getTime();
  return Number.isFinite(value) ? value : 0;
}

/**
 * Keep the dashboard payload bounded without ever dropping a durable active job.
 */
export function listOperationalJobs(source: OperationalJobSource): InstallJob[] {
  const byId = new Map(
    source.listJobs({ orderBy: 'updated' }, 50).map((job) => [job.id, job]),
  );

  for (const status of ACTIVE_STATUSES) {
    for (const job of source.listJobs({ status }, -1)) {
      byId.set(job.id, job);
    }
  }

  return [...byId.values()].sort((left, right) => (
    updatedAt(right) - updatedAt(left)
    || createdAt(right) - createdAt(left)
    || right.id.localeCompare(left.id)
  ));
}

/** Backwards-compatible name for existing dashboard callers. */
export const listDashboardJobs = listOperationalJobs;
