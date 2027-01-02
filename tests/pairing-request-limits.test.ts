import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import http, { type Agent, type Server } from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as wait } from 'node:timers/promises';
import express from 'express';
import multer from 'multer';
import type supertest from 'supertest';
import { localRequest } from './support/local-request';
import { createApp } from '../src/server/app';
import { createAppContext, type AppContext } from '../src/server/context';
import {
  consumePairingCode,
  createPairingCode,
} from '../src/server/services/helper-pairing-service';
import {
  HELPER_MULTIPART_LIMITS,
  HELPER_MULTIPART_MAX_DECLARED_BYTES,
} from '../src/server/routes/helper';
import {
  createPairingRequestBodyParsers,
  drainRequestBody,
  PAIRING_REQUEST_BODY_LIMIT_BYTES,
  REJECTED_BODY_DRAIN_LIMIT_BYTES,
  withBoundedParserDrain,
} from '../src/server/utils/request-body';
import { createLimitAwareDiskStorage } from '../src/server/utils/multipart-storage';
import { HELPER_RATE_LIMITS } from '../src/server/utils/security';
import { createEncryptionProvider } from './support/encryption';

const NOW = new Date('2026-07-20T12:00:00.000Z');
// The server gives up on a stalled body after 750 ms. This only has to catch a
// request that never settles, so it leaves room for a busy machine.
const SETTLE_DEADLINE_MS = 10_000;

interface HttpResult {
  body: string;
  socket: object;
  status: number;
}

let ctx: AppContext;
let root: string;
let server: Server;
let port: number;
let request: ReturnType<typeof supertest>;

function createHelperToken(): string {
  const pairing = createPairingCode(ctx);
  return consumePairingCode(ctx, pairing.code)!.token;
}

function sendHttp(options: {
  agent?: Agent;
  body?: string[];
  headers?: Record<string, string>;
  method: string;
  path: string;
}): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    let socket: object | null = null;
    const client = http.request({
      agent: options.agent,
      host: '127.0.0.1',
      port,
      method: options.method,
      path: options.path,
      headers: options.headers,
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => resolve({
        body: Buffer.concat(chunks).toString('utf8'),
        socket: socket ?? response.socket,
        status: response.statusCode ?? 0,
      }));
    });
    client.once('socket', (value) => { socket = value; });
    client.once('error', reject);
    for (const chunk of options.body ?? []) client.write(chunk);
    client.end();
  });
}

function sendOpenChunkedPairingBody(body: string, targetPort = port): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const client = http.request({
      host: '127.0.0.1',
      port: targetPort,
      method: 'POST',
      path: '/api/system/pair',
      headers: { 'Content-Type': 'application/json' },
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        resolve({
          body: Buffer.concat(chunks).toString('utf8'),
          socket: response.socket,
          status: response.statusCode ?? 0,
        });
      });
    });
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      client.destroy();
      reject(new Error('Pairing rejection exceeded its deadline'));
    }, SETTLE_DEADLINE_MS);
    client.once('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      reject(error);
    });
    client.write(body);
  });
}

function sendOpenHelperBody(options: {
  body: string;
  contentLength?: number;
  method?: string;
  path?: string;
  token: string;
}, targetPort: number): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const client = http.request({
      host: '127.0.0.1',
      port: targetPort,
      method: options.method ?? 'POST',
      path: options.path ?? '/api/helper/install',
      headers: {
        'Content-Type': 'application/json',
        ...(options.contentLength === undefined
          ? {}
          : { 'Content-Length': String(options.contentLength) }),
        'x-sidelink-helper-token': options.token,
      },
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        resolve({
          body: Buffer.concat(chunks).toString('utf8'),
          socket: response.socket,
          status: response.statusCode ?? 0,
        });
      });
    });
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      client.destroy();
      reject(new Error('Verified helper rejection exceeded its deadline'));
    }, SETTLE_DEADLINE_MS);
    client.once('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      reject(error);
    });
    client.write(options.body);
  });
}

