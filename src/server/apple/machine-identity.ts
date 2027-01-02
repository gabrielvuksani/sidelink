// ─── Machine identity ──────────────────────────────────────────────
// Apple wants to know which computer signs in. This computer has one identity
// for that, for as long as Apple takes it: the same device number, serial number
// and names in every request, also after an update of SideLink. Another one makes
// Apple ask for a code, so SideLink never makes one by itself.
//
// Apple's own library does the arithmetic, in a separate program that gets bytes
// and gives bytes back. Asking Apple and keeping the identity happens here.

import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { runCommand } from '../utils/command';
import { AppleAuthError, AppleRuntimeError } from '../utils/errors';
import { buildPlist } from '../utils/plist';
import { findBundledProgram, getDefaultDataDir, getPythonBinaryPath, getPythonPackagesPath, getScriptsPath, hasBundledPython, writePrivateFile } from '../utils/paths';
import type { CommandResult } from '../types';
import { APPLE_CLIENT } from './apple-client';
import { asNumber } from './apple-reading';
import { knownRefusal, NOT_SENT, notReached } from './apple-refusal';
import { authLogger } from './auth-logger';
import { AppleRefusal, askForIdentity, IDENTITY_MS, NoAnswerError } from './identity-connection';
import { getMacLibrary } from './mac-library';
import type { AppleAnswer, SignInGuard } from './sign-in-guard';

const LOOKUP = 'https://gsa.apple.com/grandslam/GsService2/lookup';
/** What Apple gives a Mac. Only used when Apple's answer has none. */
const USUAL_ROUTING = 50660608;
/** What the library says when it finds no identity in what it was given. */
const NO_IDENTITY = '(-45061)';

export interface MachineIdentity {
  /** 16 random bytes. The library takes them for this Mac, and the device number is made from them. */
  host: string;
  /** What the library gave back when the identity was finished. */
  identity: string;
  /** Apple gives this number with the identity and wants it back with every code. */
  routing: string;
  /** How SideLink named itself when it was made. Apple compares that. */
  client: Record<string, string>;
  madeAt: string;
  /** When Apple took it at a sign-in without an account. Before that, no password goes out with it. */
  takenAt: string | null;
}

export const machineIdentityPath = () => path.join(getDefaultDataDir(), 'apple-identity.json');
/** Made with another library, which Apple refuses since November 2026. It stays where it is, for an older SideLink. */
const olderIdentityPath = () => path.join(getDefaultDataDir(), 'anisette.provisioning');

/** Whether people signed in here before, with an identity Apple no longer takes. */
export const hasOnlyOlderIdentity = () => !fs.existsSync(machineIdentityPath()) && fs.existsSync(olderIdentityPath());

