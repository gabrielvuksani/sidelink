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
import path from 'node:path';
import { getAnisetteData, type AnisetteData } from './anisette';
import { authLogger as logger } from './auth-logger';
import { findCodeRequest, markPassword, openCodeRequest, type CodeRequest } from './code-request';
import type { AppleTrustedPhoneNumber } from '../../shared/types';
import { AppleAuthError, Apple2FARequiredError, CODE_PROBLEMS } from '../utils/errors';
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
  requires2FA: boolean;
  authType?: string;
  trustedPhoneNumbers?: AppleTrustedPhoneNumber[];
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
  return code === 0 || code === -6 || code === -999 || code >= 500;
}

// ─── Main Auth Functions ────────────────────────────────────────────

/**
 * Authenticate with Apple via GSA SRP-6a protocol.
 * Delegates SRP computation to the Python helper (proven pysrp library).
 * Returns AuthResult on success, or throws:
 *   - Apple2FARequiredError if 2FA is needed
 *   - AppleAuthError on invalid credentials or other errors
 */
export async function initiateAuth(
  appleId: string,
  password: string,
): Promise<AuthResult> {
  const anisette = await getAnisetteData();

  logger.info('Starting GSA authentication via Python helper...');

  // ── Step 1: Full SRP handshake via Python ─────────────────────
  const authResult = await callGsaHelper({
    command: 'auth',
    username: appleId,
    password,
    anisette,
  });

  if (authResult.error) {
    const { code: ec, message: em } = helperError(authResult);
    logger.error(`GSA error ${ec}: ${em}`);

    // Apple refuses a locked account (-20209) in the same way: only the owner can fix it.
    if (ec === -20209) {
      throw new AppleAuthError('APPLE_AUTH_ACCOUNT_LOCKED', 'Apple has locked this Apple Account', 'Unlock it at iforgot.apple.com, then sign in again.');
    }
    if (ec === -20101 || ec === -22406) {
      throw new AppleAuthError(
        'APPLE_AUTH_INVALID_CREDENTIALS',
        'Apple did not accept this Apple Account or password',
        'Check both and sign in again.',
      );
    }
    if (ec === -20283) {
      throw new AppleAuthError(
        'APPLE_AUTH_ACCOUNT_NOT_FOUND',
        'Apple does not know this Apple Account',
        'Check it and sign in again.',
      );
    }

    throw new AppleAuthError(isUnanswered(ec) ? 'GSA_UNANSWERED' : 'GSA_ERROR', `Signing in to Apple did not work: ${em} (${ec})`);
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

    const request: CodeRequest = {
      adsid, idmsToken, password: markPassword(password), error: new Apple2FARequiredError(authType, trustedPhoneNumbers),
      // Without a trusted device the code comes by SMS. Apple numbers phones from 1.
      ...(authType === 'secondaryAuth' ? { smsPhoneId: trustedPhoneNumbers[0]?.id ?? 1 } : {}),
    };
    // The request stays open when Apple does not send it. The person sees why and can choose another phone.
    await sendCode(request, request.smsPhoneId, anisette)
      .catch(error => logger.warn(`Apple did not send the code: ${String(error)}`));
    openCodeRequest(appleId, request);
    throw request.error;
  }

  // ── Step 3: Fetch App Tokens ─────────────────────────────────
  if (!sk_b64 || !c_b64) {
    throw new AppleAuthError('GSA_NO_SK', 'Apple sent only half an answer to the sign-in (sk or c). Try again');
  }

  const authToken = await fetchAppToken(adsid, idmsToken, sk_b64, c_b64, anisette);
  logger.info('Got app token ✓');

  const session: AuthSession = {
    cookies: [`myacinfo=${authToken}`],
    sessionToken: authToken,
    scnt: '',
    sessionId: adsid,
  };

  return { session, requires2FA: false };
}

// ─── 2FA Support ────────────────────────────────────────────────────