function sendOpenChunkedMultipartField(token: string, targetPort = port): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const boundary = 'sidelink-stalled-multipart';
    const client = http.request({
      host: '127.0.0.1',
      port: targetPort,
      method: 'POST',
      path: '/api/helper/ipas/upload',
      headers: {
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        'x-sidelink-helper-token': token,
      },
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        resolve({
          body: Buffer.concat(chunks).toString('utf8'),
          socket: response.socket,
          status: response.statusCode ?? 0,
        });
      });
    });
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      client.destroy();
      reject(new Error('Stalled multipart rejection exceeded its deadline'));
    }, SETTLE_DEADLINE_MS);
    client.once('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      reject(error);
    });
    client.write([
      `--${boundary}`,
      'Content-Disposition: form-data; name="metadata"',
      '',
      'x'.repeat(HELPER_MULTIPART_LIMITS.fieldSize + 1),
    ].join('\r\n'));
  });
}

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-pairing-limits-'));
  ctx = createAppContext({
    dataDir: root,
    uploadDir: path.join(root, 'uploads'),
    encryption: createEncryptionProvider('pairing-request-limits-test-secret'),
  });
  const app = createApp(ctx);
  request = await localRequest(app);
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP listener');
  port = address.port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  ctx.shutdown();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('pairing request body admission', () => {
  it.each([
    ['application/json; charset=utf-8', (code: string) => JSON.stringify({ code })],
    ['application/vnd.sidelink.pair+json', (code: string) => JSON.stringify({ code })],
    ['application/x-www-form-urlencoded; charset=UTF-8', (code: string) => `code=${code}`],
  ])('accepts the supported %s representation within the small limit', async (contentType, encode) => {
    const pairing = createPairingCode(ctx);
    const response = await request.post('/api/system/pair')
      .set('Content-Type', contentType)
      .send(encode(pairing.code));

    expect(response.status).toBe(200);
    expect(response.body.data.token).toHaveLength(64);
  });

  it.each([
    ['POST', 'application/json'],
    ['PUT', 'application/x-www-form-urlencoded'],
    ['PATCH', 'text/plain; charset=utf-8'],
    ['DELETE', 'application/octet-stream'],
  ])('rejects a declared oversized %s body with %s before the global parsers', async (method, contentType) => {
    const body = 'x'.repeat(PAIRING_REQUEST_BODY_LIMIT_BYTES + 1);
    const response = await sendHttp({
      method,
      path: '/api/system/pair',
      headers: {
        'Content-Length': String(Buffer.byteLength(body)),
        'Content-Type': contentType,
      },
      body: [body],
    });

    expect(response.status).toBe(413);
    expect(JSON.parse(response.body)).toMatchObject({ ok: false });
  });

  it('drains a chunked oversized body so the keep-alive socket remains reusable', async () => {
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    try {
      const oversized = await sendHttp({
        agent,
        method: 'PATCH',
        path: '/api/system/pair',
        headers: { 'Content-Type': 'application/vnd.sidelink.pair+json' },
        body: [
          '{"code":"',
          '0'.repeat(PAIRING_REQUEST_BODY_LIMIT_BYTES + 1),
          '"}',
        ],
      });
      expect(oversized.status).toBe(413);

      const health = await sendHttp({
        agent,
        method: 'GET',
        path: '/api/health',
      });
      expect(health.status).toBe(200);
      expect(health.socket).toBe(oversized.socket);
    } finally {
      agent.destroy();
    }
  });

  it('rejects an oversized chunked body even when the sender never ends it', async () => {
    const isolatedServer = createApp(ctx).listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => isolatedServer.once('listening', resolve));
    const address = isolatedServer.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP listener');
    try {
      const response = await sendOpenChunkedPairingBody(
        `{"code":"${'0'.repeat(PAIRING_REQUEST_BODY_LIMIT_BYTES + 1)}`,
        address.port,
      );

      expect(response.status).toBe(413);
      expect(response.body).toContain('PAYLOAD_TOO_LARGE');
    } finally {
      await new Promise<void>((resolve) => isolatedServer.close(() => resolve()));
    }
  });

  it('settles an in-progress drain when the peer resets the connection', async () => {
    const stream = new PassThrough();
    const drained = drainRequestBody(stream);
    const reset = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });

    // IncomingMessage can announce an abort before surfacing its socket error.
    stream.emit('aborted');
    expect(() => stream.emit('error', reset)).not.toThrow();
    stream.destroy();

    await expect(drained).resolves.toBe('aborted');
  });

  it('keeps the pairing parser reset-safe when abort precedes ECONNRESET', () => {
    const stream = Object.assign(new PassThrough(), { headers: {} });
    const response = {
      json: vi.fn(),
      once: vi.fn(),
      setHeader: vi.fn(),
      status: vi.fn().mockReturnThis(),
    };
    const next = vi.fn();
    const [parser] = createPairingRequestBodyParsers();

    parser(stream as any, response as any, next);
    stream.emit('aborted');

    expect(() => stream.emit('error', Object.assign(new Error('socket hang up'), {
      code: 'ECONNRESET',
    }))).not.toThrow();
    expect(next).not.toHaveBeenCalled();
    stream.destroy();
  });

  it('bounds rejected-body discard by bytes and time without retaining chunks', async () => {
    const byteLimited = new PassThrough();
    const byteOutcome = drainRequestBody(byteLimited, { maxBytes: 3, timeoutMs: 1_000 });
    byteLimited.write('four');
    await expect(byteOutcome).resolves.toBe('byte-limit');
    expect(byteLimited.listenerCount('data')).toBe(0);
    byteLimited.destroy();

    const timedOut = new PassThrough();
    await expect(drainRequestBody(timedOut, { maxBytes: 1024, timeoutMs: 5 }))
      .resolves.toBe('timeout');
    expect(timedOut.listenerCount('data')).toBe(0);
    timedOut.destroy();
  });

  it.each([
    ['PUT', '/api/system/pair'],
    ['PATCH', '/api/system/pair/'],
    ['DELETE', '/api/system/PAIR'],
    ['GET', '/API/SYSTEM/PAIR/'],
  ])('admits then rejects %s %s with the fixed method contract', async (method, routePath) => {
    const isolated = await localRequest(createApp(ctx));
    const response = await isolated[method.toLowerCase() as 'get'](routePath);

    expect(response.status).toBe(405);
    expect(response.headers.allow).toBe('POST');
    expect(response.headers['x-ratelimit-limit'])
      .toBe(String(HELPER_RATE_LIMITS.pairingAbuse.maxTokens));
    expect(response.body).toEqual({
      ok: false,
      code: 'METHOD_NOT_ALLOWED',
      error: 'Pairing takes only POST.',
    });
  });

  it('does not charge alternate methods to the short-code redemption bucket', async () => {
    const isolated = await localRequest(createApp(ctx));
    vi.setSystemTime(NOW);

    for (let index = 0; index < HELPER_RATE_LIMITS.pairingRedemption.maxTokens; index += 1) {
      const response = await isolated.get('/API/SYSTEM/PAIR/');
      expect(response.status).toBe(405);
      expect(response.headers['x-ratelimit-limit'])
        .toBe(String(HELPER_RATE_LIMITS.pairingAbuse.maxTokens));
    }

    const pairing = createPairingCode(ctx);
    const redeemed = await isolated.post('/api/system/pair').send({ code: pairing.code });
    expect(redeemed.status).toBe(200);
    expect(redeemed.headers['x-ratelimit-limit'])
      .toBe(String(HELPER_RATE_LIMITS.pairingRedemption.maxTokens));
    expect(redeemed.headers['x-ratelimit-remaining'])
      .toBe(String(HELPER_RATE_LIMITS.pairingRedemption.maxTokens - 1));
  });

  it('enforces the separate all-method pairing abuse boundary per IP', async () => {
    const isolated = await localRequest(createApp(ctx));
    vi.setSystemTime(NOW);

    for (let index = 0; index < HELPER_RATE_LIMITS.pairingAbuse.maxTokens; index += 1) {
      const response = await isolated.get(index % 2 === 0
        ? '/api/system/pair'
        : '/API/SYSTEM/PAIR/');
      expect(response.status).toBe(405);
      expect(response.headers['x-ratelimit-remaining']).toBe(String(
        HELPER_RATE_LIMITS.pairingAbuse.maxTokens - index - 1,
      ));
    }

    const limited = await isolated.get('/api/system/pair');
    expect(limited.status).toBe(429);
    expect(limited.headers['x-ratelimit-limit'])
      .toBe(String(HELPER_RATE_LIMITS.pairingAbuse.maxTokens));
    expect(limited.headers['x-ratelimit-remaining']).toBe('0');
    expect(limited.body).toEqual({
      ok: false,
      code: 'RATE_LIMITED',
      error: 'Too many tries to pair. Wait a moment and try again.',
    });
  });
});

