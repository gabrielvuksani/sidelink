// What becomes of a job when the disk takes nothing. The database and what everybody hears never
// say different things, nothing is done twice on the phone, and nobody has to restart SideLink.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isJobWaitingFor2FA, onPipelineUpdate, recoverStalledJobs, withDeviceLock } from '../src/server/pipeline';
import { projectHelperJob } from '../src/server/services/helper-job-projector';
import { Apple2FARequiredError } from '../src/server/utils/errors';
import type { InstallJob } from '../src/shared/types';
import { RealJobs } from './support/real-jobs';

let world: RealJobs;
/** What everybody was told about jobs, in order, as the phone shows it. */
let heard: Array<Pick<InstallJob, 'status' | 'outcome' | 'revision'>>;
/** Told something that the database does not say. */
let untrue: unknown[];
let stopListening: () => void;
let unhandled: unknown[];
const note = (reason: unknown) => { unhandled.push(reason); };
beforeEach(() => {
  world = new RealJobs();
  heard = [];
  unhandled = [];
  untrue = [];
  process.on('unhandledRejection', note);
  stopListening = onPipelineUpdate((job) => {
    const { status, outcome, revision } = projectHelperJob(world.ctx, job);
    heard.push({ status, outcome, revision });
    const saved = world.ctx.db.getJob(job.id)!;
    if (saved.status !== status || (saved.outcome ?? null) !== (outcome ?? null) || saved.revision !== revision) untrue.push({ status, outcome, revision, saved });
  });
});
afterEach(() => {
  stopListening();
  process.off('unhandledRejection', note);
  vi.restoreAllMocks();
  world.close();
  expect([unhandled, untrue]).toEqual([[], []]);
});

const full = () => Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** From now on nothing at all can be written, no log line either. */
const setDiskFull = (isFull: boolean) => { world.ctx.db.prepare(`PRAGMA query_only = ${isFull ? 'ON' : 'OFF'}`).run(); };
/** The first write of this kind fails, in the middle or when SQLite wants to keep it. */
function failOnce(moment: 'the write' | 'the commit', status: InstallJob['status']): void {
  const { db } = world.ctx;
  let isOver = false;
  let isNow = false;
  const write = db.updateJob.bind(db);
  vi.spyOn(db, 'updateJob').mockImplementation((job) => {
    isNow = job.status === status && !isOver;
    if (isNow && moment === 'the write') { isOver = true; throw full(); }
    write(job);
  });
  const inTransaction = db.runInTransaction.bind(db);
  vi.spyOn(db, 'runInTransaction').mockImplementation((save: () => any) => inTransaction(() => {
    const result = save();
    if (isNow && moment === 'the commit') { isOver = true; isNow = false; throw full(); }
    return result;
  }));
}

