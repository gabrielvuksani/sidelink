import fs from 'node:fs';
import type { AppContext } from '../context';
import { FREE_ACCOUNT_LIMITS } from '../../shared/constants';
import type { DailyOperationsSnapshot } from '../../shared/daily-operations';
import { getHelperPairingState } from './helper-pairing-service';
import { listOperationalJobs } from '../utils/dashboard-jobs';
import { getHelperIpaPath } from '../utils/paths';
import { isJobSettled } from './settled-failure';
import {
  projectDailyOperations,
  type DailyOperationsProjectionInput,
} from './daily-operations-projector';

/**
 * Collect raw host state once, narrow it to the projectors allowlist, then let
 * the pure projector own all operator-facing policy.
 */
export async function readDailyOperationsSnapshot(
  ctx: AppContext,
  now = new Date(),
): Promise<DailyOperationsSnapshot> {
  const accounts = ctx.appleAccounts.list();
  const pairing = getHelperPairingState(ctx);
  const since = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1_000).toISOString();
  const weeklyAppIdUsage = Object.fromEntries(
    accounts
      // Apple tells how many a free account may make. For the others nobody knows.
      .filter((account) => account.accountType === 'free')
      .map((account) => [account.id, {
        accountId: account.id,
        teamId: account.teamId,
        used: ctx.db.countAppIdsCreatedSince(account.id, account.teamId, since),
        limit: FREE_ACCOUNT_LIMITS.maxNewAppIdsPerWeek,
        windowDays: 7,
      }]),
  );

  const jobs = listOperationalJobs(ctx.db);
  const installedApps = ctx.db.listInstalledApps();
  const appOf = (id: string | null) => installedApps.find((app) => app.id === id) ?? null;
  const input: DailyOperationsProjectionInput = {
    accounts: accounts.map((account) => ({
      id: account.id,
      teamName: account.teamName,
      accountType: account.accountType,
      status: account.status,
      statusReason: account.statusReason,
      signInPausedUntil: account.signInPausedUntil,
      appleId: account.appleId,
    })),
    devices: ctx.devices.list().map((device) => ({
      udid: device.udid,
      name: device.name,
      connection: device.connection,
      paired: device.paired,
      isUncertain: device.isUncertain,
    })),
    couldNotLookForDevices: ctx.devices.problem !== null,
    ipas: ctx.db.listIpaMetadata(),
    jobs,
    settledJobIds: new Set(jobs.filter((job) => isJobSettled(ctx.db, job, appOf(job.installedAppId))).map((job) => job.id)),
    installedApps,
    scheduler: ctx.scheduler.getSnapshot(),
    renewals: ctx.scheduler.getAutoRefreshStates(),
    weeklyAppIdUsage,
    portTaken: ctx.portTaken,
    readiness: {
      runtimeSetupComplete: ctx.auth.isSetupComplete(),
      // Full Apple-runtime diagnosis launches helper subprocesses and belongs
      // to the explicit diagnostics route. A daily snapshot must stay cheap;
      // preserve this capability as unknown instead of guessing healthy.
      appleAuthReady: null,
      helperIpaExists: fs.existsSync(getHelperIpaPath()),
      helperPairingStored: pairing.paired,
    },
  };

  return projectDailyOperations(input, now);
}
