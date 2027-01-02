import type { IncomingHttpHeaders } from 'node:http';
import type {
  BundleIdStrategy,
  InstallJob,
  InstallJobOperation,
} from '../../shared/types';
import type { Database } from '../state/database';
import { AppError, ValidationError } from './errors';

const IDEMPOTENCY_KEY_MAX_LENGTH = 128;
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._~:+/=-]{0,127}$/;

export class IdempotencyConflictError extends AppError {
  constructor() {
    super(
      'IDEMPOTENCY_KEY_REUSED',
      'This Idempotency-Key was already used for something else',
      409,
    );
    this.name = 'IdempotencyConflictError';
  }
}

export interface InstallPipelineParams {
  accountId: string;
  ipaId: string;
  deviceUdid: string;
  includeExtensions?: boolean;
  bundleIdStrategy?: BundleIdStrategy;
  customDisplayName?: string;
  operation?: InstallJobOperation;
  installedAppId?: string;
  idempotencyKey?: string | null;
  repairArtifactSha256?: string | null;
  /** Renew before the app is due. Applies to `refresh` only. */
  renewEarly?: boolean;
  /** SideLink starts it by itself. Every other job is a press, and those have a limit: see `Press`. */
  isByItself?: boolean;
}

export type NormalizedInstallCommand = {
  accountId: string;
  ipaId: string;
  deviceUdid: string;
  includeExtensions: boolean;
  bundleIdStrategy: BundleIdStrategy;
  customDisplayName: string | null;
  operation: InstallJobOperation;
  installedAppId: string | null;
  repairArtifactSha256?: string | null;
  renewEarly?: boolean;
};

export function normalizeInstallCommand(params: InstallPipelineParams): NormalizedInstallCommand {
  return {
    accountId: params.accountId,
    ipaId: params.ipaId,
    deviceUdid: params.deviceUdid,
    includeExtensions: params.includeExtensions ?? false,
    bundleIdStrategy: params.bundleIdStrategy ?? 'randomized',
    // A blank name is no custom name; keeping it would produce an unrenewable recipe.
    customDisplayName: params.customDisplayName?.trim() || null,
    operation: params.operation ?? 'install',
    installedAppId: params.installedAppId ?? null,
    repairArtifactSha256: params.repairArtifactSha256 ?? null,
    renewEarly: params.operation === 'refresh' && params.renewEarly === true,
  };
}

export function fingerprintInstallCommand(command: NormalizedInstallCommand): string {
  // An ordered tuple avoids object-key ordering ambiguity and preserves the
  // exact semantic inputs even if a referenced IPA is deleted later.
  return JSON.stringify([
    1,
    command.operation,
    command.ipaId,
    command.accountId,
    command.deviceUdid,
    command.installedAppId,
    command.includeExtensions,
    command.bundleIdStrategy,
    command.customDisplayName,
    ...(command.operation === 'repair' ? [command.repairArtifactSha256 ?? null] : []),
    ...(command.renewEarly ? ['early'] : []),
  ]);
}

export function getInstallPipelineCommandFingerprint(params: InstallPipelineParams): string {
  return fingerprintInstallCommand(normalizeInstallCommand(params));
}

export function getInstallJobCommandFingerprint(job: InstallJob): string {
  if (!job.ipaId) {
    // The original fingerprint remains durable in the receipt table, but a
    // source-deleted job cannot safely be rebound to a new semantic command.
    throw new IdempotencyConflictError();
  }
  return fingerprintInstallCommand({
    accountId: job.accountId,
    ipaId: job.ipaId,
    deviceUdid: job.deviceUdid,
    includeExtensions: job.includeExtensions,
    bundleIdStrategy: job.bundleIdStrategy,
    customDisplayName: job.customDisplayName,
    operation: job.operation,
    installedAppId: job.installedAppId,
    repairArtifactSha256: job.repairArtifactSha256,
    renewEarly: job.renewEarly,
  });
}

export function findIdempotentInstallJob(
  db: Database,
  params: InstallPipelineParams,
  idempotencyKey: string,
): InstallJob | null {
  const result = db.lookupIdempotentJob(
    idempotencyKey,
    getInstallPipelineCommandFingerprint(params),
  );
  if (!result) return null;
  if (result.disposition === 'conflict') throw new IdempotencyConflictError();
  return result.job;
}

export function findIdempotentOperationJob(
  db: Database,
  idempotencyKey: string,
  operation: InstallJobOperation,
  installedAppId: string,
): InstallJob | null {
  const job = db.getJobByIdempotencyKey(idempotencyKey);
  if (!job) return null;
  if (job.operation !== operation || job.installedAppId !== installedAppId) {
    throw new IdempotencyConflictError();
  }
  return job;
}

/** Whether this key asked to renew an app before it is due. The job can do that because of another request. */
export function askedToRenewEarly(db: Database, idempotencyKey: string): boolean {
  const fingerprint = db.getIdempotencyFingerprint(idempotencyKey);
  return fingerprint !== null && JSON.parse(fingerprint)[9] === 'early';
}

/**
 * Lets another request share this job. Whether the job also does what a request
 * to renew early asks for is the caller's to know. The key keeps what was asked.
 */
export function bindInstallJobIdempotencyKey(
  db: Database,
  job: InstallJob,
  params: InstallPipelineParams,
  idempotencyKey: string,
): InstallJob {
  const requestedFingerprint = getInstallPipelineCommandFingerprint(params);
  if (getInstallJobCommandFingerprint({ ...job, renewEarly: params.renewEarly }) !== requestedFingerprint) {
    throw new IdempotencyConflictError();
  }

  const result = db.bindJobIdempotencyKey(job.id, idempotencyKey, requestedFingerprint);
  if (result.disposition === 'conflict') throw new IdempotencyConflictError();
  return result.job;
}

/**
 * Read an optional request idempotency key without normalizing it. UUIDs are
 * accepted, while the deliberately broader token syntax leaves room for other
 * clients without admitting whitespace, control characters, or delimiters
 * that intermediaries commonly rewrite.
 */
export function readIdempotencyKey(headers: IncomingHttpHeaders): string | null {
  const value = headers['idempotency-key'];
  if (value === undefined) return null;

  if (
    Array.isArray(value)
    || value.length === 0
    || value.length > IDEMPOTENCY_KEY_MAX_LENGTH
    || !IDEMPOTENCY_KEY_PATTERN.test(value)
  ) {
    throw new ValidationError(
      `Idempotency-Key must be 1-${IDEMPOTENCY_KEY_MAX_LENGTH} safe printable ASCII characters`,
    );
  }

  return value;
}