export function readMachineIdentity(): MachineIdentity | null {
  let text: string;
  try {
    text = fs.readFileSync(machineIdentityPath(), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    // A file we may not open is a problem to report, not an identity to replace.
    throw new AppleRuntimeError(`SideLink cannot read the identity of this computer: ${(error as Error).message}`);
  }
  try {
    const saved: unknown = JSON.parse(text);
    if (isWhole(saved)) return saved;
  } catch { /* Said below. */ }
  setIdentityAside('damaged');
  return null;
}

/** Otherwise every sign-in would run into the same broken field. What the names in `client` say is up to the version that made it. */
function isWhole(saved: unknown): saved is MachineIdentity {
  const { host, identity, routing, client, takenAt } = (saved ?? {}) as Record<string, unknown>;
  const names = (typeof client === 'object' ? client ?? {} : {}) as Record<string, unknown>;
  const bytes = (value: unknown) => (typeof value === 'string' && Buffer.from(value, 'base64').toString('base64') === value ? Buffer.from(value, 'base64').length : 0);
  return bytes(host) === 16 && bytes(identity) > 0 && typeof routing === 'string' && /^\d+$/.test(routing)
    && Object.keys(APPLE_CLIENT).every((name) => names[name]) && Object.values(names).every((name) => typeof name === 'string')
    && (takenAt === null || (typeof takenAt === 'string' && !Number.isNaN(Date.parse(takenAt))));
}

function save(identity: MachineIdentity): void {
  writePrivateFile(machineIdentityPath(), JSON.stringify(identity, null, 2));
}

/**
 * Keeps the file under another name, so nothing is lost. The next sign-in makes a new identity.
 * Only the one that was `used`: by now there may be another one, and that did nothing wrong.
 */
export function setIdentityAside(why: 'damaged' | 'refused', used?: MachineIdentity): void {
  if (used && readMachineIdentity()?.host !== used.host) return;
  const kept = `${machineIdentityPath()}.${why}-${Date.now()}`;
  fs.renameSync(machineIdentityPath(), kept);
  authLogger.warn(`The identity of this computer at Apple was ${why}. It was kept as ${path.basename(kept)}.`);
}

/** Null when there is another one by now, because somebody put an older folder back. Apple said nothing about that one. */
export function noteIdentityTaken(identity: MachineIdentity): MachineIdentity | null {
  const saved = readMachineIdentity();
  // When the file is gone it comes back: Apple has just taken this one, and another would need a new code.
  if (saved && (saved.host !== identity.host || saved.identity !== identity.identity)) return null;
  const taken = { ...identity, takenAt: new Date().toISOString() };
  save(taken);
  return taken;
}

/**
 * Asks Apple for a new identity. Only when a person signs in, because Apple then asks that person for a code.
 * It counts from the first question on, because that one names the device number. Only a throwaway one needs no guard.
 */
export async function makeMachineIdentity(door?: { guard: SignInGuard; isWanted: () => boolean }): Promise<MachineIdentity> {
  if (fs.existsSync(machineIdentityPath())) throw new Error('This computer already has an identity');
  const library = await getMacLibrary();
  const host = randomBytes(16);
  let begun: number | undefined;
  const from = performance.now();
  const ask = async (url: string, given?: Record<string, string>): Promise<Record<string, any>> => {
    const send = () => askForIdentity(url, {
      ...deviceHeaders(host), 'X-Apple-I-Client-Time': `${new Date().toISOString().slice(0, 19)}Z`, 'X-Apple-I-TimeZone': 'UTC', 'X-Apple-Locale': 'en_US',
    }, given && buildPlist({ Header: {}, Request: given }), from + IDENTITY_MS - performance.now()).catch(whatAppleSaid);
    if (!door) return orThrow(await send());
    const { answer, sent } = await door.guard.pass({ kind: 'identity', of: begun, isWanted: door.isWanted }, send);
    begun ??= sent;
    return orThrow(answer);
  };

  try {
    const { urls } = await ask(LOOKUP);
    const [start, finish] = [needed(urls?.midStartProvisioning), needed(urls?.midFinishProvisioning)];
    const spim = needed((await ask(start, {})).Response?.spim);
    let routing = '';
    let problem: unknown = null;
    const { identity } = await runIdentityProgram({ do: 'start', library, host: host.toString('base64'), from_apple: spim }, async (forApple) => {
      try {
        const { Response } = await ask(finish, { cpim: forApple });
        routing = routingIn(Response?.['X-Apple-I-MD-RINFO']);
        return { token: needed(Response?.ptm), trust_key: needed(Response?.tk) };
      } catch (error) {
        problem = error;
        throw error;
      }
    }).catch((error: unknown) => { throw problem ?? error; });
    const made: MachineIdentity = { host: host.toString('base64'), identity, routing, client: { ...APPLE_CLIENT }, madeAt: new Date().toISOString(), takenAt: null };
    // Somebody may have put an older folder back in the meantime. Then that one counts.
    const other = readMachineIdentity();
    if (other) return other;
    // Apple knows this device number from now on and gives it no second identity, so this comes before anything else.
    save(made);
    authLogger.info('Apple made an identity for this computer');
    return made;
  } finally {
    if (begun) door!.guard.end(begun, 'done');
  }
}

/** Apple's no in the same form as the one to a sign-in. */
function whatAppleSaid(error: unknown): AppleAnswer {
  if (error instanceof AppleRefusal) return { error: true, error_code: error.code, error_message: error.message, http_status: error.httpStatus };
  if (error instanceof NoAnswerError) return { error: true, error_code: error.wasSent ? 0 : NOT_SENT, error_message: error.message, reason: error.reason };
  throw error;
}

function orThrow(answer: AppleAnswer): Record<string, any> {
  if (!answer.error) return answer;
  const code = Number(answer.error_code);
  if (code === NOT_SENT) throw notReached(String(answer.reason));
  throw knownRefusal(code) ?? new AppleAuthError('GSA_UNANSWERED', `${code ? 'Apple did not make an identity for this computer' : 'Apple did not answer when SideLink asked for an identity'}: ${answer.error_message}`, 'Try again later.');
}

/** What an identity cannot be made without. */
function needed(said: unknown): string {
  if (typeof said === 'string' && said) return said;
  throw new AppleAuthError('GSA_UNANSWERED', 'Apple gave no clear answer when SideLink asked for an identity', 'Try again later.');
}

/** One that cannot be read would be saved, and count as damaged from then on. */
function routingIn(said: unknown = USUAL_ROUTING): string {
  const routing = asNumber(said);
  return needed(routing !== null && routing >= 0 ? String(routing) : null);
}

/** The headers that go with every request to Apple. The password in them is good for about half a minute. */
export async function identityHeaders(saved: MachineIdentity): Promise<Record<string, string>> {
  try {
    const { password, machine } = await runIdentityProgram({ do: 'password', library: await getMacLibrary(), host: saved.host, identity: saved.identity });
    return {
      ...saved.client, ...deviceHeaders(Buffer.from(saved.host, 'base64')),
      'X-Apple-I-MD': password, 'X-Apple-I-MD-M': machine, 'X-Apple-I-MD-RINFO': saved.routing,
    };
  } catch (error) {
    if ((error as Error).message.includes(NO_IDENTITY)) setIdentityAside('damaged', saved);
    throw error;
  }
}

/** Always in the same spelling: Apple compares it, letter by letter. */
function deviceHeaders(host: Buffer): Record<string, string> {
  const hex = host.toString('hex').toUpperCase();
  return {
    'X-Mme-Device-Id': [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-'),
    'X-Apple-I-MD-LU': createHash('sha256').update(host).digest('hex').toUpperCase(),
  };
}

// ─── The program ────────────────────────────────────────────────────

/** Asks nothing of Apple and needs no library, so the pages can run it at any time. */
export function checkIdentityProgram(): Promise<CommandResult> {
  const { program, args } = identityProgram();
  return runCommand(program, { args: [...args, '--check'], timeoutMs: 60_000, env: programEnv() });
}

/** Starts it once for this one question. `next` answers what it asks in between. */
async function runIdentityProgram(
  question: Record<string, string>,
  next?: (forApple: string) => Promise<Record<string, string>>,
): Promise<Record<string, string>> {
  const { program, args } = identityProgram();
  const result = await runCommand(program, {
    args, timeoutMs: 60_000, env: programEnv(), input: `${JSON.stringify(question)}\n`,
    ...(next ? { answer: (line: string) => { const forApple = parse(line)?.for_apple; return forApple ? next(forApple).then((given) => JSON.stringify(given)) : null; } } : {}),
  });
  const answer = parse(result.stdout.trim().split('\n').pop() ?? '');
  if (result.exitCode === 0 && answer && !answer.error) return answer;
  throw new AppleRuntimeError(
    `SideLink could not make the identity Apple asks for: ${answer?.error ?? (result.stderr.trim().split('\n').pop() || `the program ended (${result.exitCode})`)}`,
    'Settings shows whether the part of SideLink that signs in to Apple works.',
  );
}

function parse(line: string): Record<string, string> | null {
  try {
    return JSON.parse(line) as Record<string, string>;
  } catch {
    return null;
  }
}

function identityProgram(): { program: string; args: string[] } {
  const program = findBundledProgram('sidelink-identity');
  if (program) return { program, args: [] };
  if (hasBundledPython()) throw new AppleRuntimeError('A part of SideLink is missing: sidelink-identity', 'Install SideLink again.');
  return { program: getPythonBinaryPath(), args: [path.join(getScriptsPath(), 'identity-helper.py')] };
}

function programEnv(): Record<string, string> {
  const packages = getPythonPackagesPath();
  return packages ? { PYTHONPATH: packages } : {};
}
