// ─── API Client ──────────────────────────────────────────────────────
// Typed fetch wrapper for the SideLink REST API with 401 interception.

import type {
  AppleAccount,
  DesktopHealthSnapshot,
  DeviceInfo,
  HelperDoctorSnapshot,
  IpaArtifact,
  InstallJob,
  InstallRepairInfo,
  RefreshAnswer,
  RefreshJobReceipt,
  InstalledApp,
  JobLogEntry,
  LogEntry,
  SchedulerSnapshot,
  AutoRefreshState,
  AuthSessionReceipt,
  SettingsImport,
  SourceManifest,
  SourceApp,
  UserSource,
} from '../../../shared/types';
import type { Apple2FAChallenge, AppleCodeState } from '../../../shared/types';
import type { DailyOperationsSnapshot } from '../../../shared/daily-operations';
import { UI_LIMITS } from '../../../shared/constants';

const BASE = '/api';

/** With a `problem`, the data is true as far as it goes, and something could not be found out. */
interface ApiRes<T = unknown> {
  ok: boolean;
  data?: T;
  error?: string;
  problem?: string;
  /** Only for what can be replaced as a whole. */
  version?: string;
}
interface ApiErrorShape { error?: string; ok?: boolean }

type RequestOptions = {
  signal?: AbortSignal;
  suppressSessionExpiryHandling?: boolean;
  idempotencyKey?: string;
  /** The answer is the data itself, without `ok` around it. */
  bare?: boolean;
  /** The version somebody has seen and wants to replace. SideLink does it only while that is still the one. */
  replaces?: string;
};

type ReadRequestOptions = Pick<RequestOptions, 'signal'>;

/** Where the first login can be made: on this computer, with a code, or only on the one SideLink runs on. */
export type SetupAccess = 'here' | 'code' | 'elsewhere';

export interface AppleAppIdRecord {
  id: string;
  accountId: string;
  teamId: string;
  portalAppIdId: string;
  bundleId: string;
  name: string;
  originalBundleId: string;
  createdAt: string;
  accountAppleId?: string;
  teamName?: string;
  /** The app on a phone that needs this App ID. */
  usedBy: string | null;
}

export interface AppleAppIdUsageRecord {
  accountId: string;
  appleId: string;
  teamId: string;
  active: number;
  weeklyCreated: number;
  /** Null unless the account is known to be free. */
  weeklyLimit: number | null;
}

export interface AppleCertificateRecord {
  id: string;
  accountId: string;
  teamId: string;
  serialNumber: string;
  commonName: string;
  expiresAt: string;
  revokedAt?: string | null;
  /** SideLink cannot see it at Apple and asks to replace it. No proof that it has ended. */
  notSeenSince?: string | null;
  createdAt: string;
  accountAppleId?: string;
  teamName?: string;
}

export interface AppUpdateInfo {
  installedAppId: string;
  appName: string;
  bundleId: string;
  /** Null when SideLink only knows the build, so nobody can tell which one is newer. */
  installedVersion: string | null;
  installedBuild: string;
  availableVersion: string;
  downloadURL?: string;
}

export interface TrustedSourceRecord {
  id: string;
  name: string;
  url: string;
  iconURL?: string;
  description?: string;
}

export interface CommunitySourceRecord {
  id: string;
  name: string;
  url: string;
  description?: string;
  category?: string;
}

export type AuthStateResetReason = 'session-expired' | 'password-changed';

let onSessionExpired: ((reason: AuthStateResetReason) => void) | null = null;

export function setSessionExpiredHandler(handler: (reason: AuthStateResetReason) => void) {
  onSessionExpired = handler;
}

export function notifyAuthStateReset(reason: AuthStateResetReason = 'password-changed') {
  onSessionExpired?.(reason);
}

// ── CSRF helper —————————————————————————————————
function getCsrfToken(): string | undefined {
  return document.cookie.split('; ').find(c => c.startsWith('_csrf='))?.split('=')[1];
}

function isMutationMethod(method: string): boolean {
  return method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
}

function isLikelySessionExpiryError(errorText: string): boolean {
  const normalized = errorText.toLowerCase();

  // Exact phrases that definitively indicate session expiry
  if (normalized.includes('invalid or expired session')) return true;
  if (normalized.includes('session expired')) return true;
  if (normalized.includes('session has expired')) return true;

  // Require BOTH a session/auth keyword AND an expiry keyword.
  // "authentication required" alone is a missing session, not an expired one.
  const sessionKeywords = ['session', 'token', 'credential'];
  const expiryKeywords = ['expired', 'expir', 'invalid', 'revoked', 'timed out', 'timeout'];

  const hasSession = sessionKeywords.some(k => normalized.includes(k));
  const hasExpiry = expiryKeywords.some(k => normalized.includes(k));

  return hasSession && hasExpiry;
}

