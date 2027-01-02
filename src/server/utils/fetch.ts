import { createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import { Readable, Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Agent, fetch as undiciFetch } from 'undici';
import { AppError } from './errors';
import {
  createPinnedLookup,
  PrivateAddressError,
  resolveHttpTarget,
  resolvePublicHttpTarget,
  type AddressResolver,
} from './public-http';

type FetchPolicyOptions = {
  timeoutMs?: number;
  contextLabel: string;
  errorStatusCode?: number;
  /** The first address has to be on the public Internet too. */
  publicOnly?: boolean;
  resolver?: AddressResolver;
  fetchFn?: (url: URL, init: RequestInit) => Promise<Response>;
};

type DownloadOptions = FetchPolicyOptions & {
  maxBytes: number;
};

/** The time an answer has. It counts until the whole answer is read. */
type Deadline = {
  signal: AbortSignal;
  /** Gives the full time again. */
  restart(): void;
};

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 5;

/**
 * Fetches an address, goes where the server passes it on to, and reads the answer.
 *
 * The first address is the one a person typed or a source they added names. It
 * may be in the home network, because people keep app files there. Callers only
 * take plain http when the address itself says it is local, and over https the
 * certificate has to match the name.
 *
 * Every address after that was chosen by a server. It has to use https and lead
 * to the public Internet, so no server can point SideLink at this computer or
 * the home network. Each name is looked up once, and that answer is used.
 */
async function fetchWithPolicy<T>(
  url: string | URL,
  init: RequestInit,
  options: FetchPolicyOptions,
  read: (response: Response, deadline: Deadline) => Promise<T>,
): Promise<T> {
  const refuseRedirect = (why: string) => new AppError(
    'REMOTE_REDIRECT_REFUSED',
    `${options.contextLabel} sends SideLink on ${why}`,
    options.errorStatusCode ?? 400,
  );
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const { signal } = controller;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let isAnswering = false;

  try {
    let target = await (options.publicOnly ? resolvePublicHttpTarget : resolveHttpTarget)(url, options.resolver);
    for (let redirects = 0; ; redirects += 1) {
      const agent = new Agent({ connect: { lookup: createPinnedLookup(target.addresses) as never } });
      const response = await (options.fetchFn ?? (undiciFetch as unknown as NonNullable<typeof options.fetchFn>))(
        target.url,
        { ...init, signal, redirect: 'manual', dispatcher: agent } as RequestInit,
      ).finally(() => {
        // Waits for the answer to be read, then lets the connection go.
        void agent.close().catch(() => {});
      });
      const location = [301, 302, 303, 307, 308].includes(response.status) ? response.headers.get('location') : null;
      if (!location) {
        isAnswering = true;
        return await read(response, { signal, restart: () => timer.refresh() });
      }

      await response.body?.cancel().catch(() => {});
      if (redirects === MAX_REDIRECTS) throw refuseRedirect('too many times');
      const next = new URL(location, target.url);
      if (next.protocol !== 'https:' || next.username || next.password) throw refuseRedirect('to an address without https');
      try {
        target = await resolvePublicHttpTarget(next, options.resolver);
      } catch (error) {
        throw error instanceof PrivateAddressError ? refuseRedirect('to an address that is not on the public Internet') : error;
      }
    }
  } catch (error) {
    if (error instanceof AppError) throw error;
    if (error instanceof PrivateAddressError) {
      throw new AppError(
        'REMOTE_PRIVATE_ADDRESS',
        `${options.contextLabel} is not on the public Internet`,
        options.errorStatusCode ?? 400,
      );
    }
    if (signal.aborted) {
      throw new AppError(
        'REMOTE_TIMEOUT',
        `${options.contextLabel} took too long to answer`,
        options.errorStatusCode ?? 504,
      );
    }
    // A full disk, for example. A connection that breaks off is a TypeError.
    if (isAnswering && !(error instanceof TypeError)) throw error;
    throw new AppError(
      'REMOTE_REQUEST_FAILED',
      `${options.contextLabel} could not be reached`,
      options.errorStatusCode ?? 400,
    );
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchJsonWithLimit<T>(
  url: string | URL,
  options: FetchPolicyOptions & {
    maxBytes?: number;
    headers?: HeadersInit;
  },
): Promise<T> {
  const chunks: Buffer[] = [];
  await fetchWithPolicy(url, { headers: options.headers }, options, async (response, { signal }) => {
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new AppError(
        'REMOTE_HTTP_ERROR',
        `${options.contextLabel} answered with an error (HTTP ${response.status})`,
        options.errorStatusCode ?? 400,
      );
    }
    await readBody(response, { ...options, maxBytes: options.maxBytes ?? 2 * 1024 * 1024 }, signal, () => new Writable({
      write(chunk, _encoding, callback) { chunks.push(chunk); callback(); },
    }));
  });

  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as T;
  } catch {
    throw new AppError(
      'REMOTE_INVALID_JSON',
      `${options.contextLabel} sent something SideLink cannot read`,
      options.errorStatusCode ?? 400,
    );
  }
}

/** A large file may take long. It only has to keep coming, so every piece gives it the full time again. */
export async function downloadToFileWithLimit(
  url: string | URL,
  destinationPath: string,
  options: DownloadOptions,
): Promise<void> {
  await fetchWithPolicy(url, {}, options, async (response, { signal, restart }) => {
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => {});
      throw new AppError(
        'REMOTE_DOWNLOAD_FAILED',
        `${options.contextLabel} answered with an error (HTTP ${response.status})`,
        options.errorStatusCode ?? 400,
      );
    }
    try {
      await readBody(response, options, signal, () => createWriteStream(destinationPath), restart);
    } catch (error) {
      // Half a file is of no use to anybody.
      await fs.rm(destinationPath, { force: true });
      throw error;
    }
  });
}

/**
 * Passes the answer on piece by piece, and stops when it is too large or its time is over.
 * The target is only opened for an answer that is taken, and is closed when this ends.
 */
async function readBody(
  response: Response,
  options: Pick<DownloadOptions, 'maxBytes' | 'contextLabel' | 'errorStatusCode'>,
  signal: AbortSignal,
  openTarget: () => Writable,
  onPiece?: () => void,
): Promise<void> {
  assertContentLengthWithinLimit(response, options.maxBytes, options.contextLabel, options.errorStatusCode);
  if (!response.body) return;

  let totalBytes = 0;
  const counter = new Transform({
    transform(chunk, _encoding, callback) {
      onPiece?.();
      totalBytes += chunk.length;
      if (totalBytes > options.maxBytes) {
        callback(new AppError(
          'REMOTE_RESPONSE_TOO_LARGE',
          `${options.contextLabel} sent more than SideLink takes`,
          options.errorStatusCode ?? 413,
        ));
        return;
      }
      callback(null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(response.body as never), counter, openTarget(), { signal });
}

function assertContentLengthWithinLimit(
  response: Response,
  maxBytes: number,
  contextLabel: string,
  errorStatusCode = 413,
): void {
  const contentLengthHeader = response.headers.get('content-length');
  if (!contentLengthHeader) return;

  const contentLength = Number.parseInt(contentLengthHeader, 10);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new AppError(
      'REMOTE_RESPONSE_TOO_LARGE',
      `${contextLabel} sent more than SideLink takes`,
      errorStatusCode,
    );
  }
}