describe('a renewal that fails while its end cannot be saved', () => {
  async function renewAndFail(atFailure: () => void): Promise<string> {
    const { ctx } = world;
    const app = await world.install(await world.inLibrary());
    await world.install(await world.inLibrary('Notes'), 'phone-2');
    world.makeDue();
    world.onPhone.length = 0;
    vi.mocked(ctx.appleAccounts.refreshAuth).mockImplementationOnce(async () => { atFailure(); throw new Error('made-up fault'); });
    ctx.db.prepare('UPDATE installed_apps SET expires_at = ? WHERE id = ?').run(new Date(Date.now() + 3_600_000).toISOString(), app.id);
    ctx.scheduler.start();
    await vi.waitFor(() => expect(ctx.db.listJobs({ status: 'running' })).toHaveLength(1), { timeout: 20_000 });
    return app.id;
  }

  it.each(['the write', 'the commit'] as const)('ends a moment later, and the next app has its turn, when %s fails once', async (moment) => {
    const { ctx } = world;
    const appId = await renewAndFail(() => failOnce(moment, 'failed'));
    await vi.waitFor(() => expect(ctx.db.listJobs({ status: 'failed' })).toHaveLength(1), { timeout: 20_000 });
    expect(ctx.db.listJobs({ status: 'failed' })[0]).toMatchObject({ installedAppId: appId, error: 'made-up fault', steps: expect.arrayContaining([expect.objectContaining({ name: 'authenticate', status: 'failed' })]) });
    await vi.waitFor(() => expect(ctx.db.listInstalledApps().filter(({ refreshCount }) => refreshCount)).toHaveLength(1), { timeout: 20_000 });
    await vi.waitFor(() => expect(ctx.scheduler.getSnapshot().pendingRefreshCount).toBe(0));
    expect(ctx.scheduler.getAutoRefreshStates().find(({ installedAppId }) => installedAppId === appId)).toMatchObject({ refreshInProgress: false, waitsFor: 'retry', lastError: 'made-up fault' });
    expect(world.onPhone).toEqual(['phone-2']);
  });

  it('keeps its place as long as nothing can be saved, and goes on without a restart', async () => {
    const { ctx } = world;
    const appId = await renewAndFail(() => setDiskFull(true));
    await sleep(1_500);
    // Nobody hears of an end that the database does not know.
    expect(ctx.db.listJobs({ status: 'running' })).toHaveLength(1);
    expect(heard.filter(({ status }) => status === 'failed')).toEqual([]);
    expect(ctx.scheduler.getSnapshot().pendingRefreshCount).toBe(1);
    await expect(withDeviceLock('phone-1', async () => {}, { waitMs: 50 })).rejects.toMatchObject({ code: 'DEVICE_BUSY' });
    expect(world.onPhone).toEqual([]);

    setDiskFull(false);
    await vi.waitFor(() => expect(ctx.db.listInstalledApps().filter(({ refreshCount }) => refreshCount)).toHaveLength(1), { timeout: 20_000 });
    const [failed] = ctx.db.listJobs({ status: 'failed' });
    expect(failed).toMatchObject({ installedAppId: appId, error: 'made-up fault' });
    expect(heard.filter(({ status }) => status === 'failed')).toHaveLength(1);
    expect(ctx.db.listJobLogs(failed.id).map(({ message }) => message)).toContain('The disk took nothing for a while, so this was saved late');
    await withDeviceLock('phone-1', async () => {}, { waitMs: 1_000 });
  });

  it('is no longer tried once SideLink has closed, and the next start ends it', async () => {
    await renewAndFail(() => setDiskFull(true));
    await sleep(300);
    world.ctx.shutdown();
    await sleep(1_500);
    const { db, logs } = world.open();
    expect(recoverStalledJobs(db, logs)).toBe(1);
    expect(db.listJobs({ status: 'failed' })).toMatchObject([{ error: 'SideLink was restarted in the middle of this. Start it again.' }]);
  });
});

describe('an app that is on the phone while that cannot be saved', () => {
  const nothingHalf = () => expect(heard.filter(({ status, outcome }) => (status === 'completed') !== (outcome === 'installed'))).toEqual([]);

  it.each(['the write', 'the commit'] as const)('is saved a moment later, and was put there once, when %s fails once', async (moment) => {
    failOnce(moment, 'completed');
    const app = await world.install(await world.inLibrary());
    // Saved once: the try that failed left nothing behind that would count as a renewal.
    expect(app).toMatchObject({ appName: 'Trail', renewalRepairRequired: false, refreshCount: 0 });
    expect(world.onPhone).toEqual(['phone-1']);
    nothingHalf();
  });

  it('is saved as soon as the disk takes something again', async () => {
    const ipaId = await world.inLibrary();
    world.atReadback = () => setDiskFull(true);
    const job = await world.start(ipaId);
    await vi.waitFor(() => expect(world.onPhone).toEqual(['phone-1']), { timeout: 20_000 });
    await sleep(1_500);
    expect(projectHelperJob(world.ctx, world.ctx.db.getJob(job.id)!)).toMatchObject({ status: 'running', outcome: null, currentStep: 'install', eligibleCommands: [] });
    expect(world.ctx.db.listInstalledApps()).toEqual([]);
    setDiskFull(false);
    expect(await world.end(job)).toMatchObject({ status: 'completed', outcome: 'installed', error: null });
    expect(world.ctx.db.listInstalledApps()).toMatchObject([{ appName: 'Trail', verification: { bundleVersion: '7' } }]);
    expect(world.onPhone).toEqual(['phone-1']);
    nothingHalf();
  });

  it('is not called installed when the database will never take it, and the task says where the app is', async () => {
    vi.spyOn(world.ctx.db, 'upsertInstalledApp').mockImplementation(() => { throw Object.assign(new Error('UNIQUE constraint failed'), { code: 'SQLITE_CONSTRAINT_UNIQUE' }); });
    expect(await world.end(await world.start(await world.inLibrary()))).toMatchObject({ status: 'failed', outcome: null, error: expect.stringMatching(/^The app is on the device, but/) });
    nothingHalf();
  });

  it('is what the task says after a restart, when SideLink closed before it was saved', async () => {
    const { db } = world.ctx;
    const ipaId = await world.inLibrary();
    vi.spyOn(db, 'upsertInstalledApp').mockImplementation(() => { throw full(); });
    const job = await world.start(ipaId);
    await vi.waitFor(() => expect(db.upsertInstalledApp).toHaveBeenCalled(), { timeout: 20_000 });
    world.ctx.shutdown();
    const next = world.open();
    recoverStalledJobs(next.db, next.logs);
    expect(next.db.getJob(job.id)).toMatchObject({ status: 'failed', error: expect.stringMatching(/^The app is on the device, but SideLink was restarted/) });
    await sleep(1_200);
  });
});

