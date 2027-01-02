// ─── API Integration Tests ───────────────────────────────────────────
// Uses supertest to exercise Express routes against a real (temp) DB.
// No mocking — this is the closest we get to E2E without a browser.

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { createAppContext, type AppContext } from '../src/server/context';
import { createApp } from '../src/server/app';
import type supertest from 'supertest';
import { localRequest } from './support/local-request';
import type { Express } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { consumePairingCode, createPairingCode } from '../src/server/services/helper-pairing-service';
import { createEncryptionProvider } from './support/encryption';

let ctx: AppContext;
let app: Express;
let request: ReturnType<typeof supertest>;
let tmpDir: string;

// Admin credentials for testing
const ADMIN_USER = 'testadmin';
const ADMIN_PASS = 'TestPass123!';
let sessionCookie = '';

function seedTrackedApp(suffix: string, status: 'active' | 'deactivated' = 'active'): string {
  const accountId = ctx.db.upsertAppleAccount({
    appleId: `${suffix}@example.com`,
    teamId: `TEAM${suffix.toUpperCase()}`,
    teamName: `${suffix} Team`,
    accountType: 'free',
    passwordEncrypted: `enc-${suffix}`,
    cookiesJson: '[]',
    status: 'authenticated',
  });
  const ipaId = `ipa-${suffix}`;
  ctx.db.saveIpa({
    id: ipaId,
    filename: `${suffix}.ipa`,
    originalName: `${suffix}.ipa`,
    filePath: `/tmp/${suffix}.ipa`,
    fileSize: 1,
    bundleId: `com.demo.${suffix}`,
    bundleName: `${suffix} Demo`,
    bundleVersion: '1.0',
    bundleShortVersion: '1.0',
    minOsVersion: '16.0',
    iconData: null,
    entitlements: {},
    warnings: [],
    extensions: [],
    uploadedAt: new Date().toISOString(),
  });

  return ctx.db.upsertInstalledApp({
    accountId,
    deviceUdid: `device-${suffix}`,
    status,
    bundleId: `com.demo.${suffix}`,
    originalBundleId: `com.demo.${suffix}`,
    appName: `${suffix} Demo`,
    appVersion: '1.0',
    ipaId,
    profileId: `profile-${suffix}`,
    certificateId: `cert-${suffix}`,
    signedIpaPath: `/tmp/signed-${suffix}.ipa`,
    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    installedAt: new Date().toISOString(),
  });
}

beforeAll(async () => {
  // Create a temp directory for this test run
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-integration-'));

  ctx = createAppContext({
    dataDir: tmpDir,
    uploadDir: path.join(tmpDir, 'uploads'),
    encryption: createEncryptionProvider('integration-test-encryption-key-at-least-16'),
  });

  app = createApp(ctx);
  request = await localRequest(app);
});

