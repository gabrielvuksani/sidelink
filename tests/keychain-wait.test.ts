// The keychain that does not answer. A stand-in is passed in, so the real one is never opened.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Database } from '../src/server/state/database';
import { readLockedValues } from '../src/server/state/locked-values';
import { canLink } from './support/can-link';
import { createEncryptionProvider } from './support/encryption';
import { firstTables, KEY_NUMBER, keyMark, saveCrashed } from './support/saved-data';

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-keychain-')); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

/** Knows every entry, like a real one. `saved` is the last one that was made. */
function fakeKeychain(shared: string | null = null) {
  const entries = new Map<string, string>(shared ? [['master-key', shared]] : []);
  return {
    entries,
    get saved() { return [...entries.values()].at(-1) ?? null; },
    /** Puts another value into the last entry, or takes all away. */
    set saved(value: string | null) {
      const last = [...entries.keys()].at(-1) ?? lost ?? 'master-key';
      lost = last;
      if (value === null) entries.clear();
      else entries.set(last, value);
    },
    getPassword: vi.fn(async (_service: string, account: string) => entries.get(account) ?? null),
    setPassword: vi.fn(async (_service: string, account: string, value: string) => { entries.set(account, value); }),
    deletePassword: vi.fn(async (_service: string, account: string) => entries.delete(account)),
    findCredentials: vi.fn(async () => [...entries].map(([account, password]) => ({ account, password }))),
  };
}
let lost: string | undefined;
beforeEach(() => { lost = undefined; });
let keychain: ReturnType<typeof fakeKeychain>;

/** One start of SideLink. Returns something encrypted with the key it chose, and how to read it. */
async function start() {
  vi.resetModules();
  const module = await import('../src/server/utils/keychain');
  await module.initKeychain(root, { keytar: keychain, timeoutMs: 30 });
  return module.createKeychainEncryptionProvider();
}
/** A database with one Apple account in it, locked with the key SideLink chooses. */
async function saveData(password: string | null = 'the password') {
  const encryption = await start();
  const { Database } = await import('../src/server/state/database');
  const db = new Database(path.join(root, 'sidelink.sqlite'), encryption);
  if (password) db.upsertAppleAccount({ appleId: 'owner@example.com', teamId: 'TEAM', teamName: 'Owner', accountType: 'free', status: 'active', passwordEncrypted: encryption.encrypt(password), cookiesJson: '[]' });
  db.close();
}
async function savedPassword() {
  const encryption = await start();
  return encryption.decrypt(readLockedValues(path.join(root, 'sidelink.sqlite'))[0]);
}
const never = () => new Promise<never>(() => {});
const files = () => Object.fromEntries(fs.readdirSync(root).map((name) => [name, fs.readFileSync(path.join(root, name), 'utf8')]));

