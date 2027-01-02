import { describe, expect, it } from 'vitest';
import { choose, getRetryInstallPreselection, isChoiceComplete, keepDevices, lostText, receiveList, startChoice, type InstallChoice } from '../src/client/src/lib/install-selection';
import { describeFileDeletion } from '../src/client/src/lib/delete-file';
import { deviceInFull } from '../src/client/src/lib/device-name';
import { formatDay } from '../src/shared/format-day';
import type { InstallJob, InstalledApp } from '../src/shared/types';

describe('trying again after an install that did not work everywhere', () => {
  const phones = [{ id: 'alex', name: 'Alex' }, { id: 'river', name: 'River' }];
  const sent = choose(receiveList(startChoice({ ipaId: 'notes', accountId: 'one' }), 'device', phones), 'device', ['alex', 'river']);

  it('keeps only the devices where it failed', () => {
    const again = keepDevices(sent, ['river']);
    expect(again.device.ids).toEqual(['river']);
    expect(receiveList(again, 'device', phones).device.ids).toEqual(['river']);
    expect(again.app.ids).toEqual(['notes']);
  });

  it('asks nothing about a device that is gone and was done', () => {
    const gone = receiveList(sent, 'device', []);
    expect(keepDevices(gone, ['river']).device.lost.map(({ id }) => id)).toEqual(['river']);
  });
});

describe('install retry selection', () => {
  it('preserves account, device, source, naming, extensions and bundle strategy', () => {
    const options = {
      accountId: 'original-account', deviceUdid: 'original-phone', ipaId: 'source-ipa',
      customDisplayName: 'Personal App', includeExtensions: true, bundleIdStrategy: 'deterministic' as const,
    };
    expect(getRetryInstallPreselection(options as InstallJob)).toEqual(options);
  });

  it('does not silently choose another IPA after source removal', () => {
    expect(() => getRetryInstallPreselection({ ipaId: null } as InstallJob)).toThrow('The app file is gone');
  });
});

describe('what is chosen in Install', () => {
  const phone = (name: string) => ({ id: name.toLowerCase(), name });
  const ALEX = phone('Alex');
  const OTHER = phone('Other');
  const see = (choice: InstallChoice, ...phones: { id: string; name: string }[]) => receiveList(choice, 'device', phones, 'alex');
  const withAppAndAccount = (choice: InstallChoice) => receiveList(receiveList(choice, 'app', [{ id: 'maps', name: 'Harbor Maps' }]), 'account', [{ id: 'me', name: 'alex@example.com' }]);

  it('is suggested while nobody has chosen anything', () => {
    const choice = withAppAndAccount(see(startChoice({}), ALEX, OTHER));
    expect([choice.app.ids, choice.device.ids, choice.account.ids]).toEqual([['maps'], ['alex'], ['me']]);
    expect(isChoiceComplete(choice)).toBe(true);
    expect(see(startChoice({}), phone('Other'), phone('Third')).device.ids).toEqual([]);
    expect(see(startChoice({}), OTHER).device.ids).toEqual(['other']);
    // The phone is connected only after the window was opened.
    expect(see(see(startChoice({})), ALEX).device.ids).toEqual(['alex']);
  });

  it('never goes to a phone that was unchecked when the chosen one goes away', () => {
    let choice = withAppAndAccount(see(startChoice({}), ALEX, OTHER));
    choice = choose(choice, 'device', ['alex', 'other']);
    choice = choose(choice, 'device', ['other']);
    choice = see(choice, ALEX);
    expect(choice.device.ids).toEqual([]);
    expect(isChoiceComplete(choice)).toBe(false);
    expect(lostText(choice, 'device')).toBe('The connection to Other was lost, so it is not chosen any more. Choose a device.');
    const twoChecksLater = see(see(choice, ALEX), ALEX);
    expect(twoChecksLater).toBe(choice);
    // It comes back, and it is still for the person to say.
    const back = see(choice, ALEX, OTHER);
    expect(back.device.ids).toEqual([]);
    expect(lostText(back, 'device')).not.toBeNull();
    const again = choose(back, 'device', ['other']);
    expect(lostText(again, 'device')).toBeNull();
    expect(isChoiceComplete(again)).toBe(true);
  });

  it('waits for a yes when one of several chosen phones goes away', () => {
    const both = choose(withAppAndAccount(see(startChoice({}), ALEX, OTHER)), 'device', ['alex', 'other']);
    const left = see(both, ALEX);
    expect(left.device.ids).toEqual(['alex']);
    expect(isChoiceComplete(left)).toBe(false);
    expect(lostText(left, 'device')).toBe('The connection to Other was lost, so it is not chosen any more. Choose again, or go on without it.');
    expect(isChoiceComplete(choose(left, 'device', left.device.ids))).toBe(true);
  });

  it('suggests nothing more in any group once something was chosen or unchosen', () => {
    const unchosen = choose(see(startChoice({}), ALEX), 'device', []);
    expect(see(unchosen, ALEX).device.ids).toEqual([]);
    expect(receiveList(unchosen, 'app', [{ id: 'maps', name: 'Harbor Maps' }]).app.ids).toEqual([]);
  });

  it('does not put another one in the place of a suggestion that goes away', () => {
    const choice = see(see(startChoice({}), ALEX, OTHER), OTHER);
    expect(choice.device.ids).toEqual([]);
    expect(lostText(choice, 'device')).toContain('The connection to Alex was lost');
  });

  it('says it of an app and of an Apple Account too', () => {
    let choice = withAppAndAccount(startChoice({}));
    choice = receiveList(receiveList(choice, 'app', [{ id: 'notes', name: 'Field Notes' }]), 'account', [{ id: 'work', name: 'work@example.com' }]);
    expect([choice.app.ids, choice.account.ids]).toEqual([[], []]);
    expect(lostText(choice, 'app')).toBe('Harbor Maps is gone from Library, so it is not chosen any more. Choose an app.');
    expect(lostText(choice, 'account')).toBe('SideLink can no longer sign with alex@example.com, so it is not chosen any more. Choose an Apple Account.');
  });

  it('does not take the only other one when what a retry needs is missing', () => {
    const retry = startChoice({ accountId: 'original', ipaId: 'original', deviceUdid: 'original' });
    const choice = withAppAndAccount(see(retry, ALEX));
    expect([choice.app.ids, choice.device.ids, choice.account.ids]).toEqual([[], [], []]);
    expect(lostText(choice, 'app')).toBe('The app file for this install is not in Library. Upload it again and choose it here, or choose another app.');
    expect(lostText(choice, 'device')).toBe('The device for this install is not connected. Connect it and choose it here, or choose another one.');
    expect(lostText(choice, 'account')).toMatch(/^The Apple Account for this install is not signed in\./);
  });

  it('keeps what was chosen while everything is still there', () => {
    const choice = choose(see(startChoice({ deviceUdid: 'other' }), ALEX, OTHER), 'device', ['other']);
    expect(see(choice, OTHER, ALEX)).toBe(choice);
  });
});

