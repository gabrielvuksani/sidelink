// ─── Provisioning Service ────────────────────────────────────────────
// Orchestrates the full provisioning flow by delegating to focused modules:
//   DeviceRegistrar  — device UDID registration
//   AppIdManager     — App ID creation & bundle ID generation
//   CertificateManager — development certificate lifecycle
//   ProfileManager   — provisioning profile caching & creation
//
// This file is the single entry point consumed by the pipeline.

import type {
  AppleAccount,
  AppIdRecord,
  CertificateRecord,
  ProvisioningProfileRecord,
  DeviceRegistration,
  BundleIdStrategy,
} from '../../shared/types';
import {
  AppleDeveloperServicesClient,
  CertificateManager,
} from '../apple';
import { inLine, type AppleUse } from '../apple/apple-line';
import { askingFirst } from '../apple/developer-services';
import type { Press } from '../apple/press';
import type { Database } from '../state/database';
import type { LogService } from './log-service';
import { CertificateMissingError, CertificatePausedError, ProfileWithoutCertificateError, ProvisioningError, ShortProfileError, describeError, didAppleRefuse, keptByOldCertificate, wasNeverAsked } from '../utils/errors';
import { DeviceRegistrar } from './device-registrar';
import { AppIdManager } from './app-id-manager';
import { ProfileManager } from './profile-manager';
import { randomUUID } from 'node:crypto';

// ─── Types ──────────────────────────────────────────────────────────

export interface ExtensionProvisioningEntry {
  originalBundleId: string;
  effectiveBundleId: string;
  appId: AppIdRecord;
  profile: ProvisioningProfileRecord;
}

export interface ProvisioningResult {
  certificate: CertificateRecord;
  profile: ProvisioningProfileRecord;
  appId: AppIdRecord;
  deviceRegistration: DeviceRegistration;
  effectiveBundleId: string;
  teamId: string;
  extensionProfiles: ExtensionProvisioningEntry[];
}

const lastPart = (bundleId: string) => bundleId.split('.').pop() || 'ext';

/** What an extension is called once its app is called `bundleId`. Matches the rewriting in rewriteBundleIdentifiers. */
const extensionIdentifier = (originalBundleId: string, bundleId: string, extension: string) => (
  extension.startsWith(`${originalBundleId}.`) ? bundleId + extension.slice(originalBundleId.length) : `${bundleId}.${lastPart(extension)}`
);

// ─── Service ────────────────────────────────────────────────────────

export class ProvisioningService {
  private deviceRegistrar: DeviceRegistrar;
  private appIdManager: AppIdManager;
  private profileManager: ProfileManager;

  constructor(
    private db: Database,
    private logs: LogService,
  ) {
    this.deviceRegistrar = new DeviceRegistrar(db);
    this.appIdManager = new AppIdManager(db, logs);
    this.profileManager = new ProfileManager(db);
  }

  /** Finds out from Apple's list whether a certificate it was asked to end is gone. */
  async checkCertificates(client: AppleDeveloperServicesClient, accountId: string, teamId: string): Promise<void> {
    await new CertificateManager(this.db, client, this.logs).settle(accountId, teamId);
  }

  /** Which identifier an app gets on a phone. It asks nobody and saves nothing. */
  private identifierFor(accountId: string, teamId: string, deviceUdid: string, originalBundleId: string, strategy: BundleIdStrategy) {
    const saved = this.db.getBundleIdMapping(accountId, teamId, deviceUdid, originalBundleId);
    // An identifier Apple never confirmed can still give way to another choice.
    const confirmed = saved !== null && this.db.listAppIds(accountId, teamId).some(app => app.bundleId === saved.effectiveBundleId);
    const mapping = saved && (confirmed || saved.strategy === strategy) ? saved : null;
    return { saved, confirmed, bundleId: this.appIdManager.resolveBundleId(originalBundleId, teamId, strategy, mapping) };
  }

