import { Apple2FARequiredError, AppError, ProvisioningError, SignInPausedError, isExpiredDeveloperSessionError } from '../utils/errors';

/** docs/api-reference.md lists these names for whoever builds a phone app. */
export const HELPER_ERROR_MESSAGES = {
  APPLE_AUTH_FAILED: 'Signing in to Apple did not work. Check the Apple Account on your computer.',
  APPLE_NOT_REACHED: 'Your computer could not reach Apple. Try again.',
  APPLE_REFUSES_SIGN_IN: 'Apple did not take the sign-in, and did not look at your password. Check the address of your Apple Account. If it is right, look for a newer SideLink on your computer.',
  APPLE_REFUSES_IDENTITY: 'Apple does not accept your computer right now. It is not about your password. Your computer shows what to do.',
  APPLE_NO_IDENTITY: 'Your computer has to sign in to Apple anew. Apple then asks for a new code.',
  APPLE_ACCOUNT_LOCKED: 'Apple has locked this Apple Account. Unlock it at iforgot.apple.com and wait about ten minutes. Then sign in on your computer.',
  APPLE_SIGN_IN_UNKNOWN: 'Your computer was cut off during the last sign-in and does not know what Apple said. Go on there.',
  APPLE_SAME_PASSWORD: 'Apple refused this password today, so SideLink does not send it again. Type another one.',
  APPLE_SIGN_IN_PAUSED: 'SideLink waits before it signs in to Apple again, so that Apple does not lock the account.',
  APPLE_WANTS_A_PAUSE: 'Apple did not take the last sign-in, because it got too many from your computer. Sign in again later.',
  APPLE_AUTH_RESTART_REQUIRED: 'This sign-in to Apple is over. Sign in again.',
  APPLE_2FA_REQUIRED: 'Apple wants a code. Enter it to go on.',
  APPLE_2FA_FAILED: 'Apple did not accept the code. Sign in again.',
  APPLE_2FA_INVALID_CODE: 'That code was wrong. Enter the newest code from Apple.',
  APPLE_2FA_ASKED_AGAIN: 'Apple sent another code. Enter that one.',
  APPLE_2FA_OTHER_SIGN_IN: 'This code belongs to a newer sign-in with another password. Enter it where that one was started.',
  APPLE_SIGN_IN_NOT_FINISHED: 'Apple took the code, but the sign-in did not finish. Sign in again. Apple should not ask for another code.',
  APPLE_2FA_NOT_CHECKED: 'Your computer could not reach Apple to check the code. Try again.',
  APPLE_2FA_DELIVERY_FAILED: 'Apple did not send a code. Try another phone number, or ask again later.',
  APPLE_2FA_SEND_UNANSWERED: 'Your computer could not reach Apple to send a code. Try again.',
  APPLE_ALREADY_SIGNED_IN: 'Somebody has signed in to this Apple Account already, so you need no code.',
  APPLE_ACCOUNT_UNAVAILABLE: 'This Apple Account is no longer in SideLink.',
  APPLE_ACCOUNT_IN_USE: 'SideLink is using this Apple Account right now. Try again when that is done.',
  APP_FILE_BROKEN: 'This app file is broken or was only partly downloaded. Download it again.',
  APP_FILE_NO_APP: 'There is no app in this file.',
  APP_FILE_SEVERAL_APPS: 'There is more than one app in this file. Get each of them as a file of its own.',
  APPLE_REAUTH_REQUIRED: 'SideLink could not read the saved Apple password. Sign in to Apple again on your computer.',
  APPLE_TEAM_NOT_READ: 'Apple took the sign-in, but your computer could not read which Apple team belongs to this account, so it is not added. Try again in a few minutes.',
  APPLE_TEAM_UNAVAILABLE: 'Apple shows no team for this Apple Account, so SideLink cannot sign apps with it.',
  APP_ID_LIMIT_REACHED: 'Apple says this Apple Account has no room for another App ID.',
  APP_ID_WEEKLY_LIMIT_REACHED: 'Apple says this Apple Account cannot make more new App IDs this week. Try again in a few days.',
  SOURCE_EXISTS: 'This source is already added.',
  SOURCE_NOT_FOUND: 'This source is no longer in SideLink.',
  SOURCE_LOCKED: 'This source comes with SideLink and cannot be removed.',
  SOURCE_INVALID: 'SideLink cannot use this source. Its address or its content does not fit.',
  REMOTE_RESOURCE_UNAVAILABLE: 'Your computer could not load that address. Check it, or try again later.',
  COMMAND_CONFLICT: 'This was already used for something else. Try again.',
  HOST_BUSY: 'Your computer is busy with other installs and renewals. Try again when one is done.',
  INSTALL_REPAIR_REQUIRED: 'SideLink cannot renew this app yet. Open SideLink on your computer and review its settings once.',
  RENEWAL_BLOCKED: 'SideLink cannot renew this app as it is. On your computer, open SideLink and go to Apps. It says there what helps.',
  NOT_FOUND: 'This is no longer in SideLink on your computer. Refresh and look again.',
  INVALID_REQUEST: 'Something in this request was wrong or missing. Check what you entered.',
  PAYLOAD_TOO_LARGE: 'This is too large to send.',
  REQUEST_CONFLICT: 'This no longer fits what SideLink has now. Refresh and look again.',
  RATE_LIMITED: 'That was too often. Wait a moment and try again.',
  AUTH_REQUIRED: 'Pair again with your computer.',
  DEVICE_UNAVAILABLE: 'SideLink cannot use the device right now. Check that it is connected, and that nothing else is being installed on it.',
  DEVICE_LIST_FAILED: 'Your computer could not look for devices. Try again in a moment.',
  DEVICE_LIST_NEEDS_ITUNES: 'Your computer could not look for devices. On Windows it needs iTunes from Apple.',
  OPERATION_CANCELLED: 'This was cancelled.',
  OPERATION_FAILED: 'Your computer could not start this.',
  REQUEST_REJECTED: 'Your computer did not accept this.',
  INTERNAL_ERROR: 'Something went wrong on your computer.',
  HOST_CANNOT_SAVE: 'SideLink cannot save anything on your computer, so it asks Apple for nothing. Make some room there, then try again.',
} as const;

