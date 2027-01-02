// The saved Apple session is encrypted, and the data folder is private to the user.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAppContext } from '../src/server/context';
import { Database, DatabaseQuarantinedError } from '../src/server/state/database';
import { createEncryptionProvider } from './support/encryption';
import { saveSession } from './support/sign-ins';

// Without an identity at Apple, SideLink forgets every session when it starts. tests/apple-account-safety.test.ts has that.
vi.mock('../src/server/apple/machine-identity', () => ({ readMachineIdentity: () => ({ takenAt: 'then' }) }));

const { makeFolder } = require('../npx/lib/folder.js');

const TOKEN = 'MADE-UP-SESSION-TOKEN';
const SESSION_ID = 'MADE-UP-SESSION-ID';
const encryptionSecret = 'a made-up secret for this test';
const account = {
  appleId: 'owner@example.com', teamId: 'TEAM', teamName: 'Team', accountType: 'free', status: 'active',
  passwordEncrypted: 'encrypted', cookiesJson: JSON.stringify([`myacinfo=${TOKEN}`]), sessionId: SESSION_ID,
};

let dataDir: string;
let dbPath: string;

beforeEach(() => {
  dataDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-session-')), 'data');
  dbPath = path.join(dataDir, 'sidelink.sqlite');
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(path.dirname(dataDir), { recursive: true, force: true });
});

const open = async () => createAppContext({ dataDir, encryption: createEncryptionProvider(encryptionSecret), allowPhysicalDeviceIO: false });
const mode = (file: string) => fs.statSync(file).mode & 0o777;

