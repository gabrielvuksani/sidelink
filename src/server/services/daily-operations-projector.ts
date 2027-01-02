import type {
  AppleAccountStatus,
  AutoRefreshState,
  IpaArtifact,
  InstallAgainReason,
  InstallJob,
  InstalledApp,
  JobStatus,
  PipelineStepName,
  RenewalWait,
  SchedulerSnapshot,
} from '../../shared/types';
import {
  DAILY_OPERATIONS_JOB_COMMAND_PRECONDITION_VERSION,
  DAILY_OPERATIONS_SCHEMA_VERSION,
  type DailyOperationsAction,
  type DailyOperationsCommand,
  type DailyOperationsOperation,
  type DailyOperationsPressureTone,
  type DailyOperationsReadinessIssue,
  type DailyOperationsSnapshot,
  type DailyOperationsTone,
} from '../../shared/daily-operations';
import { whyAccountWaits } from '../../shared/apple-account-words';
import { failedText, knownReason, nothingDoneText, stepLabel } from '../../shared/constants';
import { formatDay, formatHoursLeft } from '../../shared/format-day';
import { isCertificatePaused } from '../../shared/certificate';
import { installAgainText, nextStepText, whatHelps } from '../../shared/renewal-due';
import { canCancelJob, isInstallJobInFlight } from '../../shared/job-lifecycle';
import { asksToReplaceCertificate, isKeptByOldCertificate, signInPauseEnd } from '../utils/errors';
import { isReachable } from './reachable-phone';
import { isAboutSignIn, knownFailure } from './settled-failure';

const DAY_MS = 24 * 60 * 60 * 1_000;
const RECENT_FAILURE_WINDOW_MS = DAY_MS;
const RECENT_OUTCOME_LIMIT = 4;
/** Less than this, and an app whose device is away is no longer something that can wait. The desktop notice starts here too. */
const LAST_DAY_MS = DAY_MS;
const UNKNOWN_DEVICE = 'Unknown device';
/** These renewals never start again on their own. Everything else can wait for a retry. */
const INSTALL_AGAIN = ['account-gone', 'other-team', 'unclear-team'] as const;
const NEW_INSTALL = 'Only a new install helps here, and it starts without the old data.';
/** With what stands below the headline when one of them is the first. */
const RENEWAL_STOPS = new Map<string, string>([
  ['renewal-repair', 'SideLink skips an app that needs a review until you have done it.'],
  ['missing-source-ipa', 'SideLink needs the file an app was installed from to renew it.'],
  ...INSTALL_AGAIN.map((reason) => [reason, NEW_INSTALL] as const),
]);
const CERTIFICATE_STOPS = new Set(['certificate-ended', 'certificate-missing']);
const STEP_NAMES = new Set<PipelineStepName>([
  'validate', 'authenticate', 'provision', 'sign', 'install', 'register',
]);

export interface DailyOperationsProjectionInput {
  accounts: Array<{
    id: string;
    appleId: string;
    teamName: string;
    accountType: 'free' | 'paid' | 'unknown';
    status: AppleAccountStatus;
    statusReason?: string | null;
    signInPausedUntil?: string | null;
  }>;
  devices: Array<{
    udid: string;
    name: string;
    connection: 'online' | 'unpaired';
    paired: boolean;
    isUncertain?: true;
  }>;
  /** Then it does not mean that none is connected when SideLink sees none. */
  couldNotLookForDevices?: boolean;
  ipas: Array<Pick<IpaArtifact, 'id' | 'bundleName'>>;
  jobs: InstallJob[];
  /** Failed ones that have been settled since. */
  settledJobIds: ReadonlySet<string>;
  installedApps: InstalledApp[];
  scheduler: SchedulerSnapshot;
  renewals: Array<Pick<AutoRefreshState, 'installedAppId' | 'waitsFor' | 'nextTryAt'> & Partial<Pick<AutoRefreshState, 'lastError'>>>;
  weeklyAppIdUsage?: Record<string, {
    accountId: string;
    teamId: string;
    used: number;
    limit: number;
    windowDays: number;
  }>;
  /** The usual port, when another program has it. */
  portTaken?: number | null;
  readiness: {
    runtimeSetupComplete: boolean | null;
    appleAuthReady: boolean | null;
    helperIpaExists: boolean | null;
    helperPairingStored: boolean | null;
  };
}

interface ProjectionIndexes {
  installedAppsById: Map<string, InstalledApp>;
  ipasById: Map<string, Pick<IpaArtifact, 'id' | 'bundleName'>>;
  devicesByUdid: Map<string, DailyOperationsProjectionInput['devices'][number]>;
  settledJobIds: ReadonlySet<string>;
}

