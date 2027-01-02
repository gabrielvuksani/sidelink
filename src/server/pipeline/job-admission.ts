import { AppError } from '../utils/errors';

export const JOB_ADMISSION_LIMITS = {
  global: 32,
  perDevice: 4,
} as const;

export class JobAdmissionError extends AppError {
  constructor(public readonly scope: 'global' | 'device') {
    const message = scope === 'global'
      ? `SideLink is already busy with ${JOB_ADMISSION_LIMITS.global} installs and renewals. Try again when one is done.`
      : `SideLink already has ${JOB_ADMISSION_LIMITS.perDevice} installs and renewals waiting for this device. Try again when one is done.`;
    super('JOB_ADMISSION_LIMIT', message, 429);
    this.name = 'JobAdmissionError';
  }
}
