// ─── Apple ID Authentication (GSA Protocol) ─────────────────────────
// Implements Apple's Grand Slam Authentication (GSA) protocol using
// SRP-6a for password verification, plus 2FA handling.
//
// The SRP-6a cryptographic computation is delegated to a Python helper
// script (scripts/gsa-auth-helper.py) that uses the proven `srp` library
// (pysrp) with Apple-specific configuration (RFC 5054 2048-bit group,
// no_username_in_x). This approach ensures byte-for-byte correctness
// with Apple's SRP implementation.
//
// Flow:
//   1. Python helper: GSA SRP init + complete → decrypted SPD
//   2. If 2FA required → trigger + validate via GSA endpoints (Python)
//   3. Fetch app tokens → decrypt → extract auth token (Python)
//   4. Session = { cookies: [myacinfo=token], dsid: adsid }

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { getAnisetteData, keepHeaders, needsNewIdentity, noteRefused, whatAppleSays, type KeptHeaders } from './anisette';
import { isIdentityRefusal, knownRefusal, NOBODY_HAS_THIS_ADDRESS, NOT_SENT, notInSideLink } from './apple-refusal';
import { authLogger as logger } from './auth-logger';
import { appleIdKey, findCodeRequest, markPassword, openCodeRequest, type CodeRequest } from './code-request';
import { makeMachineIdentity, noteIdentityTaken, readMachineIdentity, setIdentityAside, type MachineIdentity } from './machine-identity';
import type { AppleAnswer, Errand, SignInGuard } from './sign-in-guard';
import type { Outcome } from './sign-in-notes';
import { CODE_IS_OVER } from '../../shared/apple-code';
import type { AppleTrustedPhoneNumber } from '../../shared/types';
import { AccountLockedError, AppleAuthError, Apple2FARequiredError, CODE_PROBLEMS, SignInPausedError } from '../utils/errors';
import { getPythonBinaryPath, hasBundledPython, getScriptsPath, getPythonPackagesPath } from '../utils/paths';

// ─── Types ──────────────────────────────────────────────────────────

export interface AuthSession {
  /** Session cookies (includes myacinfo=<token> for developer services) */
  cookies: string[];
  /** Auth token from GSA app tokens */
  sessionToken: string;
  /** scnt header (empty in GSA flow, kept for interface compat) */
  scnt: string;
  /** Apple DSID (mapped to sessionId for interface compat) */
  sessionId: string;
}

export interface AuthResult {
  session: AuthSession;
  /** Its number at the guard. It has ended well only when the session is saved. */
  sent: number;
  /** A session only works with the identity it was made with. */
  isStillTaken: () => boolean;
}

/** Everything that is sent for somebody goes through this guard, and only while it is still wanted. */
export interface Door {
  guard: SignInGuard;
  isWanted: () => boolean;
}

function normalizeTrustedPhoneNumbers(value: unknown): AppleTrustedPhoneNumber[] {
  if (!Array.isArray(value)) return [];

  const trustedPhoneNumbers: AppleTrustedPhoneNumber[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue;

    const candidate = entry as Record<string, unknown>;
    const rawId = candidate.id;
    const id = typeof rawId === 'number'
      ? rawId
      : (typeof rawId === 'string' && /^\d+$/.test(rawId) ? Number(rawId) : null);

    const numberWithDialCode = typeof candidate.numberWithDialCode === 'string'
      ? candidate.numberWithDialCode.trim()
      : '';

    if (id === null || !numberWithDialCode) continue;
    trustedPhoneNumbers.push({ id, numberWithDialCode });
  }

  return trustedPhoneNumbers;
}

// ─── Python Helper ──────────────────────────────────────────────────

/** Resolve the Python binary for GSA auth. */
function resolvePython(): string {
  return getPythonBinaryPath();
}

