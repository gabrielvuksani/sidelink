import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import type { AppContext } from '../context';
import { startInstallPipeline, withDeviceLock } from '../pipeline';
import { CertificateManager, type AppleDeveloperServicesClient } from '../apple';
import { appInstalledAs, inLine } from '../apple/apple-line';
import { certificatesInUse } from '../apple/certificate-manager';
import { Press } from '../apple/press';
import { isCertificateOver } from '../../shared/certificate';
import { whatHelps } from '../../shared/renewal-due';
import { FREE_ACCOUNT_LIMITS } from '../../shared/constants';
import type { Apple2FAChallenge, AppleAccount, AutoRefreshState, InstalledApp, InstallRepairInfo, IpaArtifact } from '../../shared/types';
import { describeVersion, installedVersion, InstallRepairRequiredError, isSameVersion, renewalBlockedError, renewalBlockedMessage, ReviewAlreadyDoneError, savedRecipeOf } from './install-recipe';
import { isInstallJobInFlight } from '../../shared/job-lifecycle';
import { AppError, NotFoundError, ValidationError, describeError, didAppleRefuse, wasNeverAsked, type Apple2FARequiredError } from '../utils/errors';
import { findAppUsing } from '../../shared/app-id-use';
import { notifyInstalledAppsChanged } from './installed-app-events';
import { findReachable } from './reachable-phone';
import { getHelperIpaPath } from '../utils/paths';
import trustedSourcesData from '../data/trusted-sources.json';
import {
  findIdempotentInstallJob,
  findIdempotentOperationJob,
  type InstallPipelineParams,
} from '../utils/idempotency';
import {
  projectHelperAppId,
  projectHelperAppIdUsage,
  projectHelperAppleAccount,
  projectHelperCertificate,
  projectHelperDeviceInventory,
  projectHelperTrustedSource,
} from './helper-rest-projector';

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

export function toSafeAppleAccount(account: SafeAppleAccountInput) {
  return projectHelperAppleAccount(account);
}

export function listSafeAppleAccounts(ctx: AppContext) {
  return ctx.appleAccounts.list().map(toSafeAppleAccount);
}

export function describeCodeRequest(appleId: string, request: Apple2FARequiredError): Apple2FAChallenge {
  return {
    requires2FA: true,
    id: request.id,
    msLeft: request.end.msLeft,
    appleId,
    authType: request.authType,
    trustedPhoneNumbers: request.trustedPhoneNumbers,
    sentTo: request.delivery.sentTo,
    codesSent: request.codesSent,
    problem: request.delivery.problem ? describeError(request.delivery.problem) : null,
  };
}

/**
 * `sync` asks Apple first. The public phone app sends it each time its tab Installed opens, so SideLink
 * signs in again only with `signIn`, which says that somebody pressed "Check with Apple": signing in can
 * send a code. What goes wrong is returned beside the saved list.
 */
