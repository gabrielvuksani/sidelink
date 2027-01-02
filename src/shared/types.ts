// ─── Shared Types ───────────────────────────────────────────────────
// All types shared between server, client, and helper app.
// This is the single source of truth for the entire SideLink system.

// ─── Apple Account ──────────────────────────────────────────────────

/** `requires_2fa` and `locked` are never saved: the account service asks for them each time. */
export type AppleAccountStatus =
  | 'unauthenticated'
  | 'requires_2fa'
  | 'active'
  | 'session_expired'
  | 'locked';

/** A new sign-in, the code of an open one, another password or address, or first the unlocking at Apple. */
export type AccountNeed = 'sign-in' | 'code' | 'password' | 'unlock';

export interface AppleAccount {
  id: string;
  appleId: string;            // email
  teamId: string;
  teamName: string;
  accountType: 'free' | 'paid' | 'unknown';
  status: AppleAccountStatus;
  /** The code of what made it wait for its owner. src/shared/apple-account-words.ts has the words. */
  statusReason?: string | null;
  /** Those words, as the pages and the phone get them. Empty for an account that works. */
  waitsBecause?: string;
  /** What its owner has to do. See `whatAccountNeeds`. */
  needs?: AccountNeed | null;
  /** Until when nothing may sign in, or until when the open code cannot be entered. */
  signInPausedUntil?: string | null;
  /** The number of the lock that holds, or that nobody knows of for certain. Whoever says that it is over sends it back. */
  lock?: number | null;
  /** Encrypted password stored for re-auth */
  passwordEncrypted?: string;
  /** JSON-serialized auth cookies */
  cookiesJson?: string;
  /** Persisted Apple DSID / identity identifier for developer-services reuse */
  sessionId?: string;
  lastAuthAt: string | null;  // ISO
  createdAt: string;
}

export interface AppleAuthInit {
  appleId: string;
  password: string;
}

export interface AppleTrustedPhoneNumber {
  id: number;
  numberWithDialCode: string;
}

/** What a page needs to ask a person for Apple's code. */
export interface Apple2FAChallenge {
  requires2FA: true;
  /** Of this one request. A screen asks with it for the `AppleCodeState`. */
  id: string;
  /** How long a code can still be entered. No time of day, because the clock of another device can be wrong. */
  msLeft: number;
  appleId: string;
  authType: string;
  trustedPhoneNumbers: AppleTrustedPhoneNumber[];
  /** The ID of a phone, or null when Apple has sent no code. */
  sentTo: 'devices' | number | null;
  /** How many codes Apple has sent for it. When it grows, what was typed before does not work any more. */
  codesSent: number;
  /** Why the newest code was not sent. */
  problem: string | null;
}

/** Whether a code can still be entered, also for an account that is not saved yet. */
export interface AppleCodeState {
  /** With another `id` when Apple has asked this sign-in for another code. Null when no code can be entered any more. */
  request: Apple2FAChallenge | null;
  /** Somebody has signed in since, and the account still is. */
  isSignedIn: boolean;
}

export interface Apple2FASubmit {
  appleId: string;
  password: string;
  code: string;
}

// ─── Certificates ───────────────────────────────────────────────────

export interface CertificateRecord {
  id: string;
  accountId: string;
  teamId: string;
  serialNumber: string;
  commonName: string;
  /** PEM-encoded certificate from Apple */
  certificatePem: string;
  /** PEM-encoded private key (encrypted at rest in DB) */
  privateKeyPem: string;
  portalCertificateId: string;
  expiresAt: string;         // ISO
  revokedAt: string | null;
  /** Apple was asked to end it and gave no clear answer. Until that is settled nothing is signed with it. */
  askedToEndAt?: string | null;
  createdAt: string;
}

// ─── App IDs ────────────────────────────────────────────────────────

export interface AppIdRecord {
  id: string;
  accountId: string;
  teamId: string;
  portalAppIdId: string;
  bundleId: string;          // e.g. com.sidelink.XXXX
  name: string;
  originalBundleId: string;  // the original bundle ID from the IPA
  createdAt: string;
}

// ─── Provisioning Profiles ──────────────────────────────────────────

