// ─── Helper Build Service ────────────────────────────────────────────
// Xcode build logic for the iOS helper IPA: team ID resolution,
// build/export orchestration, and doctor diagnostics.

import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import type { AppContext } from '../context';
import { commandExists, runCommandStrict } from '../utils/command';
import { AppError, ValidationError } from '../utils/errors';
import { keepAnswer, markOf } from '../utils/keep-answer';
import { getBuiltHelperIpaPath, getHelperIpaPath } from '../utils/paths';
import { diagnoseAppleRuntime } from '../apple/runtime-diagnostics';
import { getHelperPairingState } from './helper-pairing-service';

// ─── Types ───────────────────────────────────────────────────────────

export type TeamResolutionSource =
  | 'request'
  | 'env'
  | 'apple-account-authenticated'
  | 'apple-account-any'
  | 'xcode-signing-identity'
  | 'none';

export type TeamResolution = {
  teamId: string | null;
  source: TeamResolutionSource;
};

// ─── Constants ───────────────────────────────────────────────────────

export const TEAM_ID_PATTERN = /^[A-Z0-9]{10}$/;

// ─── Team ID Utilities ───────────────────────────────────────────────

export function normalizeTeamId(value: string | undefined | null): string | null {
  if (!value) return null;
  const cleaned = value.trim().toUpperCase();
  return TEAM_ID_PATTERN.test(cleaned) ? cleaned : null;
}

export function dedupeTeamIds(values: Array<string | null>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

export function sortTeamIdsByFrequency(values: string[]): string[] {
  const counts = new Map<string, number>();
  for (const value of values) {
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([teamId]) => teamId);
}

export function isTeamResolutionBuildError(message: string): boolean {
  return /(No Account for Team|No profiles for|requires a development team|provisioning profile)/i.test(message);
}

/** Says which team Xcode could not use, and Xcode's own reason when there is one. */
function teamError(teamId: string, message: string): AppError {
  const reason = message.match(/error: (.+?)(?: \(in target .*\))?$/m)?.[1];
  return new AppError('HELPER_TEAM_REFUSED', `Xcode could not build the iPhone app with the team ${teamId}`, 422,
    reason ? `It says: ${reason}` : 'In Xcode, open Settings and then Accounts, and sign in with the Apple Account of this team.');
}

// ─── Team ID Resolution ──────────────────────────────────────────────

export async function resolveHelperTeamId(ctx: AppContext, requestedTeamId?: unknown, findSigningTeams = detectTeamIdsFromSigningIdentity): Promise<TeamResolution> {
  const typed = String(requestedTeamId ?? '').trim();
  if (typed) {
    const teamId = normalizeTeamId(typed);
    if (!teamId) throw new ValidationError('A team ID has 10 letters and numbers. Check the one you typed.');
    return { teamId, source: 'request' };
  }

  const fromEnv = normalizeTeamId(process.env.SIDELINK_TEAM_ID);
  if (fromEnv) {
    return { teamId: fromEnv, source: 'env' };
  }

  const accounts = ctx.appleAccounts.list();
  const fromAuthenticatedAccount = accounts
    .filter((account) => account.status === 'active')
    .map((account) => normalizeTeamId(account.teamId))
    .find((teamId): teamId is string => !!teamId);
  if (fromAuthenticatedAccount) {
    return { teamId: fromAuthenticatedAccount, source: 'apple-account-authenticated' };
  }

  const fromAnyAccount = accounts
    .map((account) => normalizeTeamId(account.teamId))
    .find((teamId): teamId is string => !!teamId);
  if (fromAnyAccount) {
    return { teamId: fromAnyAccount, source: 'apple-account-any' };
  }

  const [fromSigningIdentity] = await findSigningTeams();
  if (fromSigningIdentity) {
    return { teamId: fromSigningIdentity, source: 'xcode-signing-identity' };
  }

  return { teamId: null, source: 'none' };
}

export async function detectTeamIdsFromSigningIdentity(): Promise<string[]> {
  if (process.platform !== 'darwin') return [];
  if (!(await commandExists('security'))) return [];

  try {
    const result = await runCommandStrict('security', {
      args: ['find-identity', '-v', '-p', 'codesigning'],
      timeoutMs: 20_000,
    });
    const lines = `${result.stdout}\n${result.stderr}`.split('\n');
    const foundWithDuplicates: string[] = [];
    for (const line of lines) {
      // Example: "1) <hash> \"Apple Development: Name (AB12CD34EF)\""
      const match = line.match(/Apple Development:[^\(]*\(([A-Z0-9]{10})\)/i);
      if (match?.[1]) {
        const normalized = normalizeTeamId(match[1]);
        if (normalized) foundWithDuplicates.push(normalized);
      }
    }
    return sortTeamIdsByFrequency(foundWithDuplicates);
  } catch {
    return [];
  }
}

/** For the pages that ask every 15 seconds. A new certificate changes the keychain's file. */
const keptSigningTeams = keepAnswer(
  detectTeamIdsFromSigningIdentity,
  () => markOf(path.join(os.homedir(), 'Library', 'Keychains', 'login.keychain-db')),
  (teamIds) => teamIds.length > 0,
);

/** Other teams to try when Xcode cannot build with this one. Whoever typed a team wants that one and no other. */
export async function listFallbackTeamIds(ctx: AppContext, { teamId: preferredTeamId, source }: TeamResolution): Promise<string[]> {
  if (source === 'request') return [];
  const allCandidates = dedupeTeamIds([
    ...ctx.appleAccounts.list()
      .filter((account) => account.status === 'active')
      .map((account) => normalizeTeamId(account.teamId)),
    ...ctx.appleAccounts.list().map((account) => normalizeTeamId(account.teamId)),
    ...(await detectTeamIdsFromSigningIdentity()).map((value) => normalizeTeamId(value)),
  ]);
  const preferred = normalizeTeamId(preferredTeamId);
  return allCandidates.filter((candidate) => candidate !== preferred);
}

// ─── Environment ─────────────────────────────────────────────────────

export function buildCommandEnv(overrides?: Record<string, string>): Record<string, string> {
  const base: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === 'string') base[key] = value;
  }
  if (overrides) {
    Object.assign(base, overrides);
  }
  return base;
}