describe('a keychain that does not answer', () => {
  it('says what to do when the answer takes a while, and only then', async () => {
    vi.useFakeTimers();
    try {
      keychain = fakeKeychain();
      const hint = vi.fn();
      const { initKeychain } = await import('../src/server/utils/keychain');
      vi.resetModules();
      await initKeychain(root, { keytar: keychain, onWait: hint });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(hint).not.toHaveBeenCalled();

      let answer = (_key: string) => {};
      keychain.getPassword.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
      const again = await import('../src/server/utils/keychain');
      const starts = again.initKeychain(root, { keytar: keychain, onWait: hint });
      await vi.advanceTimersByTimeAsync(14_000);
      expect(hint).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(hint.mock.calls).toEqual([[expect.stringMatching(/SideLink/)]]);
      answer(keychain.saved!);
      await starts;

      // The commands in a terminal do not ask for it, and must not wait in silence either.
      vi.resetModules();
      const shown = vi.spyOn(console, 'error').mockImplementation(() => {});
      const command = (await import('../src/server/utils/keychain')).initKeychain(root, { keytar: keychain });
      await vi.advanceTimersByTimeAsync(16_000);
      expect(shown.mock.calls).toEqual(hint.mock.calls);
      shown.mockRestore();
      answer(keychain.saved!);
      await command;
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops SideLink when there is saved data, says what to do and changes nothing', async () => {
    keychain = fakeKeychain();
    const secret = (await start()).encrypt('the owner\'s data');
    const before = files();
    const key = keychain.saved;

    keychain.getPassword.mockImplementation(never);
    const error = await start().catch((reason) => reason);
    expect(error).toMatchObject({ name: 'KeychainUnansweredError' });
    expect(error.message).toMatch(/has not had an answer/);
    expect(error.message).toMatch(/safe/);
    expect(error.message).not.toMatch(/rm |wipe|start fresh/i);
    expect(files()).toEqual(before);
    expect(keychain.saved).toBe(key);
    // Asking twice would put a second window on the screen.
    expect(keychain.getPassword).toHaveBeenCalledTimes(1);

    keychain.getPassword.mockImplementation(async () => key);
    expect((await start()).decrypt(secret)).toBe('the owner\'s data');
  });

  it('counts a database without a key mark as saved data', async () => {
    keychain = fakeKeychain();
    await saveData();
    fs.rmSync(path.join(root, '.master-key.fp'));
    keychain.getPassword.mockImplementation(never);
    await expect(start()).rejects.toMatchObject({ name: 'KeychainUnansweredError' });
    expect(fs.readdirSync(root)).toEqual(['sidelink.sqlite']);
  });

  it('also stops when the person says no, or the keychain cannot be opened at all', async () => {
    keychain = fakeKeychain();
    await start();
    keychain.getPassword.mockRejectedValue(new Error('User canceled the operation.'));
    await expect(start()).rejects.toMatchObject({ name: 'KeychainUnansweredError', message: expect.stringMatching(/User canceled/) });
    // Two programs can ask for the same entry, so these words name both, like the ones for no answer.
    if (process.platform === 'darwin') await expect(start()).rejects.toThrow('Open SideLink again. If macOS says that SideLink wants to use com.sidelink.secrets, enter the password of your Mac and choose Always Allow. If it names another program, choose Deny.');
  });

  it('does not stop the very first start, and stays with the key it chose then', async () => {
    keychain = fakeKeychain();
    keychain.setPassword.mockImplementation(never);
    const secret = (await start()).encrypt('first');
    // The keychain works again. The data was saved with the other key, so that one stays.
    keychain.getPassword.mockImplementation(async () => null);
    expect((await start()).decrypt(secret)).toBe('first');
    expect(keychain.saved).toBeNull();
  });
});

describe('a keychain entry that is gone', () => {
  it('is not replaced by a new key while there is data saved with the old one', async () => {
    keychain = fakeKeychain();
    await saveData();
    keychain.saved = null;
    const error = await start().catch((reason) => reason);
    expect(error).toMatchObject({ name: 'KeyFingerprintMismatchError' });
    expect(error.message).toContain(root);
    expect(error.message).not.toMatch(/rm |wipe|start fresh/i);
    expect(keychain.saved).toBeNull();
    keychain.saved = 'ab'.repeat(32);
    await expect(start()).rejects.toMatchObject({ name: 'KeyFingerprintMismatchError' });
  });
});

describe('a folder without any saved data', () => {
  const inStore = () => [...keychain.entries.keys()];

  it('starts anew when only the mark of the key was left, after a reset or a removal', async () => {
    keychain = fakeKeychain();
    await start();
    const [older] = [...keychain.entries];
    keychain.entries.clear();
    await saveData();
    // Another key, under the number that the folder knows.
    expect(inStore()).toEqual([older![0]]);
    expect(keychain.entries.get(older![0])).not.toBe(older![1]);
    expect(await savedPassword()).toBe('the password');
  });

  it('goes on with the key of that mark when it is still there, and not with the shared one', async () => {
    keychain = fakeKeychain('ab'.repeat(32));
    await start();
    const before = inStore();
    await start();
    expect(inStore()).toEqual(before);
    // From a computer without a key store, under another name.
    fs.writeFileSync(path.join(root, '.master-key.fp'), `${'0a'.repeat(32)} none`);
    await start();
    expect(keychain.getPassword).not.toHaveBeenCalledWith('com.sidelink.secrets', 'master-key');
    expect(inStore()).toHaveLength(3);
  });

  it('is not one whose damaged database was put aside', async () => {
    keychain = fakeKeychain();
    await saveData();
    fs.mkdirSync(path.join(root, 'corrupt-backups'));
    fs.renameSync(path.join(root, 'sidelink.sqlite'), path.join(root, 'corrupt-backups', 'sidelink.sqlite.2026-12-31T10-00-00-000Z'));
    keychain.entries.clear();
    await expect(start()).rejects.toMatchObject({ name: 'KeyFingerprintMismatchError' });
  });

  /** The disk is full, from the given write of the mark on. */
  function fillDisk(from: number) {
    const write = fs.writeFileSync;
    let writes = 0;
    return vi.spyOn(fs, 'writeFileSync').mockImplementation((file, text, options) => {
      if (!String(file).includes('.master-key.fp') || ++writes < from) return write(file, text, options);
      write(file, '');
      throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    });
  }
  const isFull = { name: 'KeyMarkError', message: expect.stringMatching(/^The disk is full[^]*Make some room/) };

  it('does not start on a full disk, and puts no key into the key store before the folder knows its number', async () => {
    keychain = fakeKeychain();
    for (const round of [1, 2]) {
      const full = fillDisk(1);
      await expect(start(), `try ${round}`).rejects.toMatchObject(isFull);
      full.mockRestore();
      expect(keychain.setPassword).not.toHaveBeenCalled();
      expect(fs.readdirSync(root)).toEqual([]);
    }
    await saveData();
    fs.rmSync(path.join(root, '.master-key.fp'));
    vi.spyOn(fs, 'writeFileSync').mockImplementation(() => { throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }); });
    // What is saved already still opens.
    try { expect(await savedPassword()).toBe('the password'); } finally { vi.restoreAllMocks(); }
  });

  it('goes on with the entry of a first start that was cut off, however often that happens, and makes no other one', async () => {
    keychain = fakeKeychain();
    keychain.deletePassword.mockRejectedValue(new Error('no'));
    // The key is in the key store, and the folder has only its number.
    for (const _round of [1, 2, 3]) {
      const full = fillDisk(_round === 1 ? 2 : 1);
      await expect(start()).rejects.toMatchObject(isFull);
      full.mockRestore();
      expect(inStore()).toHaveLength(1);
      expect(fs.readFileSync(path.join(root, '.master-key.fp'), 'utf8')).toBe(`new ${inStore()[0]!.slice('master-key-'.length)}`);
    }
    await saveData();
    expect(inStore()).toHaveLength(1);
    expect(await savedPassword()).toBe('the password');
    // Cut off even earlier: the key never got there.
    for (const name of fs.readdirSync(root)) fs.rmSync(path.join(root, name));
    const number = crypto.randomUUID();
    fs.writeFileSync(path.join(root, '.master-key.fp'), `new ${number}`);
    await saveData();
    expect(inStore()).toContain(`master-key-${number}`);
    expect(inStore()).toHaveLength(2);
    expect(await savedPassword()).toBe('the password');
  });

  it('knows of the entry when the key store answers too late, so the data after a reset has that one', async () => {
    keychain = fakeKeychain();
    let late = () => {};
    keychain.setPassword.mockImplementation((_service: string, account: string, value: string) => new Promise((resolve) => { late = () => { keychain.entries.set(account, value); resolve(); }; }));
    await saveData();
    late();
    expect(inStore()).toHaveLength(1);
    const mark = fs.readFileSync(path.join(root, '.master-key.fp'), 'utf8');
    expect(mark).toMatch(new RegExp(`^[\\da-f]{64} none ${inStore()[0]!.slice('master-key-'.length)}$`));
    // The next start stays with the key it chose, and makes no other one.
    expect(await savedPassword()).toBe('the password');
    expect(keychain.setPassword).toHaveBeenCalledTimes(1);
    const { keyOf, deleteSaved } = await import('../src/server/utils/keychain');
    expect(keyOf(root)).toBe('none');
    expect(await deleteSaved(root, { keytar: keychain })).toEqual([]);
    await saveData('new data');
    expect(inStore()).toHaveLength(1);
    expect(fs.readFileSync(path.join(root, '.master-key.fp'), 'utf8')).toMatch(new RegExp(`^[\\da-f]{64} ${inStore()[0]!.slice('master-key-'.length)}$`));
    expect(await savedPassword()).toBe('new data');
  });

  it('starts without a key store too, also after a first start that was cut off', async () => {
    keychain = fakeKeychain();
    keychain.getPassword.mockRejectedValue(new Error('no key store'));
    keychain.setPassword.mockRejectedValue(new Error('no key store'));
    fs.writeFileSync(path.join(root, '.master-key.fp'), `new ${crypto.randomUUID()}`);
    await saveData();
    expect(await savedPassword()).toBe('the password');
  });
});

