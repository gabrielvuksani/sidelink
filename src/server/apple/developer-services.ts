// ─── Apple Developer Services Client ────────────────────────────────
// Interacts with Apple's Developer Services API to manage:
//   - Teams
//   - Devices (UDID registration)
//   - Certificates (create, revoke, list)
//   - App IDs (create, list, delete)
//   - Provisioning Profiles (create, download, delete)
//
// Works with both free and paid Apple Developer accounts.
// Free accounts use the same endpoints but have stricter limits.
//
// Uses the GSA auth session: requests are XML plist-encoded with
// X-Apple-GS-Token + X-Apple-I-Identity-Id headers (matching AltSign).

import { randomUUID, X509Certificate } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { buildAppleHeaders } from './anisette';
import { asNumber, isDictionary, isNamed } from './apple-reading';
import type { AuthSession } from './apple-auth';
import { APPLE_ENDPOINTS, DEVELOPER_PATHS } from '../../shared/constants';
import { AppError, AppleNoAnswerError, ProvisioningError } from '../utils/errors';
import { buildPlist } from '../utils/plist';
import plistLib from 'plist';

/**
 * The `plist` npm library parses `<data>` XML tags into raw `Buffer`
 * objects (decoded from base64). Many Apple fields like certContent
 * and encodedProfile arrive this way. This helper normalises the
 * value back to a base64 string that node-forge / other consumers
 * expect.
 */
function normalizeBase64(value: unknown): string | undefined {
  if (Buffer.isBuffer(value)) return value.toString('base64');
  if (typeof value === 'string' && value.length > 0) return value;
  return undefined;
}

/**
 * The `plist` library parses `<date>` XML tags into JS `Date` objects.
 * This helper converts any date-like value to an ISO string safely.
 * Returns '' if the value cannot be converted.
 */
function normalizeDate(value: unknown): string {
  if (!(value instanceof Date || typeof value === 'number' || (typeof value === 'string' && value.length > 0))) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString();
}

/** Apple client ID used by Xcode for developer services. */
const APPLE_CLIENT_ID = 'XABBG36SBA';
/** Protocol version for the QH65B2 endpoint. */
const PROTOCOL_VERSION = 'QH65B2';

/**
 * Every request to Apple, and the part of the answer that shows a yes. Apple also
 * says yes with result code 0. An answer with neither is no answer, as in AltSign.
 *
 * What changes something is sent once. Without an answer nobody knows whether
 * Apple did it, and a repeat could use up a second slot. Apple's lists tell later,
 * and whoever asked looks there first.
 */
const REQUESTS: Record<keyof typeof DEVELOPER_PATHS, { yes?: string; canRepeat: boolean }> = {
  listTeams: { yes: 'teams', canRepeat: true },
  listDevices: { yes: 'devices', canRepeat: true },
  listAppIds: { yes: 'appIds', canRepeat: true },
  listCertificates: { yes: 'certificates', canRepeat: true },
  listProvisioningProfiles: { yes: 'provisioningProfiles', canRepeat: true },
  // Makes the profile when there is none.
  downloadProfile: { yes: 'provisioningProfile', canRepeat: false },
  addDevice: { yes: 'device', canRepeat: false },
  addAppId: { yes: 'appId', canRepeat: false },
  submitCSR: { yes: 'certRequest', canRepeat: false },
  revokeCertificate: { canRepeat: false },
  deleteAppId: { canRepeat: false },
  deleteProfile: { canRepeat: false },
};
const MAX_TRIES = 3;
const ANSWER_WITHIN_MS = 60_000;

// ─── Types ──────────────────────────────────────────────────────────

export interface AppleTeam {
  teamId: string;
  name: string;
  type: 'Individual' | 'Company' | 'In-House' | string;
  status: string;
  memberships?: Array<{ membershipType?: string; type?: string; name?: string }>;
}

export interface AppleDevice {
  deviceId: string;
  deviceNumber: string;
  name: string;
  model: string;
  status: string;
  devicePlatform: string;
}

export interface AppleCertificate {
  serialNumber: string;
  certificateId: string;
  name: string;
  machineName: string;
  certificateType: { name: string; displayName: string };
  expirationDate: string;
  /** Base64-encoded DER certificate data */
  certContent: string;
  status: string;
}

export interface AppleAppId {
  appIdId: string;
  identifier: string;       // Bundle ID (e.g., com.sidelink.XXXX)
  name: string;
  prefix: string;            // Team ID
  status: string;
}

