import { describe, expect, it } from 'vitest';
import { describeAccountRemoval } from '../src/shared/account-removal';
import { formatDay } from '../src/shared/format-day';
import type { AppleAccount, InstalledApp } from '../src/shared/types';

const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
const app = (values: Partial<InstalledApp>) => ({
  accountId: 'one', appName: 'Notes', originalBundleId: 'com.example.notes', deviceUdid: '00008110-000000000000AAAA',
  deviceName: 'Kitchen iPhone', status: 'active', expiresAt: inDays(3), ...values,
}) as InstalledApp;
const account = { id: 'one', appleId: 'one@example.com', status: 'active' } as AppleAccount;

describe('the question before an Apple Account goes', () => {
  it('names every app of this account on every device, and until when it works', () => {
    const { losses } = describeAccountRemoval(account, [
      app({}),
      app({ deviceUdid: '00008110-000000000000BBBB', deviceName: null, expiresAt: inDays(5) }),
      app({ appName: 'Maps', expiresAt: inDays(-1) }),
      app({ appName: 'Chess', status: 'deactivated' }),
      app({ appName: 'Of another account', accountId: 'two' }),
    ]);
    expect(losses.slice(0, 4)).toEqual([
      `The install settings of Notes on Kitchen iPhone (…00AAAA), which works until ${formatDay(inDays(3))}`,
      `The install settings of Notes on Device (…00BBBB), which works until ${formatDay(inDays(5))}`,
      'The install settings of Maps on Kitchen iPhone (…00AAAA), which has expired',
      'The install settings of Chess on Kitchen iPhone (…00AAAA), which is deactivated now',
    ]);
    expect(losses).toHaveLength(6);
  });

  it('says that nothing is renewed any more only when something is', () => {
    expect(describeAccountRemoval(account, [app({})]).message).toContain('can no longer renew them');
    expect(describeAccountRemoval(account, []).message).toBe('Remove one@example.com? No app in SideLink needs it. It deletes for good what is below, and signing in again does not bring it back.');
  });
});
