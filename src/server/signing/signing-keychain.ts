// ─── Signing Keychain ───────────────────────────────────────────────
// codesign reads its identity from a keychain. This makes a temporary one,
// lists it only while an app is being signed, and takes it out again.

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import forge from 'node-forge';
import { runCommandStrict } from '../utils/command';
import { SigningError } from '../utils/errors';
import { issuersOf } from './apple-intermediate';

export const KEYCHAIN_FILE = 'signing.keychain-db';

// macOS looks for certificates in a program of its own, trustd, which reads the keychain list again only every 30 seconds.
const LIST_IS_READ_WITHIN_MS = 40_000;

export interface SigningKeychain {
  path: string;
  /** Name of the certificate, as codesign expects it. */
  identity: string;
}

// macOS keeps one keychain search list per person, so apps are signed one at a time.
let lastTurn: Promise<unknown> = Promise.resolve();

interface SigningIdentity {
  certificatePem: string;
  privateKeyPem: string;
  intermediatesPem?: string[];
}

/** Runs `sign` with a temporary keychain that holds only this certificate, its key and its issuer. */
export function withSigningKeychain<T>(
  workDir: string,
  pem: SigningIdentity,
  sign: (keychain: SigningKeychain) => Promise<T>,
): Promise<T> {
  const turn = lastTurn.then(async () => {
    const keychainPath = path.join(workDir, KEYCHAIN_FILE);
    try {
      const identity = await createKeychain(keychainPath, workDir, pem);
      return await sign({ path: keychainPath, identity });
    } finally {
      // The next start cleans up whatever could not be removed here.
      await removeKeychain(keychainPath).catch(error => {
        console.warn(`[SIGNER] Could not remove the temporary keychain: ${String(error)}`);
      });
    }
  });
  lastTurn = turn.catch(() => {});
  return turn;
}

async function createKeychain(
  keychainPath: string,
  workDir: string,
  pem: SigningIdentity,
): Promise<string> {
  const keychainPassword = crypto.randomBytes(16).toString('hex');
  await securityWithSecrets(['create-keychain', '-p', keychainPassword, keychainPath]);
  // No automatic lock while signing.
  await security(['set-keychain-settings', keychainPath]);
  await securityWithSecrets(['unlock-keychain', '-p', keychainPassword, keychainPath]);

  const issuers = issuersOf(pem.certificatePem, pem.intermediatesPem);
  const identityFile = path.join(workDir, 'identity.p12');
  const identityPassword = crypto.randomBytes(16).toString('hex');
  try {
    await fs.writeFile(identityFile, buildIdentityFile(pem, issuers, identityPassword), { mode: 0o600 });
    await securityWithSecrets([
      'import', identityFile, '-k', keychainPath, '-P', identityPassword,
      '-T', '/usr/bin/codesign', '-T', '/usr/bin/security',
    ]);
  } finally {
    await fs.rm(identityFile, { force: true });
  }

  // Lets codesign use the key without asking the person.
  await securityWithSecrets([
    'set-key-partition-list', '-S', 'apple-tool:,apple:,codesign:', '-s', '-k', keychainPassword, keychainPath,
  ]);

  await setKeychainList([keychainPath, ...await readKeychainList()]);

  return findIdentity(keychainPath, workDir, issuers);
}

/**
 * Waits until macOS finds the certificates above this one too. Without them codesign stops with
 * "errSecInternalComponent". With Xcode they are in another keychain as well, so there is no wait.
 */
async function findIdentity(keychainPath: string, workDir: string, issuers: string[]): Promise<string> {
  const giveUpAt = Date.now() + LIST_IS_READ_WITHIN_MS;
  for (;;) {
    const { stdout } = await security(['find-identity', '-v', '-p', 'codesigning', keychainPath]);
    const [, identity, doubt] = stdout.match(/"([^"]+)"(.*)/) ?? [];
    if (!identity) {
      throw new SigningError(
        'SIGNING_IDENTITY_NOT_FOUND',
        'macOS does not accept the certificate SideLink signs with.',
      );
    }
    // After that codesign tries anyway, and says what is wrong.
    if (!doubt.includes('CSSMERR_TP_NOT_TRUSTED') || issuers.length === 0 || Date.now() > giveUpAt) return identity;
    // macOS remembers that something was missing until a certificate comes or goes, so asking again is not enough.
    for (const issuer of issuers) await putBack(issuer, keychainPath, workDir);
    await sleep(1_000);
  }
}

async function putBack(certificatePem: string, keychainPath: string, workDir: string): Promise<void> {
  const file = path.join(workDir, 'issuer.pem');
  await fs.writeFile(file, certificatePem);
  const sha1 = new crypto.X509Certificate(certificatePem).fingerprint.replace(/:/g, '');
  await security(['delete-certificate', '-Z', sha1, keychainPath]);
  await security(['import', file, '-k', keychainPath]);
  await fs.rm(file);
}

/** PKCS#12 with 3DES, the form that macOS accepts. */
function buildIdentityFile(pem: SigningIdentity, issuers: string[], password: string): Buffer {
  const identity = forge.pkcs12.toPkcs12Asn1(
    forge.pki.privateKeyFromPem(pem.privateKeyPem),
    [pem.certificatePem, ...issuers].map((entry) => forge.pki.certificateFromPem(entry)),
    password,
    { algorithm: '3des' },
  );
  return Buffer.from(forge.asn1.toDer(identity).getBytes(), 'binary');
}

/** Deletes one of SideLink's own keychains and takes only its entry out of the list. */
export async function removeKeychain(keychainPath: string): Promise<void> {
  // Normally this removes the entry too. It fails when the file is already gone.
  await security(['delete-keychain', keychainPath]).catch(() => {});
  // macOS can list /var/folders as /private/var/folders, so compare the last two parts.
  const ownEntry = path.sep + path.join(path.basename(path.dirname(keychainPath)), KEYCHAIN_FILE);
  const list = await readKeychainList();
  const others = list.filter(entry => !entry.endsWith(ownEntry));
  if (others.length !== list.length) await setKeychainList(others);
}

/** Throws when the list cannot be read, so it is never written from an empty answer. */
export async function readKeychainList(): Promise<string[]> {
  const { stdout } = await security(['list-keychains', '-d', 'user']);
  return stdout.split('\n').map(line => line.trim().replace(/^"|"$/g, '')).filter(Boolean);
}

async function setKeychainList(entries: string[]): Promise<void> {
  await security(['list-keychains', '-d', 'user', '-s', ...entries]);
}

function security(args: string[]) {
  return runCommandStrict('security', { args, timeoutMs: 15_000 });
}

/** Other programs can read a command line, so secrets go in on standard input. */
function securityWithSecrets(words: string[]) {
  const line = words.map(word => `"${word.replace(/["\\]/g, '\\$&')}"`).join(' ');
  return runCommandStrict('security', { args: ['-i'], input: `${line}\n`, timeoutMs: 15_000 });
}