it('a job that cannot be saved before the phone has anything stops there and says why', async () => {
  const ipaId = await world.inLibrary();
  vi.mocked(world.ctx.appleAccounts.refreshAuth).mockImplementationOnce(async () => { setDiskFull(true); return {} as any; });
  const job = await world.start(ipaId);
  await vi.waitFor(() => expect(world.ctx.appleAccounts.refreshAuth).toHaveBeenCalled(), { timeout: 20_000 });
  await sleep(300);
  setDiskFull(false);
  expect(await world.end(job)).toMatchObject({ status: 'failed', currentStep: 'authenticate', error: expect.stringMatching(/^SideLink cannot save anything on this disk.*Make some room/) });
  expect([world.apple.calls, world.onPhone]).toEqual([[], []]);
});

it('a renewal that worked stays one when only the note about it cannot be saved', async () => {
  const { ctx } = world;
  const app = await world.install(await world.inLibrary());
  vi.spyOn(ctx.db, 'markJobOutcomeReconciled').mockImplementation(() => { throw full(); });
  const { job } = await ctx.scheduler.triggerRefresh(app.id, null, { renewEarly: true });
  expect(await world.end(job)).toMatchObject({ status: 'completed', outcome: 'renewed' });
  await vi.waitFor(() => expect(ctx.scheduler.getSnapshot().pendingRefreshCount).toBe(0));
  expect(ctx.scheduler.getAutoRefreshStates()[0]).toMatchObject({ lastError: null });
  expect(vi.mocked((ctx.scheduler as any).fireWebhook).mock.calls.map((call: unknown[]) => call[0])).toEqual(['refresh.success']);
});

it('a wrong code reaches every job that waits for it, also when it cannot be saved for one of them', async () => {
  const { ctx } = world;
  const ipaId = await world.inLibrary();
  vi.mocked(ctx.appleAccounts.refreshAuth).mockRejectedValue(new Apple2FARequiredError('trustedDeviceSecondaryAuth'));
  vi.spyOn(ctx.appleAccounts, 'get').mockImplementation((id) => ({ ...ctx.db.getAppleAccount(id)!, status: 'requires_2fa' }));
  const jobs = [await world.start(ipaId, 'phone-1'), await world.start(ipaId, 'phone-2')];
  await vi.waitFor(() => expect(jobs.every(({ id }) => isJobWaitingFor2FA(id))).toBe(true), { timeout: 20_000 });
  const write = ctx.db.updateJob.bind(ctx.db);
  const spy = vi.spyOn(ctx.db, 'updateJob').mockImplementationOnce(() => { throw full(); }).mockImplementation(write);
  // As the account does it: one after the other, and whoever throws takes it from the rest.
  for (const listener of [...(ctx.appleAccounts as any).codeFailedListeners]) listener(world.accountId, new Error('That code is wrong'), true);
  expect(spy).toHaveBeenCalledTimes(2);
  expect(jobs.map(({ id }) => ctx.db.getJob(id)!).map(({ status, error }) => [status, error]).sort()).toEqual([['waiting_2fa', null], ['waiting_2fa', 'That code is wrong']]);
});