// ─── IPA Build & Import ──────────────────────────────────────────────

type HelperSources = { projectDir: string; exportOptionsPath: string };
type PairScripts = {
  computeHelperSourceHash(root: string, sources: HelperSources): string;
  getProvenancePath(ipa: string): string;
  promoteHelperReleasePair(output: string, made: string, check: () => void): void;
  verifyHelperProvenance(root: string, ipa: string, receipt: undefined, sourceHash: string): boolean;
  writeHelperProvenance(root: string, ipa: string, signing: string, sourceHash: string, sources: HelperSources): unknown;
};

/** The app file and its receipt are made and swapped in by the same scripts as in an export. They lie beside the project. */
function loadPairScripts(root: string): PairScripts {
  const load = createRequire(path.join(root, 'package.json'));
  return Object.assign({}, ...['write-build-manifest', 'write-helper-provenance', 'build-helper-artifact'].map((name) => load(`./scripts/${name}.cjs`)));
}

/** Builds in a folder of its own. The app from before stays until the new one is checked, and a file somebody set is only read. */
export async function buildHelperIpa(teamId?: string, fallbackTeamIds: string[] = []): Promise<string | null> {
  if (process.platform !== 'darwin') {
    throw new Error('Building the iPhone app needs a Mac with Xcode. Here you need a ready-made one.');
  }

  if (!(await commandExists('xcodebuild'))) {
    throw new Error('Xcode is missing. Install it and open it once.');
  }

  const helperProjectDir = process.env.SIDELINK_HELPER_PROJECT_DIR
    ? path.resolve(process.env.SIDELINK_HELPER_PROJECT_DIR)
    : path.join(process.cwd(), 'ios-helper', 'SidelinkHelper');
  const projectFile = path.join(helperProjectDir, 'SidelinkHelper.xcodeproj');
  const projectYml = path.join(helperProjectDir, 'project.yml');
  const scheme = process.env.SIDELINK_HELPER_SCHEME ?? 'SidelinkHelper';

  const canUseXcodegen = fs.existsSync(projectYml) && (await commandExists('xcodegen'));
  if (canUseXcodegen) {
    await runCommandStrict('xcodegen', {
      args: ['generate'],
      cwd: helperProjectDir,
      timeoutMs: 60_000,
    });
  }

  if (!fs.existsSync(projectFile)) {
    throw new Error('The project of the iPhone app is missing: ios-helper/SidelinkHelper, with SidelinkHelper.xcodeproj or project.yml.');
  }

  const exportOptionsPlist = process.env.SIDELINK_HELPER_EXPORT_OPTIONS_PLIST
    ? path.resolve(process.env.SIDELINK_HELPER_EXPORT_OPTIONS_PLIST)
    : path.join(helperProjectDir, 'ExportOptions.plist');

  if (!fs.existsSync(exportOptionsPlist)) {
    throw new Error(`This file is missing: ${exportOptionsPlist}`);
  }

  const root = process.cwd();
  const output = getBuiltHelperIpaPath();
  const scripts = loadPairScripts(root);
  if (fs.existsSync(output) !== fs.existsSync(scripts.getProvenancePath(output))) {
    throw new Error(`${path.dirname(output)} holds only one of SidelinkHelper.ipa and SidelinkHelper.provenance.json. Move it away and try again.`);
  }
  const sources = { projectDir: helperProjectDir, exportOptionsPath: exportOptionsPlist };
  const sourceHash = scripts.computeHelperSourceHash(root, sources);

  await fsPromises.mkdir(path.dirname(output), { recursive: true });
  const work = await fsPromises.mkdtemp(path.join(path.dirname(output), '.build-'));
  try {
    const made = path.join(work, 'SidelinkHelper.ipa');
    const selectedTeamId = await exportHelperIpa(made, { projectFile, scheme, exportOptionsPlist }, teamId, fallbackTeamIds);
    scripts.writeHelperProvenance(root, made, 'development-signed', sourceHash, sources);
    scripts.promoteHelperReleasePair(output, made, () => {
      if (!scripts.verifyHelperProvenance(root, output, undefined, sourceHash)) throw new Error('The finished app and its receipt do not belong together.');
    });
    return selectedTeamId;
  } finally {
    await fsPromises.rm(work, { recursive: true, force: true });
  }
}

