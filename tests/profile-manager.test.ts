import { describe, expect, it, vi } from 'vitest';
import plist from 'plist';
import forge from 'node-forge';

import { ProfileManager } from '../src/server/services/profile-manager';

const DAY_MS = 24 * 60 * 60 * 1000;
// Well outside the renewal window whenever the suite runs.
const CERTIFICATE_END = new Date(Date.now() + 365 * DAY_MS).toISOString();
const PROFILE_EXPIRY = new Date(Date.now() + 30 * DAY_MS).toISOString();

function createCertificatePem(commonName: string): string {
  const keys = forge.pki.rsa.generateKeyPair(1024);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = '01';
  cert.validity.notBefore = new Date('2024-01-01T00:00:00.000Z');
  cert.validity.notAfter = new Date(Date.now() + 365 * DAY_MS);
  cert.setSubject([{ name: 'commonName', value: commonName }]);
  cert.setIssuer([{ name: 'commonName', value: commonName }]);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  return forge.pki.certificateToPem(cert);
}

function createEncodedProfile(options: {
  teamId: string;
  bundleId: string;
  deviceUdid: string;
  certificatePem: string;
  expirationDate?: string;
}): string {
  const cert = forge.pki.certificateFromPem(options.certificatePem);
  const der = Buffer.from(forge.asn1.toDer(forge.pki.certificateToAsn1(cert)).getBytes(), 'binary');
  const xml = plist.build({
    AppIDName: options.bundleId,
    ApplicationIdentifierPrefix: [options.teamId],
    CreationDate: new Date('2025-01-01T00:00:00.000Z'),
    DeveloperCertificates: [der],
    Entitlements: {
      'application-identifier': `${options.teamId}.${options.bundleId}`,
      'com.apple.developer.team-identifier': options.teamId,
      'get-task-allow': true,
    },
    ExpirationDate: options.expirationDate ?? PROFILE_EXPIRY,
    Name: `iOS Team Provisioning Profile: ${options.bundleId}`,
    ProvisionedDevices: [options.deviceUdid],
    TeamIdentifier: [options.teamId],
    UUID: 'TEST-PROFILE-UUID',
  });
  return Buffer.from(xml, 'utf8').toString('base64');
}