/**
 * Call the Python GSA auth helper.
 * Uses bundled binary (sidelink-python --command gsa-auth) when available,
 * or falls back to the Python script (scripts/gsa-auth-helper.py).
 * Pipes the request JSON to stdin, reads JSON result from stdout.
 */
async function callGsaHelper(request: Record<string, unknown>): Promise<Record<string, unknown>> {
  let pythonBin: string;
  let pythonArgs: string[];

  if (hasBundledPython()) {
    pythonBin = resolvePython();
    pythonArgs = ['--command', 'gsa-auth'];
  } else {
    pythonBin = resolvePython();
    const helperScript = path.join(getScriptsPath(), 'gsa-auth-helper.py');
    pythonArgs = [helperScript];
  }

  // Set PYTHONPATH for bundled site-packages (packaged app)
  const spawnEnv = { ...process.env };
  const pkgPath = getPythonPackagesPath();
  if (pkgPath) {
    spawnEnv.PYTHONPATH = pkgPath;
  }

  return new Promise((resolve, reject) => {
    const child = spawn(pythonBin, pythonArgs, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: spawnEnv,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new AppleAuthError(
        'GSA_HELPER_TIMEOUT',
        'Signing in to Apple timed out after 60 seconds',
      ));
    }, 60_000);

    child.on('close', (code) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString('utf8').trim();
      const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();

      if (stderr) {
        logger.error(`Python helper stderr: ${stderr}`);
      }

      if (!stdout) {
        reject(new AppleAuthError(
          'GSA_HELPER_NO_OUTPUT',
          `The part of SideLink that signs in to Apple gave no answer (exit ${code}). ${stderr.slice(0, 300)}`,
        ));
        return;
      }

      try {
        const result = JSON.parse(stdout) as Record<string, unknown>;
        resolve(result);
      } catch {
        reject(new AppleAuthError(
          'GSA_HELPER_INVALID_JSON',
          // The output can hold session keys, so it is not repeated here.
          `The part of SideLink that signs in to Apple gave an answer that cannot be read (exit ${code}, ${stdout.length} characters).`,
        ));
      }
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(new AppleAuthError(
        'GSA_HELPER_SPAWN_FAILED',
        `The part of SideLink that signs in to Apple did not start: ${err.message}`,
      ));
    });

    // A program that exits early closes its input. Its exit code tells the story.
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(request));
  });
}

/** Apple's own code and message, also when the helper only sent a text. */
function helperError(result: Record<string, unknown>): { code: number; message: string } {
  return {
    code: Number(result.error_code ?? 0),
    message: String(result.error_message ?? (typeof result.error === 'string' ? result.error : 'Unknown error')),
  };
}

/** No answer from Apple, so nothing is known about the password or the code. */
function isUnanswered(code: number): boolean {
  return code === 0 || code === -6 || code === NOT_SENT || code === -999 || code >= 500;
}

// ─── Main Auth Functions ────────────────────────────────────────────

export interface SignInRules extends Door {
  /** Only when a person signs in, because Apple then asks that person for a code. */
  mayMakeIdentity: boolean;
  /** Apple took a code a moment ago, with this identity. The password after it goes out with the same one. */
  afterCode?: MachineIdentity;
  /** The lock that the person says is over. */
  unlocked?: number | null;
}

/**
 * Signs in with the password, once. Every password that goes to Apple goes
 * through here. The guard stops it before anything is sent, and a new identity
 * has to be one Apple takes before any password goes out with it.
 *
 * Gives the session, or throws Apple2FARequiredError when Apple wants a code.
 */
