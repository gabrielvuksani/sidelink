import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createAppContext, type AppContext } from '../src/server/context';
import { createEncryptionProvider } from './support/encryption';

const originalAppVersion = process.env.SIDELINK_APP_VERSION;
const originalNpmVersion = process.env.npm_package_version;
const tempDirs: string[] = [];
const contexts: AppContext[] = [];

function createPersistentContext(dataDir: string): AppContext {
  const ctx = createAppContext({
    dataDir,
    uploadDir: path.join(dataDir, 'uploads'),
    encryption: createEncryptionProvider('auth-migration-test-key-at-least-16'),
  });
  contexts.push(ctx);
  return ctx;
}

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-auth-migration-'));
  tempDirs.push(dir);
  return dir;
}

function closeContext(ctx: AppContext): void {
  ctx.shutdown();
  const index = contexts.indexOf(ctx);
  if (index >= 0) contexts.splice(index, 1);
}

afterEach(() => {
  for (const ctx of contexts.splice(0)) ctx.shutdown();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });

  if (originalAppVersion === undefined) delete process.env.SIDELINK_APP_VERSION;
  else process.env.SIDELINK_APP_VERSION = originalAppVersion;
  if (originalNpmVersion === undefined) delete process.env.npm_package_version;
  else process.env.npm_package_version = originalNpmVersion;
});

describe('AuthService version migration', () => {
  it('preserves the admin and active session across a major-minor app upgrade', async () => {
    const dataDir = makeTempDir();
    process.env.SIDELINK_APP_VERSION = '0.8.9';
    const beforeUpgrade = createPersistentContext(dataDir);
    const session = await beforeUpgrade.auth.setupAdmin('owner', 'StrongPass123!');
    closeContext(beforeUpgrade);

    process.env.SIDELINK_APP_VERSION = '0.9.0';
    const afterUpgrade = createPersistentContext(dataDir);

    expect(afterUpgrade.auth.isSetupComplete()).toBe(true);
    expect(afterUpgrade.auth.validateSession(session.token)).not.toBeNull();
    await expect(afterUpgrade.auth.login('owner', 'StrongPass123!')).resolves.toBeTruthy();
  });

  it('preserves the admin when packaged version metadata is unavailable', async () => {
    const dataDir = makeTempDir();
    process.env.SIDELINK_APP_VERSION = '0.8.9';
    const withVersion = createPersistentContext(dataDir);
    await withVersion.auth.setupAdmin('owner', 'StrongPass123!');
    withVersion.db.prepare('DELETE FROM sessions').run();
    closeContext(withVersion);

    delete process.env.SIDELINK_APP_VERSION;
    delete process.env.npm_package_version;
    const withoutVersion = createPersistentContext(dataDir);

    expect(withoutVersion.auth.isSetupComplete()).toBe(true);
    await expect(withoutVersion.auth.login('owner', 'StrongPass123!')).resolves.toBeTruthy();
  });
});