export type HelperErrorCode = keyof typeof HELPER_ERROR_MESSAGES;

export interface HelperErrorPayload {
  ok: false;
  code: HelperErrorCode;
  error: string;
}

const APP_ERROR_CODE_MAP: Readonly<Record<string, HelperErrorCode>> = {
  APPLE_AUTH_INVALID_CREDENTIALS: 'APPLE_AUTH_FAILED',
  APPLE_AUTH_ACCOUNT_NOT_FOUND: 'APPLE_AUTH_FAILED',
  APPLE_REFUSES_SIGN_IN: 'APPLE_REFUSES_SIGN_IN',
  APPLE_REFUSES_IDENTITY: 'APPLE_REFUSES_IDENTITY',
  APPLE_IDENTITY_REFUSED: 'APPLE_REFUSES_IDENTITY',
  APPLE_IDENTITY_NOT_PROVEN: 'APPLE_REFUSES_IDENTITY',
  APPLE_NO_IDENTITY: 'APPLE_NO_IDENTITY',
  APPLE_NEW_WAY: 'APPLE_NO_IDENTITY',
  APPLE_AUTH_ACCOUNT_LOCKED: 'APPLE_ACCOUNT_LOCKED',
  APPLE_END_UNKNOWN: 'APPLE_SIGN_IN_UNKNOWN',
  APPLE_AUTH_SAME_PASSWORD: 'APPLE_SAME_PASSWORD',
  APPLE_SIGN_IN_PAUSED: 'APPLE_SIGN_IN_PAUSED',
  GSA_NOT_REACHED: 'APPLE_NOT_REACHED',
  // Live it is a SignInPausedError, which says until when. This is what the account remembers of it.
  APPLE_WANTS_A_PAUSE: 'APPLE_WANTS_A_PAUSE',
  APPLE_NO_ANSWER: 'APPLE_NOT_REACHED',
  GSA_UNANSWERED: 'APPLE_NOT_REACHED',
  APPLE_RUNTIME_ERROR: 'OPERATION_FAILED',
  APPLE_NO_SESSION: 'APPLE_AUTH_RESTART_REQUIRED',
  APPLE_SESSION_ENDED: 'APPLE_AUTH_RESTART_REQUIRED',
  APPLE_NOT_SAVED: 'APPLE_AUTH_RESTART_REQUIRED',
  APPLE_2FA_NO_CONTEXT: 'APPLE_AUTH_RESTART_REQUIRED',
  APPLE_2FA_NO_PASSWORD: 'APPLE_AUTH_RESTART_REQUIRED',
  TWO_FA_TIMEOUT: 'APPLE_AUTH_RESTART_REQUIRED',
  APPLE_2FA_REQUIRED: 'APPLE_2FA_REQUIRED',
  APPLE_2FA_INVALID_CODE: 'APPLE_2FA_INVALID_CODE',
  APPLE_2FA_ASKED_AGAIN: 'APPLE_2FA_ASKED_AGAIN',
  APPLE_2FA_OTHER_SIGN_IN: 'APPLE_2FA_OTHER_SIGN_IN',
  APPLE_SIGN_IN_NOT_FINISHED: 'APPLE_SIGN_IN_NOT_FINISHED',
  APPLE_2FA_NOT_CHECKED: 'APPLE_2FA_NOT_CHECKED',
  APPLE_2FA_FAILED: 'APPLE_2FA_FAILED',
  APPLE_2FA_SMS_FAILED: 'APPLE_2FA_DELIVERY_FAILED',
  APPLE_2FA_PUSH_FAILED: 'APPLE_2FA_DELIVERY_FAILED',
  APPLE_2FA_SEND_UNANSWERED: 'APPLE_2FA_SEND_UNANSWERED',
  APPLE_ALREADY_SIGNED_IN: 'APPLE_ALREADY_SIGNED_IN',
  APPLE_ACCOUNT_NOT_FOUND: 'APPLE_ACCOUNT_UNAVAILABLE',
  APPLE_TEAM_CHANGED: 'REQUEST_CONFLICT',
  ACCOUNT_IN_USE: 'APPLE_ACCOUNT_IN_USE',
  APP_FILE_BROKEN: 'APP_FILE_BROKEN',
  APP_FILE_NO_APP: 'APP_FILE_NO_APP',
  APP_FILE_SEVERAL_APPS: 'APP_FILE_SEVERAL_APPS',
  APP_FILE_TOO_LARGE: 'PAYLOAD_TOO_LARGE',
  APPLE_DECRYPT_FAILED: 'APPLE_REAUTH_REQUIRED',
  APPLE_TEAM_NOT_READ: 'APPLE_TEAM_NOT_READ',
  APPLE_NO_TEAM: 'APPLE_TEAM_UNAVAILABLE',
  APP_ID_LIMIT_REACHED: 'APP_ID_LIMIT_REACHED',
  APP_ID_WEEKLY_LIMIT_REACHED: 'APP_ID_WEEKLY_LIMIT_REACHED',
  SOURCE_EXISTS: 'SOURCE_EXISTS',
  SOURCE_NOT_FOUND: 'SOURCE_NOT_FOUND',
  SOURCE_MANIFEST_MISSING: 'SOURCE_NOT_FOUND',
  SOURCE_BUILTIN: 'SOURCE_LOCKED',
  REMOTE_PRIVATE_ADDRESS: 'SOURCE_INVALID',
  SOURCE_INVALID_URL: 'SOURCE_INVALID',
  SOURCE_INVALID_PROTOCOL: 'SOURCE_INVALID',
  SOURCE_HTTP_NONLOCAL: 'SOURCE_INVALID',
  SOURCE_INVALID_MANIFEST: 'SOURCE_INVALID',
  SOURCE_INVALID_APP: 'SOURCE_INVALID',
  SOURCE_CREATE_FAILED: 'REMOTE_RESOURCE_UNAVAILABLE',
  SOURCE_REFRESH_FAILED: 'REMOTE_RESOURCE_UNAVAILABLE',
  REMOTE_TIMEOUT: 'REMOTE_RESOURCE_UNAVAILABLE',
  REMOTE_REQUEST_FAILED: 'REMOTE_RESOURCE_UNAVAILABLE',
  REMOTE_HTTP_ERROR: 'REMOTE_RESOURCE_UNAVAILABLE',
  REMOTE_INVALID_JSON: 'REMOTE_RESOURCE_UNAVAILABLE',
  REMOTE_DOWNLOAD_FAILED: 'REMOTE_RESOURCE_UNAVAILABLE',
  REMOTE_RESPONSE_TOO_LARGE: 'REMOTE_RESOURCE_UNAVAILABLE',
  IDEMPOTENCY_KEY_REUSED: 'COMMAND_CONFLICT',
  REVIEW_ALREADY_DONE: 'REQUEST_CONFLICT',
  JOB_ADMISSION_LIMIT: 'HOST_BUSY',
  CANNOT_SAVE: 'HOST_CANNOT_SAVE',
  INSTALL_REPAIR_REQUIRED: 'INSTALL_REPAIR_REQUIRED',
  RENEWAL_BLOCKED: 'RENEWAL_BLOCKED',
  NOT_FOUND: 'NOT_FOUND',
  JOB_NOT_FOUND: 'NOT_FOUND',
  IPA_NOT_FOUND: 'NOT_FOUND',
  ACCOUNT_NOT_FOUND: 'NOT_FOUND',
  VALIDATION_ERROR: 'INVALID_REQUEST',
  AUTH_REQUIRED: 'AUTH_REQUIRED',
  DEVICE_NOT_CONNECTED: 'DEVICE_UNAVAILABLE',
  DEVICE_LIST_FAILED: 'DEVICE_LIST_FAILED',
  DEVICE_LIST_NEEDS_ITUNES: 'DEVICE_LIST_NEEDS_ITUNES',
  JOB_CANCELLED: 'OPERATION_CANCELLED',
};

