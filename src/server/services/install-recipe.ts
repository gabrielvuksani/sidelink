import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { installAgainText, isEndKnown, whatHelps } from '../../shared/renewal-due';
import type { InstallAgainReason, InstallJob, InstallRecipe, InstalledApp, InstalledVersion, IpaArtifact } from '../../shared/types';
import type { Database } from '../state/database';
import type { InstallPipelineParams } from '../utils/idempotency';
import { AppError } from '../utils/errors';
import { isFileGone } from '../utils/paths';

export const RENEWAL_REVIEW_MESSAGE = 'SideLink cannot renew this app yet. Review its settings once on your computer.';

export const MISSING_FILE_MESSAGE = 'SideLink no longer has the file this app was installed from. Upload the same file again.';

type Blocked = Parameters<typeof whatHelps>[0];

/** What the owner has to do before SideLink can renew this app. */
export function renewalBlockedMessage(app: Blocked): string {
  return app.mustInstallAgain ? installAgainText(app.mustInstallAgain) : app.sourceFileMissing ? MISSING_FILE_MESSAGE : RENEWAL_REVIEW_MESSAGE;
}

/** Why an app with this message can only be installed again, or null when the message says something else. */
export function installAgainReasonIn(message: string | null): InstallAgainReason | null {
  return (['account-gone', 'other-team', 'unclear-team'] as const).find(reason => installAgainText(reason) === message) ?? null;
}

/** Whether this message is what `renewalBlockedMessage` says. */
export function isRenewalBlockedMessage(message: string): boolean {
  return message === RENEWAL_REVIEW_MESSAGE || message === MISSING_FILE_MESSAGE || installAgainReasonIn(message) !== null;
}

export class ReviewAlreadyDoneError extends AppError {
  constructor() {
    super('REVIEW_ALREADY_DONE', 'This app has already been reviewed. Reload the page to see where it stands.', 409);
  }
}

export class InstallRepairRequiredError extends AppError {
  constructor(message = RENEWAL_REVIEW_MESSAGE) {
    super('INSTALL_REPAIR_REQUIRED', message, 409);
  }
}

/** Ends a request or a task for an app that SideLink cannot renew as it is. */
export function renewalBlockedError(app: Blocked): AppError {
  const message = renewalBlockedMessage(app);
  return whatHelps(app) === 'review' ? new InstallRepairRequiredError(message) : new AppError('RENEWAL_BLOCKED', message, 409);
}

const nonempty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** Persisted JSON is untrusted: unknown versions and incomplete intent require repair. */
export function parseInstallRecipe(value: unknown): InstallRecipe | null {
  try {
    const r: unknown = typeof value === 'string' ? JSON.parse(value) : value;
    if (!record(r) || r.version !== 1 || r.entitlementPolicy !== 'profile-constrained-v1') return null;
    if (!['accountId', 'teamId', 'deviceUdid', 'originalBundleId', 'effectiveBundleId', 'displayName'].every(k => nonempty(r[k]))) return null;
    if (r.bundleIdStrategy !== 'deterministic' && r.bundleIdStrategy !== 'randomized') return null;
    if (typeof r.includeExtensions !== 'boolean' || (r.customDisplayName !== null && !nonempty(r.customDisplayName))) return null;
    if (!Array.isArray(r.extensions) || r.extensions.some(e => !record(e) || !nonempty(e.originalBundleId) || !nonempty(e.effectiveBundleId))) return null;
    if (!r.includeExtensions && r.extensions.length > 0) return null;
    if (new Set(r.extensions.map(e => e.originalBundleId)).size !== r.extensions.length
      || new Set(r.extensions.map(e => e.effectiveBundleId)).size !== r.extensions.length) return null;
    const a = r.artifact;
    if (!record(a) || !nonempty(a.ipaId) || !nonempty(a.bundleVersion) || !nonempty(a.bundleShortVersion)
      || typeof a.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(a.sha256)) return null;
    return structuredClone(r) as unknown as InstallRecipe;
  } catch {
    return null;
  }
}

/**
 * What a renewal needs to know, from the job, the file and what Apple gave. Whoever reads it later
 * goes by parseInstallRecipe, so nothing is saved that it would not take.
 */
export function makeInstallRecipe(
  job: InstallJob, ipa: IpaArtifact, artifactSha256: string, displayName: string,
  issued: Pick<InstallRecipe, 'teamId' | 'effectiveBundleId' | 'extensions'>,
): InstallRecipe {
  const recipe = parseInstallRecipe({
    version: 1, accountId: job.accountId, teamId: issued.teamId, deviceUdid: job.deviceUdid,
    originalBundleId: ipa.bundleId, effectiveBundleId: issued.effectiveBundleId,
    bundleIdStrategy: job.bundleIdStrategy, includeExtensions: job.includeExtensions,
    extensions: issued.extensions, customDisplayName: job.customDisplayName, displayName,
    entitlementPolicy: 'profile-constrained-v1',
    artifact: { ipaId: ipa.id, sha256: artifactSha256, bundleVersion: ipa.bundleVersion, bundleShortVersion: ipa.bundleShortVersion },
  } satisfies InstallRecipe);
  if (!recipe) throw new AppError('APP_NOT_RENEWABLE', 'SideLink could not renew this app later, because something it has to remember for that is missing. Upload the file again, or get the app from another source.');
  return recipe;
}

