// ─── Database ───────────────────────────────────────────────────────
// SQLite-backed persistence for the entire SideLink system.
// Single-file state with WAL mode, integrity checking, and migration.

import fs from 'node:fs';
import path from 'node:path';
import { v4 as uuid } from 'uuid';
import { answerRenewal, installedVersion, parseInstallRecipe } from '../services/install-recipe';
import { readCircumstances } from '../services/settled-failure';
import { readSourceManifest } from '../services/source-manifest';
import { safeDecrypt, tryDecrypt } from '../utils/safe-decrypt';
import { ensurePrivateDir, isFileGone, makePrivate, stampOf } from '../utils/paths';
import { BACKUPS, backupsIn, checkDatabase, databaseAt, freeName, isTaken, realPlace, SIDES } from '../../shared/folder';
import { certificateEnd } from '../utils/certificate';
import { AppError, NotFoundError } from '../utils/errors';
import type {
  AppleAccount,
  CertificateRecord,
  AppIdRecord,
  ProvisioningProfileRecord,
  DeviceRegistration,
  IpaArtifact,
  InstallJob,
  InstalledApp,
  InstallRecipe,
  LogEntry,
  JobLogEntry,
  LogLevel,
  PipelineStep,
  SourceManifest,
  UserSource,
  UserSourceWithManifest,
} from '../../shared/types';
import type { EncryptionProvider } from '../types';
import { TimedSqlite } from './noted-times';
import {
  JOB_LOG_RETENTION,
  serializeJobLogMeta,
  terminalJobLogCutoff,
  truncateUtf8,
} from './job-log-retention';

export const SCHEMA_VERSION = 25;

export class DatabaseQuarantinedError extends Error {
  constructor(readonly backupDirectory: string) {
    super(`SideLink's database is damaged. SideLink put a copy in ${backupDirectory}. Bring back an older copy that works, then start SideLink again.`);
    this.name = 'DatabaseQuarantinedError';
  }
}

/** It stays where it is. Behind a link it is on another disk, and with only the link gone the next start would quietly begin with an empty one. */
export class DatabaseDamagedError extends Error {
  readonly isLinked: boolean;
  constructor(file: string) {
    const isLinked = databaseAt(file) === 'linked';
    super([
      `SideLink's database is damaged. SideLink left it as it is: ${isLinked ? realPlace(file) : file}. Bring back an older copy that works, then start SideLink again.`,
      ...(isLinked ? [`If you have no such copy, delete the link that leads to it: ${file}. SideLink then starts empty.`] : []),
    ].join('\n'));
    this.name = 'DatabaseDamagedError';
    this.isLinked = isLinked;
  }
}

/** The database is whole, but this SideLink cannot use it. Its message says which one can. */
export class OtherDatabaseError extends Error {}

export type IpaLookupMetadata = Pick<IpaArtifact, 'id' | 'bundleName'>;

export type JobIdempotencyLookup =
  | { disposition: 'replayed'; job: InstallJob }
  | { disposition: 'conflict' }
  | null;

export interface SavedCertificateRequest {
  csrBase64: string;
  privateKeyPem: string;
  sentAt: string | null;
  acceptedAt: string | null;
}

export interface CertificateTries {
  lastAt: string;
  count: number;
  /** When Apple ends every new profile right now, because of an older certificate. Null when they last as long as they should. */
  profilesEndAt: string | null;
}

export type JobAdmissionScope = 'global' | 'device';

export type JobAdmissionResult = Exclude<JobIdempotencyLookup, null>
  | { disposition: 'created'; job: InstallJob }
  | { disposition: 'rejected'; scope: JobAdmissionScope };

export function isRecoverableDatabaseCorruption(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = 'code' in error && typeof error.code === 'string' ? error.code : '';
  if (/^SQLITE_(?:CORRUPT|NOTADB)(?:_|$)/.test(code)) return true;
  if (code) return false;
  const message = error instanceof Error ? error.message : String(error);
  return /database disk image is malformed|file is not a database/i.test(message);
}

/** One damaged value must not take the rest of its row, or every other row, with it. */
function readJson<T>(text: string | null | undefined, fits: (value: any) => boolean, otherwise: T): T {
  try {
    const value = text ? JSON.parse(text) : null;
    return fits(value) ? value as T : otherwise;
  } catch {
    return otherwise;
  }
}

const isRecord = (value: unknown) => !!value && typeof value === 'object' && !Array.isArray(value);
const isListOf = (fits: (value: any) => boolean) => (value: unknown) => Array.isArray(value) && value.every(fits);
const isStep = (value: any) => isRecord(value) && typeof value.name === 'string' && typeof value.status === 'string';
const isExtension = (value: any) => isRecord(value) && typeof value.bundleId === 'string' && typeof value.name === 'string';

