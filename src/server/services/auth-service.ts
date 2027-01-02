// ─── Auth Service ────────────────────────────────────────────────────
// Local dashboard authentication: admin password, sessions, lockout.
// This is NOT Apple auth — see apple-account-service.ts for that.

import { randomBytes, randomInt, scrypt, timingSafeEqual, createHash } from 'node:crypto';
import { promisify } from 'node:util';
import type { Database } from '../state/database';
import type { LogService } from './log-service';
import { AuthError, LockoutError } from '../utils/errors';
import { LOG_CODES } from '../../shared/constants';
import type { UserSession } from '../../shared/types';

const scryptAsync = promisify(scrypt);
const LOCKOUT_THRESHOLD = 5;
const LOCKOUT_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const LOCKOUT_DURATION_MS = 15 * 60 * 1000;
// Without the ones people mix up: 0 and O, 1, I and L.
const SETUP_CODE_LETTERS = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

async function hashDashboardPassword(password: string): Promise<string> {
  const salt = randomBytes(16).toString('hex');
  const derived = (await scryptAsync(password, salt, 64)) as Buffer;
  return `${salt}:${derived.toString('hex')}`;
}

export function validateDashboardRecoveryInput(username: unknown, password: unknown): { username: string; newPassword: string } {
  if (typeof username !== 'string' || !username.trim() || username !== username.trim() || username.length > 64 || /[\x00-\x1f\x7f]/.test(username)) {
    throw new AuthError('Enter the username of your SideLink login', 400);
  }
  if (typeof password !== 'string' || password.length < 8 || password.length > 128) {
    throw new AuthError('The password needs 8 to 128 characters', 400);
  }
  // Login currently trims input. Reject passwords it could not reproduce,
  // rather than silently changing the password the owner chose.
  if (password !== password.trim() || /[\x00-\x1f\x7f]/.test(password)) {
    throw new AuthError('The password cannot begin or end with a space, or contain control characters', 400);
  }
  return { username, newPassword: password };
}

/** Local owner action only. Never expose this through an HTTP route. */
export async function recoverDashboardAdmin(
  db: Pick<Database, 'prepare' | 'runInTransaction'>,
  username: string,
  newPassword: string,
): Promise<void> {
  validateDashboardRecoveryInput(username, newPassword);
  const hash = await hashDashboardPassword(newPassword);
  db.runInTransaction(() => {
    const user = db.prepare<[string], { id: string }>(
      "SELECT id FROM users WHERE username = ? AND role = 'admin'",
    ).get(username);
    if (!user) throw new AuthError('There is no SideLink login with that username', 404);

    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, user.id);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
    db.prepare('DELETE FROM auth_attempts WHERE username = ?').run(username);
  });
}

export class AuthService {
  private setupCode: string | null = null;
  private showSetupCode: ((code: string) => void) | null = null;
  private sessionListeners = new Set<() => void>();

  constructor(
    private db: Database,
    private logs: LogService,
  ) {
    this.migrateAuthOnVersionChange();
  }

  /**
   * On startup, compare the stored setup version against the running app version.
   * Version metadata is advisory migration state only. Credentials and sessions
   * are user data, so upgrades or missing package metadata must never erase them.
   */
  private migrateAuthOnVersionChange(): void {
    const currentVersion = this.getAppMajorMinor();
    if (!currentVersion) return;

    const storedVersion = this.db.getSetting('auth_setup_version');
    if (storedVersion === currentVersion) return;

    this.db.setSetting('auth_setup_version', currentVersion);
    if (storedVersion) {
      this.logs.info(
        LOG_CODES.ADMIN_LOGIN,
        `SideLink was updated from ${storedVersion} to ${currentVersion}. Your login stays the same`,
      );
    }
  }

