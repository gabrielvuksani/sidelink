import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Express } from 'express';
import type supertest from 'supertest';
import { localRequest } from './support/local-request';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/server/app';
import { createAppContext, type AppContext } from '../src/server/context';
import { consumePairingCode, createPairingCode } from '../src/server/services/helper-pairing-service';
import type { InstallJob } from '../src/shared/types';
import { getInstallJobCommandFingerprint } from '../src/server/utils/idempotency';
import * as pipeline from '../src/server/pipeline';
import { notifyInstalledAppsChanged } from '../src/server/services/installed-app-events';
import { activeSSEResponses, closeAllSSE } from '../src/server/routes/system';
import { HELPER_RATE_LIMITS } from '../src/server/utils/security';
import { createEncryptionProvider } from './support/encryption';

const NOW = new Date('2026-07-20T12:00:00.000Z');
const RAW_SENTINELS = [
  'RAW-PASSWORD', 'RAW-COOKIE', 'RAW-IPA-PATH', 'RAW-SIGNED-PATH',
  'RAW-JOB-ERROR', 'RAW-STEP-ERROR', 'RAW-LOG-MESSAGE', 'RAW-LOG-META',
];
const FORBIDDEN_KEYS = new Set([
  'appleId', 'passwordEncrypted', 'cookiesJson', 'filePath', 'signedIpaPath',
  'deviceUdid', 'teamId', 'error', 'steps', 'logs', 'meta',
]);
const HELPER_JOB_KEYS = [
  'createdAt', 'currentStep', 'detail', 'eligibleCommands', 'id', 'operation', 'outcome', 'outcomeReason',
  'revision', 'status', 'steps', 'title', 'updatedAt',
];
const HELPER_STEP_KEYS = ['completedAt', 'name', 'startedAt', 'status'];

let root = '';
let ctx: AppContext;
let app: Express;
let request: ReturnType<typeof supertest>;
let sessionCookie = '';
let helperToken = '';
let accountId = '';

function collectKeys(value: unknown, keys = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    value.forEach((item) => collectKeys(item, keys));
  } else if (value && typeof value === 'object') {
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      keys.add(key);
      collectKeys(nested, keys);
    }
  }
  return keys;
}

function expectHelperSafeJob(value: any): void {
  expect(Object.keys(value).sort()).toEqual(HELPER_JOB_KEYS);
  for (const step of value.steps) {
    expect(Object.keys(step).sort()).toEqual(HELPER_STEP_KEYS);
  }
  const serialized = JSON.stringify(value);
  expect(serialized).not.toContain('RAW-JOB-ERROR');
  expect(serialized).not.toContain('RAW-STEP-ERROR');
  expect(serialized).not.toContain('device-one');
  expect(serialized).not.toContain('ipa-today');
  expect(serialized).not.toContain(accountId);
}

interface ParsedSSEEvent {
  type: string;
  data: any;
}

function createSSEReader(response: Response) {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const events: ParsedSSEEvent[] = [];
  let buffer = '';

  const ingest = (value: Uint8Array) => {
    buffer += decoder.decode(value, { stream: true });
    const blocks = buffer.split('\n\n');
    buffer = blocks.pop() ?? '';
    for (const block of blocks) {
      const type = block.match(/^event: (.+)$/m)?.[1];
      const data = block.match(/^data: (.+)$/m)?.[1];
      if (type && data) events.push({ type, data: JSON.parse(data) });
    }
  };

  return {
    events,
    async readUntil(predicate: (received: ParsedSSEEvent[]) => boolean): Promise<boolean> {
      while (!predicate(events)) {
        const { done, value } = await reader.read();
        if (done) return false;
        ingest(value);
      }
      return true;
    },
    async readToEnd(): Promise<void> {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        ingest(value);
      }
    },
    async cancel(): Promise<void> {
      await reader.cancel();
    },
  };
}

function makeJob(id: string, status: InstallJob['status'], updatedAt: string): InstallJob {
  return {
    id,
    ipaId: 'ipa-today',
    deviceUdid: id.endsWith('two') ? 'device-two' : 'device-one',
    accountId,
    includeExtensions: false,
    bundleIdStrategy: 'randomized',
    customDisplayName: null,
    receiptAppName: '',
    operation: 'install',
    installedAppId: null,
    outcomeReconciledAt: null,
    status,
    currentStep: status === 'waiting_2fa' ? 'authenticate' : 'sign',
    steps: status === 'failed' ? [{
      name: 'sign',
      status: 'failed',
      startedAt: null,
      completedAt: null,
      error: 'RAW-STEP-ERROR',
    }] : [],
    error: status === 'failed' ? 'RAW-JOB-ERROR /private/raw' : null,
    revision: 2,
    createdAt: updatedAt,
    updatedAt,
  };
}