describe('verified helper request admission', () => {
  it('charges once before parsing and bounds exhausted read and mutation bodies', async () => {
    const token = createHelperToken();
    const isolatedApp = createApp(ctx);
    const isolated = await localRequest(isolatedApp);
    const isolatedServer = isolatedApp.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => isolatedServer.once('listening', resolve));
    const address = isolatedServer.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP listener');
    const fixedNow = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(fixedNow);

    try {
      const parsedOnce = await isolated.post('/api/helper/jobs/not-a-job/commands/2fa')
        .set('x-sidelink-helper-token', token)
        .send({
          code: '123456',
          expectedRevision: 0,
          expectedUpdatedAt: '2026-07-21T12:00:00.000Z',
        });
      expect(parsedOnce.status).toBe(404);
      expect(parsedOnce.headers['x-ratelimit-limit'])
        .toBe(String(HELPER_RATE_LIMITS.mutation.maxTokens));
      expect(parsedOnce.headers['x-ratelimit-remaining'])
        .toBe(String(HELPER_RATE_LIMITS.mutation.maxTokens - 1));

      const remainingMutations = await Promise.all(Array.from(
        { length: HELPER_RATE_LIMITS.mutation.maxTokens - 1 },
        () => isolated.post('/api/helper/jobs/not-a-job/commands/cancel')
          .set('x-sidelink-helper-token', token)
          .send({
            expectedRevision: 0,
            expectedUpdatedAt: '2026-07-21T12:00:00.000Z',
          }),
      ));
      expect(remainingMutations.every((response) => response.status === 404)).toBe(true);
      expect(remainingMutations.some(
        (response) => response.headers['x-ratelimit-remaining'] === '0',
      )).toBe(true);

      const malformedMutation = await isolated.post('/api/helper/install')
        .set('x-sidelink-helper-token', token)
        .set('Content-Type', 'application/json')
        .send('{');
      expect(malformedMutation.status).toBe(429);
      expect(malformedMutation.body).toEqual({
        ok: false,
        code: 'RATE_LIMITED',
        error: 'The iPhone app asked for too much at once. Wait until something is done, then try again.',
      });

      const declaredOversized = await sendOpenHelperBody({
        body: '{',
        contentLength: 1024 * 1024 + 1,
        token,
      }, address.port);
      expect(declaredOversized.status).toBe(429);
      expect(JSON.parse(declaredOversized.body)).toMatchObject({ code: 'RATE_LIMITED' });

      const streamingOversized = await sendOpenHelperBody({
        body: 'x'.repeat(REJECTED_BODY_DRAIN_LIMIT_BYTES + 1),
        token,
      }, address.port);
      expect(streamingOversized.status).toBe(429);
      expect(JSON.parse(streamingOversized.body)).toMatchObject({ code: 'RATE_LIMITED' });

      const stalledChunked = await sendOpenHelperBody({ body: '{', token }, address.port);
      expect(stalledChunked.status).toBe(429);
      expect(JSON.parse(stalledChunked.body)).toMatchObject({ code: 'RATE_LIMITED' });

      const firstRead = await isolated.get('/api/helper/config')
        .set('x-sidelink-helper-token', token);
      expect(firstRead.status).toBe(200);
      expect(firstRead.headers['x-ratelimit-limit'])
        .toBe(String(HELPER_RATE_LIMITS.authenticatedRead.maxTokens));
      expect(firstRead.headers['x-ratelimit-remaining'])
        .toBe(String(HELPER_RATE_LIMITS.authenticatedRead.maxTokens - 1));

      const remainingReads = await Promise.all(Array.from(
        { length: HELPER_RATE_LIMITS.authenticatedRead.maxTokens - 1 },
        () => isolated.get('/api/helper/config').set('x-sidelink-helper-token', token),
      ));
      expect(remainingReads.every((response) => response.status === 200)).toBe(true);
      expect(remainingReads.some(
        (response) => response.headers['x-ratelimit-remaining'] === '0',
      )).toBe(true);

      const malformedRead = await isolated.get('/api/helper/config')
        .set('x-sidelink-helper-token', token)
        .set('Content-Type', 'application/json')
        .send('{');
      expect(malformedRead.status).toBe(429);
      expect(malformedRead.body).toEqual({
        ok: false,
        code: 'RATE_LIMITED',
        error: 'The iPhone app asked too often. Wait a moment and try again.',
      });
    } finally {
      nowSpy.mockRestore();
      await new Promise<void>((resolve) => isolatedServer.close(() => resolve()));
    }
  }, 20_000);
});

