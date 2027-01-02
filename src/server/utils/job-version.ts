import type { InstallJob } from '../../shared/types';

export const JOB_VERSION_MISMATCH = 'JOB_VERSION_MISMATCH';

export interface ExpectedJobVersion {
  expectedRevision: number;
  expectedUpdatedAt: string;
}

export function matchesExpectedJobVersion(
  job: Pick<InstallJob, 'revision' | 'updatedAt'>,
  expected: ExpectedJobVersion,
): boolean {
  return job.revision === expected.expectedRevision
    && job.updatedAt === expected.expectedUpdatedAt;
}
