// ─── Profile Manager ─────────────────────────────────────────────────
// Manages provisioning profile lifecycle: caching, creation, invalidation.

import crypto from 'node:crypto';
import { v4 as uuid } from 'uuid';
import type {
  AppIdRecord,
  CertificateRecord,
  ProvisioningProfileRecord,
  DeviceRegistration,
} from '../../shared/types';
import type { AppleDeveloperServicesClient } from '../apple';
import type { Database } from '../state/database';
import { parseMobileProvision } from '../utils/plist';
import { AppleNoAnswerError, ProfileWithoutCertificateError, ProvisioningError, ShortProfileError, didAppleRefuse, wasNeverAsked } from '../utils/errors';
import { readSchedulerConfig } from './scheduler-config';

type ProfileFault = 'certificate' | 'expiry' | 'refused' | 'other';

export class ProfileManager {
  constructor(private db: Database) {}

  async ensureProfile(
    client: AppleDeveloperServicesClient,
    accountId: string,
    teamId: string,
    appId: AppIdRecord,
    certificate: CertificateRecord,
    deviceReg: DeviceRegistration,
    requireExpiryAfter?: string,
    mustBeNew = false,
    mayBeShort = false,
  ): Promise<ProvisioningProfileRecord> {
    // Check for existing valid profile.
    // Invalidate if the device was registered AFTER the profile was created,
    // since the profile may not include the new device.
    const existing = this.db.getActiveProfile(accountId, appId.id);
    // One the phone refused is replaced once. When Apple hands out the same one again, it is not used.
    // The saved one handed out again does not show whether Apple still has the certificate either.
    const findFault = (profileData: string) => existing?.refusedAt && profileData === existing.profileData ? 'refused'
      : mustBeNew && profileData === existing?.profileData ? 'certificate'
        : this.findFault(profileData, teamId, appId.bundleId, certificate, deviceReg.udid, requireExpiryAfter, mayBeShort);
    if (
      existing
      && !mustBeNew
      && new Date(deviceReg.registeredAt) <= new Date(existing.createdAt)
      && findFault(existing.profileData) === null
    ) {
      const expiresAt = new Date(this.embeddedExpiry(existing.profileData)).toISOString();
      if (existing.expiresAt !== expiresAt) {
        const normalized = { ...existing, expiresAt };
        this.db.saveProfile(normalized);
        return normalized;
      }
      return existing;
    }

    const portalProfile = await this.refreshProfile(
      client,
      teamId,
      appId,
      findFault,
      existing?.portalProfileId,
      mustBeNew,
    );

    return this.persistProfile(accountId, teamId, appId, portalProfile);
  }

  private async refreshProfile(
    client: AppleDeveloperServicesClient,
    teamId: string,
    appId: AppIdRecord,
    findFault: (profileData: string) => ProfileFault | null,
    existingPortalProfileId: string | undefined,
    mustBeNew: boolean,
  ) {
    let unanswered: unknown = null;
    const remove = async (id: string) => {
      unanswered = await client.deleteProvisioningProfile(teamId, id).then(() => null, (error: unknown) => {
        if (wasNeverAsked(error)) throw error;
        return didAppleRefuse(error) ? null : error;
      });
    };
    // Apple makes one only when there is none, and hands out the same one again. So after a lost answer
    // it is asked once more, but only when it answers the question for its list. A no is an answer too.
    const get = () => client.downloadProvisioningProfile(teamId, appId.portalAppIdId).catch(async (error: unknown) => {
      if (!(error instanceof AppleNoAnswerError) || error.wantsPause) throw error;
      await client.listProvisioningProfiles(teamId).catch((unlisted: unknown) => { if (!didAppleRefuse(unlisted)) throw unlisted; });
      return client.downloadProvisioningProfile(teamId, appId.portalAppIdId);
    });
    // Apple can also have one that SideLink never saved. Only when the one it hands out is gone, the next one is new.
    if (existingPortalProfileId && !mustBeNew) await remove(existingPortalProfileId);

    const firstAttempt = await get();
    if (!mustBeNew && findFault(firstAttempt.encodedProfile) === null) return firstAttempt;

    if (firstAttempt.provisioningProfileId) await remove(firstAttempt.provisioningProfileId);

    const secondAttempt = await get();
    const fault = mustBeNew && secondAttempt.encodedProfile === firstAttempt.encodedProfile ? 'certificate' : findFault(secondAttempt.encodedProfile);
    const isNew = secondAttempt.provisioningProfileId !== firstAttempt.provisioningProfileId;
    // Then this can be the old profile, and it says nothing about the certificate.
    if (fault && unanswered) throw unanswered;
    if (fault === 'certificate') {
      throw new ProfileWithoutCertificateError(isNew);
    }
    if (fault === 'refused') {
      throw new ProvisioningError('PROFILE_REFUSED_AGAIN',
        'Apple only has the profile the device did not accept. Nothing was installed. Try again later.');
    }
    if (fault === 'expiry') {
      throw new ShortProfileError(this.embeddedExpiry(secondAttempt.encodedProfile), isNew);
    }
    if (fault) {
      throw new ProvisioningError('PROFILE_MISMATCH', `Apple sent a profile that does not fit ${appId.bundleId}. Try again.`);
    }

    return secondAttempt;
  }