export interface AppleProvisioningProfile {
  provisioningProfileId: string;
  name: string;
  UUID: string;
  status: string;
  type: string;
  expirationDate: string;
  /** Base64-encoded .mobileprovision data */
  encodedProfile: string;
}

// ─── Client ─────────────────────────────────────────────────────────

/** How a request reaches Apple. Tests put a made-up Apple here. */
export interface AppleTransport {
  /** They are made for each request, and that takes a moment. */
  getHeaders(session: AuthSession): Promise<Record<string, string>>;
  /** Throws when there was no answer. */
  send(url: string, headers: Record<string, string>, body: string): Promise<{ status: number; text: string }>;
  /** The wait before a question is asked again. It doubles each time. */
  retryDelayMs: number;
}

/**
 * From sending a request to the last byte of its answer. Then it is over here, also when the connection
 * never closes, and what has not left yet stays here. Whether Apple got it nobody knows, so that is no answer.
 */
async function withinAMinute<T>(ask: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const cut = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const isOver = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new AppleNoAnswerError('not within a minute'));
      cut.abort();
    }, ANSWER_WITHIN_MS);
  });
  try {
    return await Promise.race([ask(cut.signal), isOver]);
  } finally {
    clearTimeout(timer);
  }
}

/** Whatever comes with these, it says nothing more. */
const saysEnough = (status: number) => status === 401 || status === 403 || status === 429 || status >= 500;

const overTheInternet: AppleTransport = {
  retryDelayMs: 1000,
  getHeaders: (session) => buildAppleHeaders({
    'X-Apple-GS-Token': session.sessionToken,
    'X-Apple-I-Identity-Id': session.sessionId,
    'Content-Type': 'text/x-xml-plist',
    'Accept': 'text/x-xml-plist',
    'Accept-Language': 'en-us',
  }),
  send: (url, headers, body) => withinAMinute(async signal => {
    const response = await fetch(url, { method: 'POST', headers, body, signal });
    if (!saysEnough(response.status)) return { status: response.status, text: await response.text() };
    // The rest may break off or never come, and the status counts all the same.
    response.body?.cancel().catch(() => {});
    return { status: response.status, text: '' };
  }),
};

const membershipsIn = (team: any) => team.memberships ?? team.teamMemberships ?? [];

/** Apple said yes and left the whole list out. It has done that for a new Apple Account without a team. */
export class NoListOfTeams extends AppleNoAnswerError {}

/** A list in Apple's answer. One that is left out beside a yes is empty. Something else in its place, or in it, is no answer. */
function listIn(data: Record<string, any>, name: string): Array<Record<string, any>> {
  const list: unknown = data[name] === undefined ? [] : data[name];
  if (!Array.isArray(list) || !list.every(isDictionary)) throw new AppleNoAnswerError(`its list of ${name} cannot be read`);
  return list;
}

/** Whether everything SideLink uses of a team is what it should be. Only its number has to be there. */
function isTeam(team: any): boolean {
  const areTexts = (...values: unknown[]) => values.every((value) => value === undefined || typeof value === 'string');
  if (!isDictionary(team) || typeof team.teamId !== 'string' || !isNamed(team.teamId) || !areTexts(team.name, team.type)) return false;
  const memberships: unknown = membershipsIn(team);
  return Array.isArray(memberships) && memberships.every((one) => isDictionary(one) && areTexts(one.name, one.membershipType, one.type));
}

export class AppleDeveloperServicesClient {
  /**
   * `mayAsk` throws when a request must not go out. It is asked right before each one, also before the same one
   * goes out again, and hears which team it is about.
   */
  constructor(private session: AuthSession, private mayAsk: (teamId?: string) => void = () => {}, private transport: AppleTransport = overTheInternet) {}

  /**
   * Update the session (e.g., after re-auth or 2FA).
   */
  updateSession(session: AuthSession): void {
    this.session = session;
  }

  // ─── Teams ────────────────────────────────────────────────────

  async listTeams(): Promise<AppleTeam[]> {
    const { teams } = await this.request('listTeams');
    if (teams === undefined) throw new NoListOfTeams('it names no teams');
    // An empty list is an answer. One with a team that nobody can read is none.
    if (!Array.isArray(teams) || !teams.every(isTeam)) throw new AppleNoAnswerError('the teams in it cannot be read');

    return teams.map((t: any) => ({
      teamId: t.teamId,
      name: t.name,
      type: t.type,
      status: t.status,
      memberships: membershipsIn(t),
    }));
  }

  // ─── Devices ──────────────────────────────────────────────────