function payload(code: HelperErrorCode): HelperErrorPayload {
  return {
    ok: false,
    code,
    error: HELPER_ERROR_MESSAGES[code],
  };
}

function projectKnownAppError(error: AppError): HelperErrorPayload | null {
  if (error instanceof SignInPausedError) {
    return { ...payload('APPLE_SIGN_IN_PAUSED'), error: signInPauseText(error.until) };
  }
  const internalCode = error.code.trim().toUpperCase();
  const mapped = APP_ERROR_CODE_MAP[internalCode];
  if (mapped) return payload(mapped);

  // The sign-in program ended without an answer, so nothing is known about the account.
  if (internalCode.startsWith('GSA_HELPER_')) return payload('APPLE_NOT_REACHED');
  if (internalCode.startsWith('APPLE_') || internalCode.startsWith('GSA_')) {
    return payload('APPLE_AUTH_FAILED');
  }
  if (internalCode.startsWith('REMOTE_')) return payload('REMOTE_RESOURCE_UNAVAILABLE');
  if (internalCode.startsWith('SOURCE_')) return payload('SOURCE_INVALID');
  if (internalCode.startsWith('DEVICE_')) return payload('DEVICE_UNAVAILABLE');
  if (
    internalCode.startsWith('SIGNING_')
    || internalCode.startsWith('PROVISIONING_')
    || internalCode.startsWith('PROFILE_')
    || internalCode.startsWith('PIPELINE_')
    || internalCode.startsWith('JOB_')
    || internalCode.startsWith('STEP_')
  ) {
    return payload('OPERATION_FAILED');
  }

  return null;
}