  private persistProfile(
    accountId: string,
    teamId: string,
    appId: AppIdRecord,
    portalProfile: {
      provisioningProfileId: string;
      expirationDate?: string;
      encodedProfile: string;
    },
  ): ProvisioningProfileRecord {

    const profileData = portalProfile.encodedProfile;
    const embedded = parseMobileProvision(Buffer.from(profileData, 'base64'));
    const expiresMs = Date.parse(String(embedded['ExpirationDate'] ?? ''));
    if (!Number.isFinite(expiresMs) || expiresMs <= Date.now()) {
      throw new Error('Apple sent a profile that has already ended or has no end date. Try again later.');
    }
    const expiresAt = new Date(expiresMs).toISOString();

    const profile: ProvisioningProfileRecord = {
      id: uuid(),
      accountId,
      teamId,
      portalProfileId: portalProfile.provisioningProfileId,
      appIdId: appId.id,
      bundleId: appId.bundleId,
      profileData,
      expiresAt,
      createdAt: new Date().toISOString(),
    };

    this.db.saveProfile(profile);
    return profile;
  }

  /** The one rule for whether a profile can be used, saved or fresh from Apple. */
  private findFault(
    profileDataBase64: string,
    teamId: string,
    bundleId: string,
    certificate: CertificateRecord,
    deviceUdid: string,
    requireExpiryAfter: string | undefined,
    mayBeShort: boolean,
  ): ProfileFault | null {
    try {
      const profilePlist = parseMobileProvision(Buffer.from(profileDataBase64, 'base64'));
      const entitlements = (profilePlist['Entitlements'] || {}) as Record<string, unknown>;
      const appIdentifier = String(entitlements['application-identifier'] || '');
      const expectedAppIdentifier = `${teamId}.${bundleId}`;
      if (appIdentifier !== expectedAppIdentifier) {
        return 'other';
      }

      const provisionedDevices = Array.isArray(profilePlist['ProvisionedDevices'])
        ? profilePlist['ProvisionedDevices'].map((value) => String(value))
        : [];
      if (provisionedDevices.length > 0 && !provisionedDevices.includes(deviceUdid)) {
        return 'other';
      }

      // A team whose only certificate has ended gets a profile without any.
      const developerCertificates = this.extractDeveloperCertificateFingerprints(profilePlist['DeveloperCertificates']);
      if (!developerCertificates.includes(new crypto.X509Certificate(certificate.certificatePem).fingerprint256)) {
        return 'certificate';
      }

      // Apple may end a profile with its certificate. Then no other one lasts longer, and
      // a short time is better than none.
      const expiry = Date.parse(String(profilePlist['ExpirationDate'] ?? ''));
      const mustPass = Math.max(
        mayBeShort ? Date.now() : Math.min(Date.now() + readSchedulerConfig(this.db).refreshThresholdMs, Date.parse(certificate.expiresAt) - 60_000),
        requireExpiryAfter ? Date.parse(requireExpiryAfter) : 0,
      );
      return expiry > mustPass ? null : 'expiry';
    } catch {
      return 'other';
    }
  }

  private embeddedExpiry(profileDataBase64: string): number {
    try {
      return Date.parse(String(parseMobileProvision(Buffer.from(profileDataBase64, 'base64'))['ExpirationDate'] ?? ''));
    } catch {
      return NaN;
    }
  }

  private extractDeveloperCertificateFingerprints(value: unknown): string[] {
    if (!Array.isArray(value)) {
      return [];
    }

    const fingerprints: string[] = [];
    for (const entry of value) {
      const bytes = this.normalizeCertificateBytes(entry);
      if (!bytes) {
        continue;
      }

      try {
        fingerprints.push(new crypto.X509Certificate(bytes).fingerprint256);
      } catch {
        continue;
      }
    }

    return fingerprints;
  }

  private normalizeCertificateBytes(value: unknown): Buffer | null {
    if (Buffer.isBuffer(value)) {
      return value;
    }
    if (value instanceof Uint8Array) {
      return Buffer.from(value);
    }
    if (typeof value === 'string' && value.length > 0) {
      try {
        return Buffer.from(value, 'base64');
      } catch {
        return null;
      }
    }
    return null;
  }
}