export async function syncAndListAppleAppIds(ctx: AppContext, { sync, signIn }: { sync: boolean; signIn: boolean }) {
  const accounts = ctx.appleAccounts.list();
  const failures: unknown[] = [];
  if (sync && accounts.length > 0 && accounts.every((account) => account.status !== 'active')) {
    failures.push(new AppError('APPLE_NOT_SIGNED_IN', 'No Apple Account is signed in.', 422, 'Sign in again on the page Apple Account.'));
  }
  const ask = <T>(accountId: string, work: (client: AppleDeveloperServicesClient) => Promise<T>) => (
    signIn ? ctx.appleAccounts.withDevClient(accountId, work) : ctx.appleAccounts.withSavedSession(accountId, work));
  const data = await Promise.all(accounts.map(async (account) => {
    if (sync && account.status === 'active') {
      try {
        await ask(account.id, (client) => {
          // Only now: the sign-in before this can have brought another team.
          const teamId = ctx.appleAccounts.get(account.id)?.teamId ?? account.teamId;
          return inLine(account.id, teamId, async () => {
            for (const remote of await client.listAppIds(teamId)) {
              // Updates the row SideLink already has. One it did not make has no
              // known original, and does not count toward the week.
              ctx.db.saveAppId({
                id: crypto.randomUUID(),
                accountId: account.id,
                teamId,
                portalAppIdId: remote.appIdId,
                bundleId: remote.identifier,
                name: remote.name,
                originalBundleId: remote.identifier,
                createdAt: new Date().toISOString(),
              });
            }
          });
        });
      } catch (error) {
        failures.push(error);
      }
    }

    const now = ctx.appleAccounts.get(account.id);
    if (!now) return [];
    const apps = ctx.db.listInstalledApps();
    return ctx.db.listAppIds(now.id, now.teamId)
      .map((appId) => projectHelperAppId(appId, now, findAppUsing(appId, apps)?.appName ?? appInstalledAs(appId)));
  }));

  return { appIds: data.flat().sort((a, b) => b.createdAt.localeCompare(a.createdAt)), problem: failures[0] };
}

export function listAppleAppIdUsage(ctx: AppContext) {
  const sevenDaysAgoIso = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  return ctx.appleAccounts.list().map((account) => projectHelperAppIdUsage({
    accountId: account.id,
    appleId: account.appleId,
    teamId: account.teamId,
    active: ctx.db.countActiveAppIds(account.id, account.teamId),
    weeklyCreated: ctx.db.countAppIdsCreatedSince(account.id, account.teamId, sevenDaysAgoIso),
    // Older phone apps cannot read the answer without these two.
    maxActive: FREE_ACCOUNT_LIMITS.maxNewAppIdsPerWeek,
    maxWeekly: FREE_ACCOUNT_LIMITS.maxNewAppIdsPerWeek,
    weeklyLimit: account.accountType === 'free' ? FREE_ACCOUNT_LIMITS.maxNewAppIdsPerWeek : null,
  }));
}

export const APP_ID_NOT_DELETED = 'Apple did not delete this App ID, so it is still here.';

export async function deleteAppleAppId(ctx: AppContext, id: string) {
  const target = ctx.appleAccounts
    .list()
    .flatMap((account) => ctx.db.listAppIds(account.id, account.teamId))
    .find((entry) => entry.id === id);

  if (!target) {
    return false;
  }

  const assertUnused = () => {
    const user = findAppUsing(target, ctx.db.listInstalledApps());
    if (user) throw new AppError('APP_ID_IN_USE', `${user.appName} uses this App ID. Take the app off the device first.`, 409);
    const installing = appInstalledAs(target);
    if (installing) throw new AppError('APP_ID_IN_USE', `SideLink is installing ${installing} with this App ID right now. Delete it when that is done, or cancel that in Activity first.`, 409);
  };
  // Before a sign-in, and once more in its turn: a job can have taken it in between.
  assertUnused();
  await ctx.appleAccounts.withDevClient(target.accountId, (client) => inLine(target.accountId, target.teamId, async () => {
    assertUnused();
    try {
      await client.deleteAppId(target.teamId, target.portalAppIdId);
    } catch (error) {
      if (wasNeverAsked(error)) throw error;
      // Apple may have removed it already. Then there is nothing left to refuse.
      // Without a clear answer an empty list proves nothing.
      const listed = await client.listAppIds(target.teamId);
      if (listed.some((entry) => entry.identifier === target.bundleId) || (listed.length === 0 && !didAppleRefuse(error))) throw error;
    }
    ctx.db.deleteAppId(target.id);
  })).catch((error: unknown) => {
    if (error instanceof AppError && error.code === 'APP_ID_IN_USE') throw error;
    throw Object.assign(new AppError('APP_ID_NOT_DELETED', `${APP_ID_NOT_DELETED} ${describeError(error)}`, 502), { cause: error });
  });
  return true;
}

