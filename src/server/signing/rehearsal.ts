// ─── The Rehearsal ──────────────────────────────────────────────────
// Signs an app once for nobody, before Apple is asked for anything. It is the same work
// as the real signing: the same app file, the same signer, and every file it will write.
// Only the key, the certificate and the profile are made up. So whatever in an app file
// breaks the signing breaks it here, where it uses up no App ID and no certificate. What
// the phone itself would refuse, prepareApp looks for.

import crypto from 'node:crypto';
import { promisify } from 'node:util';
import forge from 'node-forge';
import { AppError, SigningError, describeError } from '../utils/errors';
import { buildPlist } from '../utils/plist';
import type { SigningParams, SigningResult } from '../types';
import { prepareApp } from './parts';

/** As long as the real ones, because their length is part of what gets signed. */
const TEAM = 'AAAAAAAAAA';
const APP_ID = 'com.aaaaaa.sl0000000000';

type Nobody = Pick<SigningParams, 'certificatePem' | 'privateKeyPem'>;

/** A key, and a certificate that nobody trusts. Made once, because that takes a moment. */
let nobody: Nobody | undefined;

async function makeNobody(): Promise<Nobody> {
  const { privateKey } = await promisify(crypto.generateKeyPair)('rsa', {
    modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const key = forge.pki.privateKeyFromPem(privateKey);
  const certificate = forge.pki.createCertificate();
  certificate.publicKey = forge.pki.setRsaPublicKey(key.n, key.e);
  certificate.serialNumber = '01';
  certificate.validity.notBefore = new Date(0);
  certificate.validity.notAfter = new Date('2100-01-01');
  const name = [{ name: 'commonName', value: 'SideLink tries to sign' }, { shortName: 'OU', value: TEAM }];
  certificate.setSubject(name);
  certificate.setIssuer(name);
  certificate.sign(key, forge.md.sha256.create());
  return { privateKeyPem: privateKey, certificatePem: forge.pki.certificateToPem(certificate) };
}

function madeUpProfile(identifier: string): Buffer {
  return Buffer.from(buildPlist({ Entitlements: {
    'application-identifier': `${TEAM}.${identifier}`, 'com.apple.developer.team-identifier': TEAM,
    'get-task-allow': true, 'keychain-access-groups': [`${TEAM}.*`],
  } }));
}

/**
 * Throws what the real signing would throw because of this app file, and leaves nothing behind.
 * `sign` is the signer of this computer, `extensions` as for prepareApp.
 */
export async function rehearseSigning(
  sign: (params: SigningParams) => Promise<SigningResult>,
  ipaPath: string,
  extensions: readonly string[] | null,
  customDisplayName?: string,
): Promise<void> {
  // The real signing unpacks the file again, so that it meets exactly what was tried here.
  const app = await prepareApp(ipaPath, extensions);
  try {
    await sign({
      app, ...(nobody ??= await makeNobody()), isRehearsal: true,
      targetBundleId: APP_ID, teamId: TEAM, customDisplayName,
      provisioningProfileData: madeUpProfile(APP_ID),
      extensionProfiles: (extensions ?? []).map((extension) => {
        const bundleId = APP_ID + extension.slice(app.originalBundleId.length);
        return { bundleId, profileData: madeUpProfile(bundleId) };
      }),
    });
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new SigningError('APP_NOT_SIGNED', `SideLink could not sign this app. ${describeError(error)}`);
  } finally {
    await app.cleanup();
  }
}