/** Asks Apple to send a code: by SMS to this phone, or without one to the trusted devices. */
async function sendCode(request: CodeRequest, phoneId: number | undefined, anisette: AnisetteData): Promise<void> {
  const { error } = request;
  try {
    const result = await callGsaHelper({
      command: phoneId === undefined ? '2fa_trigger' : 'sms_2fa',
      adsid: request.adsid,
      idms_token: request.idmsToken,
      ...(phoneId === undefined ? {} : { phone_id: phoneId }),
      anisette,
    });
    // Only Apple's own yes means that a code is on its way.
    if (result.error || !(phoneId === undefined ? result.triggered : result.sent)) {
      const { code, message } = helperError(result);
      if (isUnanswered(code)) {
        throw new AppleAuthError('APPLE_2FA_SEND_UNANSWERED', `SideLink could not reach Apple to send ${phoneId === undefined ? 'a code to your devices' : 'the SMS'}.`);
      }
      if (phoneId === undefined) throw new AppleAuthError('APPLE_2FA_PUSH_FAILED', `Apple did not send a code to your devices: ${message}`);
      const phone = error.trustedPhoneNumbers.find(entry => entry.id === phoneId)?.numberWithDialCode;
      throw new AppleAuthError('APPLE_2FA_SMS_FAILED', `Apple did not send the SMS${phone ? ` to ${phone}` : ''}: ${message}`);
    }
  } catch (failure) {
    error.delivery = { ...error.delivery, problem: failure instanceof Error ? failure : new Error(String(failure)) };
    throw failure;
  }
  request.smsPhoneId = phoneId;
  error.delivery = { sentTo: phoneId ?? 'devices' };
  logger.info(phoneId === undefined ? 'Code sent to the trusted devices' : 'Code sent by SMS');
}

/**
 * Fetch app token for Xcode auth.
 * Delegates HMAC checksum and AES-GCM decryption to Python.
 */
async function fetchAppToken(
  adsid: string,
  idmsToken: string,
  sk_b64: string,
  c_b64: string,
  anisette: AnisetteData,
): Promise<string> {
  logger.info('Fetching app tokens via Python helper...');

  const result = await callGsaHelper({
    command: 'app_tokens',
    adsid,
    idms_token: idmsToken,
    sk: sk_b64,
    c: c_b64,
    anisette,
  });

  if (result.error) {
    const { code: ec, message: em } = helperError(result);
    throw new AppleAuthError(isUnanswered(ec) ? 'GSA_UNANSWERED' : 'GSA_TOKEN_FAILED', `Apple did not finish the sign-in: ${em} (${ec})`);
  }

  const token = String(result.token ?? '');
  if (!token) {
    throw new AppleAuthError('GSA_TOKEN_MISSING', 'Apple sent only half an answer to the sign-in (token). Try again');
  }

  return token;
}

// ─── 2FA Verification ───────────────────────────────────────────────

function requireCodeRequest(appleId: string): CodeRequest {
  const request = findCodeRequest(appleId);
  if (request) return request;
  throw new AppleAuthError('APPLE_NO_SESSION', 'That code is no longer valid. Sign in again to get a new one.');
}

/**
 * Submit the code for the open request of this Apple ID, then sign in again.
 * After a valid code, Apple answers the second sign-in without asking.
 */
export async function submit2FACode(appleId: string, password: string, code: string): Promise<AuthSession> {
  const request = requireCodeRequest(appleId);
  if (!request.accepted) {
    await validateCode(request, code);
    request.accepted = true;
    logger.info('2FA code validated ✓');
  }

  logger.info('Re-authenticating after 2FA...');
  return (await initiateAuth(appleId, password)).session;
}

async function validateCode(request: CodeRequest, code: string): Promise<void> {
  const anisette = await getAnisetteData();
  logger.info('Validating 2FA code...');

  const result = await callGsaHelper({
    command: '2fa_validate',
    adsid: request.adsid,
    idms_token: request.idmsToken,
    code,
    ...(request.smsPhoneId === undefined ? {} : { phone_id: request.smsPhoneId }),
    anisette,
  });
  if (!result.error) return;

  const { code: ec, message: em } = helperError(result);
  if (ec === -21669) {
    throw new AppleAuthError('APPLE_2FA_INVALID_CODE', CODE_PROBLEMS.APPLE_2FA_INVALID_CODE);
  }
  if (isUnanswered(ec)) throw new AppleAuthError('GSA_UNANSWERED', `Apple did not answer (${ec}): ${em}`);
  throw new AppleAuthError('APPLE_2FA_FAILED', `Apple did not accept the code: ${em}`);
}

/** Ask Apple to send the code by SMS to one of the person's phones instead. */
export async function requestSMS2FA(appleId: string, phoneId: number): Promise<Apple2FARequiredError> {
  const request = requireCodeRequest(appleId);
  await sendCode(request, phoneId, await getAnisetteData());
  return request.error;
}

/** Ask Apple for another code, the same way as the last one. */
export async function resendCode(appleId: string): Promise<Apple2FARequiredError> {
  const request = requireCodeRequest(appleId);
  await sendCode(request, request.smsPhoneId, await getAnisetteData());
  return request.error;
}