describe('ProfileManager', () => {
  it('renews a matching profile before it expires instead of reinstalling the same expiry', async () => {
    const certificatePem = createCertificatePem('Renewal Cert');
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const freshExpiry = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    const profileOptions = { teamId: 'TEAM123', bundleId: 'com.sidelink.demo', deviceUdid: 'device-1', certificatePem };
    const existing = {
      portalProfileId: 'expiring-profile', expiresAt, createdAt: '2025-01-03T00:00:00Z',
      profileData: createEncodedProfile({ ...profileOptions, expirationDate: expiresAt }),
    };
    const db = { getActiveProfile: vi.fn(() => existing), saveProfile: vi.fn() } as any;
    const client = {
      deleteProvisioningProfile: vi.fn(async () => {}),
      downloadProvisioningProfile: vi.fn(async () => ({
        provisioningProfileId: 'fresh-profile', expirationDate: freshExpiry,
        encodedProfile: createEncodedProfile({ ...profileOptions, expirationDate: freshExpiry }),
      })),
    } as any;
    const result = await new ProfileManager(db).ensureProfile(client, 'account-1', 'TEAM123',
      { id: 'app-1', bundleId: 'com.sidelink.demo', portalAppIdId: 'portal-app-1' } as any,
      { certificatePem, expiresAt: CERTIFICATE_END } as any,
      { udid: 'device-1', registeredAt: '2025-01-01T00:00:00Z' } as any);
    expect(client.deleteProvisioningProfile).toHaveBeenCalledWith('TEAM123', 'expiring-profile');
    expect(result.expiresAt).toBe(freshExpiry);
    expect(db.saveProfile).toHaveBeenCalledTimes(1);
  });

  it('reuses a cached profile when it matches the current certificate and device', async () => {
    const certificatePem = createCertificatePem('Matching Cert');
    const encodedProfile = createEncodedProfile({
      teamId: 'TEAM123',
      bundleId: 'com.sidelink.demo',
      deviceUdid: 'device-1',
      certificatePem,
    });

    const existingProfile = {
      id: 'profile-1',
      accountId: 'account-1',
      teamId: 'TEAM123',
      portalProfileId: 'portal-profile-1',
      appIdId: 'app-id-1',
      bundleId: 'com.sidelink.demo',
      profileData: encodedProfile,
      expiresAt: PROFILE_EXPIRY,
      createdAt: '2025-01-03T00:00:00.000Z',
    };

    const db = {
      getActiveProfile: vi.fn(() => existingProfile),
      saveProfile: vi.fn(),
    } as any;
    const client = {
      deleteProvisioningProfile: vi.fn(),
      downloadProvisioningProfile: vi.fn(),
    } as any;

    const manager = new ProfileManager(db);
    const result = await manager.ensureProfile(
      client,
      'account-1',
      'TEAM123',
      {
        id: 'app-id-1',
        accountId: 'account-1',
        teamId: 'TEAM123',
        portalAppIdId: 'portal-app-1',
        bundleId: 'com.sidelink.demo',
        name: 'Demo',
        originalBundleId: 'com.original.demo',
        createdAt: '2025-01-01T00:00:00.000Z',
      },
      {
        id: 'cert-1',
        accountId: 'account-1',
        teamId: 'TEAM123',
        serialNumber: '1',
        commonName: 'Matching Cert',
        certificatePem,
        privateKeyPem: 'private-key',
        portalCertificateId: 'portal-cert-1',
        expiresAt: PROFILE_EXPIRY,
        revokedAt: null,
        createdAt: '2025-01-01T00:00:00.000Z',
      },
      {
        id: 'device-reg-1',
        accountId: 'account-1',
        teamId: 'TEAM123',
        udid: 'device-1',
        portalDeviceId: 'portal-device-1',
        deviceName: 'Phone',
        registeredAt: '2025-01-01T00:00:00.000Z',
      },
    );

    expect(result).toBe(existingProfile);
    expect(client.downloadProvisioningProfile).not.toHaveBeenCalled();
    expect(db.saveProfile).not.toHaveBeenCalled();
  });

  it('regenerates the profile when the cached profile does not include the active certificate', async () => {
    const staleCertificatePem = createCertificatePem('Stale Cert');
    const activeCertificatePem = createCertificatePem('Active Cert');
    const staleProfile = createEncodedProfile({
      teamId: 'TEAM123',
      bundleId: 'com.sidelink.demo',
      deviceUdid: 'device-1',
      certificatePem: staleCertificatePem,
    });
    const freshProfile = createEncodedProfile({
      teamId: 'TEAM123',
      bundleId: 'com.sidelink.demo',
      deviceUdid: 'device-1',
      certificatePem: activeCertificatePem,
    });

    const db = {
      getActiveProfile: vi.fn(() => ({
        id: 'profile-1',
        accountId: 'account-1',
        teamId: 'TEAM123',
        portalProfileId: 'portal-profile-1',
        appIdId: 'app-id-1',
        bundleId: 'com.sidelink.demo',
        profileData: staleProfile,
        expiresAt: PROFILE_EXPIRY,
        createdAt: '2025-01-03T00:00:00.000Z',
      })),
      saveProfile: vi.fn(),
    } as any;
    const client = {
      deleteProvisioningProfile: vi.fn(async () => {}),
      downloadProvisioningProfile: vi.fn(async () => ({
        provisioningProfileId: 'portal-profile-2',
        encodedProfile: freshProfile,
        expirationDate: PROFILE_EXPIRY,
      })),
    } as any;

    const manager = new ProfileManager(db);
    const result = await manager.ensureProfile(
      client,
      'account-1',
      'TEAM123',
      {
        id: 'app-id-1',
        accountId: 'account-1',
        teamId: 'TEAM123',
        portalAppIdId: 'portal-app-1',
        bundleId: 'com.sidelink.demo',
        name: 'Demo',
        originalBundleId: 'com.original.demo',
        createdAt: '2025-01-01T00:00:00.000Z',
      },
      {
        id: 'cert-1',
        accountId: 'account-1',
        teamId: 'TEAM123',
        serialNumber: '1',
        commonName: 'Active Cert',
        certificatePem: activeCertificatePem,
        privateKeyPem: 'private-key',
        portalCertificateId: 'portal-cert-1',
        expiresAt: PROFILE_EXPIRY,
        revokedAt: null,
        createdAt: '2025-01-01T00:00:00.000Z',
      },
      {
        id: 'device-reg-1',
        accountId: 'account-1',
        teamId: 'TEAM123',
        udid: 'device-1',
        portalDeviceId: 'portal-device-1',
        deviceName: 'Phone',
        registeredAt: '2025-01-01T00:00:00.000Z',
      },
    );

    expect(client.deleteProvisioningProfile).toHaveBeenCalledWith('TEAM123', 'portal-profile-1');
    expect(client.downloadProvisioningProfile).toHaveBeenCalledWith('TEAM123', 'portal-app-1');
    expect(db.saveProfile).toHaveBeenCalledTimes(1);
    expect(result.portalProfileId).toBe('portal-profile-2');
  });
});