  /**
   * How many App IDs an install of this app on these phones would make, as far as SideLink knows.
   * It goes by the same identifiers as the install itself. Null while the team is not known.
   */
  countNewAppIds(
    account: Pick<AppleAccount, 'id' | 'teamId'>, deviceUdids: string[], originalBundleId: string, extensionBundleIds: string[], strategy: BundleIdStrategy,
  ): number | null {
    const { id: accountId, teamId } = account;
    if (!teamId) return null;
    const needed = new Set(deviceUdids.flatMap((deviceUdid) => {
      const { bundleId } = this.identifierFor(accountId, teamId, deviceUdid, originalBundleId, strategy);
      return [bundleId, ...extensionBundleIds.map((extension) => extensionIdentifier(originalBundleId, bundleId, extension))];
    }));
    for (const { bundleId } of this.db.listAppIds(accountId, teamId)) needed.delete(bundleId);
    return needed.size;
  }

  /**
   * Full provisioning flow for installing an app.
   * Accepts a pre-authenticated developer services client. A job says what it uses and whose
   * press it is, and `mayChange` stops it before the next change at Apple when nobody wants it any more.
   */
  async provision(
    appleClient: AppleDeveloperServicesClient,
    account: AppleAccount,
    deviceUdid: string,
    deviceName: string,
    originalBundleId: string,
    appName: string,
    effectiveMainBundleId?: string,
    extensionOriginalBundleIds?: string[],
    options?: { bundleIdStrategy?: BundleIdStrategy; requireExpiryAfter?: string; use?: AppleUse; press?: Press; mayChange?: () => void | Promise<void> },
  ): Promise<ProvisioningResult> {
    const client = askingFirst(appleClient, options?.mayChange ?? (() => {}));
    const teamId = account.teamId;
    if (!teamId) {
      throw new ProvisioningError(
        'NO_TEAM_ID',
        'SideLink does not know the team of this Apple Account yet. Sign in to Apple again.',
      );
    }

    const inTurn = <T>(ask: () => Promise<T>) => inLine(account.id, teamId, ask);

    // ── Step 1: Register device ───────────────────────────────────

    const deviceReg = await inTurn(() => this.deviceRegistrar.ensureRegistered(
      client, account.id, teamId, deviceUdid, deviceName,
    ));

    const strategy = options?.bundleIdStrategy ?? 'deterministic';
    const { saved, confirmed, ...chosen } = this.identifierFor(account.id, teamId, deviceUdid, originalBundleId, strategy);
    const bundleId = effectiveMainBundleId ?? chosen.bundleId;

    // Saved before Apple is asked. If the answer gets lost, the next try uses
    // the same identifier instead of spending another of the week's ten.
    this.db.saveBundleIdMapping({
      id: saved?.id ?? randomUUID(), createdAt: saved?.createdAt ?? new Date().toISOString(),
      accountId: account.id, teamId, deviceUdid, originalBundleId,
      effectiveBundleId: bundleId, strategy, displayName: appName,
    });

    // ── Step 2: Get or create App IDs ─────────────────────────────

    const ensureAppId = (original: string, name: string, identifier: string) => {
      // From here on nobody deletes it until the job is over.
      options?.use?.bundleIds.add(identifier);
      return inTurn(() => this.appIdManager.ensureAppId(client, account.id, teamId, original, name, identifier));
    };
    const appId = await ensureAppId(originalBundleId, appName, bundleId).catch(error => {
      // It belongs to someone else, so the next try has to choose again.
      if (!confirmed && error instanceof ProvisioningError && error.code === 'APP_ID_CONFLICT') {
        this.db.deleteBundleIdMapping(account.id, teamId, deviceUdid, originalBundleId);
      }
      throw error;
    });

    // ── Step 3: Certificate and profiles ──────────────────────────

    const certManager = new CertificateManager(this.db, client, this.logs, options?.use, options?.press);
    let certificate!: CertificateRecord;
    // Whether Apple has shown during this attempt that the certificate is still there.
    let isProven = false;
    let isProfileRefused = false;
    let mayBeShort = false;
    const issue = async (newProfile = false) => {
      const saved = this.db.getActiveCertificate(account.id, teamId)?.id;
      certificate = await certManager.ensureCertificate(account.id, teamId, options?.requireExpiryAfter);
      isProven = certificate.id !== saved || certManager.hasShown(certificate.id) || newProfile;
      const ensureProfile = async (target: AppIdRecord, mustBeNew = false) => {
        const savedProfile = this.db.getActiveProfile(account.id, target.id)?.id;
        const profile = await inTurn(() => this.profileManager.ensureProfile(
          client, account.id, teamId, target, certificate, deviceReg, options?.requireExpiryAfter, mustBeNew, mayBeShort,
        )).catch((error) => {
          isProfileRefused = didAppleRefuse(error);
          throw error;
        });
        // Made just now, and Apple put the certificate into it. Any other one can be older than that.
        if (mustBeNew && profile.id !== savedProfile) this.db.noteCertificateSeen(certificate.id);
        return profile;
      };
      const profile = await ensureProfile(appId, newProfile);

      const extensionProfiles: ExtensionProvisioningEntry[] = [];
      for (const extOrigBid of extensionOriginalBundleIds ?? []) {
        const extLeaf = lastPart(extOrigBid);
        const effectiveExtBundleId = extensionIdentifier(originalBundleId, appId.bundleId, extOrigBid);
        const extAppId = await ensureAppId(extOrigBid, `${appName} ${extLeaf}`, effectiveExtBundleId);
        extensionProfiles.push({
          originalBundleId: extOrigBid,
          effectiveBundleId: effectiveExtBundleId,
          appId: extAppId,
          profile: await ensureProfile(extAppId),
        });
      }
      return { profile, extensionProfiles };
    };

    const issueProven = async () => {
      const first = await issue();
      // Nothing has shown yet that nobody ended the certificate in the meantime. When the list
      // does not tell, a profile does that Apple makes now, because it holds every certificate
      // the team has. One that Apple hands out again can be from before.
      const standing = isProven ? 'there' : await certManager.check(certificate);
      return standing === 'there' ? first : issue(standing !== 'gone');
    };

    // What changes during this attempt. Not by the time, because somebody can set the clock.
    const endedBefore = new Set(this.db.listCertificateOwnership(account.id).filter(own => own.endedAtApple).map(own => own.id));
    const profileBefore = this.db.getActiveProfile(account.id, appId.id)?.id;
    let issued: Awaited<ReturnType<typeof issue>>;
    try {
      issued = await issueProven();
    } catch (error) {
      let canTryAgain = false;
      if (error instanceof ProfileWithoutCertificateError || isProfileRefused) {
        // Another job may have replaced it already.
        const isReplaced = this.db.getActiveCertificate(account.id, teamId)?.id !== certificate.id;
        const standing = isReplaced ? 'gone' : await certManager.check(certificate, error instanceof ProfileWithoutCertificateError && error.isNew);
        if (standing === 'unknown') certManager.noteNotShown(account.id, teamId);
        // SideLink can have another one. Nobody is asked to do anything before that one is missing too.
        const isMissing = standing === 'unknown' && !!this.db.getCertificateInUse(account.id, teamId)?.notSeenSince;
        if (isMissing && isProfileRefused) throw new CertificateMissingError('Apple no longer shows SideLink’s signing certificate, and gave no profile for this app.', describeError(error));
        if (isMissing) throw new CertificateMissingError('Apple no longer shows SideLink’s signing certificate.');
        canTryAgain = standing === 'gone' || standing === 'unknown';
      } else if (error instanceof ShortProfileError) {
        // Apple may end a profile with an older certificate, and SideLink cannot always end
        // that one now. Nothing is signed with it, so a short profile that helps the app is taken.
        const helps = error.expiresAt > (options?.requireExpiryAfter ? Date.parse(options.requireExpiryAfter) : Date.now());
        const older = await certManager.retireReplaced(certificate, endedBefore, error).catch(failure => {
          // One press too many ends no certificate, but what helps the app is taken all the same.
          if (failure instanceof CertificatePausedError ? !helps : wasNeverAsked(failure) || (!helps && !error.isNew)) throw failure;
          // Whatever became of the question, the older certificate is why the app does not last longer.
          if (!helps) throw keptByOldCertificate(failure);
          return 'there' as const;
        });
        mayBeShort = older !== 'gone';
        canTryAgain = older === 'gone' || helps;
        if (!canTryAgain && older === 'none') throw new ShortProfileError(error.expiresAt, false);
      }
      if (!canTryAgain) throw error;
      issued = await issueProven();
    }
    const { profile, extensionProfiles } = issued;
    if (profile.id !== profileBefore) certManager.noteNewProfile(account.id, teamId, profile.expiresAt);

    return {
      certificate,
      profile,
      appId,
      deviceRegistration: deviceReg,
      effectiveBundleId: appId.bundleId,
      teamId,
      extensionProfiles,
    };
  }
}