afterAll(() => {
  ctx.shutdown();
  // Clean up temp directory
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ─── Health ──────────────────────────────────────────────────────────

describe('GET /api/health', () => {
  it('returns ok without authentication', async () => {
    const res = await request.get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.data.status).toBe('ok');
    expect(res.body.data.uptime).toBeGreaterThanOrEqual(0);
  });
});

describe('POST /api/system/pair', () => {
  it('exchanges a valid code without session authentication', async () => {
    const pairRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-pair-compatible-'));
    const pairContext = createAppContext({
      dataDir: pairRoot,
      uploadDir: path.join(pairRoot, 'uploads'),
      encryption: createEncryptionProvider('pair-compatible-test-secret'),
    });
    const pairRequest = await localRequest(createApp(pairContext));

    try {
      const pairing = createPairingCode(pairContext);
      const response = await pairRequest.post('/api/system/pair').send({ code: pairing.code });

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        ok: true,
        data: {
          token: expect.any(String),
          backendUrl: expect.any(String),
          serverName: expect.any(String),
          serverVersion: expect.any(String),
        },
      });
      expect(response.body.data.token).toHaveLength(64);
      expect(response.headers['x-ratelimit-limit']).toBe('8');
      expect(response.headers['x-ratelimit-remaining']).toBe('7');
    } finally {
      pairContext.shutdown();
      fs.rmSync(pairRoot, { recursive: true, force: true });
    }
  });

  it('rejects exhausted malformed and oversized bodies before parsing', async () => {
    const pairRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-pair-preparser-'));
    const pairContext = createAppContext({
      dataDir: pairRoot,
      uploadDir: path.join(pairRoot, 'uploads'),
      encryption: createEncryptionProvider('pair-preparser-test-secret'),
    });
    const pairRequest = await localRequest(createApp(pairContext));
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_774_694_400_000);

    try {
      for (let index = 0; index < 8; index += 1) {
        const response = await pairRequest.post('/api/system/pair').send({ code: '000000' });
        expect(response.status).toBe(401);
        expect(response.headers['x-ratelimit-limit']).toBe('8');
        expect(response.headers['x-ratelimit-remaining']).toBe(String(7 - index));
      }

      const malformed = await pairRequest.post('/api/system/pair')
        .set('Content-Type', 'application/json')
        .send('{');
      expect(malformed.status).toBe(429);
      expect(malformed.body.error).toBe('Too many tries to pair. Wait a few minutes.');
      expect(malformed.headers['x-ratelimit-limit']).toBe('8');
      expect(malformed.headers['x-ratelimit-remaining']).toBe('0');
      expect(malformed.headers['x-content-type-options']).toBe('nosniff');

      const oversized = JSON.stringify({ code: '0'.repeat(1024 + 1) });
      const tooLarge = await pairRequest.post('/api/system/pair')
        .set('Content-Type', 'application/json')
        .send(oversized);
      expect(tooLarge.status).toBe(429);
      expect(tooLarge.body.error).toBe('Too many tries to pair. Wait a few minutes.');
      expect(tooLarge.headers['x-ratelimit-limit']).toBe('8');
      expect(tooLarge.headers['x-ratelimit-remaining']).toBe('0');
      expect(tooLarge.headers['x-content-type-options']).toBe('nosniff');

      // Beyond the bounded discard ceiling, the server may flush the same 429
      // or intentionally close rather than waiting on an abusive sender.
      try {
        const abusive = await pairRequest.post('/api/system/pair')
          .set('Content-Type', 'application/json')
          .send(JSON.stringify({ code: '0'.repeat(1024 * 1024 + 1) }));
        expect(abusive.status).toBe(429);
        expect(abusive.headers['x-ratelimit-remaining']).toBe('0');
      } catch (error) {
        expect(['ECONNRESET', 'EPIPE']).toContain((error as NodeJS.ErrnoException).code);
      }
    } finally {
      nowSpy.mockRestore();
      pairContext.shutdown();
      fs.rmSync(pairRoot, { recursive: true, force: true });
    }
  });
});

// ─── Auth Flow ──────────────────────────────────────────────────────

describe('Auth routes', () => {
  describe('GET /api/auth/status', () => {
    it('shows setup not complete initially', async () => {
      const res = await request.get('/api/auth/status');
      expect(res.status).toBe(200);
      expect(res.body.data.setupComplete).toBe(false);
      expect(res.body.data.authenticated).toBe(false);
    });
  });

  describe('POST /api/auth/setup', () => {
    it('rejects empty body', async () => {
      const res = await request.post('/api/auth/setup').send({});
      expect(res.status).toBe(400);
    });

    it('rejects short password', async () => {
      const res = await request.post('/api/auth/setup').send({
        username: ADMIN_USER,
        password: 'short',
      });
      expect(res.status).toBe(400);
    });

    it('rejects invalid username characters', async () => {
      const res = await request.post('/api/auth/setup').send({
        username: 'bad user!@#',
        password: ADMIN_PASS,
      });
      expect(res.status).toBe(400);
    });

    it('creates admin account successfully', async () => {
      const res = await request.post('/api/auth/setup').send({
        username: ADMIN_USER,
        password: ADMIN_PASS,
      });
      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(res.body.data.userId).toBeTruthy();
      expect(res.body.data.expiresAt).toBeTruthy();
      expect(res.body.data).not.toHaveProperty('token');

      // Extract session cookie
      const cookies = res.headers['set-cookie'];
      if (cookies) {
        const cookieStr = Array.isArray(cookies) ? cookies[0] : cookies;
        sessionCookie = cookieStr.split(';')[0];
      }
    });

    it('prevents duplicate admin creation', async () => {
      const res = await request.post('/api/auth/setup').send({
        username: 'hacker',
        password: 'SomePass123!',
      });
      // 409 is the correct semantic — admin already exists is a conflict on
      // state, not an authentication failure. Prior 401 was a bug (the caller
      // was not authenticated, but the reason for refusing is the duplicate
      // admin, and setup is a pre-auth endpoint anyway).
      expect(res.status).toBe(409);
    });
  });

  describe('GET /api/auth/status (after setup)', () => {
    it('shows setup complete', async () => {
      const res = await request.get('/api/auth/status');
      expect(res.status).toBe(200);
      expect(res.body.data.setupComplete).toBe(true);
    });

    it('shows authenticated when cookie is present', async () => {
      const res = await request
        .get('/api/auth/status')
        .set('Cookie', sessionCookie);
      expect(res.status).toBe(200);
      expect(res.body.data.authenticated).toBe(true);
    });
  });

  describe('POST /api/auth/login', () => {
    it('rejects wrong password', async () => {
      const res = await request.post('/api/auth/login').send({
        username: ADMIN_USER,
        password: 'WrongPass123!',
      });
      expect(res.status).toBe(401);
    });

    it('logs in with correct credentials', async () => {
      const res = await request.post('/api/auth/login').send({
        username: ADMIN_USER,
        password: ADMIN_PASS,
      });
      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(res.body.data.userId).toBeTruthy();
      expect(res.body.data.expiresAt).toBeTruthy();
      expect(res.body.data).not.toHaveProperty('token');

      // Update session cookie
      const cookies = res.headers['set-cookie'];
      if (cookies) {
        const cookieStr = Array.isArray(cookies) ? cookies[0] : cookies;
        sessionCookie = cookieStr.split(';')[0];
      }
    });
  });

  describe('POST /api/auth/logout', () => {
    it('logs out successfully', async () => {
      // Reuse the existing session cookie (avoids consuming another rate-limit token)
      const res = await request
        .post('/api/auth/logout')
        .set('Cookie', sessionCookie);
      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);

      // Re-login so subsequent tests still have a valid session
      const loginRes = await request.post('/api/auth/login').send({
        username: ADMIN_USER,
        password: ADMIN_PASS,
      });
      const cookies = loginRes.headers['set-cookie'];
      if (cookies) {
        const cookieStr = Array.isArray(cookies) ? cookies[0] : cookies;
        sessionCookie = cookieStr.split(';')[0];
      }
    });
  });
});