  private getAppMajorMinor(): string | null {
    // Prefer SIDELINK_APP_VERSION (Electron writes it before startup) and fall
    // back to npm_package_version for tests / `npm run` paths. We intentionally
    // avoid require('package.json') because webpack/esbuild bundling strips it
    // from packaged builds, which caused silent auth migrations to skip in
    // prior releases.
    const envVersion = process.env.SIDELINK_APP_VERSION ?? process.env.npm_package_version;
    if (!envVersion) return null;
    const parts = envVersion.split('.');
    if (parts.length < 2) return null;
    return `${parts[0]}.${parts[1]}`;
  }

  // ─── Password Management ────────────────────────────────────────

  /**
   * Hash a password using scrypt with a random salt.
   */
  async hashPassword(password: string): Promise<string> {
    return hashDashboardPassword(password);
  }

  /**
   * Verify a password against a stored hash.
   */
  async verifyPassword(password: string, storedHash: string): Promise<boolean> {
    if (!/^[a-f0-9]{32}:[a-f0-9]{128}$/.test(storedHash)) return false;
    const [salt, hash] = storedHash.split(':');
    const derived = (await scryptAsync(password, salt, 64)) as Buffer;
    const expected = Buffer.from(hash, 'hex');
    return timingSafeEqual(derived, expected);
  }

  // ─── Admin Bootstrap ────────────────────────────────────────────

  /**
   * Check if setup is complete (admin user exists).
   */
  isSetupComplete(): boolean {
    const row = this.db.prepare<[], { count: number }>(
      'SELECT COUNT(*) as count FROM users WHERE role = ?',
    ).get('admin');
    return (row?.count ?? 0) > 0;
  }

  /**
   * For a computer without a screen. As long as there is no login, `show` gets
   * a code that lets someone on another computer make it.
   */
  offerSetupCode(show: (code: string) => void): void {
    this.showSetupCode = show;
    this.renewSetupCode();
  }

  private renewSetupCode(): void {
    this.setupCode = null;
    if (!this.showSetupCode || this.isSetupComplete()) return;
    const letters = Array.from({ length: 8 }, () => SETUP_CODE_LETTERS[randomInt(SETUP_CODE_LETTERS.length)]).join('');
    this.setupCode = letters;
    this.showSetupCode(`${letters.slice(0, 4)}-${letters.slice(4)}`);
  }

  /** Who can make the first login besides someone at this computer. */
  get takesSetupCode(): boolean {
    return this.setupCode !== null;
  }

  checkSetupCode(typed: string): boolean {
    const code = Buffer.from(typed.toUpperCase().replace(/[^A-Z0-9]/g, ''));
    const expected = Buffer.from(this.setupCode ?? '');
    return expected.length > 0 && code.length === expected.length && timingSafeEqual(code, expected);
  }

  /**
   * Create the initial admin user. Only works if no admin exists.
   */
  async setupAdmin(username: string, password: string): Promise<UserSession> {
    if (password.length < 8) {
      throw new AuthError('The password needs at least 8 characters', 400);
    }
    const hash = await this.hashPassword(password);
    const userId = randomBytes(8).toString('hex');

    // Wrap the check-then-insert in a transaction so concurrent setupAdmin
    // requests from duplicate setup-wizard tabs produce a deterministic 409
    // instead of one request succeeding and the other crashing on the users-
    // username unique index with a raw SqliteError.
    try {
      this.db.runInTransaction(() => {
        const existing = this.db.prepare<[], { count: number }>(
          'SELECT COUNT(*) as count FROM users WHERE role = ?',
        ).get('admin');
        if ((existing?.count ?? 0) > 0) {
          throw new AuthError('There is already a SideLink login. Sign in with it', 409);
        }
        this.db.prepare(
          'INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)',
        ).run(userId, username, hash, 'admin', new Date().toISOString());
      });
    } catch (err) {
      if (err instanceof AuthError) throw err;
      const message = err instanceof Error ? err.message : String(err);
      if (/UNIQUE constraint failed/i.test(message)) {
        throw new AuthError('There is already a SideLink login. Sign in with it', 409);
      }
      throw err;
    }

    this.renewSetupCode();
    this.logs.info(LOG_CODES.ADMIN_LOGIN, 'SideLink login created', { username });
    return this.createSession(userId);
  }

