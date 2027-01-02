// ─── Helper Routes ───────────────────────────────────────────────────
// Endpoints consumed by the iOS SidelinkHelper companion app.
// Authentication is via the x-sidelink-helper-token header.
//
// GET  /api/helper/status   — overview for the helper's dashboard
// POST /api/helper/refresh  — trigger a re-sign for an installed app
// GET  /api/helper/doctor   — diagnostic info about helper prerequisites

import { Router, type NextFunction, type RequestHandler, type Response } from 'express';
import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs/promises';
import multer from 'multer';
import type { AppContext } from '../context';
import {
  getHelperPairingState,
  getVerifiedHelperTokenDigest,
  isCurrentHelperTokenDigest,
  onHelperTokenRotation,
} from '../services/helper-pairing-service';
import { onPipelineJobLog, onPipelineUpdate, submitJobTwoFA, cancelJob } from '../pipeline';
import { describeAccountRemoval } from '../../shared/account-removal';
import { UI_LIMITS } from '../../shared/constants';
import { AppError, Apple2FARequiredError } from '../utils/errors';
import { validators } from '../utils/validators';
import {
  deactivateInstalledApp,
  forgetInstalledApp,
  deleteAppleAppId,
  getHelperConfigPayload,
  getHelperStatusPayload,
  listSafeAppleAccounts,
  listAppleAppIdUsage,
  listAppleCertificates,
  listDeviceAppInventory,
  listTrustedSources,
  APP_ID_NOT_DELETED,
  reactivateInstalledApp,
  withDeviceNames,
  getInstallRepairInfo,
  repairInstalledApp,
  serializeHelperDevice,
  syncAndListAppleAppIds,
  startValidatedInstall,
  toSafeAppleAccount,
  triggerRefreshAllActiveApps,
} from '../services/shared-backend';
import { notifyInstalledAppsChanged, onInstalledAppsChanged } from '../services/installed-app-events';
import { downloadToFileWithLimit } from '../utils/fetch';
import { isLocalNetworkHost } from '../utils/network';
import { readIdempotencyKey } from '../utils/idempotency';
import { activeSSEResponses } from './system';
import { listOperationalJobs } from '../utils/dashboard-jobs';
import { JOB_VERSION_MISMATCH, matchesExpectedJobVersion } from '../utils/job-version';
import { readDailyOperationsSnapshot } from '../services/daily-operations-service';
import {
  createConcurrentConnectionLimiter,
  HELPER_RATE_LIMITS,
  createHelperAppleRateLimit,
} from '../utils/security';
import { sendBoundedRequestRejection, withBoundedParserDrain } from '../utils/request-body';
import { createLimitAwareDiskStorage } from '../utils/multipart-storage';
import { allowUpload } from '../utils/web-server';
import { appIdProblemText, projectHelperError } from '../services/helper-error-projector';
import {
  projectHelperJob,
  projectHelperJobLog,
  projectHelperJobs,
  projectHelperJobUpdate,
} from '../services/helper-job-projector';
import {
  HELPER_SSE_CHANNEL,
  projectHelperAuthorityRevokedSignal,
  projectHelperInvalidationSignal,
  projectHelperReadySignal,
  type HelperSSEEventType,
  type HelperSSEPayloadMap,
} from '../services/helper-sse-projector';
import {
  projectHelperApple2FAChallenge,
  projectHelperAutoRefreshStates,
  projectHelperInstalledApp,
  projectHelperInstalledApps,
  projectHelperIpa,
  projectHelperIpas,
  projectHelperLogs,
  projectHelperRefreshReceipt,
  projectHelperWaitingRenewal,
} from '../services/helper-rest-projector';
import { projectHelperSource, projectHelperSources } from '../services/helper-source-projector';

