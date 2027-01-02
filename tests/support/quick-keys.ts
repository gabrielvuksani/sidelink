// For files with hundreds of tests that each need a real key. Making one takes a while, and so does
// signing with it, because node-forge does that in JavaScript. Here each key is made once, and Node signs.
import crypto from 'node:crypto';
import forge from 'node-forge';
import { afterAll, beforeAll, beforeEach, vi } from 'vitest';

/** What stands before a SHA-256 in a signature. */
const SHA256 = Buffer.from('3031300d060960864801650304020105000420', 'hex');

/** Lets Node sign with this key. The signature is the same to the last byte, or this throws. */
export function signQuickly(keys: forge.pki.rsa.KeyPair): forge.pki.rsa.KeyPair {
  const inForge = keys.privateKey.sign.bind(keys.privateKey);
  const key = crypto.createPrivateKey(forge.pki.privateKeyToPem(keys.privateKey));
  const sign = (md: forge.md.MessageDigest) => crypto.privateEncrypt({ key, padding: crypto.constants.RSA_PKCS1_PADDING },
    Buffer.concat([SHA256, Buffer.from(md.digest().getBytes(), 'binary')])).toString('binary');
  const sample = forge.md.sha256.create().update('the same');
  if (sign(sample) !== inForge(sample)) throw new Error('Node and node-forge do not sign the same');
  keys.privateKey.sign = sign;
  return keys;
}

/** Call it once at the top of a file. Every test gets the same keys in the same order, and no two alike. What it returns starts again with the first. */
export function reuseKeys(): () => void {
  const keys: forge.pki.rsa.KeyPair[] = [];
  let next = 0;
  beforeAll(() => {
    const make = forge.pki.rsa.generateKeyPair;
    vi.spyOn(forge.pki.rsa, 'generateKeyPair').mockImplementation(((bits: any) => (keys[next] ??= signQuickly(make.call(forge.pki.rsa, bits)), keys[next++])) as any);
  });
  const startAgain = () => { next = 0; };
  beforeEach(startAgain);
  afterAll(() => { vi.restoreAllMocks(); });
  return startAgain;
}
