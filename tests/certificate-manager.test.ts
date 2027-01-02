import { describe, expect, it, vi } from 'vitest';
import forge from 'node-forge';

import { CertificateManager } from '../src/server/apple/certificate-manager';
import type { AppleCertificate } from '../src/server/apple/developer-services';
import { appleRefusal } from './support/fake-apple';

// ─── Helpers ────────────────────────────────────────────────────────

const YEAR_MS = 365 * 24 * 60 * 60 * 1000;
const NEXT_YEAR = new Date(Date.now() + YEAR_MS).toISOString();
const LAST_YEAR = new Date(Date.now() - YEAR_MS).toISOString();

const appleKeys = forge.pki.rsa.generateKeyPair(1024);

/** What Apple makes of a request: a certificate for the key in it. */
function issue(csrBase64: string): string {
  const request = forge.pki.certificationRequestFromAsn1(forge.asn1.fromDer(forge.util.decode64(csrBase64)));
  const cert = forge.pki.createCertificate();
  cert.publicKey = request.publicKey as forge.pki.PublicKey;
  cert.serialNumber = '01';
  cert.validity.notBefore = new Date('2024-01-01T00:00:00.000Z');
  cert.validity.notAfter = new Date(NEXT_YEAR);
  cert.setSubject([{ name: 'commonName', value: 'SideLink' }]);
  cert.setIssuer([{ name: 'commonName', value: 'Made-up Apple' }]);
  cert.sign(appleKeys.privateKey, forge.md.sha256.create());
  return forge.util.encode64(forge.asn1.toDer(forge.pki.certificateToAsn1(cert)).getBytes());
}

const TEAMS = {
  free: { type: 'Individual', memberships: [{ name: 'Xcode Free Provisioning Program' }] },
  paid: { type: 'Individual', memberships: [{ name: 'Apple Developer Program' }] },
  unknown: { type: 'Company/Organization', memberships: [] },
};

function makePortalCert(opts: {
  serialNumber: string;
  certificateId: string;
  name?: string;
  expirationDate: string;
}): AppleCertificate {
  return {
    serialNumber: opts.serialNumber,
    certificateId: opts.certificateId,
    name: opts.name ?? `iOS Development: Test (${opts.serialNumber.slice(-4)})`,
    machineName: 'TestMachine',
    certificateType: { name: 'iOS Development', displayName: 'iOS Development' },
    expirationDate: opts.expirationDate,
    certContent: '',
    status: 'Issued',
  };
}

/** Apple with a number of certificate slots. It refuses a request when they are full. */
function buildMocks(opts: { portalCerts: AppleCertificate[]; slots?: number; tier?: keyof typeof TEAMS }) {
  const portal = [...opts.portalCerts];
  const slots = opts.slots ?? 2;
  const db = {
    getActiveCertificate: vi.fn(() => null),
    getCertificateInUse: vi.fn(() => null),
    getCertificateTries: vi.fn(() => null),
    saveCertificateTries: vi.fn(),
    listCertificateOwnership: vi.fn(() => []),
    getCertificateById: vi.fn(() => null),
    saveCertificate: vi.fn(),
    getCertificateRequest: vi.fn(() => null),
    saveCertificateRequest: vi.fn(),
    noteCertificateRequest: vi.fn(),
    saveIssuedCertificate: vi.fn(),
    markCertificateEndedAtApple: vi.fn(),
    mayCertificateHaveEnded: vi.fn(() => false),
    noteCertificateAskedToEnd: vi.fn(),
    listInstalledApps: vi.fn(() => []),
    updateAppleAccountType: vi.fn(),
  } as any;
  const client = {
    listCertificates: vi.fn(async () => [...portal]),
    revokeCertificate: vi.fn(async (_team: string, serial: string) => {
      portal.splice(portal.findIndex(cert => cert.serialNumber === serial), 1);
    }),
    listTeams: vi.fn(async () => [{ teamId: 'TEAM123', name: 'Team', status: 'active', ...TEAMS[opts.tier ?? 'free'] }]),
    submitCSR: vi.fn(async (_team: string, csr: string) => {
      if (portal.length >= slots) throw appleRefusal(7460, 'You already have a current iOS Development certificate');
      portal.push({
        serialNumber: 'NEWCERT123',
        certificateId: 'portal-new-1',
        name: 'iOS Development: SideLink',
        machineName: 'SideLink',
        certificateType: { name: 'iOS Development', displayName: 'iOS Development' },
        expirationDate: NEXT_YEAR,
        certContent: issue(csr),
        status: 'Issued',
      });
    }),
  } as any;
  const logs = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), log: vi.fn() } as any;
  return { db, client, logs };
}

