import { whatAccountNeeds, whyAccountWaits } from '../../shared/apple-account-words';
import { enterCodeText } from '../../shared/apple-code';
import { nothingDoneText } from '../../shared/constants';
import { installAgainText } from '../../shared/renewal-due';
import type {
  HelperJob,
  AppIdRecord,
  AutoRefreshState,
  IpaArtifact,
  InstalledApp,
  LogEntry,
  RefreshJobReceipt,
} from '../../shared/types';
import type { AppContext } from '../context';
import { asksToReplaceCertificate, type Apple2FARequiredError } from '../utils/errors';
import { sendProblemText } from './helper-error-projector';
import { projectHelperJob } from './helper-job-projector';

type HelperCertificateMetadata = {
  id: string;
  accountId: string;
  teamId: string;
  serialNumber: string;
  commonName: string;
  expiresAt: string;
  revokedAt: string | null;
  notSeenSince: string | null;
  createdAt: string;
};

type SafeAppleAccountInput = {
  id: string;
  appleId: string;
  teamId: string;
  teamName: string;
  accountType: string;
  status: string;
  statusReason?: string | null;
  signInPausedUntil?: string | null;
  lock?: number | null;
  lastAuthAt?: string | null;
  createdAt: string;
};

type TrustedSourceInput = {
  id: string;
  name: string;
  url: string;
  iconURL?: string | null;
  description?: string | null;
};

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g;
const FORBIDDEN_DYNAMIC_KEYS = new Set([
  'certificatepem',
  'cookiesjson',
  'filepath',
  'meta',
  'password',
  'passwordencrypted',
  'privatekeypem',
  'profiledata',
  'sessionid',
  'signedipapath',
]);

function safeText(value: string, maxLength: number): string {
  return value
    .replace(CONTROL_CHARACTERS, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

function safeDate(value: string | null | undefined): string | null {
  if (!value) return null;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
}

function projectSafeJson(value: unknown, depth = 0): unknown {
  if (depth > 8) return '[TRUNCATED]';
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    if (/-----BEGIN [^-]*(?:PRIVATE KEY|CERTIFICATE)-----/i.test(value)) return '[REDACTED]';
    return safeText(value, 2_000);
  }
  if (Array.isArray(value)) {
    return value.slice(0, 500).map((item) => projectSafeJson(item, depth + 1));
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([key]) => !FORBIDDEN_DYNAMIC_KEYS.has(key.toLowerCase()))
        .slice(0, 500)
        .map(([key, nested]) => [safeText(key, 200), projectSafeJson(nested, depth + 1)]),
    );
  }
  return null;
}

function safeLogCode(value: string): string {
  const code = value.trim().toUpperCase();
  return /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'HOST_EVENT';
}

function helperLogMessage(code: string, level: LogEntry['level']): string {
  const event = code
    .split('_')
    .map((part) => part.toLowerCase())
    .join(' ');
  const prefix = level === 'error'
    ? 'Error'
    : level === 'warn'
      ? 'Warning'
      : 'Event';
  return `${prefix}: ${event}.`;
}

export function projectHelperAppleAccount(account: SafeAppleAccountInput) {
  return {
    id: account.id,
    appleId: account.appleId,
    teamId: account.teamId,
    teamName: account.teamName,
    accountType: account.accountType,
    status: account.status,
    waitsBecause: whyAccountWaits(account),
    needs: whatAccountNeeds(account),
    lock: account.lock ?? null,
    signInPausedUntil: account.signInPausedUntil ?? null,
    lastAuthAt: safeDate(account.lastAuthAt),
    createdAt: safeDate(account.createdAt),
  };
}

/** What the phone needs to ask for Apple's code. The texts come from here, so the phone only shows them. */
export function projectHelperApple2FAChallenge(request: Pick<Apple2FARequiredError, 'id' | 'end' | 'authType' | 'trustedPhoneNumbers' | 'delivery' | 'codesSent'>) {
  const { sentTo, problem } = request.delivery;
  const trustedPhoneNumbers = request.trustedPhoneNumbers.map((phone) => ({
    id: Number.isSafeInteger(phone.id) ? phone.id : 0,
    numberWithDialCode: safeText(phone.numberWithDialCode, 80),
  }));
  return {
    requires2FA: true,
    id: request.id,
    msLeft: request.end.msLeft,
    codesSent: request.codesSent,
    authType: safeText(request.authType, 80),
    trustedPhoneNumbers,
    codeHint: enterCodeText({ sentTo, trustedPhoneNumbers }),
    codeProblem: problem ? sendProblemText(problem) : null,
  };
}