export const HELPER_MULTIPART_LIMITS = Object.freeze({
  fieldNameSize: 100,
  fieldSize: 16 * 1024,
  fields: 0,
  fileSize: UI_LIMITS.maxIpaFileSizeBytes,
  files: 1,
  // Busboy 1.6 hardcodes the effective multipart header ceiling at 2,000.
  headerPairs: 2000,
  parts: 2,
});

export const HELPER_MULTIPART_MAX_DECLARED_BYTES =
  HELPER_MULTIPART_LIMITS.fileSize
  + HELPER_MULTIPART_LIMITS.fields * HELPER_MULTIPART_LIMITS.fieldSize
  + HELPER_MULTIPART_LIMITS.parts * 16 * 1024
  + 16 * 1024;

export function helperTokenAuth(
  ctx: AppContext,
  invalidTokenRateLimit?: RequestHandler,
): RequestHandler {
  return (req, res, next) => {
    const tokenHeader = req.headers['x-sidelink-helper-token'];
    const token = typeof tokenHeader === 'string' ? tokenHeader : undefined;
    const tokenDigest = getVerifiedHelperTokenDigest(ctx, token);
    if (!tokenDigest) {
      const reject = () => {
        void sendBoundedRequestRejection(req, res, 401, {
          ok: false,
          error: 'Pair again with your computer.',
        });
      };
      return invalidTokenRateLimit
        ? invalidTokenRateLimit(req, res, reject)
        : reject();
    }
    res.locals.helperTokenDigest = tokenDigest;
    next();
  };
}