function timestamp(value: string | null | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function normalizedTimestamp(value: string, fallback: Date): string {
  const parsed = timestamp(value);
  return parsed > 0 ? new Date(parsed).toISOString() : fallback.toISOString();
}

function cleanLabel(value: string | null | undefined, fallback: string): string {
  const cleaned = (value ?? '')
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  if (/^(?:file:|[a-z]:[\\/]|[\\/])/i.test(cleaned) || cleaned.includes('://')) {
    return fallback;
  }
  return cleaned || fallback;
}

function stepName(value: string | null): PipelineStepName | null {
  return value && STEP_NAMES.has(value as PipelineStepName)
    ? value as PipelineStepName
    : null;
}

function operationVerb(operation: InstallJob['operation']): string {
  if (operation === 'refresh' || operation === 'repair') return 'Renew';
  if (operation === 'reactivation') return 'Reactivate';
  return 'Install';
}

function eligibleCommands(job: InstallJob): DailyOperationsCommand[] {
  if (job.status === 'waiting_2fa') return ['cancel', 'submit_2fa'];
  return canCancelJob(job) ? ['cancel'] : [];
}

function operationPriority(status: JobStatus): number {
  if (status === 'waiting_2fa') return 0;
  if (status === 'running') return 1;
  if (status === 'queued') return 2;
  return 3;
}

function sortOperations(left: InstallJob, right: InstallJob): number {
  return operationPriority(left.status) - operationPriority(right.status)
    || timestamp(right.updatedAt) - timestamp(left.updatedAt)
    || timestamp(right.createdAt) - timestamp(left.createdAt)
    || left.id.localeCompare(right.id);
}

function operationDetail(job: InstallJob, currentStep: PipelineStepName | null, isSettled: boolean): string {
  if (job.status === 'completed' && job.outcome === 'not_needed') {
    return nothingDoneText(job);
  }
  if (job.status === 'waiting_2fa') return 'Waiting for a code from Apple';
  if (job.status === 'queued') return 'Waiting in line';
  if (job.status === 'running') return currentStep ? `Now: ${stepLabel(currentStep)}` : 'In progress';
  if (job.status === 'completed') return 'Completed';
  // The step alone sends people to the wrong place: without a phone SideLink never gets to ask Apple. What is settled asks for nothing any more.
  return (isSettled ? null : knownFailure(job.error)) ?? failedText(currentStep);
}

function buildOperation(
  job: InstallJob,
  indexes: ProjectionIndexes,
  generatedAt: Date,
): DailyOperationsOperation {
  const installedApp = job.installedAppId
    ? indexes.installedAppsById.get(job.installedAppId)
    : undefined;
  const ipa = job.ipaId ? indexes.ipasById.get(job.ipaId) : undefined;
  const device = indexes.devicesByUdid.get(job.deviceUdid);
  const appName = cleanLabel(
    job.receiptAppName || job.customDisplayName || installedApp?.appName || ipa?.bundleName,
    'App',
  );
  const deviceName = cleanLabel(device?.name, UNKNOWN_DEVICE);
  const currentStep = stepName(job.currentStep);

  return {
    jobId: job.id,
    title: `${operationVerb(job.operation)} ${appName}`,
    detail: operationDetail(job, currentStep, indexes.settledJobIds.has(job.id)),
    status: job.status,
    operation: job.operation,
    outcome: ['installed', 'renewed', 'reactivated', 'not_needed'].includes(job.outcome ?? '') ? job.outcome : null,
    outcomeReason: knownReason(job.outcomeReason),
    revision: Number.isSafeInteger(job.revision) && job.revision >= 0 ? job.revision : 0,
    currentStep,
    appName,
    deviceName,
    updatedAt: normalizedTimestamp(job.updatedAt, generatedAt),
    eligibleCommands: eligibleCommands(job),
    target: { kind: 'job', jobId: job.id },
  };
}

/**
 * SideLink cannot renew these apps until their owner does something: review an
 * app from an older version, or upload a deleted file again. The phone shows
 * this text as it is, so it has to make sense away from the computer.
 */
function buildRenewalStop(need: 'review' | 'file' | InstallAgainReason, apps: InstalledApp[], now: Date, renewalWindowMs: number): DailyOperationsAction | null {
  if (apps.length === 0) return null;
  const sorted = [...apps].sort((left, right) => Number(!left.certificateEndedAt) - Number(!right.certificateEndedAt)
    || timestamp(left.expiresAt) - timestamp(right.expiresAt));
  const first = sorted[0];
  const firstExpiry = timestamp(first.expiresAt);
  const name = cleanLabel(first.appName, 'An app');
  const single = sorted.length === 1;
  const expired = sorted.filter((app) => timestamp(app.expiresAt) > 0 && timestamp(app.expiresAt) <= now.getTime());

  let when: string;
  if (first.certificateEndedAt) when = single ? 'It may not open any more, because its certificate has ended.' : `${name} may not open any more, because its certificate has ended.`;
  else if (firstExpiry === 0) when = single ? 'Its expiry date is unknown.' : `The expiry date of ${name} is unknown.`;
  else if (expired.length > 0) when = expired.length === 1 ? `${name} has already expired.` : `${expired.length} have already expired.`;
  else when = single ? `It stops working on ${formatDay(firstExpiry)}.` : `The first, ${name}, stops working on ${formatDay(firstExpiry)}.`;

  const singleExpired = single && expired.length === 1;
  const title = singleExpired ? `${name} has expired` : `${single ? name : `${sorted.length} apps`} will stop renewing`;
  const tone = first.certificateEndedAt || firstExpiry - now.getTime() <= renewalWindowMs ? 'critical' : 'warning';
  if (need === 'file') {
    const missing = single
      ? 'SideLink no longer has the file it was installed from. Upload the same file again.'
      : 'SideLink no longer has the files they were installed from. Upload the same files again.';
    return {
      id: 'missing-source-ipa',
      title,
      detail: singleExpired ? missing : `${when} ${missing}`,
      action: 'Open Library',
      tone,
      target: { kind: 'library' },
    };
  }
  if (need !== 'review') {
    const why = installAgainText(need, single);
    return { id: need, title, detail: singleExpired ? why : `${when} ${why}`, action: 'Open Library', tone, target: { kind: 'library' } };
  }
  return {
    id: 'renewal-repair',
    title,
    detail: singleExpired
      ? 'SideLink cannot renew it until you review its settings once on your computer.'
      : `${when} Review ${single ? 'its settings' : 'each one'} once on your computer so SideLink can keep renewing ${single ? 'it' : 'them'}.`,
    action: 'Review settings',
    tone,
    target: { kind: 'installed_app', installedAppId: first.id },
  };
}

type Renewals = DailyOperationsProjectionInput['renewals'];

/** Nothing can be signed until someone replaces the certificate. An app whose own certificate has ended is in the entry above. */
function buildCertificateMissing(apps: InstalledApp[]): DailyOperationsAction | null {
  if (apps.length === 0) return null;
  const single = apps.length === 1;
  return {
    id: 'certificate-missing',
    title: single ? `${cleanLabel(apps[0].appName, 'An app')} needs a new certificate` : `${apps.length} apps need a new certificate`,
    detail: `SideLink can no longer use the one it has. ${nextStepText({ waitsFor: 'certificate', nextTryAt: null }, single ? 'it' : 'them')}`,
    action: 'Open Apple Account',
    tone: 'critical',
    target: { kind: 'accounts' },
  };
}

/** What a renewal that has started is doing, or else what it waits for. */
function renewalStage(app: InstalledApp, job: InstallJob | undefined, renewal: Renewals[number] | undefined): 'code' | 'running' | RenewalWait | 'next' {
  if (job?.status === 'waiting_2fa') return 'code';
  if (job?.status === 'running') return 'running';
  return (job ? null : renewal?.waitsFor) ?? 'next';
}

/** First what only the owner can do, last what goes by itself. */
const STAGES = ['code', 'unlock', 'sign-in', 'certificate', 'sign-in-pause', 'certificate-retry', 'old-certificate', 'apple-answer', 'retry', 'owner', 'phone', 'running', 'next'] as const;

/**
 * What happens next with these apps, one sentence for all that wait for the same until the same time. `shown` is how many
 * apps the reader can see with it: "it" and "them" are only clear when the sentence is about all of those.
 */
function nextSteps(apps: InstalledApp[], shown: number, jobs: ReadonlyMap<string, InstallJob>, renewals: Renewals): Array<{ stage: typeof STAGES[number]; text: string }> {
  return STAGES.flatMap((stage): Array<{ stage: typeof STAGES[number]; text: string }> => {
    const renewalOf = (app: InstalledApp) => renewals.find((entry) => entry.installedAppId === app.id);
    const inStage = apps.filter((app) => renewalStage(app, jobs.get(app.id), renewalOf(app)) === stage);
    const times = [...new Set(inStage.map((app) => renewalOf(app)?.nextTryAt ?? null))].sort();
    return times.map((nextTryAt) => {
      const group = inStage.filter((app) => (renewalOf(app)?.nextTryAt ?? null) === nextTryAt);
      const names = group.map((app) => cleanLabel(app.appName, 'an app'));
      const who = group.length < shown ? (names.length > 2 ? `${names.length} apps` : names.join(' and ')) : shown === 1 ? 'it' : 'them';
      if (stage === 'code') return { stage, text: `Enter the code from Apple so SideLink can go on with ${who}.` };
      if (stage === 'running') return { stage, text: `SideLink is renewing ${who} now. Keep the device nearby.` };
      return { stage, text: nextStepText({ waitsFor: stage === 'next' ? null : stage, nextTryAt, isPaused: group.some((app) => isCertificatePaused(renewalOf(app)?.lastError)) }, who) };
    });
  });
}

/**
 * A new certificate can cost the old one, and apps signed with that may stop
 * opening. SideLink renews them when it can. Until then the owner is told what
 * each of them waits for.
 */
function buildCertificateEnded(apps: InstalledApp[], jobs: ReadonlyMap<string, InstallJob>, renewals: Renewals): DailyOperationsAction | null {
  if (apps.length === 0) return null;
  const single = apps.length === 1;
  const next = nextSteps(apps, apps.length, jobs, renewals);
  const needsAccountPage = next.length === 1 && ['unlock', 'sign-in', 'certificate'].includes(next[0].stage);
  return {
    id: 'certificate-ended',
    title: `${single ? cleanLabel(apps[0].appName, 'An app') : `${apps.length} apps`} may not open until ${single ? 'it is' : 'they are'} renewed`,
    detail: `The certificate ${single ? 'it was' : 'they were'} signed with has ended. ${next.map(({ text }) => text).join(' ')}`,
    action: needsAccountPage ? 'Open Apple Account' : 'Open Apps',
    tone: 'critical',
    target: needsAccountPage ? { kind: 'accounts' } : { kind: 'installed_app', installedAppId: apps[0].id },
  };
}

type DueApp = DailyOperationsSnapshot['expiryPressure'][number] & { deviceUdid: string };

/** What its owner does so that SideLink can reach the device of these apps again. */
function bringBack(apps: DueApp[]): string {
  const devices = new Map(apps.map((app) => [app.deviceUdid, app.deviceName]));
  const known = [...devices.values()].every((name) => name !== UNKNOWN_DEVICE);
  const single = devices.size === 1;
  const which = known ? [...devices.values()].join(' and ')
    : `the ${single ? 'device' : 'devices'} ${apps.length === 1 ? 'it is' : 'they are'} on`;
  const them = single ? 'it' : 'them';
  return `unlock ${which}, and connect ${them} with a cable or bring ${them} to the same Wi-Fi.`;
}

const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** Another device is connected, so nothing else says that SideLink cannot renew these in time without their owner. */
function buildDeviceAway(apps: DueApp[], now: Date): DailyOperationsAction | null {
  if (apps.length === 0) return null;
  const when = formatHoursLeft(timestamp(apps[0].expiresAt) - now.getTime());
  const single = apps.length === 1;
  return {
    id: 'device-away',
    title: single ? `${apps[0].appName} expires ${when}` : `${apps.length} apps expire in less than a day`,
    detail: `${single ? '' : `The first is ${apps[0].appName}, ${when}. `}${capitalized(bringBack(apps))} SideLink then renews ${single ? 'the app' : 'the apps'}.`,
    action: 'Open Devices',
    tone: 'critical',
    target: { kind: 'devices' },
  };
}

function buildExpired(apps: DueApp[], away: DueApp[]): DailyOperationsAction | null {
  if (apps.length === 0) return null;
  const single = apps.length === 1;
  const names = away.length > 2 ? `${away.length} of them` : away.map((app) => app.appName).join(' and ');
  return {
    id: 'expired-apps',
    title: single ? `${apps[0].appName} has expired` : `${apps.length} installed apps have expired`,
    detail: single
      ? away.length > 0 ? `${capitalized(bringBack(away))} SideLink then renews the app, and it opens again.` : 'Renew it to open it again.'
      : `Renew them to open them again.${away.length > 0 ? ` For ${names}, first ${bringBack(away)}` : ''}`,
    action: 'Open Apps',
    tone: 'critical',
    target: { kind: 'installed_app', installedAppId: apps[0].installedAppId },
  };
}

/** "Renewal failed: Field Notes" */
function failedTitle({ operation, appName }: DailyOperationsOperation): string {
  const noun = operation === 'install' ? 'Install' : operation === 'reactivation' ? 'Reactivation' : 'Renewal';
  return `${noun} failed: ${appName}`;
}

function buildHeadline(
  actions: DailyOperationsAction[],
  operations: DailyOperationsOperation[],
  pressureCount: number,
  readinessKnown: boolean,
): Pick<DailyOperationsSnapshot, 'headline' | 'summary'> {
  if (actions[0] && CERTIFICATE_STOPS.has(actions[0].id)) {
    return { headline: actions[0].title, summary: actions[0].detail };
  }
  const stop = RENEWAL_STOPS.get(actions[0]?.id);
  if (stop) return { headline: actions[0].title, summary: stop };
  const critical = actions.filter((item) => item.tone === 'critical');
  const criticalCount = critical.length;
  if (criticalCount > 0) {
    return {
      headline: `${criticalCount} thing${criticalCount === 1 ? ' needs' : 's need'} you now`,
      summary: criticalCount === 1 ? `${critical[0].title}.` : 'The most important one comes first.',
    };
  }
  if (actions.length > 0) {
    return {
      headline: `${actions.length} thing${actions.length === 1 ? '' : 's'} to look at`,
      summary: 'Nothing here is urgent.',
    };
  }
  if (operations.length > 0) {
    return {
      headline: `${operations.length} task${operations.length === 1 ? '' : 's'} in progress`,
      summary: 'Nothing needs you. You can follow this in Activity.',
    };
  }
  if (pressureCount > 0) {
    return {
      headline: `${pressureCount} thing${pressureCount === 1 ? '' : 's'} coming up`,
      summary: 'An app is due soon, or an Apple Account is close to its limit of new App IDs.',
    };
  }
  if (!readinessKnown) {
    return {
      headline: 'Nothing needs you right now',
      summary: 'SideLink is still checking its setup.',
    };
  }
  return {
    headline: 'All good for now',
    summary: 'No app is due, nothing is in progress and nothing needs you.',
  };
}

export function projectDailyOperations(
  input: DailyOperationsProjectionInput,
  now: Date,
): DailyOperationsSnapshot {
  const indexes: ProjectionIndexes = {
    installedAppsById: new Map(input.installedApps.map((app) => [app.id, app])),
    ipasById: new Map(input.ipas.map((ipa) => [ipa.id, ipa])),
    devicesByUdid: new Map(input.devices.map((device) => [device.udid, device])),
    settledJobIds: input.settledJobIds,
  };
  const activeJobs = input.jobs.filter((job) => isInstallJobInFlight(job.status)).sort(sortOperations);
  const terminalJobs = input.jobs.filter((job) => !isInstallJobInFlight(job.status)).sort(sortOperations);
  const operations = activeJobs.map((job) => buildOperation(job, indexes, now));
  const recentOutcomes = terminalJobs
    .slice(0, RECENT_OUTCOME_LIMIT)
    .map((job) => buildOperation(job, indexes, now));
  const actions: DailyOperationsAction[] = [];

  const waitingFor2FA = activeJobs.filter((job) => job.status === 'waiting_2fa');
  if (waitingFor2FA.length > 0) {
    const first = waitingFor2FA[0];
    actions.push({
      id: 'waiting-2fa',
      title: waitingFor2FA.length === 1 ? 'Apple wants a code' : `Apple wants a code for ${waitingFor2FA.length} tasks`,
      detail: 'SideLink cannot go on until you enter it.',
      action: 'Enter the code',
      tone: 'critical',
      target: { kind: 'job', jobId: first.id },
    });
  }

  if (input.portTaken) {
    actions.push({
      id: 'port-taken',
      title: 'Paired iPhones cannot connect',
      detail: `Another program on this computer uses port ${input.portTaken}. Quit that program, then restart SideLink.`,
      action: 'Open Settings',
      tone: 'critical',
      target: { kind: 'settings' },
    });
  }

  const activeAccounts = input.accounts.filter((account) => account.status === 'active');
  // An operation that waits for a code already has its own entry above.
  const waitingAccountIds = new Set(waitingFor2FA.map((job) => job.accountId));
  const signInNeeded = input.accounts.filter((account) => account.status !== 'active' && !waitingAccountIds.has(account.id));
  const signInNeededIds = new Set(signInNeeded.map((account) => account.id));
  if (input.accounts.length === 0) {
    actions.push({
      id: 'signing-unavailable',
      title: 'Sign in with your Apple Account',
      detail: 'SideLink signs apps with your own Apple Account, so it needs one before it can install anything.',
      action: 'Open Apple Account',
      tone: 'critical',
      target: { kind: 'accounts' },
    });
  } else if (signInNeeded.length > 0) {
    const heldUp = input.installedApps.filter((app) => app.status === 'active' && signInNeededIds.has(app.accountId)).length;
    // One sentence for all that wait for the same. Different ones say whom they are about.
    const reasons = [...new Set(signInNeeded.map(whyAccountWaits))];
    const reason = reasons.map((why) => (reasons.length === 1 ? `${why} `
      : `${signInNeeded.filter((account) => whyAccountWaits(account) === why).map((account) => cleanLabel(account.appleId, 'One account')).join(' and ')}: ${why}\n`)).join('');
    actions.push({
      id: activeAccounts.length === 0 ? 'signing-unavailable' : 'signing-attention',
      title: signInNeeded.length === 1 ? 'Sign in to Apple again' : `${signInNeeded.length} Apple Accounts need you to sign in again`,
      detail: reason + (heldUp > 0
        ? `${heldUp} app${heldUp === 1 ? '' : 's'} will not renew until you do.`
        : 'SideLink cannot install apps with it until you do.'),
      action: 'Open Apple Account',
      tone: heldUp > 0 || activeAccounts.length === 0 ? 'critical' : 'warning',
      target: { kind: 'accounts' },
    });
  }

  const onlineDevices = input.devices.filter(isReachable);
  const managedDeviceIds = new Set(input.installedApps.map((app) => app.deviceUdid));
  const isDeviceUnknown = onlineDevices.length === 0 && !!input.couldNotLookForDevices;
  const isDeviceLost = input.devices.every((device) => device.isUncertain) && (input.devices.length > 0 || managedDeviceIds.size > 0);
  const noDevice = isDeviceUnknown ? 'SideLink could not look for devices' : isDeviceLost ? 'SideLink cannot find your devices' : 'No device is connected';
  if (onlineDevices.length === 0) {
    actions.push({
      id: 'device-unavailable',
      title: isDeviceUnknown || isDeviceLost || input.devices.length > 0 ? noDevice : 'Connect your iPhone or iPad',
      detail: isDeviceUnknown ? 'So it cannot tell whether one is connected. Open Devices to see why, and try again there.'
        : 'Unlock your iPhone or iPad, and connect it with a cable or bring it to the same Wi-Fi. Only then can SideLink install and renew apps.',
      action: 'Open Devices',
      tone: activeAccounts.length > 0 ? 'critical' : 'warning',
      target: { kind: 'devices' },
    });
  }

  if (input.ipas.length === 0 && input.installedApps.length === 0) {
    actions.push({
      id: 'library-empty',
      title: 'Add your first app',
      detail: 'Upload an app file (.ipa) in Library, or add a source.',
      action: 'Open Library',
      tone: 'info',
      target: { kind: 'library' },
    });
  }

  // Also an app that is not due. It may not open now, and nobody would hear of that for days.
  const needCertificate = new Set(input.renewals.filter((renewal) => renewal.waitsFor === 'certificate' || asksToReplaceCertificate(renewal.lastError)).map((renewal) => renewal.installedAppId));
  const recentFailures = terminalJobs.filter((job) => {
    const updatedAt = timestamp(job.updatedAt);
    // The entries about signing in and about the certificate already cover these.
    const neededCertificate = needCertificate.has(job.installedAppId ?? '') && asksToReplaceCertificate(job.error);
    const neededSignIn = signInNeededIds.has(job.accountId)
      && (job.currentStep === 'authenticate' || isAboutSignIn(job.error));
    return job.status === 'failed'
      && !neededSignIn
      && !neededCertificate
      // The app lost nothing, and nobody can do anything. What it waits for stands with the apps that are due.
      && !isKeptByOldCertificate(job.error) && !signInPauseEnd(job.error)
      && !input.settledJobIds.has(job.id)
      && updatedAt > 0
      && now.getTime() >= updatedAt
      && now.getTime() - updatedAt <= RECENT_FAILURE_WINDOW_MS;
  });
  if (recentFailures.length > 0) {
    const latestFailure = buildOperation(recentFailures[0], indexes, now);
    actions.push({
      id: 'recent-failures',
      title: recentFailures.length === 1
        ? failedTitle(latestFailure)
        : `${recentFailures.length} tasks failed in the last day`,
      detail: recentFailures.length === 1
        ? `${latestFailure.detail}. Open it to see what to do next.`
        : `The latest is ${latestFailure.appName}. Open it to see what to do next.`,
      action: 'Open it',
      tone: 'warning',
      target: { kind: 'job', jobId: recentFailures[0].id },
    });
  }

  if (input.scheduler.enabled && input.scheduler.lastError) {
    actions.push({
      id: 'scheduler-error',
      title: 'Automatic renewal had a problem',
      detail: 'Settings shows how often SideLink tries again. Logs says what went wrong.',
      action: 'Open Settings',
      tone: 'warning',
      target: { kind: 'settings' },
    });
  }

  const readinessIssues: DailyOperationsReadinessIssue[] = [];
  const addReadiness = (
    condition: boolean,
    issue: DailyOperationsReadinessIssue,
    action: DailyOperationsAction,
  ) => {
    if (!condition) return;
    readinessIssues.push(issue);
    actions.push(action);
  };
  addReadiness(input.readiness.runtimeSetupComplete === false,
    { code: 'runtime_setup', title: 'Setup is not finished', target: { kind: 'settings' } },
    { id: 'runtime-setup', title: 'Setup is not finished', detail: 'Finish it on your computer, so SideLink can renew apps by itself.', action: 'Open Settings', tone: 'critical', target: { kind: 'settings' } });
  addReadiness(input.readiness.appleAuthReady === false,
    { code: 'apple_runtime', title: 'SideLink cannot sign in to Apple', target: { kind: 'settings' } },
    { id: 'apple-runtime', title: 'SideLink cannot sign in to Apple', detail: 'The part of SideLink that signs in to Apple does not work on your computer.', action: 'Open Settings', tone: 'critical', target: { kind: 'settings' } });
  addReadiness(input.readiness.helperIpaExists === false,
    { code: 'helper_missing', title: 'The file of the iPhone app is missing', target: { kind: 'settings' } },
    { id: 'helper-missing', title: 'The file of the iPhone app is missing', detail: 'SideLink cannot put its app on your iPhone without it. Add it in Settings on your computer.', action: 'Open Settings', tone: 'warning', target: { kind: 'settings' } });
  addReadiness(input.readiness.helperIpaExists === true && input.readiness.helperPairingStored === false,
    { code: 'helper_unpaired', title: 'The iPhone app is not paired', target: { kind: 'settings' } },
    { id: 'helper-unpaired', title: 'Pair the iPhone app', detail: 'Then you can see your apps, and start installs and renewals, on your iPhone.', action: 'Pair iPhone', tone: 'warning', target: { kind: 'settings' } });

  if (activeAccounts.length === 0) {
    readinessIssues.push({ code: 'signing_unavailable', title: 'No Apple Account is signed in', target: { kind: 'accounts' } });
  }
  if (onlineDevices.length === 0) {
    readinessIssues.push({ code: 'device_unavailable', title: noDevice, target: { kind: 'devices' } });
  }
  if (waitingFor2FA.length > 0) {
    readinessIssues.push({ code: 'waiting_2fa', title: 'Apple wants a code', target: { kind: 'job', jobId: waitingFor2FA[0].id } });
  }

  // Reversed, so that of two jobs for one app the most pressing one stays.
  const jobsInFlight = new Map(activeJobs
    .filter((job) => job.operation !== 'install' && job.installedAppId)
    .map((job) => [job.installedAppId as string, job] as const)
    .reverse());
  const expiryWindowMs = Math.max(0, input.scheduler.refreshThresholdMs);
  const dueApps = input.installedApps
    .filter((app) => app.status === 'active')
    .flatMap((app): DueApp[] => {
      const expiresAtMs = timestamp(app.expiresAt);
      const certificateEnded = Boolean(app.certificateEndedAt);
      if (expiresAtMs === 0 || (!certificateEnded && expiresAtMs - now.getTime() > expiryWindowMs)) return [];
      return [{
        installedAppId: app.id,
        deviceUdid: app.deviceUdid,
        appName: cleanLabel(app.appName, 'App'),
        deviceName: cleanLabel(indexes.devicesByUdid.get(app.deviceUdid)?.name, UNKNOWN_DEVICE),
        expiresAt: new Date(expiresAtMs).toISOString(),
        daysRemaining: Math.ceil((expiresAtMs - now.getTime()) / DAY_MS),
        expired: expiresAtMs <= now.getTime(),
        certificateEnded,
        recoveryInFlight: jobsInFlight.has(app.id),
        target: { kind: 'installed_app' as const, installedAppId: app.id },
      }];
    })
    .sort((left, right) => Number(right.certificateEnded) - Number(left.certificateEnded) || timestamp(left.expiresAt) - timestamp(right.expiresAt));
  // The number of a device stays on the computer.
  const expiryPressure = dueApps.map(({ deviceUdid: _deviceUdid, ...item }) => item);

  const stopped = input.installedApps.filter((app) => app.status === 'active' && app.renewalRepairRequired);
  const stoppedIds = new Set(stopped.map((app) => app.id));
  // An ended certificate, a stop, a sign-in, a missing certificate and a device that is away on the last day have an entry of their own, and a task that runs has its line.
  const waiting = dueApps.filter((item) => !item.certificateEnded && !item.recoveryInFlight && !stoppedIds.has(item.installedAppId));
  const waitsForDevice = new Set(input.renewals.filter((renewal) => renewal.waitsFor === 'phone').map((renewal) => renewal.installedAppId));
  // With no device connected at all, one entry says that for every app.
  const away = onlineDevices.length === 0 ? [] : waiting.filter((item) => waitsForDevice.has(item.installedAppId) && timestamp(item.expiresAt) - now.getTime() < LAST_DAY_MS);
  const dueIds = new Set(waiting.filter((item) => !away.includes(item)).map((item) => item.installedAppId));
  // The phone lists the apps that are not due beside them.
  const listed = input.installedApps.filter((app) => app.status === 'active').length;
  const dueNextSteps = nextSteps(input.installedApps.filter((app) => dueIds.has(app.id)), listed, jobsInFlight, input.renewals)
    .filter(({ stage }) => !['unlock', 'sign-in', 'certificate', 'next'].includes(stage)).map(({ text }) => text);
  const cutOff = input.installedApps.filter((app) => app.status === 'active' && app.certificateEndedAt && !app.renewalRepairRequired);
  const certificateEnded = buildCertificateEnded(cutOff, jobsInFlight, input.renewals);
  if (certificateEnded) actions.push(certificateEnded);
  const certificateMissing = buildCertificateMissing(input.installedApps.filter((app) => app.status === 'active' && !app.certificateEndedAt && needCertificate.has(app.id)));
  if (certificateMissing) actions.push(certificateMissing);
  for (const need of ['review', 'file', ...INSTALL_AGAIN] as const) {
    const apps = stopped.filter((app) => !jobsInFlight.has(app.id) && (app.mustInstallAgain ?? whatHelps(app)) === need);
    const entry = buildRenewalStop(need, apps, now, expiryWindowMs);
    if (entry) actions.push(entry);
  }

  const deviceAway = buildDeviceAway(away.filter((item) => !item.expired), now);
  if (deviceAway) actions.push(deviceAway);
  const expired = buildExpired(waiting.filter((item) => item.expired && !needCertificate.has(item.installedAppId)), away.filter((item) => item.expired));
  if (expired) actions.push(expired);

  const quotaPressure = Object.values(input.weeklyAppIdUsage ?? {})
    .map((usage) => {
      const ratio = usage.limit > 0 ? usage.used / usage.limit : 0;
      const tone: DailyOperationsPressureTone = ratio >= 1 ? 'critical' : ratio >= 0.8 ? 'warning' : 'healthy';
      return {
        accountId: usage.accountId,
        used: usage.used,
        limit: usage.limit,
        ratio,
        tone,
        target: { kind: 'accounts' as const },
      };
    })
    .sort((left, right) => right.ratio - left.ratio || left.accountId.localeCompare(right.accountId));

  const tonePriority: Record<DailyOperationsTone, number> = { critical: 0, warning: 1, info: 2 };
  const actionPriority: Record<string, number> = {
    'waiting-2fa': 0,
    'certificate-ended': 0,
    'certificate-missing': 0,
    'expired-apps': 1,
    'device-away': 2,
    'runtime-setup': 2,
    'apple-runtime': 3,
    'signing-unavailable': 4,
    'port-taken': 4,
    'device-unavailable': 5,
    'recent-failures': 6,
    'scheduler-error': 7,
    'signing-attention': 9,
    'helper-missing': 10,
    'helper-unpaired': 11,
    'library-empty': 12,
  };
  // Only a sign-in in progress goes ahead of apps that stop renewing for good.
  const place = (item: DailyOperationsAction) => item.id === 'waiting-2fa' ? 0 : CERTIFICATE_STOPS.has(item.id) || RENEWAL_STOPS.has(item.id) ? 1 : 2;
  actions.sort((left, right) => place(left) - place(right)
    || tonePriority[left.tone] - tonePriority[right.tone]
    || (actionPriority[left.id] ?? 100) - (actionPriority[right.id] ?? 100)
    || left.id.localeCompare(right.id));

  const readinessValues = Object.values(input.readiness);
  const readinessKnown = readinessValues.every((value) => value !== null);
  const readinessStatus = readinessIssues.length > 0 ? 'attention' : readinessKnown ? 'ready' : 'checking';
  const pressureCount = expiryPressure.length + quotaPressure.filter((item) => item.tone !== 'healthy').length;

  return {
    schemaVersion: DAILY_OPERATIONS_SCHEMA_VERSION,
    jobCommandPreconditionVersion: DAILY_OPERATIONS_JOB_COMMAND_PRECONDITION_VERSION,
    generatedAt: now.toISOString(),
    ...buildHeadline(actions, operations, pressureCount, readinessKnown),
    actions,
    operations,
    expiryPressure,
    dueNextSteps,
    renewalWindowMs: expiryWindowMs,
    expiryHorizonDays: Math.ceil(expiryWindowMs / DAY_MS),
    quotaPressure,
    quotaAvailability: input.weeklyAppIdUsage === undefined ? 'unknown' : 'available',
    recentOutcomes,
    fleet: {
      accounts: { active: activeAccounts.length, total: input.accounts.length },
      devices: {
        online: onlineDevices.length,
        detected: input.devices.length,
        paired: input.devices.filter((device) => device.paired).length,
        managed: managedDeviceIds.size,
      },
      apps: {
        active: input.installedApps.filter((app) => app.status === 'active').length,
        total: input.installedApps.length,
      },
      library: { total: input.ipas.length },
    },
    readiness: {
      status: readinessStatus,
      issues: readinessIssues,
      helperPairing: input.readiness.helperPairingStored === null
        ? 'unknown'
        : input.readiness.helperPairingStored ? 'paired' : 'unpaired',
    },
  };
}