beforeAll(async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(NOW);
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-today-routes-'));
  ctx = createAppContext({
    dataDir: root,
    uploadDir: path.join(root, 'uploads'),
    encryption: createEncryptionProvider('daily-operations-route-test-secret'),
  });
  app = createApp(ctx);
  request = await localRequest(app);

  const setup = await request.post('/api/auth/setup').send({
    username: 'today-admin',
    password: 'TodayPass123!',
  });
  const cookies = setup.headers['set-cookie'];
  const cookie = Array.isArray(cookies) ? cookies[0] : cookies;
  sessionCookie = cookie.split(';')[0];

  const pairing = createPairingCode(ctx);
  helperToken = consumePairingCode(ctx, pairing.code)!.token;

  accountId = ctx.db.upsertAppleAccount({
    appleId: 'private-apple-email@example.com',
    teamId: 'PRIVATE-TEAM-ID',
    teamName: 'Personal Team',
    accountType: 'free',
    passwordEncrypted: 'RAW-PASSWORD',
    cookiesJson: 'RAW-COOKIE',
    status: 'active',
  });
  ctx.db.saveIpa({
    id: 'ipa-today',
    filename: 'today.ipa',
    originalName: 'today.ipa',
    filePath: '/private/RAW-IPA-PATH/today.ipa',
    fileSize: 1,
    bundleId: 'com.example.today',
    bundleName: 'Today Demo',
    bundleVersion: '1',
    bundleShortVersion: '1.0',
    minOsVersion: null,
    iconData: null,
    entitlements: { signingMaterial: 'RAW-SIGNING-MATERIAL' },
    warnings: [],
    extensions: [],
    uploadedAt: NOW.toISOString(),
  });

  for (const [index, deviceUdid] of ['device-one', 'device-two'].entries()) {
    ctx.db.upsertInstalledApp({
      id: `installed-${index + 1}`,
      accountId,
      deviceUdid,
      status: 'active',
      bundleId: `com.example.today.${index + 1}`,
      originalBundleId: `com.example.today.${index + 1}`,
      appName: `Today Demo ${index + 1}`,
      appVersion: '1.0',
      ipaId: 'ipa-today',
      profileId: 'private-profile',
      certificateId: 'private-certificate',
      signedIpaPath: `/private/RAW-SIGNED-PATH/${index + 1}.ipa`,
      expiresAt: new Date(NOW.getTime() + (index + 1) * 60 * 60 * 1_000).toISOString(),
      installedAt: NOW.toISOString(),
    });
  }

  for (let index = 0; index < 55; index += 1) {
    const updatedAt = new Date(NOW.getTime() - index * 1_000).toISOString();
    ctx.db.createJob(makeJob(`terminal-${String(index).padStart(2, '0')}`, index === 0 ? 'failed' : 'completed', updatedAt));
  }
  ctx.db.createJob(makeJob('active-queued-two', 'queued', '2026-06-01T00:00:00.000Z'));
  ctx.db.createJob(makeJob('active-running-one', 'running', '2026-06-02T00:00:00.000Z'));
  ctx.db.createJob(makeJob('active-waiting-one', 'waiting_2fa', '2026-06-03T00:00:00.000Z'));
  ctx.db.appendJobLog({
    id: 'raw-log',
    jobId: 'terminal-00',
    step: 'sign',
    level: 'error',
    message: 'RAW-LOG-MESSAGE',
    meta: { private: 'RAW-LOG-META' },
    at: NOW.toISOString(),
  });
});

afterAll(() => {
  ctx.shutdown();
  fs.rmSync(root, { recursive: true, force: true });
  vi.useRealTimers();
});

