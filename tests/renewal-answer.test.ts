// "Can SideLink renew this app as it is, and if not, what helps?" has one answer. Apps, Today, the phone,
// the notice, the review and the scheduler all give it, and a task asks again right before it asks Apple.
import fs from 'node:fs';
import path from 'node:path';
import BetterSqlite3 from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { expiryNotice } from '../src/desktop/expiry-notice';
import { isHelperErrorBoundaryPath, projectHelperError } from '../src/server/services/helper-error-projector';
import { projectHelperJob } from '../src/server/services/helper-job-projector';
import { projectHelperInstalledApp } from '../src/server/services/helper-rest-projector';
import { readDailyOperationsSnapshot } from '../src/server/services/daily-operations-service';
import { getInstallRepairInfo, reactivateInstalledApp, repairInstalledApp, triggerRefreshAllActiveApps } from '../src/server/services/shared-backend';
import { installAgainText, whatHelps } from '../src/shared/renewal-due';
import type { InstallAgainReason } from '../src/shared/types';
import { RealJobs, TEAM } from './support/real-jobs';
import { makeReleasedDatabase } from './support/released-database';

let world: RealJobs;
beforeEach(() => { world = new RealJobs(); });
afterEach(() => {
  vi.restoreAllMocks();
  world.close();
});

const STOPS = ['renewal-repair', 'missing-source-ipa', 'account-gone', 'other-team', 'unclear-team'];
/** What each place says about an app that is due. */
async function said(id: string) {
  const { ctx } = world;
  const app = ctx.db.getInstalledApp(id)!;
  const state = ctx.scheduler.getAutoRefreshStates().find(({ installedAppId }) => installedAppId === id)!;
  const phone = projectHelperInstalledApp(app);
  const { actions, summary } = await readDailyOperationsSnapshot(ctx);
  const today = actions.filter((action) => STOPS.includes(action.id));
  // A phone asks in the background. With everything else right, such an app still never gets to the door.
  const before = jobs();
  const byItself = app.renewalRepairRequired ? await ctx.scheduler.renewByItself(id) : null;
  ctx.scheduler.appsChanged();
  if (byItself) expect(jobs()).toBe(before);
  return {
    summary, byItself,
    apps: whatHelps(app), today: today.map((action) => action.id), todayText: today.map((action) => action.detail).join(' '),
    scheduler: state.needsRefresh, nextStep: state.nextStep, phone: [phone.renewalRepairRequired, phone.sourceFileMissing],
    notice: expiryNotice(app, Date.now(), 48 * 3_600_000)?.body, review: await getInstallRepairInfo(ctx, id),
  };
}
const FINE = { apps: null, today: [], scheduler: true, phone: [false, false], review: { repairRequired: false, unavailableReason: null } };
const BY_ITSELF = { disposition: 'waiting', state: { waitsFor: null, needsRefresh: false } };
const REVIEW = { byItself: BY_ITSELF, apps: 'review', summary: 'SideLink skips an app that needs a review until you have done it.', today: ['renewal-repair'], scheduler: false, nextStep: 'SideLink can renew it after you review its settings.', phone: [true, false], notice: expect.stringContaining('review its settings'), review: { repairRequired: true, unavailableReason: null } };
const FILE = { byItself: BY_ITSELF, apps: 'file', summary: 'SideLink needs the file an app was installed from to renew it.', today: ['missing-source-ipa'], scheduler: false, nextStep: 'SideLink can renew it after you upload its file again.', phone: [true, true], notice: expect.stringContaining('upload its file again'), review: { artifact: null, unavailableReason: expect.stringContaining('Upload the same file again') } };
const again = (reason: InstallAgainReason) => ({ byItself: BY_ITSELF, apps: 'install-again', summary: 'Only a new install helps here, and it starts without the old data.', today: [reason], todayText: expect.stringContaining(installAgainText(reason)), scheduler: false, nextStep: installAgainText(reason), phone: [false, false],
  notice: expect.stringContaining('install it again. The new app starts without its data'), review: { artifact: null, unavailableReason: installAgainText(reason) } });

const pressRenew = async (id: string) => world.end((await world.ctx.scheduler.triggerRefresh(id)).job);
const review = async (id: string) => {
  const { artifact } = await getInstallRepairInfo(world.ctx, id);
  return world.end(await repairInstalledApp(world.ctx, id, { includeExtensions: false, artifactSha256: artifact!.sha256 }));
};
const jobs = () => world.ctx.db.listJobs(undefined, -1).length;

