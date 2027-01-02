// ─── Crypto & Keychain Tests ──────────────────────────────────────────

import { isLeftAlone } from '../src/shared/folder';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

/** One start of SideLink with this key. */
async function startWith(key: string) {
  vi.resetModules();
  vi.stubEnv('SIDELINK_ENCRYPTION_KEY', key);
  const { initKeychain, createKeychainEncryptionProvider } = await import('../src/server/utils/crypto');
  await initKeychain();
  return createKeychainEncryptionProvider();
}
afterEach(() => vi.unstubAllEnvs());

// ─── The lock (AES-256-GCM) ─────────────────────────────────────────

describe('the lock on saved secrets', () => {

  it('encrypts and decrypts a string round-trip', async () => {
    const provider = await startWith('a made-up long key');
    const plaintext = 'Hello, Sidelink! 🔐';
    const encrypted = provider.encrypt(plaintext);
    const decrypted = provider.decrypt(encrypted);
    expect(decrypted).toBe(plaintext);
  });

  it('produces base64-encoded ciphertext', async () => {
    const provider = await startWith('a made-up long key');
    const encrypted = provider.encrypt('test');
    // Should be valid base64
    expect(() => Buffer.from(encrypted, 'base64')).not.toThrow();
    const buf = Buffer.from(encrypted, 'base64');
    // iv (16) + tag (16) + at least 1 byte ciphertext
    expect(buf.length).toBeGreaterThanOrEqual(33);
  });

  it('produces different ciphertext for same plaintext (random IV)', async () => {
    const provider = await startWith('a made-up long key');
    const a = provider.encrypt('same');
    const b = provider.encrypt('same');
    expect(a).not.toBe(b);
  });

  it('fails to decrypt with wrong key', async () => {
    const provider1 = await startWith('the first made-up key');
    const provider2 = await startWith('the second made-up key');
    const encrypted = provider1.encrypt('secret data');
    expect(() => provider2.decrypt(encrypted)).toThrow();
  });

  it('fails on tampered ciphertext', async () => {
    const provider = await startWith('a made-up long key');
    const encrypted = provider.encrypt('sensitive');
    const buf = Buffer.from(encrypted, 'base64');
    // Flip a byte in the ciphertext area
    buf[buf.length - 1] ^= 0xff;
    const tampered = buf.toString('base64');
    expect(() => provider.decrypt(tampered)).toThrow();
  });

  it('handles empty string', async () => {
    const provider = await startWith('a made-up long key');
    const encrypted = provider.encrypt('');
    expect(provider.decrypt(encrypted)).toBe('');
  });

  it('handles long plaintext', async () => {
    const provider = await startWith('a made-up long key');
    const longText = 'x'.repeat(100_000);
    const encrypted = provider.encrypt(longText);
    expect(provider.decrypt(encrypted)).toBe(longText);
  });

  it('handles unicode / emoji text', async () => {
    const provider = await startWith('a made-up long key');
    const text = '你好世界 🌍 مرحبا';
    const encrypted = provider.encrypt(text);
    expect(provider.decrypt(encrypted)).toBe(text);
  });
});

// ─── Keychain Functions ─────────────────────────────────────────────

describe('keychain', () => {
  let keychain: typeof import('../src/server/utils/keychain');

  beforeEach(async () => {
    vi.resetModules();
    keychain = await import('../src/server/utils/keychain');
  });

  it('gives no lock before the key was chosen and checked', () => {
    expect(() => keychain.createKeychainEncryptionProvider().encrypt('secret')).toThrow(/initKeychain/);
  });

  describe('initKeychain', () => {
    it('bypasses the OS keychain in desktop UI-test mode', () => {
      expect(isLeftAlone({ SIDELINK_UI_TEST: '1' })).toBe(true);
      expect(isLeftAlone({})).toBe(false);
    });

    it('completes without error', async () => {
      // Should not throw even without keytar installed
      await expect(keychain.initKeychain()).resolves.toBeUndefined();
    });
  });
});