// Migration steps — each bumps the version by 1
type Migration = { version: number; description: string; sql: string };
const MIGRATIONS: Migration[] = [
  // Version 2: Add job_command_runs table for command audit trail,
  // add indexes for common queries
  {
    version: 2,
    description: 'Add command audit trail and performance indexes',
    sql: `
      CREATE TABLE IF NOT EXISTS job_command_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id TEXT NOT NULL,
        step_name TEXT,
        command TEXT NOT NULL,
        args TEXT,
        cwd TEXT,
        exit_code INTEGER,
        stdout TEXT,
        stderr TEXT,
        duration_ms INTEGER,
        notes TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_job_command_runs_job ON job_command_runs(job_id);
      CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status);
      CREATE INDEX IF NOT EXISTS idx_jobs_device ON jobs(device_udid);
      CREATE INDEX IF NOT EXISTS idx_installed_expires ON installed_apps(expires_at);
      CREATE INDEX IF NOT EXISTS idx_certs_account ON certificates(account_id, team_id);
    `,
  },
  // Version 3: Add unique constraint on installed_apps(device_udid, bundle_id)
  {
    version: 3,
    description: 'Add unique constraint on installed_apps to prevent duplicates',
    sql: `
      CREATE UNIQUE INDEX IF NOT EXISTS idx_installed_device_bundle ON installed_apps(device_udid, bundle_id);
    `,
  },
  // Version 4: Fix FK constraints — add ON DELETE SET NULL for ipa_id references
  // so deleting an IPA doesn't orphan or cascade-delete jobs/installed_apps.
  {
    version: 4,
    description: 'Fix FK constraints on jobs and installed_apps ipa_id columns',
    sql: `
      -- Recreate jobs table with ON DELETE SET NULL for ipa_id
      CREATE TABLE IF NOT EXISTS jobs_v4 (
        id TEXT PRIMARY KEY,
        ipa_id TEXT,
        device_udid TEXT NOT NULL,
        account_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        current_step TEXT,
        steps_json TEXT NOT NULL DEFAULT '[]',
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (ipa_id) REFERENCES ipas(id) ON DELETE SET NULL,
        FOREIGN KEY (account_id) REFERENCES apple_accounts(id) ON DELETE CASCADE
      );
      INSERT OR IGNORE INTO jobs_v4 SELECT * FROM jobs;
      DROP TABLE IF EXISTS jobs;
      ALTER TABLE jobs_v4 RENAME TO jobs;
      CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status);
      CREATE INDEX IF NOT EXISTS idx_jobs_device ON jobs(device_udid);

      -- Recreate installed_apps table with ON DELETE SET NULL for ipa_id
      CREATE TABLE IF NOT EXISTS installed_apps_v4 (
        id TEXT PRIMARY KEY,
        device_udid TEXT NOT NULL,
        account_id TEXT NOT NULL,
        ipa_id TEXT,
        bundle_id TEXT NOT NULL,
        original_bundle_id TEXT NOT NULL,
        app_name TEXT NOT NULL,
        app_version TEXT NOT NULL,
        certificate_id TEXT NOT NULL,
        profile_id TEXT NOT NULL,
        signed_ipa_path TEXT NOT NULL,
        installed_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        last_refresh_at TEXT,
        refresh_count INTEGER NOT NULL DEFAULT 0,
        FOREIGN KEY (account_id) REFERENCES apple_accounts(id) ON DELETE CASCADE,
        FOREIGN KEY (ipa_id) REFERENCES ipas(id) ON DELETE SET NULL,
        UNIQUE(device_udid, bundle_id)
      );
      INSERT OR IGNORE INTO installed_apps_v4 (
        id, device_udid, account_id, ipa_id, bundle_id, original_bundle_id,
        app_name, app_version, certificate_id, profile_id, signed_ipa_path,
        installed_at, expires_at, last_refresh_at, refresh_count
      )
      SELECT
        id, device_udid, account_id, ipa_id, bundle_id, original_bundle_id,
        app_name, app_version, certificate_id, profile_id, signed_ipa_path,
        installed_at, expires_at, last_refresh_at, refresh_count
      FROM installed_apps;
      DROP TABLE IF EXISTS installed_apps;
      ALTER TABLE installed_apps_v4 RENAME TO installed_apps;
      CREATE INDEX IF NOT EXISTS idx_installed_expires ON installed_apps(expires_at);
    `,
  },
  // Version 5: Add extensions column to ipas, include_extensions to jobs
  {
    version: 5,
    description: 'Add IPA extensions metadata and job include_extensions flag',
    sql: `
      ALTER TABLE ipas ADD COLUMN extensions TEXT DEFAULT '[]';
      ALTER TABLE jobs ADD COLUMN include_extensions INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    version: 6,
    description: 'Add source management table with cached manifests',
    sql: `
      CREATE TABLE IF NOT EXISTS app_sources (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        url TEXT NOT NULL UNIQUE,
        identifier TEXT,
        icon_url TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        is_builtin INTEGER NOT NULL DEFAULT 0,
        cached_manifest TEXT,
        last_fetched_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_app_sources_enabled ON app_sources(enabled);
      CREATE INDEX IF NOT EXISTS idx_app_sources_builtin ON app_sources(is_builtin);
    `,
  },
  {
    version: 7,
    description: 'Track installed app activation status',
    sql: `
      ALTER TABLE installed_apps ADD COLUMN status TEXT NOT NULL DEFAULT 'active';
      CREATE INDEX IF NOT EXISTS idx_installed_status ON installed_apps(status);
    `,
  },
  {
    version: 8,
    description: 'Track installed apps separately per account',
    sql: `
      CREATE TABLE IF NOT EXISTS installed_apps_v8 (
        id TEXT PRIMARY KEY,
        device_udid TEXT NOT NULL,
        account_id TEXT NOT NULL,
        ipa_id TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        bundle_id TEXT NOT NULL,
        original_bundle_id TEXT NOT NULL,
        app_name TEXT NOT NULL,
        app_version TEXT NOT NULL,
        certificate_id TEXT NOT NULL,
        profile_id TEXT NOT NULL,
        signed_ipa_path TEXT NOT NULL,
        installed_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        last_refresh_at TEXT,
        refresh_count INTEGER NOT NULL DEFAULT 0,
        FOREIGN KEY (account_id) REFERENCES apple_accounts(id) ON DELETE CASCADE,
        FOREIGN KEY (ipa_id) REFERENCES ipas(id) ON DELETE SET NULL,
        UNIQUE(device_udid, account_id, bundle_id)
      );
      INSERT OR IGNORE INTO installed_apps_v8 (
        id, device_udid, account_id, ipa_id, status, bundle_id, original_bundle_id,
        app_name, app_version, certificate_id, profile_id, signed_ipa_path,
        installed_at, expires_at, last_refresh_at, refresh_count
      )
      SELECT
        id, device_udid, account_id, ipa_id, status, bundle_id, original_bundle_id,
        app_name, app_version, certificate_id, profile_id, signed_ipa_path,
        installed_at, expires_at, last_refresh_at, refresh_count
      FROM installed_apps;
      DROP TABLE IF EXISTS installed_apps;
      ALTER TABLE installed_apps_v8 RENAME TO installed_apps;
      CREATE INDEX IF NOT EXISTS idx_installed_expires ON installed_apps(expires_at);
      CREATE INDEX IF NOT EXISTS idx_installed_status ON installed_apps(status);
    `,
  },
  {
    version: 9,
    description: 'Persist Apple developer session identity',
    sql: `
      ALTER TABLE apple_accounts ADD COLUMN session_id TEXT;
    `,
  },
  {
    version: 10,
    description: 'Bundle ID randomization mappings and job strategy tracking',
    sql: `
      CREATE TABLE IF NOT EXISTS bundle_id_mappings (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        team_id TEXT NOT NULL,
        device_udid TEXT NOT NULL,
        original_bundle_id TEXT NOT NULL,
        effective_bundle_id TEXT NOT NULL,
        strategy TEXT NOT NULL DEFAULT 'deterministic',
        display_name TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (account_id) REFERENCES apple_accounts(id) ON DELETE CASCADE,
        UNIQUE(account_id, team_id, device_udid, original_bundle_id)
      );
      CREATE INDEX IF NOT EXISTS idx_bid_map_lookup ON bundle_id_mappings(account_id, team_id, original_bundle_id);
      ALTER TABLE jobs ADD COLUMN bundle_id_strategy TEXT NOT NULL DEFAULT 'deterministic';
      ALTER TABLE jobs ADD COLUMN custom_display_name TEXT;
    `,
  },
  {
    version: 11,
    description: 'Persist per-job log history',
    sql: `
      CREATE TABLE IF NOT EXISTS job_logs (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        step TEXT,
        level TEXT NOT NULL,
        message TEXT NOT NULL,
        meta TEXT,
        at TEXT NOT NULL,
        FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_job_logs_job_at ON job_logs(job_id, at DESC);
    `,
  },
  {
    version: 12,
    description: 'Persist job operation ownership and outcome reconciliation',
    sql: `
      ALTER TABLE jobs ADD COLUMN operation TEXT NOT NULL DEFAULT 'install';
      ALTER TABLE jobs ADD COLUMN installed_app_id TEXT;
      ALTER TABLE jobs ADD COLUMN outcome_reconciled_at TEXT;
      CREATE INDEX IF NOT EXISTS idx_jobs_refresh_reconciliation
        ON jobs(operation, outcome_reconciled_at, status);
    `,
  },
  {
    version: 13,
    description: 'Persist monotonic job revisions',
    sql: `
      ALTER TABLE jobs ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    version: 14,
    description: 'Persist durable job idempotency receipts',
    sql: `
      ALTER TABLE jobs ADD COLUMN idempotency_key TEXT;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_jobs_idempotency_key
        ON jobs(idempotency_key);
      CREATE TABLE IF NOT EXISTS job_idempotency_receipts (
        idempotency_key TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        command_fingerprint TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_job_idempotency_receipts_job
        ON job_idempotency_receipts(job_id);
    `,
  },
  {
    // A damaged database can have lines of a job that is gone. The new table takes none of those.
    version: 15,
    description: 'Persist deterministic per-job log sequences',
    sql: `
      CREATE TABLE job_logs_v15 (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        step TEXT,
        level TEXT NOT NULL,
        message TEXT NOT NULL,
        meta TEXT,
        at TEXT NOT NULL,
        FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE,
        UNIQUE(job_id, sequence)
      );
      INSERT INTO job_logs_v15 (id, job_id, sequence, step, level, message, meta, at)
      SELECT id, job_id,
        ROW_NUMBER() OVER (PARTITION BY job_id ORDER BY at ASC, rowid ASC),
        step, level, message, meta, at
      FROM job_logs WHERE job_id IN (SELECT id FROM jobs);
      INSERT INTO logs (id, level, code, message, at)
        SELECT lower(hex(randomblob(16))), 'warn', 'TASK_LOG_WITHOUT_TASK',
          'Log lines of tasks that are no longer in SideLink were left out: ' || COUNT(*),
          strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        FROM job_logs WHERE job_id NOT IN (SELECT id FROM jobs) HAVING COUNT(*) > 0;
      DROP TABLE job_logs;
      ALTER TABLE job_logs_v15 RENAME TO job_logs;
      CREATE INDEX idx_job_logs_job_at ON job_logs(job_id, at DESC);
      CREATE UNIQUE INDEX idx_job_logs_job_sequence ON job_logs(job_id, sequence);
    `,
  },
  {
    version: 16,
    description: 'Persist immutable app names on job receipts',
    sql: `
      ALTER TABLE jobs ADD COLUMN receipt_app_name TEXT NOT NULL DEFAULT 'App';
      UPDATE jobs
      SET receipt_app_name = COALESCE(
        NULLIF(TRIM(custom_display_name), ''),
        (
          SELECT NULLIF(TRIM(installed_apps.app_name), '')
          FROM installed_apps
          WHERE installed_apps.id = jobs.installed_app_id
        ),
        (
          SELECT NULLIF(TRIM(ipas.bundle_name), '')
          FROM ipas
          WHERE ipas.id = jobs.ipa_id
        ),
        'App'
      );
    `,
  },
  {
    version: 17,
    description: 'Persist verified installation recipes and explicit job outcomes',
    sql: `
      ALTER TABLE installed_apps ADD COLUMN install_recipe_json TEXT;
      ALTER TABLE installed_apps ADD COLUMN verification_json TEXT;
      ALTER TABLE jobs ADD COLUMN install_recipe_json TEXT;
      ALTER TABLE jobs ADD COLUMN verification_json TEXT;
      ALTER TABLE jobs ADD COLUMN outcome TEXT;
      ALTER TABLE jobs ADD COLUMN outcome_reason TEXT;
      ALTER TABLE jobs ADD COLUMN repair_artifact_sha256 TEXT;
    `,
  },
  {
    version: 18,
    description: 'Remember which renewals were asked for early',
    sql: 'ALTER TABLE jobs ADD COLUMN renew_early INTEGER NOT NULL DEFAULT 0;',
  },
  {
    // Older versions could save one Apple registration twice. The row that knows
    // the original app stays, takes over the profiles, and gets Apple's newest
    // number. `made_at` is set only for App IDs SideLink made itself.
    version: 19,
    description: 'Keep one row per App ID and remember which ones SideLink made',
    sql: `
      ALTER TABLE app_ids ADD COLUMN made_at TEXT;
      UPDATE app_ids SET made_at = created_at WHERE original_bundle_id <> bundle_id;
      UPDATE provisioning_profiles SET app_id_id = (
        SELECT keep.id FROM app_ids mine
        JOIN app_ids keep ON keep.account_id = mine.account_id AND keep.team_id = mine.team_id AND keep.bundle_id = mine.bundle_id
        WHERE mine.id = provisioning_profiles.app_id_id
        ORDER BY keep.original_bundle_id = keep.bundle_id, keep.created_at, keep.id LIMIT 1
      ) WHERE app_id_id IN (SELECT id FROM app_ids);
      UPDATE app_ids SET portal_app_id_id = (
        SELECT newest.portal_app_id_id FROM app_ids newest
        WHERE newest.account_id = app_ids.account_id AND newest.team_id = app_ids.team_id AND newest.bundle_id = app_ids.bundle_id
        ORDER BY newest.created_at DESC, newest.id DESC LIMIT 1
      );
      DELETE FROM app_ids WHERE id <> (
        SELECT keep.id FROM app_ids keep
        WHERE keep.account_id = app_ids.account_id AND keep.team_id = app_ids.team_id AND keep.bundle_id = app_ids.bundle_id
        ORDER BY keep.original_bundle_id = keep.bundle_id, keep.created_at, keep.id LIMIT 1
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_app_ids_bundle ON app_ids(account_id, team_id, bundle_id);
    `,
  },
  {
    // An app cannot outlast the certificate it was signed with, so its recorded
    // end is the earlier of the two. `certificate_end` reads it from the
    // certificate and keeps the saved date when that cannot be read.
    // An App ID whose account is gone stays where it is, but cannot be counted.
    version: 20,
    description: 'Remember open certificate requests, certificates that ended early and every App ID SideLink made',
    sql: `
      ALTER TABLE certificates ADD COLUMN ended_at_apple TEXT;
      UPDATE certificates SET expires_at = certificate_end(certificate_pem, expires_at);
      UPDATE installed_apps SET expires_at = (
        SELECT expires_at FROM certificates WHERE certificates.id = installed_apps.certificate_id
      ) WHERE EXISTS (
        SELECT 1 FROM certificates WHERE certificates.id = installed_apps.certificate_id
          AND julianday(certificates.expires_at) < julianday(installed_apps.expires_at)
      );
      CREATE TABLE IF NOT EXISTS certificate_requests (
        account_id TEXT NOT NULL,
        team_id TEXT NOT NULL,
        csr_base64 TEXT NOT NULL,
        private_key_pem_enc TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (account_id, team_id),
        FOREIGN KEY (account_id) REFERENCES apple_accounts(id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS app_id_creations (
        account_id TEXT NOT NULL,
        team_id TEXT NOT NULL,
        bundle_id TEXT NOT NULL,
        portal_app_id_id TEXT,
        asked_at TEXT NOT NULL,
        UNIQUE (account_id, team_id, bundle_id, portal_app_id_id),
        FOREIGN KEY (account_id) REFERENCES apple_accounts(id) ON DELETE CASCADE
      );
      INSERT OR IGNORE INTO app_id_creations (account_id, team_id, bundle_id, portal_app_id_id, asked_at)
        SELECT account_id, team_id, bundle_id, portal_app_id_id, made_at FROM app_ids
        WHERE made_at IS NOT NULL AND account_id IN (SELECT id FROM apple_accounts);
      INSERT INTO logs (id, level, code, message, at)
        SELECT lower(hex(randomblob(16))), 'warn', 'APP_ID_WITHOUT_ACCOUNT',
          'The App ID ' || bundle_id || ' belongs to an Apple Account that is no longer in SideLink. It was kept, but it does not count toward the week.',
          strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        FROM app_ids WHERE made_at IS NOT NULL AND account_id NOT IN (SELECT id FROM apple_accounts);
      ALTER TABLE app_ids DROP COLUMN made_at;
      DELETE FROM settings WHERE key = 'scheduler_retry_backoff';
      ALTER TABLE jobs ADD COLUMN failed_when_json TEXT;
      CREATE TABLE IF NOT EXISTS certificate_presses (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        account TEXT NOT NULL,
        pressed_at TEXT NOT NULL
      );
    `,
  },
  {
    // A request saved by version 20 may have reached Apple, so it counts as sent.
    version: 21,
    description: 'Remember what Apple said to a certificate request, and which profiles a phone refused',
    sql: `
      ALTER TABLE certificates ADD COLUMN asked_to_end_at TEXT;
      ALTER TABLE certificate_requests ADD COLUMN sent_at TEXT;
      ALTER TABLE certificate_requests ADD COLUMN accepted_at TEXT;
      UPDATE certificate_requests SET sent_at = created_at WHERE sent_at IS NULL;
      ALTER TABLE provisioning_profiles ADD COLUMN refused_at TEXT;
    `,
  },
  {
    version: 22,
    description: 'Remember which certificate SideLink cannot see at Apple',
    sql: `
      ALTER TABLE certificates ADD COLUMN not_seen_since TEXT;
    `,
  },
  {
    version: 23,
    description: 'Remember when SideLink last asked Apple to change something about its certificates, and how often',
    sql: `
      CREATE TABLE IF NOT EXISTS certificate_tries (
        account_id TEXT NOT NULL,
        team_id TEXT NOT NULL,
        last_at TEXT NOT NULL,
        count INTEGER NOT NULL,
        profiles_end_at TEXT,
        PRIMARY KEY (account_id, team_id),
        FOREIGN KEY (account_id) REFERENCES apple_accounts(id) ON DELETE CASCADE
      );
    `,
  },
  {
    // Not tied to apple_accounts: the count has to outlive an account that is removed and added again.
    version: 24,
    description: 'Count the sign-ins at Apple, and remember why an account waits for its owner',
    sql: `
      CREATE TABLE IF NOT EXISTS apple_sign_ins (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        account TEXT NOT NULL,
        kind TEXT NOT NULL,
        sent_at TEXT NOT NULL,
        outcome TEXT,
        refused_password TEXT,
        paused_at TEXT,
        unlocked INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_apple_sign_ins ON apple_sign_ins(account, id);
      ALTER TABLE apple_accounts ADD COLUMN status_reason TEXT;
      -- Older versions meant a session that had ended. Now it means that Apple refused the saved password.
      -- Whether Apple waits for a code is asked and no longer saved.
      UPDATE apple_accounts SET status = 'unauthenticated', status_reason = 'APPLE_NEW_WAY' WHERE status IN ('session_expired', 'requires_2fa');
    `,
  },
  {
    version: 25,
    description: 'Remember that the file of an app is another one now',
    sql: 'ALTER TABLE installed_apps ADD COLUMN other_file_json TEXT;',
  },
];

const INSTALLED_APPS = `
  SELECT installed_apps.*, (SELECT ended_at_apple FROM certificates WHERE certificates.id = installed_apps.certificate_id) AS certificate_ended_at,
    (SELECT bundle_short_version FROM ipas WHERE ipas.id = installed_apps.ipa_id
      AND ipas.bundle_id = installed_apps.original_bundle_id AND ipas.bundle_version = installed_apps.app_version) AS file_version,
    (SELECT file_path FROM ipas WHERE ipas.id = installed_apps.ipa_id) AS file_path,
    (SELECT team_id FROM apple_accounts WHERE apple_accounts.id = installed_apps.account_id) AS account_team,
    (SELECT team_id FROM certificates WHERE certificates.id = installed_apps.certificate_id) AS certificate_team,
    (SELECT team_id FROM provisioning_profiles WHERE provisioning_profiles.id = installed_apps.profile_id) AS profile_team
  FROM installed_apps`;

/** What lies in the place of an app's own file. Only about the file as it was then, see `stampOf`. */
interface OtherFile {
  ipaId: string;
  size: number;
  changedAtMs: number;
  /** Still the same app and version, so a review can take it. */
  isSameVersion: boolean;
}
const isOtherFile = (value: any) => isRecord(value) && typeof value.ipaId === 'string'
  && typeof value.size === 'number' && typeof value.changedAtMs === 'number' && typeof value.isSameVersion === 'boolean';

/** These two take a row of `INSTALLED_APPS`. */
const isFileGoneFrom = (row: any): boolean => row.file_path === null || isFileGone(row.file_path);

function otherFileIn(row: any): OtherFile | null {
  const noted = readJson<OtherFile | null>(row.other_file_json, isOtherFile, null);
  if (noted === null || noted.ipaId !== row.ipa_id || row.file_path === null) return null;
  try {
    const now = stampOf(row.file_path);
    // Otherwise somebody may have put the right one back.
    return now?.size === noted.size && now.changedAtMs === noted.changedAtMs ? noted : null;
  } catch {
    return noted;
  }
}

/** See `assumeCertificateEnded`: a certain end clears the note "asked to end". */
function isOnlyAssumedEnded(row: { ended_at_apple: string | null; asked_to_end_at: string | null }): boolean {
  return row.ended_at_apple !== null && row.asked_to_end_at !== null;
}

/** Another one works, so nothing depends any more on whether this one is gone. */
function hasSuccessor(row: { id: string; team_id: string }, rows: Array<{ id: string; team_id: string; revoked_at: string | null; expires_at: string }>): boolean {
  return rows.some(other => other.id !== row.id && other.team_id === row.team_id && !other.revoked_at && Date.parse(other.expires_at) > Date.now());
}

// ─── Database Class ─────────────────────────────────────────────────

export class Database {
  private db: TimedSqlite;
  private logInsertCount = 0;
  private static readonly LOG_PRUNE_INTERVAL = 100;

  constructor(
    dbPath: string,
    private readonly encryption: EncryptionProvider,
  ) {
    const dir = path.dirname(dbPath);
    ensurePrivateDir(dir);

    // A quarantined database must not become a new empty account store on
    // the next unattended launch. Restoration is an explicit owner action.
    const isNew = checkDatabase(dbPath) === 'nothing';
    if (isNew && backupsIn(dir).length > 0) throw new DatabaseQuarantinedError(path.join(dir, BACKUPS));
    // SQLite gives its side files the permissions of the database.
    if (isNew) fs.closeSync(fs.openSync(dbPath, 'wx', 0o600));
    for (const suffix of ['', ...SIDES]) if (fs.existsSync(dbPath + suffix)) makePrivate(dbPath + suffix, 0o600);
    this.db = this.openWithRecovery(dbPath);
    const version = this.getSchemaVersion();
    if (!Number.isSafeInteger(version) || version < 0 || version > SCHEMA_VERSION) {
      this.db.close();
      throw new OtherDatabaseError(`A newer SideLink made this database (version ${version}). This one knows versions up to ${SCHEMA_VERSION}. Install the newest SideLink.`);
    }
    const renewalColumns = ['install_recipe_json', 'verification_json', 'outcome', 'outcome_reason', 'repair_artifact_sha256'];
    if (version >= 18) renewalColumns.push('renew_early');
    if (version >= 17 && (!renewalColumns.every(column => this.hasColumn('jobs', column))
      || (version === 19 && !this.hasColumn('app_ids', 'made_at'))
      || (version >= 20 && !(this.hasColumn('certificates', 'ended_at_apple') && this.hasColumn('jobs', 'failed_when_json') && this.hasColumn('certificate_presses', 'pressed_at')))
      || (version >= 21 && !this.hasColumn('certificate_requests', 'accepted_at'))
      || (version >= 24 && !this.hasColumn('apple_accounts', 'status_reason'))
      || (version >= 25 && !this.hasColumn('installed_apps', 'other_file_json'))
      || !['install_recipe_json', 'verification_json'].every(column => this.hasColumn('installed_apps', column)))) {
      this.db.close();
      throw new OtherDatabaseError('This database comes from another kind of SideLink. Open it with the one that made it.');
    }
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('busy_timeout = 5000');
    this.db.pragma('foreign_keys = ON');
    this.migrate();
    this.db.watchTheClock();
    this.pruneTerminalJobLogs();
  }

  // ─── Open with Corruption Recovery ──────────────────────────────

  private openWithRecovery(dbPath: string): TimedSqlite {
    let db: TimedSqlite | null = null;
    try {
      db = new TimedSqlite(dbPath);
      const check = db.pragma('integrity_check') as Array<{ integrity_check: string }>;
      if (check.length === 0 || check.some((row) => row.integrity_check !== 'ok')) {
        db.close();
        db = null;
        throw new DatabaseQuarantinedError(this.quarantine(dbPath));
      }
      return db;
    } catch (error) {
      if (db?.open) {
        db.close();
        db = null;
      }
      if (!isRecoverableDatabaseCorruption(error)) {
        throw error;
      }
      throw new DatabaseQuarantinedError(this.quarantine(dbPath));
    }
  }

  private quarantine(dbPath: string): string {
    const dir = path.dirname(dbPath);
    const backupDir = path.join(dir, BACKUPS);
    const kind = databaseAt(dbPath);
    if (kind === 'linked') throw new DatabaseDamagedError(dbPath);
    // Put aside, nobody could tell any more that this one was SideLink's, and the next start would quietly begin with an empty one.
    if (kind !== 'own') throw isTaken(dbPath);
    // Nothing goes through a link.
    if (fs.lstatSync(backupDir, { throwIfNoEntry: false })?.isDirectory() === false) throw isTaken(backupDir);
    fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    const aside = freeName((at) => path.join(backupDir, `${path.basename(dbPath)}.${new Date(at).toISOString().replace(/[:.]/g, '-')}`), SIDES);
    for (const ext of ['', ...SIDES]) if (fs.existsSync(dbPath + ext)) fs.renameSync(dbPath + ext, aside + ext);
    return backupDir;
  }

  // ─── Schema Migration ───────────────────────────────────────────

  /** Check whether a column exists on a table */
  private hasColumn(table: string, column: string): boolean {
    const cols = this.db.pragma(`table_info(${table})`) as Array<{ name: string }>;
    return cols.some((c) => c.name === column);
  }

  /**
   * Run a multi-statement SQL migration one SQL statement at a time, tolerating
   * "duplicate column" errors so re-applying a partially-run migration against
   * a dev database that already has the column is treated as a no-op instead
   * of crashing startup. All other SQL errors propagate unchanged.
   */
  private runIdempotentMigrationSql(sqlText: string): void {
    const statements = sqlText
      .split(';')
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    for (const statement of statements) {
      try {
        this.db.exec(statement);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (/duplicate column name/i.test(message)) {
          continue;
        }
        throw err;
      }
    }
  }

  /** Read the persisted schema version (0 = fresh database) */
  private getSchemaVersion(): number {
    try {
      const row = this.db.prepare(
        "SELECT value FROM settings WHERE key = 'schema_version'",
      ).get() as { value: string } | undefined;
      return row ? Number(row.value) : 0;
    } catch {
      // settings table doesn't exist yet → brand-new db
      return 0;
    }
  }

  private migrate(): void {
    this.db.function('certificate_end', { deterministic: true }, (pem: unknown, saved: unknown) => certificateEnd(String(pem)) ?? saved);
    // ── Base schema (version 1) ─────────────────────────────────
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY);

      CREATE TABLE IF NOT EXISTS apple_accounts (
        id TEXT PRIMARY KEY,
        apple_id TEXT NOT NULL UNIQUE,
        team_id TEXT NOT NULL,
        team_name TEXT NOT NULL,
        account_type TEXT NOT NULL DEFAULT 'unknown',
        status TEXT NOT NULL DEFAULT 'unauthenticated',
        password_encrypted TEXT,
        cookies_json TEXT,
        last_auth_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS certificates (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        team_id TEXT NOT NULL,
        serial_number TEXT NOT NULL,
        common_name TEXT NOT NULL,
        certificate_pem TEXT NOT NULL,
        private_key_pem_enc TEXT NOT NULL,
        portal_certificate_id TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        revoked_at TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (account_id) REFERENCES apple_accounts(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS app_ids (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        team_id TEXT NOT NULL,
        portal_app_id_id TEXT NOT NULL,
        bundle_id TEXT NOT NULL,
        name TEXT NOT NULL,
        original_bundle_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (account_id) REFERENCES apple_accounts(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS provisioning_profiles (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        team_id TEXT NOT NULL,
        portal_profile_id TEXT NOT NULL,
        app_id_id TEXT NOT NULL,
        bundle_id TEXT NOT NULL,
        profile_data TEXT NOT NULL,
        file_path TEXT,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (account_id) REFERENCES apple_accounts(id) ON DELETE CASCADE,
        FOREIGN KEY (app_id_id) REFERENCES app_ids(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS device_registrations (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        team_id TEXT NOT NULL,
        udid TEXT NOT NULL,
        portal_device_id TEXT NOT NULL,
        device_name TEXT NOT NULL,
        registered_at TEXT NOT NULL,
        FOREIGN KEY (account_id) REFERENCES apple_accounts(id) ON DELETE CASCADE,
        UNIQUE(account_id, udid)
      );

      CREATE TABLE IF NOT EXISTS ipas (
        id TEXT PRIMARY KEY,
        filename TEXT NOT NULL,
        original_name TEXT NOT NULL,
        file_path TEXT NOT NULL,
        file_size INTEGER NOT NULL,
        bundle_id TEXT NOT NULL,
        bundle_name TEXT NOT NULL,
        bundle_version TEXT NOT NULL,
        bundle_short_version TEXT NOT NULL,
        min_os_version TEXT,
        icon_data TEXT,
        entitlements TEXT,
        warnings TEXT,
        uploaded_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        ipa_id TEXT,
        device_udid TEXT NOT NULL,
        account_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        current_step TEXT,
        steps_json TEXT NOT NULL DEFAULT '[]',
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (ipa_id) REFERENCES ipas(id) ON DELETE SET NULL,
        FOREIGN KEY (account_id) REFERENCES apple_accounts(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS installed_apps (
        id TEXT PRIMARY KEY,
        device_udid TEXT NOT NULL,
        account_id TEXT NOT NULL,
        ipa_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        bundle_id TEXT NOT NULL,
        original_bundle_id TEXT NOT NULL,
        app_name TEXT NOT NULL,
        app_version TEXT NOT NULL,
        certificate_id TEXT NOT NULL,
        profile_id TEXT NOT NULL,
        signed_ipa_path TEXT NOT NULL,
        installed_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        last_refresh_at TEXT,
        refresh_count INTEGER NOT NULL DEFAULT 0,
        FOREIGN KEY (account_id) REFERENCES apple_accounts(id) ON DELETE CASCADE,
        FOREIGN KEY (ipa_id) REFERENCES ipas(id) ON DELETE SET NULL,
        UNIQUE(device_udid, account_id, bundle_id)
      );

      CREATE TABLE IF NOT EXISTS logs (
        id TEXT PRIMARY KEY,
        level TEXT NOT NULL,
        code TEXT NOT NULL,
        message TEXT NOT NULL,
        meta TEXT,
        at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_logs_at ON logs(at DESC);

      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'admin',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        token TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS auth_attempts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT NOT NULL,
        ip TEXT,
        success INTEGER NOT NULL DEFAULT 0,
        attempted_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_auth_attempts_user ON auth_attempts(username, attempted_at);
    `);

    // ── Incremental migrations ──────────────────────────────────
    const currentVersion = this.getSchemaVersion();

    if (currentVersion < SCHEMA_VERSION) {
      const pending = MIGRATIONS.filter((m) => m.version > currentVersion);

      for (const migration of pending) {
        this.db.transaction(() => {
          // Run the migration statement-by-statement so ADD COLUMN against a
          // column that already exists (reused dev DB, interrupted upgrade,
          // or partial failure) is treated as idempotent rather than crashing
          // the whole migration. We still fail-fast on any other SQL error.
          this.runIdempotentMigrationSql(migration.sql);
          this.db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(
            'schema_version', String(migration.version),
          );
        })();
      }
    }

    // Ensure schema_version is always stored (handles first run)
    if (currentVersion === 0) {
      this.db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(
        'schema_version', String(SCHEMA_VERSION),
      );
    }
  }

  // ─── Apple Accounts ─────────────────────────────────────────────

  upsertAppleAccount(params: {
    appleId: string;
    teamId: string;
    teamName: string;
    accountType: string;
    passwordEncrypted: string;
    cookiesJson: string;
    sessionId?: string | null;
    status: string;
  }): string {
    const existing = this.db.prepare('SELECT id FROM apple_accounts WHERE apple_id = ?')
      .get(params.appleId) as any;
    const id = existing?.id ?? uuid();
    const now = new Date().toISOString();

    this.db.prepare(`
      INSERT INTO apple_accounts (id, apple_id, team_id, team_name, account_type, status, password_encrypted, cookies_json, session_id, last_auth_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(apple_id) DO UPDATE SET
        team_id = excluded.team_id,
        team_name = excluded.team_name,
        account_type = excluded.account_type,
        status = excluded.status,
        status_reason = NULL,
        password_encrypted = excluded.password_encrypted,
        cookies_json = excluded.cookies_json,
        session_id = excluded.session_id,
        last_auth_at = excluded.last_auth_at
    `).run(id, params.appleId, params.teamId, params.teamName,
      params.accountType, params.status, params.passwordEncrypted,
      this.encryption.encrypt(params.cookiesJson), params.sessionId ? this.encryption.encrypt(params.sessionId) : null, now, now);
    return id;
  }

  getAppleAccount(id: string): AppleAccount | null {
    const row = this.db.prepare('SELECT * FROM apple_accounts WHERE id = ?').get(id) as any;
    if (!row) return null;
    return this.mapAccountRow(row);
  }

  getAppleAccountByAppleId(appleId: string): AppleAccount | null {
    const row = this.db.prepare('SELECT * FROM apple_accounts WHERE apple_id = ?').get(appleId) as any;
    if (!row) return null;
    return this.mapAccountRow(row);
  }

  listAppleAccounts(): AppleAccount[] {
    return (this.db.prepare('SELECT * FROM apple_accounts ORDER BY created_at DESC').all() as any[])
      .map(r => this.mapAccountRow(r));
  }

  /** `reason` is the code of what happened, for the words next to the account. */
  updateAppleAccountStatus(id: string, status: AppleAccount['status'], reason: string | null = null): void {
    this.db.prepare('UPDATE apple_accounts SET status = ?, status_reason = ? WHERE id = ?').run(status, reason, id);
  }

  forgetAppleSession(id: string): void {
    this.db.prepare('UPDATE apple_accounts SET cookies_json = NULL, session_id = NULL WHERE id = ?').run(id);
  }

  // ─── Sign-ins at Apple ──────────────────────────────────────────
  // src/server/apple/sign-in-notes.ts says what they are for.

  /**
   * Keeps the newest ones of each kind, by number: a clock that was wrong takes none of them away. What still needs its owner stays.
   * Only this one waits until it is on the disk itself, for some milliseconds: after a power cut SideLink has to know that it asked.
   */
  addAppleSignIn({ about, kind, unlocked }: { about: string; kind: string; unlocked: number | null }): number {
    const wait = (isOn: boolean) => { this.db.pragma(`synchronous = ${isOn ? 'FULL' : 'NORMAL'}`); this.db.pragma(`fullfsync = ${isOn ? 'ON' : 'OFF'}`); };
    wait(true);
    let id: number;
    try {
      id = Number(this.db.prepare('INSERT INTO apple_sign_ins (account, kind, sent_at, unlocked) VALUES (?, ?, ?, ?)').run(about, kind, new Date().toISOString(), unlocked).lastInsertRowid);
    } finally {
      wait(false);
    }
    this.db.prepare(`DELETE FROM apple_sign_ins WHERE account = ? AND kind = ? AND outcome IS NOT NULL AND outcome <> 'locked'
      AND id NOT IN (SELECT id FROM apple_sign_ins WHERE account = ? AND kind = ? ORDER BY id DESC LIMIT 10)`).run(about, kind, about, kind);
    return id;
  }

  /** An end that is there already stays. Only what Apple has taken can still be saved. */
  endAppleSignIn(id: number, { outcome, refusedPassword, pausedAt }: { outcome: string; refusedPassword: string | null; pausedAt: number | null }): void {
    this.db.transaction(() => {
      this.db.prepare(`UPDATE apple_sign_ins SET outcome = CASE WHEN outcome IS NULL OR outcome = 'taken' THEN ? ELSE outcome END,
        refused_password = COALESCE(?, refused_password), paused_at = COALESCE(?, paused_at) WHERE id = ?`)
        .run(outcome, refusedPassword, pausedAt === null ? null : new Date(pausedAt).toISOString(), id);
      // Its owner said that a lock was over, and now something has gone out for that. A newer lock stays.
      this.db.prepare(`UPDATE apple_sign_ins SET outcome = 'over' WHERE (outcome IS NULL OR outcome = 'locked')
        AND account = (SELECT account FROM apple_sign_ins WHERE id = ?) AND id <= (SELECT unlocked FROM apple_sign_ins WHERE id = ?)`).run(id, id);
    })();
  }

  deleteAppleSignIn(id: number): void {
    this.db.prepare('DELETE FROM apple_sign_ins WHERE id = ?').run(id);
  }

  /** The oldest first. */
  listAppleSignIns(): Array<{ id: number; about: string; kind: string; sentAt: number; outcome: string | null; refusedPassword: string | null; pausedAt: number | null; unlocked: number | null }> {
    return (this.db.prepare('SELECT * FROM apple_sign_ins ORDER BY id').all() as any[]).map(row => ({
      id: row.id, about: row.account, kind: row.kind, sentAt: Date.parse(row.sent_at), outcome: row.outcome,
      refusedPassword: row.refused_password, pausedAt: row.paused_at === null ? null : Date.parse(row.paused_at), unlocked: row.unlocked,
    }));
  }

  updateAppleAccountTeam(id: string, { teamId, teamName, accountType }: Pick<AppleAccount, 'teamId' | 'teamName' | 'accountType'>): void {
    this.db.prepare('UPDATE apple_accounts SET team_id = ?, team_name = ?, account_type = ? WHERE id = ?').run(teamId, teamName, accountType, id);
  }

  updateAppleAccountType(id: string, accountType: AppleAccount['accountType']): void {
    this.db.prepare('UPDATE apple_accounts SET account_type = ? WHERE id = ?').run(accountType, id);
  }

  /**
   * Older versions saved the Apple session as plain text. Call this once at
   * start with the app's own key. It is not a numbered migration, because the
   * maintenance scripts run those with another key.
   */
  encryptSavedSessions(): void {
    this.db.transaction(() => {
      const plain = this.db.prepare("SELECT id, cookies_json, session_id FROM apple_accounts WHERE substr(cookies_json, 1, 1) IN ('[', '{')")
        .all() as Array<{ id: string; cookies_json: string; session_id: string | null }>;
      for (const row of plain) {
        this.db.prepare('UPDATE apple_accounts SET cookies_json = ?, session_id = ? WHERE id = ?')
          .run(this.encryption.encrypt(row.cookies_json), row.session_id ? this.encryption.encrypt(row.session_id) : null, row.id);
      }
      if (plain.length > 0) this.setSetting('old_sessions_in_free_pages', '1');
    })();

    // The old text is still in freed pages and in the write-ahead log. The
    // marker makes the next start finish this if it is interrupted.
    if (!this.getSetting('old_sessions_in_free_pages')) return;
    try {
      this.db.exec('VACUUM');
      this.db.prepare("DELETE FROM settings WHERE key = 'old_sessions_in_free_pages'").run();
      this.db.pragma('wal_checkpoint(TRUNCATE)');
    } catch (error) {
      console.warn('[database] Could not clear old session text yet; the next start tries again:', (error as Error).message);
    }
  }

  private openSessionField(id: string, field: string, value: string | null): string | undefined {
    if (!value) return undefined;
    const opened = tryDecrypt(this.encryption, value, { kind: 'apple-account', id, field });
    // Without a readable session the person signs in again. Nothing else is lost.
    return opened.ok ? opened.value : undefined;
  }

  /** Refuses while a job signs with it, because deleting it would delete the job too. */
  deleteAppleAccount(id: string): void {
    this.db.transaction(() => {
      const app = this.appInProgress('account_id', id);
      if (app) throw new AppError('ACCOUNT_IN_USE', `SideLink is using this Apple Account for ${app} right now. Remove it when that is done, or cancel it in Activity first.`, 409);
      this.db.prepare('DELETE FROM apple_accounts WHERE id = ?').run(id);
    }).immediate();
  }

  /** The app of a job that has not ended and uses this file or account. */
  private appInProgress(column: 'ipa_id' | 'account_id', id: string): string | null {
    const job = this.db.prepare(`SELECT receipt_app_name FROM jobs WHERE ${column} = ? AND status IN ('queued', 'running', 'waiting_2fa') LIMIT 1`)
      .get(id) as { receipt_app_name: string } | undefined;
    return job?.receipt_app_name ?? null;
  }

  /** The apps that a task works on that has not ended, whoever started it. */
  appsInProgress(): Set<string> {
    return new Set(this.db.prepare("SELECT DISTINCT installed_app_id FROM jobs WHERE installed_app_id IS NOT NULL AND status IN ('queued', 'running', 'waiting_2fa')")
      .pluck().all() as string[]);
  }

  private mapAccountRow(row: any): AppleAccount {
    return {
      id: row.id,
      appleId: row.apple_id,
      teamId: row.team_id,
      teamName: row.team_name,
      accountType: row.account_type,
      status: row.status,
      passwordEncrypted: row.password_encrypted,
      cookiesJson: this.openSessionField(row.id, 'cookiesJson', row.cookies_json),
      sessionId: this.openSessionField(row.id, 'sessionId', row.session_id),
      statusReason: row.status_reason ?? null,
      lastAuthAt: row.last_auth_at,
      createdAt: row.created_at,
    };
  }

  // ─── Certificates ───────────────────────────────────────────────

  saveCertificate(cert: CertificateRecord): void {
    const encKey = this.encryption.encrypt(cert.privateKeyPem);
    this.db.prepare(`
      INSERT INTO certificates (id, account_id, team_id, serial_number, common_name, certificate_pem, private_key_pem_enc, portal_certificate_id, expires_at, revoked_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET revoked_at = excluded.revoked_at
    `).run(cert.id, cert.accountId, cert.teamId, cert.serialNumber,
      cert.commonName, cert.certificatePem, encKey,
      cert.portalCertificateId, cert.expiresAt, cert.revokedAt, cert.createdAt);
  }

  /** The request SideLink sent Apple is answered, so it is closed in the same step. The next search starts from the beginning. */
  saveIssuedCertificate(cert: CertificateRecord): void {
    this.db.transaction(() => {
      this.saveCertificate(cert);
      this.deleteCertificateRequest(cert.accountId, cert.teamId);
      this.saveCertificateTries(cert.accountId, cert.teamId, null);
    })();
  }

  /**
   * Apple no longer has this certificate, and that is certain. Every app signed
   * with it may stop opening, so those are due at once. Works for a row whose key
   * is unreadable.
   */
  markCertificateEndedAtApple(certId: string): void {
    const now = new Date().toISOString();
    this.db.prepare('UPDATE certificates SET ended_at_apple = COALESCE(ended_at_apple, ?), revoked_at = COALESCE(revoked_at, ?), asked_to_end_at = NULL WHERE id = ?')
      .run(now, now, certId);
  }

  /**
   * SideLink asked Apple to end it, and nobody has said whether it did. Nothing is
   * signed with it any more and its apps are due, but it is no proof: the note
   * "asked to end" stays, and that is what tells the two apart. So the next thing
   * Apple says counts. While no other certificate has taken its place, Replace asks
   * Apple about it.
   */
  assumeCertificateEnded(certId: string): void {
    const now = new Date().toISOString();
    this.db.prepare('UPDATE certificates SET ended_at_apple = COALESCE(ended_at_apple, ?), revoked_at = COALESCE(revoked_at, ?) WHERE id = ? AND asked_to_end_at IS NOT NULL')
      .run(now, now, certId);
  }

  /** Set before Apple is asked to end it, so a lost answer is not forgotten. */
  noteCertificateAskedToEnd(certId: string, at: string | null): void {
    this.db.prepare('UPDATE certificates SET asked_to_end_at = ? WHERE id = ?').run(at, certId);
  }

  /** Apple shows it or refused to end it. That takes back whatever was assumed, and it is used as before. */
  noteCertificateStillThere(certId: string): void {
    this.db.prepare(`UPDATE certificates SET asked_to_end_at = NULL, not_seen_since = NULL, ended_at_apple = NULL,
      revoked_at = CASE WHEN ended_at_apple IS NULL THEN revoked_at END WHERE id = ?`).run(certId);
  }

  /** Apple gave a profile without it, and its list does not show it. It is no proof that it has ended, but any other one is used first. */
  noteCertificateNotSeen(certId: string): void {
    this.db.prepare('UPDATE certificates SET not_seen_since = COALESCE(not_seen_since, ?) WHERE id = ?').run(new Date().toISOString(), certId);
  }

  /** Apple shows it, so what was noted above is over. */
  noteCertificateSeen(certId: string): void {
    this.db.prepare('UPDATE certificates SET not_seen_since = NULL WHERE id = ?').run(certId);
  }

  /** Gone at Apple, or asked to go and nobody knows. Nothing may be signed with it. */
  mayCertificateHaveEnded(certId: string): boolean {
    return this.db.prepare('SELECT 1 FROM certificates WHERE id = ? AND (ended_at_apple IS NOT NULL OR asked_to_end_at IS NOT NULL)').get(certId) !== undefined;
  }

  /** Certificates Apple was asked to end without a clear answer. Past its date, nobody needs that answer any more. */
  listCertificatesInDoubt(): Array<{ accountId: string; teamId: string; askedToEndAt: string }> {
    return (this.db.prepare('SELECT account_id, team_id, asked_to_end_at FROM certificates WHERE asked_to_end_at IS NOT NULL AND ended_at_apple IS NULL AND expires_at > ?').all(new Date().toISOString()) as any[])
      .map(row => ({ accountId: row.account_id, teamId: row.team_id, askedToEndAt: row.asked_to_end_at }));
  }

  // ─── Open Certificate Requests ──────────────────────────────────

  /** Saved before Apple is asked, so a lost answer does not cost a second certificate. */
  saveCertificateRequest(request: { accountId: string; teamId: string; csrBase64: string; privateKeyPem: string }): void {
    this.db.prepare(`
      INSERT OR REPLACE INTO certificate_requests (account_id, team_id, csr_base64, private_key_pem_enc, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(request.accountId, request.teamId, request.csrBase64, this.encryption.encrypt(request.privateKeyPem), new Date().toISOString());
  }

  /** When it was last sent without a clear no, and when Apple said yes. */
  noteCertificateRequest(accountId: string, teamId: string, { sentAt, acceptedAt }: { sentAt: string | null; acceptedAt: string | null }): void {
    this.db.prepare('UPDATE certificate_requests SET sent_at = ?, accepted_at = ? WHERE account_id = ? AND team_id = ?')
      .run(sentAt, acceptedAt, accountId, teamId);
  }

  getCertificateRequest(accountId: string, teamId: string): SavedCertificateRequest | null {
    const row = this.db.prepare('SELECT * FROM certificate_requests WHERE account_id = ? AND team_id = ?').get(accountId, teamId) as any;
    if (!row) return null;
    const key = tryDecrypt(this.encryption, row.private_key_pem_enc, { kind: 'certificate request', id: accountId, field: 'privateKeyPem' });
    return key.ok ? { csrBase64: row.csr_base64, privateKeyPem: key.value, sentAt: row.sent_at, acceptedAt: row.accepted_at } : null;
  }

  /** Whether Apple said yes to the open request. Then SideLink only looks for the certificate. */
  isCertificateRequestAccepted(accountId: string, teamId: string): boolean {
    return this.db.prepare('SELECT 1 FROM certificate_requests WHERE account_id = ? AND team_id = ? AND accepted_at IS NOT NULL').get(accountId, teamId) !== undefined;
  }

  /** How often SideLink has tried to get a longer signature from Apple since the last new certificate, and when last. One count for all apps. */
  getCertificateTries(accountId: string, teamId: string): CertificateTries | null {
    const row = this.db.prepare('SELECT last_at, count, profiles_end_at FROM certificate_tries WHERE account_id = ? AND team_id = ?').get(accountId, teamId) as { last_at: string; count: number; profiles_end_at: string | null } | undefined;
    return row ? { lastAt: row.last_at, count: row.count, profilesEndAt: row.profiles_end_at } : null;
  }

  saveCertificateTries(accountId: string, teamId: string, tries: CertificateTries | null): void {
    if (tries) this.db.prepare('INSERT OR REPLACE INTO certificate_tries (account_id, team_id, last_at, count, profiles_end_at) VALUES (?, ?, ?, ?, ?)').run(accountId, teamId, tries.lastAt, tries.count, tries.profilesEndAt);
    else this.db.prepare('DELETE FROM certificate_tries WHERE account_id = ? AND team_id = ?').run(accountId, teamId);
  }

  /** When somebody pressed for a new certificate, in ms and the oldest first. src/server/apple/press.ts says what it is for. */
  listCertificatePresses(account: string): number[] {
    return (this.db.prepare('SELECT pressed_at FROM certificate_presses WHERE account = ?').all(account) as Array<{ pressed_at: string }>)
      .map(row => Date.parse(row.pressed_at)).sort((left, right) => left - right);
  }

  /** Keeps the newest ones of each account, by number: a clock that was wrong takes none of them away. */
  addCertificatePress(account: string): number {
    const id = Number(this.db.prepare('INSERT INTO certificate_presses (account, pressed_at) VALUES (?, ?)').run(account, new Date().toISOString()).lastInsertRowid);
    this.db.prepare('DELETE FROM certificate_presses WHERE account = ? AND id NOT IN (SELECT id FROM certificate_presses WHERE account = ? ORDER BY id DESC LIMIT 10)').run(account, account);
    return id;
  }

  deleteCertificatePress(id: number): void {
    this.db.prepare('DELETE FROM certificate_presses WHERE id = ?').run(id);
  }

  deleteCertificateRequest(accountId: string, teamId: string): void {
    this.db.prepare('DELETE FROM certificate_requests WHERE account_id = ? AND team_id = ?').run(accountId, teamId);
  }

  /**
   * Return the unrevoked, unexpired certificate that lasts longest — or null if
   * none exists. One that Apple did not show comes last. If that candidate row is undecryptable (stale
   * encryption key — a row written before a master-key rotation), the row
   * is marked revoked in-place and we fall through to the next candidate.
   * This guarantees the pipeline always gets either a working cert or a
   * clean null (which triggers a fresh CSR + portal cert generation).
   */
  getActiveCertificate(accountId: string, teamId: string): CertificateRecord | null {
    const rows = this.db.prepare(`
      SELECT * FROM certificates
      WHERE account_id = ? AND team_id = ? AND revoked_at IS NULL AND expires_at > ?
      ORDER BY not_seen_since IS NOT NULL, expires_at DESC, created_at DESC
    `).all(accountId, teamId, new Date().toISOString()) as any[];
    for (const row of rows) {
      try {
        return this.mapCertRow(row);
      } catch (err) {
        this.quarantineUndecryptableCert(row.id, err);
      }
    }
    return null;
  }

  /** The times of the certificate `getActiveCertificate` returns, for whoever does not sign with it. Its key stays closed. */
  getCertificateInUse(accountId: string, teamId: string): { createdAt: string; expiresAt: string; askedToEndAt: string | null; notSeenSince: string | null } | null {
    const row = this.db.prepare(`
      SELECT created_at, expires_at, asked_to_end_at, not_seen_since FROM certificates
      WHERE account_id = ? AND team_id = ? AND revoked_at IS NULL AND expires_at > ?
      ORDER BY not_seen_since IS NOT NULL, expires_at DESC, created_at DESC LIMIT 1
    `).get(accountId, teamId, new Date().toISOString()) as { created_at: string; expires_at: string; asked_to_end_at: string | null; not_seen_since: string | null } | undefined;
    return row ? { createdAt: row.created_at, expiresAt: row.expires_at, askedToEndAt: row.asked_to_end_at, notSeenSince: row.not_seen_since } : null;
  }

  /**
   * Read-only certificate inventory for presentation surfaces. This query is
   * deliberately enumerated: certificate/key material is never selected, so
   * callers cannot accidentally decrypt or serialize it.
   */
  listCertificateMetadata(accountId: string): Array<{
    id: string;
    accountId: string;
    teamId: string;
    serialNumber: string;
    commonName: string;
    expiresAt: string;
    revokedAt: string | null;
    notSeenSince: string | null;
    createdAt: string;
  }> {
    const rows = this.db.prepare(
      'SELECT id, account_id, team_id, serial_number, common_name, expires_at, revoked_at, not_seen_since, ended_at_apple, asked_to_end_at, created_at ' +
      'FROM certificates WHERE account_id = ? ORDER BY created_at DESC',
    ).all(accountId) as any[];
    return rows.map((row) => ({
      id: row.id,
      accountId: row.account_id,
      teamId: row.team_id,
      serialNumber: row.serial_number,
      commonName: row.common_name,
      expiresAt: row.expires_at,
      ...(isOnlyAssumedEnded(row) && !hasSuccessor(row, rows) ? { revokedAt: null, notSeenSince: row.ended_at_apple } : { revokedAt: row.revoked_at, notSeenSince: row.not_seen_since }),
      createdAt: row.created_at,
    }));
  }

  /**
   * List just the ownership-identifying metadata for every certificate
   * belonging to an account, WITHOUT attempting to decrypt the private
   * key. The cert manager uses this to recognise a portal certificate as
   * "SideLink-created" even when the corresponding DB row is quarantined
   * (stale-encryption) and its key cannot be read.
   *
   * Without this, a single undecryptable row made every portal cert look
   * "unmanaged" and the cert manager refused to revoke any of them to
   * make room for a new CSR, leaving the user stuck on a
   * `ProvisioningError: Apple already has development certificates...`
   * they had no way out of.
   */
  listCertificateOwnership(accountId: string): Array<{
    id: string;
    teamId: string;
    portalCertificateId: string;
    serialNumber: string;
    revokedAt: string | null;
    /** Certain. What SideLink only assumes is not in here. */
    endedAtApple: string | null;
    askedToEndAt: string | null;
    isAssumedEnded: boolean;
    assumedEndedAt: string | null;
    expiresAt: string;
    createdAt: string;
  }> {
    const rows = this.db.prepare(
      'SELECT id, team_id, portal_certificate_id, serial_number, revoked_at, ended_at_apple, asked_to_end_at, expires_at, created_at ' +
      'FROM certificates WHERE account_id = ? ORDER BY created_at DESC',
    ).all(accountId) as any[];
    return rows.map((row) => ({
      id: row.id,
      teamId: row.team_id,
      portalCertificateId: row.portal_certificate_id,
      serialNumber: row.serial_number,
      revokedAt: isOnlyAssumedEnded(row) && !hasSuccessor(row, rows) ? null : row.revoked_at,
      endedAtApple: isOnlyAssumedEnded(row) ? null : row.ended_at_apple,
      askedToEndAt: row.asked_to_end_at,
      isAssumedEnded: isOnlyAssumedEnded(row),
      assumedEndedAt: isOnlyAssumedEnded(row) ? row.ended_at_apple : null,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
    }));
  }

  getCertificateById(certId: string): CertificateRecord | null {
    const row = this.db.prepare('SELECT * FROM certificates WHERE id = ?').get(certId) as any;
    if (!row) return null;
    try {
      return this.mapCertRow(row);
    } catch (err) {
      this.quarantineUndecryptableCert(row.id, err);
      return null;
    }
  }

  /**
   * Mark a stale-encryption certificate row as revoked so it's skipped by
   * subsequent `getActiveCertificate` calls, letting the cert manager
   * generate a fresh CSR + portal cert on the next pipeline run.
   *
   * We deliberately do NOT delete the row — keeping the portal_certificate_id
   * present means the cert manager still knows to revoke the orphan on
   * Apple's portal when it lists certs next, preventing silent quota
   * exhaustion.
   */
  private quarantineUndecryptableCert(certId: string, err: unknown): void {
    const revokedAt = new Date().toISOString();
    try {
      this.db.prepare(
        'UPDATE certificates SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?',
      ).run(revokedAt, certId);
      const reason = err instanceof Error ? err.message.split('\n')[0] : String(err);
      console.warn(
        `[database] Quarantined undecryptable certificate id=${certId}: ${reason}. ` +
        'A fresh CSR will be generated on the next pipeline run.',
      );
    } catch (quarantineErr) {
      console.warn(
        `[database] Could not quarantine certificate id=${certId}:`,
        (quarantineErr as Error).message,
      );
    }
  }

  private mapCertRow(row: any): CertificateRecord {
    // Use safeDecrypt so a GCM auth-tag mismatch surfaces as a clear
    // "Failed to decrypt certificate id=... field=privateKeyPem" error
    // instead of the opaque node:crypto "Unsupported state or unable to
    // authenticate data". The fingerprint sentinel in keychain.ts should
    // prevent this class of error at startup — but a stale row that
    // pre-dates fingerprint tracking can still trip it at read time.
    return {
      id: row.id,
      accountId: row.account_id,
      teamId: row.team_id,
      serialNumber: row.serial_number,
      commonName: row.common_name,
      certificatePem: row.certificate_pem,
      privateKeyPem: safeDecrypt(this.encryption, row.private_key_pem_enc, {
        kind: 'certificate',
        id: row.id,
        field: 'privateKeyPem',
      }),
      portalCertificateId: row.portal_certificate_id,
      expiresAt: row.expires_at,
      revokedAt: row.revoked_at,
      askedToEndAt: row.asked_to_end_at,
      createdAt: row.created_at,
    };
  }

  // ─── App IDs ────────────────────────────────────────────────────

  /**
   * Saves what Apple has for this identifier and returns the one row for it.
   * A known original app is never lost. When SideLink asked for it and had no answer,
   * it has one now, and it counts from that request or from `madeAt`.
   */
  saveAppId(appId: AppIdRecord, madeAt?: string): AppIdRecord {
    this.confirmAppIdMade(appId.accountId, appId.teamId, appId.bundleId, appId.portalAppIdId, madeAt);
    return this.mapAppIdRow(this.db.prepare(`
      INSERT INTO app_ids (id, account_id, team_id, portal_app_id_id, bundle_id, name, original_bundle_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(account_id, team_id, bundle_id) DO UPDATE SET
        portal_app_id_id = excluded.portal_app_id_id,
        original_bundle_id = CASE WHEN excluded.original_bundle_id = excluded.bundle_id
          THEN original_bundle_id ELSE excluded.original_bundle_id END
      RETURNING *
    `).get(appId.id, appId.accountId, appId.teamId, appId.portalAppIdId,
      appId.bundleId, appId.name, appId.originalBundleId, appId.createdAt));
  }

  listAppIds(accountId: string, teamId: string): AppIdRecord[] {
    return (this.db.prepare('SELECT * FROM app_ids WHERE account_id = ? AND team_id = ? ORDER BY created_at DESC')
      .all(accountId, teamId) as any[]).map(r => this.mapAppIdRow(r));
  }

  countActiveAppIds(accountId: string, teamId: string): number {
    const row = this.db.prepare(
      'SELECT COUNT(*) as count FROM app_ids WHERE account_id = ? AND team_id = ?',
    ).get(accountId, teamId) as any;
    return row?.count ?? 0;
  }

  /**
   * SideLink is about to ask Apple for this App ID. Without an answer it stays
   * open, and counts as made once Apple turns out to have it. When several had no
   * answer, any of them can have made it, and the latest time counts. Returns the
   * time of the one before, for `putBackAppIdAsked`.
   */
  noteAppIdAsked(accountId: string, teamId: string, bundleId: string): string | null {
    const now = new Date().toISOString();
    const before = this.db.prepare('SELECT asked_at FROM app_id_creations WHERE account_id = ? AND team_id = ? AND bundle_id = ? AND portal_app_id_id IS NULL')
      .get(accountId, teamId, bundleId) as { asked_at: string } | undefined;
    if (before) this.putBackAppIdAsked(accountId, teamId, bundleId, now);
    else this.db.prepare('INSERT INTO app_id_creations (account_id, team_id, bundle_id, asked_at) VALUES (?, ?, ?, ?)').run(accountId, teamId, bundleId, now);
    return before?.asked_at ?? null;
  }

  /** The last request made nothing, and that is certain. So the time of the one before it counts again. */
  putBackAppIdAsked(accountId: string, teamId: string, bundleId: string, askedAt: string): void {
    this.db.prepare('UPDATE app_id_creations SET asked_at = ? WHERE account_id = ? AND team_id = ? AND bundle_id = ? AND portal_app_id_id IS NULL')
      .run(askedAt, accountId, teamId, bundleId);
  }

  /** Whether an earlier request for it, sent after this moment, never got a clear answer. */
  isAppIdAsked(accountId: string, teamId: string, bundleId: string, sinceIso: string): boolean {
    return this.db.prepare('SELECT 1 FROM app_id_creations WHERE account_id = ? AND team_id = ? AND bundle_id = ? AND portal_app_id_id IS NULL AND asked_at > ?')
      .get(accountId, teamId, bundleId, sinceIso) !== undefined;
  }

  /** Apple has it. Changes nothing when SideLink never asked for it. */
  private confirmAppIdMade(accountId: string, teamId: string, bundleId: string, portalAppIdId: string, madeAt?: string): void {
    this.db.transaction(() => {
      this.db.prepare(`
        UPDATE OR IGNORE app_id_creations SET portal_app_id_id = ?, asked_at = COALESCE(?, asked_at)
        WHERE account_id = ? AND team_id = ? AND bundle_id = ? AND portal_app_id_id IS NULL
      `).run(portalAppIdId, madeAt ?? null, accountId, teamId, bundleId);
      this.dropAppIdAsked(accountId, teamId, bundleId);
    })();
  }

  /** Apple refused it, or it is settled some other way. */
  dropAppIdAsked(accountId: string, teamId: string, bundleId: string): void {
    this.db.prepare('DELETE FROM app_id_creations WHERE account_id = ? AND team_id = ? AND bundle_id = ? AND portal_app_id_id IS NULL')
      .run(accountId, teamId, bundleId);
  }

  /** Those SideLink made, deleted ones too. Apple does not say when the others were made. */
  countAppIdsCreatedSince(accountId: string, teamId: string, sinceIso: string): number {
    const row = this.db.prepare(
      'SELECT COUNT(*) as count FROM app_id_creations WHERE account_id = ? AND team_id = ? AND portal_app_id_id IS NOT NULL AND asked_at >= ?',
    ).get(accountId, teamId, sinceIso) as any;
    return row?.count ?? 0;
  }

  deleteAppId(id: string): void {
    this.db.prepare('DELETE FROM app_ids WHERE id = ?').run(id);
  }

  private mapAppIdRow(row: any): AppIdRecord {
    return {
      id: row.id, accountId: row.account_id, teamId: row.team_id,
      portalAppIdId: row.portal_app_id_id, bundleId: row.bundle_id,
      name: row.name, originalBundleId: row.original_bundle_id,
      createdAt: row.created_at,
    };
  }

  // ─── Provisioning Profiles ─────────────────────────────────────

  saveProfile(profile: ProvisioningProfileRecord & { filePath?: string }): void {
    this.db.prepare(`
      INSERT INTO provisioning_profiles (id, account_id, team_id, portal_profile_id, app_id_id, bundle_id, profile_data, file_path, expires_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET profile_data = excluded.profile_data, file_path = excluded.file_path, expires_at = excluded.expires_at
    `).run(profile.id, profile.accountId, profile.teamId, profile.portalProfileId,
      profile.appIdId, profile.bundleId, profile.profileData,
      profile.filePath ?? null, profile.expiresAt, profile.createdAt);
  }

  getProfile(id: string): (ProvisioningProfileRecord & { filePath?: string }) | null {
    const row = this.db.prepare('SELECT * FROM provisioning_profiles WHERE id = ?').get(id) as any;
    if (!row) return null;
    return this.mapProfileRow(row);
  }

  getActiveProfile(accountId: string, appIdId: string): (ProvisioningProfileRecord & { filePath?: string }) | null {
    const row = this.db.prepare(`
      SELECT * FROM provisioning_profiles
      WHERE account_id = ? AND app_id_id = ? AND expires_at > ?
      ORDER BY created_at DESC LIMIT 1
    `).get(accountId, appIdId, new Date().toISOString()) as any;
    if (!row) return null;
    return this.mapProfileRow(row);
  }

  /** The phone did not accept these, so the next job asks Apple for new ones. */
  noteProfilesRefused(ids: string[]): void {
    const note = this.db.prepare('UPDATE provisioning_profiles SET refused_at = ? WHERE id = ?');
    for (const id of ids) note.run(new Date().toISOString(), id);
  }

  deleteProfile(id: string): void {
    this.db.prepare('DELETE FROM provisioning_profiles WHERE id = ?').run(id);
  }

  private mapProfileRow(row: any): ProvisioningProfileRecord & { filePath?: string } {
    return {
      id: row.id, accountId: row.account_id, teamId: row.team_id,
      portalProfileId: row.portal_profile_id, appIdId: row.app_id_id,
      bundleId: row.bundle_id, profileData: row.profile_data,
      filePath: row.file_path, expiresAt: row.expires_at,
      createdAt: row.created_at, refusedAt: row.refused_at,
    };
  }

  // ─── Device Registrations ──────────────────────────────────────

  saveDeviceRegistration(reg: DeviceRegistration): void {
    this.db.prepare(`
      INSERT INTO device_registrations (id, account_id, team_id, udid, portal_device_id, device_name, registered_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(account_id, udid) DO UPDATE SET
        team_id = excluded.team_id, portal_device_id = excluded.portal_device_id,
        device_name = excluded.device_name, registered_at = excluded.registered_at
    `).run(reg.id, reg.accountId, reg.teamId, reg.udid, reg.portalDeviceId, reg.deviceName, reg.registeredAt);
  }

  getDeviceRegistration(accountId: string, udid: string): DeviceRegistration | null {
    const row = this.db.prepare(
      'SELECT * FROM device_registrations WHERE account_id = ? AND udid = ?',
    ).get(accountId, udid) as any;
    if (!row) return null;
    return { id: row.id, accountId: row.account_id, teamId: row.team_id,
      udid: row.udid, portalDeviceId: row.portal_device_id,
      deviceName: row.device_name, registeredAt: row.registered_at };
  }

  listDeviceRegistrations(accountId: string): DeviceRegistration[] {
    return (this.db.prepare('SELECT * FROM device_registrations WHERE account_id = ? ORDER BY registered_at DESC')
      .all(accountId) as any[]).map(r => ({
      id: r.id, accountId: r.account_id, teamId: r.team_id,
      udid: r.udid, portalDeviceId: r.portal_device_id,
      deviceName: r.device_name, registeredAt: r.registered_at,
    }));
  }

  // ─── IPAs ───────────────────────────────────────────────────────

  saveIpa(ipa: IpaArtifact): void {
    this.db.prepare(`
      INSERT INTO ipas (id, filename, original_name, file_path, file_size, bundle_id, bundle_name, bundle_version, bundle_short_version, min_os_version, icon_data, entitlements, warnings, extensions, uploaded_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET file_path = excluded.file_path
    `).run(ipa.id, ipa.filename, ipa.originalName, ipa.filePath, ipa.fileSize,
      ipa.bundleId, ipa.bundleName, ipa.bundleVersion, ipa.bundleShortVersion,
      ipa.minOsVersion, ipa.iconData,
      JSON.stringify(ipa.entitlements), JSON.stringify(ipa.warnings),
      JSON.stringify(ipa.extensions ?? []), ipa.uploadedAt);
  }

  getIpa(id: string): IpaArtifact | null {
    const row = this.db.prepare('SELECT * FROM ipas WHERE id = ?').get(id) as any;
    if (!row) return null;
    return this.mapIpaRow(row);
  }

  listIpas(): IpaArtifact[] {
    return (this.db.prepare('SELECT * FROM ipas ORDER BY uploaded_at DESC').all() as any[])
      .map(r => this.mapIpaRow(r));
  }

  listIpaMetadata(): IpaLookupMetadata[] {
    return (this.db.prepare('SELECT id, bundle_name FROM ipas ORDER BY uploaded_at DESC').all() as any[])
      .map((row) => ({ id: row.id, bundleName: row.bundle_name }));
  }

  getIpaMetadata(id: string): IpaLookupMetadata | null {
    const row = this.db.prepare('SELECT id, bundle_name FROM ipas WHERE id = ?').get(id) as any;
    return row ? { id: row.id, bundleName: row.bundle_name } : null;
  }

  /** Refuses while a job installs from it, so a finished install can always be recorded. */
  deleteIpa(id: string): void {
    this.db.transaction(() => {
      const app = this.appInProgress('ipa_id', id);
      if (app) throw new AppError('FILE_IN_USE', `SideLink is installing ${app} from this file right now. Delete it when that is done, or cancel it in Activity first.`, 409);
      this.db.prepare('DELETE FROM ipas WHERE id = ?').run(id);
    }).immediate();
  }

  private mapIpaRow(row: any): IpaArtifact {
    return {
      id: row.id, filename: row.filename, originalName: row.original_name,
      filePath: row.file_path, fileSize: row.file_size,
      bundleId: row.bundle_id, bundleName: row.bundle_name,
      bundleVersion: row.bundle_version, bundleShortVersion: row.bundle_short_version,
      minOsVersion: row.min_os_version, iconData: row.icon_data,
      entitlements: readJson(row.entitlements, isRecord, {}),
      warnings: readJson(row.warnings, isListOf(value => typeof value === 'string'), []),
      extensions: readJson(row.extensions, isListOf(isExtension), []),
      uploadedAt: row.uploaded_at,
    };
  }

  // ─── Jobs ───────────────────────────────────────────────────────

  createJob(job: InstallJob): void {
    this.insertJobRow(job, null);
  }

  /** Atomically replay, enforce active-job ceilings, and insert pipeline work. */
  admitJob(
    job: InstallJob,
    limits: { global: number; perDevice: number },
    idempotency?: { key: string; commandFingerprint: string },
  ): JobAdmissionResult {
    const admit = this.db.transaction((): JobAdmissionResult => {
      if (idempotency) {
        const existing = this.lookupIdempotencyReceipt(
          idempotency.key,
          idempotency.commandFingerprint,
        );
        if (existing) return existing;
      }

      const counts = this.db.prepare(`
        SELECT
          COUNT(*) AS global_count,
          SUM(CASE WHEN device_udid = ? THEN 1 ELSE 0 END) AS device_count
        FROM jobs
        WHERE status IN ('queued', 'running', 'waiting_2fa')
      `).get(job.deviceUdid) as { global_count: number; device_count: number | null };

      if (counts.global_count >= limits.global) {
        return { disposition: 'rejected', scope: 'global' };
      }
      if ((counts.device_count ?? 0) >= limits.perDevice) {
        return { disposition: 'rejected', scope: 'device' };
      }

      // Either can be deleted until this moment, and not again until the job has ended.
      if (job.ipaId && !this.getIpaMetadata(job.ipaId)) throw new NotFoundError('file');
      if (!this.db.prepare('SELECT 1 FROM apple_accounts WHERE id = ?').get(job.accountId)) throw new NotFoundError('account');
      this.insertJobRow(job, idempotency?.key ?? null);
      if (idempotency) {
        this.insertIdempotencyReceipt(
          idempotency.key,
          job.id,
          idempotency.commandFingerprint,
          job.createdAt,
        );
      }
      return { disposition: 'created', job };
    });

    return admit.immediate();
  }

  lookupIdempotentJob(idempotencyKey: string, commandFingerprint: string): JobIdempotencyLookup {
    return this.lookupIdempotencyReceipt(idempotencyKey, commandFingerprint);
  }

  getJobByIdempotencyKey(idempotencyKey: string): InstallJob | null {
    const row = this.db.prepare(`
      SELECT jobs.*
      FROM job_idempotency_receipts
      JOIN jobs ON jobs.id = job_idempotency_receipts.job_id
      WHERE job_idempotency_receipts.idempotency_key = ?
    `).get(idempotencyKey) as any;
    return row ? this.mapJobRow(row) : null;
  }

  /** What was asked for with this key. */
  getIdempotencyFingerprint(idempotencyKey: string): string | null {
    return this.db.prepare('SELECT command_fingerprint FROM job_idempotency_receipts WHERE idempotency_key = ?')
      .pluck().get(idempotencyKey) as string | undefined ?? null;
  }

  /** Bind an additional request key to a job already coalesced in memory. */
  bindJobIdempotencyKey(
    jobId: string,
    idempotencyKey: string,
    commandFingerprint: string,
  ): Exclude<JobIdempotencyLookup, null> {
    const bind = this.db.transaction((): Exclude<JobIdempotencyLookup, null> => {
      const existing = this.lookupIdempotencyReceipt(idempotencyKey, commandFingerprint);
      if (existing) return existing;

      const row = this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId) as any;
      if (!row) return { disposition: 'conflict' };

      this.db.prepare(`
        UPDATE jobs
        SET idempotency_key = ?
        WHERE id = ? AND idempotency_key IS NULL
      `).run(idempotencyKey, jobId);
      this.insertIdempotencyReceipt(
        idempotencyKey,
        jobId,
        commandFingerprint,
        new Date().toISOString(),
      );
      return { disposition: 'replayed', job: this.mapJobRow(row) };
    });

    return bind.immediate();
  }

  private insertJobRow(job: InstallJob, idempotencyKey: string | null): void {
    this.db.prepare(`
      INSERT INTO jobs (
        id, ipa_id, device_udid, account_id, status, current_step, steps_json,
        error, created_at, updated_at, include_extensions, bundle_id_strategy,
        custom_display_name, receipt_app_name, operation, installed_app_id,
        outcome_reconciled_at, revision, idempotency_key, install_recipe_json, verification_json, outcome, outcome_reason, repair_artifact_sha256, renew_early
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(job.id, job.ipaId, job.deviceUdid, job.accountId, job.status,
      job.currentStep, JSON.stringify(job.steps), job.error,
      job.createdAt, job.updatedAt, job.includeExtensions ? 1 : 0,
      job.bundleIdStrategy ?? 'deterministic', job.customDisplayName ?? null,
      job.receiptAppName, job.operation, job.installedAppId,
      job.outcomeReconciledAt, job.revision, idempotencyKey,
      job.installRecipe ? JSON.stringify(job.installRecipe) : null,
      job.verification ? JSON.stringify(job.verification) : null, job.outcome ?? null,
      job.outcomeReason ?? null, job.repairArtifactSha256 ?? null, job.renewEarly ? 1 : 0);
  }

  private insertIdempotencyReceipt(
    idempotencyKey: string,
    jobId: string,
    commandFingerprint: string,
    createdAt: string,
  ): void {
    this.db.prepare(`
      INSERT INTO job_idempotency_receipts (
        idempotency_key, job_id, command_fingerprint, created_at
      ) VALUES (?, ?, ?, ?)
    `).run(idempotencyKey, jobId, commandFingerprint, createdAt);
  }

  private lookupIdempotencyReceipt(
    idempotencyKey: string,
    commandFingerprint: string,
  ): JobIdempotencyLookup {
    const row = this.db.prepare(`
      SELECT jobs.*, job_idempotency_receipts.command_fingerprint AS receipt_fingerprint
      FROM job_idempotency_receipts
      JOIN jobs ON jobs.id = job_idempotency_receipts.job_id
      WHERE job_idempotency_receipts.idempotency_key = ?
    `).get(idempotencyKey) as any;

    if (row) {
      if (row.receipt_fingerprint !== commandFingerprint) {
        return { disposition: 'conflict' };
      }
      return { disposition: 'replayed', job: this.mapJobRow(row) };
    }

    // A key without its matching receipt can only come from an unsupported
    // manual/partial write. Fail closed rather than guessing its semantics.
    const orphan = this.db.prepare('SELECT 1 FROM jobs WHERE idempotency_key = ?').get(idempotencyKey);
    return orphan ? { disposition: 'conflict' } : null;
  }

  updateJob(job: InstallJob): void {
    const failedWhen = job.status === 'failed'
      ? readCircumstances(this, job.accountId, job.installedAppId ? this.getInstalledApp(job.installedAppId) : null) : null;
    const updated = this.db.prepare(`
      UPDATE jobs
      SET status = ?, current_step = ?, steps_json = ?, error = ?, updated_at = ?,
          revision = revision + 1, install_recipe_json = ?, verification_json = ?, outcome = ?, outcome_reason = ?, failed_when_json = ?
      WHERE id = ?
      RETURNING revision
    `).get(job.status, job.currentStep, JSON.stringify(job.steps),
      job.error, job.updatedAt, job.installRecipe ? JSON.stringify(job.installRecipe) : null,
      job.verification ? JSON.stringify(job.verification) : null, job.outcome ?? null, job.outcomeReason ?? null,
      failedWhen && JSON.stringify(failedWhen), job.id) as { revision: number } | undefined;
    if (updated) job.revision = updated.revision;
  }

  getJob(id: string): InstallJob | null {
    const row = this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as any;
    if (!row) return null;
    return this.mapJobRow(row);
  }

  listJobs(filters?: {
    accountId?: string;
    deviceUdid?: string;
    status?: string;
    orderBy?: 'created' | 'updated';
  }, limit = 50): InstallJob[] {
    let sql = 'SELECT * FROM jobs WHERE 1=1';
    const params: any[] = [];
    if (filters?.accountId) { sql += ' AND account_id = ?'; params.push(filters.accountId); }
    if (filters?.deviceUdid) { sql += ' AND device_udid = ?'; params.push(filters.deviceUdid); }
    if (filters?.status) { sql += ' AND status = ?'; params.push(filters.status); }
    sql += filters?.orderBy === 'updated'
      ? ' ORDER BY updated_at DESC, created_at DESC, id DESC LIMIT ?'
      : ' ORDER BY created_at DESC, id DESC LIMIT ?';
    params.push(limit);
    return (this.db.prepare(sql).all(...params) as any[]).map(r => this.mapJobRow(r));
  }

  /** What is installed or renewed right now, or waits for its turn or for a code. */
  listJobsInFlight(): InstallJob[] {
    return (this.db.prepare("SELECT * FROM jobs WHERE status IN ('queued', 'running', 'waiting_2fa')").all() as any[]).map(row => this.mapJobRow(row));
  }

  listUnreconciledRefreshJobs(): InstallJob[] {
    return (this.db.prepare(`
      SELECT * FROM jobs
      WHERE operation = 'refresh'
        AND installed_app_id IS NOT NULL
        AND outcome_reconciled_at IS NULL
        AND status IN ('completed', 'failed')
      ORDER BY updated_at ASC
    `).all() as any[]).map(row => this.mapJobRow(row));
  }

  markJobOutcomeReconciled(id: string, reconciledAt: string): void {
    this.db.prepare(`
      UPDATE jobs
      SET outcome_reconciled_at = ?, revision = revision + 1
      WHERE id = ?
    `).run(reconciledAt, id);
  }

  private mapJobRow(row: any): InstallJob {
    return {
      id: row.id, ipaId: row.ipa_id, deviceUdid: row.device_udid,
      accountId: row.account_id,
      includeExtensions: row.include_extensions === 1,
      bundleIdStrategy: row.bundle_id_strategy ?? 'deterministic',
      customDisplayName: row.custom_display_name ?? null,
      receiptAppName: row.receipt_app_name ?? row.custom_display_name ?? 'App',
      operation: row.operation ?? 'install',
      installedAppId: row.installed_app_id ?? null,
      outcomeReconciledAt: row.outcome_reconciled_at ?? null,
      installRecipe: parseInstallRecipe(row.install_recipe_json),
      verification: readJson(row.verification_json, isRecord, null),
      outcome: row.outcome ?? null, outcomeReason: row.outcome_reason ?? null,
      repairArtifactSha256: row.repair_artifact_sha256 ?? null,
      renewEarly: row.renew_early === 1,
      status: row.status,
      currentStep: row.current_step,
      steps: readJson<PipelineStep[]>(row.steps_json, isListOf(isStep), []),
      error: row.error,
      failedWhen: readJson(row.failed_when_json, isRecord, null),
      revision: row.revision ?? 0,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  appendJobLog(entry: Omit<JobLogEntry, 'sequence'>, maxEntries = 300): JobLogEntry {
    const tx = this.db.transaction((): JobLogEntry => {
      const message = truncateUtf8(entry.message, JOB_LOG_RETENTION.messageBytes);
      const meta = serializeJobLogMeta(entry.meta);
      const next = this.db.prepare(`
        SELECT COALESCE(MAX(sequence), 0) + 1 AS sequence
        FROM job_logs
        WHERE job_id = ?
      `).get(entry.jobId) as { sequence: number };
      const persisted: JobLogEntry = {
        ...entry,
        sequence: next.sequence,
        message,
        meta: meta ? JSON.parse(meta) as Record<string, unknown> : null,
      };
      this.db.prepare(`
        INSERT INTO job_logs (id, job_id, sequence, step, level, message, meta, at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        persisted.id,
        persisted.jobId,
        persisted.sequence,
        persisted.step ?? null,
        persisted.level,
        message,
        meta,
        persisted.at,
      );

      this.pruneTerminalJobLogs(persisted.jobId, maxEntries);
      return persisted;
    });

    return tx.immediate();
  }

  pruneTerminalJobLogs(jobId?: string, maxEntries = 300): void {
    if (jobId) {
      this.db.prepare(`
        DELETE FROM job_logs
        WHERE job_id = ?
          AND EXISTS (SELECT 1 FROM jobs WHERE id = ? AND status IN ('completed', 'failed'))
          AND id NOT IN (
            SELECT id FROM job_logs WHERE job_id = ?
            ORDER BY sequence DESC, at DESC, id DESC LIMIT ?
          )
      `).run(jobId, jobId, jobId, maxEntries);
    }
    this.db.prepare(`
      DELETE FROM job_logs
      WHERE job_id IN (
        SELECT id FROM jobs WHERE status IN ('completed', 'failed') AND updated_at < ?
      )
    `).run(terminalJobLogCutoff());
    this.db.prepare(`
      DELETE FROM job_logs
      WHERE id IN (
        SELECT job_logs.id FROM job_logs JOIN jobs ON jobs.id = job_logs.job_id
        WHERE jobs.status IN ('completed', 'failed')
        ORDER BY job_logs.at DESC, job_logs.job_id DESC,
          job_logs.sequence DESC, job_logs.id DESC LIMIT -1 OFFSET ?
      )
    `).run(JOB_LOG_RETENTION.terminalRows);
  }

  listJobLogs(jobId: string, limit = 300): JobLogEntry[] {
    const rows = this.db.prepare(`
      SELECT * FROM (
        SELECT *
        FROM job_logs
        WHERE job_id = ?
        ORDER BY sequence DESC, at DESC, id DESC
        LIMIT ?
      )
      ORDER BY sequence ASC, at ASC, id ASC
    `).all(jobId, limit) as any[];

    return rows
      .map((row) => ({
        id: row.id,
        jobId: row.job_id,
        sequence: row.sequence,
        step: row.step,
        level: row.level as LogLevel,
        message: row.message,
        meta: readJson(row.meta, isRecord, null),
        at: row.at,
      }));
  }

  // ─── Installed Apps ─────────────────────────────────────────────

  upsertInstalledApp(
    app: Omit<InstalledApp, 'id' | 'ipaId'> & { id?: string; ipaId: string },
  ): string {
    const id = app.id ?? uuid();
    this.db.prepare(`
      INSERT INTO installed_apps (id, device_udid, account_id, ipa_id, status, bundle_id, original_bundle_id, app_name, app_version, certificate_id, profile_id, signed_ipa_path, installed_at, expires_at, last_refresh_at, refresh_count, install_recipe_json, verification_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(device_udid, account_id, bundle_id) DO UPDATE SET
        ipa_id = excluded.ipa_id, status = excluded.status, app_name = excluded.app_name, app_version = excluded.app_version,
        certificate_id = excluded.certificate_id, profile_id = excluded.profile_id,
        signed_ipa_path = excluded.signed_ipa_path, installed_at = excluded.installed_at, expires_at = excluded.expires_at,
        install_recipe_json = excluded.install_recipe_json, verification_json = excluded.verification_json, other_file_json = NULL,
        last_refresh_at = COALESCE(excluded.last_refresh_at, excluded.installed_at),
        refresh_count = CASE
          WHEN installed_apps.id IS NOT NULL THEN COALESCE(installed_apps.refresh_count, 0) + 1
          ELSE excluded.refresh_count
        END
    `).run(id, app.deviceUdid, app.accountId, app.ipaId, app.status, app.bundleId,
      app.originalBundleId, app.appName, app.appVersion,
      app.certificateId, app.profileId, app.signedIpaPath,
      app.installedAt, app.expiresAt, app.lastRefreshAt ?? null, app.refreshCount ?? 0,
      app.installRecipe ? JSON.stringify(app.installRecipe) : null,
      app.verification ? JSON.stringify(app.verification) : null);
    const saved = this.db.prepare('SELECT id FROM installed_apps WHERE device_udid = ? AND account_id = ? AND bundle_id = ?')
      .get(app.deviceUdid, app.accountId, app.bundleId) as { id: string };
    return saved.id;
  }

  getInstalledApp(id: string): InstalledApp | null {
    const row = this.db.prepare(`${INSTALLED_APPS} WHERE id = ?`).get(id) as any;
    if (!row) return null;
    return this.mapInstalledAppRow(row);
  }

  listInstalledApps(): InstalledApp[] {
    return (this.db.prepare(`${INSTALLED_APPS} ORDER BY installed_at DESC`).all() as any[])
      .map(r => this.mapInstalledAppRow(r));
  }

  listInstalledAppsByStatus(status: InstalledApp['status']): InstalledApp[] {
    return (this.db.prepare(`${INSTALLED_APPS} WHERE status = ? ORDER BY installed_at DESC`).all(status) as any[])
      .map(r => this.mapInstalledAppRow(r));
  }

  listInstalledAppsForDevice(deviceUdid: string): InstalledApp[] {
    return (this.db.prepare(`${INSTALLED_APPS} WHERE device_udid = ? ORDER BY installed_at DESC`)
      .all(deviceUdid) as any[]).map(r => this.mapInstalledAppRow(r));
  }

  deleteInstalledApp(id: string): void {
    this.db.prepare('DELETE FROM installed_apps WHERE id = ?').run(id);
  }

  /** Points an app whose file is gone, and its saved settings, at another copy of that file. Not when it got another one meanwhile. */
  reconnectInstalledApp(app: Pick<InstalledApp, 'id' | 'ipaId'>, recipe: InstallRecipe): void {
    this.db.prepare('UPDATE installed_apps SET ipa_id = ?, install_recipe_json = ?, other_file_json = NULL WHERE id = ? AND ipa_id IS ?')
      .run(recipe.artifact.ipaId, JSON.stringify(recipe), app.id, app.ipaId);
  }

  noteOtherFile(appId: string, otherFile: OtherFile): void {
    this.db.prepare('UPDATE installed_apps SET other_file_json = ? WHERE id = ?').run(JSON.stringify(otherFile), appId);
  }

  /** The apps whose file is gone or is another one now, whatever else they need. */
  listAppsWithoutTheirFile(): InstalledApp[] {
    return (this.db.prepare(`${INSTALLED_APPS} ORDER BY installed_at DESC`).all() as any[])
      .filter(row => isFileGoneFrom(row) || otherFileIn(row) !== null)
      .map(row => this.mapInstalledAppRow(row));
  }

  updateInstalledAppStatus(id: string, status: InstalledApp['status']): void {
    this.db.prepare('UPDATE installed_apps SET status = ? WHERE id = ?').run(status, id);
  }

  private mapInstalledAppRow(row: any): InstalledApp {
    const recipe = parseInstallRecipe(row.install_recipe_json);
    // Version 0.8.6 knows nothing of saved settings. After it has installed another file, they are about the one before.
    const isOld = recipe !== null && row.ipa_id !== null && recipe.artifact.ipaId !== row.ipa_id;
    const app: InstalledApp = {
      id: row.id, deviceUdid: row.device_udid, accountId: row.account_id,
      ipaId: row.ipa_id, status: row.status ?? 'active', bundleId: row.bundle_id,
      originalBundleId: row.original_bundle_id, appName: row.app_name,
      appVersion: row.app_version, certificateId: row.certificate_id,
      profileId: row.profile_id, signedIpaPath: row.signed_ipa_path,
      installedAt: row.installed_at, expiresAt: row.expires_at,
      certificateEndedAt: row.certificate_ended_at ?? null,
      lastRefreshAt: row.last_refresh_at, refreshCount: row.refresh_count,
      installRecipe: isOld ? null : recipe,
      verification: isOld ? null : readJson(row.verification_json, isRecord, null),
    };
    app.installedVersion = installedVersion(app);
    // Only the build was saved. The file it came from still knows the version.
    app.installedVersion.version ??= row.file_version ?? null;
    return Object.assign(app, answerRenewal(app, {
      accountTeam: row.account_team, signedBy: [row.certificate_team, row.profile_team], isFileGone: isFileGoneFrom(row), otherFile: otherFileIn(row),
    }));
  }

  // ─── Logs ───────────────────────────────────────────────────────

  appendLog(entry: LogEntry): void {
    this.db.prepare(
      'INSERT INTO logs (id, level, code, message, meta, at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(entry.id, entry.level, entry.code, entry.message,
      entry.meta ? JSON.stringify(entry.meta) : null, entry.at);
    // Deterministic pruning every 100 inserts
    this.logInsertCount++;
    if (this.logInsertCount >= Database.LOG_PRUNE_INTERVAL) {
      this.logInsertCount = 0;
      this.db.prepare('DELETE FROM logs WHERE id NOT IN (SELECT id FROM logs ORDER BY at DESC LIMIT 5000)').run();
    }
  }

  listLogs(limit = 200, level?: string): LogEntry[] {
    const validLevels = ['info', 'warn', 'error', 'debug'];
    const rows = level && validLevels.includes(level)
      ? (this.db.prepare('SELECT * FROM logs WHERE level = ? ORDER BY at DESC LIMIT ?').all(level, limit) as any[])
      : (this.db.prepare('SELECT * FROM logs ORDER BY at DESC LIMIT ?').all(limit) as any[]);
    return rows.map(r => ({ id: r.id, level: r.level as LogLevel, code: r.code,
      message: r.message, meta: readJson(r.meta, isRecord, null), at: r.at }));
  }

  clearLogs(): void {
    this.db.prepare('DELETE FROM logs').run();
  }

  countInstalledAppsByStatus(status: InstalledApp['status']): number {
    const row = this.db.prepare('SELECT COUNT(*) as count FROM installed_apps WHERE status = ?').get(status) as any;
    return row?.count ?? 0;
  }

  // ─── Settings ───────────────────────────────────────────────────

  getSetting(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as any;
    return row?.value ?? null;
  }

  setSetting(key: string, value: string): void {
    this.db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(key, value);
  }

  // ─── App Sources ───────────────────────────────────────────────

  upsertSource(source: {
    id: string;
    name: string;
    url: string;
    identifier: string | null;
    iconURL: string | null;
    enabled: boolean;
    isBuiltIn: boolean;
    cachedManifest: SourceManifest | null;
    lastFetchedAt: string | null;
    createdAt: string;
  }): void {
    this.db.prepare(`
      INSERT INTO app_sources (id, name, url, identifier, icon_url, enabled, is_builtin, cached_manifest, last_fetched_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(url) DO UPDATE SET
        name = excluded.name,
        identifier = excluded.identifier,
        icon_url = excluded.icon_url,
        enabled = excluded.enabled,
        is_builtin = excluded.is_builtin,
        cached_manifest = excluded.cached_manifest,
        last_fetched_at = excluded.last_fetched_at
    `).run(
      source.id,
      source.name,
      source.url,
      source.identifier,
      source.iconURL,
      source.enabled ? 1 : 0,
      source.isBuiltIn ? 1 : 0,
      source.cachedManifest ? JSON.stringify(source.cachedManifest) : null,
      source.lastFetchedAt,
      source.createdAt,
    );
  }

  /** What a source says now. Its address, and whether it is on, stay as they are. */
  saveSourceAnswer(id: string, manifest: SourceManifest, fetchedAt: string): void {
    this.db.prepare('UPDATE app_sources SET name = ?, identifier = ?, icon_url = ?, cached_manifest = ?, last_fetched_at = ? WHERE id = ?')
      .run(manifest.name, manifest.identifier ?? null, manifest.iconURL ?? null, JSON.stringify(manifest), fetchedAt, id);
  }

  getSource(id: string): UserSourceWithManifest | null {
    const row = this.db.prepare('SELECT * FROM app_sources WHERE id = ?').get(id) as any;
    if (!row) return null;
    return this.mapSourceRow(row);
  }

  getSourceByUrl(url: string): UserSourceWithManifest | null {
    const row = this.db.prepare('SELECT * FROM app_sources WHERE url = ?').get(url) as any;
    if (!row) return null;
    return this.mapSourceRow(row);
  }

  listSources(): UserSource[] {
    return (this.db.prepare('SELECT * FROM app_sources ORDER BY is_builtin DESC, created_at ASC, rowid ASC').all() as any[])
      .map((row) => this.mapSourceRow(row))
      .map(({ cachedManifest: _cachedManifest, ...source }) => source);
  }

  listSourcesWithManifest(): UserSourceWithManifest[] {
    return (this.db.prepare('SELECT * FROM app_sources ORDER BY is_builtin DESC, created_at ASC, rowid ASC').all() as any[])
      .map((row) => this.mapSourceRow(row));
  }

  deleteSource(id: string): void {
    this.db.prepare('DELETE FROM app_sources WHERE id = ?').run(id);
  }

  private mapSourceRow(row: any): UserSourceWithManifest {
    let manifest: SourceManifest | null = null;
    try {
      if (row.cached_manifest) manifest = readSourceManifest(JSON.parse(row.cached_manifest));
    } catch {
      // This one counts as not loaded, so its page asks for a refresh. The others go on.
    }
    return {
      id: row.id,
      name: row.name,
      url: row.url,
      identifier: row.identifier,
      iconURL: row.icon_url,
      enabled: row.enabled === 1,
      isBuiltIn: row.is_builtin === 1,
      appCount: manifest?.apps.length ?? 0,
      lastFetchedAt: manifest ? row.last_fetched_at : null,
      createdAt: row.created_at,
      cachedManifest: manifest,
    };
  }

  // ─── Bundle ID Mappings ─────────────────────────────────────────

  saveBundleIdMapping(mapping: {
    id: string;
    accountId: string;
    teamId: string;
    deviceUdid: string;
    originalBundleId: string;
    effectiveBundleId: string;
    strategy: string;
    displayName: string | null;
    createdAt: string;
  }): void {
    this.db.prepare(`
      INSERT INTO bundle_id_mappings (id, account_id, team_id, device_udid, original_bundle_id, effective_bundle_id, strategy, display_name, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(account_id, team_id, device_udid, original_bundle_id) DO UPDATE SET
        effective_bundle_id = excluded.effective_bundle_id,
        strategy = excluded.strategy,
        display_name = excluded.display_name
    `).run(
      mapping.id, mapping.accountId, mapping.teamId, mapping.deviceUdid,
      mapping.originalBundleId, mapping.effectiveBundleId,
      mapping.strategy, mapping.displayName, mapping.createdAt,
    );
  }

  getBundleIdMapping(accountId: string, teamId: string, deviceUdid: string, originalBundleId: string): {
    id: string; accountId: string; teamId: string; deviceUdid: string;
    originalBundleId: string; effectiveBundleId: string; strategy: string;
    displayName: string | null; createdAt: string;
  } | null {
    const row = this.db.prepare(
      'SELECT * FROM bundle_id_mappings WHERE account_id = ? AND team_id = ? AND device_udid = ? AND original_bundle_id = ?',
    ).get(accountId, teamId, deviceUdid, originalBundleId) as any;
    if (!row) return null;
    return {
      id: row.id, accountId: row.account_id, teamId: row.team_id,
      deviceUdid: row.device_udid, originalBundleId: row.original_bundle_id,
      effectiveBundleId: row.effective_bundle_id, strategy: row.strategy,
      displayName: row.display_name, createdAt: row.created_at,
    };
  }

  deleteBundleIdMapping(accountId: string, teamId: string, deviceUdid: string, originalBundleId: string): void {
    this.db.prepare('DELETE FROM bundle_id_mappings WHERE account_id = ? AND team_id = ? AND device_udid = ? AND original_bundle_id = ?')
      .run(accountId, teamId, deviceUdid, originalBundleId);
  }

  // ─── Internal Typed Prepare (used by auth-service) ──────────────────

  /** @internal Only for auth-service. Do not use for ad-hoc queries. */
  prepare<T extends any[] = any[], R = any>(sql: string) {
    return this.db.prepare(sql) as any;
  }

  /**
   * Run `fn` inside an IMMEDIATE transaction. Useful for check-then-insert
   * idioms where serializability is required against concurrent writers.
   * If `fn` throws, the transaction is rolled back and the error rethrown.
   */
  runInTransaction<T>(fn: () => T): T {
    // better-sqlite3 returns a callable that runs fn in a deferred transaction
    // and escalates to IMMEDIATE/EXCLUSIVE when a write is issued. The typings
    // on this helper expose it as a generic closure.
    const wrapped = this.db.transaction(fn);
    return wrapped();
  }

  // ─── Shutdown ───────────────────────────────────────────────────

  /** False once SideLink is closing. Nothing can be saved any more then. */
  get isOpen(): boolean {
    return this.db.open;
  }

  close(): void {
    this.db.close();
  }
}
