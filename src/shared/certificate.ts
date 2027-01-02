/** From here on a certificate "ends soon", on the computer and in the iPhone app. */
export const CERTIFICATE_ENDS_SOON_DAYS = 7;

/** Somebody pressed too often for a new one. A time follows. SideLink itself goes on trying, so this is only about the person. */
export const CERTIFICATE_PAUSED = 'SideLink has asked Apple for a new certificate with this account several times. You can try again after';

export function isCertificatePaused(error: string | null | undefined): boolean {
  return !!error?.startsWith(CERTIFICATE_PAUSED);
}

/**
 * Ended, by Apple or on its date. Nothing is signed with it any more, so there is
 * nothing to replace. The button Replace and the server both go by this.
 */
export function isCertificateOver({ revokedAt, expiresAt }: { revokedAt?: string | null; expiresAt: string }, now = Date.now()): boolean {
  return !!revokedAt || Date.parse(expiresAt) <= now;
}
