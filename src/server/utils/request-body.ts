import { type RequestHandler, type Response } from 'express';

export const PAIRING_REQUEST_BODY_LIMIT_BYTES = 1024;
export const REJECTED_BODY_DRAIN_LIMIT_BYTES = 64 * 1024;
export const REJECTED_BODY_DRAIN_TIMEOUT_MS = 750;
export const PAIRING_REQUEST_BODY_TIMEOUT_MS = 750;
/** How long somebody who is still sending has to read the answer. */
const ANSWER_READING_MS = 2_000;

type DrainableRequest = Pick<NodeJS.ReadableStream, 'on' | 'once' | 'removeListener' | 'resume'> & {
  destroy?: () => void;
  destroyed?: boolean;
  pause?: () => void;
  readableEnded?: boolean;
};

export type RequestBodyDrainOutcome = 'drained' | 'aborted' | 'byte-limit' | 'timeout';

function absorbLateRequestError(request: DrainableRequest): void {
  const absorb = () => {};
  const cleanup = () => {
    request.removeListener('close', cleanup);
    request.removeListener('error', absorb);
  };
  request.once('close', cleanup);
  request.on('error', absorb);
}

/**
 * Consume an unread rejected request body without retaining its chunks. Every
 * terminal stream outcome settles the drain, including a peer reset.
 */
export function drainRequestBody(
  request: DrainableRequest,
  options: { maxBytes?: number; timeoutMs?: number } = {},
): Promise<RequestBodyDrainOutcome> {
  if (request.readableEnded) return Promise.resolve('drained');
  if (request.destroyed) return Promise.resolve('aborted');

  const maxBytes = options.maxBytes ?? REJECTED_BODY_DRAIN_LIMIT_BYTES;
  const timeoutMs = options.timeoutMs ?? REJECTED_BODY_DRAIN_TIMEOUT_MS;
  return new Promise((resolve) => {
    let bytes = 0;
    let settled = false;
    let timer: NodeJS.Timeout | null = null;
    const cleanup = () => {
      request.removeListener('aborted', onAborted);
      request.removeListener('close', onClose);
      request.removeListener('data', onData);
      request.removeListener('end', onEnd);
      request.removeListener('error', onError);
    };
    const settle = (outcome: RequestBodyDrainOutcome, absorbError = outcome !== 'drained') => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      timer = null;
      cleanup();
      if (absorbError) absorbLateRequestError(request);
      if (outcome === 'byte-limit' || outcome === 'timeout') request.pause?.();
      resolve(outcome);
    };
    const onAborted = () => settle('aborted');
    const onClose = () => settle('aborted', false);
    const onError = () => settle('aborted');
    const onEnd = () => settle('drained');
    const onData = (chunk: unknown) => {
      bytes += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(String(chunk));
      if (bytes > maxBytes) settle('byte-limit');
    };

    request.once('aborted', onAborted);
    request.once('close', onClose);
    request.on('data', onData);
    request.once('end', onEnd);
    // Keep this listener until close: IncomingMessage may emit `aborted`
    // immediately before its ECONNRESET `error` event.
    request.on('error', onError);
    timer = setTimeout(() => settle('timeout'), timeoutMs);
    timer.unref?.();
    request.resume();

    if (request.destroyed) settle('aborted');
    else if (request.readableEnded) settle('drained');
  });
}

/**
 * Answers a request that is not all here yet, and then ends the connection. A connection that is closed
 * with something unread in it can take the answer with it, so what still comes is thrown away for a moment.
 */
export async function answerUnfinishedRequest(
  request: DrainableRequest,
  response: Response,
  status: number,
  payload: object,
): Promise<void> {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    Connection: 'close',
  });
  // The whole answer is out with this. Node closes the connection with the end of it.
  response.write(body);
  await drainRequestBody(request, { maxBytes: Infinity, timeoutMs: ANSWER_READING_MS });
  response.end();
}

export async function sendBoundedRequestRejection(
  request: DrainableRequest,
  response: Response,
  status: number,
  payload: object,
): Promise<void> {
  const outcome = await drainRequestBody(request);
  if (response.destroyed || response.headersSent || response.writableEnded) return;
  if (outcome === 'byte-limit' || outcome === 'timeout') await answerUnfinishedRequest(request, response, status, payload);
  else response.status(status).json(payload);
}

/**
 * Multer waits for an errored request stream to finish draining before it
 * forwards its parser error. Bound that wait after Multer unpipes its parser so
 * a chunked sender cannot stall a rejected upload forever.
 */
