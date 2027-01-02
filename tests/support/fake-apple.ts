// A made-up Apple developer service. It issues real certificates and profiles, so
// tests can check what ends up at Apple. Nothing here uses the network.
import crypto from 'node:crypto';
import forge from 'node-forge';
import plist from 'plist';
import { AppleDeveloperServicesClient, type AppleCertificate, type AppleTeam } from '../../src/server/apple/developer-services';
import { DEVELOPER_PATHS } from '../../src/shared/constants';
import { ProvisioningError } from '../../src/server/utils/errors';
import { signQuickly } from './quick-keys';

const DAY = 86_400_000;
const spareKeys = signQuickly(forge.pki.rsa.generateKeyPair(1024));

export function appleRefusal(code: number, text: string): ProvisioningError {
  return new ProvisioningError('APPLE_DEVELOPER_API_ERROR', `Apple refused: ${text} (code: ${code})`, undefined, code);
}

type Listed = 'certificates' | 'appIds' | 'devices';

export class FakeApple {
  /** Every request in order, for example "submitCSR" or "revoke AA11". */
  calls: string[] = [];
  slots = 2;
  appIdLimit = 10;
  certificates: AppleCertificate[] = [];
  appIds: Array<{ appIdId: string; identifier: string; name: string; prefix: string; status: string }> = [];
  /** What Apple says about the account at the moment it is asked. */
  teams: AppleTeam[] = [{ teamId: 'TEAM', name: 'Personal', type: 'Individual', status: 'active', memberships: [{ name: 'Xcode Free Provisioning Program' }] }];
  certificateDays = 365;
  /** Apple may end a profile together with the certificate in it. */
  profilesEndWithCertificate = false;
  devices: Array<{ deviceId: string; deviceNumber: string; name: string; model: string; status: string; devicePlatform: string }> = [];
  profiles = new Map<string, { provisioningProfileId: string; encodedProfile: string; expirationDate: string }>();
  profileDays = 7;
  /** Nobody has seen what Apple does for a team without a certificate: a profile without one, or a refusal. */
  refusesEmptyProfiles = false;
  /** Apple sometimes hands out the old profile again. */
  ignoreProfileDeletes = 0;
  /** Runs before a request is answered. Throw to refuse it. */
  before: (call: string) => void | Promise<void> = () => {};
  /** Runs after Apple did the work. Throw to lose the answer. */
  after: (call: string) => void = () => {};
  /** Runs after Apple did the work and before the answer leaves. Never end it to let the answer hang. */
  answerLate: (call: string) => Promise<void> | undefined = () => undefined;
  /** Only over the network: takes parts out of an answer before it is sent. */
  shorten: (call: string, answer: Record<string, any>) => void = () => {};
  /** How long the lists still show what was there before a change. */
  listsLateMs = 0;
  private count = 0;
  private history: Record<Listed, Array<{ until: number; items: unknown[] }>> = { certificates: [], appIds: [], devices: [] };

  private change<T>(kind: Listed, work: () => T): T {
    const before = [...this[kind]];
    const result = work();
    this.history[kind].push({ until: Date.now() + this.listsLateMs, items: before });
    return result;
  }

  private list<K extends Listed>(kind: K): this[K] {
    const old = this.history[kind].find(entry => entry.until > Date.now());
    return [...old?.items ?? this[kind]] as this[K];
  }

  addCertificate(serialNumber: string, days = 300, publicKey: forge.pki.PublicKey = spareKeys.publicKey): AppleCertificate {
    const expires = new Date(Date.now() + days * DAY);
    const cert = forge.pki.createCertificate();
    cert.publicKey = publicKey;
    cert.serialNumber = serialNumber;
    cert.validity.notBefore = new Date(Date.now() - (days > 0 && publicKey !== spareKeys.publicKey ? 0 : 400 * DAY));
    cert.validity.notAfter = expires;
    cert.setSubject([{ name: 'commonName', value: `Apple Development: ${serialNumber}` }]);
    cert.setIssuer([{ name: 'commonName', value: 'Made-up Apple' }]);
    cert.sign(spareKeys.privateKey, forge.md.sha256.create());
    const record: AppleCertificate = {
      serialNumber, certificateId: `cert-${serialNumber}`, name: `Apple Development: ${serialNumber}`, machineName: 'Mac',
      certificateType: { name: 'iOS Development', displayName: 'iOS Development' }, expirationDate: expires.toISOString(),
      certContent: Buffer.from(forge.asn1.toDer(forge.pki.certificateToAsn1(cert)).getBytes(), 'binary').toString('base64'), status: 'Issued',
    };
    this.certificates.push(record);
    return record;
  }

