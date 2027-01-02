// ─── Shared Signing Utilities ───────────────────────────────────────
// Common constants and helpers used by both the cross-platform
// TypeScript signer and the legacy macOS codesign signer.

import path from 'node:path';
import fs from 'node:fs/promises';
import { nameInApp } from '../utils/app-file';
import { parsePlistFile, writePlistFile } from '../utils/plist';
import { SigningError, describeError } from '../utils/errors';

// ─── Constants ──────────────────────────────────────────────────────

/** Entitlement key prefixes stripped from signed apps */
export const STRIP_ENTITLEMENT_PREFIXES = [
  'com.apple.private.',
  'com.apple.security.',
];

/** Exact entitlement keys stripped from signed apps */
export const STRIP_ENTITLEMENT_KEYS = [
  'beta-reports-active',
  'com.apple.developer.team-identifier',
];

// ─── Bundle-ID Rewriting ────────────────────────────────────────────

/**
 * Recursively rewrite all Info.plist bundle identifiers in an app bundle.
 * Handles both exact matches and sub-bundle prefix rewrites.
 */
export async function rewriteBundleIdentifiers(
  appPath: string,
  from: string,
  to: string,
): Promise<void> {
  const plists = await findInfoPlists(appPath);

  for (const plistPath of plists) {
    // One that cannot be read names nothing (e.g., binary-only frameworks)
    const plist = await parsePlistFile(plistPath).catch(() => ({} as Record<string, unknown>));
    const currentId = String(plist['CFBundleIdentifier'] || '');

    if (currentId === from) {
      plist['CFBundleIdentifier'] = to;
    } else if (currentId.startsWith(from + '.')) {
      // Sub-bundle: remap prefix
      plist['CFBundleIdentifier'] = to + currentId.slice(from.length);
    } else {
      continue; // Not related to our bundle
    }

    await writePlistFile(plistPath, plist).catch((error: unknown) => {
      const holder = path.basename(path.dirname(plistPath));
      // With its old identifier a phone refuses an app or an extension. For the rest it does not matter.
      if (/\.(?:app|appex)$/.test(holder)) {
        throw new SigningError('INFO_NOT_WRITTEN', `SideLink could not write its own identifier into the Info.plist of ${nameInApp(holder)} (${describeError(error)}). Try again, or get the app from another source.`);
      }
    });
  }
}

/**
 * Recursively find all Info.plist files in a directory.
 */
export async function findInfoPlists(dir: string): Promise<string[]> {
  const results: string[] = [];
  const entries = await fs.readdir(dir, { withFileTypes: true });

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...await findInfoPlists(fullPath));
    } else if (entry.name === 'Info.plist') {
      results.push(fullPath);
    }
  }

  return results;
}

// ─── Program Names ──────────────────────────────────────────────────

/**
 * An app file names the program of the app and of each extension. A path there
 * could make a signer change a file outside its work folder, so only plain file
 * names pass, by the rules of every system.
 */
export async function assertPlainProgramNames(dir: string): Promise<void> {
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await assertPlainProgramNames(fullPath);
    } else if (entry.name.toLowerCase() === 'info.plist') {
      // A file that cannot be read as a plist names no program.
      const plist = await parsePlistFile(fullPath).catch(() => null);
      const name = String(plist?.['CFBundleExecutable'] || 'none');
      if (name === '.' || name === '..' || path.posix.basename(name) !== name || path.win32.basename(name) !== name) {
        throw new SigningError(
          'UNSAFE_PROGRAM_NAME',
          'This app file has an unsafe program name, so SideLink did not sign it. Get the app from a source you trust.',
        );
      }
    }
  }
}

// ─── Entitlement Building ───────────────────────────────────────────

/**
 * Build signing entitlements from the provisioning profile's entitlements.
 * Strips private/dangerous entitlements and sets required keys.
 */
export function buildSigningEntitlements(
  profileEntitlements: Record<string, unknown>,
  teamId: string,
  bundleId: string,
  overrides?: Record<string, unknown>,
): Record<string, unknown> {
  const entitlements: Record<string, unknown> = {};

  // Copy all entitlements from profile, filtering out dangerous ones
  for (const [key, value] of Object.entries(profileEntitlements)) {
    if (STRIP_ENTITLEMENT_PREFIXES.some(p => key.startsWith(p))) continue;
    if (STRIP_ENTITLEMENT_KEYS.includes(key)) continue;
    entitlements[key] = value;
  }

  // Set required entitlements
  const appIdentifier = `${teamId}.${bundleId}`;
  entitlements['application-identifier'] = appIdentifier;
  entitlements['com.apple.developer.team-identifier'] = teamId;
  entitlements['get-task-allow'] = true; // Development profile

  // Normalize keychain access groups
  let keychainGroups = entitlements['keychain-access-groups'] as string[] | undefined;
  if (keychainGroups && Array.isArray(keychainGroups)) {
    keychainGroups = keychainGroups.map(g =>
      g.replace('$(AppIdentifierPrefix)', `${teamId}.`)
       .replace('$(TeamIdentifierPrefix)', `${teamId}.`),
    );
  }
  if (!keychainGroups || keychainGroups.length === 0) {
    keychainGroups = [appIdentifier];
  }
  entitlements['keychain-access-groups'] = [...new Set(keychainGroups)];

  // Apply overrides
  if (overrides) {
    Object.assign(entitlements, overrides);
  }

  return entitlements;
}
