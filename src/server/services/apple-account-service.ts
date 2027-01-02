// ─── Apple Account Service ───────────────────────────────────────────
// Orchestrates Apple ID authentication, 2FA flows, session persistence,
// and account management. This is the high-level service that combines
// apple-auth.ts + database for a complete account lifecycle.

import type { Database } from '../state/database';
import type { LogService } from './log-service';
import type { EncryptionProvider } from '../types';
import { tryDecrypt } from '../utils/safe-decrypt';
import { codeIsOver, enterCode, initiateAuth, sendAnotherCode, type AuthSession, type SignInRules } from '../apple/apple-auth';
import { Line } from '../apple/apple-line';
import { appleIdKey, closeCodeRequest, closeEveryCodeRequest, endCodeRequests, findCodeRequest, forgetCodeRequests, markPassword, recallCodeRequest, type CodeRequest } from '../apple/code-request';
import { needsNewIdentity, watchIdentity, whatAppleSays } from '../apple/anisette';
import { AppleDeveloperServicesClient, NoListOfTeams, type AppleTeam } from '../apple/developer-services';
import { notInSideLink } from '../apple/apple-refusal';
import { hasOnlyOlderIdentity, readMachineIdentity } from '../apple/machine-identity';
import { SignInGuard, type Errand } from '../apple/sign-in-guard';
import { SignInNotes } from '../apple/sign-in-notes';
import { accountTypeOf } from '../apple/team-type';
import type { AppleAccount, Apple2FASubmit } from '../../shared/types';
import { DEFAULTS, LOG_CODES } from '../../shared/constants';
import { REASONS, whatAccountNeeds, whyAccountWaits } from '../../shared/apple-account-words';
import { savedRecipeOf } from './install-recipe';
import { AccountLockedError, type AppError, AppleAuthError, AppleNoAnswerError, Apple2FARequiredError, AppleRuntimeError, CODE_PROBLEMS, CODE_PROBLEMS_TOO_LATE, ProvisioningError, saveFirst, SignInPausedError, isExpiredDeveloperSessionError } from '../utils/errors';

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

/** Requests that a person has on a page or a phone, so a cancelled job does not close them. */
const requestsOnScreen = new WeakSet<Apple2FARequiredError>();

/** Sessions are considered fresh for the configured auth session TTL. */
const SESSION_FRESHNESS_MS = DEFAULTS.authSessionTtlHours * 60 * 60 * 1000;

/** Apple was not asked, so the account stays as it is and a renewal can try again. */
const APPLE_WAS_NOT_ASKED = new Set(['GSA_NOT_REACHED', 'GSA_HELPER_SPAWN_FAILED', 'APPLE_SIGN_IN_PAUSED', 'APPLE_DECRYPT_FAILED', 'APPLE_ACCOUNT_NOT_FOUND', 'APPLE_NO_SESSION', 'APPLE_END_UNKNOWN']);
/** Apple refused the password itself, which says nothing about another one. */
const IS_ABOUT_THE_PASSWORD = new Set(['APPLE_AUTH_INVALID_CREDENTIALS', 'APPLE_AUTH_SAME_PASSWORD']);
/** Every sign-in was made with the identity that is gone. */
const IDENTITY_IS_GONE = new Set(['APPLE_IDENTITY_REFUSED', 'APPLE_NO_IDENTITY']);

/** `signedIn` is the account its owner just signed in to. */
type AccountChangeListener = (signedIn?: string) => void;
type CodeFailedListener = (accountId: string, error: Error) => void;

/** Another code can still work after these. Every other answer from Apple ends the request. */
function canEnterAnotherCode(error: unknown): boolean {
  return error instanceof Apple2FARequiredError || error instanceof AppleRuntimeError || error instanceof SignInPausedError
    || (error instanceof AppleAuthError && (error.code === 'APPLE_2FA_INVALID_CODE' || isUnansweredByApple(error)));
}

/** After these somebody would only have to try again, and now they have to begin anew. */
function withNoTimeLeft(error: Error): Error {
  const why = CODE_PROBLEMS_TOO_LATE[(error as AppleAuthError).code];
  return why ? new AppleAuthError('APPLE_NO_SESSION', why) : error;
}

function isUnansweredByApple(error: unknown): boolean {
  return error instanceof AppleAuthError && (error.code === 'GSA_UNANSWERED' || error.code === 'GSA_NOT_REACHED' || error.code.startsWith('GSA_HELPER_'));
}

const noTeam = () => new AppleAuthError('APPLE_NO_TEAM', REASONS.APPLE_NO_TEAM);
const cannotReadPassword = () => new AppleAuthError('APPLE_DECRYPT_FAILED', REASONS.APPLE_DECRYPT_FAILED, 'Sign in again on the page Apple Account.');

