// The one answer to "is this failure over", whoever shows it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { SignInGuard, type Errand } from '../src/server/apple/sign-in-guard';
import { accountLocked, notInSideLink } from '../src/server/apple/apple-refusal';
import { savedAppleIdKey } from '../src/server/apple/code-request';
import { SignInNotes } from '../src/server/apple/sign-in-notes';
import { Database } from '../src/server/state/database';
import { REASONS, whyAccountWaits } from '../src/shared/apple-account-words';
import { createEncryptionProvider } from './support/encryption';
import { noteSignIn } from './support/sign-ins';
import { MISSING_FILE_MESSAGE, RENEWAL_REVIEW_MESSAGE } from '../src/server/services/install-recipe';
import { installAgainText } from '../src/shared/renewal-due';
import { endsWait, getPublicRefreshFailure, isAboutSignIn, isJobSettled, isSettled, knownFailure, readCircumstances } from '../src/server/services/settled-failure';
import { Apple2FARequiredError, CertificateMissingError, CertificatePausedError, certificatePauseIn, CODE_PROBLEMS_TOO_LATE, describeError, signInPauseEnd, SignInPausedError } from '../src/server/utils/errors';
import type { InstallJob } from '../src/shared/types';

const BEFORE = '2026-07-20T10:00:00.000Z';
const FAILED = '2026-07-20T11:00:00.000Z';
const SINCE = '2026-07-20T12:00:00.000Z';
const MISSING = new CertificateMissingError('Apple no longer shows it.').message;
const SIGN_IN = new Apple2FARequiredError('trustedDeviceSecondaryAuth').message;
const PAUSED = describeError(new SignInPausedError('Apple wants SideLink to wait. The next sign-in is possible at', '2:05 PM', 'Trying more often makes it take longer.'));
const LOCKED = 'The phone was locked. Unlock it and try again.';

type World = { renewed?: string; ended?: string; review?: boolean; made?: string; otherEnded?: string; expires?: string; signedIn?: string; status?: string; another?: boolean; isShown?: boolean };
const world = ({ renewed, ended, review, made = BEFORE, otherEnded, expires = '2999-01-01T00:00:00.000Z', signedIn = BEFORE, status = 'active', another, isShown }: World) => ({
  db: { getAppleAccount: () => ({ status, lastAuthAt: signedIn }), listCertificateMetadata: () => [
    // SideLink notes that Apple does not show it together with the message.
    { createdAt: made, revokedAt: otherEnded ?? null, expiresAt: expires, notSeenSince: isShown ? null : FAILED },
    ...another ? [{ createdAt: BEFORE, revokedAt: null, expiresAt: '2999-01-01T00:00:00.000Z', notSeenSince: FAILED }] : [],
  ] } as any,
  app: { lastRefreshAt: renewed ?? BEFORE, certificateEndedAt: ended ?? null, renewalRepairRequired: review ?? false } as any,
});

