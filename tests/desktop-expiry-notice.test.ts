import { describe, expect, it } from 'vitest';
import { expiryNotice } from '../src/desktop/expiry-notice';
import { formatDay } from '../src/shared/format-day';

const NOW = Date.parse('2026-07-20T12:00:00.000Z');
const WINDOW = 48 * 3_600_000;
const inHours = (hours: number) => new Date(NOW + hours * 3_600_000).toISOString();
const app = (overrides: object) => ({ appName: 'Field Notes', bundleId: 'com.example.notes', status: 'active' as const, expiresAt: inHours(20), ...overrides });

describe('desktop expiry notice', () => {
  it('warns about any app in its last day', () => {
    expect(expiryNotice(app({}), NOW, WINDOW)).toEqual({ title: 'App expiring soon', body: 'Field Notes expires in 20 hours' });
    expect(expiryNotice(app({ expiresAt: inHours(25) }), NOW, WINDOW)).toBeNull();
    expect(expiryNotice(app({ expiresAt: inHours(-1) }), NOW, WINDOW)).toBeNull();
    expect(expiryNotice(app({ expiresAt: '' }), NOW, WINDOW)).toBeNull();
  });

  it('counts the hours like the pages do, and asks for the device when only that is missing', () => {
    expect(expiryNotice(app({ expiresAt: inHours(9.6) }), NOW, WINDOW)?.body).toBe('Field Notes expires in 9 hours');
    expect(expiryNotice(app({ expiresAt: inHours(1.2) }), NOW, WINDOW)?.body).toBe('Field Notes expires in 1 hour');
    expect(expiryNotice(app({ expiresAt: inHours(0.4) }), NOW, WINDOW)?.body).toBe('Field Notes expires in less than an hour');
    expect(expiryNotice(app({ expiresAt: inHours(9) }), NOW, WINDOW, true)?.body)
      .toBe('Field Notes expires in 9 hours. Unlock the device it is on, and connect that with a cable or bring it to the same Wi-Fi.');
  });

  it('says nothing about an app that was taken off the phone', () => {
    for (const change of [{}, { renewalRepairRequired: true }, { sourceFileMissing: true, renewalRepairRequired: true }]) {
      expect(expiryNotice(app({ ...change, status: 'deactivated' }), NOW, WINDOW)).toBeNull();
      expect(expiryNotice(app(change), NOW, WINDOW)).not.toBeNull();
    }
  });

  it('warns when the saved window begins that an app will not renew without a review', () => {
    expect(expiryNotice(app({ renewalRepairRequired: true, expiresAt: inHours(47) }), NOW, 12 * 3_600_000)).toBeNull();
    expect(expiryNotice(app({ renewalRepairRequired: true, expiresAt: inHours(90) }), NOW, 96 * 3_600_000)).not.toBeNull();
    expect(expiryNotice(app({ renewalRepairRequired: true, expiresAt: inHours(47) }), NOW, WINDOW)).toEqual({
      title: 'App will not renew',
      body: `Field Notes stops working on ${formatDay(inHours(47))}. Open SideLink and review its settings.`,
    });
    expect(expiryNotice(app({ renewalRepairRequired: true, expiresAt: inHours(49) }), NOW, WINDOW)).toBeNull();
    expect(expiryNotice(app({ renewalRepairRequired: true, expiresAt: inHours(-1) }), NOW, WINDOW)?.body)
      .toBe('Field Notes has expired. Open SideLink and review its settings.');
    expect(expiryNotice(app({ renewalRepairRequired: true, status: 'deactivated', expiresAt: inHours(47) }), NOW, WINDOW)).toBeNull();
    expect(expiryNotice(app({ renewalRepairRequired: true, sourceFileMissing: true, expiresAt: inHours(-1) }), NOW, WINDOW)?.body)
      .toBe('Field Notes has expired. Open SideLink and upload its file again.');
    expect(expiryNotice(app({ renewalRepairRequired: true, mustInstallAgain: 'other-team', expiresAt: inHours(-1) }), NOW, WINDOW)?.body)
      .toBe('Field Notes has expired. Open SideLink and install it again. The new app starts without its data, so save that first.');
  });

  it('says at once that an app stays cut off without a review, and gives SideLink a moment for the others', () => {
    const ended = { expiresAt: inHours(140), certificateEndedAt: inHours(0) };
    expect(expiryNotice(app({ ...ended, renewalRepairRequired: true }), NOW, WINDOW)).toEqual({
      title: 'App will not renew', body: 'Field Notes may not open any more. Open SideLink and review its settings.',
    });
    expect(expiryNotice(app(ended), NOW, WINDOW)).toBeNull();
    expect(expiryNotice(app(ended), NOW + 16 * 60_000, WINDOW)).toEqual({
      title: 'App may not open', body: 'Field Notes may not open until it is renewed. Open SideLink to see what it waits for.',
    });
    expect(expiryNotice(app({ ...ended, status: 'deactivated' }), NOW + 16 * 60_000, WINDOW)).toBeNull();
  });
});
