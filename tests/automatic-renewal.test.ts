// One switch for automatic renewal. The computer saves it, a paired phone can change it too, and it counts for both.
import type { AddressInfo } from 'node:net';
import http from 'node:http';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/server/app';
import type { InstalledApp } from '../src/shared/types';
import { startTestServer, type TestServer } from './support/test-server';

let sidelink: TestServer;
let server: http.Server;
const HOUR = 3_600_000;
const job = {
  id: 'job', ipaId: 'file', deviceUdid: 'phone', accountId: 'account', operation: 'refresh', installedAppId: 'due', status: 'queued', currentStep: null, steps: [], error: null, revision: 1,
  createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
};

const setting = () => sidelink.ctx.scheduler.getSnapshot();
const fromPhone = (body: unknown) => sidelink.request.post('/api/helper/automatic-renewal').set(sidelink.phone).send(body as object);
const seenByPhone = async (path: string) => (await sidelink.request.get(`/api/helper/${path}`).set(sidelink.phone)).body.data;

/** Follows the live signals of a page or a phone. */
async function follow(path: string, headers: Record<string, string>): Promise<{ signals: any[]; close(): void }> {
  const signals: any[] = [];
  const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: (server.address() as AddressInfo).port, path, headers }, resolve).on('error', reject);
  });
  expect(response.statusCode).toBe(200);
  response.setEncoding('utf8').on('data', (text: string) => {
    for (const [, data] of text.matchAll(/event: scheduler-update\ndata: (.+)/g)) signals.push(JSON.parse(data));
  });
  await vi.waitFor(() => expect(signals.length).toBeGreaterThan(0));
  signals.length = 0;
  return { signals, close: () => response.destroy() };
}

beforeAll(async () => {
  sidelink = await startTestServer();
  const { ctx } = sidelink;
  const accountId = ctx.db.upsertAppleAccount({ appleId: 'sam@example.com', teamId: 'TEAM', teamName: 'Sam', accountType: 'free', passwordEncrypted: 'x', cookiesJson: 'x', status: 'active' });
  const app = {
    id: 'due', accountId, deviceUdid: 'phone', ipaId: 'file', status: 'active', bundleId: 'com.example.notes', originalBundleId: 'com.example.notes', appName: 'Field Notes', appVersion: '1.0',
    certificateId: 'c', profileId: 'p', signedIpaPath: '/x', installedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + HOUR).toISOString(), lastRefreshAt: null, refreshCount: 0, renewalRepairRequired: false,
  } as InstalledApp;
  vi.spyOn(ctx.db, 'listInstalledApps').mockReturnValue([app]);
  vi.spyOn(ctx.db, 'listInstalledAppsByStatus').mockReturnValue([app]);
  vi.spyOn(ctx.db, 'getInstalledApp').mockReturnValue(app);
  vi.spyOn(ctx.devices, 'list').mockReturnValue([{ udid: 'phone', connection: 'online' }] as never);
  server = http.createServer(createApp(ctx)).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
  vi.restoreAllMocks();
  sidelink.close();
});

let renew: { mockRestore(): void };
beforeEach(() => {
  sidelink.ctx.scheduler.updateConfig({ enabled: true });
  renew = vi.spyOn(sidelink.ctx.scheduler, 'triggerRefresh').mockResolvedValue({ disposition: 'accepted', job } as never);
});
afterEach(() => renew.mockRestore());