// ─── Tests ──────────────────────────────────────────────────────────

describe('CertificateManager.ensureCertificate — account-tier policy', () => {
  it('FREE tier gives up one unmanaged cert when Apple says the slots are full, the one that ends first', async () => {
    const SOON = new Date(Date.now() + YEAR_MS / 12).toISOString();
    const portalCerts = [
      makePortalCert({ serialNumber: 'AAAA1111', certificateId: 'p1', expirationDate: NEXT_YEAR }),
      makePortalCert({ serialNumber: 'BBBB2222', certificateId: 'p2', expirationDate: SOON }),
    ];
    const { db, client, logs } = buildMocks({ portalCerts });

    const manager = new CertificateManager(db, client, logs);
    const result = await manager.ensureCertificate('account-1', 'TEAM123');

    expect(client.revokeCertificate.mock.calls).toEqual([['TEAM123', 'BBBB2222']]);
    expect(client.submitCSR).toHaveBeenCalledTimes(2);
    expect(result.serialNumber).toBe('NEWCERT123');
    expect(db.saveIssuedCertificate).toHaveBeenCalledTimes(1);

    const revokeLogs = (logs.info as any).mock.calls.filter((c: any[]) => c[0] === 'CERT_REVOKED');
    expect(revokeLogs).toHaveLength(1);
    expect(revokeLogs[0][2]).toMatchObject({ serialNumber: 'BBBB2222', madeBySideLink: false });
  });

  it('PAID tier refuses to revoke active unmanaged certs and surfaces friendly error with portal URL only', async () => {
    const portalCerts = [
      makePortalCert({
        serialNumber: 'AAAA1111',
        certificateId: 'p1',
        name: 'iOS Development: Test',
        expirationDate: NEXT_YEAR,
      }),
    ];
    const { db, client, logs } = buildMocks({ portalCerts, slots: portalCerts.length, tier: 'paid' });

    const manager = new CertificateManager(db, client, logs);
    await expect(manager.ensureCertificate('account-1', 'TEAM123'))
      .rejects.toThrow(/certificates for this team that SideLink did not make/);

    expect(client.revokeCertificate).not.toHaveBeenCalled();
    try {
      await manager.ensureCertificate('account-1', 'TEAM123');
    } catch (e: any) {
      expect(e.message).toContain('developer.apple.com/account/resources/certificates/list');
      // Paid-only message must NOT include the Xcode hint (that's for unknown tier)
      expect(e.message).not.toContain('Xcode → Settings');
    }
  });

  it('says when another tool’s certificate ends on the reader’s own calendar, or that nobody knows', async () => {
    const year = new Date().getFullYear() + 1;
    const late = new Date(year, 5, 1, 23, 30).toISOString();
    for (const [expirationDate, words] of [[late, `ends on June 1, ${year}`], ['', 'nobody knows when it ends']]) {
      const { db, client, logs } = buildMocks({ portalCerts: [makePortalCert({ serialNumber: 'AAAA1111', certificateId: 'p1', expirationDate })], slots: 1, tier: 'paid' });
      await expect(new CertificateManager(db, client, logs).ensureCertificate('account-1', 'TEAM123')).rejects.toThrow(words);
    }
  });

  it('UNKNOWN tier surfaces friendly error with BOTH Xcode and portal options', async () => {
    const portalCerts = [
      makePortalCert({ serialNumber: 'AAAA1111', certificateId: 'p1', expirationDate: NEXT_YEAR }),
    ];
    const { db, client } = buildMocks({ portalCerts, slots: portalCerts.length, tier: 'unknown' });

    const manager = new CertificateManager(db, client);
    try {
      await manager.ensureCertificate('account-1', 'TEAM123');
      throw new Error('expected ensureCertificate to throw');
    } catch (e: any) {
      expect(e.message).toContain('Xcode → Settings → Accounts');
      expect(e.message).toContain('developer.apple.com/account/resources/certificates/list');
    }
    expect(client.revokeCertificate).not.toHaveBeenCalled();
  });

  it.each(['paid', 'free'] as const)('%s tier gives up an EXPIRED unmanaged cert and keeps the active one', async tier => {
    const portalCerts = [
      makePortalCert({ serialNumber: 'ACTIVE1', certificateId: 'p2', expirationDate: NEXT_YEAR }),
      makePortalCert({ serialNumber: 'EXPIRED1', certificateId: 'p1', expirationDate: LAST_YEAR }),
    ];
    const { db, client, logs } = buildMocks({ portalCerts, tier });

    const manager = new CertificateManager(db, client, logs);
    expect((await manager.ensureCertificate('account-1', 'TEAM123')).serialNumber).toBe('NEWCERT123');
    expect(client.revokeCertificate.mock.calls).toEqual([['TEAM123', 'EXPIRED1']]);
  });

  it('coalesces concurrent ensureCertificate calls for the same (account, team) onto a single CSR submission', async () => {
    // Two pipeline jobs racing the provision step on the same Apple account.
    // Without coalescing, both call submitCSR; Apple rejects the second with
    // `(code: 7460) You already have a current iOS Development certificate or
    // a pending certificate request`.
    const portalCerts = [
      makePortalCert({ serialNumber: 'AAAA1111', certificateId: 'p1', expirationDate: NEXT_YEAR }),
    ];
    const { db, client, logs } = buildMocks({ portalCerts });

    // Add a small delay inside submitCSR so the second concurrent call has
    // time to enter ensureCertificate before the first resolves.
    const realSubmit = client.submitCSR;
    client.submitCSR = vi.fn(async (...args: any[]) => {
      await new Promise((r) => setTimeout(r, 20));
      return realSubmit(...args);
    });

    const manager = new CertificateManager(db, client, logs);
    const [r1, r2] = await Promise.all([
      manager.ensureCertificate('account-1', 'TEAM123'),
      manager.ensureCertificate('account-1', 'TEAM123'),
    ]);

    // Both callers should receive the SAME cert record (same submitCSR call)
    expect(r1.serialNumber).toBe('NEWCERT123');
    expect(r2).toBe(r1);
    expect(client.submitCSR).toHaveBeenCalledTimes(1);
    // A slot was free, so nothing was given up.
    expect(client.revokeCertificate).not.toHaveBeenCalled();
  });

  it('does NOT coalesce calls for different (account, team) pairs', async () => {
    const portalCerts: AppleCertificate[] = [];
    const { db, client, logs } = buildMocks({ portalCerts });

    const manager = new CertificateManager(db, client, logs);
    await Promise.all([
      manager.ensureCertificate('account-1', 'TEAM-A'),
      manager.ensureCertificate('account-2', 'TEAM-B'),
    ]);

    // Two distinct accounts → two separate provision flows
    expect(client.submitCSR).toHaveBeenCalledTimes(2);
  });

  it('reuses an existing valid cached cert without touching the portal', async () => {
    const cached = {
      id: 'cert-cached',
      accountId: 'account-1',
      teamId: 'TEAM123',
      serialNumber: 'CACHED1',
      commonName: 'SideLink',
      certificatePem: '',
      privateKeyPem: '',
      portalCertificateId: 'portal-cached',
      expiresAt: NEXT_YEAR,
      revokedAt: null,
      createdAt: '2025-01-01T00:00:00.000Z',
    };
    const { db, client, logs } = buildMocks({ portalCerts: [] });
    db.getActiveCertificate = vi.fn(() => cached);

    const manager = new CertificateManager(db, client, logs);
    const result = await manager.ensureCertificate('account-1', 'TEAM123');

    expect(result).toBe(cached);
    expect(client.listCertificates).not.toHaveBeenCalled();
    expect(client.revokeCertificate).not.toHaveBeenCalled();
    expect(client.submitCSR).not.toHaveBeenCalled();
  });
});
