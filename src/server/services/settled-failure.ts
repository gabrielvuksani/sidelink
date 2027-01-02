// An old failure is shown on the app's card, on Today, in Activity and on the
// phone. All of them ask here whether it has been settled since. With a rule of
// its own, one of them would go on asking for something that is done.
import { saysWhyAccountWaits, WHY_ACCOUNTS_WAIT } from '../../shared/apple-account-words';
import { isCertificateOver } from '../../shared/certificate';
import type { Circumstances, InstallAgainReason, InstallJob, InstalledApp, RenewalWait } from '../../shared/types';
import type { Database } from '../state/database';
import { accountLocked, notInSideLink } from '../apple/apple-refusal';
import { asksToReplaceCertificate, CODE_PROBLEMS_TOO_LATE, signInPauseEnd } from '../utils/errors';
import { installAgainReasonIn, isRenewalBlockedMessage, MISSING_FILE_MESSAGE, RENEWAL_REVIEW_MESSAGE } from './install-recipe';

interface PublicRefreshFailure {
  code: string;
  message: string;
}

const INSTALL_AGAIN: Record<InstallAgainReason, PublicRefreshFailure> = {
  'account-gone': { code: 'account_gone', message: 'The Apple Account of this app is no longer in SideLink. Save its data, then install it again from Library' },
  'other-team': { code: 'other_team', message: 'This app belongs to another Apple team. Save its data, then install it again from Library' },
  'unclear-team': { code: 'unclear_team', message: 'SideLink cannot tell which Apple team this app belongs to. Save its data, then install it again from Library' },
};

/** What SideLink says when a sign-in did not work. src/server/apple has the errors, and a test goes through them. */
const SIGN_IN_FAILED = /sign in (?:again )?on the page apple account|refused this password|the (?:last )?sign-in\b|(?:accept|takes?) (?:the identity of )?this computer|takes no sign-in|sign(?:ing|s) in to apple/i;

/** The first sentence of each of these says what happened, and not yet what helps. So it is still true when it is over. The last one is how older versions said it. */
const WHY_NOT_SIGNED_IN = [
  ...WHY_ACCOUNTS_WAIT, ...Object.values(CODE_PROBLEMS_TOO_LATE), accountLocked(false).message, notInSideLink().message,
  'No code was entered in time', 'SideLink could not read the saved Apple password',
].map((words) => words.split('. ')[0].replace(/\.$/, ''));

/** Only words of its own, because a saved error can have more in it. "Sign in again" alone would be the wrong thing to do for a locked account. */
function whyNotSignedIn(message: string): string {
  return WHY_NOT_SIGNED_IN.find((why) => message.startsWith(why)) ?? 'Apple wants you to sign in again';
}

export function getPublicRefreshFailure(message: string): PublicRefreshFailure {
  if (message === RENEWAL_REVIEW_MESSAGE) {
    return { code: 'review_required', message: 'Renewal settings need a review' };
  }
  if (message === MISSING_FILE_MESSAGE) {
    return { code: 'app_file_missing', message: 'The file of this app is missing' };
  }
  const reason = installAgainReasonIn(message);
  if (reason) return INSTALL_AGAIN[reason];
  if (asksToReplaceCertificate(message)) {
    return { code: 'certificate_missing', message: 'The certificate has to be replaced on the page Apple Account' };
  }
  if (signInPauseEnd(message)) {
    return { code: 'sign_in_paused', message: 'SideLink waits before it signs in to Apple again' };
  }
  if (saysWhyAccountWaits(message) || SIGN_IN_FAILED.test(message)) {
    return { code: 'authentication_required', message: whyNotSignedIn(message) };
  }
  if (/cancel/i.test(message)) {
    return { code: 'refresh_cancelled', message: 'The renewal was cancelled' };
  }
  if (/timed?\s*out|timeout|took too long|was not done with this app/i.test(message)) {
    return { code: 'refresh_timed_out', message: 'The renewal took too long' };
  }
  if (/sign in (?:to apple )?again|2fa|two.?factor|verification code|no code was entered|wants a code|session.*expired|auth.*required|authentication|apple (?:id|account) or password|locked this apple (?:id|account)|adsid or idms_token|apple account not found|(?:does not know|no longer in sidelink).*apple (?:id|account)|apple (?:id|account).*no longer in sidelink/i.test(message)) {
    return { code: 'authentication_required', message: whyNotSignedIn(message) };
  }
  if (/could not check whether the device/i.test(message)) {
    return { code: 'device_unavailable', message: 'SideLink could not check whether the device is connected' };
  }
  if (/device.*(?:offline|unavailable|not connected|not paired)|(?:offline|unavailable).*device/i.test(message)) {
    return { code: 'device_unavailable', message: 'The device is not connected' };
  }
  if (/weekly.*(?:app id|limit)|(?:app id|account).*limit/i.test(message)) {
    return { code: 'apple_account_limit_reached', message: 'Apple allows no more App IDs right now' };
  }
  return { code: 'refresh_pipeline_failed', message: 'The renewal failed' };
}

/** Why an install or a renewal failed, in words that every page and the phone may show. What helps stands behind it. Null when only its step is known. */
export function knownFailure(message: string | null): string | null {
  const { code, message: words } = getPublicRefreshFailure(message ?? '');
  // The task ends, and the pause too. Who reads this later does not wait any more.
  if (code === 'sign_in_paused') return 'It was too early to sign in to Apple again';
  return code === 'refresh_pipeline_failed' ? null : words.split('. ')[0].replace('The renewal', 'It');
}

