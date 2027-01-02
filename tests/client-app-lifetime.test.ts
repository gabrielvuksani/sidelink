// What the computer's pages say about how long an app still works, drawn without a browser.
import { createElement, type FunctionComponent } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { beforeAll, describe, expect, it } from 'vitest';
import { CertificateMissingError } from '../src/server/utils/errors';
import { formatTime } from '../src/shared/format-day';
import { installAgainText, nextStepOf } from '../src/shared/renewal-due';
import { isAnsweredBy } from '../src/server/services/settled-failure';

const HOUR = 3_600_000;
const inHours = (hours: number) => new Date(Date.now() + hours * HOUR).toISOString();

// The type check that covers the tests knows no JSX, so it must not follow these.
const paths = ['../src/client/src/components/AppLifetime', '../src/client/src/components/Shared', '../src/client/src/features/today/TodayView', '../src/client/src/features/activity/ActivityReceipt'];
type Page = FunctionComponent<Record<string, unknown>>;
let AppLifetime: Page, ExpiryBadge: Page, TodayView: Page, ReceiptStatus: Page;
beforeAll(async () => {
  ({ AppLifetime } = await import(paths[0]));
  ({ ExpiryBadge } = await import(paths[1]));
  ({ TodayView } = await import(paths[2]));
  ({ ReceiptStatus } = await import(paths[3]));
});

const waiting = { waitsFor: null, nextTryAt: null, refreshInProgress: false, isDue: true, lastRefreshAt: null, lastError: null };
/** The scheduler adds both sentences to each state. */
const drawCard = (app: object, state: any) => renderToStaticMarkup(createElement(AppLifetime, { app, state: state && { ...state, nextStep: nextStepOf(app, state), failureReason: state.lastError && isAnsweredBy(state.waitsFor, state.lastError) ? null : state.lastError } }));

