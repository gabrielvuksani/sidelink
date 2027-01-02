// What the pages on the computer have in common, drawn without a browser: one shell for windows, one box for
// what went wrong, one place that says "nothing yet", and no button inside another one.
import fs from 'node:fs';
import path from 'node:path';
import { createElement, type FunctionComponent, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Load, listIn } from '../src/client/src/lib/loads';
import { devicesIn, lists, logLines } from '../src/client/src/lib/lists';
import { endLogin } from '../src/client/src/lib/login';
import { projectHelperAppleAccount } from '../src/server/services/helper-rest-projector';
import { REASONS } from '../src/shared/apple-account-words';

const CLIENT = path.resolve(__dirname, '../src/client/src');
beforeEach(() => {
  vi.stubGlobal('window', { location: { hostname: 'localhost', origin: 'http://localhost:4010', search: '' } });
  endLogin();
});
afterEach(() => { vi.unstubAllGlobals(); });

// The type check that covers the tests knows no JSX, so it must not follow these.
const part = async (file: string, name = 'default') => (await import(`${CLIENT}/${file}`))[name] as FunctionComponent<any>;
const draw = async (file: string, name: string, props: object, ...children: any[]) => renderToStaticMarkup(createElement(await part(file, name), props, ...children));
/** A page inside everything that App.tsx puts around it. */
const drawPage = async (file: string) => {
  const around = await Promise.all([part('components/Toast', 'ToastProvider'), part('components/ConfirmModal', 'ConfirmProvider'), part('components/InstallModal', 'InstallModalProvider')]);
  const page = createElement(await part(`pages/${file}`)) as ReactElement;
  return renderToStaticMarkup(createElement(MemoryRouter, null, around.reduceRight((inside, Around) => createElement(Around, null, inside), page)));
};

describe('a list', () => {
  const list = async (answers: (string[] | Error)[]) => {
    const from = new Load<string[]>('Your app files', async () => { const next = answers.shift()!; if (next instanceof Error) throw next; return next; });
    while (answers.length > 0) await from.read();
    return draw('components/LoadedList', 'LoadedList', { from, loading: 'LOADING', empty: 'NOTHING YET', children: (files: string[]) => `THE LIST OF ${files.length}` });
  };

  it.each([
    ['nothing has come yet', [], /^LOADING$/],
    ['a good answer had nothing in it', [[]], /^NOTHING YET$/],
    ['a good answer had something in it', [['a']], /^THE LIST OF 1$/],
    ['the first request failed', [new Error('SideLink did not answer')], /role="alert".*Your app files did not load\. SideLink did not answer\.<.*Try again<\/button><\/div><\/div>$/s],
    ['a later request failed', [['a', 'b'], new Error('SideLink did not answer.')], /did not answer\. What you see here is from before\..*Try again.*THE LIST OF 2$/s],
    ['a later request failed and there was nothing before', [[], new Error('Not now')], /Not now\.<.*Try again<\/button><\/div><\/div>$/s],
    ['it works again', [new Error('Not now'), ['a']], /^THE LIST OF 1$/],
  ])('is right when %s', async (_name, answers, words) => {
    const html = await list(answers);
    expect(html).toMatch(words);
    if (answers.at(-1) instanceof Error) expect(html).not.toMatch(/NOTHING YET|LOADING/);
  });

  it('is not empty when the answer has no list', () => {
    expect(listIn({ data: [] })).toEqual([]);
    expect(() => listIn({})).toThrow(/without a list/);
  });

  it('says once what did not load, with one way to try again', async () => {
    const fails = (what: string, before?: string) => {
      const load = new Load(what, async () => { throw new Error('SideLink is busy'); });
      if (before) load.arrived(before as never);
      return load;
    };
    const loads = [fails('Your apps'), new Load('Your devices', async () => []), fails('Your App IDs'), fails('The updates', 'before')];
    await Promise.all(loads.map((load) => load.read()));
    const html = await draw('components/LoadedList', 'LoadErrors', { of: loads });
    expect(html).toContain('Your apps, your App IDs and the updates did not load. SideLink is busy. What you still see of that is from before.');
    expect(html.match(/Try again/g)).toHaveLength(1);
    expect(await draw('components/LoadedList', 'LoadErrors', { of: [loads[1]] })).toBe('');
  });
});

describe('the box for what went wrong', () => {
  it('has only its words read out, and not its button', async () => {
    const html = await draw('components/ErrorBox', 'ErrorBox', { id: 'why', title: 'Signing in did not work', message: 'Wrong password', onRetry: async () => {} });
    expect(html.match(/role="alert"/g)).toHaveLength(1);
    expect(html).toMatch(/<div id="why" role="alert"><p[^>]*>Signing in did not work<\/p><p[^>]*>Wrong password<\/p><\/div><button/);
  });

  it('is there for a form only when it was refused', async () => {
    const props = { id: 'login-error', message: '' };
    expect(await draw('components/ErrorBox', 'FormError', props)).toBe('');
    expect(await draw('components/ErrorBox', 'FormError', { ...props, message: 'Wrong password' })).toMatch(/id="login-error" role="alert"/);
  });
});

