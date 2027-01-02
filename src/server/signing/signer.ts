// ─── IPA Signer ─────────────────────────────────────────────────────
// Signs IPAs using certificates and provisioning profiles obtained
// from Apple's Developer Services (not from a pre-existing keychain).
//
// Flow:
//   1. Take the app that parts.ts has unpacked and looked through
//   2. codesign each of them with a temporary keychain (see signing-keychain.ts)
//   3. Verify the signature
//   4. Pack it again

import path from 'node:path';
import { CommandTimeoutError, runCommand, runCommandStrict, commandExists } from '../utils/command';
import { writeAppFile } from '../utils/app-file';
import { writePlistFile } from '../utils/plist';
import { SigningError } from '../utils/errors';
import type { SigningParams, SigningResult, CommandAuditWriter } from '../types';
import { addProfile, renameApp, signApp, signPart } from './parts';
import { withSigningKeychain } from './signing-keychain';

// ─── Constants ──────────────────────────────────────────────────────

/**
 * For each program this file starts. A very large app needs many minutes on a slow
 * disk or a busy Mac and stays far below this. A program that hangs still ends.
 */
const LONGEST_RUN_MS = 30 * 60_000;

const tookTooLong = () => new SigningError('SIGNING_TOOK_TOO_LONG',
  `Your Mac was not done with this app after ${LONGEST_RUN_MS / 60_000} minutes, so SideLink stopped.`,
  'Quit what keeps your Mac busy, or restart it, and try again.');

// ─── Main Sign Function ─────────────────────────────────────────────

/**
 * Sign an IPA with Apple-provided credentials.
 */
export async function signIpa(
  params: SigningParams,
  audit?: CommandAuditWriter,
  jobId?: string,
): Promise<SigningResult> {
  // Verify codesign is available
  if (!(await commandExists('codesign'))) {
    throw new SigningError('CODESIGN_NOT_FOUND', 'SideLink needs the Xcode Command Line Tools to sign this way. Install them.');
  }

  const { app } = params;
  const { workDir } = app;

  const auditCmd = (cmd: string, args: string[], result: any) => {
    if (audit && jobId) {
      audit({
        jobId,
        command: cmd,
        args,
        cwd: workDir,
        exitCode: result.exitCode ?? 0,
        stdout: (result.stdout ?? '').slice(0, 10000),
        stderr: (result.stderr ?? '').slice(0, 10000),
        durationMs: result.durationMs ?? 0,
        notes: null,
      });
    }
  };

  // ── Step 1: Give it its new names ─────────────────────────────

  await renameApp(app, params);

  // ── Step 2: Sign with a temporary keychain ────────────────────

  const signAll = async (identity: string[]) => {
    const sign = async (place: string, entitlements?: Record<string, unknown>) => {
      const args = ['-f', '-s', ...identity];
      if (entitlements) {
        const entitlementsPath = path.join(workDir, 'entitlements.plist');
        await writePlistFile(entitlementsPath, entitlements);
        args.push('--generate-entitlement-der', '--entitlements', entitlementsPath);
      }
      args.push(place);
      const result = await runCommandStrict('codesign', { args, timeoutMs: LONGEST_RUN_MS }).catch((error: unknown) => {
        throw error instanceof CommandTimeoutError ? tookTooLong() : error;
      });
      auditCmd('codesign', args, result);
    };
    for (const part of app.parts) {
      await signPart(part.path, async () => sign(part.path, part.profile ? await addProfile(part.path, part.profile, params) : undefined));
    }
    // No --deep, because everything inside is already signed.
    await sign(app.path, await signApp(() => addProfile(app.path, 'app', params, params.entitlements)));
  };
  // The dash is a signature of nobody. codesign does all the same with it, and needs no keychain.
  if (params.isRehearsal) await signAll(['-']);
  else await withSigningKeychain(workDir, params, ({ path: keychainPath, identity }) => signAll([identity, '--keychain', keychainPath]));

  // ── Step 3: Verify ────────────────────────────────────────────

  const verifyResult = await runCommand('codesign', {
    args: ['--verify', '--deep', '--strict', app.path],
    timeoutMs: LONGEST_RUN_MS,
  });
  auditCmd('codesign', ['--verify', '--deep', '--strict', app.path], verifyResult);

  if (verifyResult.timedOut) throw tookTooLong();
  if (verifyResult.exitCode !== 0) {
    throw new SigningError(
      'SIGNATURE_VERIFICATION_FAILED',
      `The signed app did not pass the check: ${verifyResult.stderr.trim()}`,
    );
  }

  // ── Step 4: Pack it again ─────────────────────────────────────

  const signedIpaPath = path.join(workDir, 'signed.ipa');
  await writeAppFile(app.unpackDir, params.isRehearsal ? null : signedIpaPath, new Set([app, ...app.parts].map((part) => part.program)));

  return { signedIpaPath, effectiveBundleId: params.targetBundleId, effectiveTeamId: params.teamId };
}
