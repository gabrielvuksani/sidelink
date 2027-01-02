import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { importAppFile } from '../src/desktop/import-file';
import { JOB_ADMISSION_LIMITS } from '../src/server/pipeline/job-admission';
import { buildPlist } from '../src/server/utils/plist';
import type { InstallJob } from '../src/shared/types';
import { uploadsIn } from './support/saved-data';
import { startTestServer, type TestServer } from './support/test-server';

let server: TestServer;
let outside: string;
beforeEach(async () => {
  server = await startTestServer();
  outside = fs.mkdtempSync(path.join(os.homedir(), 'app-files-'));
});
afterEach(() => {
  server.close();
  fs.rmSync(outside, { recursive: true, force: true });
});

const app = (files: Record<string, string>) => {
  const zip = new AdmZip();
  for (const [name, content] of Object.entries(files)) zip.addFile(name, Buffer.from(content));
  return zip.toBuffer();
};
const INFO = 'Payload/Notes.app/Info.plist';
const plist = buildPlist({ CFBundleIdentifier: 'com.example.notes', CFBundleName: 'Notes' });
const good = app({ [INFO]: plist, 'Payload/Notes.app/AppIcon60x60@2x.png': 'a picture that is long enough to be packed'.repeat(20) });
/** Changes bytes inside one file of the archive, as a bad download does. */
function damage(archive: Buffer, name: string): Buffer {
  const copy = Buffer.from(archive);
  const at = copy.indexOf(name) + name.length;
  copy.fill(0xff, at, at + 12);
  return copy;
}

const broken: Array<[string, Buffer, string, RegExp]> = [
  ['an empty file', Buffer.alloc(0), 'APP_FILE_BROKEN', /empty/],
  ['half a download', good.subarray(0, 200), 'APP_FILE_BROKEN', /partly downloaded/],
  ['a zip with nothing in it', new AdmZip().toBuffer(), 'APP_FILE_BROKEN', /empty/],
  ['an Xcode archive', app({ 'Notes.xcarchive/Info.plist': plist }), 'APP_FILE_NO_APP', /no app in this file.*Notes\.xcarchive/],
  ['a damaged description', damage(good, INFO), 'APP_FILE_BROKEN', /Info\.plist cannot be read/],
  ['a description that is no plist', app({ [INFO]: 'not a plist' }), 'APP_FILE_BROKEN', /Info\.plist cannot be read/],
  ['a damaged picture', damage(good, 'AppIcon60x60@2x.png'), 'APP_FILE_BROKEN', /AppIcon60x60@2x\.png cannot be read/],
];

describe('a broken app file says what is wrong', () => {
  it.each(broken)('%s', async (_name, content, code, reason) => {
    const { request, page, phone, ctx } = server;
    const upload = await request.post('/api/ipas/upload').set(page).attach('ipa', content, 'Notes.ipa');
    expect(upload.status).toBe(400);
    expect(upload.body.error).toMatch(reason);

    // The phone has its own fixed words, without anything from inside the file.
    const fromPhone = await request.post('/api/helper/ipas/upload').set(phone).attach('ipa', content, 'Notes.ipa');
    expect(fromPhone.status).toBe(400);
    expect(fromPhone.body).toEqual({ ok: false, code, error: expect.stringMatching(code === 'APP_FILE_NO_APP' ? /no app in this file/ : /broken/) });

    expect(ctx.ipas.list()).toEqual([]);
    expect(uploadsIn(ctx)).toEqual([]);
  });
});

describe('a broken app file opened from Finder', () => {
  // Ten uploads a minute are allowed, so not every file goes this way.
  it.each([broken[1], broken[3]])('%s', async (_name, content, _code, reason) => {
    const { request, desktop } = server;
    const file = path.join(outside, 'Notes.ipa');
    fs.writeFileSync(file, content);
    const { app: listening } = request.get('/') as unknown as { app: import('node:http').Server };
    const { port } = listening.address() as import('node:net').AddressInfo;
    const opened = await importAppFile({ backendUrl: `http://127.0.0.1:${port}`, token: desktop.Authorization.slice(7) }, file);
    expect(opened).toEqual({ imported: false, title: 'Import failed', body: expect.stringMatching(reason) });
  });
});

describe('a file or an account that a job needs', () => {
  it('stays, with everything on disk, until the job has ended', async () => {
    const { ctx, request, page, phone } = server;
    const accountId = ctx.db.upsertAppleAccount({ appleId: 'owner@example.com', teamId: 'TEAM', teamName: 'Owner', accountType: 'free', status: 'active', passwordEncrypted: 'x', cookiesJson: '[]' });
    const uploaded = await request.post('/api/helper/ipas/upload').set(phone).attach('ipa', good, 'Notes.ipa');
    const ipa = ctx.ipas.get(uploaded.body.data.id)!;
    const outside = path.join(server.root, 'signed.ipa');
    fs.writeFileSync(outside, 'not in the folder for app files');
    const installedAppId = ctx.db.upsertInstalledApp({ ipaId: ipa.id, deviceUdid: 'phone-1', accountId, bundleId: 'com.example.notes.x', originalBundleId: 'com.example.notes', appName: 'Notes', appVersion: '1',
      status: 'active', certificateId: 'c', profileId: 'p', signedIpaPath: outside, installedAt: '2026-01-01T00:00:00.000Z', expiresAt: '2026-01-08T00:00:00.000Z', installRecipe: null });
    const job: InstallJob = { id: 'job', ipaId: ipa.id, deviceUdid: 'phone-1', accountId, includeExtensions: false, bundleIdStrategy: 'deterministic', customDisplayName: null, receiptAppName: 'Notes', operation: 'refresh',
      installedAppId, outcomeReconciledAt: null, status: 'queued', currentStep: null, steps: [], error: null, revision: 0, createdAt: '2026-01-07T00:00:00.000Z', updatedAt: '2026-01-07T00:00:00.000Z' };
    ctx.db.admitJob(job, JOB_ADMISSION_LIMITS);

    const file = await request.delete(`/api/ipas/${ipa.id}`).set(page);
    expect([file.status, file.body.error]).toEqual([409, expect.stringContaining('Notes')]);
    const account = await request.delete(`/api/apple/accounts/${accountId}`).set(page);
    expect([account.status, account.body.error]).toEqual([409, expect.stringContaining('Notes')]);
    const fromPhone = await request.delete(`/api/helper/apple/accounts/${accountId}`).set(phone);
    expect([fromPhone.status, fromPhone.body.code]).toEqual([409, 'APPLE_ACCOUNT_IN_USE']);
    expect(fs.existsSync(ipa.filePath)).toBe(true);

    ctx.db.updateJob({ ...job, status: 'completed' });
    expect((await request.delete(`/api/ipas/${ipa.id}`).set(page)).status).toBe(200);
    expect(fs.existsSync(ipa.filePath)).toBe(false);
    expect(fs.existsSync(outside)).toBe(true);
    expect((await request.delete(`/api/apple/accounts/${accountId}`).set(page)).status).toBe(200);
  });
});
