import { describe, expect, it } from 'vitest';
import { createNotices } from '../src/desktop/notices';
import { ShortProfileError } from '../src/server/utils/errors';
import type { InstallJob, InstalledApp } from '../src/shared/types';

const START = Date.parse('2026-07-20T12:00:00.000Z');
const at = (seconds: number) => new Date(START + seconds * 1000).toISOString();
const job = (overrides: Partial<InstallJob>) => ({ id: 'job-1', accountId: 'account-1', operation: 'refresh', status: 'running', receiptAppName: 'Field Notes', error: null, updatedAt: at(1), ...overrides }) as InstallJob;
const scheduler = (repeated: string[] = []) => ({ isRepeatedFailure: (job: InstallJob) => repeated.includes(job.id), renewalWindowMs: () => 48 * 3600_000, waitsForDevice: (id: string) => id === 'away' });
const titles = (notices: Array<{ title: string }>) => notices.map((notice) => notice.title);

describe('desktop notices', () => {
  it('say nothing about what ended before SideLink was opened', () => {
    const next = createNotices(START, scheduler());
    const old = [job({ id: 'a', status: 'completed', updatedAt: at(-60) }), job({ id: 'b', status: 'failed', updatedAt: at(-1) })];
    expect(next(old, [], START)).toEqual([]);
    // An older job can also come into view later, when newer ones are gone.
    expect(next([...old, job({ id: 'c', status: 'failed', updatedAt: at(-90) })], [], START)).toEqual([]);
  });

  it('report the end of a job that was seen running, once, and call a failed renewal that', () => {
    const next = createNotices(START, scheduler());
    expect(next([job({})], [], START)).toEqual([]);
    const failed = job({ status: 'failed', error: 'The phone went away' });
    expect(next([failed], [], START)).toEqual([{ title: 'Renewal failed', body: 'Field Notes: The phone went away' }]);
    expect(next([failed], [], START)).toEqual([]);
  });

  it('report a job that started and ended between two looks', () => {
    const next = createNotices(START, scheduler());
    expect(next([], [], START)).toEqual([]);
    expect(titles(next([job({ status: 'completed' })], [], START))).toEqual(['Renewal complete']);
    expect(titles(next([job({ status: 'completed' }), job({ id: 'new', operation: 'install', status: 'failed' })], [], START))).toEqual(['Install failed']);
  });

  it('do not call bringing an app back a renewal', () => {
    const next = createNotices(START, scheduler());
    const back = (overrides: Partial<InstallJob>) => job({ operation: 'reactivation', ...overrides });
    expect(next([back({ id: 'a', status: 'completed' }), back({ id: 'b', status: 'failed', error: 'The phone went away' })], [], START)).toEqual([
      { title: 'Reactivation complete', body: 'Field Notes is back on your device' },
      { title: 'Reactivation failed', body: 'Field Notes: The phone went away' },
    ]);
    // A review is saved with the renewal that follows it.
    expect(next([job({ id: 'c', operation: 'repair', status: 'completed' })], [], START)).toEqual([{ title: 'Renewal complete', body: 'Field Notes is renewed' }]);
  });

  it('tell a failure once while the same app keeps failing for the same reason', () => {
    const next = createNotices(START, scheduler(['second', 'third']));
    const failed = (id: string) => job({ id, status: 'failed', error: 'The phone went away' });
    expect(titles(next([failed('first')], [], START))).toEqual(['Renewal failed']);
    expect(next([failed('first'), failed('second')], [], START)).toEqual([]);
    expect(titles(next([failed('first'), failed('second'), failed('third'), failed('something-changed')], [], START))).toEqual(['Renewal failed']);
  });

  it('say nothing when no renewal was needed', () => {
    const next = createNotices(START, scheduler());
    expect(next([job({ status: 'completed', outcome: 'not_needed' })], [], START)).toEqual([]);
    // The app lost nothing, also when it was a review that the scheduler knows nothing about.
    expect(next([job({ id: 'review', operation: 'repair', status: 'failed', error: new ShortProfileError(0, true).message })], [], START)).toEqual([]);
    expect(next([job({ id: 'other', operation: 'repair', status: 'failed', error: new ShortProfileError(0, false).message })], [], START)).toHaveLength(1);
  });

  it('ask once for each code, also when a second job waits for the same one', () => {
    const next = createNotices(START, scheduler());
    const first = job({ status: 'waiting_2fa' });
    const second = job({ id: 'job-2', status: 'waiting_2fa' });
    expect(titles(next([first], [], START))).toEqual(['Apple needs a code']);
    expect(next([first], [], START)).toEqual([]);
    expect(next([first, second], [], START)).toEqual([]);
    expect(next([job({}), job({ id: 'job-2' })], [], START)).toEqual([]);
    expect(titles(next([first], [], START))).toEqual(['Apple needs a code']);
    // Another account is another request.
    expect(titles(next([first, job({ id: 'job-3', accountId: 'account-2', status: 'waiting_2fa' })], [], START))).toEqual(['Apple needs a code']);
  });

  it('ask for the device when an app waits for it in its last day', () => {
    const next = createNotices(START, scheduler());
    const app = (id: string) => ({ id, appName: 'Field Notes', status: 'active', expiresAt: at(3600 * 9) }) as InstalledApp;
    expect(next([], [app('away'), app('here')], START).map(({ body }) => body)).toEqual([
      'Field Notes expires in 9 hours. Unlock the device it is on, and connect that with a cable or bring it to the same Wi-Fi.',
      'Field Notes expires in 9 hours',
    ]);
  });

  it('warn once for each expiry date of an app', () => {
    const next = createNotices(START, scheduler());
    const app = (expiresAt: string) => ({ id: 'app-1', appName: 'Field Notes', bundleId: 'x', status: 'active', expiresAt }) as InstalledApp;
    expect(titles(next([], [app(at(3600 * 20))], START))).toEqual(['App expiring soon']);
    expect(next([], [app(at(3600 * 20))], START)).toEqual([]);
    expect(titles(next([], [app(at(3600 * 200))], START + 3600_000 * 180))).toEqual(['App expiring soon']);
  });

  it('tell once that a certificate ended, also about an app that was close to its end before', () => {
    const next = createNotices(START, scheduler());
    const app = { id: 'app', appName: 'Notes', bundleId: 'a', status: 'active', renewalRepairRequired: true, expiresAt: at(3600) } as InstalledApp;
    expect(titles(next([], [app], START))).toEqual(['App will not renew']);
    const cutOff = { ...app, certificateEndedAt: at(10) };
    expect(next([], [cutOff], START + 11_000).map(notice => notice.body)).toEqual(['Notes may not open any more. Open SideLink and review its settings.']);
    expect(next([], [cutOff], START + 26_000)).toEqual([]);
  });
});
