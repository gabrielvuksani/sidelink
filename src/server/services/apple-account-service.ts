// ─── Apple Account Service ───────────────────────────────────────────
// Orchestrates Apple ID authentication, 2FA flows, session persistence,
// and account management. This is the high-level service that combines
// apple-auth.ts + database for a complete account lifecycle.

import type { Database } from '../state/database';
import type { LogService } from './log-service';
import type { EncryptionProvider } from '../types';
import { safeDecrypt } from '../utils/safe-decrypt';
import { initiateAuth, submit2FACode, requestSMS2FA, resendCode, type AuthSession } from '../apple/apple-auth';
import { appleIdKey, closeCodeRequest, findCodeRequest, markPassword } from '../apple/code-request';
import { AppleDeveloperServicesClient } from '../apple/developer-services';
import { accountTypeOf } from '../apple/team-type';
import type { AppleAccount, Apple2FASubmit } from '../../shared/types';
import { DEFAULTS, LOG_CODES } from '../../shared/constants';
import { AppleAuthError, Apple2FARequiredError, AppleRuntimeError, CODE_PROBLEMS, ProvisioningError, isExpiredDeveloperSessionError } from '../utils/errors';

/**
 * In-memory cache of authenticated sessions.
 * Keyed by account ID. Used to avoid redundant GSA re-auth when the
 * session was just created (e.g., pipeline starts right after sign-in).
 */
interface CachedSession {
  session: AuthSession;
  cachedAt: number;
}

const sessionCache = new Map<string, CachedSession>();

/**
 * What is being asked of Apple right now, by Apple ID. Pages, phones and jobs
 * that sign in at the same time share the answer. Asking twice would make Apple
 * send two codes, and only the second would work.
 */
const signIns = new Map<string, { password: string; session: Promise<AuthSession> }>();
const codeChecks = new Map<string, { code: string; account: Promise<AppleAccount> }>();
/** Jobs of one account that need a session at the same time, by account ID. */
const inflightRefresh = new Map<string, Promise<AuthSession>>();

/** Requests that a person has on a page or a phone, so a cancelled job does not close them. */
const requestsOnScreen = new WeakSet<Apple2FARequiredError>();

/** Sessions are considered fresh for the configured auth session TTL. */
const SESSION_FRESHNESS_MS = DEFAULTS.authSessionTtlHours * 60 * 60 * 1000;

/**
 * Several renewals can be waiting when Apple refuses the saved password. Sending
 * it again for each one could make Apple lock the account.
 */
const REFUSAL_MEMORY_MS = 5 * 60 * 1000;
const recentRefusals = new Map<string, { error: AppleAuthError; at: number }>();

/** Only the owner can settle these. A network fault is not one of them. */
const REFUSED_CODES = new Set(['APPLE_AUTH_INVALID_CREDENTIALS', 'APPLE_AUTH_ACCOUNT_NOT_FOUND', 'APPLE_AUTH_ACCOUNT_LOCKED']);

/** `signedIn` is the account its owner just signed in to. */
type AccountChangeListener = (signedIn?: string) => void;
/** `canTryAgain` is false when the request for a code is over. */
type CodeFailedListener = (accountId: string, error: Error, canTryAgain: boolean) => void;

/** Another code can still work after these. Every other answer from Apple ends the request. */
function canEnterAnotherCode(error: unknown): boolean {
  return error instanceof Apple2FARequiredError || error instanceof AppleRuntimeError
    || (error instanceof AppleAuthError && (error.code === 'APPLE_2FA_INVALID_CODE' || isUnansweredByApple(error)));
}

function isUnansweredByApple(error: unknown): boolean {
  return error instanceof AppleAuthError && (error.code === 'GSA_UNANSWERED' || error.code.startsWith('GSA_HELPER_'));
}

function parseMyacinfoToken(cookiesJson?: string): string | null {
  if (!cookiesJson) return null;

  try {
    const cookies = JSON.parse(cookiesJson) as unknown;
    if (!Array.isArray(cookies)) return null;

    for (const cookie of cookies) {
      if (typeof cookie !== 'string') continue;
      const match = cookie.match(/(?:^|;)\s*myacinfo=([^;]+)/);
      if (match?.[1]) {
        return match[1];
      }
    }
  } catch {
    return null;
  }

  return null;
}