/** Has Xcode make this file, with one team after the other, and says which one it took. Everything else stays beside the file. */
async function exportHelperIpa(
  made: string,
  { projectFile, scheme, exportOptionsPlist }: { projectFile: string; scheme: string; exportOptionsPlist: string },
  teamId: string | undefined,
  fallbackTeamIds: string[],
): Promise<string | null> {
  const archivePath = path.join(path.dirname(made), 'SidelinkHelper.xcarchive');
  const exportDir = path.join(path.dirname(made), 'export');
  await fsPromises.mkdir(exportDir);

  const candidates = dedupeTeamIds([
    normalizeTeamId(teamId),
    ...fallbackTeamIds.map((value) => normalizeTeamId(value)),
  ]);
  const candidateList: Array<string | undefined> = candidates.length > 0
    ? candidates
    : [undefined];

  let lastError: Error | null = null;
  let selectedTeamId: string | null = null;

  for (let i = 0; i < candidateList.length; i += 1) {
    const candidate = candidateList[i];
    const env = buildCommandEnv(candidate ? { SIDELINK_TEAM_ID: String(candidate) } : undefined);

    try {
      await runCommandStrict('xcodebuild', {
        args: [
          '-project', projectFile,
          '-scheme', scheme,
          '-configuration', 'Release',
          '-destination', 'generic/platform=iOS',
          '-archivePath', archivePath,
          '-allowProvisioningUpdates',
          'archive',
        ],
        env,
        timeoutMs: 10 * 60_000,
      });

      await runCommandStrict('xcodebuild', {
        args: [
          '-exportArchive',
          '-archivePath', archivePath,
          '-exportPath', exportDir,
          '-exportOptionsPlist', exportOptionsPlist,
          '-allowProvisioningUpdates',
        ],
        env,
        timeoutMs: 10 * 60_000,
      });

      selectedTeamId = candidate ?? null;
      lastError = null;
      break;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      lastError = err instanceof Error ? err : new Error(message);
      const hasNext = i < candidateList.length - 1;
      const isAboutTeam = isTeamResolutionBuildError(message);
      if (!hasNext || !isAboutTeam) throw isAboutTeam && candidate ? teamError(candidate, message) : lastError;
    }
  }

  if (lastError) {
    throw lastError;
  }

  const exportEntries = await fsPromises.readdir(exportDir);
  const ipaName = exportEntries.find((entry) => entry.toLowerCase().endsWith('.ipa'));
  if (!ipaName) {
    throw new Error('Xcode finished, but made no app file.');
  }

  await fsPromises.rename(path.join(exportDir, ipaName), made);

  return selectedTeamId;
}