  /** Tells open pages to check whether their session is still there. */
  onSessionsEnded(listener: () => void): () => void {
    this.sessionListeners.add(listener);
    return () => { this.sessionListeners.delete(listener); };
  }

  private sessionsEnded(): void {
    for (const listener of [...this.sessionListeners]) listener();
  }

  // ─── Login / Logout ─────────────────────────────────────────────

  /**
   * Login with username and password.
   */
  async login(username: string, password: string, ip?: string): Promise<UserSession> {
    // Prune stale auth attempts to keep the table bounded
    this.pruneStaleAttempts();

    // Check lockout first
    this.checkLockout(username);

    const user = this.db.prepare<[string], { id: string; password_hash: string }>(
      'SELECT id, password_hash FROM users WHERE username = ?',
    ).get(username);

    if (!user || !(await this.verifyPassword(password, user.password_hash))) {
      this.recordFailedAttempt(username, ip);
      throw new AuthError('The username or the password is wrong');
    }

    // Password verification is asynchronous. Recheck under the same write
    // transaction as session creation so recovery cannot leave a newly created
    // session authenticated with the old password.
    const session = this.db.runInTransaction(() => {
      const current = this.db.prepare<[string], { password_hash: string }>(
        'SELECT password_hash FROM users WHERE id = ?',
      ).get(user.id);
      if (current?.password_hash !== user.password_hash) {
        throw new AuthError('The password was changed. Sign in again');
      }
      this.clearFailedAttempts(username);
      return this.createSession(user.id);
    });
    this.logs.info(LOG_CODES.ADMIN_LOGIN, `Signed in: ${username}`, { username, ip });
    // One login more than allowed ends the oldest.
    this.sessionsEnded();
    return session;
  }

  /**
   * Logout / destroy a session.
   */
  logout(token: string): void {
    const tokenHash = this.hashToken(token);
    this.db.prepare('DELETE FROM sessions WHERE token = ?').run(tokenHash);
    this.sessionsEnded();
  }

  /**
   * Wipe all users and sessions to re-trigger the setup wizard.
   */
  resetAllUsers(): void {
    this.db.prepare('DELETE FROM sessions').run();
    this.db.prepare('DELETE FROM auth_attempts').run();
    this.db.prepare('DELETE FROM users').run();
    this.sessionsEnded();
    this.renewSetupCode();
    this.logs.info(LOG_CODES.ADMIN_LOGIN, 'All logins deleted. SideLink starts with the first setup again');
  }

  // ─── Session Validation ─────────────────────────────────────────

  /**
   * Validate a session token and return the session if valid.
   */
  validateSession(token: string): UserSession | null {
    const tokenHash = this.hashToken(token);
    const row = this.db.prepare<[string], {
      token: string; user_id: string; expires_at: string; created_at: string;
    }>(
      'SELECT token, user_id AS user_id, expires_at, created_at FROM sessions WHERE token = ?',
    ).get(tokenHash);

    if (!row) return null;

    const expiresAt = new Date(row.expires_at);
    if (expiresAt < new Date()) {
      // Expired — clean it up
      this.db.prepare('DELETE FROM sessions WHERE token = ?').run(tokenHash);
      return null;
    }

    return {
      token,  // Return the raw token the caller provided (for cookie consistency)
      userId: row.user_id,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
    };
  }

  /**
   * Periodic cleanup of expired sessions.
   */
  cleanExpiredSessions(): number {
    const result = this.db.prepare(
      'DELETE FROM sessions WHERE expires_at < ?',
    ).run(new Date().toISOString());
    return result.changes;
  }

  // ─── Password Change ───────────────────────────────────────────