// ─── Protected Routes (require auth) ────────────────────────────────

describe('Protected routes', () => {
  it('rejects unauthenticated requests to /api/devices', async () => {
    const res = await request.get('/api/devices');
    expect(res.status).toBe(401);
  });

  it('rejects unauthenticated requests to /api/system/dashboard', async () => {
    const res = await request.get('/api/system/dashboard');
    expect(res.status).toBe(401);
  });
});

// ─── Dashboard ──────────────────────────────────────────────────────

describe('GET /api/system/dashboard', () => {
  it('returns full dashboard state', async () => {
    const res = await request
      .get('/api/system/dashboard')
      .set('Cookie', sessionCookie);
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.data).toHaveProperty('accounts');
    expect(res.body.data).toHaveProperty('devices');
    expect(res.body.data).toHaveProperty('ipas');
    expect(res.body.data).toHaveProperty('jobs');
    expect(res.body.data).toHaveProperty('installedApps');
    expect(res.body.data).toHaveProperty('scheduler');
    expect(Array.isArray(res.body.data.accounts)).toBe(true);
    expect(Array.isArray(res.body.data.devices)).toBe(true);
  });
});

// ─── Devices ────────────────────────────────────────────────────────

describe('GET /api/devices', () => {
  it('returns device list (may be empty)', async () => {
    const res = await request
      .get('/api/devices')
      .set('Cookie', sessionCookie);
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(Array.isArray(res.body.data)).toBe(true);
  });
});

// ─── IPAs ───────────────────────────────────────────────────────────

describe('IPA routes', () => {
  it('returns empty IPA list', async () => {
    const res = await request
      .get('/api/ipas')
      .set('Cookie', sessionCookie);
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.data).toEqual([]);
  });

  it('rejects non-IPA upload', async () => {
    const res = await request
      .post('/api/ipas/upload')
      .set('Cookie', sessionCookie)
      .attach('ipa', Buffer.from('not a real file'), 'test.txt');
    // Should reject because the file doesn't have .ipa extension
    expect(res.status).toBeGreaterThanOrEqual(400);
  });
});

// ─── Apple Accounts ─────────────────────────────────────────────────

describe('Apple account routes', () => {
  it('returns empty account list', async () => {
    const res = await request
      .get('/api/apple/accounts')
      .set('Cookie', sessionCookie);
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.data).toEqual([]);
  });

  it('rejects sign-in with invalid email', async () => {
    const res = await request
      .post('/api/apple/signin')
      .set('Cookie', sessionCookie)
      .send({ email: 'not-an-email', password: 'test123' });
    expect(res.status).toBe(400);
  });
});

