// ─── Anisette Provider ──────────────────────────────────────────────
// Generates Apple anisette (machine provisioning) data required for
// authenticating with Apple's servers. Uses the bundled sidelink-identity
// program or falls back to the Python venv anisette-helper.py script.

import path from 'node:path';
import { runCommand } from '../utils/command';
import { findBundledProgram, getDefaultDataDir, getPythonBinaryPath, hasBundledPython, getScriptsPath, getPythonPackagesPath } from '../utils/paths';
import { AppleRuntimeError } from '../utils/errors';
import type { CommandResult } from '../types';
import { authLogger } from './auth-logger';

export interface AnisetteData {
  'X-Apple-I-MD': string;
  'X-Apple-I-MD-M': string;
  'X-Apple-I-MD-RINFO': string;
  'X-Apple-I-MD-LU': string;
  'X-Apple-I-TimeZone': string;
  'X-Apple-I-Client-Time': string;
  'X-Apple-I-Locale': string;
  'X-Mme-Device-Id': string;
  [key: string]: string;
}

let cachedAnisette: { data: AnisetteData; fetchedAt: number } | null = null;
const CACHE_TTL_MS = 60_000; // 1 minute — anisette data is time-sensitive
const IDENTITY_HINT = 'Try again. Settings shows whether the part of SideLink that signs in to Apple works.';
/** Marks the helper's own messages among library output on stderr. */
const HELPER_NOTICE = '[sidelink] ';

/** Where this computer's machine identity is saved. */
export const machineIdentityPath = () => path.join(getDefaultDataDir(), 'anisette.provisioning');

/**
 * Run the anisette helper with this computer's one saved machine identity.
 * Every caller goes through here: a second identity makes Apple ask for a new
 * code. Uses the bundled program, or the helper script when running from source.
 */
async function runAnisetteHelper(extraArgs: string[], timeoutMs: number): Promise<CommandResult> {
  const pkgPath = getPythonPackagesPath();
  const program = findBundledProgram('sidelink-identity');
  if (!program && hasBundledPython()) {
    throw new AppleRuntimeError('A part of SideLink is missing: sidelink-identity', 'Install SideLink again.');
  }
  const result = await runCommand(program ?? getPythonBinaryPath(), {
    args: program ? extraArgs : [path.join(getScriptsPath(), 'anisette-helper.py'), ...extraArgs],
    timeoutMs,
    env: {
      SIDELINK_ANISETTE_STATE_PATH: machineIdentityPath(),
      ...(pkgPath ? { PYTHONPATH: pkgPath } : {}),
    },
  });
  for (const line of result.stderr.split(/\r?\n/)) {
    if (line.startsWith(HELPER_NOTICE)) authLogger.warn(line.slice(HELPER_NOTICE.length));
  }
  return result;
}

/** Checks that every part is here. Asks Apple nothing, so it makes no machine identity. */
export function checkAnisetteHelper(): Promise<CommandResult> {
  return runAnisetteHelper(['--check'], 60_000);
}

/**
 * Get anisette data via the bundled Python binary or helper script.
 * Cached for a short duration since it's time-sensitive.
 */
export async function getAnisetteData(): Promise<AnisetteData> {
  // Return cached if fresh enough
  if (cachedAnisette && Date.now() - cachedAnisette.fetchedAt < CACHE_TTL_MS) {
    return cachedAnisette.data;
  }

  const result = await runAnisetteHelper([], 30_000);

  if (result.exitCode !== 0) {
    // Try to parse error JSON from the helper
    let detail = result.stderr.trim() || result.stdout.trim();
    try {
      const errObj = JSON.parse(result.stdout.trim());
      if (errObj.error) detail = errObj.error;
    } catch { /* ignore parse errors */ }

    throw new AppleRuntimeError(
      `SideLink could not make the identity Apple asks for: ${detail}`,
      IDENTITY_HINT,
    );
  }

  try {
    const parsed = JSON.parse(result.stdout.trim());
    if (parsed.error) {
      throw new AppleRuntimeError(
        `SideLink could not make the identity Apple asks for: ${parsed.error}`,
        IDENTITY_HINT,
      );
    }
    const data = parsed as AnisetteData;
    cachedAnisette = { data, fetchedAt: Date.now() };
    return data;
  } catch (err) {
    if (err instanceof Error && err.message && !err.message.startsWith('Failed to parse')) {
      throw new AppleRuntimeError(
        err.message,
        IDENTITY_HINT,
      );
    }
    throw new AppleRuntimeError(
      `SideLink could not read the identity Apple asks for: ${result.stdout.slice(0, 200)}`,
      IDENTITY_HINT,
    );
  }
}

/**
 * Build the complete set of Apple auth headers including anisette.
 */
export async function buildAppleHeaders(extraHeaders?: Record<string, string>): Promise<Record<string, string>> {
  const anisette = await getAnisetteData();

  return {
    'Content-Type': 'application/json',
    'Accept': 'application/json',
    'User-Agent': 'Xcode',
    'X-Xcode-Version': '15.2 (15C500b)',
    'X-Apple-App-Info': 'com.apple.gs.xcode.auth',
    // Anisette headers — use values from the provider, which include
    // proper timestamps, timezone, locale, and device ID
    'X-Apple-I-MD': anisette['X-Apple-I-MD'],
    'X-Apple-I-MD-M': anisette['X-Apple-I-MD-M'],
    'X-Apple-I-MD-RINFO': anisette['X-Apple-I-MD-RINFO'] || '17106176',
    'X-Apple-I-MD-LU': anisette['X-Apple-I-MD-LU'] || '',
    'X-Apple-I-TimeZone': anisette['X-Apple-I-TimeZone'] || Intl.DateTimeFormat().resolvedOptions().timeZone,
    'X-Apple-I-Client-Time': anisette['X-Apple-I-Client-Time'] || new Date().toISOString(),
    'X-Apple-I-Locale': anisette['X-Apple-I-Locale'] || anisette['X-Apple-Locale'] || 'en_US',
    'X-Apple-Locale': anisette['X-Apple-Locale'] || 'en_US',
    'X-Mme-Device-Id': anisette['X-Mme-Device-Id'] || '',
    'X-Mme-Client-Info': anisette['X-MMe-Client-Info'] ||
      '<iMac20,2> <Mac OS X;13.0;22A380> <com.apple.AuthKit/1 (com.apple.dt.Xcode/3594.4.19)>',
    ...extraHeaders,
  };
}

/**
 * Clear the anisette cache (for testing or after errors).
 */
export function clearAnisetteCache(): void {
  cachedAnisette = null;
}