describe('the switch on a phone', () => {
  it('changes the setting the computer saves, and nothing else', async () => {
    const before = setting();
    expect((await fromPhone({ enabled: false })).body).toEqual({ ok: true, data: { enabled: false } });

    expect(setting()).toMatchObject({ enabled: false, checkIntervalMs: before.checkIntervalMs, refreshThresholdMs: before.refreshThresholdMs });
    expect((await seenByPhone('config')).schedulerEnabled).toBe(false);
    expect((await sidelink.request.get('/api/system/scheduler').set(sidelink.page)).body.data.enabled).toBe(false);

    await fromPhone({ enabled: true });
    expect(setting().enabled).toBe(true);
  });

  it.each([[{}], [{ enabled: 'no' }], [{ enabled: 0 }], [{ enabled: false, checkIntervalMs: 60_000 }], [[false]]])('takes only on or off, not %j', async (body) => {
    const before = setting();
    expect((await fromPhone(body)).status).toBe(400);
    expect(setting()).toEqual(before);
  });

  it('needs the pairing', async () => {
    expect((await sidelink.request.post('/api/helper/automatic-renewal').send({ enabled: false })).status).toBe(401);
    expect(setting().enabled).toBe(true);
  });

  // A new pairing ends the one before, so two phones share the token that is set for them.
  it('is told to every open page and phone, and the last change counts', async () => {
    const open = await Promise.all([follow('/api/events', sidelink.page), follow('/api/helper/events', sidelink.phone), follow('/api/helper/events', sidelink.phone)]);
    try {
      await fromPhone({ enabled: false });
      await vi.waitFor(() => expect(open.every(({ signals }) => signals.length > 0)).toBe(true));
      expect(open[0].signals.at(-1)).toMatchObject({ enabled: false });
      expect((await seenByPhone('config')).schedulerEnabled).toBe(false);

      for (const { signals } of open) signals.length = 0;
      await sidelink.request.post('/api/system/scheduler').set(sidelink.page).send({ enabled: true });
      await vi.waitFor(() => expect(open.every(({ signals }) => signals.length > 0)).toBe(true));
      expect((await seenByPhone('config')).schedulerEnabled).toBe(true);
    } finally {
      for (const { close } of open) close();
    }
  });
});

describe('off', () => {
  const ask = (body: object) => sidelink.request.post('/api/helper/refresh').set(sidelink.phone).send({ installId: 'due', ...body });

  it('refuses what a phone asks from the background, also when it went off just now', async () => {
    expect((await seenByPhone('auto-refresh-states'))[0]).toMatchObject({ mayRenewInBackground: true });
    sidelink.ctx.scheduler.updateConfig({ enabled: false });

    const answer = await ask({ inBackground: true });
    expect(answer.status).toBe(409);
    expect(answer.body).toMatchObject({ ok: false, code: 'AUTOMATIC_RENEWAL_OFF' });
    expect(renew).not.toHaveBeenCalled();

    sidelink.ctx.scheduler.updateConfig({ enabled: true });
    const start = vi.spyOn(sidelink.ctx.scheduler as any, 'refreshApp').mockResolvedValue({ disposition: 'accepted', job });
    expect((await ask({ inBackground: true })).body.data).toMatchObject({ disposition: 'accepted', job: { id: 'job' } });
    // It is not taken for a press.
    expect(start.mock.calls.map(([, asked]) => asked)).toEqual([expect.objectContaining({ isByItself: true })]);
    expect(renew).not.toHaveBeenCalled();
    start.mockRestore();
  });

  it('is kept by an older phone app, which renews whatever needs a refresh and is not in progress', async () => {
    const older = async () => (await seenByPhone('auto-refresh-states')).filter((state: any) => state.needsRefresh && !state.refreshInProgress).length;
    expect(await older()).toBe(1);
    sidelink.ctx.scheduler.updateConfig({ enabled: false });
    expect(await older()).toBe(0);
  });

  it('still says that an app is due, and what it waits for', async () => {
    sidelink.ctx.scheduler.updateConfig({ enabled: false });
    expect((await seenByPhone('auto-refresh-states'))[0]).toMatchObject({
      isDue: true, mayRenewInBackground: false, automaticRenewal: false, waitsFor: 'owner',
      nextStep: 'Automatic renewal is off, so SideLink waits until you renew it yourself.',
    });
  });

  it('leaves renewing by hand alone, on the phone and on the computer', async () => {
    sidelink.ctx.scheduler.updateConfig({ enabled: false });
    expect((await ask({})).status).toBe(202);
    expect((await sidelink.request.post('/api/helper/refresh-all').set(sidelink.phone)).body.data).toMatchObject({ triggered: 1 });
    expect((await sidelink.request.post('/api/system/scheduler/refresh/due').set(sidelink.page).send({})).status).toBe(202);
    expect(renew).toHaveBeenCalledTimes(3);
  });
});
