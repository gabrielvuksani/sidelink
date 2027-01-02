// The keychain that does not answer. A stand-in is passed in, so the real one is never opened.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Database } from '../src/server/state/database';
import { readLockedValues } from '../src/server/state/locked-values';
import { createEncryptionProvider } from './support/encryption';

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-keychain-')); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function fakeKeychain(saved: string | null = null) {
  return {
    saved,
    getPassword: vi.fn(async function (this: any) { return keychain.saved; }),
    setPassword: vi.fn(async (_service: string, _account: string, value: string) => { keychain.saved = value; }),
    deletePassword: vi.fn(async () => true),
  };
}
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
    expect(keychain.getPassword).toHaveBeenCalledTimes(2);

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
  });

  it('does not stop the very first start, and stays with the key it chose then', async () => {
    keychain = fakeKeychain();
    keychain.getPassword.mockImplementation(never);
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
    await start();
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
    keychain.getPassword.mockImplementation(never);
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
    expect(error).toMatchObject({ name: 'DatabaseDamagedError', message: expect.stringMatching(/is damaged.*Bring back an older copy/) });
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
