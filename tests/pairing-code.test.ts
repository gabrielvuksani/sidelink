// A code to pair a phone with. Looking at it again may not end it, and one that is over cannot be used.
import crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { usablePairing } from '../src/client/src/lib/pairing';
import { consumePairingCode, createPairingCode, revokeHelperAccess, showPairingCode } from '../src/server/services/helper-pairing-service';
import type { AppContext } from '../src/server/context';
import { lists, lookAtPairingCode, newPairingCode } from '../src/client/src/lib/lists';
import { problemOf } from '../src/client/src/lib/loads';
import { endLogin } from '../src/client/src/lib/login';
import { answerByHand } from './support/by-hand';

describe('the code SideLink gives', () => {
  let ctx: AppContext;
  let settings: Map<string, string>;
  beforeEach(() => {
    vi.useFakeTimers();
    settings = new Map();
    ctx = { db: { getSetting: (key: string) => settings.get(key) ?? null, setSetting: (key: string, value: string) => { settings.set(key, value); } } } as unknown as AppContext;
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('is the same one for a second look, with the time that is left', () => {
    const first = showPairingCode(ctx);
    vi.advanceTimersByTime(20_000);
    expect(showPairingCode(ctx)).toEqual({ ...first, ttlMs: first.ttlMs - 20_000 });
    expect(consumePairingCode(ctx, first.code)).not.toBeNull();
  });

  it('is another one when somebody asks for that, and the one before it no longer works', () => {
    vi.spyOn(crypto, 'randomInt').mockReturnValueOnce(111_111 as never).mockReturnValueOnce(222_222 as never);
    expect(showPairingCode(ctx).code).toBe('111111');
    createPairingCode(ctx);
    expect(showPairingCode(ctx).code).toBe('222222');
    expect(consumePairingCode(ctx, '111111')).toBeNull();
    expect(consumePairingCode(ctx, '222222')).not.toBeNull();
  });

  it.each([
    ['its time is over', () => { vi.advanceTimersByTime(60_000); }],
    ['a phone used it', () => { consumePairingCode(ctx, showPairingCode(ctx).code); }],
    ['every phone was shut out', () => { revokeHelperAccess(ctx); }],
  ])('is a new one when %s', (_name, happen) => {
    showPairingCode(ctx);
    happen();
    const before = settings.get('helper_pairing_code_sha256');
    const next = showPairingCode(ctx);
    expect(next.ttlMs).toBe(60_000);
    expect(settings.get('helper_pairing_code_sha256')).not.toBe(before);
    expect(consumePairingCode(ctx, next.code)).not.toBeNull();
  });

  it('is saved only as a hash', () => {
    const { code } = showPairingCode(ctx);
    expect([...settings.values()]).not.toContain(code);
  });
});

describe('the code on the page', () => {
  const value = { code: '123456', ttlMs: 60_000, qrPayload: '{}', backendUrl: null, candidateAddresses: [] };
  const here = { state: 'loaded', value, at: 1_000, problem: null } as const;

  it('can be used until its time is over', () => {
    expect(usablePairing(here, 60_999)).toMatchObject({ code: '123456', endsAt: 61_000 });
    expect(usablePairing(here, 61_000)).toBeNull();
  });

  it('cannot be used when nobody knows if it was replaced', () => {
    expect(usablePairing({ ...here, problem: 'SideLink does not answer' }, 2_000)).toBeNull();
    expect(usablePairing({ state: 'loading' }, 2_000)).toBeNull();
  });
});

describe('the code the page keeps', () => {
  const POST = 'POST /system/helper/pairing-code';
  const code = (number: string, ttlMs = 60_000) => ({ code: number, ttlMs, qrPayload: '{}' });
  let sideLink: ReturnType<typeof answerByHand>;
  const usable = () => usablePairing(lists.pairingCode.get(), Date.now())?.code ?? null;
  const looks = () => sideLink.of(POST);
  beforeEach(() => { endLogin(); sideLink = answerByHand(); vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it('ends when it ends at SideLink, however long the answer took', async () => {
    const asked = Date.now();
    lookAtPairingCode();
    vi.setSystemTime(asked + 20_000);
    await looks()[0].answer(code('111111', 30_000));
    expect(usable()).toBe('111111');
    vi.setSystemTime(asked + 30_000);
    expect(usable()).toBeNull();
  });

  it('stays out of use after a look that failed, also when the page was left and opened again', async () => {
    const leave = lists.pairingCode.subscribe(() => {});
    lookAtPairingCode();
    await looks()[0].answer(code('111111'));
    lookAtPairingCode();
    await looks()[1].lose();
    expect(usable()).toBeNull();
    leave();
    const close = lists.pairingCode.subscribe(() => {});
    // Copy is pressed before the next look has an answer.
    lookAtPairingCode();
    expect(usable()).toBeNull();
    expect(problemOf(lists.pairingCode.get())).toContain('did not answer');
    await looks()[2].answer(code('111111'));
    expect(usable()).toBe('111111');
    close();
  });

  it('is not made good by the answer to an earlier look', async () => {
    lookAtPairingCode();
    lookAtPairingCode();
    await looks()[1].lose();
    await looks()[0].answer(code('111111'));
    expect(usable()).toBeNull();
  });

  it('is the new one somebody asked for, and no look in between brings back the old one', async () => {
    lookAtPairingCode();
    const making = newPairingCode();
    lookAtPairingCode();
    expect(looks().map(({ body }) => body)).toEqual([{ fresh: false }, { fresh: true }]);
    await looks()[1].answer(code('222222'));
    await making;
    await looks()[0].answer(code('111111'));
    expect(usable()).toBe('222222');
    lookAtPairingCode();
    expect(looks()).toHaveLength(3);
  });
});