describe('helper multipart admission', () => {
  it('declares finite aggregate, part, field-value, and header-pair limits', () => {
    expect(HELPER_MULTIPART_LIMITS.fields).toBe(0);
    expect(HELPER_MULTIPART_LIMITS.parts).toBeGreaterThan(HELPER_MULTIPART_LIMITS.fields);
    expect(HELPER_MULTIPART_LIMITS.fieldSize).toBeLessThanOrEqual(16 * 1024);
    expect(HELPER_MULTIPART_LIMITS.headerPairs).toBe(2000);
    expect(HELPER_MULTIPART_MAX_DECLARED_BYTES).toBeGreaterThan(HELPER_MULTIPART_LIMITS.fileSize);
  });

  it('rejects multipart fields before values can grow beyond the field-size limit', async () => {
    const response = await request.post('/api/helper/ipas/upload')
      .set('x-sidelink-helper-token', createHelperToken())
      .field('metadata', 'x'.repeat(HELPER_MULTIPART_LIMITS.fieldSize + 1))
      .attach('ipa', Buffer.from('not-an-ipa'), 'sample.ipa');

    expect(response.status).toBe(413);
    expect(response.body).toMatchObject({ ok: false });
    expect(fs.readdirSync(ctx.uploadDir)).toEqual([]);
  });

  it('rejects aggregate multipart fields above the helper field-count limit', async () => {
    let upload = request.post('/api/helper/ipas/upload')
      .set('x-sidelink-helper-token', createHelperToken());
    for (let index = 0; index <= HELPER_MULTIPART_LIMITS.fields; index += 1) {
      upload = upload.field(`metadata-${index}`, 'x');
    }
    const response = await upload.attach('ipa', Buffer.from('not-an-ipa'), 'sample.ipa');

    expect(response.status).toBe(413);
    expect(response.body).toMatchObject({ ok: false });
    expect(fs.readdirSync(ctx.uploadDir)).toEqual([]);
  });

  it('rejects a second IPA file and removes every temporary upload', async () => {
    const response = await request.post('/api/helper/ipas/upload')
      .set('x-sidelink-helper-token', createHelperToken())
      .attach('ipa', Buffer.from('first'), 'first.ipa')
      .attach('ipa', Buffer.from('second'), 'second.ipa');

    expect(response.status).toBe(413);
    expect(response.body).toMatchObject({ ok: false, code: 'PAYLOAD_TOO_LARGE' });
    expect(fs.readdirSync(ctx.uploadDir)).toEqual([]);
  });

  it('preserves the helper file-only upload path and cleans processing failures', async () => {
    const processUpload = vi.spyOn(ctx.ipas, 'processUpload')
      .mockRejectedValueOnce(new Error('stop after multipart parsing'));
    try {
      const response = await request.post('/api/helper/ipas/upload')
        .set('x-sidelink-helper-token', createHelperToken())
        .attach('ipa', Buffer.from('not-an-ipa'), 'sample.ipa');

      expect(response.status).toBe(500);
      expect(processUpload).toHaveBeenCalledWith(expect.any(String), 'sample.ipa');
      expect(fs.readdirSync(ctx.uploadDir)).toEqual([]);
    } finally {
      processUpload.mockRestore();
    }
  });

  it('rejects a declared aggregate multipart body before Multer allocates a file', async () => {
    const token = createHelperToken();
    const response = await new Promise<HttpResult>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Multipart rejection exceeded its deadline')), SETTLE_DEADLINE_MS);
      const client = http.request({
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/api/helper/ipas/upload',
        headers: {
          'Content-Length': String(HELPER_MULTIPART_MAX_DECLARED_BYTES + 1),
          'Content-Type': 'multipart/form-data; boundary=sidelink-test',
          'x-sidelink-helper-token': token,
        },
      }, (incoming) => {
        const chunks: Buffer[] = [];
        incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
        incoming.on('end', () => {
          clearTimeout(timeout);
          resolve({
            body: Buffer.concat(chunks).toString('utf8'),
            socket: incoming.socket,
            status: incoming.statusCode ?? 0,
          });
        });
      });
      client.once('error', (error) => {
        clearTimeout(timeout);
        reject(error);
      });
      client.write('--sidelink-test\r\n');
    });

    expect(response.status).toBe(413);
    expect(response.body).toContain('PAYLOAD_TOO_LARGE');
    expect(fs.readdirSync(ctx.uploadDir)).toEqual([]);
  });

  it('bounds a stalled chunked multipart drain after a parser limit', async () => {
    const response = await sendOpenChunkedMultipartField(createHelperToken());

    expect(response.status).toBe(413);
    expect(response.body).toContain('PAYLOAD_TOO_LARGE');
    expect(fs.readdirSync(ctx.uploadDir)).toEqual([]);
  });

  it('bounds a stalled multipart body rejected by an exhausted mutation bucket', async () => {
    const isolatedApp = createApp(ctx);
    const isolatedRequest = await localRequest(isolatedApp);
    const token = createHelperToken();
    const isolatedServer = isolatedApp.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => isolatedServer.once('listening', resolve));
    const address = isolatedServer.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP listener');

    try {
      for (let index = 0; index < 60; index += 1) {
        const admitted = await isolatedRequest
          .post('/api/helper/jobs/not-a-job/commands/cancel')
          .set('x-sidelink-helper-token', token)
          .send({
            expectedRevision: 0,
            expectedUpdatedAt: '2026-07-21T12:00:00.000Z',
          });
        expect(admitted.status).toBe(404);
      }

      const limited = await sendOpenChunkedMultipartField(token, address.port);
      expect(limited.status).toBe(429);
      expect(limited.body).toContain('asked for too much at once');
      expect(fs.readdirSync(ctx.uploadDir)).toEqual([]);
    } finally {
      await new Promise<void>((resolve) => isolatedServer.close(() => resolve()));
    }
  });
});