export function projectHelperIpa(ipa: IpaArtifact) {
  return {
    id: ipa.id,
    originalName: ipa.originalName,
    bundleName: ipa.bundleName,
    bundleId: ipa.bundleId,
    bundleVersion: ipa.bundleVersion,
    bundleShortVersion: ipa.bundleShortVersion,
    fileSize: ipa.fileSize,
    minOsVersion: ipa.minOsVersion,
    iconData: ipa.iconData
      && ipa.iconData.length <= 2_000_000
      && /^[A-Za-z0-9+/=]+$/.test(ipa.iconData)
      ? ipa.iconData
      : null,
    entitlements: projectSafeJson(ipa.entitlements),
    extensions: ipa.extensions.map((extension) => ({
      bundleId: extension.bundleId,
      name: extension.name,
    })),
    warnings: ipa.warnings.map((warning) => safeText(warning, 500)),
    uploadedAt: safeDate(ipa.uploadedAt),
  };
}

export function projectHelperIpas(ipas: IpaArtifact[]) {
  return ipas.map(projectHelperIpa);
}

export function projectHelperInstalledApp(app: InstalledApp) {
  return {
    id: app.id,
    status: app.status,
    bundleId: app.bundleId,
    originalBundleId: app.originalBundleId,
    appName: app.appName,
    // Older phone apps show this as a version, so a build number must not be in it.
    appVersion: app.installedVersion?.version ?? '',
    installedBuild: app.installedVersion?.build ?? null,
    deviceUdid: app.deviceUdid,
    accountId: app.accountId,
    installedAt: app.installedAt,
    expiresAt: app.expiresAt,
    certificateEndedAt: safeDate(app.certificateEndedAt),
    refreshCount: app.refreshCount ?? 0,
    lastRefreshAt: app.lastRefreshAt ?? null,
    mustInstallAgain: app.mustInstallAgain ?? null,
    // On every day and not only when the app is due, because nothing else explains why there is no Renew.
    installAgainText: app.mustInstallAgain ? installAgainText(app.mustInstallAgain) : null,
    // Older phone apps would send people to a review. The next step and Today say what helps instead.
    renewalRepairRequired: !app.mustInstallAgain && (app.renewalRepairRequired ?? !app.installRecipe),
    sourceFileMissing: !app.mustInstallAgain && (app.sourceFileMissing ?? false),
  };
}

export function projectHelperInstalledApps(apps: InstalledApp[]) {
  return apps.map(projectHelperInstalledApp);
}

export function projectHelperAutoRefreshState(state: AutoRefreshState, automaticRenewal: boolean) {
  const mayRenewInBackground = automaticRenewal && state.needsRefresh && !state.refreshInProgress && state.waitsFor === null;
  return {
    installedAppId: state.installedAppId,
    bundleId: state.bundleId,
    appName: state.appName,
    deviceUdid: state.deviceUdid,
    expiresAt: state.expiresAt,
    isExpired: state.isExpired,
    isDue: state.isDue,
    // Older phone apps renew whatever needs a refresh, and do not say that nobody pressed a button.
    needsRefresh: mayRenewInBackground,
    automaticRenewal,
    mayRenewInBackground,
    msUntilExpiry: state.msUntilExpiry,
    refreshInProgress: state.refreshInProgress,
    waitsFor: state.waitsFor,
    nextStep: state.nextStep,
    nextTryAt: state.nextTryAt,
    lastRefreshAt: state.lastRefreshAt,
    // A pause before a sign-in is no failure, and `nextStep` says both. An older phone app knows neither.
    lastError: !state.lastError || state.waitsFor === 'sign-in-pause' || state.waitsFor === 'unlock' ? null : asksToReplaceCertificate(state.lastError) ? 'Replace the certificate on your computer.' : 'The last renewal did not work.',
  };
}