describe('a file that is another one now', () => {
  /** Puts another file where the app's own one was, and lets a renewal find that. */
  async function findOut(other: { version?: string; text?: string }) {
    const app = await world.install(await world.inLibrary());
    world.makeDue();
    const place = world.ctx.ipas.get(app.ipaId!)!.filePath;
    const original = fs.readFileSync(place);
    fs.copyFileSync(world.appFile('Trail', other), place);
    world.apple.calls = [];
    world.onPhone.length = 0;
    // Nobody has read the file yet.
    expect(world.ctx.scheduler.getAutoRefreshStates()[0]).toMatchObject({ needsRefresh: true });
    return { id: app.id, place, original };
  }

  it('is found once, and then every place says so and nothing is tried again', async () => {
    const { ctx } = world;
    const { id } = await findOut({ text: 'changed' });
    ctx.scheduler.start();
    await vi.waitFor(() => expect(ctx.db.listJobs({ status: 'failed' })).toHaveLength(1), { timeout: 20_000 });
    await vi.waitFor(() => expect(ctx.scheduler.getSnapshot().pendingRefreshCount).toBe(0));
    expect(await said(id)).toMatchObject({ ...REVIEW, review: { ...REVIEW.review, artifact: { hasChanged: true } } });
    const before = jobs();
    for (let time = 0; time < 3; time++) ctx.scheduler.appsChanged();
    expect(await triggerRefreshAllActiveApps(ctx)).toMatchObject({ triggered: 0, needsReview: 1, errors: [] });
    expect(jobs()).toBe(before);
    expect(vi.mocked((ctx.scheduler as any).fireWebhook).mock.calls).toEqual([['refresh.failed', expect.objectContaining({ errorCode: 'review_required' })]]);
    expect([world.apple.calls, world.onPhone]).toEqual([[], []]);

    // Also after a restart.
    ctx.shutdown();
    world.open();
    expect(await said(id)).toMatchObject(REVIEW);
  });

  it('is fine after a review, which says that the file has changed', async () => {
    const { id } = await findOut({ text: 'changed' });
    expect(await pressRenew(id)).toMatchObject({ status: 'failed', currentStep: 'validate' });
    expect(await review(id)).toMatchObject({ status: 'completed', outcome: 'renewed' });
    world.makeDue();
    expect(await said(id)).toMatchObject({ ...FINE, review: { ...FINE.review, artifact: { hasChanged: false } } });
    expect(await pressRenew(id)).toMatchObject({ status: 'completed' });
  });

  it.each([['the same version', { text: 'changed' }], ['another version', { version: '1.3' }]])('is fine as soon as the right one is back in its place: %s', async (_what, other) => {
    const { id, place, original } = await findOut(other);
    await pressRenew(id);
    expect((await said(id)).apps).not.toBeNull();
    fs.writeFileSync(place, original);
    expect(await said(id)).toMatchObject(FINE);
    expect(await pressRenew(id)).toMatchObject({ status: 'completed' });
  });

  it.each([['the same version', { text: 'changed' }], ['another version', { version: '1.3' }]])('gives way to the right one when that is uploaded again: %s', async (_what, other) => {
    const { id, original } = await findOut(other);
    await pressRenew(id);
    const copy = await world.upload(original);
    expect(world.app(id)).toMatchObject({ ipaId: copy, installRecipe: { artifact: { ipaId: copy } } });
    expect(await said(id)).toMatchObject(FINE);
    expect(await pressRenew(id)).toMatchObject({ status: 'completed' });
  });

  it.each(['a renewal', 'the review itself'])('cannot be reviewed when it is another version, and asks for the right file: %s finds it', async (finder) => {
    const { id } = await findOut({ version: '1.3' });
    if (finder === 'a renewal') await pressRenew(id);
    expect(await getInstallRepairInfo(world.ctx, id)).toMatchObject(FILE.review);
    expect(await said(id)).toMatchObject(FILE);
    await expect(repairInstalledApp(world.ctx, id, { includeExtensions: false, artifactSha256: 'a'.repeat(64) })).rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining('Upload the same file again') });
  });
});