export function listAppleCertificates(ctx: AppContext) {
  return ctx.appleAccounts.list().flatMap((account) =>
    ctx.db.listCertificateMetadata(account.id).map((certificate) => projectHelperCertificate(certificate, account)),
  );
}

/**
 * Replace on the page Apple Account. What it replaces is fixed before the first try, so a second one never ends what the first one made.
 * `certificateId` is the one the button stands beside. When that has ended, only the one that works could go, so nothing happens.
 */
export async function replaceCertificate(ctx: AppContext, account: Pick<AppleAccount, 'id' | 'teamId'>, certificateId?: string) {
  if (certificateId !== undefined) {
    const certificate = ctx.db.listCertificateMetadata(account.id).find((entry) => entry.id === certificateId);
    if (!certificate || isCertificateOver(certificate)) throw new AppError('CERT_OVER', 'This certificate has already ended. Nothing was changed.', 409);
  }
  const inUse = certificatesInUse(ctx.db, account.id, account.teamId);
  const press = new Press(ctx.db, account.id);
  return ctx.appleAccounts.withDevClient(account.id, (client) => new CertificateManager(ctx.db, client, ctx.logs, undefined, press).rotate(account.id, account.teamId, inUse));
}

export function listTrustedSources() {
  return trustedSourcesData.map(projectHelperTrustedSource);
}

/** Well under the helper's request timeout, so a refused mutation is reported instead of running later. */
const INSTALLED_APP_LOCK_WAIT_MS = 10_000;

async function withInstalledAppLock<T>(ctx: AppContext, id: string, mutate: (app: InstalledApp) => Promise<T>): Promise<T | null> {
  const selected = ctx.db.getInstalledApp(id);
  if (!selected) return null;

  return withDeviceLock(selected.deviceUdid, async () => {
    // A renewal may have completed while this request waited for the device.
    const app = ctx.db.getInstalledApp(id);
    if (!app) return null;
    if (app.deviceUdid !== selected.deviceUdid || app.accountId !== selected.accountId || app.bundleId !== selected.bundleId) {
      throw new ValidationError('This app changed in the meantime. Nothing was done. Look at it again first.');
    }
    return mutate(app);
  }, { waitMs: INSTALLED_APP_LOCK_WAIT_MS });
}

export async function deactivateInstalledApp(ctx: AppContext, id: string) {
  return withInstalledAppLock(ctx, id, async app => {
    if (app.status === 'deactivated') return app;

    await ctx.devices.uninstallApp(app.deviceUdid, app.bundleId);
    ctx.db.updateInstalledAppStatus(app.id, 'deactivated');
    const updated = ctx.db.getInstalledApp(app.id);
    notifyInstalledAppsChanged(ctx.db.listInstalledApps());
    return updated;
  });
}

/** Remove tracking only; physical removal is the explicit deactivation action. */
export async function forgetInstalledApp(ctx: AppContext, id: string): Promise<boolean> {
  const removed = await withInstalledAppLock(ctx, id, async app => {
    ctx.db.deleteInstalledApp(app.id);
    notifyInstalledAppsChanged(ctx.db.listInstalledApps());
    return true;
  });
  return removed === true;
}

