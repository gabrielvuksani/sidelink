import type { InstallJobOperation, InstallJobOutcome, JobStatus, PipelineStepName } from './types';

export const DAILY_OPERATIONS_SCHEMA_VERSION = 1 as const;
export const DAILY_OPERATIONS_JOB_COMMAND_PRECONDITION_VERSION = 1 as const;

export type DailyOperationsTone = 'critical' | 'warning' | 'info';
export type DailyOperationsPressureTone = 'healthy' | 'warning' | 'critical';
export type DailyOperationsCommand = 'cancel' | 'submit_2fa' | 'retry';

export type DailyOperationsTarget =
  | { kind: 'job'; jobId: string }
  | { kind: 'accounts' }
  | { kind: 'devices' }
  | { kind: 'library' }
  | { kind: 'installed_apps' }
  | { kind: 'installed_app'; installedAppId: string }
  | { kind: 'settings' };

export interface DailyOperationsAction {
  id: string;
  title: string;
  detail: string;
  action: string;
  tone: DailyOperationsTone;
  target: DailyOperationsTarget;
}

export interface DailyOperationsOperation {
  jobId: string;
  title: string;
  detail: string;
  status: JobStatus;
  operation: InstallJobOperation;
  outcome?: InstallJobOutcome | null;
  outcomeReason?: 'not_due' | 'deactivated' | 'active' | 'too_early' | null;
  revision: number;
  currentStep: PipelineStepName | null;
  appName: string;
  deviceName: string;
  updatedAt: string;
  eligibleCommands: DailyOperationsCommand[];
  target: Extract<DailyOperationsTarget, { kind: 'job' }>;
}

export interface DailyOperationsExpiryPressure {
  installedAppId: string;
  appName: string;
  deviceName: string;
  expiresAt: string;
  daysRemaining: number;
  expired: boolean;
  /** Its certificate has ended, so it may not open however many days are left. */
  certificateEnded: boolean;
  recoveryInFlight: boolean;
  target: Extract<DailyOperationsTarget, { kind: 'installed_app' }>;
}

export interface DailyOperationsQuotaPressure {
  accountId: string;
  used: number;
  limit: number;
  ratio: number;
  tone: DailyOperationsPressureTone;
  target: Extract<DailyOperationsTarget, { kind: 'accounts' }>;
}

export type DailyOperationsReadinessIssueCode =
  | 'runtime_setup'
  | 'apple_runtime'
  | 'helper_missing'
  | 'helper_unpaired'
  | 'signing_unavailable'
  | 'device_unavailable'
  | 'waiting_2fa';

export interface DailyOperationsReadinessIssue {
  code: DailyOperationsReadinessIssueCode;
  title: string;
  target: DailyOperationsTarget;
}

export interface DailyOperationsSnapshot {
  schemaVersion: typeof DAILY_OPERATIONS_SCHEMA_VERSION;
  jobCommandPreconditionVersion: typeof DAILY_OPERATIONS_JOB_COMMAND_PRECONDITION_VERSION;
  generatedAt: string;
  headline: string;
  summary: string;
  actions: DailyOperationsAction[];
  operations: DailyOperationsOperation[];
  expiryPressure: DailyOperationsExpiryPressure[];
  /** What the apps in `expiryPressure` wait for, ready to show. Those that come next or have an entry in `actions` are not in it. */
  dueNextSteps: string[];
  /** How long before its end an app is due for renewal, exactly as it is set. */
  renewalWindowMs: number;
  /** The same in whole days, rounded up. Older phone apps know only this one. */
  expiryHorizonDays: number;
  quotaPressure: DailyOperationsQuotaPressure[];
  quotaAvailability: 'unknown' | 'available';
  recentOutcomes: DailyOperationsOperation[];
  fleet: {
    accounts: { active: number; total: number };
    devices: { online: number; detected: number; paired: number; managed: number };
    apps: { active: number; total: number };
    library: { total: number };
  };
  readiness: {
    status: 'checking' | 'ready' | 'attention';
    issues: DailyOperationsReadinessIssue[];
    helperPairing: 'unknown' | 'paired' | 'unpaired';
  };
}