describe('the Apple team of an app', () => {
  const setTeam = (teamId: string) => world.addAccount('owner@example.com', teamId);
  /** As an app that an older version installed: no saved settings, only its certificate and its profile. */
  const forgetSettings = () => world.ctx.db.prepare("UPDATE installed_apps SET install_recipe_json = NULL, verification_json = NULL, app_version = '7'").run();
  const forget = (what: 'certificate' | 'profile') => world.ctx.db.prepare(`UPDATE installed_apps SET ${what}_id = 'gone'`).run();

  it.each<[string, () => void]>([
    ['its saved settings', () => { forget('certificate'); forget('profile'); }],
    ['its certificate', () => { forgetSettings(); forget('profile'); }],
    ['its profile', () => { forgetSettings(); forget('certificate'); }],
  ])('is known from %s, and with another one nothing is asked of Apple', async (_what, leave) => {
    const { ctx } = world;
    const { id } = await world.install(await world.inLibrary());
    world.makeDue();
    leave();
    setTeam('NEXT');
    world.apple.calls = [];
    world.onPhone.length = 0;
    expect(await said(id)).toMatchObject(again('other-team'));
    const job = await pressRenew(id);
    expect(job).toMatchObject({ status: 'failed', error: installAgainText('other-team') });
    expect(projectHelperJob(ctx, job).detail).toBe(installAgainText('other-team'));
    await expect(repairInstalledApp(ctx, id, { includeExtensions: false, artifactSha256: 'a'.repeat(64) })).rejects.toThrow(installAgainText('other-team'));
    expect([world.apple.calls, world.onPhone]).toEqual([[], []]);
    // It is over when the account uses the old team again.
    setTeam(TEAM);
    expect((await said(id)).apps).not.toBe('install-again');
  });

  it('is asked for again after the sign-in of the task, before anything changes at Apple', async () => {
    const { id } = await world.install(await world.inLibrary());
    world.makeDue();
    world.apple.calls = [];
    vi.mocked(world.ctx.appleAccounts.refreshAuth).mockImplementationOnce(async () => { setTeam('NEXT'); return {} as any; });
    expect(await pressRenew(id)).toMatchObject({ status: 'failed', currentStep: 'provision', error: installAgainText('other-team') });
    expect(world.apple.calls).toEqual([]);
    // And the other way round: signing in is how SideLink hears that Apple lists the old team again.
    vi.mocked(world.ctx.appleAccounts.refreshAuth).mockImplementationOnce(async () => { setTeam(TEAM); return {} as any; });
    expect(await pressRenew(id)).toMatchObject({ status: 'completed', outcome: 'renewed' });
  });

  it('is unclear when what was saved names two, and then SideLink stops and says so', async () => {
    const { ctx } = world;
    const { id, certificateId } = await world.install(await world.inLibrary());
    world.makeDue();
    ctx.db.prepare("UPDATE certificates SET team_id = 'NEXT' WHERE id = ?").run(certificateId);
    world.apple.calls = [];
    for (const team of [TEAM, 'NEXT']) {
      setTeam(team);
      expect(await said(id)).toMatchObject(again('unclear-team'));
      expect(await pressRenew(id)).toMatchObject({ status: 'failed', error: installAgainText('unclear-team') });
    }
    expect(world.apple.calls).toEqual([]);
  });

  it('is not guessed when nothing says it any more: a review still works', async () => {
    const { id } = await world.install(await world.inLibrary());
    world.makeDue();
    forgetSettings();
    forget('certificate');
    forget('profile');
    expect(await said(id)).toMatchObject(REVIEW);
    expect(await review(id)).toMatchObject({ status: 'completed', outcome: 'renewed' });
    expect(await said(id)).toMatchObject({ apps: null });
  });
});

describe('an app that version 0.8.6 wrote again since', () => {
  /** What that version writes when it installs or renews. It does not know the newer columns. */
  function writeWithReleased(id: string, ipaId: string, build: string): void {
    world.ctx.shutdown();
    const old = new BetterSqlite3(path.join(world.root, 'sidelink.sqlite'));
    const app = old.prepare('SELECT * FROM installed_apps WHERE id = ?').get(id) as any;
    old.prepare(`
      INSERT INTO installed_apps (id, device_udid, account_id, ipa_id, status, bundle_id, original_bundle_id, app_name, app_version, certificate_id, profile_id, signed_ipa_path, installed_at, expires_at, last_refresh_at, refresh_count)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(device_udid, account_id, bundle_id) DO UPDATE SET
        ipa_id = excluded.ipa_id, status = excluded.status, app_name = excluded.app_name, app_version = excluded.app_version,
        certificate_id = excluded.certificate_id, profile_id = excluded.profile_id,
        signed_ipa_path = excluded.signed_ipa_path, installed_at = excluded.installed_at, expires_at = excluded.expires_at,
        last_refresh_at = COALESCE(excluded.last_refresh_at, excluded.installed_at),
        refresh_count = CASE
          WHEN installed_apps.id IS NOT NULL THEN COALESCE(installed_apps.refresh_count, 0) + 1
          ELSE excluded.refresh_count
        END
    `).run('another id', app.device_udid, app.account_id, ipaId, 'active', app.bundle_id, app.original_bundle_id, app.app_name, build, app.certificate_id, app.profile_id, '', app.installed_at, app.expires_at, null, 0);
    old.close();
    world.open();
  }

  it('needs a review when that was another file, goes by the build that is on the phone, and works after it', async () => {
    const { id } = await world.install(await world.inLibrary());
    const next = await world.inLibrary('Trail', { version: '1.3', build: '8' });
    world.makeDue();
    writeWithReleased(id, next, '8');
    expect(world.app(id)).toMatchObject({ ipaId: next, installRecipe: null, verification: null, installedVersion: { version: '1.3', build: '8' } });
    expect(await said(id)).toMatchObject({ ...REVIEW, review: { ...REVIEW.review, olderVersion: true, installedVersion: { build: '8' }, artifact: { id: next, build: '8', hasChanged: false } } });
    expect(await review(id)).toMatchObject({ status: 'completed', outcome: 'renewed' });
    expect(world.app(id)).toMatchObject({ renewalRepairRequired: false, installRecipe: { artifact: { ipaId: next, bundleVersion: '8' } } });
  });

  it('keeps its settings when that was the same file', async () => {
    const ipaId = await world.inLibrary();
    const { id } = await world.install(ipaId);
    world.makeDue();
    writeWithReleased(id, ipaId, '7');
    expect(await said(id)).toMatchObject(FINE);
    expect(await pressRenew(id)).toMatchObject({ status: 'completed' });
  });
});