  private async answer<T>(call: string, work: () => T): Promise<T> {
    this.calls.push(call);
    await this.before(call);
    const result = work();
    this.after(call);
    await this.answerLate(call);
    return result;
  }

  asked(prefix: string): string[] {
    return this.calls.filter(call => call.startsWith(prefix));
  }

  client = {
    listTeams: () => this.answer('listTeams', () => [...this.teams]),
    listCertificates: () => this.answer('listCertificates', () => this.list('certificates')),
    submitCSR: (_team: string, csr: string) => this.answer('submitCSR', () => {
      if (this.certificates.length >= this.slots) throw appleRefusal(7460, 'You already have a current iOS Development certificate');
      const request = forge.pki.certificationRequestFromAsn1(forge.asn1.fromDer(forge.util.decode64(csr)));
      return this.change('certificates', () =>
        this.addCertificate(`5E${(++this.count).toString(16).padStart(4, '0')}`, this.certificateDays, request.publicKey as forge.pki.PublicKey));
    }),
    revokeCertificate: (_team: string, serial: string) => this.answer(`revoke ${serial}`, () => {
      const index = this.certificates.findIndex(cert => cert.serialNumber === serial);
      if (index < 0) throw appleRefusal(7252, 'There is no such certificate');
      this.change('certificates', () => this.certificates.splice(index, 1));
    }),
    listAppIds: () => this.answer('listAppIds', () => this.list('appIds')),
    createAppId: (team: string, identifier: string, name: string) => this.answer(`createAppId ${identifier}`, () => {
      if (this.appIds.some(app => app.identifier === identifier)) throw appleRefusal(9401, `An App ID with Identifier '${identifier}' is not available`);
      if (this.appIds.length >= this.appIdLimit) throw appleRefusal(9120, 'Your maximum App ID limit has been reached. You may create up to 10 App IDs every 7 days.');
      const app = { appIdId: `app-${++this.count}`, identifier, name, prefix: team, status: 'current' };
      this.change('appIds', () => this.appIds.push(app));
      return app;
    }),
    deleteAppId: (_team: string, id: string) => this.answer(`deleteAppId ${id}`, () => {
      const index = this.appIds.findIndex(app => app.appIdId === id);
      if (index < 0) throw appleRefusal(9100, 'There is no such App ID');
      this.change('appIds', () => this.appIds.splice(index, 1));
    }),
    listDevices: () => this.answer('listDevices', () => this.list('devices')),
    registerDevice: (_team: string, udid: string, name: string) => this.answer('registerDevice', () => {
      if (this.devices.some(device => device.deviceNumber === udid)) throw appleRefusal(35, `Device with number '${udid}' already exists on this team.`);
      const device = { deviceId: `device-${udid}`, deviceNumber: udid, name, model: 'iPhone', status: 'c', devicePlatform: 'ios' };
      this.change('devices', () => this.devices.push(device));
      return device;
    }),
    downloadProvisioningProfile: (team: string, appIdId: string) => this.answer(`profile ${appIdId}`, () => {
      const known = this.profiles.get(appIdId);
      if (known) return known;
      if (this.refusesEmptyProfiles && this.certificates.length === 0) throw appleRefusal(8000, 'There are no current certificates on this team');
      const app = this.appIds.find(entry => entry.appIdId === appIdId)!;
      const ends = [Date.now() + this.profileDays * DAY, ...(this.profilesEndWithCertificate ? this.certificates.map(cert => Date.parse(cert.expirationDate)).filter(end => end > Date.now()) : [])];
      const expirationDate = new Date(Math.min(...ends)).toISOString();
      const profile = {
        provisioningProfileId: `profile-${++this.count}`, expirationDate,
        encodedProfile: Buffer.from(plist.build({
          DeveloperCertificates: this.certificates.map(cert => Buffer.from(cert.certContent, 'base64')),
          Entitlements: { 'application-identifier': `${team}.${app.identifier}` },
          ExpirationDate: expirationDate, ProvisionedDevices: this.devices.map(device => device.deviceNumber), UUID: crypto.randomUUID(),
        } as any)).toString('base64'),
      };
      this.profiles.set(appIdId, profile);
      return profile;
    }),
    listProvisioningProfiles: () => this.answer('listProfiles', () => [...this.profiles.values()]),
    deleteProvisioningProfile: (_team: string, id: string) => this.answer(`deleteProfile ${id}`, () => {
      if (this.ignoreProfileDeletes > 0) { this.ignoreProfileDeletes--; return; }
      for (const [appIdId, profile] of this.profiles) if (profile.provisioningProfileId === id) this.profiles.delete(appIdId);
    }),
  } as unknown as AppleDeveloperServicesClient;