function createApiError(status: number, error: string, data?: unknown): Error & { status: number; data?: unknown } {
  return Object.assign(new Error(error), { status, data });
}

async function parseJsonResponse<T>(res: Response): Promise<ApiRes<T> | null> {
  const contentType = res.headers.get('content-type') ?? '';
  if (!contentType.toLowerCase().includes('application/json')) {
    return null;
  }
  return res.json() as Promise<ApiRes<T>>;
}

async function parseResponsePayload<T>(res: Response): Promise<{ json: ApiRes<T> | null; text: string | null }> {
  const json = await parseJsonResponse<T>(res).catch(() => null);
  if (json) {
    return { json, text: null };
  }

  const text = await res.text().catch(() => '');
  return { json: null, text: text.trim() || null };
}

// ── Core request ─────────────────────────────────────────────────────
async function request<T = unknown>(
  method: string,
  path: string,
  body?: unknown,
  opts?: RequestOptions,
): Promise<ApiRes<T>> {
  const init: RequestInit = {
    method,
    credentials: 'include',
    signal: opts?.signal,
    cache: 'no-store',
  };
  const csrfHeaders: Record<string, string> = {};
  if (isMutationMethod(method)) {
    const csrf = getCsrfToken();
    if (csrf) csrfHeaders['X-CSRF-Token'] = csrf;
    if (opts?.idempotencyKey) csrfHeaders['Idempotency-Key'] = opts.idempotencyKey;
    if (opts?.replaces !== undefined) csrfHeaders['If-Match'] = opts.replaces;
  }
  if (body !== undefined) {
    init.headers = { 'Content-Type': 'application/json', ...csrfHeaders };
    init.body = JSON.stringify(body);
  } else if (Object.keys(csrfHeaders).length) {
    init.headers = csrfHeaders;
  }

  const res = await fetch(`${BASE}${path}`, init);
  const { json, text } = await parseResponsePayload<T>(res);
  const fallbackError = text ?? `SideLink gave an answer this page cannot read (HTTP ${res.status})`;
  const payload: ApiRes<T> = opts?.bare && res.ok && json
    ? { ok: true, data: json as T }
    : json ?? { ok: res.ok, error: res.ok ? undefined : fallbackError };

  // Intercept 401 only when it is truly a session/auth expiration case.
  // Apple credential failures also return 401 and must not force logout.
  if (
    res.status === 401
    && !path.startsWith('/auth/')
    && !opts?.suppressSessionExpiryHandling
  ) {
    const errText = payload.error ?? fallbackError;
    if (isLikelySessionExpiryError(errText)) {
      onSessionExpired?.('session-expired');
      throw createApiError(401, 'You were signed out. Sign in again', payload);
    }
  }

  if (!res.ok || !payload.ok) {
    throw createApiError(res.status, payload.error ?? fallbackError, payload);
  }

  return opts?.bare || opts?.replaces !== undefined ? { ...payload, version: res.headers.get('ETag') ?? undefined } : payload;
}