describe('embedded profile expiry authority', () => {
  it('does not reuse optimistic cached metadata when embedded expiry fails required advancement', async () => {
    const certificatePem = createCertificatePem('Expiry Cert');
    const options = { teamId: 'TEAM123', bundleId: 'com.demo', deviceUdid: 'phone', certificatePem };
    const embeddedExpiry = new Date(Date.now() + 3 * 86400_000).toISOString();
    const storedExpiry = new Date(Date.now() + 7 * 86400_000).toISOString();
    const requiredExpiry = new Date(Date.now() + 4 * 86400_000).toISOString();
    const freshExpiry = new Date(Date.now() + 8 * 86400_000).toISOString();
    const db = { getActiveProfile: vi.fn(() => ({ expiresAt: storedExpiry, createdAt: '2025-01-01', portalProfileId: 'old', profileData: createEncodedProfile({ ...options, expirationDate: embeddedExpiry }) })), saveProfile: vi.fn() } as any;
    const client = { deleteProvisioningProfile: vi.fn(async () => {}), downloadProvisioningProfile: vi.fn(async () => ({ provisioningProfileId: 'new', expirationDate: storedExpiry, encodedProfile: createEncodedProfile({ ...options, expirationDate: freshExpiry }) })) } as any;
    const saved = await new ProfileManager(db).ensureProfile(client, 'account', 'TEAM123', { id: 'app', bundleId: 'com.demo', portalAppIdId: 'portal' } as any, { certificatePem, expiresAt: CERTIFICATE_END } as any, { udid: 'phone', registeredAt: '2024-01-01' } as any, requiredExpiry);
    expect(client.downloadProvisioningProfile).toHaveBeenCalledTimes(1);
    expect(saved.expiresAt).toBe(freshExpiry);
  });

  it('normalizes a reusable cached profile from its embedded expiry instead of returning optimistic metadata', async () => {
    const certificatePem = createCertificatePem('Normalize Cert');
    const embeddedExpiry = new Date(Date.now() + 5 * 86400_000).toISOString();
    const existing = { id: 'cached', expiresAt: new Date(Date.now() + 20 * 86400_000).toISOString(), createdAt: '2025-01-01', profileData: createEncodedProfile({ teamId: 'TEAM123', bundleId: 'com.demo', deviceUdid: 'phone', certificatePem, expirationDate: embeddedExpiry }) };
    const db = { getActiveProfile: vi.fn(() => existing), saveProfile: vi.fn() } as any;
    const client = { downloadProvisioningProfile: vi.fn() } as any;
    const saved = await new ProfileManager(db).ensureProfile(client, 'account', 'TEAM123', { id: 'app', bundleId: 'com.demo' } as any, { certificatePem, expiresAt: CERTIFICATE_END } as any, { udid: 'phone', registeredAt: '2024-01-01' } as any);
    expect(saved.expiresAt).toBe(embeddedExpiry);
    expect(db.saveProfile).toHaveBeenCalledWith({ ...existing, expiresAt: embeddedExpiry });
    expect(client.downloadProvisioningProfile).not.toHaveBeenCalled();
  });
});