/**
 * The helper and its unauthenticated pairing exchange are phone trust
 * boundaries. Desktop and administrator APIs intentionally keep their
 * existing error contract.
 */
export function isHelperErrorBoundaryPath(originalUrl: string): boolean {
  // Express routing is case-insensitive and non-strict by default, so the
  // boundary match must mirror both behaviors or an alternate spelling could
  // fall back to the desktop error contract.
  const rawPathname = originalUrl.split('?', 1)[0].toLowerCase();
  const pathname = rawPathname.length > 1 && rawPathname.endsWith('/')
    ? rawPathname.slice(0, -1)
    : rawPathname;
  return pathname === '/api/helper'
    || pathname.startsWith('/api/helper/')
    || pathname === '/api/system/pair';
}

/** Whether Apple itself refused to send a code. Whatever else went wrong, Apple never heard of it. */
export function didAppleRefuseToSend(problem: Error): boolean {
  return problem instanceof AppError && APP_ERROR_CODE_MAP[problem.code] === 'APPLE_2FA_DELIVERY_FAILED';
}

export const signInPauseText = (until: string) => `${HELPER_ERROR_MESSAGES.APPLE_SIGN_IN_PAUSED} The next time is possible at ${until}.`;

/** The fixed words for why no code was sent. */
export function sendProblemText(problem: Error): string {
  if (problem instanceof SignInPausedError) return signInPauseText(problem.until);
  return HELPER_ERROR_MESSAGES[didAppleRefuseToSend(problem) ? 'APPLE_2FA_DELIVERY_FAILED' : 'APPLE_2FA_SEND_UNANSWERED'];
}

