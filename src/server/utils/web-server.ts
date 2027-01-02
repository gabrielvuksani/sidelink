import http, { type IncomingMessage, type RequestListener, type Server } from 'node:http';
import type { RequestHandler } from 'express';
import { UI_LIMITS } from '../../shared/constants';

/** How long SideLink waits for what somebody sends. The iPhone app gives up on a file a little earlier. */
export const WAITS = {
  /** For a whole request. In an upload, for the next piece. */
  requestMs: 5 * 60_000,
  uploadMs: UI_LIMITS.uploadMs,
};

const uploads = new WeakSet<IncomingMessage>();

/** SideLink's web server, for every way it starts. */
export function createWebServer(app: RequestListener): Server {
  // Node has one limit for all requests, so it gets the one of an upload. Everything else has to be here earlier.
  const server = http.createServer({ requestTimeout: WAITS.uploadMs }, app);
  server.on('request', (req) => {
    const timer = setTimeout(() => { if (!req.complete && !uploads.has(req)) req.destroy(); }, WAITS.requestMs);
    timer.unref();
    req.once('close', () => clearTimeout(timer));
  });
  return server;
}

/** For a route that takes an app file. It belongs behind the sign-in, because it lets somebody hold a connection for long. */
export const allowUpload: RequestHandler = (req, _res, next) => {
  uploads.add(req);
  // Node closes a connection on which nothing moves for this long.
  req.setTimeout(WAITS.requestMs);
  // Then SideLink reads the file, and nothing moves meanwhile.
  req.once('end', () => req.setTimeout(0));
  next();
};
