// ─── Shared Constants ───────────────────────────────────────────────
import type { InstallJob } from './types';

/** Free Apple account limitations */
export const FREE_ACCOUNT_LIMITS = {
  maxNewAppIdsPerWeek: 10,
  maxAppsPerDevice: 3,
  profileExpiryDays: 7,
} as const;

/** Paid account (Apple Developer Program) */
export const PAID_ACCOUNT_LIMITS = {
  maxNewAppIdsPerWeek: Infinity,
  maxAppsPerDevice: Infinity,
  profileExpiryDays: 365,
} as const;

/** Apple API endpoints */
export const APPLE_ENDPOINTS = {
  /** Developer services base for free accounts */
  developerServices: 'https://developerservices2.apple.com/services/QH65B2',
  /** App Store Connect API (paid accounts) */
  appStoreConnect: 'https://appstoreconnect.apple.com',
} as const;

/** Developer services API paths (appended to developerServices base) */
export const DEVELOPER_PATHS = {
  listTeams: '/listTeams.action',
  listDevices: '/ios/listDevices.action',
  addDevice: '/ios/addDevice.action',
  listAppIds: '/ios/listAppIds.action',
  addAppId: '/ios/addAppId.action',
  deleteAppId: '/ios/deleteAppId.action',
  listCertificates: '/ios/listAllDevelopmentCerts.action',
  submitCSR: '/ios/submitDevelopmentCSR.action',
  revokeCertificate: '/ios/revokeDevelopmentCert.action',
  listProvisioningProfiles: '/ios/listProvisioningProfiles.action',
  downloadProfile: '/ios/downloadTeamProvisioningProfile.action',
  deleteProfile: '/ios/deleteProvisioningProfile.action',
} as const;

/** The steps of an install or a renewal, and what a person reads for each */
export const PIPELINE_STEPS = [
  { key: 'validate', label: 'Check the app', during: 'while checking the app and the device' },
  { key: 'authenticate', label: 'Sign in', during: 'while signing in to Apple' },
  { key: 'provision', label: 'Set up at Apple', during: 'while setting the app up at Apple' },
  { key: 'sign', label: 'Sign the app', during: 'while signing the app' },
  { key: 'install', label: 'Install', during: 'while installing it on the device' },
  { key: 'register', label: 'Confirm', during: 'while checking that it is on the device' },
] as const;

export function stepLabel(name: string): string {
  return PIPELINE_STEPS.find((step) => step.key === name)?.label ?? 'Another step';
}

type NothingDone = InstallJob['outcomeReason'];

/** For a task in which there was nothing to do. A renewal goes on by itself. The others need somebody to come back, and only their log has the time. */
export function nothingDoneText({ outcomeReason, operation }: Pick<InstallJob, 'outcomeReason' | 'operation'>): string {
  if (outcomeReason === 'deactivated') return 'Nothing was done, because this app is deactivated';
  if (outcomeReason === 'active') return 'Nothing was done, because this app is active already';
  if (outcomeReason !== 'too_early') return 'Not due yet, so nothing was done';
  return operation === 'refresh' ? 'Too early to renew, so nothing was done' : 'Too early, so nothing was done. The log says when to try again';
}

/** How such a task stands, in two or three words. */
export function nothingDoneLabel(reason: NothingDone): string {
  return reason === 'too_early' ? 'Too early' : reason === 'active' ? 'Already active' : 'No renewal needed';
}

/** What the database holds can be from another version. */
export function knownReason(reason: NothingDone): NonNullable<NothingDone> | null {
  return reason === 'not_due' || reason === 'deactivated' || reason === 'active' || reason === 'too_early' ? reason : null;
}

/** "Failed while signing in to Apple" */
export function failedText(currentStep: string | null): string {
  const step = PIPELINE_STEPS.find(({ key }) => key === currentStep);
  return step ? `Failed ${step.during}` : 'Failed';
}

/** Default app configuration values */
export const DEFAULTS = {
  port: 4010,
  host: '0.0.0.0',
  uploadDir: 'tmp/uploads',
  dbPath: 'tmp/sidelink.sqlite',
  helperProjectDir: 'ios-helper/SidelinkHelper',
  helperBundleId: 'com.sidelink.ioshelper',
  schedulerCheckIntervalMs: 30 * 60 * 1000,  // 30 minutes
  schedulerRefreshThresholdHours: 48,
  schedulerInitialBackoffMinutes: 15,
  schedulerMaxBackoffMinutes: 720,
  authSessionTtlHours: 12,
  appleCodeTtlMs: 10 * 60 * 1000,
  logRetentionCount: 5000,
  commandTimeoutMs: 120_000,
} as const;