describe('Daily Operations routes', () => {
  it('keeps the dashboard and helper authentication boundaries distinct', async () => {
    expect((await request.get('/api/system/today')).status).toBe(401);
    expect((await request.get('/api/system/today').set('x-sidelink-helper-token', helperToken)).status).toBe(401);
    const unauthenticatedHelper = await request.get('/api/helper/today');
    expect(unauthenticatedHelper.status).toBe(401);
    expect(unauthenticatedHelper.headers['x-ratelimit-limit']).toBe('240');
    expect((await request.get('/api/helper/today').set('x-sidelink-helper-token', 'bad-token')).status).toBe(401);
    expect((await request.get('/api/helper/today').set('Cookie', sessionCookie)).status).toBe(401);
  });

  it('charges valid helper fanout only to the high-capacity authenticated-read bucket', async () => {
    const responses = await Promise.all(Array.from({ length: 260 }, () => (
      request.get('/api/helper/config').set('x-sidelink-helper-token', helperToken)
    )));

    for (const response of responses) {
      expect(response.status).toBe(200);
      expect(response.headers['x-ratelimit-limit'])
        .toBe(String(HELPER_RATE_LIMITS.authenticatedRead.maxTokens));
      expect(Number(response.headers['x-ratelimit-remaining'])).toBeGreaterThanOrEqual(
        HELPER_RATE_LIMITS.authenticatedRead.maxTokens - responses.length,
      );
    }

    const invalid = await request.get('/api/helper/config')
      .set('x-sidelink-helper-token', 'invalid-after-valid-fanout');
    expect(invalid.status).toBe(401);
    expect(invalid.headers['x-ratelimit-limit'])
      .toBe(String(HELPER_RATE_LIMITS.invalidToken.maxTokens));

    const options = await request.options('/api/helper/config')
      .set('x-sidelink-helper-token', helperToken);
    expect(options.status).toBe(200);
    expect(options.headers['x-ratelimit-limit'])
      .toBe(String(HELPER_RATE_LIMITS.authenticatedRead.maxTokens));
  });

  it('rate limits invalid malformed and oversized helper bodies before parsing them', async () => {
    const isolated = await localRequest(createApp(ctx));
    const invalidToken = 'invalid-pre-parser-token';
    const oversized = `{"payload":"${'x'.repeat(1024 * 1024 + 1)}"}`;
    vi.setSystemTime(NOW);
    let oversizedResponse: Awaited<ReturnType<typeof isolated.post>> | null = null;
    try {
      oversizedResponse = await isolated.post('/api/helper/install')
        .set('x-sidelink-helper-token', invalidToken)
        .set('Content-Type', 'application/json')
        .send(oversized);
    } catch (error) {
      // Node can reset an upload after the server rejects it without consuming
      // the oversized body. The bucket assertion below still proves admission.
      expect(['ECONNRESET', 'EPIPE']).toContain((error as NodeJS.ErrnoException).code);
    }
    if (oversizedResponse) {
      expect(oversizedResponse.status).toBe(401);
      expect(oversizedResponse.headers['x-ratelimit-limit']).toBe('240');
      expect(oversizedResponse.headers['x-content-type-options']).toBe('nosniff');
    }

    vi.setSystemTime(NOW);
    const malformedResponse = await isolated.post('/api/helper/install')
      .set('x-sidelink-helper-token', invalidToken)
      .set('Content-Type', 'application/json')
      .send('{');
    expect(malformedResponse.status).toBe(401);
    expect(malformedResponse.headers['x-ratelimit-limit']).toBe('240');
    expect(malformedResponse.headers['x-content-type-options']).toBe('nosniff');
    const remaining = Number(malformedResponse.headers['x-ratelimit-remaining']);
    expect(remaining).toBeLessThanOrEqual(238);

    for (let index = 0; index < remaining; index += 1) {
      vi.setSystemTime(NOW);
      const response = await isolated.post('/api/helper/install')
        .set('x-sidelink-helper-token', invalidToken)
        .set('Content-Type', 'application/json')
        .send('{');
      expect(response.status).toBe(401);
    }

    vi.setSystemTime(NOW);
    const limited = await isolated.post('/api/helper/install')
      .set('x-sidelink-helper-token', invalidToken)
      .set('Content-Type', 'application/json')
      .send('{');
    expect(limited.status).toBe(429);
    expect(limited.headers['x-ratelimit-limit']).toBe('240');
    expect(limited.headers['x-ratelimit-remaining']).toBe('0');
    expect(limited.headers['retry-after']).toBeTruthy();
    expect(limited.headers['x-content-type-options']).toBe('nosniff');
  }, 20_000);

  it('returns identical fleet-wide semantic snapshots and never leaks narrowed raw state', async () => {
    const [system, helper] = await Promise.all([
      request.get('/api/system/today').set('Cookie', sessionCookie),
      request.get('/api/helper/today?deviceId=device-one').set('x-sidelink-helper-token', helperToken),
    ]);

    expect(system.status).toBe(200);
    expect(helper.status).toBe(200);
    const { generatedAt: systemGeneratedAt, ...systemSemantics } = system.body.data;
    const { generatedAt: helperGeneratedAt, ...helperSemantics } = helper.body.data;
    expect(systemSemantics).toEqual(helperSemantics);
    for (const generatedAt of [systemGeneratedAt, helperGeneratedAt]) {
      expect(Number.isFinite(Date.parse(generatedAt))).toBe(true);
      expect(Date.parse(generatedAt)).toBeGreaterThanOrEqual(NOW.getTime());
    }
    expect(system.body.data.operations.map((operation: any) => operation.jobId)).toEqual([
      'active-waiting-one', 'active-running-one', 'active-queued-two',
    ]);
    expect(system.body.data.expiryPressure.map((pressure: any) => pressure.installedAppId)).toEqual([
      'installed-1', 'installed-2',
    ]);
    expect(system.body.data.fleet.devices.managed).toBe(2);

    const serialized = JSON.stringify(system.body.data);
    for (const sentinel of RAW_SENTINELS) expect(serialized).not.toContain(sentinel);
    expect(serialized).not.toContain('private-apple-email@example.com');
    expect(serialized).not.toContain('PRIVATE-TEAM-ID');
    const keys = collectKeys(system.body.data);
    for (const forbidden of FORBIDDEN_KEYS) expect(keys.has(forbidden), forbidden).toBe(false);
  });

  it('uses narrow IPA metadata for Today, batch jobs, and targeted single-job projection', async () => {
    const fullIpaList = vi.spyOn(ctx.ipas, 'list').mockImplementation(() => {
      throw new Error('full IPA hydration is forbidden on lightweight projection paths');
    });
    const listMetadata = vi.spyOn(ctx.db, 'listIpaMetadata');
    const getMetadata = vi.spyOn(ctx.db, 'getIpaMetadata');

    try {
      const [today, jobs, job] = await Promise.all([
        request.get('/api/helper/today').set('x-sidelink-helper-token', helperToken),
        request.get('/api/helper/jobs').set('x-sidelink-helper-token', helperToken),
        request.get('/api/helper/jobs/active-queued-two').set('x-sidelink-helper-token', helperToken),
      ]);

      expect(today.status).toBe(200);
      expect(jobs.status).toBe(200);
      expect(job.status).toBe(200);
      expect(job.body.data.title).toBe('Install Today Demo');
      expect(fullIpaList).not.toHaveBeenCalled();
      expect(listMetadata).toHaveBeenCalledTimes(2);
      expect(getMetadata).toHaveBeenCalledWith('ipa-today');
    } finally {
      fullIpaList.mockRestore();
      listMetadata.mockRestore();
      getMetadata.mockRestore();
    }
  });

  it('keeps every active job in desktop and helper history beyond the recent receipt limit', async () => {
    const [dashboard, desktopJobs, helperJobs, health] = await Promise.all([
      request.get('/api/system/dashboard').set('Cookie', sessionCookie),
      request.get('/api/install/jobs').set('Cookie', sessionCookie),
      request.get('/api/helper/jobs').set('x-sidelink-helper-token', helperToken),
      request.get('/api/system/desktop-health').set('Cookie', sessionCookie),
    ]);
    const expected = ['active-queued-two', 'active-running-one', 'active-waiting-one'];
    expect(dashboard.body.data.jobs.map((entry: any) => entry.id)).toEqual(expect.arrayContaining(expected));
    expect(desktopJobs.body.data.map((entry: any) => entry.id)).toEqual(expect.arrayContaining(expected));
    expect(desktopJobs.body.data).toHaveLength(53);
    expect(helperJobs.body.data.map((entry: any) => entry.id)).toEqual(expect.arrayContaining(expected));
    helperJobs.body.data.forEach(expectHelperSafeJob);
    expect(health.body.data.installs).toMatchObject({ queued: 1, running: 1, waitingFor2FA: 1 });
  });

  it('enforces the exact durable receipt version on every command surface', async () => {
    const commandAccountId = ctx.db.upsertAppleAccount({
      appleId: 'command-authority@example.com',
      teamId: 'COMMAND-TEAM',
      teamName: 'Command Authority',
      accountType: 'free',
      passwordEncrypted: 'encrypted',
      cookiesJson: '{}',
      status: 'active',
    });
    const commandJobs = [
      makeJob('helper-version-cancel', 'queued', '2026-07-21T12:00:00.000Z'),
      makeJob('desktop-version-cancel', 'queued', '2026-07-21T12:01:00.000Z'),
      makeJob('helper-version-2fa', 'waiting_2fa', '2026-07-21T12:02:00.000Z'),
      makeJob('desktop-version-2fa', 'waiting_2fa', '2026-07-21T12:03:00.000Z'),
    ].map((job) => ({ ...job, accountId: commandAccountId }));
    commandJobs.forEach((job) => ctx.db.createJob(job));
    const submitTwoFASpy = vi.spyOn(pipeline, 'submitJobTwoFA').mockReturnValue(true);

    try {
      const legacyCancel = await request
        .post('/api/helper/jobs/helper-version-cancel/cancel')
        .set('x-sidelink-helper-token', helperToken)
        .send({
          expectedRevision: commandJobs[0].revision,
          expectedUpdatedAt: commandJobs[0].updatedAt,
        });
      expect(legacyCancel.status).toBeGreaterThanOrEqual(400);
      expect(ctx.db.getJob('helper-version-cancel')?.status).toBe('queued');

      const legacyTwoFA = await request
        .post('/api/helper/jobs/helper-version-2fa/2fa')
        .set('x-sidelink-helper-token', helperToken)
        .send({
          code: '123456',
          expectedRevision: commandJobs[2].revision,
          expectedUpdatedAt: commandJobs[2].updatedAt,
        });
      expect(legacyTwoFA.status).toBeGreaterThanOrEqual(400);
      expect(ctx.db.getJob('helper-version-2fa')?.status).toBe('waiting_2fa');

      for (const [surface, jobId] of [
        ['helper', 'helper-version-cancel'],
        ['install', 'desktop-version-cancel'],
      ] as const) {
        const job = ctx.db.getJob(jobId)!;
        const basePath = surface === 'helper' ? '/api/helper' : '/api/install';
        const commandPath = surface === 'helper' ? 'commands/cancel' : 'cancel';
        const stale = request.post(`${basePath}/jobs/${jobId}/${commandPath}`)
          .send({
            expectedRevision: job.revision - 1,
            expectedUpdatedAt: job.updatedAt,
          });
        if (surface === 'helper') stale.set('x-sidelink-helper-token', helperToken);
        else stale.set('Cookie', sessionCookie);
        const staleResponse = await stale;
        expect(staleResponse.status).toBe(409);
        expect(staleResponse.body.code).toBe('JOB_VERSION_MISMATCH');
        expect(ctx.db.getJob(jobId)?.status).toBe('queued');

        const exact = request.post(`${basePath}/jobs/${jobId}/${commandPath}`)
          .send({
            expectedRevision: job.revision,
            expectedUpdatedAt: job.updatedAt,
          });
        if (surface === 'helper') exact.set('x-sidelink-helper-token', helperToken);
        else exact.set('Cookie', sessionCookie);
        const exactResponse = await exact;
        expect(exactResponse.status).toBe(200);
        expect(ctx.db.getJob(jobId)?.status).toBe('failed');
      }

      for (const [surface, jobId] of [
        ['helper', 'helper-version-2fa'],
        ['install', 'desktop-version-2fa'],
      ] as const) {
        const job = ctx.db.getJob(jobId)!;
        const basePath = surface === 'helper' ? '/api/helper' : '/api/install';
        const commandPath = surface === 'helper' ? 'commands/2fa' : '2fa';
        const stale = request.post(`${basePath}/jobs/${jobId}/${commandPath}`)
          .send({
            code: '123456',
            expectedRevision: job.revision,
            expectedUpdatedAt: '2026-07-21T00:00:00.000Z',
          });
        if (surface === 'helper') stale.set('x-sidelink-helper-token', helperToken);
        else stale.set('Cookie', sessionCookie);
        const staleResponse = await stale;
        expect(staleResponse.status).toBe(409);
        expect(staleResponse.body.code).toBe('JOB_VERSION_MISMATCH');

        const exact = request.post(`${basePath}/jobs/${jobId}/${commandPath}`)
          .send({
            code: '123456',
            requestId: `request-of-${jobId}`,
            expectedRevision: job.revision,
            expectedUpdatedAt: job.updatedAt,
          });
        if (surface === 'helper') exact.set('x-sidelink-helper-token', helperToken);
        else exact.set('Cookie', sessionCookie);
        const exactResponse = await exact;
        expect(exactResponse.status).toBe(200);
      }
      expect(submitTwoFASpy).toHaveBeenCalledWith('helper-version-2fa', '123456', 'request-of-helper-version-2fa');
      expect(submitTwoFASpy).toHaveBeenCalledWith('desktop-version-2fa', '123456', 'request-of-desktop-version-2fa');
    } finally {
      submitTwoFASpy.mockRestore();
      for (const job of ctx.db.listJobs({ accountId: commandAccountId }, -1)) ctx.db.updateJob({ ...job, status: 'failed' });
      ctx.db.deleteAppleAccount(commandAccountId);
    }
  });

  it('projects poisoned job detail and idempotent install receipts through one allowlist', async () => {
    const poisonedJob = ctx.db.getJob('terminal-00')!;
    const idempotencyKey = 'helper-safe-poisoned-receipt';
    ctx.db.bindJobIdempotencyKey(
      poisonedJob.id,
      idempotencyKey,
      getInstallJobCommandFingerprint(poisonedJob),
    );

    const [detail, receipt] = await Promise.all([
      request.get(`/api/helper/jobs/${poisonedJob.id}`).set('x-sidelink-helper-token', helperToken),
      request.post('/api/helper/install')
        .set('x-sidelink-helper-token', helperToken)
        .set('Idempotency-Key', idempotencyKey)
        .send({
          accountId: poisonedJob.accountId,
          ipaId: poisonedJob.ipaId,
          deviceUdid: poisonedJob.deviceUdid,
          includeExtensions: poisonedJob.includeExtensions,
          bundleIdStrategy: poisonedJob.bundleIdStrategy,
        }),
    ]);

    expect(detail.status).toBe(200);
    expect(receipt.status).toBe(202);
    expectHelperSafeJob(detail.body.data);
    expectHelperSafeJob(receipt.body.data);
    expect(receipt.body.data).toEqual(detail.body.data);
  });

  it('allowlists refresh wrappers and replaces batch rejection reasons with safe text', async () => {
    const poisonedJob = ctx.db.getJob('terminal-00')!;
    const isolated = await localRequest(createApp(ctx));
    const triggerRefresh = vi.spyOn(ctx.scheduler, 'triggerRefresh');

    try {
      triggerRefresh.mockResolvedValueOnce({
        disposition: 'accepted',
        job: poisonedJob,
        installedAppId: 'RAW-INSTALLED-ID',
        error: 'RAW-REFRESH-ERROR',
      } as any);
      const refresh = await isolated.post('/api/helper/refresh')
        .set('x-sidelink-helper-token', helperToken)
        .send({ installId: 'installed-1' });

      expect(refresh.status).toBe(202);
      expect(Object.keys(refresh.body).sort()).toEqual(['data', 'ok']);
      expect(Object.keys(refresh.body.data).sort()).toEqual(['disposition', 'job']);
      expect(refresh.body.data.disposition).toBe('accepted');
      expectHelperSafeJob(refresh.body.data.job);
      expect(JSON.stringify(refresh.body)).not.toContain('RAW-INSTALLED-ID');
      expect(JSON.stringify(refresh.body)).not.toContain('RAW-REFRESH-ERROR');
      expect(refresh.body).not.toHaveProperty('install');

      triggerRefresh.mockReset();
      triggerRefresh.mockImplementation(async (installedAppId) => {
        if (installedAppId === 'installed-1') {
          return {
            disposition: 'accepted',
            job: poisonedJob,
            installedAppId: 'RAW-BATCH-INSTALLED-ID',
            error: 'RAW-BATCH-RECEIPT-ERROR',
          } as any;
        }
        throw new Error(
          `RAW-BATCH-REJECTION ${installedAppId} ${poisonedJob.deviceUdid} ${poisonedJob.accountId}`,
        );
      });
      // One more app still needs its review, so it is left out and counted.
      const apps = ctx.db.listInstalledAppsByStatus('active').map(app => ({ ...app, renewalRepairRequired: false }));
      const listApps = vi.spyOn(ctx.db, 'listInstalledAppsByStatus')
        .mockReturnValue([...apps, { ...apps[0], id: 'older-app', renewalRepairRequired: true }]);
      const batch = await isolated.post('/api/helper/refresh-all')
        .set('x-sidelink-helper-token', helperToken);
      listApps.mockRestore();

      expect(batch.status).toBe(202);
      expect(Object.keys(batch.body.data).sort()).toEqual([
        'alreadyRunning', 'errors', 'needsReview', 'receipts', 'skipped', 'triggered',
      ]);
      expect(batch.body.data).toMatchObject({
        triggered: 1,
        alreadyRunning: 0,
        needsReview: 1,
        skipped: 2,
        errors: ['The renewal did not start'],
      });
      expect(batch.body.data.receipts).toHaveLength(1);
      expect(Object.keys(batch.body.data.receipts[0]).sort()).toEqual(['disposition', 'job']);
      expectHelperSafeJob(batch.body.data.receipts[0].job);
      const serialized = JSON.stringify(batch.body);
      for (const forbidden of [
        'RAW-BATCH-INSTALLED-ID',
        'RAW-BATCH-RECEIPT-ERROR',
        'RAW-BATCH-REJECTION',
        poisonedJob.deviceUdid,
        poisonedJob.accountId,
      ]) {
        expect(serialized).not.toContain(forbidden);
      }
    } finally {
      triggerRefresh.mockRestore();
    }
  });

  it('publishes only explicit allowlisted payloads for every initial and live helper SSE event', async () => {
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP listener');
    const controller = new AbortController();

    try {
      const response = await fetch(`http://127.0.0.1:${address.port}/api/helper/events`, {
        headers: { 'x-sidelink-helper-token': helperToken },
        signal: controller.signal,
      });
      expect(response.status).toBe(200);
      expect(response.headers.get('x-ratelimit-limit'))
        .toBe(String(HELPER_RATE_LIMITS.authenticatedRead.maxTokens));
      expect(response.headers.get('x-sidelink-sse-connection-limit'))
        .toBe(String(HELPER_RATE_LIMITS.sseConnectionsPerToken));
      const stream = createSSEReader(response);
      expect(await stream.readUntil((events) => events.length >= 4)).toBe(true);
      expect(stream.events.slice(0, 4).map((event) => event.type)).toEqual([
        'ready', 'app-update', 'account-update', 'scheduler-update',
      ]);

      (ctx.devices as any).notifyListeners([{
        udid: 'RAW-SSE-DEVICE-ID',
        wifiAddress: 'RAW-SSE-ADDRESS',
      }]);
      (ctx.scheduler as any).listeners.forEach((listener: (snapshot: unknown) => void) => {
        listener({ lastError: 'RAW-SSE-SCHEDULER-ERROR' });
      });
      notifyInstalledAppsChanged([{
        ...ctx.db.listInstalledApps()[0],
        id: 'RAW-SSE-INSTALLED-ID',
        signedIpaPath: '/private/RAW-SSE-SIGNED-PATH.ipa',
        profileId: 'RAW-SSE-PROFILE-ID',
        certificateId: 'RAW-SSE-CERTIFICATE-ID',
      }]);
      (ctx.appleAccounts as any).notifyChange();

      expect(await stream.readUntil((events) => {
        const types = events.map((event) => event.type);
        return types.includes('device-update')
          && types.filter((type) => type === 'app-update').length >= 2
          && types.filter((type) => type === 'account-update').length >= 2
          && types.filter((type) => type === 'scheduler-update').length >= 3;
      })).toBe(true);

      const schedulerUpdatesBeforePipeline = stream.events.filter(
        (event) => event.type === 'scheduler-update',
      ).length;

      const job = await pipeline.startInstallPipeline(ctx.pipelineDeps, {
        accountId,
        ipaId: 'ipa-today',
        deviceUdid: 'device-one',
      });
      expect(await stream.readUntil((events) => {
        const types = events.map((event) => event.type);
        return types.includes('device-update')
          && types.filter((type) => type === 'app-update').length >= 2
          && types.filter((type) => type === 'account-update').length >= 2
          && types.filter((type) => type === 'scheduler-update').length >= 3
          && events.some((event) => event.type === 'job-update' && event.data.jobId === job.id)
          && events.some((event) => event.type === 'job-log' && event.data.jobId === job.id);
      })).toBe(true);

      for (const event of stream.events) {
        if (event.type === 'ready') {
          expect(Object.keys(event.data).sort()).toEqual(['connectedAt']);
          expect(Number.isFinite(Date.parse(event.data.connectedAt))).toBe(true);
        } else if (['device-update', 'scheduler-update', 'app-update', 'account-update'].includes(event.type)) {
          expect(Object.keys(event.data).sort()).toEqual(['changedAt']);
          expect(Number.isFinite(Date.parse(event.data.changedAt))).toBe(true);
        } else if (event.type === 'job-update') {
          expect(Object.keys(event.data).sort()).toEqual(['jobId', 'revision', 'status']);
        } else if (event.type === 'job-log') {
          expect(Object.keys(event.data).sort()).toEqual([
            'at', 'id', 'jobId', 'level', 'message', 'sequence', 'step',
          ]);
        } else {
          throw new Error(`Unexpected helper SSE event: ${event.type}`);
        }
      }

      const jobUpdate = stream.events.find((event) => (
        event.type === 'job-update' && event.data.jobId === job.id
      ));
      const jobLog = stream.events.find((event) => (
        event.type === 'job-log' && event.data.jobId === job.id
      ));
      expect(jobUpdate?.data.jobId).toBe(job.id);
      expect(jobLog?.data).toMatchObject({ jobId: job.id, sequence: 1, message: 'Waiting in line' });
      expect(stream.events.filter((event) => event.type === 'scheduler-update')).toHaveLength(
        schedulerUpdatesBeforePipeline,
      );

      const serialized = JSON.stringify(stream.events.map((event) => event.data));
      for (const forbidden of [
        accountId,
        'private-apple-email@example.com',
        'PRIVATE-TEAM-ID',
        'device-one',
        'ipa-today',
        'installed-1',
        'private-profile',
        'private-certificate',
        'RAW-SSE-DEVICE-ID',
        'RAW-SSE-ADDRESS',
        'RAW-SSE-SCHEDULER-ERROR',
        'RAW-SSE-INSTALLED-ID',
        'RAW-SSE-SIGNED-PATH',
        'RAW-SSE-PROFILE-ID',
        'RAW-SSE-CERTIFICATE-ID',
        'RAW-JOB-ERROR',
      ]) {
        expect(serialized).not.toContain(forbidden);
      }
      await stream.cancel();
    } finally {
      controller.abort();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('caps helper SSE per token, isolates invalid probes, and releases slots for reconnect and shutdown', async () => {
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP listener');
    const url = `http://127.0.0.1:${address.port}/api/helper/events`;
    const controllers: AbortController[] = [];

    const connect = async () => {
      const controller = new AbortController();
      controllers.push(controller);
      const response = await fetch(url, {
        headers: { 'x-sidelink-helper-token': helperToken },
        signal: controller.signal,
      });
      return { controller, response };
    };

    try {
      const connections = [];
      for (let index = 0; index < HELPER_RATE_LIMITS.sseConnectionsPerToken; index += 1) {
        const connection = await connect();
        expect(connection.response.status).toBe(200);
        connections.push(connection);
      }
      expect(activeSSEResponses.size).toBe(HELPER_RATE_LIMITS.sseConnectionsPerToken);

      const capped = await fetch(url, {
        headers: { 'x-sidelink-helper-token': helperToken },
      });
      expect(capped.status).toBe(429);
      expect(capped.headers.get('x-sidelink-sse-connection-limit'))
        .toBe(String(HELPER_RATE_LIMITS.sseConnectionsPerToken));
      expect(capped.headers.get('x-ratelimit-limit'))
        .toBe(String(HELPER_RATE_LIMITS.sseConnectionsPerToken));
      expect(capped.headers.get('x-ratelimit-remaining')).toBe('0');
      expect(capped.headers.get('retry-after')).toBe('1');
      expect(await capped.json()).toEqual({
        ok: false,
        code: 'RATE_LIMITED',
        error: 'SideLink is open too often on this iPhone. Close it and open it again.',
      });

      const invalid = await fetch(url, {
        headers: { 'x-sidelink-helper-token': 'invalid-at-sse-cap' },
      });
      expect(invalid.status).toBe(401);
      expect(invalid.headers.get('x-ratelimit-limit'))
        .toBe(String(HELPER_RATE_LIMITS.invalidToken.maxTokens));

      connections[0].controller.abort();
      await vi.waitFor(() => {
        expect(activeSSEResponses.size)
          .toBe(HELPER_RATE_LIMITS.sseConnectionsPerToken - 1);
      });
      const reconnected = await connect();
      expect(reconnected.response.status).toBe(200);

      closeAllSSE();
      expect(activeSSEResponses.size).toBe(0);
      const afterShutdownRelease = await connect();
      expect(afterShutdownRelease.response.status).toBe(200);
      afterShutdownRelease.controller.abort();
      await vi.waitFor(() => { expect(activeSSEResponses.size).toBe(0); });
    } finally {
      for (const controller of controllers) controller.abort();
      closeAllSSE();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('closes an established helper SSE stream synchronously when its token is rotated', async () => {
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP listener');
    const oldToken = helperToken;

    try {
      const response = await fetch(`http://127.0.0.1:${address.port}/api/helper/events`, {
        headers: { 'x-sidelink-helper-token': oldToken },
      });
      expect(response.status).toBe(200);
      const stream = createSSEReader(response);
      expect(await stream.readUntil((events) => events.length >= 4)).toBe(true);
      const eventCountBeforeRotation = stream.events.length;

      const pairing = createPairingCode(ctx);
      const replacement = consumePairingCode(ctx, pairing.code);
      expect(replacement).not.toBeNull();
      helperToken = replacement!.token;

      notifyInstalledAppsChanged(ctx.db.listInstalledApps());
      ctx.scheduler.updateConfig({ enabled: ctx.scheduler.getSnapshot().enabled });
      await stream.readToEnd();

      expect(stream.events).toHaveLength(eventCountBeforeRotation + 1);
      expect(stream.events.at(-1)).toEqual({
        type: 'authority-revoked',
        data: { reason: 'token_rotated' },
      });
      expect(Object.keys(stream.events.at(-1)!.data).sort()).toEqual(['reason']);
      expect((await request.get('/api/helper/today')
        .set('x-sidelink-helper-token', oldToken)).status).toBe(401);
      expect((await request.get('/api/helper/today')
        .set('x-sidelink-helper-token', helperToken)).status).toBe(200);
      expect(activeSSEResponses.size).toBe(0);

      const replacementStreamResponse = await fetch(
        `http://127.0.0.1:${address.port}/api/helper/events`,
        { headers: { 'x-sidelink-helper-token': helperToken } },
      );
      expect(replacementStreamResponse.status).toBe(200);
      await replacementStreamResponse.body!.cancel();
      await vi.waitFor(() => { expect(activeSSEResponses.size).toBe(0); });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('uses an allowlisted helper shutdown frame without changing the desktop shutdown contract', () => {
    expect(activeSSEResponses.size).toBe(0);
    const helper = {
      locals: { sidelinkSSEChannel: 'helper', sidelinkSSECleanup: vi.fn() },
      write: vi.fn(),
      end: vi.fn(),
      req: { socket: { destroy: vi.fn() } },
    } as any;
    const desktop = {
      locals: {},
      write: vi.fn(),
      end: vi.fn(),
      req: { socket: { destroy: vi.fn() } },
    } as any;
    activeSSEResponses.add(helper);
    activeSSEResponses.add(desktop);

    closeAllSSE();

    expect(helper.write).toHaveBeenCalledOnce();
    expect(helper.locals.sidelinkSSECleanup).toHaveBeenCalledOnce();
    expect(helper.write).toHaveBeenCalledWith(
      'event: close\ndata: {"reason":"server_shutdown"}\n\n',
    );
    expect(desktop.write).toHaveBeenCalledOnce();
    expect(desktop.write).toHaveBeenCalledWith(
      'event: close\ndata: "server-shutdown"\n\n',
    );
    expect(helper.end).toHaveBeenCalledOnce();
    expect(desktop.end).toHaveBeenCalledOnce();
    expect(helper.req.socket.destroy).toHaveBeenCalledOnce();
    expect(desktop.req.socket.destroy).toHaveBeenCalledOnce();
    expect(activeSSEResponses.size).toBe(0);
  });

  it('serves durable logs for the exact helper job and rejects an unknown job', async () => {
    const persisted = await request
      .get('/api/helper/jobs/terminal-00/logs')
      .set('x-sidelink-helper-token', helperToken);
    const missing = await request
      .get('/api/helper/jobs/not-a-job/logs')
      .set('x-sidelink-helper-token', helperToken);

    expect(persisted.status).toBe(200);
    expect(persisted.body.data).toEqual([
      expect.objectContaining({ id: 'raw-log', jobId: 'terminal-00', message: 'RAW-LOG-MESSAGE' }),
    ]);
    expect(Object.keys(persisted.body.data[0]).sort()).toEqual([
      'at', 'id', 'jobId', 'level', 'message', 'sequence', 'step',
    ]);
    expect(missing.status).toBe(404);
  });

  it('rate limits authenticated helper mutations more strictly than reads', async () => {
    let response: Awaited<ReturnType<typeof request.post>> | undefined;
    // Each second gives one back, and a busy computer needs longer than that.
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    for (let index = 0; index < 61; index += 1) {
      response = await request
        .post('/api/helper/jobs/not-a-job/commands/cancel')
        .set('x-sidelink-helper-token', helperToken)
        .send({
          expectedRevision: 0,
          expectedUpdatedAt: '2026-07-21T12:00:00.000Z',
        });
    }
    clock.mockRestore();

    expect(response?.status).toBe(429);
    expect(response?.headers['x-ratelimit-limit']).toBe('60');
    expect(response?.headers['retry-after']).toBeTruthy();
    expect(response?.body.error).toContain('Wait until something is done');
  });

  it('classifies every matched app-id sync path as a mutation and rejects HEAD without syncing', async () => {
    const isolated = await localRequest(createApp(ctx));
    const listAppIds = vi.fn(async () => []);
    const askApple = vi.spyOn(ctx.appleAccounts, 'withSavedSession')
      .mockImplementation(async (_accountId, work) => work({ listAppIds } as any));
    const appIdPaths = [
      '/api/helper/app-ids',
      '/api/helper/app-ids/',
      '/api/helper/APP-IDS',
    ];

    try {
      vi.setSystemTime(NOW);
      for (const routePath of appIdPaths) {
        const plainGet = await isolated.get(routePath)
          .set('x-sidelink-helper-token', helperToken);
        expect(plainGet.status, `GET ${routePath}`).toBe(200);
        expect(plainGet.headers['x-ratelimit-limit'], `GET ${routePath}`)
          .toBe(String(HELPER_RATE_LIMITS.authenticatedRead.maxTokens));

        const plainHead = await isolated.head(routePath)
          .set('x-sidelink-helper-token', helperToken);
        expect(plainHead.status, `HEAD ${routePath}`).toBe(200);
        expect(plainHead.headers['x-ratelimit-limit'], `HEAD ${routePath}`)
          .toBe(String(HELPER_RATE_LIMITS.authenticatedRead.maxTokens));
      }
      expect(listAppIds).not.toHaveBeenCalled();

      let expectedMutationRemaining = 60;
      for (const routePath of appIdPaths) {
        vi.setSystemTime(NOW);
        const rejectedHead = await isolated.head(`${routePath}?sync=true`)
          .set('x-sidelink-helper-token', helperToken);
        expectedMutationRemaining -= 1;
        expect(rejectedHead.status, `HEAD ${routePath}?sync=true`).toBe(405);
        expect(rejectedHead.headers.allow, `HEAD ${routePath}?sync=true`).toBe('GET');
        expect(rejectedHead.headers['x-ratelimit-limit'], `HEAD ${routePath}?sync=true`).toBe('60');
        expect(rejectedHead.headers['x-ratelimit-remaining'], `HEAD ${routePath}?sync=true`)
          .toBe(String(expectedMutationRemaining));
      }
      expect(listAppIds).not.toHaveBeenCalled();

      for (const routePath of appIdPaths) {
        vi.setSystemTime(NOW);
        const response = await isolated.get(`${routePath}?sync=true`)
          .set('x-sidelink-helper-token', helperToken);
        expectedMutationRemaining -= 1;
        expect(response.status, `GET ${routePath}?sync=true`).toBe(200);
        expect(response.headers['x-ratelimit-limit'], `GET ${routePath}?sync=true`).toBe('60');
        expect(response.headers['x-ratelimit-remaining'], `GET ${routePath}?sync=true`)
          .toBe(String(expectedMutationRemaining));
      }

      // Three rejected HEAD requests and three GET requests consumed six
      // mutation tokens, so only 54 more same-window syncs may be admitted.
      for (let index = 0; index < 54; index += 1) {
        vi.setSystemTime(NOW);
        const response = await isolated.get('/api/helper/app-ids?sync=true')
          .set('x-sidelink-helper-token', helperToken);
        expectedMutationRemaining -= 1;
        expect(response.status).toBe(200);
        expect(response.headers['x-ratelimit-limit']).toBe('60');
        expect(response.headers['x-ratelimit-remaining']).toBe(String(expectedMutationRemaining));
      }
      vi.setSystemTime(NOW);
      const limited = await isolated.get('/api/helper/app-ids?sync=true')
        .set('x-sidelink-helper-token', helperToken);
      expect(limited.status).toBe(429);
      expect(limited.headers['x-ratelimit-limit']).toBe('60');

      vi.setSystemTime(NOW);
      const plainAfterSyncLimit = await isolated.get('/api/helper/app-ids')
        .set('x-sidelink-helper-token', helperToken);
      expect(plainAfterSyncLimit.status).toBe(200);
      expect(plainAfterSyncLimit.headers['x-ratelimit-limit'])
        .toBe(String(HELPER_RATE_LIMITS.authenticatedRead.maxTokens));
      expect(listAppIds).toHaveBeenCalledTimes(57);
    } finally {
      askApple.mockRestore();
    }
  }, 20_000);
});