/**
 * Why Apple did not do something with the App IDs. The phone shows it on Installed
 * or on App IDs, where there is no field for a code and no sign-in.
 */
export function appIdProblemText(problem: unknown): string {
  // Without a known reason, Apple gave no answer.
  if (!(problem instanceof AppError)) return HELPER_ERROR_MESSAGES.APPLE_NOT_REACHED;
  if (problem instanceof Apple2FARequiredError) return 'Apple wants a code. Open Settings, sign in to your Apple Account there and enter it.';
  if (['APPLE_NOT_SIGNED_IN', 'APPLE_SESSION_ENDED', 'APPLE_NOT_SAVED'].includes(problem.code) || isExpiredDeveloperSessionError(problem)) return 'Your computer is not signed in to Apple. Open Settings and sign in to your Apple Account there.';
  if (problem instanceof ProvisioningError && problem.appleCode !== undefined) return 'Apple did not accept this. Try again later.';
  return projectHelperError(problem, problem.statusCode).error;
}

/**
 * Project an exception into a fixed phone-facing error vocabulary. Neither an
 * upstream message nor an AppError message is ever copied into the response.
 */
export function projectHelperError(error: unknown, status: number): HelperErrorPayload {
  if (error instanceof AppError) {
    const known = projectKnownAppError(error);
    if (known) return known;
  }

  if (status === 400 || status === 422) return payload('INVALID_REQUEST');
  if (status === 401 || status === 403) return payload('REQUEST_REJECTED');
  if (status === 404) return payload('NOT_FOUND');
  if (status === 409) return payload('REQUEST_CONFLICT');
  if (status === 413) return payload('PAYLOAD_TOO_LARGE');
  if (status === 429) return payload('RATE_LIMITED');
  if (status >= 500) return payload('INTERNAL_ERROR');
  return payload('REQUEST_REJECTED');
}
