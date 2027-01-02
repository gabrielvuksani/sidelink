import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { vi } from 'vitest';
import { createAppContext, type AppContext } from '../../src/server/context';
import { awaitJobTerminal, startInstallPipeline } from '../../src/server/pipeline';
import type { InstalledApp, InstallJob } from '../../src/shared/types';
import { writeApp } from './app-file';
import { createEncryptionProvider } from './encryption';
import { FakeApple } from './fake-apple';

export const TEAM = 'TEAM';

/** The real Library, jobs, signer, scheduler and database, with a made-up Apple and made-up phones. Needs `vi.restoreAllMocks` and `close` afterwards. */
export class RealJobs {
  readonly root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-real-jobs-'));
  readonly apple = new FakeApple();
  /** The phones that got an app, in order. */
  readonly onPhone: string[] = [];
  /** What happens while the phone says what it has now. */
  atReadback: () => unknown = () => {};
  ctx!: AppContext;
  readonly accountId: string;

  /** `prepare` can put an older database there first. */
  constructor(prepare: (databaseFile: string) => void = () => {}) {
    // The signer for Windows and Linux. It uses no keychain.
    vi.stubEnv('SIDELINK_SIGNING_STRATEGY', 'typescript');
    prepare(path.join(this.root, 'sidelink.sqlite'));
    this.open();
    this.accountId = this.addAccount();
  }

  /** As a start of SideLink does. */
  open(): AppContext {
    const ctx = this.ctx = createAppContext({ dataDir: this.root, encryption: createEncryptionProvider('a made-up secret'), allowPhysicalDeviceIO: false });
    const phone = (udid: string) => ({ udid, name: udid, connection: 'online', paired: true }) as any;
    vi.spyOn(ctx.appleAccounts, 'refreshAuth').mockResolvedValue({} as any);
    vi.spyOn(ctx.appleAccounts, 'getDevClient').mockImplementation(async () => this.apple.client);
    vi.spyOn(ctx.devices, 'get').mockImplementation(phone);
    vi.spyOn(ctx.devices, 'list').mockImplementation(() => ['phone-1', 'phone-2'].map(phone));
    vi.spyOn(ctx.devices, 'installApp').mockImplementation(async (udid) => { this.onPhone.push(udid); });
    vi.spyOn(ctx.devices, 'verifyInstalledApp').mockImplementation(async (deviceUdid, bundleId, bundleShortVersion, bundleVersion) => {
      await this.atReadback();
      return { deviceUdid, deviceName: deviceUdid, bundleId, bundleVersion, bundleShortVersion, profileValidated: true, verifiedAt: new Date().toISOString(), profileExpirySource: 'issued-profile' } as any;
    });
    vi.spyOn(ctx.devices, 'readInstalledProfiles').mockRejectedValue(new Error('not available'));
    vi.spyOn(ctx.scheduler as any, 'fireWebhook').mockResolvedValue(undefined);
    return ctx;
  }

  close(): void {
    if (this.ctx.db.isOpen) this.ctx.shutdown();
    vi.unstubAllEnvs();
    fs.rmSync(this.root, { recursive: true, force: true });
  }

  addAccount(appleId = 'owner@example.com', teamId = TEAM): string {
    return this.ctx.db.upsertAppleAccount({ appleId, teamId, teamName: 'Personal', accountType: 'free', status: 'active', passwordEncrypted: 'x', cookiesJson: '[]' });
  }

  /** Another `text` makes another file of the same app and version. */
  async inLibrary(name = 'Trail', { version = '1.2', build = '7', text = '' } = {}): Promise<string> {
    return (await this.ctx.ipas.processUpload(this.appFile(name, { version, build, text }), `${name}.ipa`)).id;
  }

  /** The very same file once more. */
  async upload(bytes: Buffer): Promise<string> {
    const file = this.appFile('Copy');
    fs.writeFileSync(file, bytes);
    return (await this.ctx.ipas.processUpload(file, 'Copy.ipa')).id;
  }

  private files = 0;
  appFile(name: string, { version = '1.2', build = '7', text = '' } = {}): string {
    const file = path.join(this.root, 'uploads', `file-${this.files += 1}.ipa`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeApp(file, name, { CFBundleIdentifier: `com.example.${name.toLowerCase()}`, CFBundleShortVersionString: version, CFBundleVersion: build, ...(text ? { MadeUpText: text } : {}) });
    return file;
  }

  start(ipaId: string, deviceUdid = 'phone-1'): Promise<InstallJob> {
    return startInstallPipeline(this.ctx.pipelineDeps, { accountId: this.accountId, ipaId, deviceUdid });
  }
  end(job: InstallJob): Promise<InstallJob> {
    return awaitJobTerminal(this.ctx.db, job.id);
  }
  async install(ipaId: string, deviceUdid?: string): Promise<InstalledApp> {
    const job = await this.end(await this.start(ipaId, deviceUdid));
    if (job.status !== 'completed') throw new Error(`The install did not work: ${job.error}`);
    return this.ctx.db.listInstalledApps().find((app) => app.deviceUdid === job.deviceUdid && app.ipaId === ipaId)!;
  }
  /** Ends an app tomorrow, so that it is due. */
  makeDue(): void {
    this.ctx.db.prepare('UPDATE installed_apps SET expires_at = ?').run(new Date(Date.now() + 86_400_000).toISOString());
  }
  app(id: string): InstalledApp {
    return this.ctx.db.getInstalledApp(id)!;
  }
}