/** Whether signing in to Apple again is what helps, at once or after a while. */
export function isAboutSignIn(message: string | null): boolean {
  return message !== null && ['authentication_required', 'sign_in_paused'].includes(getPublicRefreshFailure(message).code);
}

/**
 * Whether what the app waits for is what this failure asks for. Then its next step says the same already.
 * An app can wait for a sign-in and have failed for another reason, and nobody would hear of that one.
 */
export function isAnsweredBy(waitsFor: RenewalWait | null, message: string): boolean {
  if (waitsFor === 'certificate') return asksToReplaceCertificate(message);
  return !!waitsFor && ['sign-in', 'unlock', 'sign-in-pause'].includes(waitsFor) && isAboutSignIn(message);
}

type App = Pick<InstalledApp, 'lastRefreshAt' | 'refreshCount' | 'certificateEndedAt' | 'renewalRepairRequired'>;
type Accounts = Pick<Database, 'getAppleAccount' | 'listCertificateMetadata'>;
interface Failure {
  message: string;
  at: string;
  accountId: string;
  /** Missing in what an older version saved. */
  when?: Circumstances | null;
}

/** How things stand now for this app. Saved with each failure, see `Circumstances`. */
export function readCircumstances(db: Accounts, accountId: string, app: App | null): Circumstances {
  const certificates = db.listCertificateMetadata(accountId);
  return {
    renewals: app?.refreshCount ?? null,
    hasCertificateEnded: !!app?.certificateEndedAt,
    certificates: certificates.length,
    endedCertificates: certificates.filter(({ revokedAt }) => revokedAt).length,
    signedInAt: db.getAppleAccount(accountId)?.lastAuthAt ?? null,
  };
}

/** What has happened since it failed. */
function changesSince(db: Accounts, { when, at, accountId }: Failure, app: App | null) {
  if (when) {
    const now = readCircumstances(db, accountId, app);
    return {
      isRenewed: now.renewals !== when.renewals,
      hasCertificateEnded: now.hasCertificateEnded && !when.hasCertificateEnded,
      haveCertificatesChanged: now.certificates !== when.certificates || now.endedCertificates !== when.endedCertificates,
      isSignedIn: now.signedInAt !== when.signedInAt,
    };
  }
  const isLater = (other: string | null | undefined) => !!other && Date.parse(other) > Date.parse(at);
  return {
    isRenewed: isLater(app?.lastRefreshAt),
    hasCertificateEnded: isLater(app?.certificateEndedAt),
    haveCertificatesChanged: db.listCertificateMetadata(accountId).some(cert => isLater(cert.createdAt) || isLater(cert.revokedAt)),
    isSignedIn: isLater(db.getAppleAccount(accountId)?.lastAuthAt),
  };
}

/** What the message asks for has been done since, or the app was renewed. A sign-in is left out. */
function isDone(db: Accounts, failure: Failure, app: App | null, since: ReturnType<typeof changesSince>): boolean {
  const { message, accountId } = failure;
  if (since.isRenewed) return true;
  if (isRenewalBlockedMessage(message)) return !app?.renewalRepairRequired;
  if (!asksToReplaceCertificate(message)) return false;
  // With nothing left to replace nobody can do it. The next renewal makes a new one. And SideLink goes
  // on with any that Apple shows: its list was only late, or there is another one.
  const left = db.listCertificateMetadata(accountId).filter(cert => !isCertificateOver(cert));
  return since.haveCertificatesChanged || since.hasCertificateEnded || left.length === 0 || left.some(cert => !cert.notSeenSince);
}

/**
 * True when the app was renewed since then, or when what the message asks for has
 * been done since: a review, a new certificate or a sign-in.
 */
export function isSettled(db: Accounts, failure: Failure, app: App | null): boolean {
  const since = changesSince(db, failure, app);
  return isDone(db, failure, app, since)
    || (isAboutSignIn(failure.message) && since.isSignedIn && db.getAppleAccount(failure.accountId)?.status === 'active');
}

/**
 * Whether the app has to wait no longer before SideLink tries it again by itself. A sign-in is no
 * reason here, because SideLink may have made it itself: two apps that Apple refuses would end each
 * other's wait for ever. When somebody signs in, the scheduler hears that and forgets the failure.
 */
export function endsWait(db: Accounts, failure: Failure, app: App): boolean {
  const since = changesSince(db, failure, app);
  // Whatever went wrong before, the app may not open now.
  return since.hasCertificateEnded || isDone(db, failure, app, since);
}

/** The same for a task that failed. */
export function isJobSettled(db: Accounts, job: InstallJob, app: App | null): boolean {
  return job.status === 'failed' && job.error !== null && isSettled(db, { message: job.error, at: job.updatedAt, accountId: job.accountId, when: job.failedWhen }, app);
}

/** The task with the answer beside it. It is worked out now, so the task's version says nothing about it. */
export function withSettled(db: Accounts & Pick<Database, 'getInstalledApp'>, { failedWhen, ...job }: InstallJob): InstallJob {
  return { ...job, isSettled: isJobSettled(db, { ...job, failedWhen }, job.installedAppId ? db.getInstalledApp(job.installedAppId) : null) };
}