// ─── Install Routes ─────────────────────────────────────────────────

describe('Install routes', () => {
  it('rejects install with missing fields', async () => {
    const res = await request
      .post('/api/install')
      .set('Cookie', sessionCookie)
      .send({});
    expect(res.status).toBe(400);
  });

  it('returns empty job list', async () => {
    const res = await request
      .get('/api/install/jobs')
      .set('Cookie', sessionCookie);
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(Array.isArray(res.body.data)).toBe(true);
  });

  it('returns empty installed apps list', async () => {
    const res = await request
      .get('/api/install/apps')
      .set('Cookie', sessionCookie);
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(Array.isArray(res.body.data)).toBe(true);
  });

  it('keeps installs separate when the same app is tracked by different accounts', async () => {
    const accountOneId = ctx.db.upsertAppleAccount({
      appleId: 'alpha@example.com',
      teamId: 'TEAMALPHA1',
      teamName: 'Alpha Team',
      accountType: 'free',
      passwordEncrypted: 'enc-a',
      cookiesJson: '[]',
      status: 'authenticated',
    });
    const accountTwoId = ctx.db.upsertAppleAccount({
      appleId: 'beta@example.com',
      teamId: 'TEAMBETA22',
      teamName: 'Beta Team',
      accountType: 'free',
      passwordEncrypted: 'enc-b',
      cookiesJson: '[]',
      status: 'authenticated',
    });

    ctx.db.saveIpa({
      id: 'ipa-shared',
      filename: 'shared.ipa',
      originalName: 'shared.ipa',
      filePath: '/tmp/shared.ipa',
      fileSize: 1,
      bundleId: 'com.demo.shared',
      bundleName: 'Shared Demo',
      bundleVersion: '1.0',
      bundleShortVersion: '1.0',
      minOsVersion: '16.0',
      iconData: null,
      entitlements: {},
      warnings: [],
      extensions: [],
      uploadedAt: new Date('2026-03-08T00:00:00.000Z').toISOString(),
    });

    ctx.db.upsertInstalledApp({
      accountId: accountOneId,
      deviceUdid: 'device-shared',
      status: 'active',
      bundleId: 'com.demo.shared',
      originalBundleId: 'com.demo.shared',
      appName: 'Shared Demo',
      appVersion: '1.0',
      ipaId: 'ipa-shared',
      profileId: 'profile-a',
      certificateId: 'cert-a',
      signedIpaPath: '/tmp/shared-a.ipa',
      expiresAt: new Date('2026-03-15T00:00:00.000Z').toISOString(),
      installedAt: new Date('2026-03-08T00:00:00.000Z').toISOString(),
    });

    ctx.db.upsertInstalledApp({
      accountId: accountTwoId,
      deviceUdid: 'device-shared',
      status: 'active',
      bundleId: 'com.demo.shared',
      originalBundleId: 'com.demo.shared',
      appName: 'Shared Demo',
      appVersion: '1.0',
      ipaId: 'ipa-shared',
      profileId: 'profile-b',
      certificateId: 'cert-b',
      signedIpaPath: '/tmp/shared-b.ipa',
      expiresAt: new Date('2026-03-16T00:00:00.000Z').toISOString(),
      installedAt: new Date('2026-03-08T01:00:00.000Z').toISOString(),
    });

    const res = await request
      .get('/api/install/apps')
      .set('Cookie', sessionCookie);

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ accountId: accountOneId, deviceUdid: 'device-shared', bundleId: 'com.demo.shared' }),
        expect.objectContaining({ accountId: accountTwoId, deviceUdid: 'device-shared', bundleId: 'com.demo.shared' }),
      ]),
    );

    const matching = res.body.data.filter((app: any) =>
      app.deviceUdid === 'device-shared' && app.bundleId === 'com.demo.shared',
    );
    expect(matching).toHaveLength(2);
  });

  it('takes an early renewal only as an explicit true', async () => {
    const installedAppId = seedTrackedApp('early');
    const refresh = (body: object) => request.post(`/api/system/scheduler/refresh/${installedAppId}`)
      .set('Cookie', sessionCookie).send(body);
    expect((await refresh({ renewEarly: 'yes' })).status).toBe(400);
    const accepted = await refresh({ renewEarly: true });
    expect(accepted.status).toBe(202);
    expect(accepted.body.data.job).toMatchObject({ operation: 'refresh', renewEarly: true });
    expect(ctx.db.getJob(accepted.body.data.job.id)).toMatchObject({ renewEarly: true });
  });

  it('returns 202 acceptance receipts without fabricating refresh success', async () => {
    const installedAppId = seedTrackedApp('receipt');

    const systemRes = await request
      .post(`/api/system/scheduler/refresh/${installedAppId}`)
      .set('Cookie', sessionCookie);

    expect(systemRes.status).toBe(202);
    expect(systemRes.body.data).toMatchObject({
      disposition: 'accepted',
      job: { status: 'queued' },
    });

    const pair = createPairingCode(ctx);
    const paired = consumePairingCode(ctx, pair.code);
    expect(paired).not.toBeNull();

    const helperRes = await request
      .post('/api/helper/refresh')
      .set('x-sidelink-helper-token', paired!.token)
      .send({ installId: installedAppId });

    expect(helperRes.status).toBe(202);
    expect(['accepted', 'already_running']).toContain(helperRes.body.data.disposition);
    expect(helperRes.body).not.toHaveProperty('install');
    expect(Object.keys(helperRes.body).sort()).toEqual(['data', 'ok']);
    expect(Object.keys(helperRes.body.data).sort()).toEqual(['disposition', 'job']);
    expect(Object.keys(helperRes.body.data.job).sort()).toEqual([
      'createdAt', 'currentStep', 'detail', 'eligibleCommands', 'id', 'operation', 'outcome', 'outcomeReason',
      'revision', 'status', 'steps', 'title', 'updatedAt',
    ]);
    expect(helperRes.body.data.job).toMatchObject({
      title: 'Renew receipt Demo',
      detail: 'Waiting in line',
      operation: 'refresh',
      status: 'queued',
      currentStep: null,
      eligibleCommands: ['cancel'],
    });
    const serializedHelperReceipt = JSON.stringify(helperRes.body);
    expect(serializedHelperReceipt).not.toContain(installedAppId);
    expect(serializedHelperReceipt).not.toContain('device-receipt');
    expect(serializedHelperReceipt).not.toContain('com.demo.receipt');
    expect(serializedHelperReceipt).not.toContain('lastFailureReason');
  });

  it('keeps a reactivated app deactivated when its pipeline fails', async () => {
    const installedAppId = seedTrackedApp('reactivation', 'deactivated');

    const res = await request
      .post(`/api/install/apps/${installedAppId}/reactivate`)
      .set('Cookie', sessionCookie);

    expect(res.status).toBe(202);
    expect(res.body.data.status).toBe('queued');
    expect(ctx.db.getInstalledApp(installedAppId)?.status).toBe('deactivated');

    await expect.poll(() => ctx.db.getJob(res.body.data.id)?.status).toBe('failed');
    expect(ctx.db.getInstalledApp(installedAppId)?.status).toBe('deactivated');
  });
});