export function projectHelperAutoRefreshStates(states: AutoRefreshState[], automaticRenewal: boolean) {
  return states.map((state) => projectHelperAutoRefreshState(state, automaticRenewal));
}

export function projectHelperLog(entry: LogEntry) {
  const code = safeLogCode(entry.code);
  return {
    id: entry.id,
    level: entry.level,
    code,
    message: helperLogMessage(code, entry.level),
    at: safeDate(entry.at) ?? new Date(0).toISOString(),
  };
}

export function projectHelperLogs(entries: LogEntry[]) {
  return entries.map(projectHelperLog);
}

export function projectHelperAppId(
  appId: AppIdRecord,
  account: { appleId: string; teamName: string },
  usedBy: string | null,
) {
  return {
    id: appId.id,
    accountId: appId.accountId,
    teamId: appId.teamId,
    bundleId: appId.bundleId,
    name: appId.name,
    originalBundleId: appId.originalBundleId,
    createdAt: appId.createdAt,
    accountAppleId: account.appleId,
    teamName: account.teamName,
    usedBy,
    // Without this the phone cannot tell "nobody" from an older computer that does not say.
    inUse: usedBy !== null,
  };
}

export function projectHelperAppIdUsage(input: {
  accountId: string;
  appleId: string;
  teamId: string;
  active: number;
  weeklyCreated: number;
  maxActive: number;
  maxWeekly: number;
  weeklyLimit: number | null;
}) {
  return {
    accountId: input.accountId,
    appleId: input.appleId,
    teamId: input.teamId,
    active: input.active,
    weeklyCreated: input.weeklyCreated,
    maxActive: input.maxActive,
    maxWeekly: input.maxWeekly,
    weeklyLimit: input.weeklyLimit,
  };
}

export function projectHelperCertificate(
  certificate: HelperCertificateMetadata,
  account: { appleId: string; teamName: string },
) {
  return {
    id: certificate.id,
    accountId: certificate.accountId,
    teamId: certificate.teamId,
    serialNumber: certificate.serialNumber,
    commonName: certificate.commonName,
    expiresAt: certificate.expiresAt,
    revokedAt: certificate.revokedAt,
    // Once it has ended, that says nothing more.
    notSeenSince: certificate.revokedAt ? null : certificate.notSeenSince,
    createdAt: certificate.createdAt,
    accountAppleId: account.appleId,
    teamName: account.teamName,
  };
}

export function projectHelperTrustedSource(source: TrustedSourceInput) {
  return {
    id: source.id,
    name: source.name,
    url: source.url,
    iconURL: source.iconURL ?? null,
    description: source.description ?? null,
  };
}

export function projectHelperDeviceInventory(input: {
  managed: InstalledApp[];
  unmanaged: Array<{ bundleId: string; name: string }>;
}) {
  return {
    managed: projectHelperInstalledApps(input.managed),
    unmanaged: input.unmanaged.map((app) => ({
      bundleId: app.bundleId,
      name: app.name,
    })),
  };
}

export function projectHelperRefreshReceipt(ctx: AppContext, receipt: RefreshJobReceipt) {
  return {
    disposition: receipt.disposition,
    job: projectHelperJob(ctx, receipt.job),
  };
}

/**
 * Nothing started for what a phone asked for in the background, and `detail` says why and when it goes on.
 * The phone takes `not_needed` for neither a renewal nor a failure. There is no task, so nobody finds this ID.
 */
export function projectHelperWaitingRenewal(state: AutoRefreshState): { disposition: 'waiting'; job: HelperJob } {
  const now = new Date().toISOString();
  const outcomeReason = !state.isDue ? 'not_due' : state.nextTryAt ? 'too_early' : null;
  return {
    disposition: 'waiting',
    job: {
      id: `waiting-${state.installedAppId}`,
      title: `Renew ${state.appName}`,
      detail: state.nextStep ?? nothingDoneText({ outcomeReason, operation: 'refresh' }),
      operation: 'refresh',
      status: 'completed',
      outcome: 'not_needed',
      outcomeReason,
      currentStep: null,
      steps: [],
      revision: 0,
      createdAt: now,
      updatedAt: now,
      eligibleCommands: [],
    },
  };
}