export interface ProvisioningProfileRecord {
  id: string;
  accountId: string;
  teamId: string;
  portalProfileId: string;
  appIdId: string;
  bundleId: string;
  /** Base64-encoded .mobileprovision data */
  profileData: string;
  expiresAt: string;
  createdAt: string;
  /** When a phone refused it. Then it is not used again. */
  refusedAt?: string | null;
}

// ─── Devices ────────────────────────────────────────────────────────

export type DeviceConnectionState = 'online' | 'unpaired';
export type DeviceTransport = 'usb' | 'wifi' | 'unknown';

export interface DeviceInfo {
  udid: string;
  name: string;
  model: string;
  productType: string;        // e.g. iPhone15,2
  iosVersion: string;
  connection: DeviceConnectionState;
  transport: DeviceTransport;
  wifiAddress: string | null;
  /** Use macOS's authenticated native tunnel, selected by UDID. */
  nativeTunnel?: boolean;
  paired: boolean;
  /** SideLink could not look just now, so this is how things were before. Pages show it, and nothing starts for it. */
  isUncertain?: true;
  batteryLevel?: number | null;
  diskTotalBytes?: number | null;
  diskAvailableBytes?: number | null;
}

export interface DeviceRegistration {
  id: string;
  accountId: string;
  teamId: string;
  udid: string;
  portalDeviceId: string;
  deviceName: string;
  registeredAt: string;
}

// ─── IPA Artifacts ──────────────────────────────────────────────────

export interface IpaArtifact {
  id: string;
  filename: string;
  originalName: string;
  filePath: string;
  fileSize: number;
  bundleId: string;
  bundleName: string;
  bundleVersion: string;
  bundleShortVersion: string;
  minOsVersion: string | null;
  /** Base64-encoded app icon (if extracted) */
  iconData: string | null;
  entitlements: Record<string, unknown>;
  warnings: string[];
  /** App extensions found in the IPA (PlugIns/*.appex) */
  extensions: Array<{ bundleId: string; name: string }>;
  uploadedAt: string;
  /** Present when a previous version with the same bundleId exists */
  previousVersion?: {
    id: string;
    version: string;
    fileSize: number;
  } | null;
}

// ─── Install Jobs ───────────────────────────────────────────────────

export type JobStatus = 'queued' | 'running' | 'waiting_2fa' | 'completed' | 'failed';
export type StepStatus = 'pending' | 'running' | 'completed' | 'failed' | 'skipped';

export type PipelineStepName =
  | 'validate'
  | 'authenticate'
  | 'provision'
  | 'sign'
  | 'install'
  | 'register';

export interface PipelineStep {
  name: PipelineStepName;
  status: StepStatus;
  startedAt: string | null;
  completedAt: string | null;
  error: string | null;
  /** What people should know although it went well, for example that a part of the app was left out. */
  note?: string;
}

export type BundleIdStrategy = 'deterministic' | 'randomized';
export type InstallJobOperation = 'install' | 'refresh' | 'reactivation' | 'repair';
export type InstallJobOutcome = 'installed' | 'renewed' | 'reactivated' | 'not_needed';

/** The effective, reproducible choices of a successfully verified install. */
export interface InstallRecipe {
  version: 1;
  accountId: string;
  teamId: string;
  deviceUdid: string;
  originalBundleId: string;
  effectiveBundleId: string;
  bundleIdStrategy: BundleIdStrategy;
  includeExtensions: boolean;
  extensions: Array<{ originalBundleId: string; effectiveBundleId: string }>;
  customDisplayName: string | null;
  displayName: string;
  entitlementPolicy: 'profile-constrained-v1';
  artifact: { ipaId: string; sha256: string; bundleVersion: string; bundleShortVersion: string };
}

/** Device metadata read back after installation, separate from host profile expiry. */
export interface InstallVerification {
  deviceUdid: string;
  deviceName: string;
  bundleId: string;
  bundleVersion: string;
  bundleShortVersion: string;
  profileValidated: true;
  verifiedAt: string;
  /** Where the recorded expiry was confirmed: on the phone, or only from Apple's issued profile. */
  profileExpirySource: 'issued-profile' | 'device-profile';
  /** Why device confirmation was not possible, when the source is the issued profile. */
  deviceProfileCheck?: 'unavailable' | 'not_found';
  deviceProfiles?: DeviceProfileIdentity[];
}

