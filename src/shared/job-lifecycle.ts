import type { InstallJob, JobStatus } from './types';

export type InstallJobInFlightStatus = Extract<JobStatus, 'queued' | 'running' | 'waiting_2fa'>;
export type InstallJobTerminalStatus = Extract<JobStatus, 'completed' | 'failed'>;

export function isInstallJobInFlight(status: JobStatus): status is InstallJobInFlightStatus {
  return status === 'queued' || status === 'running' || status === 'waiting_2fa';
}

export function isInstallJobTerminal(status: JobStatus): status is InstallJobTerminalStatus {
  return status === 'completed' || status === 'failed';
}

/** Once the phone is installing, the install runs to its end and is recorded. */
export function canCancelJob(job: Pick<InstallJob, 'status' | 'currentStep'>): boolean {
  return isInstallJobInFlight(job.status) && job.currentStep !== 'install' && job.currentStep !== 'register';
}
