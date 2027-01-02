// The shared place to type a code from Apple, drawn without a browser.
import { createElement, type FunctionComponent } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { api } from '../src/client/src/lib/api';
import { afterRefusal, challengeAfter, cleanCode, enterCodeText, saysMore, typedAfter, watchCode } from '../src/client/src/lib/apple-code';
import type { Apple2FAChallenge } from '../src/shared/types';

// The type check that covers the tests knows no JSX, so it must not follow this one.
const component = '../src/client/src/components/AppleCodeField';
let AppleCodeField: FunctionComponent<Record<string, unknown>>;
beforeAll(async () => { ({ AppleCodeField } = await import(component)); });

const phones = [{ id: 1, numberWithDialCode: '+1 (•••) •••-••12' }, { id: 2, numberWithDialCode: '+1 (•••) •••-••34' }];
const challenge = (change: Partial<Apple2FAChallenge> = {}): Apple2FAChallenge =>
  ({ requires2FA: true, id: 'request', msLeft: 600_000, appleId: 'owner@example.com', authType: 'trustedDeviceSecondaryAuth', trustedPhoneNumbers: phones, sentTo: 'devices', codesSent: 1, problem: null, ...change });
const draw = (request: Apple2FAChallenge | null, error?: string) => renderToStaticMarkup(createElement(AppleCodeField, {
  challenge: request, onChallenge() {}, isSending: false, onSending() {}, code: '', onCode() {}, onSubmit() {}, error,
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

describe('a code that ends while it stands on a screen', () => {
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
  const watched = (...answers: unknown[]) => {
    vi.useFakeTimers();
    const ask = vi.spyOn(api, 'getAppleCodeState');
    for (const answer of answers) ask.mockImplementationOnce(async () => { if (answer === 'offline') throw new Error('offline'); return { ok: true, data: answer } as never; });
    const ends: boolean[] = [];
    const open: number[] = [];
    return { ask, ends, open, ...watchCode('request', ({ request, isSignedIn }) => { if (request) open.push(request.codesSent); else ends.push(isSignedIn); }) };
  };
  const open = (msLeft: number) => ({ request: challenge({ msLeft }), isSignedIn: false });
  const over = { request: null, isSignedIn: false };

  it('is asked about at once and at its end, and that is told once', async () => {
    const { ask, ends, look } = watched(open(60_000), over);
    await vi.advanceTimersByTimeAsync(60_000);
    expect([ask.mock.calls, ends]).toEqual([[['request']], []]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect([ask.mock.calls.length, ends]).toEqual([2, [false]]);
    look();
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(ends).toEqual([false]);
  });

  it('is asked about sooner when something changes, and says when somebody has signed in with it', async () => {
    const { ends, look } = watched(open(60_000), { request: null, isSignedIn: true });
    await vi.advanceTimersByTimeAsync(5_000);
    look();
    await vi.advanceTimersByTimeAsync(0);
    expect(ends).toEqual([true]);
  });

  it('hands on everything that is known each time, so that a new way is seen too', async () => {
    const { open: seen, look } = watched(open(60_000), { request: challenge({ codesSent: 2, sentTo: 2 }), isSignedIn: false });
    await vi.advanceTimersByTimeAsync(0);
    look();
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual([1, 2]);
  });

  it('is asked about every ten seconds while only the last check keeps it open', async () => {
    const { ask, ends } = watched(open(0), open(0), over);
    await vi.advanceTimersByTimeAsync(9_000);
    expect(ask).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(11_000);
    expect([ask.mock.calls.length, ends]).toEqual([3, [false]]);
  });

  it('is not called over when SideLink gives no answer', async () => {
    const { ask, ends } = watched('offline', 'offline', over);
    await vi.advanceTimersByTimeAsync(10_000);
    expect([ask.mock.calls.length, ends]).toEqual([2, []]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(ends).toEqual([false]);
  });

  it('is nobody\'s business any more when the screen is gone', async () => {
    const { ask, ends, stop, look } = watched(over);
    stop();
    look();
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect([ask.mock.calls.length, ends]).toEqual([1, []]);
  });
});

describe('what was typed', () => {
  const before = challenge();
  const sent = challenge({ codesSent: 2 });
  const asked = challenge({ id: 'another', codesSent: 1 });

  it.each([
    ['stays when only time has passed', '123', challenge({ msLeft: 1 }), null, '123'],
    ['stays when no new code came', '123', challenge({ problem: 'Apple did not send the SMS.' }), { on: before, code: '123' }, '123'],
    ['goes when another screen asked for a new code', '123', sent, null, ''],
    ['goes when Apple asked for another one', '123', asked, null, ''],
    ['goes when it stood there before the press', '123', sent, { on: before, code: '123' }, ''],
    ['stays when it was typed after the press, because it can be the new one', '654321', sent, { on: before, code: '123' }, '654321'],
    ['stays then also when Apple asked for another one', '654321', asked, { on: before, code: '' }, '654321'],
  ] as const)('%s', (_what, typed, now, press, left) => expect(typedAfter(typed, before, now, press)).toBe(left));

  it('goes after an older press here as well, when the next code was asked for elsewhere', () => {
    expect(typedAfter('654321', sent, challenge({ codesSent: 3 }), { on: before, code: '' })).toBe('');
  });

  it('and a screen says more only when there is more to say', () => {
    expect([challenge({ msLeft: 1 }), sent, asked, challenge({ sentTo: 2 }), challenge({ problem: 'x' })].map((now) => saysMore(before, now))).toEqual([false, true, true, true, true]);
  });
});

describe('after a refusal', () => {
  afterEach(() => { vi.restoreAllMocks(); });
  const over = { data: { ok: false, error: 'over', data: null } };

  it('asks what became of the request before anybody is told to start over', async () => {
    const ask = vi.spyOn(api, 'getAppleCodeState').mockResolvedValueOnce({ ok: true, data: { request: null, isSignedIn: true } } as never)
      .mockResolvedValueOnce({ ok: true, data: { request: challenge({ id: 'another' }), isSignedIn: false } } as never).mockRejectedValueOnce(new Error('offline'));
    expect([await afterRefusal('request', over), await afterRefusal('request', over), await afterRefusal('request', over)]).toEqual([
      { request: null, isSignedIn: true }, { request: challenge({ id: 'another' }), isSignedIn: false }, { request: null, isSignedIn: false },
    ]);
    expect(ask).toHaveBeenCalledWith('request');
  });

  it('asks nothing when the answer says it', async () => {
    const ask = vi.spyOn(api, 'getAppleCodeState');
    expect(await afterRefusal('request', { data: { data: challenge() } })).toEqual({ request: challenge(), isSignedIn: false });
    expect(await afterRefusal('request', new Error('offline'))).toEqual({ request: undefined, isSignedIn: false });
    expect(await afterRefusal(undefined, over)).toEqual({ request: null, isSignedIn: false });
    expect(ask).not.toHaveBeenCalled();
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
