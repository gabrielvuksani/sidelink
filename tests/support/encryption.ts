import crypto from 'node:crypto';
import type { EncryptionProvider } from '../../src/server/types';

/** A lock with a key of the test's own. It is the one the web server used until it got its key from keychain.ts. */
export function createEncryptionProvider(secret: string): EncryptionProvider {
  const key = crypto.createHash('sha256').update(secret).digest();
  return {
    encrypt(plaintext) {
      const iv = crypto.randomBytes(16);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64');
    },
    decrypt(ciphertext) {
      const combined = Buffer.from(ciphertext, 'base64');
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, combined.subarray(0, 16));
      decipher.setAuthTag(combined.subarray(16, 32));
      return Buffer.concat([decipher.update(combined.subarray(32)), decipher.final()]).toString('utf8');
    },
  };
}