  async listDevices(teamId: string): Promise<AppleDevice[]> {
    const data = await this.request('listDevices', {
      teamId,
    });
    return listIn(data, 'devices').map((d: any) => ({
      deviceId: d.deviceId,
      deviceNumber: d.deviceNumber,
      name: d.name,
      model: d.model,
      status: d.status,
      devicePlatform: d.devicePlatform,
    }));
  }

  async registerDevice(
    teamId: string,
    udid: string,
    name: string,
  ): Promise<AppleDevice> {
    const data = await this.request('addDevice', {
      teamId,
      deviceNumber: udid,
      name,
      devicePlatform: 'ios',
    });
    const device = data.device;
    if (!isNamed(device?.deviceId)) throw new AppleNoAnswerError('the device is missing in it');
    return {
      deviceId: device.deviceId,
      deviceNumber: device.deviceNumber,
      name: device.name,
      model: device.model,
      status: device.status,
      devicePlatform: device.devicePlatform,
    };
  }

  // ─── Certificates ────────────────────────────────────────────

  async listCertificates(teamId: string): Promise<AppleCertificate[]> {
    const data = await this.request('listCertificates', {
      teamId,
    });
    return listIn(data, 'certificates').map((c: any) => ({
      serialNumber: c.serialNumber ?? c.serialNum ?? serialNumberIn(normalizeBase64(c.certContent)),
      certificateId: c.certificateId ?? '',
      name: c.name ?? '',
      machineName: c.machineName ?? '',
      certificateType: c.certificateType ?? { name: '', displayName: '' },
      expirationDate: normalizeDate(c.expirationDate) || normalizeDate(c.dateExpire),
      certContent: normalizeBase64(c.certContent) ?? '',
      status: c.status ?? c.statusString ?? '',
    }));
  }

  /** The answer holds only a serial number, so the certificate itself is read from the list. */
  async submitCSR(teamId: string, csr: string, machineName: string = 'SideLink'): Promise<void> {
    await this.request('submitCSR', {
      teamId,
      csrContent: csr,
      machineId: machineName,
      machineName,
    });
  }

  async revokeCertificate(
    teamId: string,
    serialNumber: string,
  ): Promise<void> {
    await this.request('revokeCertificate', {
      teamId,
      serialNumber,
    });
  }

  // ─── App IDs ──────────────────────────────────────────────────

  async listAppIds(teamId: string): Promise<AppleAppId[]> {
    const data = await this.request('listAppIds', {
      teamId,
    });
    return listIn(data, 'appIds').map((a: any) => ({
      appIdId: a.appIdId,
      identifier: a.identifier,
      name: a.name,
      prefix: a.prefix,
      status: a.status,
    }));
  }

  async createAppId(
    teamId: string,
    bundleId: string,
    name: string,
    type: 'explicit' | 'wildcard' = 'explicit',
  ): Promise<AppleAppId> {
    const data = await this.request('addAppId', {
      teamId,
      identifier: bundleId,
      name,
      type,
    });
    const appId = data.appId;
    if (!isNamed(appId?.appIdId)) throw new AppleNoAnswerError('the App ID is missing in it');
    return {
      appIdId: appId.appIdId,
      identifier: appId.identifier,
      name: appId.name,
      prefix: appId.prefix,
      status: appId.status,
    };
  }

  async deleteAppId(
    teamId: string,
    appIdId: string,
  ): Promise<void> {
    await this.request('deleteAppId', {
      teamId,
      appIdId,
    });
  }

  // ─── Provisioning Profiles ────────────────────────────────────

  async listProvisioningProfiles(teamId: string): Promise<AppleProvisioningProfile[]> {
    const data = await this.request('listProvisioningProfiles', {
      teamId,
    });
    return listIn(data, 'provisioningProfiles').map((p: any) => ({
      provisioningProfileId: p.provisioningProfileId,
      name: p.name,
      UUID: p.UUID,
      status: p.status,
      type: p.type,
      expirationDate: normalizeDate(p.expirationDate),
      encodedProfile: normalizeBase64(p.encodedProfile) ?? '',
    }));
  }

  async downloadProvisioningProfile(
    teamId: string,
    appIdId: string,
  ): Promise<AppleProvisioningProfile> {
    const data = await this.request('downloadProfile', {
      teamId,
      appIdId,
    });
    const profile = data.provisioningProfile;
    const encodedProfile = normalizeBase64(profile?.encodedProfile);
    if (!encodedProfile) throw new AppleNoAnswerError('the profile is missing in it');
    return {
      provisioningProfileId: profile.provisioningProfileId ?? '',
      name: profile.name,
      UUID: profile.UUID,
      status: profile.status,
      type: profile.type,
      expirationDate: normalizeDate(profile.expirationDate),
      encodedProfile,
    };
  }