  /**
   * Change password for a user.
   */
  async changePassword(userId: string, currentPassword: string, newPassword: string): Promise<void> {
    const user = this.db.prepare<[string], { password_hash: string }>(
      'SELECT password_hash FROM users WHERE id = ?',
    ).get(userId);

    if (!user) throw new AuthError('This login no longer exists');
    if (!(await this.verifyPassword(currentPassword, user.password_hash))) {
      throw new AuthError('The current password is wrong');
    }
    if (newPassword.length < 8) {
      throw new AuthError('The new password needs at least 8 characters');
    }

    const hash = await this.hashPassword(newPassword);
    this.db.runInTransaction(() => {
      const result = this.db.prepare(
        'UPDATE users SET password_hash = ? WHERE id = ? AND password_hash = ?',
      ).run(hash, userId, user.password_hash);
      if (result.changes !== 1) throw new AuthError('The password was changed. Sign in again');
      this.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
    });
    this.sessionsEnded();
    this.logs.info(LOG_CODES.ADMIN_LOGIN, 'Password changed', { userId });
  }

  // ─── Lockout Logic ──────────────────────────────────────────────

  private checkLockout(username: string): void {
    const cutoff = new Date(Date.now() - LOCKOUT_WINDOW_MS).toISOString();
    const row = this.db.prepare<[string, string], { count: number }>(
      'SELECT COUNT(*) as count FROM auth_attempts WHERE username = ? AND attempted_at > ? AND success = 0',
    ).get(username, cutoff);

    if ((row?.count ?? 0) >= LOCKOUT_THRESHOLD) {
      // Find the most recent failure to compute lockout end
      const last = this.db.prepare<[string], { attempted_at: string }>(
        'SELECT attempted_at FROM auth_attempts WHERE username = ? AND success = 0 ORDER BY attempted_at DESC LIMIT 1',
      ).get(username);

      if (last) {
        const lockoutEnd = new Date(new Date(last.attempted_at).getTime() + LOCKOUT_DURATION_MS);
        if (lockoutEnd > new Date()) {
          this.logs.warn(LOG_CODES.ADMIN_LOCKOUT, `Login locked: ${username}`, { username });
          const minutesRemaining = Math.ceil((lockoutEnd.getTime() - Date.now()) / 60_000);
          throw new LockoutError(minutesRemaining);
        }
      }
    }
  }

  private recordFailedAttempt(username: string, ip?: string): void {
    this.db.prepare(
      'INSERT INTO auth_attempts (username, ip, success, attempted_at) VALUES (?, ?, 0, ?)',
    ).run(username, ip ?? null, new Date().toISOString());
  }

  private clearFailedAttempts(username: string): void {
    this.db.prepare('DELETE FROM auth_attempts WHERE username = ?').run(username);
  }

  /** Delete auth_attempts older than the lockout window to keep the table bounded. */
  private pruneStaleAttempts(): void {
    const cutoff = new Date(Date.now() - LOCKOUT_WINDOW_MS).toISOString();
    this.db.prepare('DELETE FROM auth_attempts WHERE attempted_at <= ?').run(cutoff);
  }

  // ─── Session Helpers ────────────────────────────────────────────

  /** Hash a token with SHA-256 for storage (never store raw tokens). */
  private hashToken(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }

  private createSession(userId: string): UserSession {
    const token = randomBytes(32).toString('hex');
    const tokenHash = this.hashToken(token);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + SESSION_TTL_MS);

    // Prune excess sessions for this user (max 5 active)
    const existing = this.db.prepare<[string], { token: string }>(
      'SELECT token FROM sessions WHERE user_id = ? ORDER BY created_at DESC',
    ).all(userId);
    if (existing.length >= 5) {
      const toPrune = existing.slice(4);
      for (const s of toPrune) {
        this.db.prepare('DELETE FROM sessions WHERE token = ?').run(s.token);
      }
    }

    this.db.prepare(
      'INSERT INTO sessions (token, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)',
    ).run(tokenHash, userId, expiresAt.toISOString(), now.toISOString());

    return {
      token,  // Return raw token to client
      userId,
      expiresAt: expiresAt.toISOString(),
      createdAt: now.toISOString(),
    };
  }
}