it('an app whose Apple Account is gone gets no review, and no other account is taken for it', async () => {
  world.close();
  const at = new Date().toISOString();
  const soon = new Date(Date.now() + 86_400_000).toISOString();
  world = new RealJobs((file) => makeReleasedDatabase(file, (db) => {
    db.exec(`INSERT INTO installed_apps VALUES ('app', 'phone-1', 'gone', NULL, 'active', 'com.saved', 'com.example.trail', 'Trail', '7', 'c', 'p', '', '${at}', '${soon}', NULL, 0);`);
  }));
  const { ctx } = world;
  // Nobody is sent to upload the file, because that would not help.
  expect((await getInstallRepairInfo(ctx, 'app')).unavailableReason).toBe(installAgainText('account-gone'));
  const ipaId = await world.inLibrary();
  // With its file there, only the account is missing.
  for (const file of [null, ipaId]) {
    ctx.db.prepare('UPDATE installed_apps SET ipa_id = ?').run(file);
    expect(await said('app')).toMatchObject({ ...again('account-gone'), review: { accountAppleId: null, artifact: null, unavailableReason: installAgainText('account-gone') } });
    const words = { statusCode: 409, code: 'RENEWAL_BLOCKED', message: installAgainText('account-gone') };
    await expect(ctx.scheduler.triggerRefresh('app')).rejects.toMatchObject(words);
    await expect(reactivateInstalledApp(ctx, 'app')).rejects.toMatchObject(words);
    await expect(repairInstalledApp(ctx, 'app', { includeExtensions: false, artifactSha256: 'a'.repeat(64) })).rejects.toThrow(installAgainText('account-gone'));
  }
  expect(isHelperErrorBoundaryPath('/api/helper/refresh')).toBe(true);
  const refused = await ctx.scheduler.triggerRefresh('app').catch((error: unknown) => error);
  expect(projectHelperError(refused, 409).error).toMatch(/go to Apps\. It says there what helps/);
  expect([jobs(), world.apple.calls]).toEqual([0, []]);
});

describe('a review while the app changes', () => {
  /** Happens while SideLink reads the file. */
  function whileReading(happens: () => void): void {
    const check = world.ctx.ipas.checkFileOf.bind(world.ctx.ipas);
    vi.spyOn(world.ctx.ipas, 'checkFileOf').mockImplementationOnce(async (...args) => { const sha256 = await check(...args); happens(); return sha256; });
  }
  async function needsReview() {
    const { id } = await world.install(await world.inLibrary());
    world.ctx.db.prepare("UPDATE installed_apps SET install_recipe_json = NULL, app_version = '7'").run();
    return { id, sha256: (await getInstallRepairInfo(world.ctx, id)).artifact!.sha256 };
  }

  it('says that the app is no longer in Apps when somebody removed it', async () => {
    const { id, sha256 } = await needsReview();
    whileReading(() => world.ctx.db.deleteInstalledApp(id));
    const gone = { code: 'NOT_FOUND', statusCode: 404, message: 'This app is no longer in Apps' };
    await expect(repairInstalledApp(world.ctx, id, { includeExtensions: false, artifactSha256: sha256 })).rejects.toMatchObject(gone);
    await expect(getInstallRepairInfo(world.ctx, id)).rejects.toMatchObject(gone);
    await expect(world.ctx.scheduler.triggerRefresh(id)).rejects.toMatchObject(gone);
  });

  it('starts nothing when the app has another file now', async () => {
    const { id, sha256 } = await needsReview();
    const other = await world.inLibrary('Trail', { text: 'another file' });
    const before = jobs();
    whileReading(() => { world.ctx.db.prepare('UPDATE installed_apps SET ipa_id = ? WHERE id = ?').run(other, id); });
    await expect(repairInstalledApp(world.ctx, id, { includeExtensions: false, artifactSha256: sha256 })).rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/file changed/) });
    expect(jobs()).toBe(before);
  });
});
