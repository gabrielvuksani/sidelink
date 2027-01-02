import { END_NOT_KNOWN, endTime } from './time-left';
import type { AppleAccount } from '../../../shared/types';
import type { AppleCertificateRecord } from './api';
import { CERTIFICATE_ENDS_SOON_DAYS } from '../../../shared/certificate';
import { UI_LIMITS } from '../../../shared/constants';

/** "Personal Team · Free". Without the type while SideLink does not know it. */
export function teamText(teamName: string | null | undefined, accountType: AppleAccount['accountType'] | undefined): string {
  const type = accountType === 'free' ? 'Free' : accountType === 'paid' ? 'Paid' : null;
  return [teamName || 'Unknown team', type].filter(Boolean).join(' · ');
}

/** A name for people. Apple's own code, such as iPhone16,1, only says which family it is. */
export function deviceModelText(productType: string | null | undefined, model?: string | null): string | null {
  const isCode = (text: string) => /^[A-Za-z]+\d+,\d+$/.test(text) || text === 'Unknown';
  if (model && !isCode(model)) return model;
  return /^(iPhone|iPad|iPod)/.exec(productType ?? '')?.[1] ?? null;
}

/** What is said of a device that SideLink only knows from before, see `isUncertain`. It can also be that no look has run for a minute, such as after sleep. */
export const notSeenText = (problem: string | null): string => problem === null ? 'Not seen for a while' : 'Not seen since the last look failed';

export type CertificateStatus = 'Ended early' | 'Expired' | 'Not seen at Apple' | typeof END_NOT_KNOWN | 'Ends soon' | 'Valid';

/** How a certificate stands. That Apple does not show it goes before its date, which only counts while Apple has it. */
export function certificateStatus({ expiresAt, revokedAt, notSeenSince }: Pick<AppleCertificateRecord, 'expiresAt' | 'revokedAt' | 'notSeenSince'>, now = Date.now()): CertificateStatus {
  const daysLeft = Math.ceil((Date.parse(expiresAt) - now) / 86_400_000);
  if (revokedAt) return 'Ended early';
  if (daysLeft <= 0) return 'Expired';
  if (notSeenSince) return 'Not seen at Apple';
  if (endTime(expiresAt) === null) return END_NOT_KNOWN;
  return daysLeft <= CERTIFICATE_ENDS_SOON_DAYS ? 'Ends soon' : 'Valid';
}

const CATEGORIES: Record<string, string> = {
  developer: 'Developer', entertainment: 'Entertainment', games: 'Games', lifestyle: 'Lifestyle',
  'photo-video': 'Photo & Video', social: 'Social', utilities: 'Utilities', other: 'Other',
};

/** A source writes one of AltStore's short names. Anything else is its own word and stays. */
export function sourceCategoryText(category: string | null | undefined): string | null {
  return category ? CATEGORIES[category] ?? category : null;
}

/** A note stays long enough to be read, and one that says what to do is longer. */
export function noteTimeMs(message: string): number {
  return Math.max(UI_LIMITS.toastTimeoutMs, message.length * 70);
}

/** What went wrong comes without a full stop. Another sentence can follow this. */
export const sentence = (text: string): string => text.replace(/[.]?$/, /[!?]$/.test(text) ? '' : '.');
