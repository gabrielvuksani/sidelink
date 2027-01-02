// ─── App ID Manager ──────────────────────────────────────────────────
// Finds or creates App IDs at Apple, and chooses bundle identifiers.

import { v4 as uuid } from 'uuid';
import crypto from 'node:crypto';
import type { AppIdRecord } from '../../shared/types';
import { LOG_CODES } from '../../shared/constants';
import type { AppleDeveloperServicesClient } from '../apple';
import type { Database } from '../state/database';
import type { LogService } from './log-service';
import { ProvisioningError, WeeklyAppIdLimitError, didAppleRefuse, isAppleRefusal, wasNeverAsked } from '../utils/errors';

const DAY_MS = 24 * 60 * 60 * 1000;

export class AppIdManager {
  constructor(
    private db: Database,
    private logs: LogService,
  ) {}

  /** `bundleId` is the identifier the app gets, `originalBundleId` the one it came with. */
  async ensureAppId(
    client: AppleDeveloperServicesClient,
    accountId: string,
    teamId: string,
    originalBundleId: string,
    appName: string,
    bundleId: string,
  ): Promise<AppIdRecord> {
    const save = (portalAppIdId: string, madeAt?: string) => this.db.saveAppId({
      id: uuid(), accountId, teamId, portalAppIdId, bundleId, name: appName, originalBundleId,
      createdAt: new Date().toISOString(),
    }, madeAt);
    const findAtApple = async () => (await client.listAppIds(teamId)).find(app => app.identifier === bundleId && app.appIdId);

    // Apple's list decides. Apple may have dropped or replaced a registration
    // saved here, or have one this computer never saw.
    const atApple = await findAtApple();
    if (atApple) return save(atApple.appIdId);

    // Without an answer to an earlier try it can be there already, and then Apple
    // calls it taken. It is still the one SideLink asked for.
    const askedEarlier = this.db.isAppIdAsked(accountId, teamId, bundleId, new Date(Date.now() - DAY_MS).toISOString());
    const saved = this.db.listAppIds(accountId, teamId).find(app => app.bundleId === bundleId);

    // How many are allowed is up to Apple. SideLink only counts what it made.
    const before = this.db.noteAppIdAsked(accountId, teamId, bundleId);
    const askedAt = new Date().toISOString();

    // Apple requires names to contain only alphanumeric characters and spaces.
    const sanitizedName = `SL ${appName}`.replace(/[^a-zA-Z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 50);
    let failure: unknown;
    try {
      return save((await client.createAppId(teamId, bundleId, sanitizedName)).appIdId, askedAt);
    } catch (error) {
      failure = error;
    }
    const isTaken = isAppleRefusal(failure, 'appIdTaken');
    const hasMadeNothing = wasNeverAsked(failure) || didAppleRefuse(failure);
    // Also when it is taken: then it was there already, and only an earlier request can have made it.
    if (hasMadeNothing && before) this.db.putBackAppIdAsked(accountId, teamId, bundleId, before);
    if (hasMadeNothing && !isTaken) {
      if (!askedEarlier) this.db.dropAppIdAsked(accountId, teamId, bundleId);
      throw isAppleRefusal(failure, 'appIdLimit') ? new WeeklyAppIdLimitError() : failure;
    }

    // Another job made it a moment ago, or Apple made it and the answer was lost. That
    // nobody knows what is on the list is not the same as not being on it.
    let isListRead = true;
    const forgetThisTry = () => { if (isTaken && !askedEarlier) this.db.dropAppIdAsked(accountId, teamId, bundleId); };
    const made = await findAtApple().catch(error => {
      isListRead = false;
      if (!wasNeverAsked(error)) return undefined;
      forgetThisTry();
      throw error;
    });
    if (made) {
      this.logs.warn(LOG_CODES.APP_ID_CREATED, `App ID ${bundleId} already exists at Apple. SideLink uses it`);
      // The list had none a moment ago, so this request made it, unless Apple said that it was there.
      return save(made.appIdId, isTaken ? undefined : askedAt);
    }
    forgetThisTry();
    // Apple's list is late, and says itself that the App ID is still there.
    if (isTaken && saved) return saved;
    if (isTaken && !askedEarlier && isListRead) {
      throw new ProvisioningError(
        'APP_ID_CONFLICT',
        `Apple says the App ID ${bundleId} is taken, but does not list it for this Apple Account. `
        + 'It may belong to another team.',
      );
    }
    throw new ProvisioningError(
      'APP_ID_NOT_LISTED',
      'Apple does not show yet whether it made the App ID for this app. Try again in a few minutes. SideLink then uses the same one.',
    );
  }

  /**
   * Generate a SideLink-namespaced bundle ID from the original.
   * Format: com.sidelink.<leaf>.<hash>
   */
  generateBundleId(originalBundleId: string, teamId: string): string {
    const hash = crypto
      .createHash('sha1')
      .update(`${teamId}:${originalBundleId}`)
      .digest('hex')
      .slice(0, 8);

    const parts = originalBundleId.split('.');
    const leaf = parts[parts.length - 1]?.replace(/[^a-zA-Z0-9]/g, '') || 'app';

    return `com.sidelink.${leaf}.${hash}`;
  }

  /**
   * A random bundle ID for this app. The one it came with belongs to its developer, and Apple registers
   * each one for a single team. It is saved with the app, so a renewal uses the same one again.
   * Format: com.<teamId-prefix>.sl<random-hex>
   */
  generateRandomizedBundleId(teamId: string): string {
    const rand = crypto.randomBytes(5).toString('hex');
    const prefix = teamId.slice(0, 6).toLowerCase().replace(/[^a-z0-9]/g, 'x');
    return `com.${prefix}.sl${rand}`;
  }

  /**
   * Resolve the effective bundle ID based on strategy.
   * For 'randomized', checks for existing mapping first to reuse the same ID on refresh.
   */
  resolveBundleId(
    originalBundleId: string,
    teamId: string,
    strategy: 'deterministic' | 'randomized',
    existingMapping?: { effectiveBundleId: string } | null,
  ): string {
    if (existingMapping) {
      return existingMapping.effectiveBundleId;
    }
    if (strategy === 'randomized') {
      return this.generateRandomizedBundleId(teamId);
    }
    return this.generateBundleId(originalBundleId, teamId);
  }
}