// A backup that was put back without the hidden .master-key.fp next to it.
describe('a database without its key mark', () => {
  const lose = () => fs.rmSync(path.join(root, '.master-key.fp'));
  afterEach(() => vi.unstubAllEnvs());

  it('never gets a new key, and opens again with the old one', async () => {
    keychain = fakeKeychain();
    await saveData();
    lose();
    const key = keychain.saved;
    keychain.setPassword.mockClear();
    for (const present of [null, 'ab'.repeat(32)]) {
      keychain.saved = present;
      await expect(start()).rejects.toMatchObject({ name: 'KeyFingerprintMismatchError' });
      expect(fs.readdirSync(root)).toEqual(['sidelink.sqlite']);
      expect(keychain.saved).toBe(present);
    }
    expect(keychain.setPassword).not.toHaveBeenCalled();

    keychain.saved = key;
    expect(await savedPassword()).toBe('the password');
    expect(fs.readdirSync(root).sort()).toEqual(['.master-key.fp', 'sidelink.sqlite']);
  });

  it('is found to be locked without the keychain, also when the keychain now works', async () => {
    keychain = fakeKeychain();
    keychain.setPassword.mockImplementation(never);
    await saveData();
    lose();
    keychain.getPassword.mockImplementation(async () => 'ab'.repeat(32));
    expect(await savedPassword()).toBe('the password');
  });

  it('does not take another key from the settings either', async () => {
    keychain = fakeKeychain();
    vi.stubEnv('SIDELINK_ENCRYPTION_KEY', 'the key of the owner');
    await saveData();
    lose();
    vi.stubEnv('SIDELINK_ENCRYPTION_KEY', 'the key of someone else');
    await expect(start()).rejects.toMatchObject({ name: 'KeyFingerprintMismatchError' });
    expect(fs.readdirSync(root)).toEqual(['sidelink.sqlite']);
    vi.stubEnv('SIDELINK_ENCRYPTION_KEY', 'the key of the owner');
    expect(await savedPassword()).toBe('the password');
  });

  it('may get a key when there is nothing locked in it', async () => {
    keychain = fakeKeychain();
    await saveData(null);
    lose();
    keychain.saved = null;
    await start();
    expect(keychain.saved).toMatch(/^[0-9a-f]{64}$/);
  });

  // The mark is of a key that the key store does not have any more, or never had.
  it.each(([
    ['nothing is there', () => {}, false],
    ['a first start was cut off while it made it', (file) => saveCrashed(file, firstTables().slice(0, 1)), false],
    ['a first start was cut off before there was anything in it', (file) => fs.writeFileSync(file, ''), false],
    ['it is SideLink\'s', (file) => saveCrashed(file, ['CREATE TABLE apple_accounts (id TEXT)']), true],
    ['it is SideLink\'s, on another disk', (file) => {
      saveCrashed(`${file}.real`, ['CREATE TABLE apple_accounts (id TEXT)', 'PRAGMA wal_checkpoint(TRUNCATE)']);
      fs.symlinkSync(`${file}.real`, file);
    }, true],
    ['it is somebody else\'s, or nobody can tell', (file) => fs.writeFileSync(file, 'maybe it can be repaired'), true],
    ['it was damaged and put aside', (file) => {
      fs.mkdirSync(path.join(path.dirname(file), 'corrupt-backups'));
      fs.writeFileSync(path.join(path.dirname(file), 'corrupt-backups', 'sidelink.sqlite.2026-12-31T10-00-00-000Z'), 'SQLite format 3\0 CREATE TABLE apple_accounts (');
    }, true],
  ] as [what: string, make: (file: string) => void, isData: boolean][]).filter(([what]) => canLink || !what.includes('another disk')))('counts as saved data only when somebody could miss something in it: %s', async (_what, make, isData) => {
    keychain = fakeKeychain();
    make(path.join(root, 'sidelink.sqlite'));
    const mark = () => fs.readFileSync(path.join(root, '.master-key.fp'), 'utf8');
    const before = keyMark(` ${KEY_NUMBER}`);
    fs.writeFileSync(path.join(root, '.master-key.fp'), before);
    const problem = await start().then(() => null, (error) => error);
    if (isData) {
      expect(problem).toMatchObject({ name: 'KeyFingerprintMismatchError' });
      expect([mark(), keychain.setPassword.mock.calls]).toEqual([before, []]);
      return;
    }
    // A new key, under the number that the folder has already.
    expect(problem).toBeNull();
    expect([...keychain.entries.keys()]).toEqual([`master-key-${KEY_NUMBER}`]);
    expect(mark()).toMatch(new RegExp(`^[\\da-f]{64} ${KEY_NUMBER}$`));
    expect(mark()).not.toBe(before);
    await saveData();
    expect(await savedPassword()).toBe('the password');
  });

  it.each(['all of it', 'a part of it'])('is left alone when it is damaged, and SideLink says so: %s', async (damage) => {
    keychain = fakeKeychain();
    await saveData();
    lose();
    const file = path.join(root, 'sidelink.sqlite');
    if (damage === 'all of it') fs.writeFileSync(file, 'not a database, but it may be repaired');
    else fs.writeFileSync(file, fs.readFileSync(file).fill(0xff, 4096)); // Only the first page is whole.
    const before = files();
    keychain.setPassword.mockClear();
    const error = await start().catch((reason) => reason);
    // With nothing left that shows whose it is, SideLink can only say that.
    expect(error.message).toMatch(damage === 'all of it' ? /is not from SideLink, or it is too damaged to tell/ : /is damaged.*Bring back an older copy/);
    expect(error.message).toContain(file);
    expect(files()).toEqual(before);
    expect(keychain.setPassword).not.toHaveBeenCalled();
  });
});

