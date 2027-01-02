// ─── Application Context ─────────────────────────────────────────────
// Dependency injection container. All services and their dependencies
// are wired here, making the entire system testable and manageable.
//
// Every start goes through createAppContextAsync(). It gets the key from
// keychain.ts, which checks it against the saved data. No key can be passed in.

import path from 'node:path';
import { Database } from './state/database';
import { createKeychainEncryptionProvider, initKeychain } from './utils/crypto';
import { getDefaultDataDir, getDefaultUploadDir, ensurePrivateDir } from './utils/paths';
import { LogService } from './services/log-service';
import { IpaService } from './services/ipa-service';
import { DeviceService } from './services/device-service';
import { AuthService } from './services/auth-service';
import { AppleAccountService } from './services/apple-account-service';
import { ProvisioningService } from './services/provisioning-service';
import { SchedulerService } from './services/scheduler-service';
import { SourceService } from './services/source-service';
import { onInstalledAppsChanged } from './services/installed-app-events';
import { setAuthLogger } from './apple/auth-logger';
import { setSignerLogger } from './signing/ts-signer';
import { onPipelineUpdate, type PipelineDeps } from './pipeline';
import { isInstallJobTerminal } from '../shared/job-lifecycle';
import type { EncryptionProvider } from './types';

export interface AppContext {
  db: Database;
  encryption: EncryptionProvider;
  logs: LogService;
  ipas: IpaService;
  devices: DeviceService;
  auth: AuthService;
  appleAccounts: AppleAccountService;
  provisioning: ProvisioningService;
  scheduler: SchedulerService;
  sources: SourceService;
  pipelineDeps: PipelineDeps;
  dataDir: string;
  uploadDir: string;
  /** The usual port, when another program had it and SideLink had to use a different one. */
  portTaken: number | null;
  shutdown(): void;
}

export interface BootstrapOptions {
  dataDir?: string;
  uploadDir?: string;
  allowPhysicalDeviceIO?: boolean;
}

const DATABASE_FILE = 'sidelink.sqlite';

// ── Shared wiring (encryption-agnostic) ──────────────────────────────

function wireServices(
  dataDir: string,
  uploadDir: string,
  encryption: EncryptionProvider,
  options: Pick<BootstrapOptions, 'allowPhysicalDeviceIO'>,
): AppContext {
  const dbPath = path.join(dataDir, DATABASE_FILE);

  // Ensure directories
  ensurePrivateDir(dataDir);
  ensurePrivateDir(uploadDir);

  // Database
  const db = new Database(dbPath, encryption);
  db.encryptSavedSessions();

  // Services (order matters — dependencies first)
  const logs = new LogService(db);

  // Route apple-auth module logs through LogService
  setAuthLogger({
    info: (msg) => logs.info('APPLE_AUTH', msg),
    warn: (msg) => logs.warn('APPLE_AUTH', msg),
    error: (msg) => logs.error('APPLE_AUTH', msg),
  });

  // Route signer logs through LogService
  setSignerLogger({
    warn: (msg) => logs.warn('SIGNER', msg),
    info: (msg) => logs.info('SIGNER', msg),
  });

  const ipas = new IpaService(db, uploadDir);
  ipas.findOwnFiles();
  const devices = new DeviceService(logs, {
    allowPhysicalDeviceIO: options.allowPhysicalDeviceIO,
  });
  const auth = new AuthService(db, logs);
  const appleAccounts = new AppleAccountService(db, logs, encryption);
  const provisioning = new ProvisioningService(db, logs);

  // Pipeline deps bundle
  const pipelineDeps: PipelineDeps = {
    db, logs, accounts: appleAccounts, provisioning, devices, ipas, encryption,
  };

  // Scheduler
  const scheduler = new SchedulerService(pipelineDeps, db, logs, devices);
  devices.onChange(() => scheduler.devicesChanged());
  appleAccounts.onChange((signedIn) => scheduler.accountsChanged(signedIn));
  const stopWatchingJobs = onPipelineUpdate(job => {
    if (isInstallJobTerminal(job.status)) scheduler.placeFreed();
  });
  const stopWatchingApps = onInstalledAppsChanged(() => scheduler.appsChanged());
  const sources = new SourceService(db);

  return {
    db, encryption, logs, ipas, devices, auth,
    appleAccounts, provisioning, scheduler, sources,
    pipelineDeps, dataDir, uploadDir, portTaken: null,
    shutdown() {
      stopWatchingJobs();
      stopWatchingApps();
      scheduler.stop();
      devices.stopPolling();
      db.close();
    },
  };
}

// ── Resolve directories from options / env / defaults ────────────────

function resolveDirs(opts: BootstrapOptions) {
  const dataDir =
    opts.dataDir ??
    process.env.SIDELINK_DATA_DIR ??
    process.env.DATA_DIR ??
    getDefaultDataDir();

  const uploadDir =
    opts.uploadDir ??
    process.env.SIDELINK_UPLOAD_DIR ??
    process.env.UPLOAD_DIR ??
    getDefaultUploadDir(dataDir);

  return { dataDir, uploadDir };
}

/** Wires everything up with this lock. Only tests bring their own. */
export function createAppContext(opts: BootstrapOptions & { encryption: EncryptionProvider }): AppContext {
  const { dataDir, uploadDir } = resolveDirs(opts);
  return wireServices(dataDir, uploadDir, opts.encryption, opts);
}

/** Opens the database alone, for the commands that only prepare it. */
export async function openDatabase(): Promise<{ db: Database; dbPath: string }> {
  const { dataDir } = resolveDirs({});
  await initKeychain(dataDir);
  const dbPath = path.join(dataDir, DATABASE_FILE);
  return { db: new Database(dbPath, createKeychainEncryptionProvider()), dbPath };
}

/** The start of the desktop app, the web server and the maintenance commands. */
export async function createAppContextAsync(opts: BootstrapOptions = {}): Promise<AppContext> {
  await initKeychain(resolveDirs(opts).dataDir);
  return createAppContext({ ...opts, encryption: createKeychainEncryptionProvider() });
}