export const api = {
  // ── Auth ────────────────────────────────────────────────────────────
  authStatus: () => request<{ setupComplete: boolean; authenticated: boolean; setup?: SetupAccess }>('GET', '/auth/status'),
  setup: (username: string, password: string, setupCode?: string) =>
    request<AuthSessionReceipt>('POST', '/auth/setup', { username, password, setupCode }),
  login: (username: string, password: string) =>
    request<AuthSessionReceipt>('POST', '/auth/login', { username, password }),
  logout: () => request('POST', '/auth/logout'),
  changePassword: (currentPassword: string, newPassword: string) =>
    request('POST', '/auth/password', { currentPassword, newPassword }),

  // ── Apple Accounts ──────────────────────────────────────────────────
  /** `unlocked` is the number of the lock that its owner says is over. */
  appleSignIn: (appleId: string, password: string, unlocked: number | null = null) =>
    request<AppleAccount | Apple2FAChallenge>('POST', '/apple/signin', { appleId, password, ...(unlocked === null ? {} : { isUnlocked: true, lock: unlocked }) }, {
      suppressSessionExpiryHandling: true,
    }),
  /** From here to the SMS and a new code, `requestId` and `id` are the request on the screen. When that one has ended, nothing goes to Apple. */
  submitApple2FA: (data: { appleId: string; password: string; code: string; requestId: string | undefined }) =>
    request<AppleAccount>('POST', '/apple/2fa', data, {
      suppressSessionExpiryHandling: true,
    }),
  requestAppleSMS: ({ appleId, id }: Pick<Apple2FAChallenge, 'appleId' | 'id'>, phoneNumberId: number) =>
    request<Apple2FAChallenge>('POST', '/apple/2fa/sms', { appleId, phoneNumberId, requestId: id }, {
      suppressSessionExpiryHandling: true,
    }),
  resendAppleCode: ({ appleId, id }: Pick<Apple2FAChallenge, 'appleId' | 'id'>) =>
    request<Apple2FAChallenge>('POST', '/apple/2fa/resend', { appleId, requestId: id }, {
      suppressSessionExpiryHandling: true,
    }),
  getAppleCodeState: (id: string) =>
    request<AppleCodeState>('GET', `/apple/code-requests/${encodeURIComponent(id)}`),
  /** For the hint of a task. Null when this account waits for no code, here and in the next one. */
  getAppleCodeRequest: (accountId: string) =>
    request<Apple2FAChallenge | null>('GET', `/apple/accounts/${encodeURIComponent(accountId)}/code-request`),
  /** For somebody who opens the code on the account. It sends nothing to Apple. */
  openAppleCode: (accountId: string) =>
    request<Apple2FAChallenge | null>('POST', `/apple/accounts/${encodeURIComponent(accountId)}/code-request`),
  listAppleAccounts: () => request<AppleAccount[]>('GET', '/apple/accounts'),
  getAppleAccount: (id: string) => request<AppleAccount>('GET', `/apple/accounts/${encodeURIComponent(id)}`),
  removeAppleAccount: (id: string) => request('DELETE', `/apple/accounts/${encodeURIComponent(id)}`),
  reAuthAccount: (id: string) =>
    request<AppleAccount | Apple2FAChallenge>('POST', `/apple/accounts/${encodeURIComponent(id)}/reauth`, undefined, {
      suppressSessionExpiryHandling: true,
    }),
  reAuthSubmit2FA: (id: string, code: string, requestId: string | undefined) =>
    request<AppleAccount>('POST', `/apple/accounts/${encodeURIComponent(id)}/reauth/2fa`, { code, requestId }, {
      suppressSessionExpiryHandling: true,
    }),

  // ── Devices ─────────────────────────────────────────────────────────
  listDevices: () => request<DeviceInfo[]>('GET', '/devices'),
  refreshDevices: () => request<DeviceInfo[]>('POST', '/devices/refresh'),
  pairDevice: (udid: string) => request('POST', `/devices/${encodeURIComponent(udid)}/pair`),
  getDeviceCapabilities: (udid: string) => request<{ hasLiveContainer: boolean; liveContainerBundleId: string | null; totalAppsInstalled: number }>('GET', `/devices/${encodeURIComponent(udid)}/capabilities`),

  // ── IPAs ────────────────────────────────────────────────────────────
  listIpas: () => request<IpaArtifact[]>('GET', '/ipas'),
  uploadIpa: async (file: File, onProgress?: (pct: number) => void): Promise<ApiRes<IpaArtifact>> => {
    const form = new FormData();
    form.append('ipa', file);
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) onProgress?.(Math.round((e.loaded / e.total) * 100));
      };
      xhr.onload = () => {
        try {
          const json = JSON.parse(xhr.responseText) as ApiRes<IpaArtifact>;
          if (xhr.status === 401 && isLikelySessionExpiryError(json.error ?? '')) {
            onSessionExpired?.('session-expired');
            return reject(createApiError(401, 'You were signed out. Sign in again', json));
          }
          if (xhr.status >= 400 || !json.ok) {
            return reject(createApiError(xhr.status, json.error ?? `Upload failed: ${xhr.status}`, json));
          }
          resolve(json);
        } catch {
          if (xhr.status === 401) {
            onSessionExpired?.('session-expired');
            reject(createApiError(401, 'You were signed out. Sign in again'));
            return;
          }
          reject(createApiError(xhr.status, `Upload failed: ${xhr.status}`));
        }
      };
      xhr.onerror = () => reject(new Error('The connection was lost during the upload'));
      xhr.ontimeout = () => reject(new Error('The upload took too long'));
      xhr.timeout = UI_LIMITS.uploadMs;
      xhr.open('POST', `${BASE}/ipas/upload`);
      xhr.withCredentials = true;
      const csrf = getCsrfToken();
      if (csrf) xhr.setRequestHeader('X-CSRF-Token', csrf);
      xhr.send(form);
    });
  },
  getIpa: (id: string) => request<IpaArtifact>('GET', `/ipas/${encodeURIComponent(id)}`),
  deleteIpa: (id: string) => request('DELETE', `/ipas/${encodeURIComponent(id)}`),
  importIpaFromUrl: (url: string) => request<IpaArtifact>('POST', '/ipas/import-url', { url }),

  // ── Sources ────────────────────────────────────────────────────────
  listSources: () => request<UserSource[]>('GET', '/sources'),
  addSource: (url: string) => request<UserSource>('POST', '/sources', { url }),
  deleteSource: (id: string) => request('DELETE', `/sources/${encodeURIComponent(id)}`),
  refreshSource: (id: string) => request<UserSource>('POST', `/sources/${encodeURIComponent(id)}/refresh`),
  listSourceApps: (id: string) => request<SourceApp[]>('GET', `/sources/${encodeURIComponent(id)}/apps`),
  getSourceManifest: (id: string) => request<SourceManifest>('GET', `/sources/${encodeURIComponent(id)}/manifest`),
  getCombinedSources: () => request<SourceManifest>('GET', '/sources/combined'),
  listTrustedSources: () => request<TrustedSourceRecord[]>('GET', '/sources/trusted-sources'),
  listCommunitySources: () => request<CommunitySourceRecord[]>('GET', '/sources/community'),
  /** Other source apps read this address too, so it answers with the source itself. */
  getSelfHostedSource: () => request<SourceManifest>('GET', '/sources/self-hosted', undefined, { bare: true }),
  updateSelfHostedSource: (manifest: SourceManifest, replaces: string) => request<SourceManifest>('PUT', '/sources/self-hosted', manifest, { replaces }),

  // ── Install / Pipeline ──────────────────────────────────────────────
  startInstall: (params: { accountId: string; ipaId: string; deviceUdid: string; includeExtensions?: boolean; bundleIdStrategy?: string; customDisplayName?: string }, idempotencyKey?: string) =>
    request<InstallJob>('POST', '/install', params, { idempotencyKey }),
  listJobs: () => request<InstallJob[]>('GET', '/install/jobs'),
  getJob: (id: string, opts?: ReadRequestOptions) => request<InstallJob>('GET', `/install/jobs/${encodeURIComponent(id)}`, undefined, opts),
  getJobLogs: (id: string) => request<JobLogEntry[]>('GET', `/install/jobs/${encodeURIComponent(id)}/logs`),
  /** By the rule the install itself goes by. Null when SideLink cannot know. */
  countNewAppIds: ({ accountId, ipaId, deviceUdids, includeExtensions, bundleIdStrategy }: {
    accountId: string; ipaId: string; deviceUdids: string[]; includeExtensions: boolean; bundleIdStrategy?: string;
  }) => {
    const asked = new URLSearchParams([
      ['accountId', accountId], ['ipaId', ipaId], ['includeExtensions', String(includeExtensions)],
      ...(bundleIdStrategy ? [['bundleIdStrategy', bundleIdStrategy]] : []),
      ...deviceUdids.map((deviceUdid) => ['deviceUdid', deviceUdid]),
    ]);
    return request<{ newAppIds: number | null }>('GET', `/install/new-app-ids?${asked}`);
  },
  cancelJob: (jobId: string, expectedRevision: number, expectedUpdatedAt: string) => request(
    'POST',
    `/install/jobs/${encodeURIComponent(jobId)}/cancel`,
    { expectedRevision, expectedUpdatedAt },
  ),
  submitJob2FA: (jobId: string, code: string, requestId: string | undefined, expectedRevision: number, expectedUpdatedAt: string) =>
    request('POST', `/install/jobs/${encodeURIComponent(jobId)}/2fa`, {
      code,
      requestId,
      expectedRevision,
      expectedUpdatedAt,
    }),
  listInstalledApps: () => request<InstalledApp[]>('GET', '/install/apps'),
  checkAppUpdates: () => request<AppUpdateInfo[]>('GET', '/install/apps/updates'),
  removeInstalledApp: (id: string) => request('DELETE', `/install/apps/${encodeURIComponent(id)}?force=1`),
  deactivateInstalledApp: (id: string) => request<InstalledApp>('POST', `/install/apps/${encodeURIComponent(id)}/deactivate`),
  reactivateInstalledApp: (id: string) => request<InstallJob>('POST', `/install/apps/${encodeURIComponent(id)}/reactivate`),
  getInstallRepair: (id: string, opts?: ReadRequestOptions) => request<InstallRepairInfo>('GET', `/install/apps/${encodeURIComponent(id)}/repair`, undefined, opts),
  repairInstalledApp: (id: string, params: { includeExtensions: boolean; artifactSha256: string }, idempotencyKey: string) =>
    request<InstallJob>('POST', `/install/apps/${encodeURIComponent(id)}/repair`, params, { idempotencyKey }),

  // ── System ──────────────────────────────────────────────────────────
  today: () => request<DailyOperationsSnapshot>('GET', '/system/today'),
  listLogs: (level?: string) => request<LogEntry[]>('GET', `/system/logs${level ? `?level=${encodeURIComponent(level)}` : ''}`),
  clearLogs: () => request('DELETE', '/system/logs'),
  getScheduler: () => request<SchedulerSnapshot>('GET', '/system/scheduler'),
  updateScheduler: (config: Partial<{ enabled: boolean; checkIntervalMs: number }>) =>
    request<SchedulerSnapshot>('POST', '/system/scheduler', config),
  triggerRefresh: (installedAppId: string, options: { renewEarly?: boolean } = {}) =>
    request<RefreshAnswer>('POST', `/system/scheduler/refresh/${encodeURIComponent(installedAppId)}`, options),
  triggerRefreshAll: (options: { onlyDue?: boolean } = {}) =>
    request<{
      triggered: number;
      alreadyRunning: number;
      skipped: number;
      needsReview: number;
      errors: string[];
      receipts: RefreshJobReceipt[];
    }>('POST', '/system/scheduler/refresh-all', options),
  getAutoRefreshStates: () => request<AutoRefreshState[]>('GET', '/system/scheduler/states'),
  desktopHealth: () => request<DesktopHealthSnapshot>('GET', '/system/desktop-health'),
  helperDoctor: () => request<HelperDoctorSnapshot & {
    appleRuntime?: {
      isPackaged: boolean;
      hasBundledPython: boolean;
      pythonBinaryPath: string;
      scriptsPath: string;
      ready: boolean;
      checks: {
        helperBinary: boolean;
        selfCheck: boolean;
        anisette: boolean;
        gsaDispatch: boolean;
      };
      error?: string;
    };
  }>('GET', '/system/helper/doctor'),
  ensureHelperIpa: (teamId?: string) =>
    request<{
      built: boolean;
      helperIpaPath: string;
      importedIpa: IpaArtifact;
      teamId?: string | null;
      teamIdSource?: 'request' | 'env' | 'apple-account-authenticated' | 'apple-account-any' | 'xcode-signing-identity' | 'none';
    }>('POST', '/system/helper/ensure', teamId ? { teamId } : {}),
  /** The code that is open. With `fresh` a new one, and the one before it no longer works. */
  helperPairingCode: (fresh = false) =>
    request<{ code: string; expiresAt: string; ttlMs: number; qrPayload?: string; backendUrl?: string; apiBasePath?: string | null; candidateAddresses?: string[]; serverName?: string; serverVersion?: string }>('POST', '/system/helper/pairing-code', { fresh }),

  exportConfig: () => request('GET', '/system/export-config'),
  importConfig: (config: unknown) => request<SettingsImport>('POST', '/system/import-config', config),

  listAppleAppIds: (sync = false) => request<AppleAppIdRecord[]>('GET', `/apple/app-ids${sync ? '?sync=true' : ''}`),
  listAppleAppIdUsage: () => request<AppleAppIdUsageRecord[]>('GET', '/apple/app-ids/usage'),
  deleteAppleAppId: (id: string) => request('DELETE', `/apple/app-ids/${encodeURIComponent(id)}`),
  listAppleCertificates: () => request<AppleCertificateRecord[]>('GET', '/apple/certificates'),
  rotateCertificate: (accountId: string, certificateId: string) => request<{ newCertificate: { id: string; serialNumber: string; commonName: string; expiresAt: string; createdAt: string }; revokedCount: number }>('POST', `/apple/accounts/${encodeURIComponent(accountId)}/rotate-certificate`, { certificateId }, {
    suppressSessionExpiryHandling: true,
  }),
  health: () => request<{ status: string; uptime: number }>('GET', '/health'),

  // ── Webhook ────────────────────────────────────────────────────────
  getWebhookUrl: () => request<{ url: string }>('GET', '/system/webhook'),
  setWebhookUrl: (url: string) => request('PUT', '/system/webhook', { url }),
};