it('says so as well when SQLite notices the damage while it opens the file', async () => {
  const file = path.join(root, 'sidelink.sqlite');
  fs.writeFileSync(file, '');
  vi.resetModules();
  vi.doMock('better-sqlite3', () => ({ default: class { constructor() { throw Object.assign(new Error('database disk image is malformed'), { code: 'SQLITE_CORRUPT' }); } } }));
  try {
    const module = await import('../src/server/state/locked-values');
    expect(() => module.readLockedValues(file)).toThrow(/is damaged.*Bring back an older copy/);
  } finally {
    vi.doUnmock('better-sqlite3');
    vi.resetModules();
  }
});

describe('the key of a folder', () => {
  const shared = 'ab'.repeat(32);
  /** A folder from before 0.9.0: its mark has no number, and its key is the one they all share. */
  async function olderFolder() {
    const key = Buffer.from(shared, 'hex');
    const encryption = { encrypt: (text: string) => lock(key, text), decrypt: () => '' };
    const db = new Database(path.join(root, 'sidelink.sqlite'), encryption);
    db.upsertAppleAccount({ appleId: 'owner@example.com', teamId: 'TEAM', teamName: 'Owner', accountType: 'free', status: 'active', passwordEncrypted: encryption.encrypt('the password'), cookiesJson: '[]' });
    db.close();
    fs.writeFileSync(path.join(root, '.master-key.fp'), crypto.createHash('sha256').update('sidelink-key-fp-v1').update('keychain').update(key).digest('hex'));
  }
  function lock(key: Buffer, text: string) {
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const locked = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), locked]).toString('base64');
  }
  const mark = () => fs.readFileSync(path.join(root, '.master-key.fp'), 'utf8');
  async function reset() {
    const { resetData } = await import('../src/desktop/reset');
    expect(await resetData(root, { keytar: keychain })).toMatchObject({ unknown: { count: 0 }, keys: [] });
  }

  it('is its own when the folder is new, and nobody is asked for the one that older folders share', async () => {
    keychain = fakeKeychain(shared);
    await saveData();
    expect(keychain.getPassword).not.toHaveBeenCalled();
    expect([...keychain.entries.keys()]).toEqual(['master-key', expect.stringMatching(/^master-key-[\da-f-]{36}$/)]);
    expect(mark()).toMatch(/^[\da-f]{64} [\da-f-]{36}$/);
    expect(await savedPassword()).toBe('the password');
  });

  it('is still the one of the mark when nothing opens what is saved, so the person can sign in again', async () => {
    keychain = fakeKeychain(shared);
    await olderFolder();
    // The passwords come from another computer, and only the mark fits.
    const db = new Database(path.join(root, 'sidelink.sqlite'), createEncryptionProvider('another computer'));
    db.upsertAppleAccount({ appleId: 'owner@example.com', teamId: 'TEAM', teamName: 'Owner', accountType: 'free', status: 'active', passwordEncrypted: createEncryptionProvider('another computer').encrypt('x'), cookiesJson: '[]' });
    db.close();
    const before = mark();
    await start();
    expect(mark()).toBe(before);
  });

  it('is not in the key store when that does not work, and the mark says so', async () => {
    keychain = fakeKeychain();
    keychain.setPassword.mockRejectedValue(new Error('no key store'));
    await saveData();
    expect(mark()).toMatch(/^[\da-f]{64} none [\da-f-]{36}$/);
    expect(await savedPassword()).toBe('the password');
  });

  it('moves along with the folder, and goes with the data in a reset', async () => {
    keychain = fakeKeychain(shared);
    await saveData();
    const moved = `${root} moved`;
    fs.renameSync(root, moved);
    root = moved;
    expect(await savedPassword()).toBe('the password');
    await reset();
    // Only the number of the next key is there, which is not in the key store yet.
    expect(fs.readdirSync(root)).toEqual(['.master-key.fp']);
    expect(mark()).toMatch(/^new [\da-f-]{36}$/);
    expect([...keychain.entries]).toEqual([['master-key', shared]]);
  });

  it('is not in the key store of a computer that has none, and no reset speaks of it or leaves a longer note, until there is one', async () => {
    keychain = fakeKeychain();
    const answers = [keychain.getPassword, keychain.setPassword, keychain.deletePassword, keychain.findCredentials];
    for (const answer of answers) answer.mockRejectedValue(new Error('no key store'));
    await saveData();
    const number = mark().split(' ')[2];
    for (let round = 0; round < 3; round += 1) {
      expect(mark()).toMatch(new RegExp(`^[\\da-f]{64} none ${number}$`));
      await reset();
      await saveData();
    }
    // The computer has one now. What was saved before stays as it is, and new data gets a key there.
    const later = fakeKeychain();
    for (const name of ['getPassword', 'setPassword', 'deletePassword', 'findCredentials'] as const) keychain[name].mockImplementation(later[name] as never);
    expect(await savedPassword()).toBe('the password');
    await reset();
    await saveData('new data');
    expect([...later.entries.keys()]).toEqual([`master-key-${number}`]);
    expect(await savedPassword()).toBe('new data');
  });

  it('is an old one after somebody has set a key by hand, and a reset says when it stays', async () => {
    keychain = fakeKeychain();
    await saveData(null);
    const [old] = [...keychain.entries.keys()];
    vi.stubEnv('SIDELINK_ENCRYPTION_KEY', 'a key that the owner has set');
    fs.rmSync(path.join(root, 'sidelink.sqlite'));
    await saveData(null);
    expect(mark()).toMatch(new RegExp(`^[\\da-f]{64} none ${old!.slice('master-key-'.length)} used$`));
    keychain.deletePassword.mockRejectedValue(new Error('no'));
    const { resetData } = await import('../src/desktop/reset');
    expect((await resetData(root, { keytar: keychain })).keys).toEqual([old]);
    vi.stubEnv('SIDELINK_ENCRYPTION_KEY', undefined);
    await saveData();
    expect([...keychain.entries.keys()]).toEqual([old, expect.not.stringMatching(old!)]);
  });

  it('is never the old one after a reset, also when the key store lets go of that one only later', async () => {
    keychain = fakeKeychain(shared);
    const ownOnes = () => [...keychain.entries.keys()].filter((name) => name !== 'master-key');
    await saveData();
    const [old] = ownOnes();
    const { resetData } = await import('../src/desktop/reset');
    // Nobody waits any longer, but the key store still has the question.
    let lateAnswer = () => {};
    keychain.deletePassword.mockImplementation((_service: string, account: string) => new Promise((resolve) => { lateAnswer = () => resolve(keychain.entries.delete(account)); }));
    expect((await resetData(root, { keytar: keychain, timeoutMs: 20 })).keys).toEqual([old]);
    expect(mark()).toMatch(new RegExp(`^new [\\da-f-]{36}\nold ${old!.slice('master-key-'.length)}$`));
    // The next one has another number from the start.
    expect(mark().split('\n')[0]).not.toContain(old!.slice('master-key-'.length));
    await saveData('new data');
    const [, fresh] = ownOnes();
    expect(fresh).not.toBe(old);
    expect(mark()).toMatch(new RegExp(`^[\\da-f]{64} ${fresh!.slice('master-key-'.length)}\nold ${old!.slice('master-key-'.length)}$`));
    lateAnswer();
    await vi.waitFor(() => expect(ownOnes()).toEqual([fresh]));
    expect(await savedPassword()).toBe('new data');

    // Every start tries again, and the note goes when the key store has no such entry any more.
    const { retryOldKeys } = await import('../src/server/utils/keychain');
    keychain.deletePassword.mockRejectedValueOnce(new Error('no'));
    await retryOldKeys(root, { keytar: keychain });
    expect(mark()).toContain('\nold ');
    keychain.deletePassword.mockImplementation(async (_service: string, account: string) => keychain.entries.delete(account));
    await retryOldKeys(root, { keytar: keychain });
    expect(mark()).toMatch(/^[\da-f]{64} [\da-f-]{36}$/);
    expect(await savedPassword()).toBe('new data');
  });

  describe('that a reset could not delete, when somebody puts the data back', () => {
    const number = (line: string) => line.match(/[\da-f]{8}-[\da-f-]{27}/)![0];
    /** The data comes back beside the mark of the reset. Returns the number of its key. */
    async function putBack() {
      keychain = fakeKeychain();
      await saveData();
      const old = number(mark());
      fs.cpSync(root, `${root} copy`, { recursive: true });
      const { resetData } = await import('../src/desktop/reset');
      keychain.deletePassword.mockRejectedValueOnce(new Error('locked'));
      expect((await resetData(root, { keytar: keychain })).keys).toEqual([`master-key-${old}`]);
      fs.copyFileSync(path.join(`${root} copy`, 'sidelink.sqlite'), path.join(root, 'sidelink.sqlite'));
      return old;
    }
    /** What each start does after the key is there. */
    const retry = async () => (await import('../src/server/utils/keychain')).retryOldKeys(root, { keytar: keychain });
    afterEach(() => fs.rmSync(`${root} copy`, { recursive: true, force: true }));

    it('gets a new entry before the old one goes, and a copy of the folder opens with that one', async () => {
      const old = await putBack();
      expect(await savedPassword()).toBe('the password');
      await retry();
      expect([...keychain.entries.keys()]).toEqual([expect.not.stringContaining(old)]);
      expect(mark()).toMatch(/^[\da-f]{64} [\da-f-]{36}$/);
      expect(await savedPassword()).toBe('the password');
      // The mark of the copy still names the old one.
      const folder = root;
      root = `${root} copy`;
      try {
        expect(mark()).toContain(old);
        expect(await savedPassword()).toBe('the password');
        // From now on it names the right one, so nobody has to look through all entries again, and that one goes with this folder.
        const [moved] = [...keychain.entries.keys()];
        expect(mark()).toMatch(new RegExp(`^[\\da-f]{64} ${moved!.slice('master-key-'.length)}$`));
        keychain.findCredentials.mockClear();
        expect(await savedPassword()).toBe('the password');
        expect(keychain.findCredentials).not.toHaveBeenCalled();
        expect(await (await import('../src/server/utils/keychain')).deleteSaved(root, { keytar: keychain })).toEqual([]);
        expect([...keychain.entries.keys()]).toEqual([]);
      } finally {
        root = folder;
      }
    });

    it('keeps the name of its entry when the same program starts once more', async () => {
      keychain = fakeKeychain();
      await saveData();
      const before = mark();
      fs.rmSync(path.join(root, '.master-key.fp'));
      await (await import('../src/server/utils/keychain')).initKeychain(root, { keytar: keychain });
      expect(mark()).toBe(before);
    });

    it('is found again by a copy without anything locked in it, when it has moved to another entry', async () => {
      keychain = fakeKeychain();
      await saveData(null);
      const [[old, key]] = [...keychain.entries];
      keychain.entries.delete(old!);
      keychain.entries.set('master-key-of-another', 'cd'.repeat(32));
      keychain.entries.set('master-key-11111111-1111-4111-8111-111111111111', key!);
      await start();
      keychain.entries.delete('master-key-11111111-1111-4111-8111-111111111111');
      await expect(start()).rejects.toThrow('SideLink has another key');
    });

    it('stays where it is when the key store takes no new entry, and the next start tries again', async () => {
      const old = await putBack();
      keychain.setPassword.mockRejectedValueOnce(new Error('full'));
      expect(await savedPassword()).toBe('the password');
      await retry();
      expect([...keychain.entries.keys()]).toEqual([`master-key-${old}`]);
      expect(await savedPassword()).toBe('the password');
      await retry();
      expect([...keychain.entries.keys()]).toEqual([expect.not.stringContaining(old)]);
      expect(await savedPassword()).toBe('the password');
    });

    it('stays too when the disk is full, and nothing can be noted', async () => {
      const old = await putBack();
      const write = vi.spyOn(fs, 'writeFileSync').mockImplementation(() => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); });
      expect(await savedPassword()).toBe('the password');
      await retry();
      write.mockRestore();
      expect([...keychain.entries.keys()]).toEqual([`master-key-${old}`]);
      expect(await savedPassword()).toBe('the password');
    });
  });

  it('is written down by nobody who has let go of the folder, however late the key store answers', async () => {
    keychain = fakeKeychain();
    fs.writeFileSync(path.join(root, '.master-key.fp'), 'new 01234567-89ab-4cde-8f01-23456789abcd\nold 11111111-1111-4111-8111-111111111111\nold 22222222-2222-4222-8222-222222222222');
    const { retryOldKeys } = await import('../src/server/utils/keychain');
    let isHeld = true;
    let answer = () => {};
    keychain.deletePassword.mockImplementation(() => new Promise((resolve) => { answer = () => resolve(true); }));
    const retries = retryOldKeys(root, { keytar: keychain, isHeld: () => isHeld });
    isHeld = false;
    // Somebody else has the folder now, and tries the same one.
    const next = `${'cd'.repeat(32)} 33333333-3333-4333-8333-333333333333\nold 11111111-1111-4111-8111-111111111111`;
    fs.writeFileSync(path.join(root, '.master-key.fp'), next);
    answer();
    await retries;
    expect(mark()).toBe(next);
    expect(keychain.deletePassword).toHaveBeenCalledTimes(1);
  });

  it('stays the shared one in an older folder: after a move, a reset and a backup that is put back', async () => {
    keychain = fakeKeychain(shared);
    await olderFolder();
    const before = mark();
    const [backup, moved] = [`${root} backup`, `${root} moved`];
    fs.cpSync(root, backup, { recursive: true });
    fs.renameSync(root, moved);
    root = moved;
    expect(await savedPassword()).toBe('the password');
    expect(mark()).toBe(before);

    await reset();
    expect(keychain.entries.get('master-key')).toBe(shared);
    await saveData('another one');
    expect(await savedPassword()).toBe('another one');

    // The whole folder, and then only what is not hidden, beside the mark of the later one.
    const later = mark();
    fs.copyFileSync(path.join(backup, 'sidelink.sqlite'), path.join(root, 'sidelink.sqlite'));
    expect(await savedPassword()).toBe('the password');
    expect(mark()).toBe(before);
    fs.writeFileSync(path.join(root, '.master-key.fp'), before);
    expect(await savedPassword()).toBe('the password');
    expect(later).not.toBe(before);
    fs.rmSync(backup, { recursive: true });
  });
});

