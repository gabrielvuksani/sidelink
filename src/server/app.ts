// ─── Express Application ─────────────────────────────────────────────
// Wire all routes with middleware (CORS, JSON, cookies, auth guard, errors).

import express from 'express';
import cookieParser from 'cookie-parser';
import path from 'node:path';
import fs from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import type { AppContext } from './context';
import { authRoutes, appleRoutes, deviceRoutes, ipaRoutes, installRoutes, sourceRoutes, systemRoutes, sseRoutes } from './routes';
import { contentRules } from '../shared/content-rules';
import { helperRoutes, helperTokenAuth } from './routes/helper';
import { consumePairingCode } from './services/helper-pairing-service';
import { AppError, describeError } from './utils/errors';
import './types'; // Express Request augmentation
import { redact } from './utils/redaction';
import {
  authRateLimit,
  generalRateLimit,
  csrfProtection,
  createHelperAuthenticatedRateLimit,
  createHelperPairAbuseRateLimit,
  createHelperPairRateLimit,
  createHelperPreAuthRateLimit,
} from './utils/security';
import { resolveHelperBackendContext } from './utils/network';
import { isHelperErrorBoundaryPath, projectHelperError } from './services/helper-error-projector';
import { runningId } from './utils/only-one';
import {
  answerUnfinishedRequest,
  createPairingRequestBodyParsers,
  drainRequestBody,
  enforcePairingRequestBodyLimit,
  PAIRING_REQUEST_BODY_LIMIT_BYTES,
  PAIRING_REQUEST_BODY_TIMEOUT_MS,
  sendBoundedRequestRejection,
} from './utils/request-body';

export interface CreateAppOptions {
  /**
   * In-memory token for trusted in-process callers (Electron tray polling, deep-link
   * handlers, etc.). Never expose this via env vars — it must only live in memory of
   * the process that owns the Electron lifecycle.
   */
  internalToken?: string;
}