export function withBoundedParserDrain(parser: RequestHandler): RequestHandler {
  return (req, res, next) => {
    const originalUnpipe = req.unpipe;
    let finished = false;
    let timer: NodeJS.Timeout | null = null;

    const restore = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      if (req.unpipe === boundedUnpipe) req.unpipe = originalUnpipe;
    };
    const rejectStalledDrain = () => {
      if (finished) return;
      finished = true;
      restore();
      if (res.destroyed) {
        if (!req.destroyed) req.destroy();
        return;
      }
      void answerUnfinishedRequest(req, res, 413, {
        ok: false,
        code: 'PAYLOAD_TOO_LARGE',
        error: 'The request was too large.',
      });
    };
    const boundedUnpipe = function boundedUnpipe(
      this: typeof req,
      destination?: NodeJS.WritableStream,
    ) {
      const result = originalUnpipe.call(this, destination);
      if (destination && !finished && !req.destroyed && !req.readableEnded && !timer) {
        timer = setTimeout(rejectStalledDrain, REJECTED_BODY_DRAIN_TIMEOUT_MS);
        timer.unref();
      }
      return result;
    } as typeof req.unpipe;

    req.unpipe = boundedUnpipe;
    parser(req, res, (error?: unknown) => {
      if (finished) return;
      finished = true;
      restore();
      next(error);
    });
  };
}

function declaredContentLength(value: string | string[] | undefined): number | null {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
  const length = Number(value);
  return Number.isSafeInteger(length) ? length : Number.POSITIVE_INFINITY;
}

/** Reject a declared oversized body before allocating a parser buffer. */
export const enforcePairingRequestBodyLimit: RequestHandler = (req, res, next) => {
  const length = declaredContentLength(req.headers['content-length']);
  if (length === null || length <= PAIRING_REQUEST_BODY_LIMIT_BYTES) {
    return next();
  }

  void sendBoundedRequestRejection(req, res, 413, {
    ok: false,
    code: 'PAYLOAD_TOO_LARGE',
    error: 'The request was too large.',
  });
};

/**
 * Parse every body-bearing request to the pairing path with the same small
 * ceiling. The raw fallback prevents an alternate media type from reaching a
 * larger global parser or remaining unread.
 */
export function createPairingRequestBodyParsers(): RequestHandler[] {
  const parser: RequestHandler = (req, res, next) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      void answerUnfinishedRequest(req, res, 408, {
        ok: false,
        code: 'REQUEST_TIMEOUT',
        error: 'Pairing took too long. Try again.',
      });
    }, PAIRING_REQUEST_BODY_TIMEOUT_MS);
    timer.unref();

    const cleanup = () => {
      clearTimeout(timer);
      req.removeListener('aborted', onAborted);
      req.removeListener('close', onClose);
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onAborted);
    };
    const onAborted = () => {
      if (settled) return;
      settled = true;
      cleanup();
      absorbLateRequestError(req);
    };
    const onClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
    };
    const onData = (chunk: Buffer) => {
      if (settled) return;
      bytes += chunk.length;
      if (bytes > PAIRING_REQUEST_BODY_LIMIT_BYTES) {
        settled = true;
        cleanup();
        req.pause();
        void sendBoundedRequestRejection(req, res, 413, {
          ok: false,
          code: 'PAYLOAD_TOO_LARGE',
          error: 'The request was too large.',
        });
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const raw = Buffer.concat(chunks).toString('utf8');
      const contentType = String(req.headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase();
      try {
        if (contentType === 'application/json' || contentType.endsWith('+json')) {
          req.body = raw ? JSON.parse(raw) : {};
        } else if (contentType === 'application/x-www-form-urlencoded') {
          const pairs = [...new URLSearchParams(raw).entries()];
          if (pairs.length > 8) {
            const error = Object.assign(new Error('The pairing request holds more than SideLink expects'), { status: 413 });
            return next(error);
          }
          req.body = Object.fromEntries(pairs);
        } else {
          req.body = Buffer.from(raw);
        }
        next();
      } catch {
        next(Object.assign(new Error('SideLink could not read the pairing request'), { status: 400 }));
      }
    };

    req.once('aborted', onAborted);
    req.once('close', onClose);
    req.on('data', onData);
    req.once('end', onEnd);
    req.once('error', onAborted);
    req.resume();
  };

  return [parser];
}
