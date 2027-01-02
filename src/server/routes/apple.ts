// ─── Apple Account Routes ────────────────────────────────────────────
// POST /api/apple/signin   — start Apple ID auth
// POST /api/apple/2fa      — submit 2FA code
// POST /api/apple/2fa/sms  — request SMS 2FA
// POST /api/apple/2fa/resend — send a new code
// GET  /api/apple/accounts/:id/code-request — the open request for a code, or null
// POST /api/apple/accounts/:id/code-request — the same, for somebody who opens it on the account
// GET  /api/apple/code-requests/:id — whether that code can still be entered
// GET  /api/apple/accounts — list accounts
// DELETE /api/apple/accounts/:id — remove account

import { Router, type NextFunction, type Response } from 'express';
import type { AppContext } from '../context';
import { AppError, Apple2FARequiredError, describeError } from '../utils/errors';
import { appleAuthRateLimit } from '../utils/security';
import { validators } from '../utils/validators';
import type { AppleCodeState } from '../../shared/types';
import {
  deleteAppleAppId,
  describeCodeRequest,
  listAppleAppIdUsage,
  listAppleCertificates,
  listSafeAppleAccounts,
  replaceCertificate,
  syncAndListAppleAppIds,
  toSafeAppleAccount,
} from '../services/shared-backend';

