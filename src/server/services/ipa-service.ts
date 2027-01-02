// ─── IPA Service ────────────────────────────────────────────────────
// Handles IPA upload, parsing, metadata extraction, and storage.

import path from 'node:path';
import { statSync } from 'node:fs';
import fs from 'node:fs/promises';
import { v4 as uuid } from 'uuid';
import { withAppFile, type AppFile } from '../utils/app-file';
import { AppFileError } from '../utils/errors';
import { parsePlistBuffer, parseMobileProvision } from '../utils/plist';
import type { InstalledApp, IpaArtifact } from '../../shared/types';
import type { Database } from '../state/database';
import { describeLeftOut, findOtherApps } from '../signing/parts';
import { hashArtifact, isFileOf, recipeForInstalledApp, savedRecipeOf } from './install-recipe';
import { stampOf } from '../utils/paths';
import { notifyInstalledAppsChanged } from './installed-app-events';

/** A name of nothing but spaces is none. */
const words = (value: unknown, otherwise: string) => (String(value ?? '').trim() ? String(value) : otherwise);
const NO_NAME = 'Unknown';
/** An older SideLink could save such a name. */
const named = (ipa: IpaArtifact): IpaArtifact => ({ ...ipa, bundleName: words(ipa.bundleName, NO_NAME) });

/** What an app says about itself. Library keeps it, and an install looks whether it is still true. */
async function describeApp(app: AppFile) {
  // Stops at a file with no app, or with more than one.
  const info = await app.readInfo();
  // Scan for app extensions (PlugIns/*.appex)
  const extensions: IpaArtifact['extensions'] = [];
  for (const file of app.files) {
    if (/^Payload\/[^/]+\.app\/PlugIns\/[^/]+\.appex\/Info\.plist$/.test(file)) {
      try {
        const extPlist = parsePlistBuffer(await app.read(file));
        const extBundleId = String(extPlist['CFBundleIdentifier'] || '');
        const extName = String(
          extPlist['CFBundleDisplayName'] || extPlist['CFBundleName'] || '',
        );
        if (extBundleId) {
          extensions.push({ bundleId: extBundleId, name: extName || extBundleId.split('.').pop() || 'Extension' });
        }
      } catch { /* skip unparseable extension */ }
    }
  }
  return {
    info, extensions,
    bundleId: String(info['CFBundleIdentifier'] || ''),
    bundleName: words(info['CFBundleDisplayName'], words(info['CFBundleName'], NO_NAME)),
    bundleVersion: words(info['CFBundleVersion'], '1'),
    bundleShortVersion: words(info['CFBundleShortVersionString'], '1.0'),
  };
}

const RECONNECT_AGAIN_MS = 60_000;

/** Two files with the same of these are the same app. */
const identityOf = (app: Pick<IpaArtifact, 'bundleId' | 'bundleVersion' | 'bundleShortVersion' | 'extensions'>) => (
  JSON.stringify([app.bundleId, app.bundleVersion, app.bundleShortVersion, (app.extensions ?? []).map(({ bundleId }) => bundleId).sort()]));

/** Null when it is not there or cannot be read right now. */
function sizeOf(file: string): number | null {
  try {
    return statSync(file).size;
  } catch {
    return null;
  }
}

export class IpaService {
  constructor(
    private db: Database,
    private uploadDir: string,
  ) {}

  /** An app file belongs to the folder SideLink uses now, whatever path was saved. */
  private placeOf(ipa: IpaArtifact): string {
    return path.join(this.uploadDir, ipa.filename);
  }

  /**
   * Puts the saved paths right, once at every start. They are complete, so in a copy of the data folder,
   * or after it was moved, they lead to the old one. A file that is not here, or not all of it, is still
   * read where it was.
   */
  findOwnFiles(): void {
    for (const ipa of this.db.listIpas()) {
      const filePath = this.placeOf(ipa);
      if (ipa.filePath !== filePath && sizeOf(filePath) === ipa.fileSize) this.db.saveIpa({ ...ipa, filePath });
    }
  }