describe('an answer to somebody who is still sending', () => {
  /** Keeps sending for as long as it can, and reads the answer only some time after it came. */
  async function sendOn(method: string, place: string, headers: Record<string, string>, beginning = ''): Promise<{ answer: string; failedBefore: boolean; endedAfter: number }> {
    const socket = net.connect(port, '127.0.0.1');
    let hasFailed = false;
    const ended = new Promise<void>((resolve) => socket.on('error', () => { hasFailed = true; }).on('close', () => resolve()));
    const lines = Object.entries({ Host: 'sidelink', 'Content-Length': '1000', ...headers }).map(([name, value]) => `${name}: ${value}\r\n`);
    socket.write(`${method} ${place} HTTP/1.1\r\n${lines.join('')}\r\n${beginning}`);
    const started = performance.now();
    const sending = setInterval(() => { if (socket.writable) socket.write('x'); }, 20);
    await wait(1_300);
    const failedBefore = hasFailed;
    let answer = '';
    socket.on('data', (piece) => { answer += piece; });
    await ended;
    clearInterval(sending);
    return { answer, failedBefore, endedAfter: performance.now() - started };
  }

  it('can be read, and then the connection ends', async () => {
    const phone = { 'x-sidelink-helper-token': createHelperToken() };
    const multipart = { 'Content-Type': 'multipart/form-data; boundary=part' };
    const upload = '/api/helper/ipas/upload';
    const answers = await Promise.all([
      sendOn('POST', upload, multipart),
      sendOn('POST', upload, { ...multipart, ...phone, 'Content-Length': String(2 ** 40) }),
      sendOn('POST', upload, { ...multipart, ...phone }, '--part\r\nContent-Disposition: form-data; name="other"\r\n\r\n'),
      sendOn('POST', '/api/system/pair', { 'Content-Type': 'application/json' }),
      sendOn('PUT', '/api/system/pair', { 'Content-Type': 'application/json' }),
    ]);
    const expected: Array<[number, RegExp]> = [
      [401, /Pair again with your computer/], [413, /too large to send/], [413, /request was too large/], [408, /Pairing took too long/], [405, /Pairing takes only POST/],
    ];
    for (const [index, { answer, failedBefore, endedAfter }] of answers.entries()) {
      const [status, words] = expected[index]!;
      expect(answer).toMatch(new RegExp(`^HTTP/1.1 ${status} [^]*Connection: close`));
      expect(answer).toMatch(words);
      expect(failedBefore, answer).toBe(false);
      expect(endedAfter).toBeLessThan(SETTLE_DEADLINE_MS / 2);
    }
  });
});

