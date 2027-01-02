// ─── Headers for Apple ─────────────────────────────────────────────
// What says to Apple which computer asks. Every request uses the one identity of
// this computer. None of these makes one: without an identity the person has to
// sign in, because Apple then asks for a code.

import { AppleAuthError } from '../utils/errors';
import { identityHeaders, readMachineIdentity, type MachineIdentity } from './machine-identity';

export type AnisetteData = Record<string, string>;

/** The password in the headers changes at every half minute of the clock. */
const PASSWORD_LASTS_MS = 30_000;
const windowOf = (time: number) => Math.floor(time / PASSWORD_LASTS_MS);

let recent: { host: string; window: number; headers: Promise<AnisetteData> } | null = null;

/** With the identity that is saved, or with the very one that was just looked at. */
export async function getAnisetteData(identity: MachineIdentity | null = readMachineIdentity()): Promise<AnisetteData> {
  if (!identity) throw needsNewIdentity();
  const window = windowOf(Date.now());
  if (recent?.host !== identity.host || recent.window !== window) {
    const headers = identityHeaders(identity);
    recent = { host: identity.host, window, headers };
    headers.catch(() => { recent = null; });
  }
  return recent!.headers;
}

export function needsNewIdentity(): AppleAuthError {
  return new AppleAuthError('APPLE_NO_IDENTITY', 'SideLink has to sign in to Apple anew on this computer', 'Sign in on the page Apple Account. Apple then asks for a code.');
}

/** Headers for a request to Apple's developer pages. */
export async function buildAppleHeaders(extraHeaders?: Record<string, string>): Promise<Record<string, string>> {
  // The code and the SMS need these two as well. The developer pages do not.
  const { 'X-Apple-I-MD-LU': _user, 'X-Apple-I-MD-RINFO': _routing, ...headers } = await getAnisetteData();
  return { ...headers, ...extraHeaders };
}