export function helperRoutes(ctx: AppContext): Router {
  const router = Router();
  const helperSSEConnections = createConcurrentConnectionLimiter(
    HELPER_RATE_LIMITS.sseConnectionsPerToken,
  );
  const upload = multer({
    storage: createLimitAwareDiskStorage(ctx.uploadDir),
    limits: HELPER_MULTIPART_LIMITS,
    fileFilter: (_req, file, cb) => {
      if (path.extname(file.originalname).toLowerCase() === '.ipa') {
        cb(null, true);
      } else {
        cb(new Error('Only .ipa files are accepted'));
      }
    },
  });
  const parseIpaUpload = withBoundedParserDrain(upload.single('ipa'));
  const enforceMultipartDeclaredLimit: RequestHandler = (req, res, next) => {
    const rawLength = req.headers['content-length'];
    if (typeof rawLength !== 'string' || !/^\d+$/.test(rawLength)) return next();
    const length = Number(rawLength);
    if (Number.isSafeInteger(length) && length <= HELPER_MULTIPART_MAX_DECLARED_BYTES) return next();
    void sendBoundedRequestRejection(req, res, 413, {
      ok: false,
      code: 'PAYLOAD_TOO_LARGE',
      error: 'This is too large to send.',
    });
  };

  // ── GET /status ─────────────────────────────────────────────────
  router.get('/today', async (_req, res, next) => {
    try {
      res.json({ ok: true, data: await readDailyOperationsSnapshot(ctx) });
    } catch (error) {
      next(error);
    }
  });

  router.get('/status', async (req, res) => {
    const deviceId = req.query.deviceId as string | undefined;
    res.json(await getHelperStatusPayload(ctx, deviceId));
  });

  router.get('/config', (_req, res) => {
    res.json(getHelperConfigPayload(ctx));
  });

  router.get('/sources', (_req, res) => {
    res.json({ ok: true, data: projectHelperSources(ctx.sources.listWithManifest()) });
  });

  router.post('/sources', async (req, res, next) => {
    const url = String(req.body?.url ?? '').trim();
    if (!url) {
      return res.status(400).json({ ok: false, error: 'Enter an address' });
    }

    try {
      const source = await ctx.sources.add(url);
      res.status(201).json({ ok: true, data: projectHelperSource(source) });
    } catch (error) {
      next(error);
    }
  });

  router.post('/sources/:id/refresh', async (req, res, next) => {
    try {
      const source = await ctx.sources.refresh(req.params.id);
      res.json({ ok: true, data: projectHelperSource(source) });
    } catch (error) {
      next(error);
    }
  });

  router.delete('/sources/:id', (req, res, next) => {
    try {
      ctx.sources.remove(req.params.id);
      res.json({ ok: true });
    } catch (error) {
      next(error);
    }
  });

  router.get('/auto-refresh-states', (_req, res) => {
    res.json({ ok: true, data: projectHelperAutoRefreshStates(ctx.scheduler.getAutoRefreshStates(), ctx.scheduler.getSnapshot().enabled) });
  });

  // The computer saves the one setting. It counts for the computer and every paired phone.
  router.post('/automatic-renewal', validators.automaticRenewal, (req, res) => {
    const { enabled } = ctx.scheduler.updateConfig({ enabled: req.body.enabled });
    res.json({ ok: true, data: { enabled } });
  });

  router.get('/accounts', (_req, res) => {
    res.json({ ok: true, data: listSafeAppleAccounts(ctx) });
  });

  /** After a refusal the phone also needs to know whether the request is still open. Null means only a new sign-in helps. */
  const refuseCode = (appleId: string, res: Response, next: NextFunction, requestId?: string) => (err: unknown) => {
    if (!(err instanceof AppError)) return next(err);
    const request = ctx.appleAccounts.codeAfterRefusal(appleId, err, requestId);
    res.status(err.statusCode).json({ ...projectHelperError(err, err.statusCode), data: request && projectHelperApple2FAChallenge(request) });
  };

  const appleLimit = createHelperAppleRateLimit();
  router.post('/apple/signin', appleLimit, validators.appleSignIn, async (req, res, next) => {
    try {
      const { appleId, password } = req.body;
      const account = await ctx.appleAccounts.signIn(appleId, password);
      res.json({ ok: true, data: toSafeAppleAccount(account) });
    } catch (err) {
      if (err instanceof Apple2FARequiredError) {
        return res.status(200).json({
          ok: true,
          data: projectHelperApple2FAChallenge(err),
        });
      }
      next(err);
    }
  });

  router.post('/apple/2fa', appleLimit, validators.apple2FA, async (req, res, next) => {
    try {
      const { appleId, password, code, requestId } = req.body;
      const account = await ctx.appleAccounts.submit2FA({ appleId, password, code, requestId });
      res.json({ ok: true, data: toSafeAppleAccount(account) });
    } catch (err) {
      refuseCode(req.body.appleId, res, next, req.body.requestId)(err);
    }
  });

  router.post('/apple/2fa/sms', appleLimit, validators.appleSMS, async (req, res, next) => {
    try {
      const { appleId, phoneId, requestId } = req.body;
      res.json({ ok: true, data: projectHelperApple2FAChallenge(await ctx.appleAccounts.requestSMS(appleId, phoneId, requestId)) });
    } catch (err) {
      refuseCode(req.body.appleId, res, next, req.body.requestId)(err);
    }
  });

  router.post('/apple/2fa/resend', appleLimit, validators.appleResend, async (req, res, next) => {
    try {
      res.json({ ok: true, data: projectHelperApple2FAChallenge(await ctx.appleAccounts.resendCode(req.body.appleId, req.body.requestId)) });
    } catch (err) {
      refuseCode(req.body.appleId, res, next, req.body.requestId)(err);
    }
  });

  // The code this account waits for, or null when it is over. It asks Apple for nothing.
  router.get('/apple/accounts/:id/code-request', (req, res) => {
    const request = ctx.appleAccounts.codeOfAccount(req.params.id);
    res.json({ ok: true, data: request && projectHelperApple2FAChallenge(request) });
  });

  // Somebody opens it on the phone, so it stays when the job that asked for it is cancelled.
  router.post('/apple/accounts/:id/code-request', (req, res) => {
    const request = ctx.appleAccounts.openCode(req.params.id);
    res.json({ ok: true, data: request && projectHelperApple2FAChallenge(request) });
  });

  // Whether the code on the phone's screen can still be entered, also for an account that is not saved yet.
  router.get('/apple/code-requests/:id', (req, res) => {
    const { request, isSignedIn } = ctx.appleAccounts.stateOfCode(req.params.id);
    res.json({ ok: true, data: { request: request && projectHelperApple2FAChallenge(request), isSignedIn } });
  });

  router.post('/apple/accounts/:id/reauth', appleLimit, async (req, res, next) => {
    try {
      const account = await ctx.appleAccounts.reauthenticate(req.params.id);
      res.json({ ok: true, data: toSafeAppleAccount(account) });
    } catch (err) {
      if (err instanceof Apple2FARequiredError) {
        return res.status(200).json({
          ok: true,
          data: projectHelperApple2FAChallenge(err),
        });
      }
      next(err);
    }
  });

  router.post('/apple/accounts/:id/reauth/2fa', appleLimit, validators.apple2FACode, async (req, res, next) => {
    try {
      const account = await ctx.appleAccounts.complete2FAForAccount(req.params.id, String(req.body.code), req.body.requestId);
      res.json({ ok: true, data: toSafeAppleAccount(account) });
    } catch (err) {
      refuseCode(ctx.appleAccounts.get(req.params.id)?.appleId ?? '', res, next, req.body.requestId)(err);
    }
  });

  // What the phone says before it asks for the removal below.
  router.get('/apple/accounts/:id/removal', (req, res) => {
    const account = ctx.appleAccounts.get(req.params.id);
    res.json({ ok: true, data: account ? describeAccountRemoval(account, withDeviceNames(ctx, ctx.db.listInstalledApps())) : null });
  });

  router.delete('/apple/accounts/:id', (req, res) => {
    ctx.appleAccounts.remove(req.params.id);
    res.json({ ok: true });
  });

  router.get('/devices', async (_req, res, next) => {
    try {
      res.json({ ok: true, data: (await ctx.devices.known()).map(serializeHelperDevice) });
    } catch (err) {
      next(err);
    }
  });

  router.get('/ipas', (_req, res) => {
    res.json({ ok: true, data: projectHelperIpas(ctx.ipas.list()) });
  });

  router.get('/jobs', (_req, res) => {
    res.json({ ok: true, data: projectHelperJobs(ctx, listOperationalJobs(ctx.db)) });
  });

  // A phone that lost an answer asks by the key it sent. It has no task here when the request never came.
  router.get('/jobs/by-key/:key', (req, res) => {
    const job = ctx.db.getJobByIdempotencyKey(req.params.key);
    res.json({ ok: true, data: job ? projectHelperJob(ctx, job) : null });
  });

  router.get('/jobs/:id', (req, res) => {
    const job = ctx.db.getJob(req.params.id);
    if (!job) {
      return res.status(404).json({ ok: false, error: 'This task is no longer in SideLink' });
    }
    res.json({ ok: true, data: projectHelperJob(ctx, job) });
  });

  router.get('/jobs/:id/logs', (req, res) => {
    const job = ctx.db.getJob(req.params.id);
    if (!job) {
      return res.status(404).json({ ok: false, error: 'This task is no longer in SideLink' });
    }
    res.json({
      ok: true,
      data: ctx.db.listJobLogs(job.id).map((entry) => projectHelperJobLog(job, entry)),
    });
  });

  router.get('/apps', (req, res) => {
    const deviceUdid = req.query.deviceUdid as string | undefined;
    const apps = deviceUdid
      ? ctx.db.listInstalledAppsForDevice(deviceUdid)
      : ctx.db.listInstalledApps();
    res.json({ ok: true, data: projectHelperInstalledApps(apps) });
  });

  router.post('/apps/:id/deactivate', async (req, res, next) => {
    try {
      const app = await deactivateInstalledApp(ctx, req.params.id);
      if (!app) {
        return res.status(404).json({ ok: false, error: 'This app is no longer in Apps on your computer' });
      }
      res.json({ ok: true, data: projectHelperInstalledApp(app) });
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
      res.status(202).json({ ok: true, data: projectHelperJob(ctx, job) });
    } catch (error) { next(error); }
  });

  router.post('/apps/:id/reactivate', async (req, res, next) => {
    try {
      const result = await reactivateInstalledApp(
        ctx,
        req.params.id,
        readIdempotencyKey(req.headers),
      );
      if (result.kind === 'missing') {
        return res.status(404).json({ ok: false, error: 'This app is no longer in Apps on your computer' });
      }
      res.status(202).json({ ok: true, data: projectHelperJob(ctx, result.job) });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/apps/:id', async (req, res, next) => {
    try {
      if (!await forgetInstalledApp(ctx, req.params.id)) {
        return res.status(404).json({ ok: false, error: 'This app is no longer in Apps on your computer' });
      }
      res.json({ ok: true });
    } catch (error) {
      next(error);
    }
  });

  router.post('/jobs/:id/commands/cancel', validators.jobCommand, (req, res) => {
    const job = ctx.db.getJob(req.params.id);
    if (!job) {
      return res.status(404).json({ ok: false, code: 'JOB_NOT_FOUND', error: 'This task is no longer in SideLink' });
    }
    if (!matchesExpectedJobVersion(job, req.body)) {
      return res.status(409).json({
        ok: false,
        code: JOB_VERSION_MISMATCH,
        error: 'This changed in the meantime, so nothing was done. Refresh and try again.',
      });
    }
    const cancelled = cancelJob(ctx.db, req.params.id);
    if (!cancelled) {
      return res.status(409).json({ ok: false, code: 'JOB_NOT_COMMANDABLE', error: 'It is too late to cancel this. An install the device has started runs to its end.' });
    }
    res.json({ ok: true });
  });

  router.post('/jobs/:id/commands/2fa', appleLimit, validators.jobTwoFA, (req, res) => {
    const { code, requestId, expectedRevision, expectedUpdatedAt } = req.body;
    const job = ctx.db.getJob(req.params.id);
    if (!job) {
      return res.status(404).json({ ok: false, code: 'JOB_NOT_FOUND', error: 'This task is no longer in SideLink' });
    }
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

    const delivered = submitJobTwoFA(job.id, code, requestId);
    if (!delivered) {
      return res.status(409).json({ ok: false, code: 'JOB_NOT_COMMANDABLE', error: 'This task no longer waits for a code' });
    }

    res.json({ ok: true });
  });

  router.post('/ipas/import-url', async (req, res, next) => {
    const rawUrl = String(req.body?.url ?? '').trim();
    if (!rawUrl) {
      return res.status(400).json({ ok: false, error: 'Enter an address' });
    }

    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return res.status(400).json({ ok: false, error: 'This is not a web address' });
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return res.status(400).json({ ok: false, error: 'The address has to begin with https:// or http://' });
    }
    if (parsed.protocol === 'http:' && !isLocalNetworkHost(parsed.hostname)) {
      return res.status(400).json({ ok: false, error: 'An address with http:// works only on your home network. Use https://' });
    }

    const filePath = path.join(ctx.uploadDir, `helper-import-${crypto.randomUUID()}.ipa`);

    try {
      await downloadToFileWithLimit(parsed.href, filePath, {
        contextLabel: 'This address',
        timeoutMs: 120_000,
        publicOnly: ctx.sources.mustBePublic(parsed),
        maxBytes: UI_LIMITS.maxIpaFileSizeBytes,
        errorStatusCode: 400,
      });
      const imported = await ctx.ipas.processUpload(filePath, path.basename(parsed.pathname || 'Imported.ipa'));
      res.json({ ok: true, data: projectHelperIpa(imported) });
    } catch (err) {
      await fs.unlink(filePath).catch(() => {});
      next(err);
    }
  });

  router.post('/ipas/upload', enforceMultipartDeclaredLimit, allowUpload, parseIpaUpload, async (req, res, next) => {
    try {
      if (!req.file) {
        return res.status(400).json({ ok: false, error: 'Choose an app file (.ipa)' });
      }

      const imported = await ctx.ipas.processUpload(req.file.path, req.file.originalname);
      res.json({ ok: true, data: projectHelperIpa(imported) });
    } catch (err) {
      if (req.file?.path) {
        await fs.unlink(req.file.path).catch(() => {});
      }
      next(err);
    }
  });

  router.post('/install', validators.startInstall, async (req, res, next) => {
    try {
      const idempotencyKey = readIdempotencyKey(req.headers);
      const result = await startValidatedInstall(ctx, {
        ipaId: String(req.body?.ipaId ?? ''),
        accountId: String(req.body?.accountId ?? ''),
        deviceUdid: String(req.body?.deviceUdid ?? ''),
        includeExtensions: !!req.body?.includeExtensions,
        bundleIdStrategy: req.body?.bundleIdStrategy === 'deterministic' ? 'deterministic' : 'randomized',
        customDisplayName: typeof req.body?.customDisplayName === 'string' && req.body.customDisplayName.trim()
          ? req.body.customDisplayName.trim()
          : undefined,
        idempotencyKey,
      });

      if (result.kind === 'missing-ipa') {
        return res.status(404).json({ ok: false, error: 'This app file is no longer in Library' });
      }
      if (result.kind === 'missing-account') {
        return res.status(404).json({ ok: false, error: 'This Apple Account is no longer in SideLink' });
      }
      if (result.kind === 'inactive-account') {
        return res.status(400).json({ ok: false, error: 'Sign in to this Apple Account first' });
      }
      if (result.kind === 'missing-device') {
        return res.status(404).json({ ok: false, error: 'Your computer does not see this device now' });
      }

      res.status(202).json({ ok: true, data: projectHelperJob(ctx, result.job) });
    } catch (err) {
      next(err);
    }
  });

  // ── POST /refresh ───────────────────────────────────────────────
  router.post('/refresh', async (req, res, next) => {
    try {
      const idempotencyKey = readIdempotencyKey(req.headers);
      const { installId, inBackground } = req.body ?? {};
      if (!installId || typeof installId !== 'string') {
        return res.status(400).json({ ok: false, error: 'Choose an app' });
      }
      if (inBackground === true) {
        const answer = await ctx.scheduler.renewByItself(installId, idempotencyKey);
        if ('job' in answer) return res.status(202).json({ ok: true, data: projectHelperRefreshReceipt(ctx, answer) });
        // The setting may have gone off since the phone looked.
        if (!ctx.scheduler.getSnapshot().enabled) {
          return res.status(409).json({ ok: false, code: 'AUTOMATIC_RENEWAL_OFF', error: 'Automatic renewal is off, so nothing was done.' });
        }
        return res.status(202).json({ ok: true, data: projectHelperWaitingRenewal(answer.state) });
      }

      const apps = ctx.db.listInstalledApps();
      const app = apps.find((a) => a.id === installId);
      if (!app && !idempotencyKey) {
        return res.status(404).json({ ok: false, error: 'This app is no longer in Apps on your computer' });
      }

      const receipt = await ctx.scheduler.triggerRefresh(installId, idempotencyKey);
      res.status(202).json({
        ok: true,
        data: projectHelperRefreshReceipt(ctx, receipt),
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/refresh-all', async (_req, res) => {
    const result = await triggerRefreshAllActiveApps(ctx);
    res.status(202).json({
      ok: true,
      data: {
        triggered: result.triggered,
        alreadyRunning: result.alreadyRunning,
        skipped: result.skipped,
        needsReview: result.needsReview,
        errors: result.errors.map(() => 'The renewal did not start'),
        receipts: result.receipts.map((receipt) => projectHelperRefreshReceipt(ctx, receipt)),
      },
    });
  });

  router.get('/logs', (req, res) => {
    const rawLimit = Number.parseInt(String(req.query.limit ?? '200'), 10);
    const limit = Number.isNaN(rawLimit) ? 200 : Math.min(Math.max(rawLimit, 1), 1000);
    const level = typeof req.query.level === 'string' ? req.query.level : undefined;
    const logs = ctx.db.listLogs(limit, level);
    res.json({ ok: true, data: projectHelperLogs(logs) });
  });

  // Reject sync-via-HEAD explicitly while preserving Express's matched
  // case/trailing-slash variants. Pre-parser admission already classified it.
  router.head('/app-ids', (req, res, next) => {
    if (req.query.sync !== 'true') return next();
    res.setHeader('Allow', 'GET');
    return res.status(405).end();
  });

  router.get('/app-ids', async (req, res, next) => {
    try {
      const { appIds, problem } = await syncAndListAppleAppIds(ctx, { sync: req.query.sync === 'true', signIn: req.query.signIn === 'true' });
      res.json({ ok: true, data: appIds, ...(problem ? { problem: appIdProblemText(problem) } : {}) });
    } catch (err) {
      next(err);
    }
  });

  router.get('/app-ids/usage', (_req, res) => {
    res.json({ ok: true, data: listAppleAppIdUsage(ctx) });
  });

  router.delete('/app-ids/:id', async (req, res, next) => {
    try {
      const deleted = await deleteAppleAppId(ctx, req.params.id);
      if (!deleted) {
        return res.status(404).json({ ok: false, error: 'This App ID is no longer in SideLink' });
      }
      res.json({ ok: true });
    } catch (err) {
      if (!(err instanceof AppError) || err.code !== 'APP_ID_NOT_DELETED') return next(err);
      res.status(err.statusCode).json({ ok: false, code: err.code, error: `${APP_ID_NOT_DELETED} ${appIdProblemText(err.cause)}` });
    }
  });

  router.get('/certificates', (_req, res) => {
    res.json({ ok: true, data: listAppleCertificates(ctx) });
  });

  router.get('/trusted-sources', (_req, res, next) => {
    try {
      res.json({ ok: true, data: listTrustedSources() });
    } catch (err) {
      next(err);
    }
  });

  router.get('/devices/:udid/all-apps', async (req, res, next) => {
    try {
      const inventory = await listDeviceAppInventory(ctx, req.params.udid);
      if (!inventory) {
        return res.status(404).json({ ok: false, error: 'Your computer does not see this device now' });
      }
      res.json({ ok: true, data: inventory });
    } catch (err) {
      next(err);
    }
  });

  // ── GET /doctor ─────────────────────────────────────────────────
  router.get('/doctor', (_req, res) => {
    const pairing = getHelperPairingState(ctx);
    const checks = {
      serverRunning: true,
      schedulerEnabled: ctx.scheduler.getSnapshot().running,
      deviceCount: ctx.devices.list().length,
      installedAppCount: ctx.db.listInstalledApps().length,
      helperTokenConfigured: pairing.paired,
      helperTokenSource: pairing.tokenSource,
      helperPairedAt: pairing.pairedAt,
    };

    res.json({ ok: true, data: checks });
  });

  router.get('/events', (req, res) => {
    const tokenDigest = res.locals.helperTokenDigest;
    if (typeof tokenDigest !== 'string' || !isCurrentHelperTokenDigest(ctx, tokenDigest)) {
      return res.status(401).json({ ok: false, error: 'Pair again with your computer.' });
    }

    const releaseConnection = helperSSEConnections.tryAcquire(tokenDigest);
    res.setHeader(
      'X-Sidelink-SSE-Connection-Limit',
      String(HELPER_RATE_LIMITS.sseConnectionsPerToken),
    );
    if (!releaseConnection) {
      res.setHeader('X-RateLimit-Limit', String(HELPER_RATE_LIMITS.sseConnectionsPerToken));
      res.setHeader('X-RateLimit-Remaining', '0');
      res.setHeader('Retry-After', '1');
      return res.status(429).json({
        ok: false,
        code: 'RATE_LIMITED',
        error: 'SideLink is open too often on this iPhone. Close it and open it again.',
      });
    }

    let closed = false;
    let keepalive: NodeJS.Timeout | null = null;
    const unsubscribers: Array<() => void> = [];

    const cleanup = () => {
      if (closed) return;
      closed = true;
      for (const unsubscribe of unsubscribers.splice(0)) unsubscribe();
      if (keepalive) clearInterval(keepalive);
      keepalive = null;
      activeSSEResponses.delete(res);
      releaseConnection();
      if (res.locals.sidelinkSSECleanup === cleanup) {
        delete res.locals.sidelinkSSECleanup;
      }
    };
    res.locals.sidelinkSSECleanup = cleanup;
    req.once('aborted', cleanup);
    req.once('close', cleanup);
    req.once('error', cleanup);
    res.once('close', cleanup);
    res.once('error', cleanup);
    res.once('finish', cleanup);

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    res.locals.sidelinkSSEChannel = HELPER_SSE_CHANNEL;
    activeSSEResponses.add(res);

    const closeRevokedStream = () => {
      if (closed) return;
      try {
        if (!res.writableEnded) {
          const signal = projectHelperAuthorityRevokedSignal();
          res.write(`event: authority-revoked\ndata: ${JSON.stringify(signal)}\n\n`);
        }
      } finally {
        cleanup();
        if (!res.writableEnded) res.end();
      }
    };

    const send = <Type extends HelperSSEEventType>(
      type: Type,
      data: HelperSSEPayloadMap[Type],
    ) => {
      if (closed) return;
      // Revalidate at the write boundary as a backstop for every event even if
      // a future token-changing path forgets to publish a rotation notice.
      if (!isCurrentHelperTokenDigest(ctx, tokenDigest)) {
        closeRevokedStream();
        return;
      }
      res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    unsubscribers.push(onHelperTokenRotation(ctx, () => {
      if (!isCurrentHelperTokenDigest(ctx, tokenDigest)) closeRevokedStream();
    }));

    send('ready', projectHelperReadySignal());

    unsubscribers.push(onPipelineUpdate((job) => {
      send('job-update', projectHelperJobUpdate(job));
    }));

    unsubscribers.push(onPipelineJobLog((entry) => {
      const job = ctx.db.getJob(entry.jobId);
      if (job) send('job-log', projectHelperJobLog(job, entry));
    }));

    unsubscribers.push(ctx.devices.onChange(() => {
      send('device-update', projectHelperInvalidationSignal());
      send('scheduler-update', projectHelperInvalidationSignal());
    }));

    unsubscribers.push(ctx.scheduler.onChange(() => {
      send('scheduler-update', projectHelperInvalidationSignal());
    }));

    unsubscribers.push(onInstalledAppsChanged(() => {
      send('app-update', projectHelperInvalidationSignal());
    }));

    unsubscribers.push(ctx.appleAccounts.onChange(() => {
      send('account-update', projectHelperInvalidationSignal());
    }));

    send('app-update', projectHelperInvalidationSignal());
    send('account-update', projectHelperInvalidationSignal());
    send('scheduler-update', projectHelperInvalidationSignal());

    // `.unref()` so SSE clients don't pin the event loop open when the
    // server is shutting down — otherwise tsx watch sees a live handle
    // and force-kills before our graceful-shutdown can run.
    keepalive = setInterval(() => {
      if (!isCurrentHelperTokenDigest(ctx, tokenDigest)) {
        closeRevokedStream();
        return;
      }
      res.write(':keepalive\n\n');
    }, 30_000);
    keepalive.unref();

  });

  return router;
}