function buildPersistedSession(account: AppleAccount): AuthSession | null {
  if (!account.sessionId) return null;

  const sessionToken = parseMyacinfoToken(account.cookiesJson);
  if (!sessionToken) return null;

  let cookies: string[] = [];
  if (account.cookiesJson) {
    try {
      const parsed = JSON.parse(account.cookiesJson) as unknown;
      if (Array.isArray(parsed)) {
        cookies = parsed.filter((entry): entry is string => typeof entry === 'string');
      }
    } catch {
      cookies = [`myacinfo=${sessionToken}`];
    }
  }

  if (cookies.length === 0) {
    cookies = [`myacinfo=${sessionToken}`];
  }

  return {
    cookies,
    sessionToken,
    scnt: '',
    sessionId: account.sessionId,
  };
}

export class AppleAccountService {
  private listeners: AccountChangeListener[] = [];
  private codeFailedListeners = new Set<CodeFailedListener>();

  constructor(
    private db: Database,
    private logs: LogService,
    private encryption: EncryptionProvider,
  ) {}

  // ─── Account CRUD ───────────────────────────────────────────────

  /**
   * List all Apple accounts (without sensitive fields).
   */
  list(): AppleAccount[] {
    return this.db.listAppleAccounts();
  }

  /**
   * Get a specific Apple account.
   */
  get(accountId: string): AppleAccount | null {
    return this.db.getAppleAccount(accountId) ?? null;
  }

  onChange(listener: AccountChangeListener): () => void {
    this.listeners.push(listener);
    return () => {
      this.listeners = this.listeners.filter((entry) => entry !== listener);
    };
  }

  /**
   * Remove an Apple account and all associated data.
   */
  remove(accountId: string): void {
    const appleId = this.get(accountId)?.appleId ?? '';
    // Refuses while a job uses the account, so this comes first.
    this.db.deleteAppleAccount(accountId);
    const request = this.getCodeRequest(appleId);
    if (request) closeCodeRequest(appleId, request);
    sessionCache.delete(accountId);
    recentRefusals.delete(accountId);
    this.logs.info(LOG_CODES.APPLE_AUTH_SUCCESS, 'Apple Account removed', { accountId });
    this.notifyChange();
  }

  // ─── Authentication Flow ────────────────────────────────────────

  /**
   * The one way to a password sign-in. Joins an open code request or a sign-in
   * that is already running. Another password is a new sign-in.
   */
  private async authenticate(appleId: string, password: string): Promise<AuthSession> {
    const open = findCodeRequest(appleId, password);
    if (open) throw open.error;

    const key = appleIdKey(appleId);
    const running = signIns.get(key);
    if (running) {
      if (running.password === markPassword(password)) return running.session;
      await running.session.catch(() => {});
      return this.authenticate(appleId, password);
    }

    const session = initiateAuth(appleId, password).then((result) => result.session).finally(() => signIns.delete(key));
    signIns.set(key, { password: markPassword(password), session });
    return session;
  }

  /**
   * Step 1: Start Apple ID sign-in process.
   * Returns either a fully authenticated account or throws Apple2FARequiredError.
   */
  async signIn(appleId: string, password: string): Promise<AppleAccount> {
    this.logs.info(LOG_CODES.APPLE_AUTH_STARTED, `Apple sign-in started: ${appleId}`, {
      appleId,
    });

    try {
      return await this.finalizeAuth(appleId, password, await this.authenticate(appleId, password));
    } catch (error) {
      if (error instanceof Apple2FARequiredError) {
        requestsOnScreen.add(error);
        throw error;
      }
      this.logs.error(LOG_CODES.APPLE_AUTH_FAILED, `Apple sign-in failed: ${appleId}`, {
        appleId, error: String(error),
      });
      throw error;
    }
  }

  /**
   * Step 2: Submit 2FA code.
   */
  async submit2FA(submit: Apple2FASubmit): Promise<AppleAccount> {
    const key = appleIdKey(submit.appleId);
    const running = codeChecks.get(key);
    if (running) {
      if (running.code === submit.code) return running.account;
      // One at a time. This code is only needed when the one before it was wrong.
      const account = await running.account.catch(() => null);
      return account ?? this.submit2FA(submit);
    }

    const account = this.checkCode(submit).finally(() => codeChecks.delete(key));
    codeChecks.set(key, { code: submit.code, account });
    return account;
  }

