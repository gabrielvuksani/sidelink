import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Database, SCHEMA_VERSION } from '../src/server/state/database';
import { AuthService, recoverDashboardAdmin } from '../src/server/services/auth-service';
import { LogService } from '../src/server/services/log-service';
import { createEncryptionProvider } from './support/encryption';
import { parseRecoveryArguments, recoverDashboardFile } from '../src/server/recover-dashboard';
import { holdDataFolder, RunsAlreadyError } from '../src/server/utils/only-one';

let directory: string;
let db: Database;
let auth: AuthService;
let dbPath: string;
const originalPassword = 'Old owner password!';
const newPassword = 'New owner passphrase!';

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-owner-recovery-'));
  dbPath = path.join(directory, 'sidelink.sqlite');
  db = new Database(dbPath, createEncryptionProvider('isolated-recovery-test-secret'));
  auth = new AuthService(db, new LogService(db));
});

afterEach(() => {
  vi.restoreAllMocks();
  db.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

function authSnapshot() {
  return {
    users: db.prepare('SELECT * FROM users ORDER BY id').all(),
    sessions: db.prepare('SELECT * FROM sessions ORDER BY token').all(),
    attempts: db.prepare('SELECT * FROM auth_attempts ORDER BY id').all(),
  };
}

function recordFailure(username: string) {
  db.prepare('INSERT INTO auth_attempts (username, success, attempted_at) VALUES (?, 0, ?)')
    .run(username, new Date().toISOString());
}

describe('local dashboard owner recovery', () => {
  it('preserves identity and encrypted app data, clears only the selected admin sessions and lockout', async () => {
    const ownerSession = await auth.setupAdmin('owner', originalPassword);
    const otherHash = await auth.hashPassword('Other password!');
    db.prepare('INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('other-id', 'other', otherHash, 'admin', new Date().toISOString());
    const otherSession = await auth.login('other', 'Other password!');
    for (let i = 0; i < 5; i++) recordFailure('owner');
    recordFailure('other');
    const ownerBefore = db.prepare("SELECT * FROM users WHERE username = 'owner'").get();
    const accountId = db.upsertAppleAccount({
      appleId: 'owner@example.invalid', teamId: 'TEAM', teamName: 'Test team', accountType: 'free',
      passwordEncrypted: 'encrypted-password-must-not-change', cookiesJson: 'encrypted-cookies-must-not-change', status: 'authenticated',
    });
    db.prepare(`INSERT INTO ipas (id, filename, original_name, file_path, file_size,
      bundle_id, bundle_name, bundle_version, bundle_short_version, min_os_version, uploaded_at)
      VALUES ('test-ipa', 'test.ipa', 'test.ipa', '/isolated/test.ipa', 1, 'test.app', 'Test', '1', '1', '17', '2026-09-22')`).run();
    db.upsertInstalledApp({
      accountId, deviceUdid: 'test-device', ipaId: 'test-ipa', status: 'active', bundleId: 'test.app',
      originalBundleId: 'test.app', appName: 'Test app', appVersion: '1', profileId: 'test-profile',
      certificateId: 'test-cert', signedIpaPath: '/isolated/test.ipa',
      expiresAt: '2026-10-01T00:00:00.000Z', installedAt: '2026-09-22T00:00:00.000Z',
    });
    db.setSetting('owner-preference', 'preserve-me');
    const tableNames = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT IN ('users', 'sessions', 'auth_attempts') ORDER BY name")
      .all().map((row: { name: string }) => row.name);
    const snapshot = () => tableNames.map((name: string) => db.prepare(`SELECT * FROM "${name}"`).all());
    const before = snapshot();

    await recoverDashboardFile(dbPath, 'owner', newPassword);

    expect(snapshot()).toEqual(before);
    expect(db.prepare("SELECT * FROM users WHERE username = 'owner'").get()).toEqual({
      ...ownerBefore, password_hash: expect.any(String),
    });
    expect(auth.validateSession(ownerSession.token)).toBeNull();
    expect(auth.validateSession(otherSession.token)).not.toBeNull();
    expect(db.prepare('SELECT username FROM auth_attempts').all()).toEqual([{ username: 'other' }]);
    expect(fs.readdirSync(directory).some(name => name.includes('master-key'))).toBe(false);
    await expect(auth.login('owner', originalPassword)).rejects.toThrow('The username or the password is wrong');
    await expect(auth.login('owner', newPassword)).resolves.toMatchObject({ userId: ownerSession.userId });
  });

  it('rolls back the password and session changes if clearing lockout fails', async () => {
    await auth.setupAdmin('owner', originalPassword);
    recordFailure('owner');
    db.prepare("CREATE TRIGGER fail_recovery BEFORE DELETE ON auth_attempts BEGIN SELECT RAISE(ABORT, 'test failure'); END").run();
    const before = authSnapshot();
    await expect(recoverDashboardFile(dbPath, 'owner', newPassword)).rejects.toThrow('test failure');
    expect(authSnapshot()).toEqual(before);
  });

  it.each(['missing', 'non-admin'])('refuses to create or elevate account %s', async (username) => {
    await auth.setupAdmin('owner', originalPassword);
    db.prepare('INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('reader-id', 'non-admin', 'unused', 'viewer', new Date().toISOString());
    const before = authSnapshot();
    await expect(recoverDashboardFile(dbPath, username, newPassword)).rejects.toThrow('There is no SideLink login with that username');
    expect(authSnapshot()).toEqual(before);
  });

  it.each(['short', ' bad password!', 'bad password! ', 'bad\0password!', 'bad\npassword!', 'a'.repeat(129)])(
    'rejects passwords that are weak or cannot round-trip through login (%#)', async (password) => {
      await auth.setupAdmin('owner', originalPassword);
      const before = authSnapshot();
      await expect(recoverDashboardFile(dbPath, 'owner', password)).rejects.toThrow('The password');
      expect(authSnapshot()).toEqual(before);
    },
  );

  it('never creates a database or changes an unsupported future schema', async () => {
    const missing = path.join(directory, 'wrong.sqlite');
    await expect(recoverDashboardFile(missing, 'owner', newPassword)).rejects.toThrow('There is no database at this path');
    expect(fs.existsSync(missing)).toBe(false);
    await auth.setupAdmin('owner', originalPassword);
    db.setSetting('schema_version', String(SCHEMA_VERSION + 1));
    const before = authSnapshot();
    await expect(recoverDashboardFile(dbPath, 'owner', newPassword)).rejects.toThrow('This database is from another version of SideLink');
    expect(authSnapshot()).toEqual(before);
    expect(db.getSetting('schema_version')).toBe(String(SCHEMA_VERSION + 1));
  });

  it('rejects a stale old-password login that was verifying during recovery', async () => {
    await auth.setupAdmin('owner', originalPassword);
    let finishVerification!: (valid: boolean) => void;
    const verifying = new Promise<boolean>(resolve => { finishVerification = resolve; });
    vi.spyOn(auth, 'verifyPassword').mockReturnValueOnce(verifying);
    const login = auth.login('owner', originalPassword);
    const assertion = expect(login).rejects.toThrow('The password was changed');
    await recoverDashboardAdmin(db, 'owner', newPassword);
    finishVerification(true);
    await assertion;
    expect(db.prepare('SELECT * FROM sessions').all()).toEqual([]);
  });

  it('does not allow an in-flight password change to overwrite recovered credentials', async () => {
    const session = await auth.setupAdmin('owner', originalPassword);
    let finishHash!: (hash: string) => void;
    const pendingHash = new Promise<string>(resolve => { finishHash = resolve; });
    const staleHash = await auth.hashPassword('Stale replacement!');
    const hashSpy = vi.spyOn(auth, 'hashPassword').mockReturnValueOnce(pendingHash);
    const changing = auth.changePassword(session.userId, originalPassword, 'Stale replacement!');
    const assertion = expect(changing).rejects.toThrow('The password was changed');
    await vi.waitFor(() => expect(hashSpy).toHaveBeenCalled());
    await recoverDashboardAdmin(db, 'owner', newPassword);
    finishHash(staleHash);
    await assertion;
    await expect(auth.login('owner', newPassword)).resolves.toBeTruthy();
  });

  it('waits for nobody: it changes nothing while a removal or a start has the folder, and nobody starts meanwhile', async () => {
    await auth.setupAdmin('owner', originalPassword);
    fs.chmodSync(directory, 0o755);
    const before = authSnapshot();
    const other = holdDataFolder(directory, null);
    await expect(recoverDashboardFile(dbPath, 'owner', newPassword)).rejects.toThrow(RunsAlreadyError);
    expect(authSnapshot()).toEqual(before);
    other.release();

    const change = recoverDashboardFile(dbPath, 'owner', newPassword);
    expect(() => holdDataFolder(directory, { version: '0.9.0', startedBy: 'desktop' })).toThrow('such as a removal or a new password');
    await change;
    await expect(recoverDashboardFile(dbPath, 'nobody', newPassword)).rejects.toThrow('no SideLink login');
    // It lets go again, also when it did not work, and the folder is as open as before.
    holdDataFolder(directory, { version: '0.9.0', startedBy: 'desktop' }).release();
    if (process.platform !== 'win32') expect(fs.statSync(directory).mode & 0o777).toBe(0o755);
  });

  it('treats malformed stored hashes as invalid credentials without throwing a crypto length error', async () => {
    expect(await auth.verifyPassword(newPassword, 'salt:wrong-length')).toBe(false);
  });

  it('accepts one password through an explicit stdin pipe without printing it', async () => {
    await auth.setupAdmin('owner', originalPassword);
    const result = spawnSync(process.execPath, ['--import', 'tsx', 'src/server/recover-dashboard.ts',
      '--db', dbPath, '--username', 'owner', '--password-stdin'], {
      cwd: process.cwd(), input: `${newPassword}\n`, encoding: 'utf8',
    });
    expect(result.status).toBe(0);
    expect(`${result.stdout}${result.stderr}`).not.toContain(newPassword);
    await expect(auth.login('owner', newPassword)).resolves.toBeTruthy();
  });

  it('rejects password arguments and requires an explicit absolute database path', () => {
    expect(() => parseRecoveryArguments(['--db', 'relative.sqlite', '--username', 'owner'])).toThrow('full path');
    expect(() => parseRecoveryArguments(['--db', dbPath, '--username', 'owner', '--password', newPassword])).toThrow('Never put a password in the command');
    expect(parseRecoveryArguments(['--db', dbPath, '--username', 'owner'])).toEqual({ dbPath, username: 'owner', passwordStdin: false });
    // What npx sidelink sends, also for a name that begins like an option.
    for (const username of ['owner', '--owner', '-o', '--password-stdin']) expect(parseRecoveryArguments([`--db=${dbPath}`, `--username=${username}`])).toEqual({ dbPath, username, passwordStdin: false });
    for (const words of [['--username'], ['--username', '--owner'], ['--username', 'owner', '--username', 'other'], ['owner']]) {
      const told = () => parseRecoveryArguments(['--db', dbPath, ...words]);
      expect(told).toThrow('SideLink does not know these options');
      expect(told).not.toThrow(newPassword);
    }
  });

  it('touches nothing beside a file that is not the database of SideLink', async () => {
    for (const [name, content] of [['sidelink.sqlite', 'a letter'], ['notes.sqlite', fs.readFileSync(dbPath)]] as const) {
      const folder = fs.mkdtempSync(path.join(directory, 'mine '));
      for (const mine of ['running.json', 'running.stop']) fs.writeFileSync(path.join(folder, mine), 'a letter');
      fs.writeFileSync(path.join(folder, name), content);
      await expect(recoverDashboardFile(path.join(folder, name), 'owner', newPassword)).rejects.toThrow('This is not the database of a SideLink data folder. Nothing was changed');
      expect(fs.readdirSync(folder).sort()).toEqual([name, 'running.json', 'running.stop'].sort());
    }
  });
});
