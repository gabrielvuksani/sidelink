// What the pages on the computer can do without a mouse, drawn without a browser.
import { createElement, type FunctionComponent } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { asButton } from '../src/client/src/lib/as-button';

beforeEach(() => { vi.stubGlobal('window', { location: { hostname: 'localhost', origin: 'http://localhost:4010' } }); });
afterEach(() => { vi.unstubAllGlobals(); });
// The type check that covers the tests knows no JSX, so it must not follow these.
const draw = async (path: string, name: string, props: object) => renderToStaticMarkup(createElement((await import(path))[name] as FunctionComponent<any>, props));

describe('a box that is pressed like a button', () => {
  const press = vi.fn();
  const key = (props: ReturnType<typeof asButton>, name: string) => {
    const preventDefault = vi.fn();
    props.onKeyDown({ key: name, preventDefault } as any);
    return preventDefault.mock.calls.length;
  };
  beforeEach(() => { press.mockClear(); });

  it('does the same once for a click, Enter and Space, and leaves every other key alone', () => {
    const props = asButton(press);
    expect(props).toMatchObject({ role: 'button', tabIndex: 0, 'aria-disabled': false });
    props.onClick();
    expect(press).toHaveBeenCalledTimes(1);
    // Space would scroll the page as well.
    expect([key(props, 'Enter'), key(props, ' ')]).toEqual([1, 1]);
    expect(press).toHaveBeenCalledTimes(3);
    expect([key(props, 'Tab'), key(props, 'a')]).toEqual([0, 0]);
    expect(press).toHaveBeenCalledTimes(3);
  });

  it('does nothing while it is busy, and says so', () => {
    const props = asButton(press, true);
    props.onClick();
    key(props, 'Enter');
    expect(press).not.toHaveBeenCalled();
    expect(props['aria-disabled']).toBe(true);
  });
});

it('the first app file can be chosen with the keyboard', async () => {
  const html = await draw('../src/client/src/pages/setup/UploadStep', 'UploadStep', { onNext: () => {}, onBack: () => {} });
  expect(html).toMatch(/<div role="button" tabindex="0" aria-disabled="false" aria-label="Upload an app file\./i);
});

it('Enter sends the sign-in to Apple, because it is a form with a button that sends it', async () => {
  const html = await draw('../src/client/src/pages/AppleAccountPage', 'SignInForm', { initialAppleId: 'owner@example.com', onDone: () => {} });
  expect(html).toMatch(/<form[^>]*>.*id="apple-id".*id="apple-pwd".*<button type="submit".*Sign in<\/button><\/form>/s);
});

it('but not while Apple has locked the account and its owner has not said that this is over', async () => {
  const form = (isCertain: boolean | null) => draw('../src/client/src/pages/AppleAccountPage', 'SignInForm', { initialAppleId: 'owner@example.com', knownLock: isCertain === null ? null : { appleId: 'owner@example.com', number: 7, isCertain }, onDone: () => {} });
  expect(await form(true)).toMatch(/<input type="checkbox"[^>]*\/>I unlocked this account at iforgot\.apple\.com/);
  // SideLink was cut off and does not know.
  expect(await form(false)).toMatch(/<input type="checkbox"[^>]*\/>I could sign in at account\.apple\.com/);
  expect(await form(null)).not.toContain('checkbox');
});

it('in setup as well, where the button stands below the form', async () => {
  const html = await draw('../src/client/src/pages/setup/AppleStep', 'AppleStep', { onNext: () => {} });
  expect(html).toMatch(/<form id="wiz-apple-form"[^>]*>.*id="wiz-apple-id".*id="wiz-apple-pwd".*<\/form>.*<button type="submit" form="wiz-apple-form"[^>]*>Sign in<\/button>/s);
  // The other buttons there send nothing.
  expect(html.match(/type="submit"/g)).toHaveLength(1);
  // A place for what it is doing is there before there is anything to say.
  expect(html).toContain('<div role="status" class="scroll-my-4"></div>');
});

it('and Enter creates the login one step before that', async () => {
  const html = await draw('../src/client/src/pages/setup/AccountStep', 'AccountStep', { access: 'code', onNext: () => {}, onBack: () => {} });
  expect(html).toMatch(/<form id="wiz-login-form"[^>]*>.*id="wiz-code".*id="wiz-user".*id="wiz-confirm".*<\/form>.*<button type="submit" form="wiz-login-form"[^>]*>Create login<\/button>/s);
  expect(html.match(/type="submit"/g)).toHaveLength(1);
});

it('a field for a code says a reason once, also when it stops the code and the next one', async () => {
  const wait = 'Apple wants SideLink to wait.';
  const field = (error: string) => draw('../src/client/src/components/AppleCodeField', 'AppleCodeField', {
    challenge: { requires2FA: true, id: 'request', msLeft: 1, appleId: 'owner@example.com', authType: 'x', trustedPhoneNumbers: [], sentTo: null, problem: wait }, onChallenge: () => {}, code: '', onCode: () => {}, onSubmit: () => {}, error,
  });
  expect((await field(wait)).split(wait)).toHaveLength(2);
  const two = await field('That code was wrong.');
  expect([two.split(wait).length, two.match(/role="alert"/g)!.length]).toEqual([2, 2]);
});