describe('limit-aware multipart disk storage', () => {
  it('closes and removes a limited file without waiting for a closing boundary', async () => {
    const uploadRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-limited-storage-'));
    const app = express();
    const parse = withBoundedParserDrain(multer({
      storage: createLimitAwareDiskStorage(uploadRoot),
      limits: { fields: 0, fileSize: 4, files: 1, parts: 2 },
    }).single('ipa'));
    app.post('/upload', parse, (_req, res) => res.sendStatus(204));
    app.use((error: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      res.status(error.code === 'LIMIT_FILE_SIZE' ? 413 : 500).json({ ok: false });
    });
    const uploadServer = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => uploadServer.once('listening', resolve));
    const address = uploadServer.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP listener');

    try {
      const response = await new Promise<HttpResult>((resolve, reject) => {
        let settled = false;
        const boundary = 'sidelink-file-limit';
        const client = http.request({
          host: '127.0.0.1',
          port: address.port,
          method: 'POST',
          path: '/upload',
          headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
        }, (incoming) => {
          const chunks: Buffer[] = [];
          incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
          incoming.on('end', () => {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            resolve({
              body: Buffer.concat(chunks).toString('utf8'),
              socket: incoming.socket,
              status: incoming.statusCode ?? 0,
            });
          });
        });
        const timeout = setTimeout(() => {
          if (settled) return;
          settled = true;
          client.destroy();
          reject(new Error('Limited file storage did not settle before its deadline'));
        }, SETTLE_DEADLINE_MS);
        client.once('error', (error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          reject(error);
        });
        client.write([
          `--${boundary}`,
          'Content-Disposition: form-data; name="ipa"; filename="sample.ipa"',
          'Content-Type: application/octet-stream',
          '',
          'more-than-four-bytes',
        ].join('\r\n'));
      });

      expect(response.status).toBe(413);
      expect(fs.readdirSync(uploadRoot)).toEqual([]);
    } finally {
      await new Promise<void>((resolve) => uploadServer.close(() => resolve()));
      fs.rmSync(uploadRoot, { recursive: true, force: true });
    }
  });
});