  private async checkCode({ appleId, password, code }: Apple2FASubmit): Promise<AppleAccount> {
    const request = findCodeRequest(appleId);
    try {
      return await this.finalizeAuth(appleId, password, await submit2FACode(appleId, password, code));
    } catch (cause) {
      this.logs.error(LOG_CODES.APPLE_AUTH_FAILED, `The code was not accepted: ${appleId}`, {
        appleId, error: String(cause),
      });
      const canTryAgain = canEnterAnotherCode(cause);
      if (request && !canTryAgain) closeCodeRequest(appleId, request.error);
      let error = cause as Error;
      if (isUnansweredByApple(cause)) {
        error = new AppleAuthError('APPLE_2FA_NOT_CHECKED', CODE_PROBLEMS.APPLE_2FA_NOT_CHECKED);
      } else if (cause instanceof Apple2FARequiredError) {
        requestsOnScreen.add(cause);
        error = new AppleAuthError('APPLE_2FA_ASKED_AGAIN', CODE_PROBLEMS.APPLE_2FA_ASKED_AGAIN);
      }
      const accountId = this.findByAppleId(appleId)?.id;
      if (accountId) this.tellCodeFailed(accountId, error, canTryAgain);
      throw error;
    }
  }

  /** Jobs that wait for a code hear here that one did not work, wherever it was typed. */
  onCodeFailed(listener: CodeFailedListener): () => void {
    this.codeFailedListeners.add(listener);
    return () => { this.codeFailedListeners.delete(listener); };
  }

  private tellCodeFailed(accountId: string, error: Error, canTryAgain: boolean): void {
    for (const listener of [...this.codeFailedListeners]) listener(accountId, error, canTryAgain);
  }

  /**
   * Complete 2FA for an account using stored credentials.
   * Used by the pipeline when 2FA is triggered during install AND by the
   * UI when a user re-authenticates a session-expired account.
   */
  async complete2FAForAccount(accountId: string, code: string): Promise<AppleAccount> {
    // Someone else may have typed the code a moment ago. Apple takes it only once.
    const current = this.db.getAppleAccount(accountId);
    if (current && current.status === 'active') {
      const cached = sessionCache.get(accountId);
      if (cached && (Date.now() - cached.cachedAt) < SESSION_FRESHNESS_MS) {
        return current;
      }
    }

    let saved: { appleId: string; password: string };
    try {
      saved = this.savedSignIn(accountId);
    } catch (error) {
      this.tellCodeFailed(accountId, error as Error, false);
      throw error;
    }
    try {
      return await this.submit2FA({ ...saved, code });
    } catch (error) {
      this.noteSignInFailure(accountId, error);
      throw error;
    }
  }

  /**
   * Step 2 (alt): Request SMS be sent to a specific phone number.
   */
  async requestSMS(appleId: string, phoneNumberId: number): Promise<Apple2FARequiredError> {
    const request = await requestSMS2FA(appleId, phoneNumberId);
    this.logs.info(LOG_CODES.APPLE_AUTH_2FA_SUBMITTED, `Asked Apple to send a code by SMS: ${appleId}`, {
      appleId, phoneNumberId,
    });
    return request;
  }

  /** Only on the person's own request. The code before it stops working. */
  async resendCode(appleId: string): Promise<Apple2FARequiredError> {
    const request = await resendCode(appleId);
    this.logs.info(LOG_CODES.APPLE_AUTH_2FA_SUBMITTED, `Asked Apple for a new code: ${appleId}`, { appleId });
    return request;
  }

  /** The code this Apple ID waits for, whoever started that. */
  getCodeRequest(appleId: string): Apple2FARequiredError | null {
    return findCodeRequest(appleId)?.error ?? null;
  }

  /** No job waits for the code any more. It stays open while a person has it on a screen. */
  closeCodeRequest(accountId: string, request: Apple2FARequiredError): void {
    const account = this.db.getAppleAccount(accountId);
    if (account && !requestsOnScreen.has(request)) closeCodeRequest(account.appleId, request);
  }

  private findByAppleId(appleId: string): AppleAccount | undefined {
    return this.db.listAppleAccounts().find((account) => appleIdKey(account.appleId) === appleIdKey(appleId));
  }

  private savedSignIn(accountId: string): { appleId: string; password: string } {
    const account = this.db.getAppleAccount(accountId);
    if (!account) {
      throw new AppleAuthError('APPLE_ACCOUNT_NOT_FOUND', 'This Apple Account is no longer in SideLink');
    }
    const password = safeDecrypt(this.encryption, account.passwordEncrypted ?? '', {
      kind: 'apple-account',
      id: account.id,
      field: 'passwordEncrypted',
    });
    if (!password) {
      throw new AppleAuthError('APPLE_DECRYPT_FAILED', 'SideLink could not read the saved Apple password. Sign in to Apple again');
    }
    return { appleId: account.appleId, password };
  }

  // ─── Session Refresh ───────────────────────────────────────────