// The web server used to lock data with whatever was set, and left no mark.
describe('a key the owner set', () => {
  const NOT_USED = 'the key of someone else';
  beforeEach(() => { keychain = fakeKeychain('ab'.repeat(32)); });
  afterEach(() => vi.unstubAllEnvs());

  function lockWith(secret: string) {
    const encryption = createEncryptionProvider(secret);
    const db = new Database(path.join(root, 'sidelink.sqlite'), encryption);
    db.upsertAppleAccount({ appleId: 'owner@example.com', teamId: 'TEAM', teamName: 'Owner', accountType: 'free', status: 'active', passwordEncrypted: encryption.encrypt('the password'), cookiesJson: '[]' });
    db.close();
  }

  it.each([
    ['SIDELINK_ENCRYPTION_KEY', 'the key of the owner'], ['SIDELINK_ENCRYPTION_KEY', 'short'],
    ['ENCRYPTION_SECRET', 'the key of the owner'], ['ENCRYPTION_SECRET', 'short'],
  ])('still opens what the web server locked with it: %s=%s', async (name, secret) => {
    lockWith(secret);
    vi.stubEnv(name, secret);
    for (let start = 0; start < 2; start++) expect(await savedPassword()).toBe('the password');
    expect(keychain.getPassword).not.toHaveBeenCalled();
  });

  it('opens it also when an earlier start without a key left a mark', async () => {
    await start();
    lockWith('the key of the owner');
    vi.stubEnv('SIDELINK_ENCRYPTION_KEY', 'the key of the owner');
    for (let i = 0; i < 2; i++) expect(await savedPassword()).toBe('the password');
    // From now on the data has the owner's mark, so a start without the key is refused.
    vi.unstubAllEnvs();
    await expect(start()).rejects.toMatchObject({ name: 'KeyFingerprintMismatchError' });
  });

  it.each([['no mark', false], ['a mark', true]])('is refused when it is another one, with %s, and nothing is written', async (_name, hasMark) => {
    vi.stubEnv('SIDELINK_ENCRYPTION_KEY', 'the key of the owner');
    lockWith('the key of the owner');
    if (hasMark) await start();
    const before = files();
    vi.stubEnv('SIDELINK_ENCRYPTION_KEY', NOT_USED);
    const error = await start().catch(reason => reason);
    expect(error).toMatchObject({ name: 'KeyFingerprintMismatchError', message: expect.stringMatching(/SIDELINK_ENCRYPTION_KEY is not the key.*Set it to the key you used before/s) });
    expect(error.message).not.toContain(NOT_USED);
    expect(files()).toEqual(before);
  });

  it('comes before the setting that turns the keychain off', async () => {
    vi.stubEnv('SIDELINK_ENCRYPTION_KEY', 'the key of the owner');
    vi.stubEnv('SIDELINK_DISABLE_KEYCHAIN', '1');
    lockWith('the key of the owner');
    vi.resetModules();
    const module = await import('../src/server/utils/keychain');
    await module.initKeychain(root);
    expect(module.createKeychainEncryptionProvider().decrypt(readLockedValues(path.join(root, 'sidelink.sqlite'))[0])).toBe('the password');
  });

  it.each([['new data', () => {}], ['data locked with another key', () => lockWith('the key of the owner')]])('stops the start when it is too short, with %s, and says what to do', async (_name, prepare) => {
    prepare();
    const before = files();
    vi.stubEnv('SIDELINK_ENCRYPTION_KEY', 'short');
    const error = await start().catch(reason => reason);
    expect(error).toMatchObject({ name: 'KeyTooShortError', message: expect.stringMatching(/at least 16 characters.*remove the setting/s) });
    expect(files()).toEqual(before);
    expect(keychain.getPassword).not.toHaveBeenCalled();
  });

  it('under its older name locks nothing new, and says so', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubEnv('ENCRYPTION_SECRET', 'the key of the owner');
    await saveData();
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/ENCRYPTION_SECRET is not used.*Set SIDELINK_ENCRYPTION_KEY/));
    vi.unstubAllEnvs();
    expect(await savedPassword()).toBe('the password');
  });
});
