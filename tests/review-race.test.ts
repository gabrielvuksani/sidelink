// The same review sent twice at the same moment, with the real list of jobs.
import fs from 'node:fs';
import AdmZip from 'adm-zip';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { awaitJobTerminal } from '../src/server/pipeline';
import { buildPlist } from '../src/server/utils/plist';
import { startTestServer, type TestServer } from './support/test-server';

let server: TestServer;
let appId: string;
let sha256: string;
let endJobs: () => void;
beforeEach(async () => {
  server = await startTestServer();
  const { ctx, request, phone } = server;
  const zip = new AdmZip();
  zip.addFile('Payload/Notes.app/Info.plist', Buffer.from(buildPlist({ CFBundleIdentifier: 'com.example.notes', CFBundleName: 'Notes', CFBundleShortVersionString: '1.2', CFBundleVersion: '7' })));
  const uploaded = await request.post('/api/helper/ipas/upload').set(phone).attach('ipa', zip.toBuffer(), 'Notes.ipa');
  const accountId = ctx.db.upsertAppleAccount({ appleId: 'owner@example.com', teamId: 'TEAM', teamName: 'Owner', accountType: 'free', status: 'active', passwordEncrypted: 'x', cookiesJson: '[]' });
  appId = ctx.db.upsertInstalledApp({ ipaId: uploaded.body.data.id, accountId, deviceUdid: 'phone-1', status: 'active', bundleId: 'com.sidelink.a.notes', originalBundleId: 'com.example.notes', appName: 'Notes', appVersion: '7',
    certificateId: 'c', profileId: 'p', signedIpaPath: '', installedAt: '2026-01-01T00:00:00.000Z', expiresAt: '2026-01-08T00:00:00.000Z', installRecipe: null });
  // The job starts and then waits for Apple, so it is under way for the whole test.
  vi.spyOn(ctx.devices, 'get').mockImplementation((udid) => ({ udid, name: udid }) as any);
  const end = new Promise<void>((resolve) => { endJobs = resolve; });
  vi.spyOn(ctx.appleAccounts, 'refreshAuth').mockImplementation(async () => { await end; throw new Error('end of the test'); });
  sha256 = (await request.get(`/api/install/apps/${appId}/repair`).set(server.page)).body.data.artifact.sha256;
});
afterEach(async () => {
  endJobs();
  for (const job of server.ctx.db.listJobs()) await awaitJobTerminal(server.ctx.db, job.id);
  // The job still puts its last lines away.
  await new Promise((resolve) => setTimeout(resolve, 20));
  vi.restoreAllMocks();
  server.close();
});

const send = (key: string, includeExtensions = false) => server.request.post(`/api/install/apps/${appId}/repair`)
  .set({ ...server.page, 'Idempotency-Key': key }).send({ includeExtensions, artifactSha256: sha256 });

it('gives both the same job', async () => {
  const answers = await Promise.all([send('one-key'), send('one-key'), send('one-key')]);
  expect(answers.map((answer) => answer.status)).toEqual([202, 202, 202]);
  expect(new Set(answers.map((answer) => answer.body.data.id)).size).toBe(1);
  expect(server.ctx.db.listJobs()).toHaveLength(1);
});

it('refuses the second when it is another request, or the same key with other choices', async () => {
  const answers = await Promise.all([send('one-key'), send('another-key'), send('one-key', true)]);
  expect(answers.map((answer) => answer.status).sort()).toEqual([202, 409, 409]);
  expect(server.ctx.db.listJobs()).toHaveLength(1);
});