/** Every byte of the database and its side files, as another program would read them. */
function storedBytes(): string {
  return fs.readdirSync(dataDir, { withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => fs.readFileSync(path.join(dataDir, entry.name), 'latin1')).join('');
}

/** Rows as the public version wrote them: plain text, and some already moved to freed pages. */
function writeOldSessions(): string {
  const plain = { encrypt: (value: string) => value, decrypt: (value: string) => value };
  const db = new Database(dbPath, plain);
  const id = db.upsertAppleAccount(account);
  for (let i = 0; i < 50; i++) {
    db.upsertAppleAccount({ ...account, appleId: `old${i}@example.com`, cookiesJson: JSON.stringify([`myacinfo=${TOKEN}${'x'.repeat(2000)}`]) });
  }
  for (const other of db.listAppleAccounts()) if (other.id !== id) db.deleteAppleAccount(other.id);
  db.close();
  fs.chmodSync(dataDir, 0o755);
  fs.chmodSync(dbPath, 0o644);
  return id;
}

describe('saved Apple session', () => {
  it('is never readable in the database files', async () => {
    const ctx = await open();
    const id = ctx.db.upsertAppleAccount(account);
    saveSession(ctx.db, id, { cookiesJson: account.cookiesJson, sessionId: SESSION_ID });
    expect(storedBytes().includes('MADE-UP')).toBe(false);
    expect(ctx.appleAccounts.get(id)).toMatchObject({ cookiesJson: account.cookiesJson, sessionId: SESSION_ID });
    ctx.shutdown();
    expect(storedBytes().includes('MADE-UP')).toBe(false);
  });

  it('is converted once from the public version, and the old text is gone from every file', async () => {
    const id = writeOldSessions();
    expect(storedBytes().includes(TOKEN)).toBe(true);
    for (let start = 0; start < 2; start++) {
      const ctx = await open();
      expect(ctx.appleAccounts.get(id)).toMatchObject({ cookiesJson: account.cookiesJson, sessionId: SESSION_ID, status: 'active' });
      expect(storedBytes().includes('MADE-UP')).toBe(false);
      ctx.shutdown();
    }
  });

  it('is kept as it was when the conversion is interrupted, then converted at the next start', async () => {
    const id = writeOldSessions();
    const broken = { encrypt: () => { throw new Error('made-up failure'); }, decrypt: (value: string) => value };
    const db = new Database(dbPath, broken);
    expect(() => db.encryptSavedSessions()).toThrow('made-up failure');
    db.close();
    const ctx = await open();
    expect(ctx.appleAccounts.get(id)).toMatchObject({ cookiesJson: account.cookiesJson, sessionId: SESSION_ID });
    ctx.shutdown();
  });

  it('is left alone when the database is opened with another key', async () => {
    const id = writeOldSessions();
    new Database(dbPath, createEncryptionProvider('another key')).close();
    const ctx = await open();
    expect(ctx.appleAccounts.get(id)?.cookiesJson).toBe(account.cookiesJson);
    ctx.shutdown();
  });

  it('counts as missing when it cannot be read, so the person signs in again', async () => {
    const id = writeOldSessions();
    (await open()).shutdown();
    const db = new Database(dbPath, createEncryptionProvider('another key'));
    expect(db.getAppleAccount(id)).toMatchObject({ appleId: account.appleId, cookiesJson: undefined, sessionId: undefined });
    db.close();
  });
});

describe.skipIf(process.platform === 'win32')('data folder', () => {
  it('is private to the user, also when an older version made it', async () => {
    writeOldSessions();
    const uploads = path.join(dataDir, 'uploads');
    fs.mkdirSync(uploads, { mode: 0o755 });
    const ctx = await open();
    ctx.db.setSetting('touch', '1');
    expect(mode(dataDir)).toBe(0o700);
    expect(mode(uploads)).toBe(0o700);
    for (const file of fs.readdirSync(dataDir).filter(name => name.startsWith('sidelink.sqlite'))) {
      expect([file, mode(path.join(dataDir, file))]).toEqual([file, 0o600]);
    }
    ctx.shutdown();
  });

  it('leaves a folder for app files that somebody chose as open as it was, also behind a link, and closes one that it makes', async () => {
    const parent = path.dirname(dataDir);
    const [shared, linked, fresh] = ['shared é 你', 'on another disk', 'new one'].map((name) => path.join(parent, name));
    for (const folder of [shared, linked]) {
      fs.mkdirSync(folder);
      fs.chmodSync(folder, 0o755);
      fs.writeFileSync(path.join(folder, 'family.jpg'), 'a photo');
    }
    fs.mkdirSync(dataDir, { recursive: true });
    writeOldSessions();
    fs.symlinkSync(linked, path.join(dataDir, 'uploads'));
    for (const [setting, place, folder, rights] of [[shared, shared, shared, 0o755], [fresh, fresh, fresh, 0o700], [undefined, path.join(dataDir, 'uploads'), linked, 0o755]] as const) {
      vi.stubEnv('SIDELINK_UPLOAD_DIR', setting);
      const ctx = await open();
      expect(ctx.uploadDir).toBe(place);
      ctx.shutdown();
      expect(mode(folder), setting).toBe(rights);
      expect(fs.readdirSync(folder)).toEqual(folder === fresh ? [] : ['family.jpg']);
    }
    vi.unstubAllEnvs();
  });

  it('is private from the first moment', async () => {
    const ctx = await open();
    expect([mode(dataDir), mode(dbPath)]).toEqual([0o700, 0o600]);
    ctx.shutdown();
  });

  it('has deleted half an upload of the last time before it goes on, and not at some later moment', async () => {
    (await open()).shutdown();
    const half = path.join(dataDir, 'uploads', 'unfinished', 'import-01234567-89ab-4cde-8f01-23456789abcd.ipa');
    makeFolder(path.dirname(half));
    fs.writeFileSync(half, 'half an app');
    const later = vi.spyOn(fs.promises, 'rm');
    const ctx = await open();
    expect([fs.existsSync(half), later.mock.calls]).toEqual([false, []]);
    ctx.shutdown();
  });

  it('keeps a damaged database private when it is set aside', () => {
    fs.mkdirSync(dataDir);
    fs.writeFileSync(dbPath, 'damaged, CREATE TABLE apple_accounts (', { mode: 0o644 });
    expect(() => new Database(dbPath, createEncryptionProvider(encryptionSecret))).toThrow(DatabaseQuarantinedError);
    const backups = path.join(dataDir, 'corrupt-backups');
    expect(mode(backups)).toBe(0o700);
    for (const file of fs.readdirSync(backups)) expect(mode(path.join(backups, file))).toBe(0o600);
  });
});