export async function initiateAuth(appleId: string, password: string, { guard, isWanted, mayMakeIdentity, afterCode, unlocked }: SignInRules): Promise<AuthResult> {
  const door = { guard, isWanted };
  const errand: Errand = { kind: 'password', appleId, password, isAfterCode: afterCode !== undefined, unlocked, isWanted };
  guard.check(errand);
  const identity = afterCode ?? await provenIdentity(door, mayMakeIdentity);
  const kept = await headersOf(identity);

  logger.info('Starting GSA authentication via Python helper...');
  // With a capital letter in the address Apple calls the right password wrong.
  const { answer, sent } = await guard.pass(errand, () => callGsaHelper({ command: 'auth', username: appleIdKey(appleId), password, anisette: kept.headers }));
  try {
    const session = await finishSignIn(answer, { appleId, password, sent, identity }, door, kept);
    guard.end(sent, 'taken');
    return { session, sent, isStillTaken: kept.isStillTaken };
  } catch (error) {
    const outcome = OUTCOMES[(error as AppleAuthError).code] ?? 'unanswered';
    guard.end(sent, outcome, outcome === 'wrong-password' ? { appleId, password } : undefined);
    if (error instanceof AppleAuthError && error.code === 'APPLE_REFUSES_IDENTITY') await refusesItForCertain(identity, kept, door);
    throw error;
  }
}

/** For one sign-in, from its password to its code and back. The file of its identity can be gone by now. */
async function headersOf(identity: MachineIdentity): Promise<KeptHeaders> {
  const kept = await keepHeaders(identity);
  if (!readMachineIdentity()) throw needsNewIdentity();
  return kept;
}

/** Whatever is not here counts as no clear answer. A lock and a pause are noted where Apple's answer is read, and stay. */
const OUTCOMES: Record<string, Outcome> = {
  APPLE_AUTH_INVALID_CREDENTIALS: 'wrong-password',
  APPLE_AUTH_ACCOUNT_NOT_FOUND: 'refused',
  APPLE_REFUSES_SIGN_IN: 'refused',
  APPLE_REFUSES_IDENTITY: 'refused',
  // The account was removed, or the identity was refused for somebody else, after Apple had taken the password.
  APPLE_ACCOUNT_NOT_FOUND: 'taken',
  APPLE_NO_IDENTITY: 'taken',
};

/** Two people can sign in at the same moment. Both wait for the one identity, and one of them is enough to want it. */
let proof: Promise<MachineIdentity> | null = null;
const wanting = new Set<() => boolean>();

/** An identity that Apple has taken at least once, at a sign-in without an account. */
async function provenIdentity({ guard, isWanted }: Door, mayMakeIdentity: boolean): Promise<MachineIdentity> {
  const identity = readMachineIdentity();
  if (identity?.takenAt) return identity;
  if (!mayMakeIdentity) throw needsNewIdentity();
  wanting.add(isWanted);
  try {
    proof ??= proveIdentity({ guard, isWanted: () => [...wanting].some((isStillWanted) => isStillWanted()) }).finally(() => { proof = null; });
    return await proof;
  } finally {
    wanting.delete(isWanted);
  }
}

async function proveIdentity(door: Door): Promise<MachineIdentity> {
  const identity = readMachineIdentity() ?? await makeMachineIdentity(door);
  if (identity.takenAt) return identity;
  await askAboutIdentity(identity, door);
  return noteIdentityTaken(identity) ?? proveIdentity(door);
}

/** Throws when Apple refuses the identity without an account as well, or wants a pause. Anything else says nothing certain. */
async function refusesItForCertain(identity: MachineIdentity, { check }: KeptHeaders, door: Door): Promise<void> {
  // Somebody else can have asked already. Then there may be another one by now, and that did nothing wrong.
  check();
  try {
    await askAboutIdentity(identity, door);
  } catch (error) {
    if (error instanceof AppleAuthError && (error.code === 'APPLE_IDENTITY_REFUSED' || error.code === 'APPLE_WANTS_A_PAUSE')) throw error;
  }
}

/**
 * Starts a sign-in with an address nobody can have, a new one each time. Apple
 * looks at the identity first: a bad one is refused here, and no account is ever
 * part of it. Throws unless Apple only says that nobody has the address.
 */