export interface DeviceProfileIdentity {
  uuid: string;
  applicationIdentifier: string;
  expiresAt: string;
}

export type DeviceProfileCheck =
  | { status: 'matched'; expiresAt: string; profiles: DeviceProfileIdentity[] }
  | { status: 'not_found'; missing: string[] };

export interface InstalledVersion {
  /** Null when an older version of SideLink did not save it. */
  version: string | null;
  build: string;
}

export interface InstallRepairInfo {
  installedAppId: string;
  appName: string;
  bundleId: string;
  deviceUdid: string;
  deviceName: string | null;
  accountId: string;
  accountAppleId: string | null;
  repairRequired: boolean;
  installedVersion: InstalledVersion;
  /** An older version of SideLink installed the app and saved no settings. */
  olderVersion: boolean;
  unavailableReason: string | null;
  artifact: {
    id: string;
    name: string;
    bundleId: string;
    version: string;
    build: string;
    sha256: string;
    extensions: Array<{ bundleId: string; name: string }>;
    /** The app was installed from another file. The owner has to say it is the same one. */
    replacesDeletedFile: boolean;
    /** It is the same app and version, but no longer the file the app was installed from. */
    hasChanged: boolean;
  } | null;
}

export interface InstallJob {
  id: string;
  /** Null when the source IPA was removed after this durable job was created. */
  ipaId: string | null;
  deviceUdid: string;
  accountId: string;
  /** Whether extensions should be included in signing */
  includeExtensions: boolean;
  /** How SideLink makes the new bundle ID of an app: from the one it came with, or at random. */
  bundleIdStrategy: BundleIdStrategy;
  /** Optional custom display name for the installed app */
  customDisplayName: string | null;
  /** Immutable app name captured when this durable receipt is admitted. */
  receiptAppName: string;
  /** User-visible operation that created this pipeline job. */
  operation: InstallJobOperation;
  /** Existing installed-app record this operation is acting on, when applicable. */
  installedAppId: string | null;
  /** Set once scheduler-visible terminal effects have been reconciled. */
  outcomeReconciledAt: string | null;
  outcome?: InstallJobOutcome | null;
  outcomeReason?: 'not_due' | 'deactivated' | 'active' | 'too_early' | null;
  installRecipe?: InstallRecipe | null;
  verification?: InstallVerification | null;
  /** Explicit artifact confirmation for a legacy repair; never inferred. */
  repairArtifactSha256?: string | null;
  /** The owner asked for this renewal before it was due. */
  renewEarly?: boolean;
  status: JobStatus;
  currentStep: string | null;
  steps: PipelineStep[];
  error: string | null;
  /** How things stood when it failed, for the server. Null for a job of an older version. */
  failedWhen?: Circumstances | null;
  /** This failure has been settled since, so its message asks for nothing any more. Worked out for each answer about a job. An event does not say it. */
  isSettled?: boolean;
  /** Durable monotonic version used to order updates with identical timestamps. */
  revision: number;
  createdAt: string;
  updatedAt: string;
}

/**
 * What can settle a failure. Counts and no comparing of times, because somebody can set the clock,
 * and then a success from before the failure would look like one since.
 */
export interface Circumstances {
  /** How often this app was put on its device. Null without an app. */
  renewals: number | null;
  hasCertificateEnded: boolean;
  certificates: number;
  endedCertificates: number;
  /** When somebody or SideLink last signed in. Only whether it is still the same counts. */
  signedInAt: string | null;
}

export interface RefreshJobReceipt {
  disposition: 'accepted' | 'already_running';
  job: InstallJob;
}

/** Without a free place the app waits in line, and there is no job yet. */
export type RefreshAnswer = RefreshJobReceipt | { disposition: 'waiting'; job: null };

// ─── Installed Apps ─────────────────────────────────────────────────

/** The Apple Account of the app is gone, SideLink uses another Apple team now, or what it saved names two teams. */
export type InstallAgainReason = 'account-gone' | 'other-team' | 'unclear-team';