export async function importHelperIpaIntoLibrary(ctx: AppContext, helperIpaPath: string) {
  const targetPath = path.join(ctx.uploadDir, `helper-${randomUUID()}.ipa`);
  await fsPromises.mkdir(ctx.uploadDir, { recursive: true });
  await fsPromises.copyFile(helperIpaPath, targetPath);
  return ctx.ipas.processUpload(targetPath, 'SidelinkHelper.ipa');
}

// ─── Doctor / Diagnostics ────────────────────────────────────────────

export async function buildHelperDoctorSnapshot(ctx: AppContext) {
  const helperIpaPath = getHelperIpaPath();
  const helperProjectDir = process.env.SIDELINK_HELPER_PROJECT_DIR
    ? path.resolve(process.env.SIDELINK_HELPER_PROJECT_DIR)
    : path.join(process.cwd(), 'ios-helper', 'SidelinkHelper');
  const xcodeProjectPath = path.join(helperProjectDir, 'SidelinkHelper.xcodeproj');
  const projectYmlPath = path.join(helperProjectDir, 'project.yml');

  const hasXcodebuild = process.platform === 'darwin' ? await commandExists('xcodebuild') : false;
  const hasXcodegen = process.platform === 'darwin' ? await commandExists('xcodegen') : false;
  const resolvedTeam = await resolveHelperTeamId(ctx, undefined, keptSigningTeams);
  const appleRuntime = await diagnoseAppleRuntime();
  const pairing = getHelperPairingState(ctx);

  return {
    platform: process.platform,
    helperIpaPath,
    helperIpaExists: fs.existsSync(helperIpaPath),
    helperProjectDir,
    xcodeProjectExists: fs.existsSync(xcodeProjectPath),
    projectYmlExists: fs.existsSync(projectYmlPath),
    hasXcodebuild,
    hasXcodegen,
    appleAuthReady: appleRuntime.ready,
    appleAuthError: appleRuntime.error ?? null,
    appleRuntime,
    helperPaired: pairing.paired,
    helperTokenSource: pairing.tokenSource,
    helperPairedAt: pairing.pairedAt,
    pairingCodeExpiresAt: pairing.pairingCodeExpiresAt,
    pairingCodeActive: pairing.pairingCodeActive,
    detectedTeamId: resolvedTeam.teamId,
    detectedTeamIdSource: resolvedTeam.source,
  };
}