  /**
   * Process an uploaded IPA file: parse metadata, store in DB.
   */
  async processUpload(
    filePath: string,
    originalName: string,
  ): Promise<IpaArtifact> {
    const stat = await fs.stat(filePath);
    if (stat.size === 0) throw new AppFileError('APP_FILE_BROKEN', 'This app file is empty. Download it again.');
    const ipa = await withAppFile(filePath, (app) => this.readUpload(app, filePath, originalName, stat.size));
    // All of it has come, so it may stay. What is left in the other folder goes at the next start.
    const isUnfinished = path.dirname(filePath) === path.join(this.uploadDir, 'unfinished');
    if (isUnfinished) await fs.rename(filePath, ipa.filePath = this.placeOf(ipa));
    try {
      this.addToLibrary(ipa);
    } catch (error) {
      if (isUnfinished) await fs.rename(ipa.filePath, filePath);
      throw error;
    }
    // From here on it is in Library, and nothing may fail: whoever sent the file would delete it.
    await this.reconnectApps();
    return ipa;
  }

  private async readUpload(app: AppFile, filePath: string, originalName: string, fileSize: number): Promise<IpaArtifact> {
    const { files } = app;
    const { info: infoPlist, ...described } = await describeApp(app);

    // Extract embedded provisioning profile entitlements
    let entitlements: Record<string, unknown> = {};
    const profileName = files.find((file) => /^Payload\/[^/]+\.app\/embedded\.mobileprovision$/.test(file));
    if (profileName !== undefined) {
      try {
        const provPlist = parseMobileProvision(await app.read(profileName));
        entitlements = (provPlist['Entitlements'] || {}) as Record<string, unknown>;
      } catch (err) {
        // Provisioning profile may be missing or invalid — log it for diagnostics
        console.warn('[ipa-service] Failed to parse embedded provisioning profile:', (err as Error).message);
      }
    }

    // Extract app icon (best effort)
    let iconData: string | null = null;
    const iconNames = [
      'AppIcon60x60@3x.png', 'AppIcon60x60@2x.png',
      'AppIcon76x76@2x.png', 'AppIcon.png',
      'Icon-60@3x.png', 'Icon-60@2x.png',
    ];
    for (const iconName of iconNames) {
      const icon = files.find((file) => file.endsWith(iconName));
      if (icon !== undefined) {
        iconData = (await app.read(icon)).toString('base64');
        break;
      }
    }

    // Build warnings
    const warnings: string[] = [];
    if (!described.bundleId) warnings.push('This app has no bundle ID');
    if (described.bundleName === NO_NAME) warnings.push('This app has no name');
    const leftOut = findOtherApps(files.map((file) => file.slice(app.app.length + 1)));
    if (leftOut.length > 0) warnings.push(describeLeftOut(leftOut));

    const minOs = String(infoPlist['MinimumOSVersion'] || '');
    if (minOs) {
      const major = parseInt(minOs.split('.')[0] || '0');
      if (major < 14) warnings.push(`Made for iOS ${minOs}, so it may not work well on a newer one`);
    }

    return {
      id: uuid(),
      filename: path.basename(filePath),
      originalName,
      filePath,
      fileSize,
      ...described,
      minOsVersion: minOs || null,
      iconData,
      entitlements,
      warnings,
      uploadedAt: new Date().toISOString(),
    };
  }

  private addToLibrary(ipa: IpaArtifact): void {
    // Attach previous version diff info when re-importing same bundleId
    const existing = this.db.listIpas().find(e => e.bundleId === ipa.bundleId);
    if (existing) {
      ipa.previousVersion = {
        id: existing.id,
        version: existing.bundleShortVersion,
        fileSize: existing.fileSize,
      };
    }

    this.db.saveIpa(ipa);
  }

  /**
   * Get an IPA by ID.
   */
  get(id: string): IpaArtifact | null {
    const ipa = this.db.getIpa(id);
    return ipa && named(ipa);
  }