describe('the card of an app whose certificate has ended', () => {
  const app = { expiresAt: inHours(144), certificateEndedAt: inHours(-1) };
  const card = (appChange: object = {}, state: object | undefined = waiting) => drawCard({ ...app, ...appChange }, state);

  it('shows no healthy badge, no day count and no bar', () => {
    expect(renderToStaticMarkup(createElement(ExpiryBadge, { expiresAt: app.expiresAt, certificateEnded: true }))).toMatch(/sl-badge-danger">May not open</);
    expect(card()).toMatch(/may not open\. The certificate it was signed with has ended/);
    expect(card()).not.toMatch(/Expires|rounded-full/);
    expect(renderToStaticMarkup(createElement(ExpiryBadge, { expiresAt: app.expiresAt }))).toMatch(/5d left/);
    expect(card({ certificateEndedAt: null })).toMatch(/Expires .*bg-amber-500/);
  });

  const again = inHours(1);
  it.each([
    [{}, waiting, 'SideLink renews it next.'],
    [{}, { ...waiting, refreshInProgress: true }, 'A renewal has started. Follow it in Activity.'],
    [{}, { ...waiting, waitsFor: 'retry', nextTryAt: again }, `SideLink tries again at ${formatTime(again)}, or at once when you renew it yourself.`],
    [{}, { ...waiting, waitsFor: 'sign-in' }, 'Sign in to Apple again so SideLink can renew it.'],
    [{}, { ...waiting, waitsFor: 'certificate' }, 'On your computer, open Apple Account and replace the certificate, so SideLink can renew this app.'],
    [{}, { ...waiting, waitsFor: 'phone' }, 'as soon as the device is back in reach.'],
    [{}, { ...waiting, waitsFor: 'owner' }, 'Automatic renewal is off, so SideLink waits until you renew it yourself.'],
    [{ renewalRepairRequired: true }, waiting, 'after you review its settings.'],
    [{ renewalRepairRequired: true, sourceFileMissing: true }, waiting, 'after you upload its file again.'],
    [{ renewalRepairRequired: true, mustInstallAgain: 'other-team' }, waiting, 'This app belongs to another Apple team than the one SideLink uses now, so SideLink cannot renew it. You can install it again from Library, but the new app starts without its data. Save or export that first, and keep the old app until you have checked the new one.'],
    [{}, undefined, 'A renewal fixes that.'],
  ])('says what happens next: %#', (change, state, words) => expect(drawCard({ ...app, ...change }, state)).toContain(words));
});

describe.each(['account-gone', 'other-team', 'unclear-team'] as const)('the card of an app that can only be installed again: %s', (mustInstallAgain) => {
  const early = { ...waiting, isDue: false };
  it.each([
    ['four days before it is due', null, early, 1], ['when it is due', null, waiting, 1], ['while the times still load', null, undefined, 1],
    ['when its certificate has ended', -1, waiting, 1], ['then too, while the times still load', -1, undefined, 1],
    ['but not while a renewal runs', null, { ...waiting, refreshInProgress: true }, 0],
  ] as const)('says once why, and what that costs: %s', (_when, ended, state, times) => {
    const html = drawCard({ expiresAt: inHours(96), certificateEndedAt: ended && inHours(ended), mustInstallAgain, renewalRepairRequired: true }, state);
    expect(html.split(installAgainText(mustInstallAgain))).toHaveLength(times + 1);
  });
});

describe('the card of an app that still opens', () => {
  const app = { expiresAt: inHours(30), certificateEndedAt: null };
  const again = inHours(1);
  const ASKS = `SideLink asks Apple for a new certificate again at ${formatTime(again)}, and then renews this app. If you do not want to wait, open Apple Account on your computer and replace the certificate.`;

  it.each([
    ['certificate-retry', ASKS],
    ['old-certificate', `An older certificate at Apple keeps this app from lasting longer. SideLink tries again at ${formatTime(again)}.`],
    ['apple-answer', `Apple did not say whether it ended a certificate. SideLink looks again at ${formatTime(again)}, and then renews this app.`],
    ['retry', `SideLink tries again at ${formatTime(again)}, or at once when you renew it yourself.`],
    ['phone', 'SideLink renews it as soon as the device is back in reach.'],
    ['owner', 'Automatic renewal is off, so SideLink waits until you renew it yourself.'],
    [null, 'SideLink renews it next.'],
  ])('says what happens next, and beside it why the last try failed: %s', (waitsFor, words) => {
    const card = drawCard(app, { ...waiting, waitsFor, nextTryAt: again, lastError: 'Apple said: not now' });
    expect(card).toContain(`>${words}<`);
    expect(card).toContain('text-red-400">Apple said: not now<');
    expect(drawCard(app, { ...waiting, waitsFor, nextTryAt: again })).not.toContain('text-red-400');
  });

  it.each([
    ['certificate', new CertificateMissingError('Apple no longer shows it.').message],
    ['sign-in', 'SideLink could not read the saved Apple password. Sign in to Apple again'],
    ['unlock', 'Apple has locked this Apple Account'],
    ['sign-in-pause', 'Apple wants SideLink to wait. The next sign-in is possible at 2:05 PM'],
  ])('says only once what its owner has to do, and beside it a failure that is about something else: %s', (waitsFor, same) => {
    expect(drawCard(app, { ...waiting, waitsFor, lastError: same })).not.toContain('text-red-400');
    expect(drawCard(app, { ...waiting, waitsFor, lastError: 'The app file is damaged.' })).toContain('text-red-400">The app file is damaged.<');
  });

  it('lets the sentence stand out when nothing goes on without its owner, and only then', () => {
    const standsOut = (waitsFor: string | null) => /<p class="[^"]*text-amber-400">[^<]+<\/p>/.test(drawCard(app, { ...waiting, waitsFor, nextTryAt: again }));
    expect(['sign-in', 'unlock', 'certificate', 'owner'].map(standsOut)).toEqual([true, true, true, true]);
    expect(['sign-in-pause', 'certificate-retry', 'old-certificate', 'apple-answer', 'retry', 'phone', null].map(standsOut)).toEqual([false, false, false, false, false, false, false]);
  });

  it('has a bar that gets shorter by the hour, and none left when it has expired', () => {
    const width = (hours: number) => Number(/style="width:([\d.]+)%"/.exec(drawCard({ ...app, expiresAt: inHours(hours) }, waiting))?.[1]);
    expect([9, 14, 19].map((hours) => Math.round(width(hours)))).toEqual([5, 8, 11]);
    expect([width(168), width(8000), width(-1)].map(Math.round)).toEqual([100, 100, 0]);
  });

  it('keeps the lines of a reason that is a list', () => {
    const card = drawCard(app, { ...waiting, waitsFor: 'retry', nextTryAt: again, lastError: 'Revoke one of these:\n  • "One"\n  • "Two"' });
    expect(card).toMatch(/<span class="[^"]*whitespace-pre-line break-words[^"]*">Revoke one of these:\n {2}• /);
  });

  it('says nothing of that before it is due, and when it was renewed last', () => {
    const card = drawCard(app, { ...waiting, isDue: false, lastRefreshAt: inHours(-20) });
    expect(card).not.toContain('SideLink');
    expect(card).toContain('Last renewed: ');
  });
});