  /** The same Apple behind the real client, so its own reading of an answer is part of the test. */
  overNetwork(): AppleDeveloperServicesClient {
    const session = { cookies: [], sessionToken: 'token', scnt: '', sessionId: 'id' };
    return new AppleDeveloperServicesClient(session, undefined, { retryDelayMs: 0, getHeaders: async () => ({}), send: (url, _session, body) => this.send(url, body) });
  }

  async send(url: string, body: string): Promise<{ status: number; text: string }> {
    const path = new URL(url).pathname.split('QH65B2')[1];
    const asked = plist.parse(body) as Record<string, any>;
    const answer = await this.reply(path, asked);
    this.shorten(this.calls.at(-1)!, answer);
    return { status: 200, text: plist.build(JSON.parse(JSON.stringify(answer))) };
  }

  private async reply(path: string, asked: Record<string, any>): Promise<Record<string, any>> {
    const { client } = this;
    const team = asked.teamId;
    const routes: Record<string, () => Promise<Record<string, unknown>>> = {
      [DEVELOPER_PATHS.listTeams]: async () => ({ teams: await client.listTeams() }),
      [DEVELOPER_PATHS.listCertificates]: async () => ({ certificates: await client.listCertificates(team) }),
      [DEVELOPER_PATHS.submitCSR]: async () => ({ certRequest: { serialNum: (await client.submitCSR(team, asked.csrContent) as unknown as AppleCertificate).serialNumber } }),
      [DEVELOPER_PATHS.revokeCertificate]: async () => { await client.revokeCertificate(team, asked.serialNumber); return {}; },
      [DEVELOPER_PATHS.listAppIds]: async () => ({ appIds: await client.listAppIds(team) }),
      [DEVELOPER_PATHS.addAppId]: async () => ({ appId: await client.createAppId(team, asked.identifier, asked.name) }),
      [DEVELOPER_PATHS.deleteAppId]: async () => { await client.deleteAppId(team, asked.appIdId); return {}; },
      [DEVELOPER_PATHS.listDevices]: async () => ({ devices: await client.listDevices(team) }),
      [DEVELOPER_PATHS.addDevice]: async () => ({ device: await client.registerDevice(team, asked.deviceNumber, asked.name) }),
      [DEVELOPER_PATHS.downloadProfile]: async () => ({ provisioningProfile: await client.downloadProvisioningProfile(team, asked.appIdId) }),
      [DEVELOPER_PATHS.listProvisioningProfiles]: async () => ({ provisioningProfiles: await client.listProvisioningProfiles(team) }),
      [DEVELOPER_PATHS.deleteProfile]: async () => { await client.deleteProvisioningProfile(team, asked.provisioningProfileId); return {}; },
    };
    try {
      return { ...await routes[path](), resultCode: 0 };
    } catch (error) {
      const code = (error as ProvisioningError).appleCode;
      if (code === undefined) throw error;
      return { resultCode: code, userString: (error as Error).message };
    }
  }
}
