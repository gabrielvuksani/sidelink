import { isCertificatePaused } from './certificate';
import { formatTime, formatWhen } from './format-day';
import type { AutoRefreshState, InstallAgainReason, InstalledApp } from './types';

type App = Pick<InstalledApp, 'expiresAt' | 'certificateEndedAt'>;

/** False when what is saved is no date. Then nobody knows how long the app works. */
export function isEndKnown(app: Pick<App, 'expiresAt'>): boolean {
  return Number.isFinite(Date.parse(app.expiresAt));
}

/**
 * The one rule for when an app is due: when it enters the saved renewal window,
 * and at once when the certificate it was signed with has ended or nobody knows
 * its end. Whether SideLink may renew it is another question.
 */
export function dueAt(app: App, windowMs: number): number {
  return app.certificateEndedAt || !isEndKnown(app) ? 0 : Date.parse(app.expiresAt) - windowMs;
}

/**
 * Whatever replaces a working app has to last longer. One whose certificate has
 * ended may not work any more, so there every valid date is good enough.
 */
export function hasToLastLonger(app: Pick<App, 'certificateEndedAt'>): boolean {
  return !app.certificateEndedAt;
}

export function isRenewalDue(app: App, windowMs: number, now = Date.now()): boolean {
  return dueAt(app, windowMs) <= now;
}

/** A started renewal can still wait in line or for a code, so this promises no more than that. */
export const RENEWAL_STARTED = 'A renewal has started. Follow it in Activity.';

type Blocked = Pick<InstalledApp, 'renewalRepairRequired' | 'sourceFileMissing' | 'mustInstallAgain'>;

/**
 * What its owner can do for an app that SideLink cannot renew as it is. Null when it can. Every page, the phone
 * and every notice go by this order: with a new file or a review, the app of another team still cannot be renewed.
 */
export function whatHelps(app: Blocked): 'install-again' | 'file' | 'review' | null {
  if (!app.renewalRepairRequired) return null;
  return app.mustInstallAgain ? 'install-again' : app.sourceFileMissing ? 'file' : 'review';
}

const WHY_INSTALL_AGAIN: Record<InstallAgainReason, [one: string, several: string]> = {
  'account-gone': [
    'The Apple Account of this app is no longer in SideLink, so SideLink cannot renew it.',
    'The Apple Accounts of these apps are no longer in SideLink, so SideLink cannot renew them.',
  ],
  // The bundle ID belongs to the team an app was installed with, so nobody else can sign the same app.
  'other-team': [
    'This app belongs to another Apple team than the one SideLink uses now, so SideLink cannot renew it.',
    'These apps belong to another Apple team than the one SideLink uses now, so SideLink cannot renew them.',
  ],
  'unclear-team': [
    'SideLink has two different Apple teams saved for this app. It cannot tell which one the app belongs to, so it does not renew it.',
    'SideLink has two different Apple teams saved for each of these apps. It cannot tell which one they belong to, so it does not renew them.',
  ],
};

/** Every page, the phone and every task say it in these words. */
export function installAgainText(reason: InstallAgainReason, isOne = true): string {
  return isOne
    ? `${WHY_INSTALL_AGAIN[reason][0]} You can install it again from Library, but the new app starts without its data. Save or export that first, and keep the old app until you have checked the new one.`
    : `${WHY_INSTALL_AGAIN[reason][1]} You can install them again from Library, but the new apps start without their data. Save or export that first, and keep the old apps until you have checked the new ones.`;
}

/**
 * The one rule for when an app says what happens next: as long as it is due. Every page and
 * the phone show this sentence as it is, so none of them decides that again.
 */
export function nextStepOf(app: Blocked, state: Omit<AutoRefreshState, 'nextStep'>): string | null {
  if (!state.isDue) return null;
  if (state.refreshInProgress) return RENEWAL_STARTED;
  if (app.mustInstallAgain) return installAgainText(app.mustInstallAgain);
  if (app.sourceFileMissing) return 'SideLink can renew it after you upload its file again.';
  if (app.renewalRepairRequired) return 'SideLink can renew it after you review its settings.';
  return nextStepText({ ...state, isPaused: isCertificatePaused(state.lastError) });
}

/**
 * What SideLink does next about a due app, or what it waits for. `who` is the app or several of them.
 * `isPaused` after too many presses: then only SideLink itself can try again so soon.
 * Beside a certificate "it" could be either, and people do renew certificates.
 */
export function nextStepText({ waitsFor, nextTryAt, isPaused = false }: Pick<AutoRefreshState, 'waitsFor' | 'nextTryAt'> & { isPaused?: boolean }, who = 'it'): string {
  const apps = who === 'it' ? 'this app' : who;
  if (waitsFor === 'sign-in') return `Sign in to Apple again${nextTryAt ? ` after ${formatWhen(nextTryAt)}` : ''} so SideLink can renew ${who}.`;
  if (waitsFor === 'unlock') return `Apple has locked your Apple Account. Unlock it at iforgot.apple.com and wait about ten minutes. Then sign in on your computer, so SideLink can renew ${who}.`;
  if (waitsFor === 'sign-in-pause' && nextTryAt) return `SideLink waits until ${formatWhen(nextTryAt)} before it signs in to Apple again, so that Apple does not lock the account. Then it renews ${who}.`;
  if (waitsFor === 'certificate') return `On your computer, open Apple Account and replace the certificate, so SideLink can renew ${apps}.`;
  if (waitsFor === 'owner') return `Automatic renewal is off, so SideLink waits until you renew ${who} yourself.`;
  if (waitsFor === 'phone') return `SideLink renews ${who} as soon as the device is back in reach.`;
  if (waitsFor === 'certificate-retry' && nextTryAt) return `SideLink asks Apple for a new certificate again at ${formatTime(nextTryAt)}, and then renews ${apps}. If you do not want to wait, open Apple Account on your computer and replace the certificate.`;
  if (waitsFor === 'old-certificate' && nextTryAt) return `An older certificate at Apple keeps ${apps} from lasting longer. SideLink tries again at ${formatTime(nextTryAt)}.`;
  if (waitsFor === 'apple-answer' && nextTryAt) return `Apple did not say whether it ended a certificate. SideLink looks again at ${formatTime(nextTryAt)}, and then renews ${apps}.`;
  if (waitsFor === 'retry' && nextTryAt) return `SideLink tries again at ${formatTime(nextTryAt)}${isPaused ? '' : `, or at once when you renew ${who} yourself`}.`;
  return `SideLink renews ${who} next.`;
}