/** For a job or a page that needs an account which waits for its owner. */
function whyItWaits(account: Pick<AppleAccount, 'status' | 'statusReason' | 'signInPausedUntil'>): AppleAuthError {
  return new AppleAuthError(account.statusReason ?? 'APPLE_NOT_SIGNED_IN', whyAccountWaits(account), 'Sign in again on the page Apple Account.');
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
  private readonly notes: SignInNotes;
  private readonly guard: SignInGuard;
  /** How often an account was removed and how often somebody has signed in to it, by address. */
  private removals = new Map<string, number>();
  private successes = new Map<string, number>();
  /** Addresses whose last sign-in counts for nobody yet, because SideLink did it by itself. */
  private unclaimed = new Set<string>();
  private line = new Line();
  /** What has its turn or waits for it, by address and by what it is. */
  private turns = new Map<string, Promise<unknown>>();

  constructor(
    private db: Database,
    private logs: LogService,
    private encryption: EncryptionProvider,
  ) {
    this.notes = new SignInNotes(db);
    this.guard = new SignInGuard(this.notes, encryption);
  }

  /**
   * Apple takes a saved sign-in only from the computer that made it. When this
   * one has no identity that Apple takes, every account waits for its owner, who
   * reads why before anything is asked of Apple.
   */
  waitWithoutIdentity(): void {
    if (readMachineIdentity()) return;
    this.everyoneWaits(hasOnlyOlderIdentity() ? 'APPLE_NEW_WAY' : 'APPLE_NO_IDENTITY');
  }

  /** `tried` is the address whose sign-in has just ended with that. */
  private everyoneWaits(reason: string, tried?: string): void {
    // Also for an address that is not saved yet.
    const waiting = closeEveryCodeRequest();
    if (tried !== undefined) waiting.add(appleIdKey(tried));
    for (const account of this.db.listAppleAccounts()) {
      const { id, appleId, status } = account;
      // Any other one waits for its owner already, and says why.
      if (status !== 'active' && !waiting.has(appleIdKey(appleId)) || this.needsPassword(account)) continue;
      sessionCache.delete(id);
      this.notes.stand(id, 'unauthenticated', reason, true);
    }
    this.notifyChange();
  }

  /** What is saved cannot work, whichever computer asks. So a refused computer changes nothing about that. */
  private needsPassword(account: AppleAccount): boolean {
    return whatAccountNeeds(this.notes.standOf(account)) === 'password';
  }

  // ─── Account CRUD ───────────────────────────────────────────────

  /**
   * List all Apple accounts (without sensitive fields).
   */
  list(): AppleAccount[] {
    return this.db.listAppleAccounts().map((account) => this.live(account));
  }

  /**
   * What an account shows is asked and not saved, because a lock, a code and a pause all end without it.
   * In this order: is there a lock, is there a code somebody can still enter, can the saved password be read, and
   * how did the last sign-in end. Only that last one is in the database.
   */
  private live(saved: AppleAccount): AppleAccount {
    const now = this.liveAtApple(saved);
    // A session that works needs no password, so nobody opens it then.
    return whatAccountNeeds(now) === 'sign-in' && !this.savedPassword(now) ? { ...now, statusReason: 'APPLE_DECRYPT_FAILED' } : now;
  }

  private liveAtApple(saved: AppleAccount): AppleAccount {
    const account = this.notes.standOf(saved);
    const lock = this.guard.lockOf(account.appleId);
    const request = this.openRequest(account.appleId);
    const until = this.guard.pausedUntil(request ? undefined : account.appleId);
    // An earlier version saved a lock or a missing code as well. Either way the last sign-in did not end well.
    const status = account.status === 'active' || account.status === 'session_expired' ? account.status : 'unauthenticated';
    const now = { ...account, status, lock: lock?.number ?? null, signInPausedUntil: until === null ? null : new Date(until).toISOString() } as AppleAccount;
    if (lock) return lock.isCertain ? { ...now, status: 'locked', statusReason: 'APPLE_AUTH_ACCOUNT_LOCKED' } : { ...now, status: 'unauthenticated', statusReason: 'APPLE_END_UNKNOWN' };
    if (!request) return now;
    // Signing in with the saved password would be another sign-in, with a password that may be the wrong one.
    const isForSaved = request.password === markPassword(this.savedPassword(account) ?? '');
    return { ...now, status: 'requires_2fa', statusReason: isForSaved ? null : 'APPLE_2FA_OTHER_SIGN_IN' };
  }

  /** The code somebody can still enter. When Apple's pause is longer than the code lasts, nobody can. */
  private openRequest(appleId: string, password?: string): CodeRequest | null {
    const request = findCodeRequest(appleId, password);
    return request?.error.end.isAfter(this.guard.pausedUntil() ?? 0) ? request : null;
  }

  /**
   * Get a specific Apple account.
   */
  get(accountId: string): AppleAccount | null {
    const account = this.db.getAppleAccount(accountId);
    return account && this.live(account);
  }

  onChange(listener: AccountChangeListener): () => void {
    this.listeners.push(listener);
    return () => {
      this.listeners = this.listeners.filter((entry) => entry !== listener);
    };
  }

  /** For a task that needs an account which waits for its owner. */
  whyItWaits(accountId: string): AppleAuthError {
    const account = this.get(accountId);
    return account ? whyItWaits(account) : notInSideLink();
  }

  /** The lock that holds, for the page where somebody says that it is over. */
  lockOf(appleId: string): ReturnType<SignInGuard['lockOf']> {
    return this.guard.lockOf(appleId);
  }

  /**
   * Remove an Apple account and all associated data.
   */
  remove(accountId: string): void {
    const appleId = this.get(accountId)?.appleId ?? '';
    // Refuses while a job uses the account, so this comes first.
    this.db.deleteAppleAccount(accountId);
    this.removals.set(appleIdKey(appleId), this.timesRemoved(appleId) + 1);
    forgetCodeRequests(appleId);
    this.unclaimed.delete(appleIdKey(appleId));
    sessionCache.delete(accountId);
    this.logs.info(LOG_CODES.APPLE_AUTH_SUCCESS, 'Apple Account removed', { accountId });
    this.notifyChange();
  }

  private timesRemoved(appleId: string): number {
    return this.removals.get(appleIdKey(appleId)) ?? 0;
  }

  // ─── Authentication Flow ────────────────────────────────────────

  /**
   * Everything SideLink does at Apple for one address has one line, from the headers to what is saved. So nothing
   * comes in between, and nothing older is saved over something newer. Whoever wants the same at the same time shares
   * it: asking twice would make Apple send two codes, and only the second would work. Never wait for another turn of
   * the same address inside one.
   */
  private turn<T>(appleId: string, what: string, work: (isWanted: () => boolean) => Promise<T>): Promise<T> {
    const address = appleIdKey(appleId);
    const removed = this.timesRemoved(appleId);
    // Whoever adds an account again does not share what was about the one before.
    const name = `${address} ${removed} ${what}`;
    const same = this.turns.get(name);
    if (same) return same as Promise<T>;
    const ids = this.allWithAddress(appleId).map(({ id }) => id);
    // Somebody can have removed it and added it again. That is another one, and not what this was about.
    const isWanted = () => this.timesRemoved(appleId) === removed || ids.some((id) => this.db.getAppleAccount(id) !== null);
    const turn = this.line.take(address, async () => {
      if (!isWanted()) throw notInSideLink();
      return work(isWanted);
    }).finally(() => { if (this.turns.get(name) === turn) this.turns.delete(name); });
    this.turns.set(name, turn);
    return turn;
  }

  /**
   * For whoever waited in line: says later whether somebody has signed in since, and still is, so that nothing is left
   * to do. With this password, for one that was typed. A press on a saved account is about the account, so any password counts.
   */
  private watchFor(appleId: string, password?: string): () => boolean {
    const successes = () => this.successes.get(appleIdKey(appleId)) ?? 0;
    const before = successes();
    return () => successes() !== before
      && this.allWithAddress(appleId).some((account) => this.live(account).status === 'active' && (password === undefined || this.savedPassword(account) === password));
  }

  /**
   * The whole of one sign-in, once it has its turn. Every way to a password goes through here. It has one end: one
   * token, one look at the teams and one save. Joins a code that is open already.
   */
  private async signInNow(appleId: string, password: string, { isByItself = false, ...rules }: Omit<SignInRules, 'guard'> & { isByItself?: boolean }): Promise<AuthSession> {
    const open = this.openRequest(appleId, password);
    if (open && !rules.afterCode) throw open.error;
    const reason = isByItself ? this.guard.whyNotByItself(appleId) : null;
    if (reason) throw this.whyNobodySignsIn(appleId, reason);

    const { session, sent, isStillTaken } = await initiateAuth(appleId, password, { guard: this.guard, ...rules }).catch((error: unknown) => {
      if (!(error instanceof Apple2FARequiredError)) throw error;
      // Every page, phone and task hears when nobody can enter the code any more.
      error.end.whenOver(() => this.notifyChange());
      this.needEnterable(appleId);
      throw error;
    });
    // By itself it keeps the team that is saved, and so does a person when Apple gives no clear answer: another sign-in costs more.
    const teams = isByItself ? null : await this.askForTeams(appleId, session, rules.isWanted, isStillTaken).catch((error: unknown) => {
      if (!(error instanceof AppleNoAnswerError)) throw error;
      if (this.allWithAddress(appleId).length > 0) return null;
      if (error instanceof NoListOfTeams) throw noTeam();
      throw error.wantsPause ? error : new AppleAuthError('APPLE_TEAM_NOT_READ', 'Apple took the sign-in, but SideLink could not read which Apple team belongs to this account, so it is not added', 'Try again in a few minutes.');
    });
    if (!rules.isWanted()) throw notInSideLink();

    // Typed with other capitals, it is still the saved account.
    const saved = this.allWithAddress(appleId);
    const rows = (saved.length > 0 ? saved : [undefined]).map((account) => {
      const team = this.teamFor(account, teams ?? []);
      return {
        appleId: account?.appleId ?? appleId,
        ...team ? { teamId: team.teamId, teamName: team.name ?? account?.teamName ?? appleId, accountType: accountTypeOf(team) } : { teamId: account!.teamId, teamName: account!.teamName, accountType: account!.accountType },
      };
    });
    const ids = saveFirst(() => rows.map((row) => this.db.upsertAppleAccount({
      ...row, passwordEncrypted: this.encryption.encrypt(password), cookiesJson: JSON.stringify(session.cookies), sessionId: session.sessionId, status: 'active',
    })));
    // Only now it has ended well.
    this.guard.end(sent, 'saved');
    this.successes.set(appleIdKey(appleId), (this.successes.get(appleIdKey(appleId)) ?? 0) + 1);
    endCodeRequests(appleId);
    this.logs.info(LOG_CODES.APPLE_AUTH_SUCCESS, `Signed in to Apple: ${appleId}`, { appleId, teams: rows.map(({ teamId, accountType }) => ({ teamId, accountType })) });

    // Before anyone hears about it: jobs that waited go on at once and need these.
    for (const id of ids) sessionCache.set(id, { session, cachedAt: Date.now() });
    this.unclaimed.add(appleIdKey(appleId));
    if (isByItself) this.notifyChange();
    else this.claim(appleId);
    return session;
  }

  /**
   * Somebody has signed in, or waited for that while SideLink did it by itself. Either way it counts as theirs, once,
   * and whatever waited for them goes on.
   */
  private claim(appleId: string): void {
    if (!this.unclaimed.delete(appleIdKey(appleId))) return;
    for (const { id } of this.allWithAddress(appleId)) this.notifyChange(id);
  }

  /** The same words as for an account that waits, also for one that is not saved yet. */
  private whyNobodySignsIn(appleId: string, reason: string): AppleAuthError {
    return whyItWaits(this.liveAtApple({ appleId, status: 'unauthenticated', statusReason: reason } as AppleAccount));
  }

  /** After a code was sent. Apple can have asked for a pause meanwhile, and then nobody can enter it, and nobody may wait for it. */
  private needEnterable(appleId: string): void {
    if (!this.openRequest(appleId)) throw this.whyNobodySignsIn(appleId, 'APPLE_2FA_REQUIRED');
  }

  /**
   * At least one. The same question goes out again when Apple gives no clear answer, and it has to be wanted then as well.
   * A session only works with the identity it was made with.
   */
  private async askForTeams(appleId: string, session: AuthSession, isWanted: () => boolean, isStillTaken: () => boolean): Promise<AppleTeam[]> {
    const errand: Errand = { kind: 'teams', appleId, isWanted };
    const needIdentity = () => { if (!isStillTaken()) throw needsNewIdentity(); };
    const { answer: teams } = await whatAppleSays(needIdentity, this.guard.pass(errand, () => new AppleDeveloperServicesClient(session, () => { this.guard.check(errand); needIdentity(); }).listTeams()));
    if (teams.length === 0) throw noTeam();
    return teams;
  }

  /**
   * Somebody signs in on a page or a phone, with what they typed or with what is saved. Equal ones at the same time
   * are one sign-in. `choose` gives the password once it has its turn, because another one can be saved by then.
   */
  private signInByHand(appleId: string, sharedBy: string, unlocked: number | null, isDone: () => boolean, choose: () => string): Promise<void> {
    return this.turn(appleId, `sign-in ${markPassword(sharedBy)} ${unlocked}`, async (isWanted) => {
      if (isDone()) return this.claim(appleId);
      const password = choose();
      try {
        await this.signInNow(appleId, password, { mayMakeIdentity: true, unlocked, isWanted });
      } catch (error) {
        if (error instanceof Apple2FARequiredError) requestsOnScreen.add(error);
        else this.logs.error(LOG_CODES.APPLE_AUTH_FAILED, `Apple sign-in failed: ${appleId}`, { appleId, error: String(error) });
        this.noteFailure(appleId, error, { password, isWanted });
        throw error;
      }
    });
  }

  /**
   * Step 1: Start Apple ID sign-in process.
   * Returns either a fully authenticated account or throws Apple2FARequiredError.
   * `unlocked` is the lock that the person says is over.
   */
  async signIn(appleId: string, password: string, unlocked: number | null = null): Promise<AppleAccount> {
    this.logs.info(LOG_CODES.APPLE_AUTH_STARTED, `Apple sign-in started: ${appleId}`, { appleId });
    await this.signInByHand(appleId, password, unlocked, this.watchFor(appleId, password), () => password);
    return this.spelled(appleId);
  }

  /** The account as it was typed, or the one with other capitals. */
  private spelled(appleId: string): AppleAccount {
    const all = this.allWithAddress(appleId);
    const account = all.find((one) => one.appleId === appleId) ?? all[0];
    if (!account) throw notInSideLink();
    return this.live(account);
  }

  /**
   * Step 2: Submit 2FA code.
   */
  async submit2FA({ appleId, password, code, requestId }: Apple2FASubmit, isDone = this.watchFor(appleId, password)): Promise<AppleAccount> {
    // Older apps do not say what was on the screen.
    const pressedOn = requestId ?? findCodeRequest(appleId)?.error.id;
    // One that has ended never comes back, so nobody waits in line for it.
    if (requestId) this.codeRequestOf(appleId, password, requestId);
    await this.turn(appleId, `code ${pressedOn} ${markPassword(password)} ${code}`, async (isWanted) => {
      // This code is only needed when the one before it was wrong.
      if (isDone()) return this.claim(appleId);
      await this.useCode(appleId, password, code, pressedOn, isWanted);
    });
    return this.spelled(appleId);
  }

  /** The code is for the request that was on the screen, and for no other. */
  private codeRequestOf(appleId: string, password: string, pressedOn: string | undefined, isWanted = () => true): CodeRequest {
    // A lock or a pause says more than that the code is over.
    this.guard.check({ kind: 'code', appleId, isWanted });
    const request = findCodeRequest(appleId);
    if (!request || request.error.id !== pressedOn) throw this.insteadOf(pressedOn, request);
    // Apple would take the code, and then refuse the other password.
    if (request.password === markPassword(password)) return request;
    throw new AppleAuthError('APPLE_2FA_OTHER_SIGN_IN', CODE_PROBLEMS.APPLE_2FA_OTHER_SIGN_IN);
  }

  private async useCode(appleId: string, password: string, code: string, pressedOn: string | undefined, isWanted: () => boolean): Promise<void> {
    const request = this.codeRequestOf(appleId, password, pressedOn, isWanted);
    let isTaken = false;
    try {
      await enterCode(request, appleId, code, { guard: this.guard, isWanted }, (identity) => {
        isTaken = true;
        return this.signInNow(appleId, password, { mayMakeIdentity: false, afterCode: identity, isWanted });
      });
    } catch (cause) {
      const canTryAgain = canEnterAnotherCode(cause);
      let error = cause as Error;
      if (cause instanceof Apple2FARequiredError) {
        requestsOnScreen.add(cause);
        error = new AppleAuthError('APPLE_2FA_ASKED_AGAIN', CODE_PROBLEMS.APPLE_2FA_ASKED_AGAIN);
      } else if (isTaken && canTryAgain) {
        error = new AppleAuthError('APPLE_SIGN_IN_NOT_FINISHED', 'Apple took the code, but the sign-in did not finish',
          cause instanceof SignInPausedError ? `Sign in again after ${cause.until}.` : 'Sign in again. Apple should not ask for another code.');
      } else if (isUnansweredByApple(cause)) {
        error = new AppleAuthError('APPLE_2FA_NOT_CHECKED', CODE_PROBLEMS.APPLE_2FA_NOT_CHECKED);
      }
      // Apple takes a code only once, so the request ends with that, whatever came of the sign-in.
      if (isTaken || !canTryAgain || request.error.end.isLost) closeCodeRequest(appleId, request.error);
      // Its time can have run out while Apple looked at the code. Then there is no field for another one.
      else if (request.error.end.isOver) error = withNoTimeLeft(error);
      // They hear the whole error before the account says it in fewer words.
      if (isWanted()) this.tellCodeFailed(appleId, error);
      this.noteFailure(appleId, error, { password, isWanted });
      // Also when that says nothing about an account, for example because there is none yet.
      if (findCodeRequest(appleId) !== request) this.notifyChange();
      this.logs.error(LOG_CODES.APPLE_AUTH_FAILED, `The code was not accepted: ${appleId}`, { appleId, error: String(cause) });
      throw error;
    }
  }

  /** Jobs that wait for a code hear here that one did not work, wherever it was typed. */
  onCodeFailed(listener: CodeFailedListener): () => void {
    this.codeFailedListeners.add(listener);
    return () => { this.codeFailedListeners.delete(listener); };
  }

  private tellCodeFailed(appleId: string, error: Error): void {
    for (const { id } of this.allWithAddress(appleId)) {
      for (const listener of [...this.codeFailedListeners]) listener(id, error);
    }
  }

  /**
   * Complete 2FA for an account using stored credentials.
   * Used by the pipeline when 2FA is triggered during install AND by the
   * UI when a user re-authenticates a session-expired account.
   * `requestId` is the request that was on the screen.
   */
  async complete2FAForAccount(accountId: string, code: string, requestId?: string): Promise<AppleAccount> {
    // Someone else may have typed the code a moment ago. Apple takes it only once.
    const current = this.get(accountId);
    if (current?.status === 'active' && this.freshSession(accountId)) return current;

    const account = this.chosen(accountId);
    const { appleId } = account;
    // One that cannot be read is not the one the code is for.
    const password = this.savedPassword(account) ?? '';
    await this.submit2FA({ appleId, password, code, requestId }, this.watchFor(appleId));
    return this.chosen(accountId);
  }

  /**
   * Step 2 (alt): Request SMS be sent to a specific phone number.
   */
  requestSMS(appleId: string, phoneNumberId: number, pressedOn?: string): Promise<Apple2FARequiredError> {
    return this.sendAnother(appleId, phoneNumberId, pressedOn);
  }

  /** Only on the person's own request. The code before it stops working. */
  resendCode(appleId: string, pressedOn?: string): Promise<Apple2FARequiredError> {
    return this.sendAnother(appleId, undefined, pressedOn);
  }

  /**
   * Two who ask at once for the same code to the same place get one. Only the newest code works. The press is about the
   * request that was on the screen, and about the way its last code went. For another request nobody has pressed.
   */
  private sendAnother(appleId: string, phoneId?: number, pressedOn = findCodeRequest(appleId)?.error.id): Promise<Apple2FARequiredError> {
    const to = phoneId ?? findCodeRequest(appleId)?.smsPhoneId;
    return this.turn(appleId, `another code for ${pressedOn} to ${to}`, async (isWanted) => {
      const request = findCodeRequest(appleId);
      if (!request || request.error.id !== pressedOn) throw this.insteadOf(pressedOn, request);
      const before = request.error.delivery;
      try {
        await sendAnotherCode(request, appleId, to, { guard: this.guard, isWanted });
        this.needEnterable(appleId);
        this.logs.info(LOG_CODES.APPLE_AUTH_2FA_SUBMITTED, `Asked Apple for a new code: ${appleId}`, { appleId, sentTo: request.error.delivery.sentTo });
        return request.error;
      } catch (error) {
        this.noteFailure(appleId, error, { isWanted });
        throw error;
      } finally {
        // Every other screen says where to look for the code, or why there is none.
        if (request.error.delivery !== before) this.notifyChange();
      }
    });
  }

  /** For a press on a request that has ended while it waited for its turn. Nothing goes out, and this says how it is now. */
  private insteadOf(pressedOn: string | undefined, now: CodeRequest | null): AppleAuthError {
    const before = pressedOn === undefined ? null : recallCodeRequest(pressedOn);
    // One that SideLink does not know any more, for example since it has started anew, is just over.
    if (now && (before || pressedOn === undefined)) {
      const code = before && before.password !== now.password ? 'APPLE_2FA_OTHER_SIGN_IN' : 'APPLE_2FA_ASKED_AGAIN';
      return new AppleAuthError(code, CODE_PROBLEMS[code]);
    }
    if (pressedOn === undefined || !this.stateOfCode(pressedOn).isSignedIn) return codeIsOver();
    return new AppleAuthError('APPLE_ALREADY_SIGNED_IN', 'Somebody has signed in to this Apple Account already, so you need no code');
  }

  /** The code this Apple ID waits for, whoever started that. Only for a job, which goes on when anybody has signed in. */
  getCodeRequest(appleId: string): Apple2FARequiredError | null {
    return this.openRequest(appleId)?.error ?? null;
  }

  /**
   * For every screen that shows an account or its job: the code that was asked for with its saved password. One that
   * belongs to another password works only where that was typed, and nobody else may ask Apple for a new one.
   */
  codeOfAccount(accountId: string): Apple2FARequiredError | null {
    const account = this.db.getAppleAccount(accountId);
    const password = account && this.savedPassword(account);
    return password ? this.openRequest(account.appleId, password)?.error ?? null : null;
  }

  /** The same, for somebody who opens it on the account. Then it is theirs as well, and not only the one of a job. */
  openCode(accountId: string): Apple2FARequiredError | null {
    const request = this.codeOfAccount(accountId);
    if (request) requestsOnScreen.add(request);
    return request;
  }

  /** What a screen hears after a refusal: whatever can be entered for the request it has, and never one that cannot work there. */
  codeAfterRefusal(appleId: string, refusal: AppError, requestId?: string): Apple2FARequiredError | null {
    if (refusal.code === 'APPLE_2FA_OTHER_SIGN_IN') return null;
    return requestId ? this.stateOfCode(requestId).request : this.getCodeRequest(appleId);
  }

  /**
   * For a screen that has this code: what somebody can enter there now, which is a newer one when Apple has asked that
   * sign-in again, and whether its account is signed in by now. It asks Apple for nothing.
   */
  stateOfCode(id: string): { appleId: string; request: Apple2FARequiredError | null; isSignedIn: boolean } {
    const asked = recallCodeRequest(id);
    if (!asked) return { appleId: '', request: null, isSignedIn: false };
    const open = this.openRequest(asked.address);
    const request = open?.password === asked.password ? open : null;
    return {
      appleId: request?.appleId ?? '',
      request: request?.error ?? null,
      isSignedIn: asked.hasSignedIn && this.allWithAddress(asked.address).some((account) => this.live(account).status === 'active'),
    };
  }

  /** No job waits for the code any more. It stays open while a person has it on a screen. */
  closeCodeRequest(accountId: string, request: Apple2FARequiredError): void {
    const account = this.db.getAppleAccount(accountId);
    if (!account || requestsOnScreen.has(request) || findCodeRequest(account.appleId)?.error !== request) return;
    closeCodeRequest(account.appleId, request);
    this.notifyChange();
  }

  /** Capital letters make no other account, but older versions could save one twice. Whatever Apple says counts for each row. */
  private allWithAddress(appleId: string): AppleAccount[] {
    return this.db.listAppleAccounts().filter((account) => appleIdKey(account.appleId) === appleIdKey(appleId));
  }

  /** Null when this computer cannot open it, because it was locked with another key. Then only its owner can help. */
  private savedPassword(account: AppleAccount): string | null {
    const opened = tryDecrypt(this.encryption, account.passwordEncrypted ?? '', { kind: 'apple-account', id: account.id, field: 'passwordEncrypted' });
    return opened.ok ? opened.value : null;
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
  async refreshAuth(accountId: string, { forceRefresh = false }: { forceRefresh?: boolean } = {}): Promise<AuthSession> {
    const account = this.get(accountId);
    if (!account) throw notInSideLink();
    if (account.lock != null) throw whyItWaits(account);
    // Check in-memory cache first — avoid unnecessary GSA round-trips
    const before = this.freshSession(accountId);
    if (before && !forceRefresh) return before;

    return this.turn(account.appleId, `session ${accountId} ${forceRefresh}`, async (isWanted) => {
      // Somebody else can have signed in while this waited for its turn.
      const now = this.freshSession(accountId);
      return now && now !== before ? now : this.renewSession(accountId, forceRefresh, isWanted);
    });
  }

  private freshSession(accountId: string): AuthSession | null {
    const cached = sessionCache.get(accountId);
    return cached && Date.now() - cached.cachedAt < SESSION_FRESHNESS_MS ? cached.session : null;
  }

  private async renewSession(accountId: string, forceRefresh: boolean, isWanted: () => boolean): Promise<AuthSession> {
    const account = this.get(accountId);
    if (!account) throw notInSideLink();
    const request = this.openRequest(account.appleId);
    if (request) throw request.error;
    if (account.status !== 'active') throw whyItWaits(account);

    const lastAuthAtMs = account.lastAuthAt ? new Date(account.lastAuthAt).getTime() : 0;
    const persistedSession = forceRefresh ? null : buildPersistedSession(account);
    if (persistedSession) {
      try {
        if (lastAuthAtMs <= 0 || Date.now() - lastAuthAtMs >= SESSION_FRESHNESS_MS) {
          const team = this.teamFor(account, await this.askForTeams(account.appleId, persistedSession, isWanted, watchIdentity()))!;
          // Somebody can have removed it while Apple answered.
          if (!this.db.getAppleAccount(accountId)) throw notInSideLink();
          saveFirst(() => this.db.updateAppleAccountTeam(accountId, { teamId: team.teamId, teamName: team.name ?? account.teamName, accountType: accountTypeOf(team) }));
        }
        sessionCache.set(accountId, { session: persistedSession, cachedAt: Date.now() });
        return persistedSession;
      } catch (error) {
        // Only a rejected session calls for another password sign-in. A network
        // failure must not make Apple send a new code.
        if (!isExpiredDeveloperSessionError(error)) {
          this.noteFailure(account.appleId, error, { isWanted });
          throw error;
        }
      }
    }

    const password = this.savedPassword(account);
    if (!password) {
      // Trying again changes nothing, so the account waits for its owner.
      sessionCache.delete(accountId);
      this.notes.stand(accountId, 'unauthenticated', 'APPLE_DECRYPT_FAILED');
      this.notifyChange();
      throw this.whyItWaits(accountId);
    }
    try {
      return await this.signInNow(account.appleId, password, { mayMakeIdentity: false, isByItself: true, isWanted });
    } catch (error) {
      this.noteFailure(account.appleId, error, { password, isSessionOver: true, isWanted });
      throw error;
    }
  }

  /**
   * Records what the owner has to do. Nothing signs in by itself until then, also
   * when Apple gave no answer: nobody knows what became of that sign-in.
   * `password` is the one that was sent, if one was.
   */
  private noteFailure(appleId: string, error: unknown, { password, isSessionOver = false, isWanted }: { password?: string; isSessionOver?: boolean; isWanted: () => boolean }): void {
    if (!(error instanceof AppleAuthError || error instanceof Apple2FARequiredError)) return;
    // Apple took the password and wanted a code, and that was over before anybody could enter it.
    const isAsking = error.code === 'APPLE_2FA_REQUIRED' || (error.code === 'APPLE_NO_SESSION' && password !== undefined);
    if (APPLE_WAS_NOT_ASKED.has(error.code) && !isAsking) return;
    // When there is another one by now, those who signed in with it go on.
    if (IDENTITY_IS_GONE.has(error.code) && !readMachineIdentity()?.takenAt) return this.everyoneWaits('APPLE_NO_IDENTITY', appleId);
    // It was about an account that is gone. One that somebody has added since is another one.
    if (!isWanted()) return;
    const request = findCodeRequest(appleId);
    // A locked account needs no code any more, and whoever waits for one hears that.
    if (request && error instanceof AccountLockedError) {
      closeCodeRequest(appleId, request.error);
      this.tellCodeFailed(appleId, error);
    }
    // While somebody can still enter a code, nothing has ended.
    if (isAsking || !this.openRequest(appleId)) {
      for (const account of this.allWithAddress(appleId)) {
        // A wrong password somebody just typed says nothing about another one that is saved.
        if (IS_ABOUT_THE_PASSWORD.has(error.code) && password !== this.savedPassword(account)) continue;
        if (IDENTITY_IS_GONE.has(error.code) && this.needsPassword(account)) continue;
        // Nor does a question for a code about a session that still works.
        if (isAsking && !isSessionOver && this.notes.standOf(account).status === 'active') continue;
        // Whatever was cached is what Apple just stopped accepting.
        sessionCache.delete(account.id);
        // A lock is asked for, and what is saved here would still say so after it.
        this.notes.stand(account.id, IS_ABOUT_THE_PASSWORD.has(error.code) ? 'session_expired' : 'unauthenticated', error instanceof AccountLockedError ? null : isAsking ? 'APPLE_2FA_REQUIRED' : error.code);
      }
    }
    this.notifyChange();
  }

  /**
   * Re-authenticate an existing account using stored credentials.
   * Called from the UI when an account is in requires_2fa / session_expired state.
   * Throws Apple2FARequiredError if 2FA is needed (caller should prompt the user).
   */
  async reauthenticate(accountId: string): Promise<AppleAccount> {
    const account = this.chosen(accountId);
    const { appleId } = account;
    const isDone = this.watchFor(appleId);
    this.logs.info(LOG_CODES.APPLE_AUTH_STARTED, `Signing in to Apple again: ${appleId}`, {
      accountId,
    });
    await this.signInByHand(appleId, this.savedPassword(account) ?? '', null, isDone, () => {
      const now = this.chosen(accountId);
      const password = this.savedPassword(now);
      // A lock has to end first.
      if (!password) throw now.lock == null ? cannotReadPassword() : whyItWaits(now);
      // Apple has already refused what is saved.
      if (whatAccountNeeds(now) === 'password') throw whyItWaits(now);
      return password;
    }).catch((error: unknown) => {
      // It shared the sign-in of somebody who typed the older password, after another one with a new password.
      if (!isDone()) throw error;
    });
    return this.chosen(accountId);
  }

  /** The very one that was asked for. Another one can have the same address in other capitals. */
  private chosen(accountId: string): AppleAccount {
    const account = this.get(accountId);
    if (!account) throw notInSideLink();
    return account;
  }

  /**
   * Get a Developer Services client for a specific account.
   * Reuses cached session when fresh, otherwise refreshes, which can sign in.
   */
  async getDevClient(accountId: string, options?: { forceRefresh?: boolean }): Promise<AppleDeveloperServicesClient> {
    const session = await this.refreshAuth(accountId, options);
    return this.clientFor(accountId, session);
  }

  /** What it asks stops when somebody has removed the account, or when the account uses another team by now. */
  private clientFor(accountId: string, session: AuthSession): AppleDeveloperServicesClient {
    return new AppleDeveloperServicesClient(session, (teamId) => {
      const account = this.db.getAppleAccount(accountId);
      if (!account) throw notInSideLink();
      if (teamId !== undefined && teamId !== account.teamId) throw new AppleAuthError('APPLE_TEAM_CHANGED', 'This Apple Account uses another Apple team by now, so SideLink stopped', 'Look at it again, then try once more.');
    });
  }

  /**
   * Does something at Apple for this account. Apple can end a session long before
   * its time. Then SideLink signs in again, at most once a day, and does it once more,
   * so `work` has to be safe to repeat. When Apple wants a code or refuses the password,
   * or it was not a day, the account says so at once. Never for what loads by itself, see `withSavedSession`.
   */
  async withDevClient<T>(accountId: string, work: (client: AppleDeveloperServicesClient) => Promise<T>, onSignedInAgain?: () => void): Promise<T> {
    const client = await this.getDevClient(accountId);
    const used = sessionCache.get(accountId)?.session;
    try {
      return await work(client);
    } catch (error) {
      if (!isExpiredDeveloperSessionError(error)) throw error;
      // Something else may have signed in again in the meantime. Once is enough.
      const current = sessionCache.get(accountId)?.session;
      const again = await this.getDevClient(accountId, { forceRefresh: current === undefined || current === used });
      onSignedInAgain?.();
      return work(again);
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
    return work(this.clientFor(accountId, session)).catch(error => { throw isExpiredDeveloperSessionError(error) ? notSignedIn() : error; });
  }

  // ─── Internals ─────────────────────────────────────────────────

  /** The team its apps were installed with, in whatever order Apple lists them. Another one could not renew them. */
  private teamFor(account: AppleAccount | undefined, teams: AppleTeam[]): AppleTeam | undefined {
    const ofApps = this.db.listInstalledApps().filter((app) => app.accountId === account?.id).map((app) => savedRecipeOf(app)?.teamId);
    const rank = ({ teamId }: AppleTeam) => (ofApps.includes(teamId) ? 2 : 0) + (teamId === account?.teamId ? 1 : 0);
    return [...teams].sort((a, b) => rank(b) - rank(a))[0];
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