describe('Today', () => {
  const HOURS = 60 * 60 * 1_000;
  const pressure = (change: object) => ({ installedAppId: 'a', appName: 'Notes', deviceName: 'iPhone', expiresAt: inHours(30), daysRemaining: 2, expired: false, certificateEnded: false,
    recoveryInFlight: false, target: { kind: 'installed_app', installedAppId: 'a' }, ...change });
  const page = (renewalWindowMs: number, expiryPressure: object[] = [], recentOutcomes: object[] = []) => renderToStaticMarkup(createElement(MemoryRouter, null, createElement(TodayView, {
    model: { schemaVersion: 1, generatedAt: inHours(0), headline: '', summary: '', actions: [], operations: [], expiryPressure, dueNextSteps: expiryPressure.length > 0 ? ['SideLink says when.'] : [], renewalWindowMs, expiryHorizonDays: 2, quotaPressure: [],
      quotaAvailability: 'unknown', recentOutcomes, fleet: { accounts: { active: 1, total: 1 }, devices: { online: 1, detected: 1, paired: 1, managed: 1 }, apps: { active: 1, total: 1 }, library: { total: 1 } },
      readiness: { status: 'ready', issues: [], helperPairing: 'paired' } },
    sseState: 'connected',
  })));

  it.each([[1, '1 hour'], [25, '25 hours'], [48, '2 days']])('says a window of %i hours as it is, also with nothing due', (hours, words) => {
    expect(page(hours * HOURS)).toContain(`No active app needs renewing in the next ${words}.`);
    expect(page(hours * HOURS, [pressure({})])).toContain(`${words} before they expire`);
    expect(page(hours * HOURS, [pressure({})])).toContain('>SideLink says when.<');
  });

  it.each([
    [{}, '1d 5h left'], [{ expiresAt: inHours(0.3), daysRemaining: 1 }, '&lt;1h left'], [{ expiresAt: inHours(5.5), daysRemaining: 1 }, '5h left'],
    [{ expired: true }, 'Expired'], [{ certificateEnded: true, daysRemaining: 6 }, 'May not open'], [{ certificateEnded: true, recoveryInFlight: true }, 'Renewal started'],
  ])('says how an app stands: %j', (change, words) => expect(page(48 * HOURS, [pressure(change)])).toContain(`>${words}<`));

  it.each([
    ['renewed', null, 'sl-operation-status sl-operation-status-completed', 'Completed'],
    // Nothing was done, so nothing is green.
    ['not_needed', 'too_early', 'sl-operation-status', 'Too early'],
    ['not_needed', 'not_due', 'sl-operation-status', 'No renewal needed'],
  ])('says the same as Activity about a renewal that ended: %s, %s', (outcome, outcomeReason, look, words) => {
    const job = { jobId: 'job-1', id: 'job-1', title: 'Renew Notes', detail: '', status: 'completed', operation: 'refresh', outcome, outcomeReason, appName: 'Notes', deviceName: 'iPhone', updatedAt: inHours(-1), createdAt: inHours(-1), target: { kind: 'job', jobId: 'job-1' } };
    const badge = `<span class="${look}">${words}</span>`;
    expect(page(48 * HOURS, [], [job])).toContain(badge);
    expect(renderToStaticMarkup(createElement(ReceiptStatus, { job }))).toBe(badge);
  });

  it.each([0.3, 5.5, 23.9, 30.5, 80.5, 110.5])('and Apps says the same about an app with %d hours left', (hours) => {
    const expiresAt = inHours(hours);
    const badge = renderToStaticMarkup(createElement(ExpiryBadge, { expiresAt })).match(/>([^>]* left)</)![1];
    expect(page(200 * HOURS, [pressure({ expiresAt })])).toContain(`>${badge}<`);
  });
});

describe('an app whose end date cannot be read', () => {
  const unread = { expiresAt: 'no date', certificateEndedAt: null };

  it('says so in the colour for what needs you, and counts nothing', () => {
    expect(renderToStaticMarkup(createElement(ExpiryBadge, { expiresAt: 'no date' }))).toBe('<span class="sl-badge sl-badge-warning">End date not known</span>');
    expect(renderToStaticMarkup(createElement(ExpiryBadge, { expiresAt: '' }))).toMatch(/End date not known/);
    expect(renderToStaticMarkup(createElement(AppLifetime, { app: unread, state: undefined }))).not.toMatch(/NaN|Invalid|Expires/);
  });

  it('may not open when its certificate has ended, whatever its own date', () => {
    expect(renderToStaticMarkup(createElement(ExpiryBadge, { expiresAt: 'no date', certificateEnded: true }))).toMatch(/sl-badge-danger">May not open</);
  });
});