/** Client UI limits and intervals */
export const UI_LIMITS = {
  maxJobLogEntries: 250,
  maxVisibleLogs: 500,
  /** SideLink reads an app file in one piece, and Node reads no more than this at once. */
  maxIpaFileSizeBytes: 2 ** 31 - 1,
  maxIpaFileSizeText: '2 GB',
  /** An upload ends after this, for the page and for the computer. 2 GB can take this long over slow Wi-Fi. */
  uploadMs: 3 * 60 * 60_000,
  toastTimeoutMs: 4_000,
  sseMaxBackoffMs: 30_000,
  /** How often an open pairing panel looks if its code still works. Another window may have asked for a new one. */
  pairingCodeLookMs: 10_000,
} as const;

export const IPA_TOO_LARGE_MESSAGE = `This file is too large. The limit is ${UI_LIMITS.maxIpaFileSizeText}`;

/** Browser storage keys used by the client UI */
export const STORAGE_KEYS = {
  lastInstallDeviceUdid: 'sidelink:last-install-device-udid',
  wizardStep: 'sidelink_wizard_step',
} as const;

/** Log codes used throughout the system */
export const LOG_CODES = {
  // System
  APP_BOOTED: 'APP_BOOTED',
  APP_SHUTDOWN: 'APP_SHUTDOWN',

  // Apple auth
  APPLE_AUTH_STARTED: 'APPLE_AUTH_STARTED',
  APPLE_AUTH_2FA_REQUIRED: 'APPLE_AUTH_2FA_REQUIRED',
  APPLE_AUTH_2FA_SUBMITTED: 'APPLE_AUTH_2FA_SUBMITTED',
  APPLE_AUTH_SUCCESS: 'APPLE_AUTH_SUCCESS',
  APPLE_AUTH_FAILED: 'APPLE_AUTH_FAILED',
  APPLE_SESSION_REFRESHED: 'APPLE_SESSION_REFRESHED',
  APPLE_SESSION_EXPIRED: 'APPLE_SESSION_EXPIRED',

  // Provisioning
  CERT_CREATED: 'CERT_CREATED',
  CERT_REVOKED: 'CERT_REVOKED',
  CERT_EXPIRING: 'CERT_EXPIRING',
  APP_ID_CREATED: 'APP_ID_CREATED',
  APP_ID_LIMIT_REACHED: 'APP_ID_LIMIT_REACHED',
  PROFILE_CREATED: 'PROFILE_CREATED',
  PROFILE_DOWNLOADED: 'PROFILE_DOWNLOADED',
  DEVICE_REGISTERED: 'DEVICE_REGISTERED',

  // Pipeline
  JOB_CREATED: 'JOB_CREATED',
  JOB_STARTED: 'JOB_STARTED',
  JOB_STEP_STARTED: 'JOB_STEP_STARTED',
  JOB_STEP_COMPLETED: 'JOB_STEP_COMPLETED',
  JOB_STEP_FAILED: 'JOB_STEP_FAILED',
  JOB_COMPLETED: 'JOB_COMPLETED',
  JOB_FAILED: 'JOB_FAILED',
  JOB_RECOVERED: 'JOB_RECOVERED',
  JOB_WAITING_2FA: 'JOB_WAITING_2FA',

  // Devices
  DEVICE_CONNECTED: 'DEVICE_CONNECTED',
  DEVICE_DISCONNECTED: 'DEVICE_DISCONNECTED',
  DEVICE_PAIRED: 'DEVICE_PAIRED',
  DEVICE_LOOK_FAILED: 'DEVICE_LOOK_FAILED',

  // Installation
  APP_INSTALLED: 'APP_INSTALLED',
  APP_INSTALL_FAILED: 'APP_INSTALL_FAILED',
  APP_SIGNED: 'APP_SIGNED',
  APP_SIGN_FAILED: 'APP_SIGN_FAILED',

  // Refresh
  REFRESH_STARTED: 'REFRESH_STARTED',
  REFRESH_COMPLETED: 'REFRESH_COMPLETED',
  REFRESH_FAILED: 'REFRESH_FAILED',
  REFRESH_SCHEDULED: 'REFRESH_SCHEDULED',

  // Admin auth
  ADMIN_LOGIN: 'ADMIN_LOGIN',
  ADMIN_LOGIN_FAILED: 'ADMIN_LOGIN_FAILED',
  ADMIN_LOCKOUT: 'ADMIN_LOCKOUT',
  ADMIN_LOGOUT: 'ADMIN_LOGOUT',
} as const;