describe('deleting an app file', () => {
  const file = (id: string, bundleName: string) => ({ id, bundleName, originalName: `${bundleName}.ipa` });
  const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
  const app = (overrides: Partial<InstalledApp>) => ({ ipaId: 'notes', status: 'active', appName: 'Notes', expiresAt: inDays(3), ...overrides }) as InstalledApp;

  it('asks a plain question when no app needs the file', () => {
    expect(describeFileDeletion([file('other', 'Other')], [app({})])).toBe('Delete "Other"? This cannot be undone.');
  });

  it('names the app that stops renewing, and when', () => {
    expect(describeFileDeletion([file('notes', 'Notes')], [app({ appName: 'My Notes' })]))
      .toBe(`Delete "Notes"? Without this file, SideLink can no longer renew My Notes. It stops working on ${formatDay(inDays(3))}. You would have to upload the same file again.`);
  });

  it('names no day when nobody knows when one of them ends', () => {
    const question = describeFileDeletion([file('notes', 'Notes')], [app({ expiresAt: inDays(3) }), app({ expiresAt: 'no date', appName: 'Old Notes' })]);
    expect(question).not.toMatch(/stops working|Invalid|NaN/);
    expect(question).toMatch(/can no longer renew Old Notes and Notes\./);
  });

  it('tells two phones with the same name apart', () => {
    const on = (deviceUdid: string) => app({ deviceUdid, deviceName: 'iPhone' });
    expect(describeFileDeletion([file('notes', 'Notes')], [on('00008110-000000000000AAAA'), on('00008110-000000000000BBBB')]))
      .toContain('can no longer renew Notes on iPhone (…00AAAA) and Notes on iPhone (…00BBBB).');
    expect(deviceInFull('00008110-000000000000AAAA', null)).toBe('A device that is not connected (00008110-000000000000AAAA)');
  });

  it('names every app, also deactivated ones, when several files go', () => {
    expect(describeFileDeletion([file('notes', 'Notes'), file('maps', 'Maps')], [
      app({ expiresAt: inDays(5) }), app({ ipaId: 'maps', appName: 'Maps', expiresAt: inDays(2) }), app({ status: 'deactivated', appName: 'Old Maps', ipaId: 'maps' }),
    ])).toBe(`Delete 2 files? Without these files, SideLink can no longer renew Maps and Notes. The first stops working on ${formatDay(inDays(2))}. Old Maps can no longer be reactivated. You would have to upload the same file again.`);
  });
});