/** The saved settings of an app, also when the file they name was deleted. */
export function savedRecipeOf(app: InstalledApp): InstallRecipe | null {
  const recipe = parseInstallRecipe(app.installRecipe);
  if (!recipe || recipe.accountId !== app.accountId || recipe.deviceUdid !== app.deviceUdid
    || recipe.effectiveBundleId !== app.bundleId || recipe.originalBundleId !== app.originalBundleId
    || recipe.displayName !== app.appName) return null;
  return recipe;
}

/** What a renewal can use as it is. */
export function recipeForInstalledApp(app: InstalledApp): InstallRecipe | null {
  const recipe = savedRecipeOf(app);
  return recipe?.artifact.ipaId === app.ipaId ? recipe : null;
}

/**
 * Which version is on the phone. Versions of SideLink that saved no settings
 * saved only the build number.
 */
export function installedVersion(app: Pick<InstalledApp, 'installRecipe' | 'appVersion'>): InstalledVersion {
  const artifact = parseInstallRecipe(app.installRecipe)?.artifact;
  return artifact ? { version: artifact.bundleShortVersion, build: artifact.bundleVersion } : { version: null, build: app.appVersion };
}

export function describeVersion({ version, build }: InstalledVersion): string {
  return version === null ? `build ${build}` : `version ${version} (build ${build})`;
}

export function isSameVersion(app: InstalledApp, ipa: Pick<IpaArtifact, 'bundleId' | 'bundleVersion' | 'bundleShortVersion'>): boolean {
  const installed = installedVersion(app);
  return ipa.bundleId === app.originalBundleId && ipa.bundleVersion === installed.build
    && (installed.version === null || ipa.bundleShortVersion === installed.version);
}

/** What the database knows about an app beside its own row. */
export interface RenewalFacts {
  /** The team its Apple Account uses now. Null when that account is no longer there, and empty when nobody knows it yet. */
  accountTeam: string | null;
  /** The teams of the certificate and the profile it was signed with, as far as they are still known. */
  signedBy: Array<string | null>;
  isFileGone: boolean;
  /** Another file lies in the place of its own. `IpaService.checkFileOf` found that out. */
  otherFile: { isSameVersion: boolean } | null;
}

/**
 * The one answer to "can SideLink renew this app as it is, and if not, what helps?". The database gives it with
 * every app, so Apps, Today, the phone, the review and the scheduler all read the same one, and a task reads it
 * again right before it asks Apple for anything. What takes time to find out is noted when it is found.
 */
export function answerRenewal(app: InstalledApp, facts: RenewalFacts): Required<Blocked> {
  const recipe = savedRecipeOf(app);
  // For an app of an older version only its certificate and its profile say who signed it. When nothing does, nobody knows.
  const teams = new Set([recipe?.teamId, ...facts.signedBy].filter(nonempty));
  const isOtherTeam = nonempty(facts.accountTeam) && teams.size === 1 && !teams.has(facts.accountTeam);
  const mustInstallAgain = facts.accountTeam === null ? 'account-gone' : teams.size > 1 ? 'unclear-team' : isOtherTeam ? 'other-team' : null;
  const isFileLost = facts.isFileGone || facts.otherFile?.isSameVersion === false;
  return {
    mustInstallAgain,
    sourceFileMissing: isFileLost && recipe !== null,
    renewalRepairRequired: mustInstallAgain !== null || isFileLost || facts.otherFile !== null || !recipeForInstalledApp(app) || !isEndKnown(app),
  };
}

/** One resolver for manual/scheduled refresh, reactivation, and their retries. */
export function resolveInstalledCommand(db: Database, params: InstallPipelineParams): InstallPipelineParams {
  if (!params.installedAppId || params.operation === 'repair') return params;
  const app = db.getInstalledApp(params.installedAppId);
  if (!app) throw new InstallRepairRequiredError('SideLink no longer has the settings of this app.');
  if (params.accountId !== app.accountId || params.deviceUdid !== app.deviceUdid || params.ipaId !== app.ipaId) {
    throw new InstallRepairRequiredError('This renewal does not fit the app that is installed. Review its settings first.');
  }
  // Without its account a task for it cannot even be saved.
  if (app.mustInstallAgain === 'account-gone') throw renewalBlockedError(app);
  const recipe = recipeForInstalledApp(app);
  // Admission remains durable for legacy records. Validation either records an
  // honest no-op or fails with repair guidance before authentication/device I/O.
  if (!recipe) return params;
  return {
    ...params,
    includeExtensions: recipe.includeExtensions,
    bundleIdStrategy: recipe.bundleIdStrategy,
    customDisplayName: recipe.customDisplayName ?? undefined,
  };
}

export async function hashArtifact(filePath: string): Promise<string> {
  if (isFileGone(filePath)) throw new AppError('APP_FILE_GONE', 'The file of this app is no longer on the computer. Delete it in Library and upload it again.', 409);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest('hex');
}

/** Whether this is the file an app with these settings was installed from. */
export function isFileOf(recipe: InstallRecipe, ipa: IpaArtifact, sha256: string): boolean {
  const extensions = recipe.includeExtensions ? ipa.extensions.map(e => e.bundleId).sort() : [];
  const selected = recipe.extensions.map(e => e.originalBundleId).sort();
  return recipe.artifact.ipaId === ipa.id && recipe.artifact.sha256 === sha256
    && recipe.originalBundleId === ipa.bundleId && recipe.artifact.bundleVersion === ipa.bundleVersion
    && recipe.artifact.bundleShortVersion === ipa.bundleShortVersion
    && JSON.stringify(selected) === JSON.stringify(extensions);
}