describe('Helper job idempotency', () => {
  it('replays install, refresh, and reactivation jobs and rejects malformed or conflicting keys', async () => {
    const accountId = ctx.db.upsertAppleAccount({
      appleId: 'helper-idempotency@example.com',
      teamId: 'TEAMIDEMPOTENT',
      teamName: 'Helper Idempotency Team',
      accountType: 'free',
      passwordEncrypted: 'encrypted',
      cookiesJson: '[]',
      status: 'active',
    });
    ctx.db.saveIpa({
      id: 'ipa-helper-idempotency',
      filename: 'helper-idempotency.ipa',
      originalName: 'helper-idempotency.ipa',
      filePath: '/tmp/helper-idempotency.ipa',
      fileSize: 1,
      bundleId: 'com.demo.helper-idempotency',
      bundleName: 'Helper Idempotency',
      bundleVersion: '1.0',
      bundleShortVersion: '1.0',
      minOsVersion: '16.0',
      iconData: null,
      entitlements: {},
      warnings: [],
      extensions: [],
      uploadedAt: new Date().toISOString(),
    });
    const refreshInstallId = seedTrackedApp('helper-refresh');
    const otherRefreshInstallId = seedTrackedApp('helper-refresh-other');
    const reactivationInstallId = seedTrackedApp('helper-reactivation', 'deactivated');
    const pair = createPairingCode(ctx);
    const paired = consumePairingCode(ctx, pair.code);
    expect(paired).not.toBeNull();
    const helperToken = paired!.token;

    const getDevice = vi.spyOn(ctx.devices, 'get').mockImplementation((udid: string) => ({
      udid,
      name: 'Idempotency iPhone',
      productType: 'iPhone17,1',
      productVersion: '18.0',
      connectionType: 'usb',
      paired: true,
    } as any));
    const refreshAuth = vi.spyOn(ctx.appleAccounts, 'refreshAuth')
      .mockRejectedValue(new Error('Stop idempotency integration pipeline after durable enqueue'));

    const installBody = {
      accountId,
      ipaId: 'ipa-helper-idempotency',
      deviceUdid: 'device-helper-idempotency',
      includeExtensions: false,
      bundleIdStrategy: 'randomized',
      customDisplayName: 'Helper Demo',
    };

    try {
      const expectSafeJob = (job: any) => {
        expect(Object.keys(job).sort()).toEqual([
          'createdAt', 'currentStep', 'detail', 'eligibleCommands', 'id', 'operation', 'outcome', 'outcomeReason',
          'revision', 'status', 'steps', 'title', 'updatedAt',
        ]);
        expect(JSON.stringify(job)).not.toContain('device-helper-idempotency');
        expect(JSON.stringify(job)).not.toContain('ipa-helper-idempotency');
        expect(JSON.stringify(job)).not.toContain(accountId);
      };
      const install = await request
        .post('/api/helper/install')
        .set('x-sidelink-helper-token', helperToken)
        .set('Idempotency-Key', 'helper-install-request')
        .send(installBody);
      const installReplay = await request
        .post('/api/helper/install')
        .set('x-sidelink-helper-token', helperToken)
        .set('Idempotency-Key', 'helper-install-request')
        .send(installBody);
      const installConflict = await request
        .post('/api/helper/install')
        .set('x-sidelink-helper-token', helperToken)
        .set('Idempotency-Key', 'helper-install-request')
        .send({ ...installBody, includeExtensions: true });

      expect(install.status).toBe(202);
      expect(installReplay.status).toBe(202);
      expectSafeJob(install.body.data);
      expectSafeJob(installReplay.body.data);
      expect(installReplay.body.data.id).toBe(install.body.data.id);
      expect(installConflict.status).toBe(409);
      const installByKey = await request
        .get('/api/helper/jobs/by-key/helper-install-request')
        .set('x-sidelink-helper-token', helperToken);
      expectSafeJob(installByKey.body.data);
      expect(installByKey.body.data.id).toBe(install.body.data.id);

      const refresh = await request
        .post('/api/helper/refresh')
        .set('x-sidelink-helper-token', helperToken)
        .set('Idempotency-Key', 'helper-refresh-request')
        .send({ installId: refreshInstallId });
      const refreshReplay = await request
        .post('/api/helper/refresh')
        .set('x-sidelink-helper-token', helperToken)
        .set('Idempotency-Key', 'helper-refresh-request')
        .send({ installId: refreshInstallId });
      const refreshConflict = await request
        .post('/api/helper/refresh')
        .set('x-sidelink-helper-token', helperToken)
        .set('Idempotency-Key', 'helper-refresh-request')
        .send({ installId: otherRefreshInstallId });

      expect(refresh.status).toBe(202);
      expect(refreshReplay.status).toBe(202);
      expectSafeJob(refresh.body.data.job);
      expectSafeJob(refreshReplay.body.data.job);
      expect(refreshReplay.body.data.job.id).toBe(refresh.body.data.job.id);
      expect(refreshConflict.status).toBe(409);

      const reactivation = await request
        .post(`/api/helper/apps/${reactivationInstallId}/reactivate`)
        .set('x-sidelink-helper-token', helperToken)
        .set('Idempotency-Key', 'helper-reactivation-request');
      const reactivationReplay = await request
        .post(`/api/helper/apps/${reactivationInstallId}/reactivate`)
        .set('x-sidelink-helper-token', helperToken)
        .set('Idempotency-Key', 'helper-reactivation-request');
      const reactivationConflict = await request
        .post('/api/helper/refresh')
        .set('x-sidelink-helper-token', helperToken)
        .set('Idempotency-Key', 'helper-reactivation-request')
        .send({ installId: reactivationInstallId });

      expect(reactivation.status).toBe(202);
      expect(reactivationReplay.status).toBe(202);
      expectSafeJob(reactivation.body.data);
      expectSafeJob(reactivationReplay.body.data);
      expect(reactivationReplay.body.data.id).toBe(reactivation.body.data.id);
      expect(reactivationConflict.status).toBe(409);

      const malformedRequests = await Promise.all([
        request.post('/api/helper/install')
          .set('x-sidelink-helper-token', helperToken)
          .set('Idempotency-Key', 'contains spaces')
          .send(installBody),
        request.post('/api/helper/refresh')
          .set('x-sidelink-helper-token', helperToken)
          .set('Idempotency-Key', 'contains spaces')
          .send({ installId: refreshInstallId }),
        request.post(`/api/helper/apps/${reactivationInstallId}/reactivate`)
          .set('x-sidelink-helper-token', helperToken)
          .set('Idempotency-Key', 'contains spaces'),
      ]);
      expect(malformedRequests.map((response) => response.status)).toEqual([400, 400, 400]);

      const createdJobIds = [
        install.body.data.id,
        refresh.body.data.job.id,
        reactivation.body.data.id,
      ];
      await expect.poll(() => createdJobIds.every((jobId) => {
        const status = ctx.db.getJob(jobId)?.status;
        return status === 'completed' || status === 'failed';
      })).toBe(true);

      ctx.db.deleteIpa('ipa-helper-idempotency');
      ctx.db.deleteInstalledApp(refreshInstallId);
      ctx.db.deleteInstalledApp(reactivationInstallId);
      const terminalReplays = await Promise.all([
        request.post('/api/helper/install').set('x-sidelink-helper-token', helperToken)
          .set('Idempotency-Key', 'helper-install-request').send(installBody),
        request.post('/api/helper/refresh').set('x-sidelink-helper-token', helperToken)
          .set('Idempotency-Key', 'helper-refresh-request').send({ installId: refreshInstallId }),
        request.post(`/api/helper/apps/${reactivationInstallId}/reactivate`)
          .set('x-sidelink-helper-token', helperToken)
          .set('Idempotency-Key', 'helper-reactivation-request'),
      ]);
      expect(terminalReplays[0].body.data.id).toBe(createdJobIds[0]);
      expect(terminalReplays[1].body.data.job.id).toBe(createdJobIds[1]);
      expect(terminalReplays[2].body.data.id).toBe(createdJobIds[2]);
      expectSafeJob(terminalReplays[0].body.data);
      expectSafeJob(terminalReplays[1].body.data.job);
      expectSafeJob(terminalReplays[2].body.data);
      expect(JSON.stringify(terminalReplays.map((response) => response.body)))
        .not.toContain('Stop idempotency integration pipeline');

      const sourceDeletedJob = await request
        .get(`/api/helper/jobs/${createdJobIds[0]}`)
        .set('x-sidelink-helper-token', helperToken);
      expect(sourceDeletedJob.status).toBe(200);
      expect(sourceDeletedJob.body.data.id).toBe(createdJobIds[0]);
      expectSafeJob(sourceDeletedJob.body.data);
      expect(sourceDeletedJob.body.data).not.toHaveProperty('ipaId');
    } finally {
      getDevice.mockRestore();
      refreshAuth.mockRestore();
    }
  });
});

