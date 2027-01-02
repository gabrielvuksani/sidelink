// The one answer to "is this failure over", whoever shows it.
import { expect, it } from 'vitest';
import { MISSING_FILE_MESSAGE, RENEWAL_REVIEW_MESSAGE } from '../src/server/services/install-recipe';
import { isJobSettled, isSettled } from '../src/server/services/settled-failure';
import { Apple2FARequiredError, CertificateMissingError } from '../src/server/utils/errors';
import type { InstallJob } from '../src/shared/types';

const BEFORE = '2026-07-20T10:00:00.000Z';
const FAILED = '2026-07-20T11:00:00.000Z';
const SINCE = '2026-07-20T12:00:00.000Z';
const MISSING = new CertificateMissingError('Apple no longer shows it.').message;
const SIGN_IN = new Apple2FARequiredError('trustedDeviceSecondaryAuth').message;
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
  ['the review is still to do', RENEWAL_REVIEW_MESSAGE, { review: true }, false],
  ['the review is done', RENEWAL_REVIEW_MESSAGE, {}, true],
  ['the file is there again', MISSING_FILE_MESSAGE, {}, true],
])('%s', (_name, message, since, expected) => {
  const { db, app } = world(since);
  expect(isSettled(db, { message, at: FAILED, accountId: 'a' }, app)).toBe(expected);
  const job = { status: 'failed', error: message, updatedAt: FAILED, accountId: 'a' } as InstallJob;
  expect(isJobSettled(db, job, app)).toBe(expected);
  expect(isJobSettled(db, { ...job, status: 'completed' }, app)).toBe(false);
});

it('a first install that failed has no app, and a new certificate settles it too', () => {
  const { db } = world({ made: SINCE });
  expect(isSettled(db, { message: MISSING, at: FAILED, accountId: 'a' }, null)).toBe(true);
  expect(isSettled(db, { message: LOCKED, at: FAILED, accountId: 'a' }, null)).toBe(false);
});