export interface InstalledApp {
  id: string;
  deviceUdid: string;
  /** What the phone is called, as far as SideLink knows. Only in the list for the pages. */
  deviceName?: string | null;
  accountId: string;
  /** Null when the source IPA was removed after installation. */
  ipaId: string | null;
  status: 'active' | 'deactivated';
  bundleId: string;
  originalBundleId: string;
  appName: string;
  /** As it was saved. Older versions saved the build here, so show `installedVersion`. */
  appVersion: string;
  installedVersion?: InstalledVersion;
  certificateId: string;
  profileId: string;
  signedIpaPath: string;
  installedAt: string;
  expiresAt: string;
  lastRefreshAt?: string | null;
  refreshCount?: number;
  installRecipe?: InstallRecipe | null;
  /** When Apple stopped listing the certificate it was signed with. The app may not open until it is renewed. */
  certificateEndedAt?: string | null;
  /** SideLink cannot renew this app until its owner does something. `whatHelps` says what. The server works all three out in one place, see `answerRenewal`. */
  renewalRepairRequired?: boolean;
  /** All it needs is the file it was installed from. It was deleted in Library, it is gone from the disk, or another one lies in its place. */
  sourceFileMissing?: boolean;
  /** SideLink can never sign the same app again. */
  mustInstallAgain?: InstallAgainReason | null;
  verification?: InstallVerification | null;
}

// ─── Scheduler ──────────────────────────────────────────────────────

export interface SchedulerConfig {
  enabled: boolean;
  checkIntervalMs: number;
  refreshThresholdMs?: number;
}

export interface SchedulerSnapshot {
  enabled: boolean;
  running: boolean;
  checkIntervalMs: number;
  refreshThresholdMs: number;
  lastCheckAt: string | null;
  lastError: string | null;
  pendingRefreshCount: number;
}

/**
 * What a due renewal waits for: a sign-in, the owner who unlocks the account at Apple, the time when
 * SideLink may sign in again without Apple locking the account, the owner who replaces the certificate or renews while automatic
 * renewal is off, the phone, its next try, the next time SideLink asks Apple for a certificate, an older
 * certificate with which Apple ends every new profile, or Apple's answer whether it has ended the one in use.
 */
export type RenewalWait = 'sign-in' | 'unlock' | 'sign-in-pause' | 'certificate' | 'owner' | 'phone' | 'retry' | 'certificate-retry' | 'old-certificate' | 'apple-answer';

export interface AutoRefreshState {
  installedAppId: string;
  bundleId: string;
  appName: string;
  deviceUdid: string;
  expiresAt: string;
  isExpired: boolean;
  /** Inside the saved renewal window, also when the owner has to do something first. */
  isDue: boolean;
  /** Due, and SideLink can renew it by itself. */
  needsRefresh: boolean;
  msUntilExpiry: number;
  refreshInProgress: boolean;
  /** Null when nothing holds a due renewal up: it runs already or comes next. */
  waitsFor: RenewalWait | null;
  /** When SideLink tries again, for `retry`, `sign-in-pause`, `certificate-retry`, `old-certificate` and `apple-answer`. For `sign-in` when that is possible, if not now. */
  nextTryAt: string | null;
  /** What happens next, ready to show, for every app that is due. */
  nextStep: string | null;
  lastRefreshAt: string | null;
  lastError: string | null;
  /** Why the last try failed, ready to show. Null when the next step says the same. */
  failureReason: string | null;
}

// ─── Logs ───────────────────────────────────────────────────────────

export type LogLevel = 'info' | 'warn' | 'error' | 'debug';

export interface LogEntry {
  id: string;
  level: LogLevel;
  code: string;
  message: string;
  meta: Record<string, unknown> | null;
  at: string;
}

export interface JobLogEntry {
  id: string;
  jobId: string;
  /** Durable per-job order allocated by SQLite. */
  sequence: number;
  step: PipelineStepName | null;
  level: LogLevel;
  message: string;
  meta: Record<string, unknown> | null;
  at: string;
}

export type HelperJobCommand = 'cancel' | 'submit_2fa';

export interface HelperJobStep {
  name: PipelineStepName;
  status: StepStatus;
  startedAt: string | null;
  completedAt: string | null;
  note?: string;
}