it.each<[string, string, World, boolean]>([
  ['nothing has happened since', LOCKED, {}, false],
  ['a renewal since', LOCKED, { renewed: SINCE }, true],
  ['a new certificate says nothing about a locked phone', LOCKED, { made: SINCE, ended: SINCE, signedIn: SINCE }, false],
  ['the certificate is still missing', MISSING, {}, false],
  ['two are missing', MISSING, { another: true }, false],
  ['one of the two is there, so SideLink goes on with that', MISSING, { another: true, isShown: true }, true],
  ['a sign-in brings no certificate', MISSING, { signedIn: SINCE }, false],
  ['a new certificate since', MISSING, { made: SINCE }, true],
  ['Apple shows it again', MISSING, { isShown: true }, true],
  ['the certificate has ended since', MISSING, { otherEnded: SINCE }, true],
  ['the one of this app has ended since', MISSING, { ended: SINCE }, true],
  // Then there is no Replace any more, so a renewal must not wait for it.
  ['the certificate has reached its date since', MISSING, { expires: SINCE }, true],
  ['it reached its date while Apple was asked', MISSING, { expires: BEFORE }, true],
  ['another one has reached its date since', MISSING, { expires: SINCE, another: true }, false],
  ['another one had ended before, and has reached its date since', MISSING, { otherEnded: BEFORE, expires: SINCE, another: true }, false],
  ['another one had ended before', MISSING, { ended: BEFORE, otherEnded: BEFORE, another: true }, false],
  ['nobody has signed in', SIGN_IN, { status: 'requires_2fa' }, false],
  ['a sign-in since', SIGN_IN, { signedIn: SINCE }, true],
  ['a sign-in since that Apple has refused again', SIGN_IN, { signedIn: SINCE, status: 'session_expired' }, false],
  ['SideLink may not sign in yet', PAUSED, {}, false],
  ['a sign-in since then', PAUSED, { signedIn: SINCE }, true],
  ['the review is still to do', RENEWAL_REVIEW_MESSAGE, { review: true }, false],
  ['the review is done', RENEWAL_REVIEW_MESSAGE, {}, true],
  ['the file is there again', MISSING_FILE_MESSAGE, {}, true],
  ['the app has another team', installAgainText('other-team'), { review: true }, false],
  ['the team is back', installAgainText('other-team'), {}, true],
])('%s', (_name, message, since, expected) => {
  const { db, app } = world(since);
  expect(isSettled(db, { message, at: FAILED, accountId: 'a' }, app)).toBe(expected);
  const job = { status: 'failed', error: message, updatedAt: FAILED, accountId: 'a' } as InstallJob;
  expect(isJobSettled(db, job, app)).toBe(expected);
  expect(isJobSettled(db, { ...job, status: 'completed' }, app)).toBe(false);
});

// SideLink may have signed in itself. The scheduler hears it when a person did, and forgets the failure then.
it.each([SIGN_IN, PAUSED])('a sign-in settles it, and yet ends no wait: %s', (message) => {
  const before = world({});
  const failure = { message, at: FAILED, accountId: 'a' };
  const { db, app } = world({ signedIn: SINCE });
  for (const when of [undefined, readCircumstances(before.db, 'a', before.app)]) {
    expect([isSettled(db, { ...failure, when }, app), endsWait(db, { ...failure, when }, app)]).toEqual([true, false]);
  }
});

it('the limit for certificates and the one for signing in are never taken for each other', () => {
  const certificate = describeError(new CertificatePausedError(Date.now() + 60_000));
  expect([certificatePauseIn(certificate), signInPauseEnd(certificate), isAboutSignIn(certificate)]).toEqual([expect.stringContaining('You can try again after'), null, false]);
  expect([certificatePauseIn(PAUSED), signInPauseEnd(PAUSED), isAboutSignIn(PAUSED)]).toEqual([null, '2:05 PM', true]);
});