export async function askAboutIdentity(identity = readMachineIdentity(), door?: Door): Promise<void> {
  // Apple allows 20 characters before icloud.com. This has 30.
  const { code, message } = await startSignInWithoutAccount(`nobody${randomBytes(12).toString('hex')}@icloud.com`, identity, door);
  if (code === NOBODY_HAS_THIS_ADDRESS) return;
  logger.warn(`Apple did not take the identity of this computer: ${message} (${code})`);
  if (isIdentityRefusal(code)) {
    if (identity) noteRefused(identity);
    setIdentityAside('refused', identity ?? undefined);
    throw new AppleAuthError(
      'APPLE_IDENTITY_REFUSED',
      `Apple does not take the identity of this computer (${code}). It is not about your password`,
      'When you sign in again, SideLink makes a new one, and Apple asks for a code. If that is refused too, look for a newer SideLink.',
    );
  }
  throw new AppleAuthError(
    'APPLE_IDENTITY_NOT_PROVEN',
    `Apple did not say whether it takes this computer (${code}), so SideLink did not send your password`,
    'Try again later.',
  );
}

/** Only for scripts/check-apple-signin.ts. Apple's answer says whether it takes the request itself. */
export const startSignInWithoutAddress = () => startSignInWithoutAccount('');

/** Only the script, with a throwaway identity, does it without the guard. */
async function startSignInWithoutAccount(address: string, identity = readMachineIdentity(), door?: Door): Promise<{ code: number; message: string }> {
  const anisette = await getAnisetteData(identity);
  const ask = () => callGsaHelper({ command: 'auth', username: address, password: 'none', anisette });
  return helperError(door ? (await door.guard.pass({ kind: 'question', isWanted: door.isWanted }, ask)).answer : await ask());
}

