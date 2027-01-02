// ─── Application Context ─────────────────────────────────────────────
// Dependency injection container. All services and their dependencies
// are wired here, making the entire system testable and manageable.
//
// Everybody who opens the data goes through createAppContextAsync(). It takes the
// folder first (only-one.ts), and then gets the key from keychain.ts, which checks it
// against the saved data. No key can be passed in.

import fs from 'node:fs';
import path from 'node:path';
import { Database } from './state/database';
import { createKeychainEncryptionProvider, deleteSaved, initKeychain, retryOldKeys } from './utils/keychain';
import { holdDataFolder, type DataFolderHold, type Starter } from './utils/only-one';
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
import { DATABASE, FolderError, giveUpFolder, makeFolder, namesIn } from '../shared/folder';
import { deleteUnfinished, isHalfDeleted } from '../shared/saved';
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
  /** An app file is in here until all of it has come. */
  unfinishedDir: string;
  /** The usual port, when another program had it and SideLink had to use a different one. */
  portTaken: number | null;
  shutdown(): void;
}

export interface BootstrapOptions {
  dataDir?: string;
  uploadDir?: string;
  allowPhysicalDeviceIO?: boolean;
  /** Hears what the person has to do, when the system waits for an answer about the key. Without this, the terminal shows it. */
  onKeyWait?: (hint: string) => void;
  /** Who starts. Without it, something short that leaves no note. */
  starter?: Starter;
  /** Gets the hold of the folder before anybody waits for the key, because a stop has to work then too. */
  onHold?: (hold: DataFolderHold) => void;
}

// ── Shared wiring (encryption-agnostic) ──────────────────────────────

function wireServices(
  dataDir: string,
  uploadDir: string,
  encryption: EncryptionProvider,
  options: Pick<BootstrapOptions, 'allowPhysicalDeviceIO'>,
): AppContext {
  const dbPath = path.join(dataDir, DATABASE);

  ensurePrivateDir(dataDir);
  fs.mkdirSync(uploadDir, { recursive: true, mode: 0o700 });
  // One that somebody chose can be there for others too, also behind a link. So it keeps its rights.
  if (uploadDir === path.join(dataDir, 'uploads') && !fs.lstatSync(uploadDir).isSymbolicLink()) ensurePrivateDir(uploadDir);
  const unfinishedDir = path.join(uploadDir, 'unfinished');
  makeFolder(unfinishedDir);
  deleteUnfinished(unfinishedDir);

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
  appleAccounts.waitWithoutIdentity();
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
    pipelineDeps, dataDir, uploadDir, unfinishedDir, portTaken: null,
    shutdown() {
      stopWatchingJobs();
      stopWatchingApps();
      scheduler.stop();
      devices.stopPolling();
      db.close();
      // Nothing but its mark is in it, so it need not stay in a folder that somebody chose.
      if (namesIn(unfinishedDir).length === 1) giveUpFolder(unfinishedDir);
    },
  };
}

// ── Resolve directories from options / env / defaults ────────────────

function resolveDirs(opts: BootstrapOptions) {
  const dataDir = opts.dataDir ?? getDefaultDataDir();

  const uploadDir = opts.uploadDir ?? getDefaultUploadDir(dataDir);

  return { dataDir, uploadDir };
}

/** Wires everything up with this lock. Only tests bring their own. */
export function createAppContext(opts: BootstrapOptions & { encryption: EncryptionProvider }): AppContext {
  const { dataDir, uploadDir } = resolveDirs(opts);
  return wireServices(dataDir, uploadDir, opts.encryption, opts);
}

/** Somebody has agreed to it already. Nobody may use half of the data, and what comes after it is new data. */
async function finishDeletion(dataDir: string): Promise<void> {
  console.log('[storage] The saved data was being deleted, and that was cut off. The rest goes now.');
  try {
    await deleteSaved(dataDir);
  } catch (error) {
    const { path: file, code, message } = error as NodeJS.ErrnoException;
    throw new FolderError(`SideLink was deleting its data, and that was cut off. Now it cannot go on${file ? `, because it could not delete this file (${code}): ${file}` : `: ${message}`}\nClose the program that uses that file, and make sure that you may change it. Then start SideLink again.`);
  }
}

/** The start of the desktop app, the web server and the maintenance commands. Its shutdown() lets go of the folder too. */
export async function createAppContextAsync(opts: BootstrapOptions = {}): Promise<AppContext> {
  const { dataDir } = resolveDirs(opts);
  const hold = holdDataFolder(dataDir, opts.starter ?? null);
  try {
    opts.onHold?.(hold);
    if (isHalfDeleted(dataDir)) await finishDeletion(dataDir);
    await initKeychain(dataDir, { onWait: opts.onKeyWait });
    void retryOldKeys(dataDir, { isHeld: hold.isHeld });
    const ctx = createAppContext({ ...opts, encryption: createKeychainEncryptionProvider() });
    return { ...ctx, shutdown() { ctx.shutdown(); hold.release(); } };
  } catch (error) {
    hold.release();
    throw error;
  }
}