/** Allowlisted install-job projection safe to expose across the helper boundary. */
export interface HelperJob {
  id: string;
  title: string;
  detail: string;
  operation: InstallJobOperation;
  status: JobStatus;
  outcome?: InstallJobOutcome | null;
  outcomeReason?: 'not_due' | 'deactivated' | 'active' | 'too_early' | null;
  currentStep: PipelineStepName | null;
  steps: HelperJobStep[];
  revision: number;
  createdAt: string;
  updatedAt: string;
  eligibleCommands: HelperJobCommand[];
  /** The code it waits for. When this changes, what somebody has typed before does not work any more. */
  codeRequest?: Pick<Apple2FAChallenge, 'id' | 'codesSent'>;
}

export interface HelperJobUpdateSignal {
  jobId: string;
  revision: number;
  status: JobStatus;
}

export type HelperJobLogEntry = Omit<JobLogEntry, 'meta'>;

// ─── Local Auth (admin dashboard) ───────────────────────────────────

export interface UserRecord {
  id: string;
  username: string;
  role: string;
  createdAt: string;
}

export interface UserSession {
  token: string;
  userId: string;
  expiresAt: string;
  createdAt: string;
}

export interface AuthSessionReceipt {
  userId: string;
  expiresAt: string;
}

// ─── Config ─────────────────────────────────────────────────────────

export interface AppConfig {
  port: number;
  host: string;
  uploadDir: string;
  dbPath: string;
  encryptionSecret: string;
}

// ─── API DTOs ───────────────────────────────────────────────────────

export interface ApiResponse<T = void> {
  ok: boolean;
  data?: T;
  error?: string;
}

export interface DashboardState {
  accounts: AppleAccount[];
  devices: DeviceInfo[];
  ipas: IpaArtifact[];
  jobs: InstallJob[];
  installedApps: InstalledApp[];
  scheduler: SchedulerSnapshot;
  weeklyAppIdUsage?: Record<string, {
    accountId: string;
    teamId: string;
    used: number;
    limit: number;
    windowDays: number;
  }>;
}

export interface InstallRequest {
  ipaId: string;
  deviceUdid: string;
  accountId: string;
  includeExtensions?: boolean;
  mode?: 'full' | 'resign-only';
  bundleIdStrategy?: BundleIdStrategy;
  customDisplayName?: string;
}

// ─── Sources ─────────────────────────────────────────────────────────

export type SourceAppCategory =
  | 'developer'
  | 'entertainment'
  | 'games'
  | 'lifestyle'
  | 'photo-video'
  | 'social'
  | 'utilities'
  | 'other';

export interface SourceScreenshot {
  imageURL: string;
  width?: number;
  height?: number;
}

export interface SourceScreenshots {
  iphone?: SourceScreenshot[];
  ipad?: SourceScreenshot[];
}

export interface SourceAppVersion {
  version: string;
  buildVersion?: string;
  marketingVersion?: string;
  date?: string;
  localizedDescription?: string;
  downloadURL: string;
  size?: number;
  minOSVersion?: string;
  maxOSVersion?: string;
  assetURLs?: Record<string, string>;
}

export interface SourceAppPermissions {
  entitlements?: string[];
  privacy?: Record<string, string>;
}

export interface SourceAppPatreon {
  pledge?: number;
  currency?: string;
  benefit?: string;
  tiers?: string[];
}

export interface SourceApp {
  name: string;
  bundleIdentifier: string;
  developerName?: string;
  subtitle?: string;
  localizedDescription?: string;
  iconURL?: string;
  tintColor?: string;
  category?: SourceAppCategory;
  screenshots?: SourceScreenshots;
  versions?: SourceAppVersion[];
  appPermissions?: SourceAppPermissions;
  patreon?: SourceAppPatreon;
  /** Legacy flat array of screenshot image URLs (AltStore v1 format). */
  screenshotURLs?: string[];
  // Legacy/simplified compatibility fields.
  version?: string;
  versionDate?: string;
  versionDescription?: string;
  downloadURL?: string;
  size?: number;
}

export interface SourceNews {
  identifier?: string;
  title: string;
  caption?: string;
  date?: string;
  tintColor?: string;
  imageURL?: string;
  notify?: boolean;
  url?: string;
  appID?: string;
}