export function appleRoutes(ctx: AppContext): Router {
  const router = Router();
  const appleIdOf = (accountId: string) => ctx.appleAccounts.get(accountId)?.appleId ?? '';
  /**
   * After a refusal the page also needs to know whether a code can still be entered, and whether Apple has
   * locked the account. When there is a `lock`, its owner has to say that this one is over, also when nobody
   * knows whether Apple locked it.
   */
  const refuseCode = (appleId: string, res: Response, next: NextFunction, requestId?: string) => (err: unknown) => {
    if (!(err instanceof AppError)) return next(err);
    sayNo(appleId, res, err, ctx.appleAccounts.codeAfterRefusal(appleId, err, requestId));
  };
  /** After a sign-in there is none: one that is open belongs to somebody else. */
  const refuse = (appleId: string, res: Response, next: NextFunction) => (err: unknown) => {
    if (!(err instanceof AppError)) return next(err);
    sayNo(appleId, res, err, null);
  };
  const sayNo = (appleId: string, res: Response, err: AppError, request: Apple2FARequiredError | null) => {
    const lock = ctx.appleAccounts.lockOf(appleId);
    res.status(err.statusCode).json({ ok: false, code: err.code, error: describeError(err), data: request && describeCodeRequest(appleId, request), isLocked: lock?.isCertain === true, lock: lock?.number ?? null });
  };

  // Sign in with Apple ID
  router.post('/signin', appleAuthRateLimit, validators.appleSignIn, async (req, res, next) => {
    try {
      const { appleId, password, unlocked } = req.body;
      if (!appleId || !password) {
        return res.status(400).json({ ok: false, error: 'Enter your Apple Account and its password' });
      }
      const account = await ctx.appleAccounts.signIn(appleId, password, unlocked);
      res.json({ ok: true, data: toSafeAppleAccount(account) });
    } catch (err) {
      if (err instanceof Apple2FARequiredError) {
        return res.status(200).json({ ok: true, data: describeCodeRequest(req.body.appleId, err) });
      }
      refuse(req.body.appleId, res, next)(err);
    }
  });

  // Submit 2FA code
  router.post('/2fa', appleAuthRateLimit, validators.apple2FA, async (req, res, next) => {
    try {
      const { appleId, password, code, requestId } = req.body;
      if (!appleId || !code) {
        return res.status(400).json({ ok: false, error: 'Enter the code from Apple' });
      }
      const account = await ctx.appleAccounts.submit2FA({ appleId, password, code, requestId });
      res.json({ ok: true, data: toSafeAppleAccount(account) });
    } catch (err) {
      refuseCode(req.body.appleId, res, next, req.body.requestId)(err);
    }
  });

  // Request SMS 2FA
  router.post('/2fa/sms', appleAuthRateLimit, validators.appleSMS, async (req, res, next) => {
    try {
      const { appleId, phoneId, requestId } = req.body;
      if (!appleId || phoneId === undefined) {
        return res.status(400).json({ ok: false, error: 'Choose a phone number' });
      }
      res.json({ ok: true, data: describeCodeRequest(appleId, await ctx.appleAccounts.requestSMS(appleId, phoneId, requestId)) });
    } catch (err) {
      refuseCode(req.body.appleId, res, next, req.body.requestId)(err);
    }
  });

  // Send a new code, the same way as the last one
  router.post('/2fa/resend', appleAuthRateLimit, validators.appleResend, async (req, res, next) => {
    const { appleId, requestId } = req.body;
    try {
      res.json({ ok: true, data: describeCodeRequest(appleId, await ctx.appleAccounts.resendCode(appleId, requestId)) });
    } catch (err) {
      refuseCode(appleId, res, next, requestId)(err);
    }
  });

  // The code this account waits for, also when a job asked for it
  router.get('/accounts/:id/code-request', (req, res) => {
    const request = ctx.appleAccounts.codeOfAccount(req.params.id);
    res.json({ ok: true, data: request && describeCodeRequest(appleIdOf(req.params.id), request) });
  });

  // Somebody opens it, so it stays when the job that asked for it is cancelled
  router.post('/accounts/:id/code-request', (req, res) => {
    const request = ctx.appleAccounts.openCode(req.params.id);
    res.json({ ok: true, data: request && describeCodeRequest(appleIdOf(req.params.id), request) });
  });

  // For the screen that has this code. The account may not be saved yet, so it goes by the request.
  router.get('/code-requests/:id', (req, res) => {
    const { appleId, request, isSignedIn } = ctx.appleAccounts.stateOfCode(req.params.id);
    res.json({ ok: true, data: { request: request && describeCodeRequest(appleId, request), isSignedIn } satisfies AppleCodeState });
  });

  // List accounts
  router.get('/accounts', (_req, res) => {
    res.json({ ok: true, data: listSafeAppleAccounts(ctx) });
  });

  // Get single account
  router.get('/accounts/:id', (req, res) => {
    const account = ctx.appleAccounts.get(req.params.id);
    if (!account) return res.status(404).json({ ok: false, error: 'This Apple Account is no longer in SideLink' });
    res.json({ ok: true, data: toSafeAppleAccount(account) });
  });

  // Re-authenticate an existing account (when requires_2fa or session_expired)
  router.post('/accounts/:id/reauth', appleAuthRateLimit, async (req, res, next) => {
    try {
      const account = await ctx.appleAccounts.reauthenticate(req.params.id);
      res.json({ ok: true, data: toSafeAppleAccount(account) });
    } catch (err) {
      if (err instanceof Apple2FARequiredError) {
        return res.status(200).json({ ok: true, data: describeCodeRequest(appleIdOf(req.params.id), err) });
      }
      refuse(appleIdOf(req.params.id), res, next)(err);
    }
  });

  // Submit 2FA for re-auth of an existing account
  router.post('/accounts/:id/reauth/2fa', appleAuthRateLimit, validators.apple2FACode, async (req, res, next) => {
    try {
      const { code, requestId } = req.body;
      const account = await ctx.appleAccounts.complete2FAForAccount(req.params.id, code, requestId);
      res.json({ ok: true, data: toSafeAppleAccount(account) });
    } catch (err) {
      refuseCode(appleIdOf(req.params.id), res, next, req.body.requestId)(err);
    }
  });

  // Remove account
  router.delete('/accounts/:id', (req, res) => {
    ctx.appleAccounts.remove(req.params.id);
    res.json({ ok: true });
  });

  router.get('/app-ids', async (req, res, next) => {
    try {
      const { appIds, problem } = await syncAndListAppleAppIds(ctx, { sync: req.query.sync === 'true', signIn: req.query.signIn === 'true' });
      res.json({ ok: true, data: appIds, ...(problem ? { problem: describeError(problem) } : {}) });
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
      next(err);
    }
  });

  router.get('/certificates', (_req, res) => {
    res.json({ ok: true, data: listAppleCertificates(ctx) });
  });

  router.post('/accounts/:id/rotate-certificate', async (req, res, next) => {
    try {
      const account = ctx.appleAccounts.get(req.params.id);
      if (!account) {
        return res.status(404).json({ ok: false, error: 'This Apple Account is no longer in SideLink' });
      }
      if (account.status !== 'active') {
        return res.status(400).json({ ok: false, error: 'Sign in to this Apple Account first, then replace the certificate' });
      }

      const { certificate: newCert, revokedCount } = await replaceCertificate(ctx, account, typeof req.body?.certificateId === 'string' ? req.body.certificateId : undefined);

      ctx.logs.info('CERT_ROTATED', `Certificate replaced: ${account.appleId}`, { accountId: account.id, newCertId: newCert.id, revokedCount });

      res.json({
        ok: true,
        data: {
          newCertificate: {
            id: newCert.id,
            serialNumber: newCert.serialNumber,
            commonName: newCert.commonName,
            expiresAt: newCert.expiresAt,
            createdAt: newCert.createdAt,
          },
          revokedCount,
        },
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
