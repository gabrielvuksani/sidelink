// ─── Headers for Apple ─────────────────────────────────────────────
// What says to Apple which computer asks. Every request uses the one identity of
// this computer. None of these makes one: without an identity the person has to
// sign in, because Apple then asks for a code.

import { AccountLockedError, AppleAuthError, SignInPausedError } from '../utils/errors';
import { identityHeaders, readMachineIdentity, type MachineIdentity } from './machine-identity';

export type AnisetteData = Record<string, string>;

/** The password in the headers changes at every half minute of the clock. */
const PASSWORD_LASTS_MS = 30_000;
const windowOf = (time: number) => Math.floor(time / PASSWORD_LASTS_MS);

let recent: { host: string; window: number; headers: Promise<AnisetteData> } | null = null;

/** How often Apple has refused an identity since SideLink started, by its device number. */
const refusals = new Map<string, number>();
const timesRefused = ({ host }: MachineIdentity) => refusals.get(host) ?? 0;

/** From now on nothing goes out with it any more, whoever has headers of it and waits for something else. */
export function noteRefused(identity: MachineIdentity): void {
  refusals.set(identity.host, timesRefused(identity) + 1);
}

/** Says later whether this identity still counts. When Apple has refused it since, for somebody else, whatever began with it is worth nothing. */
export function watchIdentity(identity = readMachineIdentity()): () => boolean {
  const before = identity && timesRefused(identity);
  return () => identity !== null && timesRefused(identity) === before;
}

/**
 * For whatever Apple answers about a sign-in. Apple can refuse this computer for somebody else while it looks at it. Then
 * that sign-in is over whatever the answer is, and nothing may follow. Only a lock and a pause say more than that.
 * `check` throws when the identity of the sign-in no longer counts.
 */
export async function whatAppleSays<T>(check: () => void, answer: Promise<T>): Promise<T> {
  const said = await answer.catch((error: unknown) => {
    if (!(error instanceof AccountLockedError || error instanceof SignInPausedError)) check();
    throw error;
  });
  check();
  return said;
}

/** Headers for whoever keeps them over a wait. */
export interface KeptHeaders {
  headers: AnisetteData;
  isStillTaken: () => boolean;
  /** Throws when it is not. Apple would refuse whatever goes out with them, and count it. */
  check: () => void;
}

/** With the identity that is saved, or with the very one that was just looked at. */
export async function keepHeaders(identity: MachineIdentity | null = readMachineIdentity()): Promise<KeptHeaders> {
  if (!identity) throw needsNewIdentity();
  const isStillTaken = watchIdentity(identity);
  const check = () => { if (!isStillTaken()) throw needsNewIdentity(); };
  const window = windowOf(Date.now());
  if (recent?.host !== identity.host || recent.window !== window) {
    const headers = identityHeaders(identity);
    recent = { host: identity.host, window, headers };
    headers.catch(() => { recent = null; });
  }
  const headers = await recent!.headers;
  // Making them can take a while.
  check();
  return { headers, isStillTaken, check };
}

/** For a request that goes out at once. */
export async function getAnisetteData(identity?: MachineIdentity | null): Promise<AnisetteData> {
  return (await keepHeaders(identity)).headers;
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