export interface SourceManifest {
  name: string;
  identifier?: string;
  subtitle?: string;
  description?: string;
  iconURL?: string;
  headerURL?: string;
  website?: string;
  tintColor?: string;
  sourceURL?: string;
  patreonURL?: string;
  featuredApps?: string[];
  news?: SourceNews[];
  apps: SourceApp[];
}

export interface UserSource {
  id: string;
  name: string;
  url: string;
  identifier: string | null;
  iconURL: string | null;
  enabled: boolean;
  isBuiltIn: boolean;
  appCount: number;
  lastFetchedAt: string | null;
  createdAt: string;
}

/** What became of each part of an imported settings file. Sources are given by name. */
export interface SettingsImport {
  sourcesImported: number;
  added: string[];
  existing: string[];
  failed: Array<{ name: string; reason: string }>;
  /** Null when the file has none. A different one is not imported: the one that is here stays until its owner replaces it. */
  ownSource: null | {
    state: 'added' | 'same' | 'different';
    inFile: { name: string; appCount: number };
    here: { name: string; appCount: number };
    /** Of the one that is here. Replacing it counts only while it is still that one. */
    version: string;
  };
  renewalSettings: boolean;
}

export interface UserSourceWithManifest extends UserSource {
  cachedManifest: SourceManifest | null;
}

// ─── Helper Diagnostics ─────────────────────────────────────────────

export interface HelperDoctorSnapshot {
  platform: string;
  helperIpaPath: string;
  helperIpaExists: boolean;
  helperProjectDir: string;
  xcodeProjectExists: boolean;
  projectYmlExists: boolean;
  hasXcodebuild: boolean;
  hasXcodegen: boolean;
  appleAuthReady?: boolean;
  appleAuthError?: string | null;
  helperPaired?: boolean;
  helperTokenSource?: 'db' | 'env' | 'none';
  helperPairedAt?: string | null;
  pairingCodeExpiresAt?: string | null;
  pairingCodeActive?: boolean;
  detectedTeamId?: string | null;
  detectedTeamIdSource?: 'request' | 'env' | 'apple-account-authenticated' | 'apple-account-any' | 'xcode-signing-identity' | 'none';
}

export interface HealthSnapshot {
  status: string;
  uptime: number;
}

export interface HelperPairingStateSnapshot {
  paired: boolean;
  tokenSource: 'db' | 'env' | 'none';
  staysAfterReset: boolean;
  pairedAt: string | null;
  pairingCodeExpiresAt: string | null;
  pairingCodeActive: boolean;
}

export interface DesktopHealthSnapshot {
  runtime: {
    status: string;
    uptime: number;
    version: string;
    setupComplete: boolean;
  };
  helper: {
    doctor: HelperDoctorSnapshot;
    pairing: HelperPairingStateSnapshot;
  };
  accounts: {
    total: number;
    active: number;
    needsAttention: number;
  };
  devices: {
    total: number;
    online: number;
    paired: number;
  };
  installs: {
    queued: number;
    running: number;
    waitingFor2FA: number;
    recentFailures: number;
  };
  scheduler: SchedulerSnapshot;
  readiness: {
    overall: boolean;
    issues: string[];
  };
}

// ─── SSE Events ─────────────────────────────────────────────────────

export const SSE_EVENT_TYPES = [
  'device-update',
  'job-update',
  'job-log',
  'app-update',
  'account-update',
  'log',
  'scheduler-update',
] as const;

export type SSEEventType = (typeof SSE_EVENT_TYPES)[number];

export interface SSEEvent {
  type: SSEEventType;
  data: unknown;
}

// ─── Reset Of The Desktop App ───────────────────────────────────────

/** What goes and what stays. The question and the deletion go by the same facts: src/desktop/reset.ts. */
export interface ResetScope {
  dataDir: string;
  /** Where the app files are, when the person chose another folder for them. It stays. */
  uploadDir: string | null;
  /** Only one of its own goes, and with it every copy of the folder is lost. Folders from before 0.9.0 share one. With "none" it is not in the key store. */
  key: 'own' | 'shared' | 'none';
}
