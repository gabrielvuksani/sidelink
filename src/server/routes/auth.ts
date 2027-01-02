// ─── Auth Routes ─────────────────────────────────────────────────────
// POST /api/auth/setup   — create initial admin (from this computer, or with the code from its terminal)
// POST /api/auth/login   — login
// POST /api/auth/logout  — logout
// POST /api/auth/password — change password
// POST /api/auth/reset   — remove the login, and end every session and phone access
// GET  /api/auth/status  — check auth status

import { Router } from 'express';
import type { Request, Response } from 'express';
import type { AppContext } from '../context';
import { validators } from '../utils/validators';
import { AuthError } from '../utils/errors';
import { getRequestProtocol, isFromThisComputer } from '../utils/network';
import { getHelperPairingState, revokeHelperAccess } from '../services/helper-pairing-service';
import { closeAllSSE } from './system';
import type { UserSession } from '../../shared/types';

function setSessionCookie(req: Request, res: Response, session: UserSession): void {
  res.cookie('sidelink_session', session.token, {
    httpOnly: true,
    sameSite: 'strict',
    // A browser drops a secure cookie that arrives over plain http.
    secure: getRequestProtocol(req) === 'https',
    expires: new Date(session.expiresAt),
  });
}

function toSessionReceipt(session: UserSession): { userId: string; expiresAt: string } {
  return { userId: session.userId, expiresAt: session.expiresAt };
}

export function authRoutes(ctx: AppContext): Router {
  const router = Router();

  // Check if setup is needed
  router.get('/status', (req, res) => {
    const session = ctx.auth.validateSession(req.cookies?.sidelink_session ?? '');
    const setupComplete = ctx.auth.isSetupComplete();
    res.json({
      ok: true,
      data: {
        setupComplete,
        authenticated: !!session,
        // Only for what the login page says about a forgotten password.
        ...(process.env.SIDELINK_STARTED_BY === 'npx' ? { fromNpx: true } : {}),
        ...(setupComplete ? {} : { setup: isFromThisComputer(req) ? 'here' : ctx.auth.takesSetupCode ? 'code' : 'elsewhere' }),
      },
    });
  });

  // Initial admin setup
  router.post('/setup', validators.authSetup, async (req, res, next) => {
    try {
      const { username, password, setupCode } = req.body;
      if (!username || !password) {
        return res.status(400).json({ ok: false, error: 'Enter a username and a password' });
      }
      if (!ctx.auth.isSetupComplete() && !isFromThisComputer(req) && !ctx.auth.checkSetupCode(setupCode ?? '')) {
        throw new AuthError(ctx.auth.takesSetupCode
          ? 'That is not the setup code. It is in the terminal of the computer SideLink runs on.'
          : 'Create the login on the computer SideLink runs on.', 403);
      }
      const session = await ctx.auth.setupAdmin(username, password);
      setSessionCookie(req, res, session);
      res.json({ ok: true, data: toSessionReceipt(session) });
    } catch (err) {
      next(err);
    }
  });

  // Login
  router.post('/login', validators.authLogin, async (req, res, next) => {
    try {
      const { username, password } = req.body;
      if (!username || !password) {
        return res.status(400).json({ ok: false, error: 'Enter a username and a password' });
      }
      const ip = req.ip;
      const session = await ctx.auth.login(username, password, ip);
      setSessionCookie(req, res, session);
      res.json({ ok: true, data: toSessionReceipt(session) });
    } catch (err) {
      next(err);
    }
  });

  // Logout
  router.post('/logout', (req, res) => {
    const token = req.cookies?.sidelink_session;
    if (token) {
      ctx.auth.logout(token);
      res.clearCookie('sidelink_session');
    }
    res.json({ ok: true });
  });

  // Change password
  router.post('/password', validators.authPassword, async (req, res, next) => {
    try {
      const session = ctx.auth.validateSession(req.cookies?.sidelink_session ?? '');
      if (!session) return res.status(401).json({ ok: false, error: 'Sign in to SideLink first' });

      const { currentPassword, newPassword } = req.body;
      await ctx.auth.changePassword(session.userId, currentPassword, newPassword);
      res.clearCookie('sidelink_session');
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  // Remove the login, so the setup wizard starts again. Nobody who was let in
  // before stays in: not a browser, not a phone, not a page that is still open.
  router.post('/reset', async (req, res, next) => {
    try {
      if (!ctx.auth.validateSession(req.cookies?.sidelink_session ?? '')) {
        return res.status(401).json({ ok: false, error: 'Sign in to SideLink first' });
      }
      ctx.auth.resetAllUsers();
      revokeHelperAccess(ctx);
      closeAllSSE();
      res.clearCookie('sidelink_session');
      // A phone paired through SIDELINK_HELPER_TOKEN stays until that setting changes.
      res.json({ ok: true, data: { phoneStillPaired: getHelperPairingState(ctx).paired } });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