  /**
   * Re-authenticate an existing account (e.g., before signing).
   * Reuses a cached session while it is fresh. An older saved session is
   * checked with Apple first, because a password sign-in can ask for a code.
   *
   * Jobs that need it at the same time share one check. A caller that comes
   * later, while a code is awaited, gets that same open request.
   */
  async refreshAuth(accountId: string, options?: { forceRefresh?: boolean }): Promise<AuthSession> {
    const forceRefresh = options?.forceRefresh ?? false;
    // Check in-memory cache first — avoid unnecessary GSA round-trips
    const cached = sessionCache.get(accountId);
    if (!forceRefresh && cached && (Date.now() - cached.cachedAt) < SESSION_FRESHNESS_MS) {
      return cached.session;
    }

    const existing = inflightRefresh.get(accountId);
    if (existing) return existing;

    const task = this.performRefreshAuth(accountId, forceRefresh);
    inflightRefresh.set(accountId, task);
    try {
      return await task;
    } finally {
      inflightRefresh.delete(accountId);
    }
  }

  private async performRefreshAuth(accountId: string, forceRefresh: boolean): Promise<AuthSession> {
    const account = this.db.getAppleAccount(accountId);
    if (!account) {
      throw new AppleAuthError('APPLE_ACCOUNT_NOT_FOUND', 'This Apple Account is no longer in SideLink');
    }

    const openRequest = findCodeRequest(account.appleId);
    if (openRequest) {
      this.noteSignInFailure(accountId, openRequest.error);
      throw openRequest.error;
    }

    const lastAuthAtMs = account.lastAuthAt ? new Date(account.lastAuthAt).getTime() : 0;
    const persistedSession = forceRefresh ? null : buildPersistedSession(account);
    if (persistedSession) {
      try {
        if (lastAuthAtMs <= 0 || Date.now() - lastAuthAtMs >= SESSION_FRESHNESS_MS) {
          const teams = await new AppleDeveloperServicesClient(persistedSession).listTeams();
          const team = teams.find(entry => entry.teamId === account.teamId);
          if (team) this.db.updateAppleAccountType(accountId, accountTypeOf(team));
        }
        sessionCache.set(accountId, { session: persistedSession, cachedAt: Date.now() });
        return persistedSession;
      } catch (error) {
        // Only a rejected session calls for another password sign-in. A network
        // failure must not make Apple send a new code.
        if (!isExpiredDeveloperSessionError(error)) throw error;
      }
    }

    const refusal = recentRefusals.get(accountId);
    if (refusal && Date.now() - refusal.at < REFUSAL_MEMORY_MS) throw refusal.error;

    const { password } = this.savedSignIn(accountId);
    try {
      const session = await this.authenticate(account.appleId, password);

      this.db.updateAppleAccountSession(accountId, {
        cookiesJson: JSON.stringify(session.cookies),
        sessionId: session.sessionId,
        status: 'active',
      });
      sessionCache.set(accountId, { session, cachedAt: Date.now() });
      this.notifyChange();

      this.logs.info(LOG_CODES.APPLE_SESSION_REFRESHED, `Signed in to Apple again: ${account.appleId}`, {
        accountId,
      });

      return session;
    } catch (error) {
      this.noteSignInFailure(accountId, error);
      throw error;
    }
  }

  /** Records what the owner has to do. Automatic renewals wait until then. */
  private noteSignInFailure(accountId: string, error: unknown): void {
    if (error instanceof Apple2FARequiredError) {
      this.db.updateAppleAccountStatus(accountId, 'requires_2fa');
    } else if (error instanceof AppleAuthError && REFUSED_CODES.has(error.code)) {
      recentRefusals.set(accountId, { error, at: Date.now() });
      this.db.updateAppleAccountStatus(accountId, 'session_expired');
    } else {
      return;
    }
    // Whatever was cached is what Apple just stopped accepting.
    sessionCache.delete(accountId);
    this.notifyChange();
  }

  /**
   * Re-authenticate an existing account using stored credentials.
   * Called from the UI when an account is in requires_2fa / session_expired state.
   * Throws Apple2FARequiredError if 2FA is needed (caller should prompt the user).
   */
  async reauthenticate(accountId: string): Promise<AppleAccount> {
    const { appleId, password } = this.savedSignIn(accountId);

    // Invalidate cached session — force a full GSA round-trip
    sessionCache.delete(accountId);

    this.logs.info(LOG_CODES.APPLE_AUTH_STARTED, `Signing in to Apple again: ${appleId}`, {
      accountId,
    });

    try {
      return await this.finalizeAuth(appleId, password, await this.authenticate(appleId, password));
    } catch (error) {
      if (error instanceof Apple2FARequiredError) requestsOnScreen.add(error);
      this.noteSignInFailure(accountId, error);
      throw error;
    }
  }