export function createApp(ctx: AppContext, options: CreateAppOptions = {}): express.Express {
  const app = express();
  const helperPreAuthRateLimit = createHelperPreAuthRateLimit();
  const helperAuthenticatedRateLimit = createHelperAuthenticatedRateLimit();
  const helperPairAbuseRateLimit = createHelperPairAbuseRateLimit();
  const helperPairRateLimit = createHelperPairRateLimit();
  const pairingRequestBodyParsers = createPairingRequestBodyParsers();
  const internalToken = options.internalToken;
  const internalTokenBuffer = internalToken ? Buffer.from(internalToken) : null;

  const isInternalToken = (token: string | undefined): boolean => {
    if (!internalTokenBuffer || !token) return false;
    const presented = Buffer.from(token);
    return presented.length === internalTokenBuffer.length && timingSafeEqual(presented, internalTokenBuffer);
  };
  const bearerToken = (req: express.Request) => req.headers.authorization?.replace('Bearer ', '');

  const requireSession: express.RequestHandler = (req, res, next) => {
    if (!ctx.auth.isSetupComplete()) {
      const safePreSetupPaths = ['/api/health'];
      if (safePreSetupPaths.includes(req.path)) return next();
      return res.status(403).json({ ok: false, error: 'Create your SideLink login first' });
    }

    const token = req.cookies?.sidelink_session ?? bearerToken(req);
    if (!token) {
      return res.status(401).json({ ok: false, error: 'Sign in to SideLink first' });
    }

    if (isInternalToken(token)) {
      req.userId = '__internal__';
      return next();
    }

    const session = ctx.auth.validateSession(token);
    if (!session) {
      return res.status(401).json({ ok: false, error: 'Invalid or expired session' });
    }
    req.userId = session.userId;
    res.locals.sessionToken = token;
    next();
  };

  // ─── Middleware ──────────────────────────────────────────────────

  // Security headers
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('Content-Security-Policy', contentRules({ showsSourcePictures: false }));
    // Prevent caching of API responses
    if (req.path.startsWith('/api')) {
      res.setHeader('Cache-Control', 'no-store');
    }
    next();
  });

  // Bound all pairing-path traffic separately from genuine code redemption.
  app.all('/api/system/pair', helperPairAbuseRateLimit);

  // Pairing is unauthenticated. Admit the method before the redemption bucket;
  // unsupported methods still retain the same bounded 1 KiB body handling.
  app.all('/api/system/pair', (req, res, next) => {
    if (req.method === 'POST') return next();
    res.setHeader('Allow', 'POST');
    return enforcePairingRequestBodyLimit(req, res, () => {
      void drainRequestBody(req, {
        maxBytes: PAIRING_REQUEST_BODY_LIMIT_BYTES,
        timeoutMs: PAIRING_REQUEST_BODY_TIMEOUT_MS,
      }).then((outcome) => {
        if (res.destroyed || res.headersSent || res.writableEnded) return;
        if (outcome === 'byte-limit') {
          void sendBoundedRequestRejection(req, res, 413, {
            ok: false,
            code: 'PAYLOAD_TOO_LARGE',
            error: 'The request was too large.',
          });
          return;
        }
        const refusal = { ok: false, code: 'METHOD_NOT_ALLOWED', error: 'Pairing takes only POST.' };
        if (outcome === 'timeout') void answerUnfinishedRequest(req, res, 405, refusal);
        else res.status(405).json(refusal);
      });
    });
  });
  app.post('/api/system/pair', helperPairRateLimit);
  app.post('/api/system/pair', enforcePairingRequestBodyLimit);
  app.post('/api/system/pair', ...pairingRequestBodyParsers);
  app.post('/api/system/pair', (req, res) => {
    const code = String(req.body?.code ?? '').trim();
    if (!/^\d{6}$/.test(code)) {
      return res.status(400).json({ ok: false, error: 'The pairing code has 6 digits' });
    }

    const paired = consumePairingCode(ctx, code);
    if (!paired) {
      return res.status(401).json({ ok: false, error: 'This pairing code is wrong or too old. Use the newest one' });
    }

    const envOverride = process.env.SIDELINK_HELPER_BACKEND_URL?.trim();
    const backend = envOverride
      ? {
          backendUrl: envOverride,
          apiBasePath: (() => {
            try {
              const url = new URL(envOverride);
              const pathname = url.pathname === '/' ? '' : url.pathname.replace(/\/$/, '');
              return pathname || '';
            } catch {
              return '';
            }
          })(),
        }
      : resolveHelperBackendContext(req, '/api/system/pair');

    res.json({
      ok: true,
      data: {
        token: paired.token,
        backendUrl: backend.backendUrl,
        apiBasePath: backend.apiBasePath || null,
        serverName: process.env.SIDELINK_SERVER_NAME ?? 'SideLink',
        serverVersion: process.env.SIDELINK_APP_VERSION ?? process.env.npm_package_version ?? '1.0.0',
      },
    });
  });

  // Bound helper-token probing and reject invalid credentials before any body
  // parser allocates memory or attempts to decode attacker-controlled bytes.
  app.use('/api/helper', helperTokenAuth(ctx, helperPreAuthRateLimit));
  // Charge the verified digest's read or mutation bucket before parsing. This
  // is deliberately a separate middleware from invalid-token probing.
  app.use('/api/helper', helperAuthenticatedRateLimit);

  // JSON only. A form on another page can send the other kinds without asking.
  app.use(express.json({ limit: '1mb' }));
  app.use(cookieParser());
  app.use('/api', csrfProtection({
    skipPaths: ['/auth/status', '/auth/login', '/auth/setup', '/health', '/events', '/helper', '/system/pair'],
    isTrusted: (req) => isInternalToken(bearerToken(req)),
  }));

  // ─── Auth Guard ─────────────────────────────────────────────────
  // Auth routes are public; everything else requires authentication
  // (unless setup is not yet complete).

  app.use('/api/auth', authRateLimit, authRoutes(ctx));

  // Health check (no auth required — must be before auth middleware)
  app.get('/api/health', (req, res) => {
    const mem = process.memoryUsage();
    res.json({
      ok: true,
      data: {
        status: 'ok',
        uptime: process.uptime(),
        version: process.env.SIDELINK_APP_VERSION ?? process.env.npm_package_version ?? '0.0.0',
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        memory: {
          rss: Math.round(mem.rss / 1024 / 1024),
          heapUsed: Math.round(mem.heapUsed / 1024 / 1024),
          heapTotal: Math.round(mem.heapTotal / 1024 / 1024),
        },
        setupComplete: ctx.auth.isSetupComplete(),
        // Only says which start this is. Never allow anything because of it.
        runningId: runningId(),
      },
    });
  });

  // Helper routes (own token auth — must be before session middleware)
  app.use('/api/helper', helperRoutes(ctx));

  // Public self-hosted source feed endpoint (for external source consumers)
  app.get('/api/sources/self-hosted', (_req, res) => {
    const { source, version } = ctx.sources.getSelfHosted();
    res.set('ETag', version).json(source);
  });

  // SSE should authenticate, but it should not consume the same token bucket as bursty REST reads.
  app.use('/api/events', requireSession, sseRoutes(ctx));

  // Auth middleware for all other /api routes
  app.use('/api', generalRateLimit, requireSession);

  // ─── API Routes ─────────────────────────────────────────────────

  app.use('/api/apple', appleRoutes(ctx));
  app.use('/api/devices', deviceRoutes(ctx));
  app.use('/api/ipas', ipaRoutes(ctx));
  app.use('/api/install', installRoutes(ctx));
  app.use('/api/sources', sourceRoutes(ctx));
  app.use('/api/system', systemRoutes(ctx));
  // ─── Static Files (React SPA in production) ─────────────────────

  const clientDist = process.env.SIDELINK_CLIENT_DIR
    ?? path.join(__dirname, '..', 'client');

  // In dev mode (__dirname is src/server), the Vite build output is in
  // src/client/dist, not src/client. Detect by looking for the assets/
  // directory which only exists in the built output.
  const hasBuiltAssets = (dir: string) =>
    fs.existsSync(path.join(dir, 'index.html')) && fs.existsSync(path.join(dir, 'assets'));
  const resolvedClientDir = hasBuiltAssets(clientDist)
    ? clientDist
    : hasBuiltAssets(path.join(clientDist, 'dist'))
      ? path.join(clientDist, 'dist')
      : clientDist;
  app.use(express.static(resolvedClientDir));
  app.get('*', (req, res, next) => {
    // Only serve index.html for non-API routes
    if (req.path.startsWith('/api')) return next();
    res.sendFile(path.join(resolvedClientDir, 'index.html'), err => {
      if (err) next(err);
    });
  });

  // ─── Error Handler ──────────────────────────────────────────────

  app.use((err: any, req: express.Request, res: express.Response, _next: express.NextFunction) => {
    // Determine status code
    let status = 500;
    if (err instanceof AppError) status = err.statusCode;
    else if (err.status) status = err.status;

    // Handle multer errors (file upload limits/validation)
    if ([
      'LIMIT_FIELD_COUNT',
      'LIMIT_FIELD_KEY',
      'LIMIT_FIELD_VALUE',
      'LIMIT_FILE_COUNT',
      'LIMIT_FILE_SIZE',
      'LIMIT_PART_COUNT',
    ].includes(err.code)) {
      status = 413;
    } else if (err.message?.includes('Only .ipa files are accepted') || err.code === 'LIMIT_UNEXPECTED_FILE') {
      status = 400;
    }

    // Helper/mobile failures cross a separate trust boundary. Never serialize
    // raw AppError or upstream messages to the phone or pairing client.
    const helperError = isHelperErrorBoundaryPath(req.path)
      ? projectHelperError(err, status)
      : null;

    // Everyone else gets the message, and what to do about it.
    const message = err instanceof AppError
      ? describeError(err)
      : (status < 500 ? err.message : 'Something went wrong in SideLink');

    // Log unexpected errors (with sensitive data redacted)
    if (status === 500) {
      ctx.logs.error('SYS_ERROR', redact(err.message || 'Unknown error'), {
        stack: redact(err.stack ?? ''),
        path: req.path,
      });
    }

    const payload = helperError ?? { ok: false, error: message };
    if (helperError && status === 413) {
      void sendBoundedRequestRejection(req, res, status, payload);
      return;
    }
    res.status(status).json(payload);
  });

  return app;
}