// ─── Logs ───────────────────────────────────────────────────────────

describe('Log routes', () => {
  it('returns log entries', async () => {
    const res = await request
      .get('/api/system/logs')
      .set('Cookie', sessionCookie);
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(Array.isArray(res.body.data)).toBe(true);
  });

  it('supports limit parameter', async () => {
    const res = await request
      .get('/api/system/logs?limit=5')
      .set('Cookie', sessionCookie);
    expect(res.status).toBe(200);
    expect(res.body.data.length).toBeLessThanOrEqual(5);
  });

  it('clears logs', async () => {
    const res = await request
      .delete('/api/system/logs')
      .set('Cookie', sessionCookie);
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
  });
});

// ─── Scheduler ──────────────────────────────────────────────────────

describe('Scheduler routes', () => {
  it('returns scheduler snapshot', async () => {
    const res = await request
      .get('/api/system/scheduler')
      .set('Cookie', sessionCookie);
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.data).toHaveProperty('running');
  });

  it('reconciles a durable terminal refresh when the scheduler starts', () => {
    const installedAppId = seedTrackedApp('restart-reconcile');
    const installedApp = ctx.db.getInstalledApp(installedAppId)!;
    const now = new Date().toISOString();
    const jobId = 'job-restart-reconcile';
    ctx.db.createJob({
      id: jobId,
      accountId: installedApp.accountId,
      ipaId: installedApp.ipaId,
      deviceUdid: installedApp.deviceUdid,
      includeExtensions: false,
      bundleIdStrategy: 'randomized',
      customDisplayName: null,
      receiptAppName: installedApp.appName,
      operation: 'refresh',
      installedAppId,
      outcomeReconciledAt: null,
      status: 'failed',
      currentStep: 'install',
      steps: [],
      error: 'SideLink was restarted in the middle of this. Start it again.',
      revision: 0,
      createdAt: now,
      updatedAt: now,
    });

    expect(ctx.db.listUnreconciledRefreshJobs().map((job) => job.id)).toContain(jobId);

    const wasEnabled = ctx.scheduler.getSnapshot().enabled;
    ctx.scheduler.updateConfig({ enabled: false });
    ctx.scheduler.start();

    expect(ctx.db.listUnreconciledRefreshJobs().map((job) => job.id)).not.toContain(jobId);
    expect(ctx.db.getJob(jobId)?.outcomeReconciledAt).toEqual(expect.any(String));
    expect(ctx.scheduler.getAutoRefreshStates().find((state) => state.installedAppId === installedAppId)?.lastError)
      .toBe('SideLink was restarted in the middle of this. Start it again.');
    ctx.scheduler.stop();
    ctx.scheduler.updateConfig({ enabled: wasEnabled });
  });
});