it('every sentence of the gate is about signing in, so a sign-in settles it', async () => {
  const encryption = createEncryptionProvider('a made-up secret');
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-settled-'));
  const gateDb = new Database(path.join(folder, 'gate.sqlite'), encryption);
  const guard = new SignInGuard(new SignInNotes(gateDb), encryption);
  const isWanted = () => true;
  const said = new Map<string, string>();
  const ask = async (errand: Errand, code = 503) => {
    try {
      const { sent } = await guard.pass(errand, async () => ({ error: true, error_code: code, step: 'init' }));
      if (code === -22406 && errand.kind === 'password') guard.end(sent, 'wrong-password', errand);
    } catch (error) { said.set((error as Error).message.replace(/\d.*/, ''), describeError(error)); }
  };
  const password = (appleId: string, text = 'password') => ({ kind: 'password', appleId, password: text, isWanted }) as const;
  try {
    for (let press = 0; press < 5; press += 1) await ask(password('often@example.com'));
    for (let press = 0; press < 5; press += 1) await ask({ kind: 'question', isWanted });
    for (let press = 0; press < 3; press += 1) await ask({ kind: 'identity', isWanted });
    for (let press = 0; press < 2; press += 1) await ask(password('wrong@example.com'), -22406);
    await ask(password('offline@example.com'), -7);
    for (let press = 0; press < 2; press += 1) await ask(password('locked@example.com'), -20209);
    // Cut off during the sign-in of one account: that one needs a word, and all the others an hour.
    const cut = noteSignIn(gateDb, savedAppleIdKey('cut@example.com'));
    for (const appleId of ['cut@example.com', 'another@example.com']) await ask(password(appleId));
    gateDb.deleteAppleSignIn(cut);
    for (let press = 0; press < 2; press += 1) await ask(password('paused@example.com'), 429);
  } finally {
    gateDb.close();
    fs.rmSync(folder, { recursive: true, force: true });
  }
  // Eight rules, and the one for no internet, which is no sign-in matter.
  expect([...said.keys()].sort()).toHaveLength(9);
  for (const message of said.values()) {
    const isAboutSignIn = !message.includes('could not reach Apple');
    expect(isSettled(world({ signedIn: SINCE }).db, { message, at: FAILED, accountId: 'a' }, world({}).app), message).toBe(isAboutSignIn);
    expect(['authentication_required', 'sign_in_paused'].includes(getPublicRefreshFailure(message).code), message).toBe(isAboutSignIn);
  }
});

it.each<[string, string | null]>([...Object.keys(REASONS).map((reason): [string, string] => ['unauthenticated', reason]), ['unauthenticated', null], ['session_expired', null], ['locked', null], ['requires_2fa', null]])('why an account waits is about signing in: %s, %s', (status, statusReason) => {
  for (const signInPausedUntil of [null, SINCE]) {
    const message = whyAccountWaits({ status, statusReason, signInPausedUntil });
    for (const said of [message, `${message} Sign in again on the page Apple Account.`]) {
      expect(isSettled(world({ signedIn: SINCE }).db, { message: said, at: FAILED, accountId: 'a' }, world({}).app), said).toBe(true);
      // Today and Activity name it. For a locked account "sign in again" would be the wrong thing to do.
      expect(knownFailure(`${said} RAW-ERROR`)).toBe(message.split('. ')[0].replace(/\.$/, ''));
    }
  }
});

it('a first install that failed has no app, and a new certificate settles it too', () => {
  const { db } = world({ made: SINCE });
  expect(isSettled(db, { message: MISSING, at: FAILED, accountId: 'a' }, null)).toBe(true);
  expect(isSettled(db, { message: LOCKED, at: FAILED, accountId: 'a' }, null)).toBe(false);
});

it.each([
  ['the account is locked', describeError(accountLocked()), 'Apple has locked this Apple Account'],
  ['nobody knows whether it is', describeError(accountLocked(false)), 'SideLink was cut off during the last sign-in and does not know whether Apple has locked this Apple Account'],
  ['it was too early, and that stays true when the pause is over', PAUSED, 'It was too early to sign in to Apple again'],
  ['nobody entered the code', 'No code was entered in time. Sign in again on the page Apple Account, then start again.', 'No code was entered in time'],
  ['the last code was wrong', CODE_PROBLEMS_TOO_LATE.APPLE_2FA_INVALID_CODE, 'That code was wrong, and there is no time left for another one'],
  ['the saved password cannot be read', REASONS.APPLE_DECRYPT_FAILED, 'SideLink can no longer read the saved password of this Apple Account'],
  ['an older version could not read it', 'SideLink could not read the saved Apple password. Sign in to Apple again', 'SideLink could not read the saved Apple password'],
  ['the account is gone', describeError(notInSideLink()), 'This Apple Account is no longer in SideLink'],
  ['Apple wants a code', SIGN_IN, 'Apple wants a code'],
  ['an older version said it in its own words', 'The Apple session has expired', 'Apple wants you to sign in again'],
])('a task that stopped at the sign-in says why, without what helps and without the raw error: %s', (_what, error, reason) => {
  expect(knownFailure(`${error} RAW-ERROR`)).toBe(reason);
});
