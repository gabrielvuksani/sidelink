// ─── Install Routes ──────────────────────────────────────────────────
// POST /api/install         — start install pipeline
// GET  /api/install/jobs    — list jobs
// GET  /api/install/jobs/:id — get job status
// GET  /api/install/apps    — list installed apps
// DELETE /api/install/apps/:id — remove installed app record

import { Router } from 'express';
import { readIdempotencyKey } from '../utils/idempotency';
import type { AppContext } from '../context';
import { getJob, listJobs, submitJobTwoFA, cancelJob } from '../pipeline';
import { appleAuthRateLimit } from '../utils/security';
import { validators } from '../utils/validators';
import { deactivateInstalledApp, removeInstalledApp, reactivateInstalledApp, startValidatedInstall, getInstallRepairInfo, repairInstalledApp, withDeviceNames } from '../services/shared-backend';
import { listOperationalJobs } from '../utils/dashboard-jobs';
import { withSettled } from '../services/settled-failure';
import { JOB_VERSION_MISMATCH, matchesExpectedJobVersion } from '../utils/job-version';
import { compareAppVersions, offeredVersion } from '../../shared/app-version';

export function installRoutes(ctx: AppContext): Router {
  const router = Router();

  // Start install
  router.post('/', validators.startInstall, async (req, res, next) => {
    try {
      const { accountId, ipaId, deviceUdid, includeExtensions, bundleIdStrategy, customDisplayName } = req.body;
      const result = await startValidatedInstall(ctx, {
        idempotencyKey: readIdempotencyKey(req.headers),
        accountId,
        ipaId,
        deviceUdid,
        includeExtensions: !!includeExtensions,
        bundleIdStrategy: bundleIdStrategy === 'deterministic' ? 'deterministic' : 'randomized',
        customDisplayName: typeof customDisplayName === 'string' && customDisplayName.trim() ? customDisplayName.trim() : undefined,
      });

      if (result.kind === 'missing-ipa') {
        return res.status(404).json({ ok: false, error: 'The app file is gone. Upload it again.' });
      }
      if (result.kind === 'missing-account') {
        return res.status(404).json({ ok: false, error: 'This Apple Account is no longer in SideLink' });
      }
      if (result.kind === 'inactive-account') {
        return res.status(400).json({ ok: false, error: 'Sign in to this Apple Account first' });
      }
      if (result.kind === 'missing-device') {
        return res.status(404).json({ ok: false, error: 'SideLink does not see this device now' });
      }

      res.status(202).json({ ok: true, data: result.job });
    } catch (err) {
      next(err);
    }
  });

  // How many new App IDs an install would need. It starts nothing and asks Apple nothing.
  router.get('/new-app-ids', (req, res) => {
    const account = ctx.appleAccounts.get(String(req.query.accountId));
    const ipa = ctx.ipas.get(String(req.query.ipaId));
    const deviceUdids = [req.query.deviceUdid ?? []].flat().map(String);
    if (!account) return res.status(404).json({ ok: false, error: 'This Apple Account is no longer in SideLink' });
    if (!ipa) return res.status(404).json({ ok: false, error: 'The app file is gone. Upload it again.' });
    const extensions = req.query.includeExtensions === 'true' ? (ipa.extensions ?? []).map((extension) => extension.bundleId) : [];
    const strategy = req.query.bundleIdStrategy === 'deterministic' ? 'deterministic' : 'randomized';
    res.json({ ok: true, data: { newAppIds: ctx.provisioning.countNewAppIds(account, deviceUdids, ipa.bundleId, extensions, strategy) } });
  });

  // List jobs
  router.get('/jobs', (req, res) => {
    const filters: { accountId?: string; deviceUdid?: string; status?: string } = {};
    if (req.query.accountId) filters.accountId = req.query.accountId as string;
    if (req.query.deviceUdid) filters.deviceUdid = req.query.deviceUdid as string;
    if (req.query.status) filters.status = req.query.status as string;
    const jobs = Object.keys(filters).length === 0
      ? listOperationalJobs(ctx.db)
      : listJobs(ctx.db, filters);
    res.json({ ok: true, data: jobs.map((job) => withSettled(ctx.db, job)) });
  });

  // Get job
  router.get('/jobs/:id', (req, res) => {
    const job = getJob(ctx.db, req.params.id);
    if (!job) return res.status(404).json({ ok: false, error: 'This task is no longer in SideLink' });
    res.json({ ok: true, data: withSettled(ctx.db, job) });
  });

  // Get verbose job logs
  router.get('/jobs/:id/logs', (req, res) => {
    const job = getJob(ctx.db, req.params.id);
    if (!job) return res.status(404).json({ ok: false, error: 'This task is no longer in SideLink' });
    res.json({ ok: true, data: ctx.db.listJobLogs(job.id) });
  });

  // Cancel a running or queued job
  router.post('/jobs/:id/cancel', validators.jobCommand, (req, res) => {
    const job = getJob(ctx.db, req.params.id);
    if (!job) return res.status(404).json({ ok: false, code: 'JOB_NOT_FOUND', error: 'This task is no longer in SideLink' });
    if (!matchesExpectedJobVersion(job, req.body)) {
      return res.status(409).json({
        ok: false,
        code: JOB_VERSION_MISMATCH,
        error: 'This changed in the meantime, so nothing was done. Refresh and try again.',
      });
    }
    const cancelled = cancelJob(ctx.db, req.params.id);
    if (!cancelled) {
      return res.status(409).json({
        ok: false,
        code: 'JOB_NOT_COMMANDABLE',
        error: 'It is too late to cancel this. An install the device has started runs to its end.',
      });
    }
    res.json({ ok: true });
  });

  // Submit 2FA code for a waiting job
  router.post('/jobs/:id/2fa', appleAuthRateLimit, validators.jobTwoFA, (req, res) => {
    const { code, requestId, expectedRevision, expectedUpdatedAt } = req.body;
    const job = getJob(ctx.db, req.params.id);
    if (!job) return res.status(404).json({ ok: false, code: 'JOB_NOT_FOUND', error: 'This task is no longer in SideLink' });
    if (!matchesExpectedJobVersion(job, { expectedRevision, expectedUpdatedAt })) {
      return res.status(409).json({
        ok: false,
        code: JOB_VERSION_MISMATCH,
        error: 'This changed in the meantime, so nothing was done. Refresh and try again.',
      });
    }
    if (job.status !== 'waiting_2fa') {
      return res.status(409).json({ ok: false, code: 'JOB_NOT_COMMANDABLE', error: 'This task does not wait for a code' });
    }
    const delivered = submitJobTwoFA(req.params.id, code.trim(), requestId);
    if (!delivered) {
      return res.status(409).json({ ok: false, code: 'JOB_NOT_COMMANDABLE', error: 'This task no longer waits for a code' });
    }
    res.json({ ok: true });
  });

  // Check for available updates from sources. Only a version that is newer than
  // the installed one is offered.
  router.get('/apps/updates', (_req, res) => {
    const installed = ctx.db.listInstalledApps();
    const sources = ctx.sources.combined();

    const updates = installed
      .filter((app) => app.status === 'active')
      .map((app) => {
        const sourceApp = sources.apps.find((s) => s.bundleIdentifier === app.originalBundleId);
        if (!sourceApp) return null;
        const { version: sourceVersion, downloadURL } = offeredVersion(sourceApp);
        if (!sourceVersion || !app.installedVersion) return null;
        const { version, build } = app.installedVersion;

        // A build number is never compared with a version. When only the build is
        // known, the page says what the source has, unless that is the same build.
        if (version === null ? sourceApp.versions?.[0]?.buildVersion === build : compareAppVersions(sourceVersion, version) <= 0) return null;
        return {
          installedAppId: app.id,
          appName: app.appName,
          bundleId: app.originalBundleId,
          installedVersion: version,
          installedBuild: build,
          availableVersion: sourceVersion,
          downloadURL,
        };
      })
      .filter(Boolean);

    res.json({ ok: true, data: updates });
  });

  // List installed apps
  router.get('/apps', (req, res) => {
    const deviceUdid = req.query.deviceUdid as string | undefined;
    const apps = deviceUdid
      ? ctx.db.listInstalledAppsForDevice(deviceUdid)
      : ctx.db.listInstalledApps();
    res.json({ ok: true, data: withDeviceNames(ctx, apps) });
  });

  // Tracking-only callers must set force=1 to skip the physical uninstall.
  router.delete('/apps/:id', async (req, res, next) => {
    try {
      const result = await removeInstalledApp(ctx, req.params.id, req.query.force === '1' || req.query.force === 'true');
      if (!result) {
        return res.status(404).json({ ok: false, error: 'This app is no longer in Apps' });
      }
      res.json({ ok: true, data: result.warnings.length ? result : null });
    } catch (err) {
      next(err);
    }
  });

  router.post('/apps/:id/deactivate', async (req, res, next) => {
    try {
      const app = await deactivateInstalledApp(ctx, req.params.id);
      if (!app) {
        return res.status(404).json({ ok: false, error: 'This app is no longer in Apps' });
      }
      res.json({ ok: true, data: app });
    } catch (err) {
      next(err);
    }
  });

  router.get('/apps/:id/repair', async (req, res, next) => {
    try { res.json({ ok: true, data: await getInstallRepairInfo(ctx, req.params.id) }); }
    catch (error) { next(error); }
  });

  router.post('/apps/:id/repair', async (req, res, next) => {
    try {
      const job = await repairInstalledApp(ctx, req.params.id, req.body, readIdempotencyKey(req.headers));
      res.status(202).json({ ok: true, data: job });
    } catch (error) { next(error); }
  });

  router.post('/apps/:id/reactivate', async (req, res, next) => {
    try {
      const result = await reactivateInstalledApp(ctx, req.params.id, readIdempotencyKey(req.headers));
      if (result.kind === 'missing') {
        return res.status(404).json({ ok: false, error: 'This app is no longer in Apps' });
      }
      res.status(202).json({ ok: true, data: result.job });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