  /**
   * Get a Developer Services client for a specific account.
   * Reuses cached session when fresh, otherwise refreshes, which can sign in.
   */
  async getDevClient(accountId: string, options?: { forceRefresh?: boolean }): Promise<AppleDeveloperServicesClient> {
    const session = await this.refreshAuth(accountId, options);
    return new AppleDeveloperServicesClient(session);
  }

  /**
   * Does something at Apple for this account. Apple can end a session long before
   * its time. Then SideLink signs in again once and does it once more, so `work`
   * has to be safe to repeat. When Apple wants a code or refuses the password, the
   * account says so at once. Never for what loads by itself, see `withSavedSession`.
   */
  async withDevClient<T>(accountId: string, work: (client: AppleDeveloperServicesClient) => Promise<T>, onSessionEnded?: () => void): Promise<T> {
    const client = await this.getDevClient(accountId);
    const used = sessionCache.get(accountId)?.session;
    try {
      return await work(client);
    } catch (error) {
      if (!isExpiredDeveloperSessionError(error)) throw error;
      onSessionEnded?.();
      // Something else may have signed in again in the meantime. Once is enough.
      const current = sessionCache.get(accountId)?.session;
      return work(await this.getDevClient(accountId, { forceRefresh: current === undefined || current === used }));
    }
  }

  /**
   * For what loads by itself: asks Apple with the session that is there. It never
   * signs in and never waits for a sign-in, because that can send a code to
   * someone's phone. How old the session is does not matter, Apple says whether it
   * still counts. Either way the account stays as it is.
   */
  async withSavedSession<T>(accountId: string, work: (client: AppleDeveloperServicesClient) => Promise<T>): Promise<T> {
    const account = this.db.getAppleAccount(accountId);
    const session = sessionCache.get(accountId)?.session ?? (account && buildPersistedSession(account));
    const notSignedIn = () => new ProvisioningError('APPLE_SESSION_EXPIRED', 'SideLink is not signed in to Apple right now.', 'Sign in again on the page Apple Account.');
    if (!session) throw notSignedIn();
    return work(new AppleDeveloperServicesClient(session)).catch(error => { throw isExpiredDeveloperSessionError(error) ? notSignedIn() : error; });
  }

  // ─── Internals ─────────────────────────────────────────────────

  /**
   * Finalize authentication: fetch team info, store account.
   */
  private async finalizeAuth(
    typedAppleId: string,
    password: string,
    session: AuthSession,
  ): Promise<AppleAccount> {
    // Typed with other capitals, it is still the saved account.
    const appleId = this.findByAppleId(typedAppleId)?.appleId ?? typedAppleId;
    const devClient = new AppleDeveloperServicesClient(session);

    // Fetch team info
    const teams = await devClient.listTeams();
    if (teams.length === 0) {
      throw new AppleAuthError('APPLE_NO_TEAM', 'Apple shows no team for this Apple Account, so SideLink cannot sign apps with it');
    }

    // Use the first team (most accounts have one)
    const team = teams[0];
    const accountType = accountTypeOf(team);
    this.logs.info(LOG_CODES.APPLE_AUTH_STARTED, `Team "${team.name}" type=${team.type}, accountType=${accountType}`, {
      teamId: team.teamId, teamType: team.type, accountType, memberships: team.memberships?.length ?? 0,
    });

    // Encrypt and store
    const encryptedPassword = this.encryption.encrypt(password);
    const cookiesJson = JSON.stringify(session.cookies);

    const accountId = this.db.upsertAppleAccount({
      appleId,
      teamId: team.teamId,
      teamName: team.name ?? appleId,
      accountType,
      passwordEncrypted: encryptedPassword,
      cookiesJson,
      sessionId: session.sessionId,
      status: 'active',
    });

    this.logs.info(LOG_CODES.APPLE_AUTH_SUCCESS, `Signed in to Apple: ${appleId}`, {
      appleId, teamId: team.teamId, accountType,
    });

    recentRefusals.delete(accountId);
    // Before anyone hears about it: jobs that waited go on at once and need these.
    sessionCache.set(accountId, { session, cachedAt: Date.now() });
    const request = findCodeRequest(appleId);
    if (request) closeCodeRequest(appleId, request.error);
    const account = this.db.getAppleAccount(accountId)!;
    this.notifyChange(accountId);
    return account;
  }

  private notifyChange(signedIn?: string): void {
    for (const listener of this.listeners) {
      try {
        listener(signedIn);
      } catch (error) {
        console.warn('[apple-account-service] Listener error:', error);
      }
    }
  }
}
