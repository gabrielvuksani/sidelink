// A file that is in Library stays there, whatever goes wrong while SideLink connects apps to it.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi, type MockInstance } from 'vitest';
import { writeApp } from './support/app-file';
import { startTestServer, type TestServer } from './support/test-server';

let server: TestServer;
let file: Buffer;
beforeEach(async () => {
  server = await startTestServer();
  const made = path.join(server.root, 'made.ipa');
  writeApp(made, 'Notes', { CFBundleIdentifier: 'com.example.notes', CFBundleShortVersionString: '1.2', CFBundleVersion: '7' });
  file = fs.readFileSync(made);
});
afterEach(() => {
  vi.restoreAllMocks();
  server.close();
});

const full = () => Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' });
const byPhone = () => Object.fromEntries(server.ctx.db.listInstalledApps().map((app) => [app.deviceUdid, app.ipaId]));
/** Two phones with the same app, whose file was deleted in Library. */
async function withoutTheirFile(): Promise<void> {
  const { db, ipas, uploadDir } = server.ctx;
  const accountId = db.upsertAppleAccount({ appleId: 'owner@example.com', teamId: 'TEAM', teamName: 'Personal', accountType: 'free', status: 'active', passwordEncrypted: 'x', cookiesJson: '[]' });
  fs.writeFileSync(path.join(uploadDir, 'first.ipa'), file);
  const ipa = await ipas.processUpload(path.join(uploadDir, 'first.ipa'), 'Notes.ipa');
  for (const deviceUdid of ['phone-1', 'phone-2']) {
    db.upsertInstalledApp({
      ipaId: ipa.id, accountId, deviceUdid, status: 'active', bundleId: 'com.saved', originalBundleId: ipa.bundleId, appName: 'Notes', appVersion: '1.2', certificateId: 'c', profileId: 'p', signedIpaPath: '',
      installedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      installRecipe: {
        version: 1, accountId, teamId: 'TEAM', deviceUdid, originalBundleId: ipa.bundleId, effectiveBundleId: 'com.saved', bundleIdStrategy: 'randomized', includeExtensions: false, extensions: [],
        customDisplayName: null, displayName: 'Notes', entitlementPolicy: 'profile-constrained-v1',
        artifact: { ipaId: ipa.id, sha256: createHash('sha256').update(file).digest('hex'), bundleVersion: '7', bundleShortVersion: '1.2' },
      },
    });
  }
  await ipas.delete(ipa.id);
  expect(byPhone()).toEqual({ 'phone-1': null, 'phone-2': null });
}
/** What was put off for a minute happens now. */
function oneMinuteLater(timers: MockInstance<typeof setTimeout>): void {
  const late = timers.mock.calls.filter(([, ms]) => ms === 60_000);
  expect(late).toHaveLength(1);
  (late[0][0] as () => void)();
}

it.each([
  ['the page', '/api/ipas/upload', () => server.page, 'phone-1'], ['the page', '/api/ipas/upload', () => server.page, 'phone-2'],
  ['the iPhone app', '/api/helper/ipas/upload', () => server.phone, 'phone-1'], ['the iPhone app', '/api/helper/ipas/upload', () => server.phone, 'phone-2'],
])('from %s: it is kept, the other app gets it at once, and this one a little later: %s %#', async (_who, url, headers, fails) => {
  await withoutTheirFile();
  const { db } = server.ctx;
  const timers = vi.spyOn(globalThis, 'setTimeout');
  const connect = db.reconnectInstalledApp.bind(db);
  let isFull = true;
  vi.spyOn(db, 'reconnectInstalledApp').mockImplementation((app, recipe) => {
    if (isFull && recipe.deviceUdid === fails) throw full();
    connect(app, recipe);
  });
  const answer = await server.request.post(url).set(headers()).attach('ipa', file, 'Notes.ipa');
  expect(answer.status).toBe(200);
  const { id, filePath } = db.listIpas()[0];
  expect(answer.body.data.id).toBe(id);
  expect(fs.readFileSync(filePath).equals(file)).toBe(true);
  expect(byPhone()).toEqual({ 'phone-1': id, 'phone-2': id, [fails]: null });

  isFull = false;
  oneMinuteLater(timers);
  await vi.waitFor(() => expect(byPhone()).toEqual({ 'phone-1': id, 'phone-2': id }));
  expect(fs.existsSync(filePath)).toBe(true);
});

it('is kept also when the list of apps cannot be read, and a start or a deletion does not fail for that', async () => {
  await withoutTheirFile();
  const { db, ipas } = server.ctx;
  const timers = vi.spyOn(globalThis, 'setTimeout');
  const read = vi.spyOn(db, 'listAppsWithoutTheirFile').mockImplementation(() => { throw full(); });
  const answer = await server.request.post('/api/ipas/upload').set(server.page).attach('ipa', file, 'Notes.ipa');
  expect(answer.status).toBe(200);
  expect(fs.existsSync(db.listIpas()[0].filePath)).toBe(true);
  // As both starts call it, and as Delete ends.
  timers.mockClear();
  await expect(ipas.reconnectApps()).resolves.toBeUndefined();
  read.mockRestore();
  oneMinuteLater(timers);
  await vi.waitFor(() => expect(Object.values(byPhone())).toEqual([answer.body.data.id, answer.body.data.id]));
});

it('is deleted only when it never came into Library', async () => {
  const before = fs.readdirSync(server.ctx.uploadDir);
  vi.spyOn(server.ctx.db, 'saveIpa').mockImplementation(() => { throw full(); });
  const answer = await server.request.post('/api/ipas/upload').set(server.page).attach('ipa', file, 'Notes.ipa');
  expect(answer.status).toBe(500);
  expect(fs.readdirSync(server.ctx.uploadDir)).toEqual(before);
});