/** From Apple's answer to the password to the session, or to the request for a code. */
async function finishSignIn(authResult: AppleAnswer, { appleId, password, sent, identity }: { appleId: string; password: string; sent: number; identity: MachineIdentity }, door: Door, kept: KeptHeaders): Promise<AuthSession> {
  const { guard, isWanted } = door;
  if (authResult.error) {
    const { code: ec, message: em } = helperError(authResult);
    logger.error(`GSA error ${ec} at ${authResult.step ?? 'the start'}: ${em}`);

    if (ec === -20101 || ec === -22406) {
      throw new AppleAuthError(
        'APPLE_AUTH_INVALID_CREDENTIALS',
        'Apple did not accept this Apple Account or password',
        'Check both. SideLink does not send this password again today, because Apple locks accounts for that.',
      );
    }
    if (ec === -20283) {
      throw new AppleAuthError(
        'APPLE_AUTH_ACCOUNT_NOT_FOUND',
        'Apple does not know this Apple Account',
        'Check it and sign in again.',
      );
    }

    throw knownRefusal(ec)
      ?? (isUnanswered(ec)
        ? new AppleAuthError('GSA_UNANSWERED', `Apple did not answer the sign-in: ${em}`, 'It is not about your password. Try again later.')
        : new AppleAuthError('GSA_ERROR', `Signing in to Apple did not work: ${em} (${ec})`));
  }

  const adsid = String(authResult.adsid ?? '');
  const idmsToken = String(authResult.idms_token ?? '');
  const authType = String(authResult.auth_type ?? '');
  const sk_b64 = authResult.sk as string | undefined;
  const c_b64 = authResult.c as string | undefined;
  const trustedPhoneNumbers = normalizeTrustedPhoneNumbers(
    authResult.trustedPhoneNumbers ?? authResult.trusted_phone_numbers,
  );

  if (!adsid || !idmsToken) {
    throw new AppleAuthError(
      'GSA_INVALID_SPD',
      'Apple sent only half an answer to the sign-in (adsid or idms_token). Try again',
    );
  }

  logger.info(`SRP authenticated, DSID=${adsid.slice(0, 8)}..., authType=${authType || 'none'}`);

  // ── Step 2: Check for 2FA ────────────────────────────────────
  if (authType === 'trustedDeviceSecondaryAuth' || authType === 'secondaryAuth') {
    logger.info(`2FA required (${authType})`);
    guard.end(sent, 'code');

    const request: CodeRequest = {
      appleId, adsid, idmsToken, password: markPassword(password), identity, error: new Apple2FARequiredError(authType, trustedPhoneNumbers, kept.isStillTaken),
      // Without a trusted device the code comes by SMS. Apple numbers phones from 1.
      ...(authType === 'secondaryAuth' ? { smsPhoneId: trustedPhoneNumbers[0]?.id ?? 1 } : {}),
    };
    // The request stays open when Apple does not send it. The person sees why and can choose another phone.
    // Not after a lock, and not when Apple wants a pause: that lasts longer than the request.
    await sendCode(request, appleId, request.smsPhoneId, door, kept).catch((error: AppleAuthError) => {
      if (error instanceof AccountLockedError || error instanceof SignInPausedError) throw error;
      logger.warn(`Apple did not send the code: ${String(error)}`);
    });
    // Sending it can take a minute, and longer when the computer sleeps. Nobody hears of a code that is over.
    if (!isWanted()) throw notInSideLink();
    needOpen(request);
    openCodeRequest(appleId, request);
    throw request.error;
  }

  // ── Step 3: Fetch App Tokens ─────────────────────────────────
  if (!sk_b64 || !c_b64) {
    throw new AppleAuthError('GSA_NO_SK', 'Apple sent only half an answer to the sign-in (sk or c). Try again');
  }

  logger.info('Fetching app tokens via Python helper...');
  kept.check();
  const { answer: result } = await whatAppleSays(kept.check, guard.pass({ kind: 'token', appleId, of: sent, isWanted }, () => callGsaHelper({ command: 'app_tokens', adsid, idms_token: idmsToken, sk: sk_b64, c: c_b64, anisette: kept.headers })));
  if (result.error) {
    const { code: ec, message: em } = helperError(result);
    throw knownRefusal(ec)
      ?? new AppleAuthError(isUnanswered(ec) ? 'GSA_UNANSWERED' : 'GSA_TOKEN_FAILED', `Apple did not finish the sign-in: ${em} (${ec})`);
  }
  const authToken = String(result.token ?? '');
  if (!authToken) {
    throw new AppleAuthError('GSA_TOKEN_MISSING', 'Apple sent only half an answer to the sign-in (token). Try again');
  }
  logger.info('Got app token ✓');

  return { cookies: [`myacinfo=${authToken}`], sessionToken: authToken, scnt: '', sessionId: adsid };
}

// ─── 2FA Support ────────────────────────────────────────────────────

/** Asks Apple to send a code: by SMS to this phone, or without one to the trusted devices. */
async function sendCode(request: CodeRequest, appleId: string, phoneId: number | undefined, { guard, isWanted }: Door, kept?: KeptHeaders): Promise<void> {
  const { error } = request;
  let shape: unknown;
  const unanswered = () => new AppleAuthError('APPLE_2FA_SEND_UNANSWERED', `SideLink could not reach Apple to send ${phoneId === undefined ? 'a code to your devices' : 'the SMS'}.`);
  try {
    const { headers } = kept ?? await headersOf(request.identity);
    needOpen(request);
    const { answer: result } = await whatAppleSays(() => needIdentityOf(request), guard.pass({ kind: 'code', appleId, isWanted }, () => callGsaHelper({
      command: phoneId === undefined ? '2fa_trigger' : 'sms_2fa',
      adsid: request.adsid,
      idms_token: request.idmsToken,
      ...(phoneId === undefined ? {} : { phone_id: phoneId }),
      anisette: headers,
    })));
    // Only Apple's own yes means that a code is on its way.
    if (result.error || !(phoneId === undefined ? result.triggered : result.sent)) {
      const { code, message } = helperError(result);
      if (isUnanswered(code)) throw unanswered();
      if (phoneId === undefined) throw new AppleAuthError('APPLE_2FA_PUSH_FAILED', `Apple did not send a code to your devices: ${message}`);
      const phone = error.trustedPhoneNumbers.find(entry => entry.id === phoneId)?.numberWithDialCode;
      throw new AppleAuthError('APPLE_2FA_SMS_FAILED', `Apple did not send the SMS${phone ? ` to ${phone}` : ''}: ${message}`);
    }
    shape = result.answer;
  } catch (cause) {
    const failure = (cause as AppleAuthError).code === 'GSA_NOT_REACHED' ? unanswered() : cause as Error;
    error.delivery = { ...error.delivery, problem: failure };
    throw failure;
  }
  request.smsPhoneId = phoneId;
  error.delivery = { sentTo: phoneId ?? 'devices' };
  error.codesSent += 1;
  logger.info(`${phoneId === undefined ? 'Code sent to the trusted devices' : 'Code sent by SMS'}. Apple's yes: ${shape}`);
}

