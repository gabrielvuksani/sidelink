// ─── Server-only types ──────────────────────────────────────────────
// Types used only on the server side (not shared with client).

import type { PreparedApp } from './signing/parts';

// Augment Express Request with our auth fields
declare global {
  namespace Express {
    interface Request {
      userId?: string;
    }
  }
}

/** Result of running a shell command via CommandRunner */
export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
}

/** Options for spawning a command */
export interface CommandOptions {
  args?: string[];
  cwd?: string;
  timeoutMs?: number;
  env?: Record<string, string>;
  /** Sent on standard input, which is where secrets belong. */
  input?: string;
  /**
   * For a program that asks for something while it runs. It gets each line the
   * program prints. The answer goes to the program's input, and that line stays
   * out of `stdout`. Null means the line is no question.
   */
  answer?: (line: string) => Promise<string> | null;
}

/** Audit callback — records every command execution */
export type CommandAuditWriter = (entry: {
  jobId: string;
  command: string;
  args: string[];
  cwd: string | null;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  notes: string | null;
}) => void;

/** Encryption utilities for at-rest secrets */
export interface EncryptionProvider {
  encrypt(plaintext: string): string;
  decrypt(ciphertext: string): string;
}

/** pymobiledevice3 JSON device entry */
export interface PMD3DeviceEntry {
  Identifier?: string;
  DeviceClass?: string;
  ConnectionType?: string;
  SerialNumber?: string;
  UniqueDeviceID?: string;
  [key: string]: unknown;
}

/** Signing parameters internal to the signer */
export interface SigningParams {
  /** Unpacked and looked through, see prepareApp. Whoever prepared it cleans it up. */
  app: PreparedApp;
  certificatePem: string;
  privateKeyPem: string;
  /** Certificates that may lead to Apple's root. Apple's own unless the signing check brings a made-up one. */
  intermediatesPem?: string[];
  provisioningProfileData: Buffer;
  targetBundleId: string;
  teamId: string;
  entitlements?: Record<string, unknown>;
  /** Per-extension provisioning profiles (keyed by rewritten bundle ID) */
  extensionProfiles?: Array<{ bundleId: string; profileData: Buffer }>;
  /** Custom display name to write into CFBundleDisplayName */
  customDisplayName?: string;
  /** Nobody gets this one. It is signed to find out whether it can be, see rehearsal.ts. */
  isRehearsal?: boolean;
}

/** Result of a signing operation */
export interface SigningResult {
  signedIpaPath: string;
  effectiveBundleId: string;
  effectiveTeamId: string;
}