/** Existing admin deletion: best-effort uninstall. */
export async function removeInstalledApp(ctx: AppContext, id: string, force: boolean) {
  return withInstalledAppLock(ctx, id, async app => {
    const warnings: string[] = [];
    if (!force) {
      try {
        await ctx.devices.uninstallApp(app.deviceUdid, app.bundleId);
      } catch (error) {
        warnings.push(`The app could not be taken off the device: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    ctx.db.deleteInstalledApp(app.id);
    notifyInstalledAppsChanged(ctx.db.listInstalledApps());
    return { warnings };
  });
}

/** While a phone is away it has the name from when it was registered at Apple. */
export function withDeviceNames(ctx: Pick<AppContext, 'db' | 'devices'>, apps: InstalledApp[]): InstalledApp[] {
  return apps.map((app) => ({
    ...app,
    deviceName: ctx.devices.get(app.deviceUdid)?.name ?? ctx.db.getDeviceRegistration(app.accountId, app.deviceUdid)?.deviceName ?? null,
  }));
}

export async function reactivateInstalledApp(
  ctx: AppContext,
  id: string,
  idempotencyKey?: string | null,
) {
  if (idempotencyKey) {
    const replayed = findIdempotentOperationJob(
      ctx.db,
      idempotencyKey,
      'reactivation',
      id,
    );
    if (replayed) return { kind: 'ok' as const, job: replayed };
  }

  const app = ctx.db.getInstalledApp(id);
  if (!app) {
    return { kind: 'missing' as const };
  }
  if (!app.ipaId) throw renewalBlockedError(app);

  const job = await startInstallPipeline(ctx.pipelineDeps, {
    ipaId: app.ipaId,
    accountId: app.accountId,
    deviceUdid: app.deviceUdid,
    operation: 'reactivation',
    installedAppId: app.id,
    idempotencyKey,
  });

  return { kind: 'ok' as const, job };
}

/** No review helps an app that needs its file, or that only a new install helps. */
const needsMoreThanReview = (app: InstalledApp) => app.renewalRepairRequired && whatHelps(app) !== 'review';

export async function getInstallRepairInfo(ctx: AppContext, id: string): Promise<InstallRepairInfo> {
  const app = ctx.db.getInstalledApp(id);
  if (!app) throw new NotFoundError('app');
  const info: InstallRepairInfo = {
    installedAppId: app.id, appName: app.appName, bundleId: app.bundleId,
    deviceUdid: app.deviceUdid, deviceName: ctx.devices.get(app.deviceUdid)?.name ?? null,
    accountId: app.accountId, accountAppleId: ctx.appleAccounts.get(app.accountId)?.appleId ?? null,
    installedVersion: installedVersion(app),
    repairRequired: true, olderVersion: !savedRecipeOf(app), unavailableReason: null, artifact: null,
  };
  const withoutReview = (now: InstalledApp) => ({ ...info, unavailableReason: renewalBlockedMessage(now) });
  if (needsMoreThanReview(app)) return withoutReview(app);
  const installed = describeVersion(installedVersion(app));
  const isSameApp = (ipa: IpaArtifact) => isSameVersion(app, ipa);
  // Without a saved hash only the owner can tell whether a later upload is the same file.
  const ipa = app.ipaId ? ctx.ipas.get(app.ipaId) : ctx.ipas.list().find(isSameApp);
  if (!ipa) {
    info.unavailableReason = `SideLink no longer has the file this app was installed from. Upload ${installed} of ${app.appName} again, then come back here.`;
    return info;
  }
  if (!isSameApp(ipa)) {
    info.unavailableReason = `The saved file is ${describeVersion({ version: ipa.bundleShortVersion, build: ipa.bundleVersion })}. This app was installed from ${installed}.`;
    return info;
  }
  let sha256: string;
  try {
    sha256 = await ctx.ipas.checkFileOf(app, ipa);
  } catch {
    info.unavailableReason = `SideLink cannot read the file this app was installed from. Delete it in Library, upload ${installed} again, then come back here.`;
    return info;
  }
  // Reading the file takes a while, and it can have shown that it is another one now.
  const now = ctx.db.getInstalledApp(id);
  if (!now) throw new NotFoundError('app');
  if (whatHelps(now) !== whatHelps(app)) notifyInstalledAppsChanged(ctx.db.listInstalledApps());
  if (needsMoreThanReview(now)) return withoutReview(now);
  if (now.ipaId !== app.ipaId) return getInstallRepairInfo(ctx, id);
  const savedSha256 = savedRecipeOf(now)?.artifact.sha256;
  info.repairRequired = Boolean(now.renewalRepairRequired);
  info.artifact = { id: ipa.id, name: ipa.bundleName, bundleId: ipa.bundleId, version: ipa.bundleShortVersion, build: ipa.bundleVersion,
    sha256, extensions: ipa.extensions.map(({ bundleId, name }) => ({ bundleId, name })),
    replacesDeletedFile: now.ipaId === null, hasChanged: savedSha256 !== undefined && savedSha256 !== sha256 };
  return info;
}

export async function repairInstalledApp(ctx: AppContext, id: string, input: unknown, idempotencyKey?: string | null) {
  const body = input as { includeExtensions?: unknown; artifactSha256?: unknown } | null;
  if (!body || typeof body.includeExtensions !== 'boolean' || typeof body.artifactSha256 !== 'string'
    || !/^[a-f0-9]{64}$/.test(body.artifactSha256)) {
    throw new ValidationError('Confirm the file and whether to include extensions.');
  }
  const findFirstAnswer = () => {
    const first = idempotencyKey ? findIdempotentOperationJob(ctx.db, idempotencyKey, 'repair', id) : null;
    if (first && (first.includeExtensions !== body.includeExtensions || first.repairArtifactSha256 !== body.artifactSha256)) {
      throw new InstallRepairRequiredError('This review was already sent with other choices. Reload the page.');
    }
    return first;
  };
  const earlier = findFirstAnswer();
  if (earlier) return earlier;
  const info = await getInstallRepairInfo(ctx, id);
  // Reading the file takes a while. The same request may have started the job meanwhile.
  const meanwhile = findFirstAnswer();
  if (meanwhile) return meanwhile;
  if (!info.artifact || info.unavailableReason) throw new InstallRepairRequiredError(info.unavailableReason ?? undefined);
  if (info.artifact.sha256 !== body.artifactSha256) throw new InstallRepairRequiredError('The file changed after you opened this. Close it and review the app again.');
  const app = ctx.db.getInstalledApp(id);
  if (!app) throw new NotFoundError('app');
  const underWay = ctx.db.listJobs({ deviceUdid: app.deviceUdid }, -1)
    .some((job) => job.operation === 'repair' && job.installedAppId === id && isInstallJobInFlight(job.status));
  if (!info.repairRequired || underWay) throw new ReviewAlreadyDoneError();
  const account = ctx.appleAccounts.get(app.accountId);
  const mapping = account ? ctx.db.getBundleIdMapping(app.accountId, account.teamId, app.deviceUdid, app.originalBundleId) : null;
  return startInstallPipeline(ctx.pipelineDeps, {
    accountId: app.accountId, ipaId: info.artifact.id, deviceUdid: app.deviceUdid,
    operation: 'repair', installedAppId: id, includeExtensions: body.includeExtensions,
    bundleIdStrategy: mapping?.strategy === 'randomized' ? 'randomized' : 'deterministic',
    customDisplayName: app.appName, repairArtifactSha256: body.artifactSha256, idempotencyKey,
  });
}

export async function startValidatedInstall(
  ctx: AppContext,
  params: {
    ipaId: string;
    accountId: string;
    deviceUdid: string;
    includeExtensions?: boolean;
    bundleIdStrategy?: 'deterministic' | 'randomized';
    customDisplayName?: string;
    idempotencyKey?: string | null;
  },
) {
  const pipelineParams: InstallPipelineParams = {
    ipaId: params.ipaId,
    accountId: params.accountId,
    deviceUdid: params.deviceUdid,
    includeExtensions: params.includeExtensions,
    bundleIdStrategy: params.bundleIdStrategy,
    customDisplayName: params.customDisplayName,
    operation: 'install',
    idempotencyKey: params.idempotencyKey,
  };
  if (params.idempotencyKey) {
    const replayed = findIdempotentInstallJob(ctx.db, pipelineParams, params.idempotencyKey);
    if (replayed) return { kind: 'ok' as const, job: replayed };
  }

  const ipa = ctx.db.getIpa(params.ipaId);
  if (!ipa) {
    return { kind: 'missing-ipa' as const };
  }

  const account = ctx.appleAccounts.get(params.accountId);
  if (!account) {
    return { kind: 'missing-account' as const };
  }
  if (account.status !== 'active') {
    return { kind: 'inactive-account' as const };
  }

  const device = ctx.devices.get(params.deviceUdid);
  if (!device) {
    return { kind: 'missing-device' as const };
  }
  await findReachable(ctx.devices, device.udid);

  const job = await startInstallPipeline(ctx.pipelineDeps, pipelineParams);

  return { kind: 'ok' as const, job, ipa, account, device };
}

/** Every active app, or only those that are due. Both use the scheduler's waiting line. */
export async function triggerRefreshAllActiveApps(ctx: Pick<AppContext, 'db' | 'scheduler'>, options: { onlyDue?: boolean } = {}) {
  const due = new Set(ctx.scheduler.getAutoRefreshStates().filter((state) => state.isDue).map((state) => state.installedAppId));
  const active = ctx.db.listInstalledAppsByStatus('active').filter((app) => !options.onlyDue || due.has(app.id));
  const apps = active.filter((app) => !app.renewalRepairRequired);
  const needsReview = active.length - apps.length;
  const results = await Promise.allSettled(apps.map((app) => ctx.scheduler.triggerRefreshOrWait(app.id)));
  const started = results.flatMap((result) => result.status === 'fulfilled' ? [result.value] : []);
  const receipts = started.filter((entry) => entry !== 'waiting');
  const errors = results.flatMap((result, index) => result.status === 'rejected'
    ? [`${apps[index].appName || apps[index].originalBundleId}: ${String(result.reason)}`]
    : []);

  return {
    // An app that waits for a free place starts by itself, so it counts as queued.
    triggered: started.filter((entry) => entry === 'waiting' || entry.disposition === 'accepted').length,
    alreadyRunning: receipts.filter((receipt) => receipt.disposition === 'already_running').length,
    // Older phone apps only show this total.
    skipped: errors.length + needsReview,
    needsReview,
    errors,
    receipts,
  };
}

export async function listDeviceAppInventory(ctx: AppContext, udid: string) {
  const device = ctx.devices.get(udid);
  if (!device) {
    return null;
  }

  const managed = ctx.db.listInstalledAppsForDevice(device.udid);
  const installedBundleIds = await ctx.devices.listInstalledApps(device.udid);
  const managedIds = new Set(managed.map((app) => app.bundleId));
  const unmanaged = installedBundleIds
    .filter((bundleId) => !managedIds.has(bundleId))
    .map((bundleId) => ({ bundleId, name: bundleId }));

  return projectHelperDeviceInventory({ managed, unmanaged });
}

// ── Helper-route shared utilities ────────────────────────────────────

export function getHealth({ expiresAt, certificateEndedAt }: Pick<InstalledApp, 'expiresAt' | 'certificateEndedAt'>): string {
  const ms = new Date(expiresAt).getTime() - Date.now();
  const days = ms / (1000 * 60 * 60 * 24);
  if (days <= 0) return 'expired';
  // Nobody knows the end either when it cannot be read.
  if (certificateEndedAt || !(days > 2)) return 'critical';
  if (days <= 4) return 'warning';
  return 'healthy';
}

export function serializeHelperDevice(device: ReturnType<AppContext['devices']['list']>[number]) {
  return {
    id: device.udid,
    name: device.name,
    connection: device.connection,
    transport: device.transport,
    networkName: null,
    iosVersion: device.iosVersion,
    productType: device.productType,
    model: device.model,
  };
}

export function serializeHelperInstall(app: InstalledApp, autoRefreshState?: AutoRefreshState) {
  return {
    id: app.id,
    deviceId: app.deviceUdid,
    kind: 'primary',
    label: app.appName || app.originalBundleId,
    bundleId: app.bundleId,
    health: getHealth(app),
    expiresAt: app.expiresAt,
    refreshCount: app.refreshCount ?? 0,
    autoRefresh: {
      nextAttemptAt: '',
      retryCount: 0,
      lastFailureReason: autoRefreshState?.lastError
        ? 'The last renewal did not work.'
        : null,
      lastSuccessAt: autoRefreshState?.lastRefreshAt ?? app.lastRefreshAt ?? null,
    },
  };
}

export async function getHelperStatusPayload(ctx: AppContext, deviceId?: string) {
  const schedulerState = ctx.scheduler.getSnapshot();
  const autoRefreshStates = ctx.scheduler.getAutoRefreshStates();
  const autoRefreshByInstallId = new Map(autoRefreshStates.map((state) => [state.installedAppId, state]));

  const allInstalls = deviceId
    ? ctx.db.listInstalledAppsForDevice(deviceId)
    : ctx.db.listInstalledApps();

  const installs = allInstalls.map((app) => serializeHelperInstall(app, autoRefreshByInstallId.get(app.id)));

  const devices = ctx.devices.list().map(serializeHelperDevice);
  let helperIpaAvailable = false;
  try {
    await fs.access(getHelperIpaPath());
    helperIpaAvailable = true;
  } catch {
    helperIpaAvailable = false;
  }

  return {
    ok: true,
    now: new Date().toISOString(),
    // Every phone app expects this field. There is only one mode.
    mode: 'live',
    scheduler: {
      running: schedulerState.running,
      simulatedNow: new Date().toISOString(),
      autoRefreshThresholdHours: Math.max(1, Math.round(schedulerState.refreshThresholdMs / (60 * 60 * 1000))),
    },
    installs,
    devices,
    helperArtifact: {
      available: helperIpaAvailable,
      message: helperIpaAvailable ? null : 'The file of the iPhone app is missing on your computer.',
    },
  };
}

export function getHelperConfigPayload(ctx: AppContext) {
  const scheduler = ctx.scheduler.getSnapshot();
  const sevenDaysAgoIso = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const weeklyAppIdsUsedByAccount = Object.fromEntries(
    ctx.appleAccounts
      .list()
      .filter((account) => account.accountType === 'free')
      .map((account, index) => [
        `account-${index + 1}`,
        ctx.db.countAppIdsCreatedSince(account.id, account.teamId, sevenDaysAgoIso),
      ]),
  );
  const sourceFeeds = ctx.sources.list().map((source) => ({
    id: source.id,
    name: source.name,
    url: source.url,
    enabled: source.enabled,
  }));

  return {
    ok: true,
    data: {
      serverName: process.env.SIDELINK_SERVER_NAME ?? 'SideLink',
      serverVersion: process.env.SIDELINK_APP_VERSION ?? process.env.npm_package_version ?? '1.0.0',
      schedulerEnabled: scheduler.enabled,
      schedulerCheckIntervalMs: scheduler.checkIntervalMs,
      capabilities: {
        pairingCode: true,
        sourceImport: true,
        installEvents: true,
        inline2FA: true,
      },
      freeAccountLimits: {
        maxActiveApps: FREE_ACCOUNT_LIMITS.maxAppsPerDevice,
        maxNewAppIdsPerWeek: FREE_ACCOUNT_LIMITS.maxNewAppIdsPerWeek,
        // How long an app lasts. Older phone apps cannot read the answer without this name.
        certValidityDays: FREE_ACCOUNT_LIMITS.profileExpiryDays,
      },
      freeAccountUsage: {
        activeSlotsUsed: ctx.db.countInstalledAppsByStatus('active'),
        weeklyAppIdsUsedByAccount,
      },
      sourceFeeds,
    },
  };
}