describe('a window', () => {
  it('has a name, both ends for Tab and a place for messages', async () => {
    const html = await draw('components/ModalWindow', 'ModalWindow', { labelledBy: 'title', onClose: () => {}, panelClassName: 'panel' }, 'INSIDE');
    expect(html).toMatch(/^<dialog tabindex="-1" aria-labelledby="title".*<span data-window-end="true" tabindex="0".*class="panel">INSIDE<.*<div><\/div><span data-window-end="true" tabindex="0"[^>]*><\/span><\/dialog>$/s);
  });

  it('is built in one place only', () => {
    const files = fs.readdirSync(CLIENT, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.tsx'));
    const having = (words: RegExp) => files.filter((file) => words.test(fs.readFileSync(path.join(CLIENT, file), 'utf8'))).map((file) => path.basename(file)).sort();
    expect(having(/<dialog|showModal|role="dialog"|aria-modal/)).toEqual(['ModalWindow.tsx']);
    expect(having(/<ModalWindow/)).toEqual(['CommandPalette.tsx', 'ConfirmModal.tsx', 'HelperPairingPanel.tsx', 'InstallModal.tsx', 'MobileNavigation.tsx', 'RenewalRepairDialog.tsx']);
  });
});

/** Everything that can be pressed and stands inside something else that can be pressed. */
function pressedTogether(html: string): string[] {
  const open: Array<{ tag: string; isPressed: boolean }> = [];
  const found: string[] = [];
  for (const [, end, tag, attributes, isEmpty] of html.matchAll(/<(\/?)([a-z][a-z0-9]*)([^>]*?)(\/?)>/g)) {
    if (end) { open.length = open.map((entry) => entry.tag).lastIndexOf(tag); continue; }
    const isPressed = /^(button|a|select|textarea)$/.test(tag) || / role="button"/.test(attributes) || (tag === 'input' && !/aria-hidden/.test(attributes));
    if (isPressed && open.some((entry) => entry.isPressed)) found.push(`<${tag}${attributes}>`);
    if (!isEmpty) open.push({ tag, isPressed });
  }
  return found;
}

describe('no button stands inside another one', () => {
  const app = { id: 'a', appName: 'Field Notes', originalBundleId: 'com.example.notes', bundleId: 'com.example.notes', accountId: 'me', deviceUdid: 'phone', status: 'active', expiresAt: '2099-01-01T00:00:00.000Z', installedAt: '2026-01-01T00:00:00.000Z' };
  const account = { id: 'me', appleId: 'alex@example.com', teamId: 'TEAM', teamName: 'Personal Team', accountType: 'free', status: 'active' };
  const appId = { id: 'x', accountId: 'me', name: 'Field Notes', bundleId: 'com.example.notes', originalBundleId: 'com.example.notes', createdAt: '2026-01-01T00:00:00.000Z' };
  const usage = { accountId: 'me', appleId: 'alex@example.com', teamId: 'TEAM', weeklyCreated: 1, weeklyLimit: 10 };
  const source = { id: 's', name: 'Feed', url: 'https://example.com/a.json', enabled: true, isBuiltIn: false, appCount: 1, lastFetchedAt: '2026-01-01T00:00:00.000Z' };
  const file = { id: 'f', originalName: 'a.ipa', bundleName: 'Field Notes', bundleId: 'com.example.notes', bundleShortVersion: '1', bundleVersion: '1', fileSize: 1, extensions: [], entitlements: {}, warnings: [] };

  it.each([
    ['SourcesPage', () => { lists.sources.arrived([source] as never); lists.sourceApps.arrived([{ name: 'Field Notes', bundleIdentifier: 'com.example.notes', downloadURL: 'https://example.com/a.ipa' }] as never); }, /Import Field Notes/],
    ['InstalledPage', () => { lists.apps.arrived([app] as never); lists.accounts.arrived([account] as never); lists.appIds.arrived({ ids: [appId], usage: [usage] } as never); }, /Open Apple Account/],
    ['AppsPage', () => lists.appFiles.arrived([file] as never), /Install Field Notes/],
    ['DevicesPage', () => lists.devices.arrived({ found: [{ udid: 'phone', name: 'Phone', productType: 'iPhone17,1', connection: 'online', transport: 'usb', paired: true }], problem: null } as never), /Pair with Phone/],
    ['AppleAccountPage', () => { lists.accounts.arrived([account] as never); lists.appIds.arrived({ ids: [appId], usage: [usage] } as never); lists.certificates.arrived([]); }, /alex@example\.com/],
    ['LogsPage', () => logLines[''].arrived([{ id: 'l', at: '2026-01-01T00:00:00.000Z', level: 'info', code: 'X', message: 'Started', meta: null }]), /Started/],
    ['SettingsPage', () => {}, /Automatic renewal/],
    ['LoginPage', () => {}, /Forgot your password/],
  ])('on %s', async (page, arrive, words) => {
    arrive();
    const html = await drawPage(page);
    expect(html).toMatch(words);
    expect(pressedTogether(html)).toEqual([]);
  });

  it.each([
    ['unauthenticated', 'APPLE_DECRYPT_FAILED', 'Enter the password'], ['session_expired', 'APPLE_AUTH_INVALID_CREDENTIALS', 'Enter the password'], ['requires_2fa', 'APPLE_2FA_OTHER_SIGN_IN', 'Enter the password'],
    ['unauthenticated', 'APPLE_AUTH_ACCOUNT_NOT_FOUND', 'Check the address'], ['unauthenticated', 'APPLE_NEW_WAY', 'Sign in again'], ['requires_2fa', null, 'Enter the code'], ['locked', null, 'Sign in after unlocking'],
    ['active', null, null],
  ])('and the one on an Apple Account names what it leads to: %s, %s', async (status, statusReason, words) => {
    lists.accounts.arrived([projectHelperAppleAccount({ ...account, createdAt: '2026-01-01T00:00:00.000Z', status, statusReason })] as never);
    const html = await drawPage('AppleAccountPage');
    expect(html.match(/<button id="sign-in-me"[^>]*>([^<]*)<\/button>/)?.[1] ?? null).toBe(words);
    expect(html.includes(REASONS.APPLE_DECRYPT_FAILED)).toBe(status === 'unauthenticated' && statusReason === 'APPLE_DECRYPT_FAILED');
  });

  it('and one would be found', () => {
    expect(pressedTogether('<div role="button"><p>a<input type="file" aria-hidden="true"/></p><button>b</button></div><button>c</button>')).toEqual(['<button>']);
  });

  it('and what is folded away cannot be reached with Tab', async () => {
    expect(await draw('components/Shared', 'Collapsible', { title: 'App IDs' }, 'INSIDE')).toMatch(/aria-expanded="false".*inert="">INSIDE/s);
    expect(await draw('components/Shared', 'Collapsible', { title: 'App IDs', defaultOpen: true }, 'INSIDE')).not.toMatch(/inert/);
  });
});

describe('setup', () => {
  it('has no way back to making the login once it is made', async () => {
    const provider = await part('components/Toast', 'ToastProvider');
    const step = async (name: string, props: object) => renderToStaticMarkup(createElement(provider, null, createElement(await part(`pages/setup/${name}`, name), props)));
    expect(await step('AppleStep', { onNext() {} })).not.toContain('Back');
    expect(await step('DeviceStep', { onNext() {}, onBack() {} })).toContain('Back');
  });

  it.each([['device', 'Create your SideLink login'], ['apple', 'Create your SideLink login'], ['welcome', 'Welcome to SideLink'], [null, 'Welcome to SideLink']])('opens at a step that can be done, with %s remembered', async (remembered, title) => {
    vi.stubGlobal('localStorage', { getItem: () => remembered, setItem() {} });
    const html = await drawPage('SetupWizard');
    expect(html.match(/<h2[^>]*>([^<]*)</)?.[1]).toBe(title);
  });
});

it('the tabs in Settings name what they open, and say which one is open', async () => {
  const html = await drawPage('SettingsPage');
  const panel = html.match(/<div role="tabpanel" id="([^"]+)" aria-labelledby="([^"]+)"/)!;
  expect(html).toContain(`aria-controls="${panel[1]}"`);
  expect(html.match(/aria-controls=/g)).toHaveLength(1);
  expect(html).toMatch(new RegExp(`role="tab" id="${panel[2]}" aria-selected="true"`));
});

it('Activity shows what people should know of a step that went well, with the name of the step and not as an error', async () => {
  const step = (name: string, note?: string) => ({ name, status: 'completed', startedAt: null, completedAt: null, error: null, ...(note ? { note } : {}) });
  const ledger = (steps: object[]) => draw('features/activity/ActivityReceipt', 'ActivityPipelineLedger', { job: { status: 'running', steps } });
  const html = await ledger([step('validate', 'SideLink installs this app without its watch app.'), step('sign')]);
  expect(html).toMatch(/<div aria-live="polite" aria-relevant="additions"><p class="sl-activity-step-note"><strong>Check the app:<\/strong> SideLink installs this app without its watch app\.<\/p><\/div>/);
  expect(html).not.toMatch(/alert/);
  expect(await ledger([step('validate')])).not.toMatch(/sl-activity-step-note/);
});

it('Devices says in one calm line when SideLink could not look everywhere, and keeps the list', async () => {
  const phone = { udid: 'phone', name: 'Phone', productType: 'iPhone17,1', connection: 'online', transport: 'usb', paired: true };
  const problem = 'SideLink could not look for devices. Try again in a moment.';
  lists.devices.arrived(devicesIn({ data: [phone as never], problem }));
  const html = await drawPage('DevicesPage');
  expect(html).toContain(`<p role="status" class="text-[12px] leading-5 text-[var(--sl-muted)]">This list may not be complete. ${problem}</p>`);
  expect(html).toMatch(/Pair with Phone/);
  expect(html).not.toMatch(/role="alert"/);
  lists.devices.arrived(devicesIn({ data: [phone as never] }));
  expect(await drawPage('DevicesPage')).not.toMatch(/may not be complete/);
});

describe('a device SideLink only knows from before', () => {
  const phone = (name: string, more = {}) => ({ udid: `00008140-${name}`, name, model: 'iPhone', iosVersion: '26.2', productType: 'iPhone17,1', connection: 'online', transport: 'usb', paired: true, batteryLevel: 80, ...more }) as never;
  const problem = 'SideLink could not look for devices. Try again in a moment.';
  const count = (html: string, label: string) => html.match(new RegExp(`>${label}</[^>]+>\\s*<[^>]+>([^<]*)<`))?.[1];

  it('stays on the page with its name, and nothing says that it is there now', async () => {
    lists.devices.arrived(devicesIn({ data: [phone('Alex', { isUncertain: true })], problem }));
    const html = await drawPage('DevicesPage');
    expect(html).toMatch(/Not seen now<.*>Alex<.*>Not seen since the last look failed</s);
    expect(html).not.toMatch(/Found now|Online|>\s*Paired|80%|Checked:|Pair with|>USB<\/span>/);
    expect([count(html, 'Found'), count(html, 'USB'), count(html, 'Wi-Fi')]).toEqual(['0', '0', '0']);
  });

  it('stands apart from one that was seen, and only that one counts', async () => {
    lists.devices.arrived(devicesIn({ data: [phone('Alex', { isUncertain: true }), phone('River')], problem }));
    const html = await drawPage('DevicesPage');
    expect(html).toMatch(/Found now<.*>River<.*Not seen now<.*>Alex</s);
    expect([count(html, 'Found'), count(html, 'USB')]).toEqual(['1', '1']);
    expect(html.match(/title="Online"/g)).toHaveLength(1);
  });

  it('is not said to have failed when no look has run for a while', async () => {
    lists.devices.arrived(devicesIn({ data: [phone('Alex', { isUncertain: true })] }));
    const html = await drawPage('DevicesPage');
    expect(html).toContain('>Not seen for a while<');
    expect(html).not.toMatch(/failed/);
  });

  it('says so in Install inside its own label, so a screen reader hears it with the name', async () => {
    lists.devices.arrived(devicesIn({ data: [phone('Alex', { isUncertain: true }), phone('River')], problem }));
    const none = { ids: [], lost: [], hadChoice: false };
    const html = await draw('components/InstallChoices', 'DeviceChoice', { choice: { app: none, device: none, account: none, isTouched: false, names: {} }, onChoose() {} });
    const labels = [...html.matchAll(/<label.*?<\/label>/gs)].map(([label]) => label.replace(/<[^>]*>/g, ''));
    expect(labels).toEqual(['Select all (2)', 'AlexNot seen since the last look failed · iOS 26.2 · iPhone', 'RiverUSB · iOS 26.2 · iPhone']);
  });
});

it('no button waits for a mouse that may not be there', () => {
  const having = (pattern: RegExp) => (fs.readdirSync(CLIENT, { recursive: true }) as string[]).filter((file) => file.endsWith('.tsx') && pattern.test(fs.readFileSync(path.join(CLIENT, file), 'utf8')));
  expect(having(/opacity-0|group-hover:opacity/)).toEqual([]);
  const rule = fs.readFileSync(path.join(CLIENT, 'index.css'), 'utf8').match(/@media ([^{]*)\{\s*([^{]*\.sl-hover-action) \{ opacity: 0; \}/)!;
  expect(rule[1]).toContain('(hover: hover)');
  expect(rule[2]).toContain(':not(:hover, :focus-within)');
  expect(having(/sl-hover-action/).map((file) => path.basename(file)).sort()).toEqual(['AppsPage.tsx', 'LogsPage.tsx']);
});