// ─── Security Headers ───────────────────────────────────────────────

describe('Security headers', () => {
  it('sets CSP on all responses', async () => {
    const res = await request.get('/api/health');
    expect(res.headers['content-security-policy']).toContain("default-src 'self'");
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
  });

  it('sets no-store cache control on API routes', async () => {
    const res = await request.get('/api/health');
    expect(res.headers['cache-control']).toBe('no-store');
  });
});

// ─── Rate Limiting ──────────────────────────────────────────────────

describe('Rate limiting headers', () => {
  it('includes rate limit headers on general API routes', async () => {
    // Use an authenticated general-rate-limited endpoint (not auth, which may be exhausted)
    const res = await request
      .get('/api/devices')
      .set('Cookie', sessionCookie);
    expect(res.headers['x-ratelimit-limit']).toBeTruthy();
    expect(res.headers['x-ratelimit-remaining']).toBeDefined();
  });
});

// ─── Password Change ────────────────────────────────────────────────

describe('POST /api/auth/password', () => {
  it('rejects wrong current password', async () => {
    const res = await request
      .post('/api/auth/password')
      .set('Cookie', sessionCookie)
      .send({
        currentPassword: 'WrongOld123!',
        newPassword: 'NewPass456!',
      });
    // Should fail (wrong current password)
    expect(res.status).toBeGreaterThanOrEqual(400);
  });
});

