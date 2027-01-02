// The shared place to type a code from Apple, drawn without a browser.
import { createElement, type FunctionComponent } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, describe, expect, it } from 'vitest';
import { challengeAfter, cleanCode, enterCodeText } from '../src/client/src/lib/apple-code';
import type { Apple2FAChallenge } from '../src/shared/types';

// The type check that covers the tests knows no JSX, so it must not follow this one.
const component = '../src/client/src/components/AppleCodeField';
let AppleCodeField: FunctionComponent<Record<string, unknown>>;
beforeAll(async () => { ({ AppleCodeField } = await import(component)); });

const phones = [{ id: 1, numberWithDialCode: '+1 (•••) •••-••12' }, { id: 2, numberWithDialCode: '+1 (•••) •••-••34' }];
const challenge = (change: Partial<Apple2FAChallenge> = {}): Apple2FAChallenge =>
  ({ requires2FA: true, appleId: 'owner@example.com', authType: 'trustedDeviceSecondaryAuth', trustedPhoneNumbers: phones, sentTo: 'devices', problem: null, ...change });
const draw = (request: Apple2FAChallenge | null, error?: string) => renderToStaticMarkup(createElement(AppleCodeField, {
  challenge: request, onChallenge() {}, code: '', onCode() {}, onSubmit() {}, error,
}));

describe('where to look for the code', () => {
  it.each([
    [challenge(), /shown on your other Apple devices/],
    [challenge({ sentTo: 2 }), /by SMS to \+1 \(•••\) •••-••34/],
    [challenge({ sentTo: 1, trustedPhoneNumbers: [] }), /sent you by SMS/],
    [challenge({ sentTo: null }), /has not sent a code/],
    [null, /code from Apple/],
  ])('%#', (request, text) => expect(enterCodeText(request)).toMatch(text));
});

describe('the field', () => {
  it('always offers a new code and every phone', () => {
    const page = draw(challenge({ sentTo: 1 }));
    expect(page).toContain('Send a new code');
    for (const phone of phones) expect(page).toContain(`SMS to ${phone.numberWithDialCode}`);
    expect(page).not.toContain('role="alert"');
  });

  it('shows why Apple sent nothing, and a wrong code next to the field', () => {
    expect(draw(challenge({ sentTo: null, problem: 'Apple did not send the SMS: Too many codes.' }))).toMatch(/role="alert"[^>]*>Apple did not send the SMS: Too many codes\./);
    const page = draw(challenge(), 'That code was wrong.');
    expect(page).toMatch(/aria-invalid="true"/);
    const [, described] = page.match(/aria-describedby="([^"]+)"/)!;
    expect(page).toMatch(new RegExp(`id="${described.split(' ')[1]}" role="alert"[^>]*>That code was wrong\\.`));
  });

  it('can be typed in before the page knows where the code went', () => {
    expect(draw(null)).not.toContain('Send a new code');
    expect(draw(null)).toContain('autoComplete="one-time-code"');
  });
});

it('takes codes the way people paste them', () => {
  expect(['123 456', '123-456', ' 1234567 ', 'code: 123456'].map(cleanCode)).toEqual(['123456', '123456', '123456', '123456']);
});

it('tells a closed request from an answer that says nothing about it', () => {
  expect(challengeAfter({ data: { ok: false, error: 'over', data: null } })).toBeNull();
  expect(challengeAfter({ data: { ok: false, error: 'wrong', data: challenge() } })).toEqual(challenge());
  expect(challengeAfter(new Error('offline'))).toBeUndefined();
});