  /**
   * Reads the file of an install once more, and stops when another one took its place on the disk
   * since the upload. The name comes from the file, because Library can have none.
   */
  async confirmFile(ipa: IpaArtifact): Promise<IpaArtifact> {
    const now = await withAppFile(ipa.filePath, describeApp);
    if (identityOf(now) !== identityOf(ipa)) {
      throw new AppFileError('APP_FILE_CHANGED', 'The file of this app was changed after you uploaded it, so SideLink does not install it. Delete it in Library and upload the app again.');
    }
    return { ...ipa, bundleName: now.bundleName };
  }

  /**
   * The checksum of the file of an app. When that is another file now than the one the app was installed from, it is
   * noted with the app, because a list cannot read whole files. The note is over when the file changes again, when
   * the app gets its own file back, and with a review.
   */
  async checkFileOf(app: InstalledApp, ipa: IpaArtifact): Promise<string> {
    const recipe = recipeForInstalledApp(app);
    // Before it is read. When it changes meanwhile, the note is about a file that is no longer there.
    const stamp = stampOf(ipa.filePath);
    const sha256 = await hashArtifact(ipa.filePath);
    if (recipe && stamp && !isFileOf(recipe, ipa, sha256)) {
      const isSameVersion = await this.confirmFile(ipa).then(() => true, () => false);
      this.db.noteOtherFile(app.id, { ipaId: ipa.id, ...stamp, isSameVersion });
    }
    return sha256;
  }

  /**
   * List all uploaded IPAs.
   */
  list(): IpaArtifact[] {
    return this.db.listIpas().map(named);
  }

  /**
   * Delete an IPA.
   */
  async delete(id: string): Promise<void> {
    const ipa = this.db.getIpa(id);
    if (!ipa) return;
    // Refuses while a job needs the file, so nothing on disk is touched before it.
    this.db.deleteIpa(id);
    await fs.unlink(this.placeOf(ipa)).catch(() => {});
    await this.reconnectApps();
  }

  private reconnectTimer: NodeJS.Timeout | undefined;

  /**
   * Gives each app whose file is gone, or is another one now, a copy of exactly its own file, when there is one.
   * It never fails, because whatever came before it is done. What could not be saved is tried again by itself.
   */
  async reconnectApps(): Promise<void> {
    clearTimeout(this.reconnectTimer);
    let hasConnected = false;
    let hasFailed = false;
    const attempt = async (work: () => void | Promise<void>) => {
      try {
        await work();
      } catch (error) {
        hasFailed = true;
        console.warn('[ipa-service] Could not connect an app to its file:', error);
      }
    };
    await attempt(async () => {
      for (const app of this.db.listAppsWithoutTheirFile()) await attempt(async () => { hasConnected = await this.giveFileBack(app) || hasConnected; });
    });
    if (hasConnected) await attempt(() => notifyInstalledAppsChanged(this.db.listInstalledApps()));
    if (hasFailed && this.db.isOpen) this.reconnectTimer = setTimeout(() => void this.reconnectApps(), RECONNECT_AGAIN_MS).unref();
  }

  private async giveFileBack(app: InstalledApp): Promise<boolean> {
    const recipe = savedRecipeOf(app);
    if (!recipe) return false;
    for (const ipa of this.db.listIpas()) {
      if (ipa.bundleId !== recipe.originalBundleId || ipa.bundleVersion !== recipe.artifact.bundleVersion
        || ipa.bundleShortVersion !== recipe.artifact.bundleShortVersion) continue;
      const sha256 = await hashArtifact(ipa.filePath).catch(() => null);
      if (sha256 !== recipe.artifact.sha256 || !this.db.getIpa(ipa.id)) continue;
      this.db.reconnectInstalledApp(app, { ...recipe, artifact: { ...recipe.artifact, ipaId: ipa.id } });
      return true;
    }
    return false;
  }
}