// ─── 2FA Verification ───────────────────────────────────────────────

export const codeIsOver = () => new AppleAuthError('APPLE_NO_SESSION', CODE_IS_OVER);

/** Right before something is sent for it: since somebody pressed, its time can have run out, or Apple can have refused this computer. */
function needOpen(request: CodeRequest): void {
  needIdentityOf(request);
  if (request.error.end.isOver) throw codeIsOver();
}

function needIdentityOf(request: CodeRequest): void {
  if (request.error.end.isLost) throw needsNewIdentity();
}

/**
 * Has Apple check the code for this request, and then signs in: after a valid one, Apple answers without asking. It
 * has to go out in time. From then on the request stays open until both have ended.
 */
export async function enterCode(request: CodeRequest, appleId: string, code: string, door: Door, signIn: (identity: MachineIdentity) => Promise<unknown>): Promise<void> {
  const { headers } = await headersOf(request.identity);
  needOpen(request);
  await request.error.end.holdWhile(async () => {
    await whatAppleSays(() => needIdentityOf(request), checkCode(request, appleId, code, door, headers));
    await signIn(request.identity);
  });
}

async function checkCode(request: CodeRequest, appleId: string, code: string, { guard, isWanted }: Door, anisette: KeptHeaders['headers']): Promise<void> {
  logger.info('Validating 2FA code...');

  const { answer: result } = await guard.pass({ kind: 'code', appleId, isWanted }, () => callGsaHelper({
    command: '2fa_validate',
    adsid: request.adsid,
    idms_token: request.idmsToken,
    code,
    ...(request.smsPhoneId === undefined ? {} : { phone_id: request.smsPhoneId }),
    anisette,
  }));
  // Only what the program calls checked is. Anything else goes as no answer.
  if (!result.error && result.validated === true) return logger.info(`Apple took the code. Its yes: ${result.answer}`);

  const { code: ec, message: em } = helperError(result);
  if (ec === -21669) {
    throw new AppleAuthError('APPLE_2FA_INVALID_CODE', CODE_PROBLEMS.APPLE_2FA_INVALID_CODE);
  }
  if (isUnanswered(ec)) throw new AppleAuthError('GSA_UNANSWERED', `Apple did not answer (${ec}): ${em}`);
  throw knownRefusal(ec) ?? new AppleAuthError('APPLE_2FA_FAILED', `Apple did not accept the code: ${em}`);
}

/** Asks Apple for another code for this request: by SMS to this phone, or without one to the trusted devices. */
export async function sendAnotherCode(request: CodeRequest, appleId: string, phoneId: number | undefined, door: Door): Promise<void> {
  await sendCode(request, appleId, phoneId, door);
  // As with the first one, somebody has to be able to enter it.
  if (!door.isWanted()) throw notInSideLink();
  if (findCodeRequest(appleId) !== request) throw codeIsOver();
}