  async deleteProvisioningProfile(
    teamId: string,
    profileId: string,
  ): Promise<void> {
    await this.request('deleteProfile', {
      teamId,
      provisioningProfileId: profileId,
    });
  }

  // ─── Internal Request Helper ──────────────────────────────────

  /**
   * Send a request to Apple Developer Services (QH65B2 endpoint).
   * Matches the AltSign sendRequestWithURL format:
   *   - Body: XML plist with clientId, protocolVersion, requestId, + params
   *   - Auth: X-Apple-GS-Token + X-Apple-I-Identity-Id headers
   *   - Content-Type: text/x-xml-plist
   *   - Response: XML plist
   */
  private async request(name: keyof typeof DEVELOPER_PATHS, body?: { teamId: string; [field: string]: unknown }): Promise<any> {
    const { yes, canRepeat } = REQUESTS[name];
    for (let triesLeft = canRepeat ? MAX_TRIES - 1 : 0; ; triesLeft--) {
      try {
        return await this.ask(DEVELOPER_PATHS[name], yes, body);
      } catch (error) {
        if (!(error instanceof AppleNoAnswerError) || error.wantsPause || triesLeft === 0) throw error;
        await new Promise(resolve => setTimeout(resolve, this.transport.retryDelayMs * 2 ** (MAX_TRIES - 1 - triesLeft)));
      }
    }
  }

  /** Asks once. Returns Apple's yes, and throws its no or that there was no clear answer. */
  private async ask(path: string, yes: string | undefined, body?: { teamId?: string; [field: string]: unknown }): Promise<any> {
    const xmlBody = buildPlist({
      clientId: APPLE_CLIENT_ID,
      protocolVersion: PROTOCOL_VERSION,
      requestId: randomUUID().toUpperCase(),
      ...body,
    });

    const noAnswer = (error: unknown): never => {
      // SideLink's own fault, so nothing was sent, or the minute is over.
      if (error instanceof AppError) throw error;
      throw new AppleNoAnswerError(String(error));
    };
    const headers = await this.transport.getHeaders(this.session).catch(noAnswer);
    this.mayAsk(body?.teamId);
    const response = await this.transport.send(`${APPLE_ENDPOINTS.developerServices}${path}?clientId=${APPLE_CLIENT_ID}`, headers, xmlBody).catch(noAnswer);

    if (response.status === 401 || response.status === 403) {
      throw new ProvisioningError('APPLE_SESSION_EXPIRED', 'Your Apple session has expired.', 'Try again in a few minutes.');
    }
    const data = saysEnough(response.status) ? null : readAnswer(response.text);
    const hasResult = data?.resultCode !== undefined;
    const resultCode = asNumber(data?.resultCode);
    // Neither a yes nor a no, whatever else is in the answer.
    if (hasResult && resultCode === null) throw new AppleNoAnswerError('its result cannot be read');
    if (resultCode) {
      const reason = data!.userString || data!.resultString || `Error code ${resultCode}`;
      throw new ProvisioningError('APPLE_DEVELOPER_API_ERROR', `Apple refused: ${reason} (code: ${resultCode})`, undefined, resultCode);
    }
    if (resultCode === 0 || (yes && data?.[yes] !== undefined)) return data;
    throw new AppleNoAnswerError(`HTTP ${response.status}`, response.status === 429);
  }
}

/**
 * The same client for a job. Right before each change it asks whether that may still go out, and
 * `mayChange` throws when not. Only a list changes nothing, so whatever is added later is asked about too.
 */
export function askingFirst(client: AppleDeveloperServicesClient, mayChange: () => void | Promise<void>): AppleDeveloperServicesClient {
  return new Proxy(client, {
    get(target, name) {
      const ask: unknown = Reflect.get(target, name);
      if (typeof ask !== 'function') return ask;
      if (String(name).startsWith('list')) return ask.bind(target);
      return async (...args: unknown[]) => {
        await mayChange();
        return ask.apply(target, args);
      };
    },
  });
}

function serialNumberIn(certContent: string | undefined): string {
  try {
    return new X509Certificate(Buffer.from(certContent ?? '', 'base64')).serialNumber;
  } catch {
    return '';
  }
}

/** Null when it cannot be read, or holds something else than an answer. */
function readAnswer(text: string): Record<string, any> | null {
  for (const read of [plistLib.parse, JSON.parse]) {
    try {
      const data: unknown = read(text);
      if (data && typeof data === 'object') return data as Record<string, any>;
    } catch { /* Try the other form. */ }
  }
  return null;
}