// ─── 404 Handling ───────────────────────────────────────────────────

describe('Unknown routes', () => {
  it('returns HTML for non-API unknown routes (SPA fallback)', async () => {
    const res = await request.get('/some/nonexistent/page');
    // SPA fallback serves index.html or 404 depending on whether client is built
    expect([200, 404]).toContain(res.status);
  });
});

describe('installed-app removal preserves the documented route semantics', () => {
  it.each([
    { surface: 'install', force: true, uninstalls: false },
    { surface: 'install', force: false, uninstalls: true },
    { surface: 'helper', force: false, uninstalls: false },
  ])('$surface deletion force=$force takes the app off the device only when asked, and deletes no file', async ({ surface, force, uninstalls }) => {
    const id = seedTrackedApp(`forget-${surface}-${force}`);
    const artifactPath = path.join(tmpDir, `retained-${surface}-${force}.ipa`);
    fs.writeFileSync(artifactPath, 'retained signed artifact');
    ctx.db.prepare('UPDATE installed_apps SET signed_ipa_path = ? WHERE id = ?').run(artifactPath, id);
    const uninstall = vi.spyOn(ctx.devices, 'uninstallApp').mockResolvedValue(undefined);
    try {
      const operation = request.delete(`/api/${surface}/apps/${id}${force ? '?force=1' : ''}`);
      if (surface === 'helper') {
        const pair = createPairingCode(ctx);
        operation.set('x-sidelink-helper-token', consumePairingCode(ctx, pair.code)!.token);
      } else {
        operation.set('Cookie', sessionCookie);
      }
      const response = await operation;
      expect(response.status).toBe(200);
      expect(response.body.ok).toBe(true);
      expect(ctx.db.getInstalledApp(id)).toBeNull();
      expect(uninstall).toHaveBeenCalledTimes(uninstalls ? 1 : 0);
      expect(fs.existsSync(artifactPath)).toBe(true);
    } finally {
      uninstall.mockRestore();
    }
  });
});
