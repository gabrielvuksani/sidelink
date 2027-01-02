// Weeks with three apps, two phones and an Apple that is sometimes silent, played
// through in a random order that the seed fixes. The database, the certificates and
// the scheduler are the real ones. Apple, the phones and signing are made up, and the
// clock is moved. After every step a few rules have to hold, and they are judged by
// what is really at Apple, not by what SideLink thinks.
//
// More seeds by hand: PLAY_SEEDS=1000-2000 PLAY_MINUTES=8 vitest run tests/certificate-play.test.ts
import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import forge from 'node-forge';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const pipeline = vi.hoisted(() => ({
  startInstallPipelineWithDisposition: vi.fn(), awaitJobTerminal: vi.fn(),
  findIdempotentInstallJob: vi.fn(() => null), findIdempotentOperationJob: vi.fn(() => null), bindInstallJobIdempotencyKey: vi.fn(),
  onPipelineUpdate: vi.fn((_listener: (job: any) => void) => () => {}),
}));
vi.mock('../src/server/pipeline/pipeline', () => pipeline);

import { beginUse, endUse } from '../src/server/apple/apple-line';
import { CertificateManager, certificatesInUse, certificateWait, LIST_IS_LATE_MS } from '../src/server/apple/certificate-manager';
import { onInstalledAppsChanged, notifyInstalledAppsChanged } from '../src/server/services/installed-app-events';
import { projectDailyOperations } from '../src/server/services/daily-operations-projector';
import { ProvisioningService } from '../src/server/services/provisioning-service';
import { SchedulerService } from '../src/server/services/scheduler-service';
import { isJobSettled } from '../src/server/services/settled-failure';
import { Database } from '../src/server/state/database';
import { Apple2FARequiredError, AppleNoAnswerError, AppleRuntimeError, asksToReplaceCertificate, CertificateNotYetError, isExpiredDeveloperSessionError, isKeptByOldCertificate, ProvisioningError } from '../src/server/utils/errors';
import { hasToLastLonger, isRenewalDue } from '../src/shared/renewal-due';
import type { AppleAccount, InstalledApp, InstallJob } from '../src/shared/types';
import { createEncryptionProvider } from './support/encryption';
import { appleRefusal, FakeApple } from './support/fake-apple';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const START = Date.parse('2026-06-01T08:00:00.000Z');
const TEAM = 'TEAM';
const DAMAGED = 'SideLink could not sign this app. Its program is damaged.';
/** The renewals that somebody was told have failed. */
const told = new Set<string>();
const logs = { info() {}, warn() {}, error() {}, debug() {} } as any;

// Making a key takes longer than a whole day of the play. Each game uses the same few.
const keys: forge.pki.rsa.KeyPair[] = [];
let nextKey = 0;
let folder: string;
beforeAll(() => {
  const make = forge.pki.rsa.generateKeyPair;
  vi.spyOn(forge.pki.rsa, 'generateKeyPair').mockImplementation(((bits: any) => (keys[nextKey] ??= make.call(forge.pki.rsa, bits), keys[nextKey++])) as any);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(SchedulerService.prototype as any, 'fireWebhook').mockImplementation(async (event: any, { jobId }: any) => { if (event === 'refresh.failed') told.add(jobId); });
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-play-'));
});
afterAll(() => {
  vi.restoreAllMocks();
  fs.rmSync(folder, { recursive: true, force: true });
});

/** One time that SideLink works at Apple: a renewal, a Replace, or the check in the background. */
interface Try {
  app: InstalledApp | null;
  startedAt: number;
  isByHand: boolean;
  /** Something every renewal needs got no answer, or a wrong one. Then this one may fail. */
  isInTrouble: boolean;
  /** It has asked Apple to change something about certificates, and Apple got the question. */
  hasAsked: boolean;
  /** It has asked Apple to end one of SideLink's own. */
  hasAskedToEnd: boolean;
  /** It has asked Apple about certificates itself. Otherwise it got the answer of one that ran beside it. */
  hasTalked: boolean;
  /** Apple's last list hid something that takes a place. */
  isBlind: boolean;
  /** Apple gave no answer to a change of a certificate. SideLink could do without it. */
  isUnanswered: boolean;
  /** Another tool had ended a certificate of SideLink's, and SideLink finds out in the middle of this. */
  isNews: boolean;
  refused: Set<string>;
  /** Apple's last word on a new certificate was "no room", and nothing has changed since. */
  isWithoutRoom: boolean;
  /** What Apple's lists have shown in this try, and when each of them ends. */
  shown: Map<string, number>;
  /** Apple ends a session early at most once. */
  hasSignedInAgain: boolean;
}

/** What Apple does for some hours or days. */
interface Spell {
  until: number;
  revoke: 'done' | 'refused' | 'lost before' | 'lost after' | 'mixed';
  submit: 'done' | 'refused' | 'lost before' | 'lost after';
  /** 'nameless': one of another tool has no number, so it could be any. */
  list: 'right' | 'empty' | 'lost' | 'nameless';
  profiles: 'done' | 'refused';
  listsLateMs: number;
  isSilent: boolean;
  helperFails: number;
}
const FINE: Spell = { until: Infinity, revoke: 'done', submit: 'done', list: 'right', profiles: 'done', listsLateMs: 0, isSilent: false, helperFails: 0 };

class Game {
  private seed: number;
  private apple = new FakeApple();
  private db!: Database;
  private scheduler!: SchedulerService;
  private provisioning!: ProvisioningService;
  private account!: AppleAccount;
  private accounts!: { get: (id: string) => unknown } & Record<'withDevClient' | 'withSavedSession', (id: string, work: (client: any) => Promise<any>) => Promise<any>>;
  private phones = new Set(['phone-1', 'phone-2']);
  private spell: Spell = FINE;
  private tries = new AsyncLocalStorage<Try>();
  private runs = new Map<string, Promise<any>>();
  /** Certificates whose last question to end it, or to make it, got no answer, and when. It is over once Apple shows it again. */
  private silent = new Map<string, number>();
  /** Those that ever were. Two that work at once can come from that. */
  private wasSilent = new Set<string>();
  private lastSilentAt = -Infinity;
  /** The silences that each app has met since it was last signed. */
  private heldUpBy = new Map<string, Set<number>>();
  /** When each app was last signed. */
  private signedAt = new Map<string, number>();
  /** When an app that did not need a new certificate last failed over asking for one, whichever app. */
  private lastEarlyFailureAt = -Infinity;
  /** When SideLink asked Apple to change something, since it has had this certificate. */
  private asks: number[] = [];
  private asksAbout: string | null = null;
  private lastAskAt = -Infinity;
  private beside: Array<{ now: Try; isOver: boolean }> = [];
  /** The app somebody presses Renew for right now. */
  private pressed = new Set<string>();
  private isFree: boolean;
  private jobs = 0;
  /** The renewals that have ended and were not looked at yet, and what each app was last told about. */
  private ended: Array<{ app: InstalledApp; job: any }> = [];
  private lastTold = new Map<string, string>();
  /** Faults that have nothing to do with Apple come from numbers of their own, so the older games stay as they were. */
  private faults: (() => boolean) | null = null;
  private found: Error | null = null;
  readonly story: string[] = [];

  constructor(private readonly number: number) {
    this.seed = number;
    this.isFree = this.chance(0.8);
    if (number < 1000) return;
    let state = number;
    this.faults = () => { state = (state * 48_271) % 2_147_483_647; return state / 2_147_483_647 < 0.25; };
  }

  // ─── Chance ─────────────────────────────────────────────────────

  private random(): number {
    this.seed = (this.seed + 0x6d2b79f5) | 0;
    let mixed = Math.imul(this.seed ^ (this.seed >>> 15), 1 | this.seed);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  }
  private chance(probability: number): boolean { return this.random() < probability; }
  private pick<T>(...from: T[]): T { return from[Math.floor(this.random() * from.length)]; }

  // ─── What happens ───────────────────────────────────────────────

  private tell(what: string): void {
    this.story.push(`${((Date.now() - START) / DAY).toFixed(3)} ${what}`);
  }
  /** In the middle of a request SideLink would take the error for a lost connection, so it is kept as well. */
  private broken(rule: string): never {
    this.found ??= new Error(`Seed ${this.number}, ${rule}\n${this.story.slice(-45).join('\n')}`);
    throw this.found;
  }

  private own() { return this.apple.certificates.filter(cert => cert.serialNumber.startsWith('5E')); }
  private rowOf(serial: string) { return this.db.listCertificateOwnership(this.account.id).find(row => row.serialNumber === serial); }
  /** The key of an open request, or of the certificate in use. With it SideLink knows its own when Apple shows it. */
  private hasKeyOf(certContent: string): boolean {
    const keys = [this.db.getCertificateRequest(this.account.id, TEAM), this.db.getActiveCertificate(this.account.id, TEAM)].flatMap(saved => saved?.privateKeyPem ?? []);
    const cert = new crypto.X509Certificate(Buffer.from(certContent, 'base64'));
    return keys.some(key => cert.checkPrivateKey(crypto.createPrivateKey(key)));
  }
  /** The certificates at Apple that SideLink can sign with right now. */
  private working() {
    return this.own().filter(cert => Date.parse(cert.expirationDate) > Date.now() && this.rowOf(cert.serialNumber) && !this.rowOf(cert.serialNumber)!.endedAtApple);
  }

  private listenIn(): void {
    const { apple } = this;
    let isLost = false;
    apple.before = call => {
      const now = this.tries.getStore()!;
      const { spell } = this;
      const serial = call.split(' ')[1];
      const lose = (what = serial) => {
        if (what) this.keepSilentAbout(what);
        this.lastSilentAt = Date.now();
        now.isUnanswered = true;
        throw new Error('connection lost');
      };
      isLost = false;
      if (call.startsWith('revoke') || call === 'submitCSR' || call === 'listCertificates') now.hasTalked = true;
      // Where it does most harm it fails most often, or it would hardly ever fail just there.
      if (this.chance(spell.helperFails && call.startsWith('revoke') ? 0.4 : spell.helperFails)) {
        this.trouble(now);
        this.tell(`    ${call}: SideLink's helper fails`);
        throw new AppleRuntimeError('The identity program took too long');
      }
      if (spell !== FINE && this.chance(0.002)) {
        this.trouble(now);
        this.tell(`    ${call}: Apple wants a code first`);
        throw new Apple2FARequiredError('trustedDeviceSecondaryAuth');
      }
      if (spell !== FINE && !now.hasSignedInAgain && this.chance(0.005)) {
        now.hasSignedInAgain = true;
        this.tell(`    ${call}: the session is over`);
        throw new ProvisioningError('APPLE_SESSION_EXPIRED', 'Your Apple session has expired.');
      }
      if (call.startsWith('revoke') || call === 'submitCSR') this.checkHowOften(now);
      if (call.startsWith('revoke')) {
        if (!serial.startsWith('5E')) this.checkTheirs(serial, now);
        else { this.checkOwnEnd(serial, now); now.hasAskedToEnd = true; }
        now.isWithoutRoom = false;
        const isThere = apple.certificates.some(cert => cert.serialNumber === serial);
        const wanted = spell.revoke === 'mixed' ? this.pick('done', 'refused', 'lost before', 'lost after') : spell.revoke;
        const mode = wanted === 'refused' && !isThere ? 'done' : wanted;
        this.tell(`    ${call}: ${isThere ? mode : `${mode}, no such certificate`}`);
        if (mode === 'refused') { now.refused.add(serial); this.silent.delete(serial); throw appleRefusal(1234, 'Not now'); }
        if (mode === 'lost before') lose();
        isLost = mode === 'lost after';
        if (!isLost) this.silent.delete(serial);
        return;
      }
      if (call === 'submitCSR') {
        now.isWithoutRoom = spell.submit !== 'refused' && apple.certificates.length >= apple.slots;
        this.tell(`    ${call}: ${spell.submit}, ${apple.certificates.length} of ${apple.slots} places taken`);
        if (spell.submit === 'refused') { now.refused.add('a new one'); throw appleRefusal(1234, 'Not now'); }
        if (spell.submit === 'lost before') lose('');
        isLost = spell.submit === 'lost after' && !now.isWithoutRoom;
        return;
      }
      if (spell.profiles === 'refused' && /^(profile|deleteProfile)/.test(call)) {
        if (call.startsWith('profile')) this.trouble(now);
        throw appleRefusal(4321, 'No profile now');
      }
      if (spell.isSilent || (call === 'listCertificates' && spell.list === 'lost')) {
        this.trouble(now);
        throw new Error('connection lost');
      }
    };
    apple.after = call => {
      if (call === 'submitCSR') this.tell(`      made ${apple.certificates.at(-1)!.serialNumber}`);
      if (!isLost) return;
      isLost = false;
      this.keepSilentAbout(call === 'submitCSR' ? apple.certificates.at(-1)!.serialNumber : call.split(' ')[1]);
      this.lastSilentAt = Date.now();
      this.tries.getStore()!.isUnanswered = true;
      throw new Error('connection lost');
    };
    apple.shorten = (_call, answer) => {
      if (answer.certificates === undefined) return;
      const now = this.tries.getStore()!;
      if (this.spell.list === 'empty') answer.certificates = [];
      if (this.spell.list === 'nameless') answer.certificates = answer.certificates.map((cert: any) => (cert.serialNumber.startsWith('5E') ? cert : { ...cert, serialNumber: '', certificateId: '' }));
      for (const { serialNumber, expirationDate } of answer.certificates) {
        now.shown.set(serialNumber, Date.parse(expirationDate));
        if (Date.now() - (this.silent.get(serialNumber) ?? Infinity) >= LIST_IS_LATE_MS) this.silent.delete(serialNumber);
      }
      // A list only excuses the one it misled: it hid a certificate of SideLink's that is there.
      if (this.own().some(cert => !now.shown.has(cert.serialNumber))) this.trouble(now);
      // One of another tool only matters to who has to make room.
      now.isBlind = apple.certificates.some(cert => !now.shown.has(cert.serialNumber));
    };
  }

  private trouble(now: Try): void { now.isInTrouble = true; }

  private keepSilentAbout(serial: string): void {
    this.silent.set(serial, Date.now());
    this.wasSilent.add(serial);
  }

  private inTry<T>(app: InstalledApp | null, work: () => Promise<T>, isByHand = false): Promise<T> {
    const isNews = this.db.listCertificateOwnership(this.account.id).some(row => !row.endedAtApple && !this.apple.certificates.some(cert => cert.serialNumber === row.serialNumber));
    const now: Try = { app, startedAt: Date.now(), isByHand, hasAsked: false, hasAskedToEnd: false, hasTalked: false, isInTrouble: false, isBlind: false, isUnanswered: false, isNews, refused: new Set(), isWithoutRoom: false, shown: new Map(), hasSignedInAgain: false };
    this.beside = this.beside.filter(entry => !entry.isOver);
    const entry = { now, isOver: false };
    this.beside.push(entry);
    // Whoever shares the answer of this one may hear it a moment later.
    return this.tries.run(now, work).finally(() => { setTimeout(() => { entry.isOver = true; }, 1); });
  }

  /** Starts SideLink with the database as it is on the disk. */
  private open(): void {
    this.db = new Database(path.join(folder, 'play.sqlite'), createEncryptionProvider('a made-up secret'));
    // The file only has to outlive SideLink here, not a power cut.
    (this.db as any).db.pragma('synchronous = OFF');
    this.provisioning = new ProvisioningService(this.db, logs);
    this.accounts = { get: (id) => this.db.getAppleAccount(id), withDevClient: async (_id: string, work: (client: any) => Promise<any>) => {
      const again = (error: unknown) => { if (isExpiredDeveloperSessionError(error)) return work(this.apple.overNetwork()); throw error; };
      const run = () => work(this.apple.overNetwork()).catch(again);
      return this.tries.getStore() ? run() : this.inTry(null, run);
    }, withSavedSession: async (_id, work) => this.inTry(null, () => work(this.apple.overNetwork())) };
    const devices = { list: () => [...this.phones].map(udid => ({ udid, connection: 'online' })) };
    this.scheduler = new SchedulerService({ accounts: this.accounts, provisioning: this.provisioning } as any, this.db, logs, devices as any);

    pipeline.startInstallPipelineWithDisposition.mockImplementation(async (_deps: unknown, params: any) => {
      const id = `job-${++this.jobs}`;
      const app = this.db.getInstalledApp(params.installedAppId)!;
      const isPressed = this.pressed.delete(app.id);
      if (!isPressed) this.checkDoor(app);
      const run = this.inTry(app, () => this.renew(app, params.renewEarly), isPressed).then(
        outcome => ({ id, status: 'completed', outcome, error: null }),
        // As the pipeline ends it: too early is no failure.
        error => (error instanceof CertificateNotYetError ? { id, status: 'completed', outcome: 'not_needed', outcomeReason: 'too_early', error: null } : { id, status: 'failed', outcome: null, error: String(error?.message ?? error) }),
      );
      this.runs.set(id, run);
      const at = new Date().toISOString();
      void run.then((result: any) => { this.ended.push({ app, job: { operation: 'refresh', accountId: app.accountId, installedAppId: app.id, deviceUdid: app.deviceUdid, steps: [], currentStep: 'provision', revision: 1, createdAt: at, updatedAt: new Date().toISOString(), ...result } }); });
      void run.then(() => { this.scheduler.placeFreed(); });
      return { disposition: 'created', job: { id, status: 'queued', renewEarly: params.renewEarly ?? false } };
    });
    pipeline.awaitJobTerminal.mockImplementation((_db: unknown, id: string) => this.runs.get(id));
  }

  /** What the pipeline does with one app, without the signing and the phone. */
  private async renew(before: InstalledApp, renewEarly: boolean): Promise<string> {
    const now = this.tries.getStore()!;
    if (!renewEarly && !isRenewalDue(before, 2 * DAY)) return 'not_needed';
    if (before.ipaId && this.faults?.()) {
      this.tell(`  ${before.appName} has a fault of its own`);
      throw new Error(DAMAGED);
    }
    const job = `use-${++this.jobs}`;
    const use = beginUse(job, before.accountId, before.appName);
    try {
      const requireExpiryAfter = hasToLastLonger(before) ? before.expiresAt : undefined;
      const { certificate, profile } = await this.accounts.withDevClient(before.accountId, client => this.provisioning.provision(client, this.account, before.deviceUdid, before.deviceUdid,
        before.originalBundleId, before.appName, before.bundleId, [], { bundleIdStrategy: 'randomized', requireExpiryAfter, use }));
      const expiresAt = new Date(Math.min(Date.parse(certificate.expiresAt), Date.parse(profile.expiresAt))).toISOString();
      if (requireExpiryAfter && expiresAt <= requireExpiryAfter) throw new ProvisioningError('PROFILE_NOT_ADVANCED', 'The new signature would not last longer than the one in use.');
      if (this.db.mayCertificateHaveEnded(certificate.id)) throw new ProvisioningError('CERTIFICATE_REPLACED', 'The certificate was replaced in the middle of this.');
      this.checkSigned(before, certificate.serialNumber, now);
      if (before.ipaId) this.db.upsertInstalledApp({ ...before, ipaId: before.ipaId, status: 'active', certificateId: certificate.id, profileId: profile.id, expiresAt, lastRefreshAt: new Date().toISOString() });
      this.heldUpBy.delete(before.id);
      this.signedAt.set(before.id, Date.now());
      this.tell(`  ${before.appName} signed with ${certificate.serialNumber}, until ${((Date.parse(expiresAt) - START) / DAY).toFixed(2)}`);
      notifyInstalledAppsChanged(this.db.listInstalledApps());
      return 'renewed';
    } catch (error) {
      this.tell(`  ${before.appName} failed: ${(error as Error).message.slice(0, 110)}`);
      this.checkFailed(before, now, error);
      throw error;
    } finally {
      endUse(job);
    }
  }

  // ─── The rules ──────────────────────────────────────────────────

  /**
   * 1. Nothing of another tool goes unless Apple has just said there is no room, the account
   * is free, SideLink has none that works, and nothing of its own could go.
   */
  private checkTheirs(serial: string, now: Try): void {
    if (!now.isWithoutRoom) this.broken(`rule 1: asks Apple to end ${serial} of another tool, and Apple has not just said that there is no room`);
    if (!this.isFree) this.broken(`rule 1: asks Apple to end ${serial} of another tool on a paid account`);
    const [works] = this.working();
    if (works) this.broken(`rule 1: asks Apple to end ${serial} of another tool, although its own ${works.serialNumber} works`);
    const left = this.own().filter(cert => !now.refused.has(cert.serialNumber));
    if (left.length > 0) this.broken(`rule 1: asks Apple to end ${serial} of another tool, and its own ${left[0].serialNumber} is there and could go`);
  }

  /**
   * 11. SideLink ends one of its own only when that helps: to make room, because somebody pressed Replace, because
   * nobody knows whether it is gone already, or because every profile ends with it.
   */
  private checkOwnEnd(serial: string, now: Try): void {
    if (!now.app || now.isWithoutRoom || this.rowOf(serial)?.isAssumedEnded) return;
    const end = (cert: { expirationDate: string }) => Date.parse(cert.expirationDate);
    const mine = this.apple.certificates.find(cert => cert.serialNumber === serial);
    const first = Math.min(Date.now() + this.apple.profileDays * DAY, ...this.apple.certificates.map(end).filter(at => at > Date.now()));
    if (mine && !(this.apple.profilesEndWithCertificate && end(mine) <= first)) this.broken(`rule 11: asks Apple to end ${serial}, and that helps nobody`);
  }

  /** 9. Nothing starts by itself while its page says that it waits for something, or that it has nothing to do. */
  private checkDoor(app: InstalledApp): void {
    const { waitsFor, needsRefresh } = this.scheduler.getAutoRefreshStates().find(state => state.installedAppId === app.id)!;
    if (waitsFor !== null || !needsRefresh) this.broken(`rule 9: ${app.appName} is renewed without a press, and its page says ${waitsFor ? `that it waits for ${waitsFor}` : 'that it is not due'}`);
  }

  /** 2. No app is signed with a certificate that had ended, unless Apple's list still showed it a moment ago. */
  private checkSigned(app: InstalledApp, serial: string, now: Try): void {
    const cert = this.apple.certificates.find(entry => entry.serialNumber === serial);
    if (!cert && !now.shown.has(serial)) this.broken(`rule 2: ${app.appName} is signed with ${serial}, which is not at Apple any more`);
    if (cert && Date.parse(cert.expirationDate) <= Date.now()) this.broken(`rule 2: ${app.appName} is signed with ${serial}, which has reached its date`);
  }

  /**
   * 3. SideLink has no more certificates at Apple than it can sign with, and only one that
   * is not about to end, beyond what an unanswered question explains.
   */
  private checkCertificates(): void {
    for (const cert of this.own()) {
      const row = this.rowOf(cert.serialNumber);
      if ((row && !row.endedAtApple) || this.silent.has(cert.serialNumber) || Date.parse(cert.expirationDate) <= Date.now()) continue;
      if (!row && this.hasKeyOf(cert.certContent)) continue;
      this.broken(`rule 3: ${cert.serialNumber} is at Apple, Apple has answered everything about it, and SideLink ${row ? 'thinks that it has ended' : 'does not know it'}`);
    }
    // Apple can make two for one request. It never showed the first, and both have its key.
    const keyOf = (cert: { certContent: string }) => new crypto.X509Certificate(Buffer.from(cert.certContent, 'base64')).publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    const fresh = this.working().filter(cert => !this.wasSilent.has(cert.serialNumber) && !this.isOld(cert.serialNumber));
    if (new Set(fresh.map(keyOf)).size > 1) this.broken(`rule 3: ${fresh.map(cert => cert.serialNumber).join(' and ')} are both SideLink's, and neither is about to end`);
  }

  /** Whether the app would last longer, signed with this one now. */
  private couldLast(app: InstalledApp, serial: string): boolean {
    const end = (of: string) => Date.parse(this.apple.certificates.find(cert => cert.serialNumber === of)!.expirationDate);
    const profile = Math.min(Date.now() + this.apple.profileDays * DAY, ...this.apple.profilesEndWithCertificate ? this.apple.certificates.map(cert => end(cert.serialNumber)).filter(at => at > Date.now()) : []);
    return !hasToLastLonger(this.db.getInstalledApp(app.id) ?? app) || Math.min(profile, end(serial)) - 1_000 > Date.parse(app.expiresAt);
  }

  /** Only one that is about to end is replaced early: in its last 14 days, or in the second half of a short life. */
  private isOld(serial: string): boolean {
    const { createdAt, expiresAt } = this.db.listCertificateMetadata(this.account.id).find(row => row.serialNumber === serial)!;
    const end = Date.parse(expiresAt);
    return end - Date.now() < Math.min(14 * DAY, (end - Date.parse(createdAt)) / 2);
  }

  /** 4. While a certificate carries an app, it waits no longer than Apple's own silence needs: five minutes, and the next try. */
  private checkFailed(app: InstalledApp, now: Try, error: unknown): void {
    const inSight = this.working().find(cert => now.shown.has(cert.serialNumber));
    if (inSight && asksToReplaceCertificate(String(error))) this.broken(`rule 4: ${app.appName} waits for somebody to replace ${inSight.serialNumber}, although it works and Apple showed it`);
    if (!now.hasTalked) {
      const others = this.beside.map(entry => entry.now).filter(other => other !== now && other.hasTalked);
      now.isInTrouble ||= others.some(other => other.isInTrouble);
      now.isUnanswered ||= others.some(other => other.isUnanswered);
      now.isBlind ||= others.some(other => other.isBlind);
      now.isNews ||= others.some(other => other.isNews);
      for (const other of others) for (const what of other.refused) now.refused.add(what);
    }
    // Had its own question been lost, it would be in trouble itself. So it shares the one of another job, about the phone for example.
    if (error instanceof AppleNoAnswerError) now.isInTrouble ||= this.beside.some(entry => entry.now.isInTrouble);
    if (now.isInTrouble || (error as { code?: string }).code === 'CERTIFICATE_REPLACED') return;
    // 7. SideLink does not try an app again right after a success, only to fail. It has to have a reason: somebody
    // pressed Renew, the certificate ended, Apple said no or nothing in this try, or the time all apps share has come.
    const isFresh = now.startedAt - (this.signedAt.get(app.id) ?? -Infinity) < 30 * MINUTE;
    if (isFresh && !now.isByHand && !now.isUnanswered && !now.isNews && now.refused.size === 0 && !this.db.getInstalledApp(app.id)?.certificateEndedAt) {
      this.broken(`rule 7: ${app.appName} was just signed, and fails right after that. ${String(error)}`);
    }
    this.checkOlderOne(app, now, error as Error);
    // The only one that could make room carries another app at this moment, and that one comes first.
    const busyWith = /SideLink is installing (\w+) with the one it has/.exec(String(error))?.[1];
    if (busyWith) {
      if (!this.beside.some(({ now: other }) => other !== now && other.app?.appName === busyWith)) this.broken(`rule 4: ${app.appName} waits for ${busyWith}, and nobody renews that`);
      return;
    }
    const wasSilentBefore = this.lastSilentAt > now.startedAt - LIST_IS_LATE_MS - MINUTE;
    const [useful] = this.working().filter(cert => this.couldLast(app, cert.serialNumber));
    if (useful && now.isUnanswered) {
      // Asking for the next one early may cost one try a day, for all apps together.
      if (Date.now() - this.lastEarlyFailureAt < DAY - HOUR) this.broken(`rule 4: ${app.appName} is the second one in a day that waits over the next certificate, although ${useful.serialNumber} works. ${String(error)}`);
      this.lastEarlyFailureAt = Date.now();
      return;
    }
    if (useful && (now.isNews || wasSilentBefore)) {
      const met = this.heldUpBy.get(app.id) ?? new Set();
      this.heldUpBy.set(app.id, met.add(now.isNews ? now.startedAt : this.lastSilentAt));
      if (met.size > 2) this.broken(`rule 4: ${app.appName} is kept from being renewed again and again, although ${useful.serialNumber} works. ${String(error)}`);
      return;
    }
    if (useful) this.broken(`rule 4: Apple answered everything and ${useful.serialNumber} works, and ${app.appName} was not renewed. ${String(error)}`);

    // Signed in this very moment, it lasts as long as anything that Apple gives now.
    if (hasToLastLonger(app) && Date.parse(app.expiresAt) > Date.now() + this.apple.profileDays * DAY - 1_000) return;
    // It needs a new one. Then only Apple's no, its silence, somebody else, or the time that all apps share stands in the way.
    if (now.isUnanswered || now.isNews || now.isBlind || wasSilentBefore || this.working().some(cert => !this.isOld(cert.serialNumber))) return;
    const isSharedWait = !now.hasAsked && certificateWait(this.db, this.account.id, TEAM, app.expiresAt) !== null;
    if (isSharedWait || /(asks Apple|tries) again at/.test(String(error))) {
      if (this.lastAskAt < Date.now() - 8 * HOUR - MINUTE) this.broken(`rule 4: ${app.appName} waits, and Apple was not asked for longer than eight hours`);
      return;
    }
    const canMakeRoom = this.apple.certificates.length < this.apple.slots || this.isFree || this.own().length > 0;
    const isUpToThePerson = this.db.getActiveCertificate(this.account.id, TEAM) !== null && this.apple.certificates.length === 0;
    if (now.refused.size === 0 && canMakeRoom && !isUpToThePerson) this.broken(`rule 4: Apple answered everything, and ${app.appName} was not renewed. ${String(error)}`);
  }

  /**
   * 10. An older certificate is only blamed when Apple has shown one. And a try that has asked Apple for something
   * has also asked for what helps: that SideLink's own older one goes.
   */
  private checkOlderOne(app: InstalledApp, now: Try, error: Error): void {
    if (now.shown.size === 0 || !isKeptByOldCertificate(error.message)) return;
    const inUse = this.db.getActiveCertificate(this.account.id, TEAM)?.serialNumber;
    const older = [...now.shown].filter(([serial, end]) => serial !== inUse && end <= Date.parse(app.expiresAt) + 1_000).map(([serial]) => serial);
    if (older.length === 0) this.broken(`rule 10: ${app.appName} waits for an older certificate, and there is none`);
    const own = older.find(serial => this.rowOf(serial) && this.isOld(serial));
    if (own && now.hasAsked && !now.hasAskedToEnd) this.broken(`rule 10: ${app.appName} waits for ${own}, and this try asked Apple for something else and not to end it`);
  }

  /**
   * 5. However many apps there are, SideLink asks Apple at most 7 times in 24 hours to change
   * something about its certificates: at once, then after half an hour, 1, 2, 4, 8 and 8 hours.
   * Replace is the person's own, and so is a press while there is nothing to replace. A new
   * certificate starts from the beginning, and so does the end of one.
   */
  private checkHowOften(now: Try): void {
    const inUse = this.db.getActiveCertificate(this.account.id, TEAM)?.serialNumber ?? null;
    if (inUse !== this.asksAbout) this.asks = [];
    this.asksAbout = inUse;
    if (!now.hasAsked) this.lastAskAt = Date.now();
    if (now.hasAsked || !now.app || (now.isByHand && inUse === null)) return;
    now.hasAsked = true;
    this.asks = [...this.asks.filter(at => at > Date.now() - DAY), Date.now()];
    if (this.asks.length > 7) this.broken(`rule 5: asks Apple for the ${this.asks.length}th time in 24 hours, while ${inUse ?? 'none'} is in use`);
  }

  /**
   * 8. Every failure is told, whatever the app waits for: once with a notice, and on Today and on its card as long as it
   * stands. What only a person can do stays on Today until it is done, whether the app is due or not. Only an older certificate at Apple is no reason to alarm anybody, and neither is a press that tried nothing.
   */
  private checkTold(): void {
    const asking = this.scheduler.getAutoRefreshStates().filter(state => asksToReplaceCertificate(state.lastError) && !state.refreshInProgress);
    if (asking.length > 0 && !this.today().some(({ id }) => id === 'certificate-missing' || id === 'certificate-ended')) this.broken(`rule 8: ${asking[0].appName} needs somebody to replace the certificate, and Today does not say so`);
    const isRunning = (id: string) => (this.scheduler as any).refreshInProgress.has(id);
    const ready = this.ended.filter(({ app }) => !isRunning(app.id));
    this.ended = this.ended.filter(({ app }) => isRunning(app.id));
    for (const [index, { app, job }] of ready.entries()) {
      const isTold = told.delete(job.id);
      if (job.status === 'completed') {
        if (isTold) this.broken(`rule 8: ${app.appName} did not fail, and somebody was told so`);
        if (job.outcome === 'renewed') this.lastTold.delete(app.id);
      }
      const isFailure = job.status === 'failed' && !isKeptByOldCertificate(job.error);
      if (isFailure && !isTold && this.lastTold.get(app.id) !== job.error) this.broken(`rule 8: ${app.appName} failed and nobody was told. ${job.error}`);
      if (job.status === 'failed' && !isFailure && isTold) this.broken(`rule 8: ${app.appName} only waits for an older certificate, and somebody was told that it failed`);
      if (isFailure) this.lastTold.set(app.id, job.error);
      const now = this.db.getInstalledApp(app.id);
      const isSettled = isJobSettled(this.db, job, now);
      const actions = this.today(job, isSettled);
      const isOnToday = actions.some(({ id }) => id === 'recent-failures' || id === 'certificate-missing' || id === 'certificate-ended');
      if (isFailure && !isSettled && !isOnToday) this.broken(`rule 8: ${app.appName} failed, and Today says nothing about it. ${job.error}`);
      if (!isFailure && actions.some(({ id }) => id === 'recent-failures')) this.broken(`rule 8: Today says that ${app.appName} failed, and it did not`);
      // The card has the newest reason.
      const isNewest = !ready.slice(index + 1).some((later) => later.app.id === app.id && later.job.outcome !== 'not_needed');
      const state = this.scheduler.getAutoRefreshStates().find(({ installedAppId }) => installedAppId === app.id);
      if (job.error === DAMAGED && isNewest && !isSettled && state?.failureReason !== DAMAGED) this.broken(`rule 8: the card of ${app.appName} does not say what is wrong with it`);
    }
  }

  /** What Today asks of a person. */
  private today(job?: InstallJob, isSettled = false) {
    return projectDailyOperations({ accounts: [], devices: [], ipas: [], jobs: job ? [job] : [], installedApps: this.db.listInstalledApps(), settledJobIds: new Set(job && isSettled ? [job.id] : []), renewals: this.scheduler.getAutoRefreshStates(),
      scheduler: this.scheduler.getSnapshot(), readiness: { runtimeSetupComplete: true, appleAuthReady: true, helperIpaExists: true, helperPairingStored: true } }, new Date()).actions;
  }

  // ─── The play ───────────────────────────────────────────────────

  private async wait(ms: number): Promise<void> {
    await vi.advanceTimersByTimeAsync(ms);
    if (this.found) throw this.found;
    this.checkTold();
    this.checkCertificates();
  }

  /** Waits for something that itself waits for the moved clock. */
  private async through<T>(work: Promise<T>): Promise<T> {
    let isDone = false;
    const end = () => { isDone = true; };
    work.then(end, end);
    for (let turn = 0; !isDone; turn++) {
      if (turn > 10_000) this.broken('the play hangs');
      await vi.advanceTimersByTimeAsync(1);
    }
    if (this.found) throw this.found;
    return work;
  }

  private newSpell(): void {
    const ms = this.pick(20 * MINUTE, 3 * HOUR, DAY, 4 * DAY);
    this.spell = this.chance(0.3) ? { ...FINE, until: Date.now() + ms } : {
      until: Date.now() + ms,
      revoke: this.pick('done', 'refused', 'lost before', 'lost before', 'lost after', 'mixed'),
      submit: this.pick('done', 'done', 'done', 'refused', 'lost before', 'lost after'),
      list: this.pick('right', 'right', 'right', 'right', 'right', 'empty', 'lost', 'nameless'),
      profiles: this.pick('done', 'done', 'done', 'done', 'done', 'refused'),
      listsLateMs: this.pick(0, 0, MINUTE, 4 * MINUTE),
      isSilent: ms <= 3 * HOUR && this.chance(0.1),
      helperFails: this.pick(0, 0, 0, 0.05, 0.3),
    };
    this.apple.listsLateMs = this.spell.listsLateMs;
    const { until: _until, ...what } = this.spell;
    this.tell(`Apple for ${(ms / HOUR).toFixed(1)} hours: ${JSON.stringify(what)}`);
  }

  private async replace(): Promise<void> {
    this.tell('somebody presses Replace');
    const manager = () => new CertificateManager(this.db, this.apple.overNetwork(), logs);
    await this.through(this.inTry(null, () => manager().rotate(this.account.id, TEAM, certificatesInUse(this.db, this.account.id, TEAM))))
      .then(({ certificate }) => this.tell(`  replaced, now ${certificate.serialNumber}`), error => this.tell(`  not replaced: ${String(error.message).slice(0, 110)}`));
  }

  private async press(app: InstalledApp, renewEarly: boolean): Promise<void> {
    this.tell(`somebody renews ${app.appName}${renewEarly ? ' early' : ''}`);
    this.pressed.add(app.id);
    await this.through(this.scheduler.triggerRefresh(app.id, null, { renewEarly }).catch(() => {}));
    await this.wait(0);
  }

  /** Two people, or two devices, at the same time. */
  private async pressBoth(first: InstalledApp, second: InstalledApp): Promise<void> {
    this.tell(`somebody renews ${first.appName} and ${second.appName} together`);
    for (const app of [first, second]) this.pressed.add(app.id);
    await this.through(Promise.allSettled([first, second].map(app => this.scheduler.triggerRefresh(app.id, null, { renewEarly: true }))));
    await this.wait(0);
  }

  /** An app that was never installed before. What matters is only whether it could be signed. */
  private async installNew(): Promise<void> {
    const name = `New${++this.jobs}`;
    this.tell(`somebody installs ${name}`);
    const app = { id: name, appName: name, ipaId: null, accountId: this.account.id, deviceUdid: 'phone-1', bundleId: undefined, originalBundleId: `com.example.${name.toLowerCase()}`, expiresAt: new Date(0).toISOString(), certificateEndedAt: null } as unknown as InstalledApp;
    this.apple.appIds.splice(6);
    await this.through(this.inTry(app, () => this.renew(app, true), true).catch(() => {}));
  }

  private async restart(): Promise<void> {
    this.tell('SideLink starts again');
    await this.close();
    if (this.found) throw this.found;
    this.open();
    this.scheduler.start();
  }

  /** What still runs ends first. */
  private async close(): Promise<void> {
    this.scheduler.stop();
    while (this.runs.size > 0) {
      const running = [...this.runs];
      let isDone = false;
      void Promise.all(running.map(([, run]) => run)).then(() => { isDone = true; });
      while (!isDone) await vi.advanceTimersByTimeAsync(MINUTE);
      for (const [id] of running) this.runs.delete(id);
    }
    await vi.advanceTimersByTimeAsync(MINUTE);
    if (!this.found) this.checkTold();
    this.db.close();
  }

  private async begin(): Promise<void> {
    nextKey = 0;
    told.clear();
    vi.useFakeTimers();
    vi.setSystemTime(START);
    for (const end of ['', '-wal', '-shm']) fs.rmSync(path.join(folder, `play.sqlite${end}`), { force: true });
    this.open();
    const { db, apple } = this;
    this.account = db.getAppleAccount(db.upsertAppleAccount({ appleId: 'owner@example.com', teamId: TEAM, teamName: 'Personal', accountType: this.isFree ? 'free' : 'paid', status: 'active', passwordEncrypted: 'x', cookiesJson: '[]' }))!;
    // In some games there is a new certificate already, and the old one still cuts every profile short.
    const isReplaced = this.number % 11 === 10;
    apple.slots = this.pick(1, 2, 2);
    if (isReplaced) apple.slots = 2;
    apple.teams = [{ teamId: TEAM, name: 'Personal', type: 'Individual', status: 'active', memberships: [{ name: this.isFree ? 'Xcode Free Provisioning Program' : 'Apple Developer Program' }] }];
    apple.profileDays = this.isFree ? 7 : this.pick(20, 40);
    // The first one was made long ago. In half of the games it is close to its end, and so are the apps.
    const isLate = this.chance(0.5) || isReplaced;
    const left = isLate ? 1.6 + this.random() * 2 : 13 + this.random() * 6;
    apple.certificateDays = left;
    apple.profilesEndWithCertificate = this.chance(0.4) || isReplaced;
    apple.refusesEmptyProfiles = this.chance(0.5);
    this.listenIn();
    db.setSetting('scheduler_config', JSON.stringify({ enabled: this.chance(0.85), checkIntervalMs: this.pick(30 * MINUTE, 6 * HOUR, 6 * HOUR), refreshThresholdMs: 2 * DAY }));

    for (const [index, name] of ['Anna', 'Bert', 'Cleo'].entries()) {
      const originalBundleId = `com.example.${name.toLowerCase()}`;
      const deviceUdid = index === 2 ? 'phone-2' : 'phone-1';
      const { certificate, profile, effectiveBundleId } = await this.through(this.inTry(null, () => (
        this.provisioning.provision(apple.overNetwork(), this.account, deviceUdid, deviceUdid, originalBundleId, name, undefined, [], { bundleIdStrategy: 'randomized' }))));
      const [cert] = apple.certificates;
      if (index === 0) {
        this.tell(`${this.isFree ? 'free' : 'paid'}, ${apple.slots} places, ${cert.serialNumber} has ${left.toFixed(1)} days left, a profile ${apple.profilesEndWithCertificate ? 'ends with the first certificate' : 'has its own end'}`);
      }
      // The last one was signed some time before the others, so the certificate still carries it.
      const sooner = isLate && index === 2 ? (0.4 + this.random()) * DAY : 0;
      const expiresAt = new Date(Math.min(Date.parse(cert.expirationDate), Date.parse(profile.expiresAt)) - sooner).toISOString();
      const ipaId = `ipa-${name}`;
      const filePath = path.join(folder, 'a.ipa');
      fs.writeFileSync(filePath, 'an app');
      db.saveIpa({ id: ipaId, filename: 'a.ipa', originalName: 'a.ipa', filePath, fileSize: 1, bundleId: originalBundleId, bundleName: name, bundleVersion: '1', bundleShortVersion: '1', minOsVersion: null, iconData: null, entitlements: {}, warnings: [], extensions: [], uploadedAt: new Date().toISOString() });
      db.upsertInstalledApp({ ipaId, accountId: this.account.id, deviceUdid, status: 'active', bundleId: effectiveBundleId, originalBundleId, appName: name, appVersion: '1', certificateId: certificate.id, profileId: profile.id, signedIpaPath: '', installedAt: new Date().toISOString(), expiresAt,
        installRecipe: { version: 1, entitlementPolicy: 'profile-constrained-v1', accountId: this.account.id, teamId: TEAM, deviceUdid, originalBundleId, effectiveBundleId, displayName: name, bundleIdStrategy: 'randomized', includeExtensions: false, customDisplayName: null, extensions: [],
          artifact: { ipaId, sha256: 'a'.repeat(64), bundleVersion: '1', bundleShortVersion: '1' } } } as any);
    }
    // From here on it is an old one.
    db.prepare('UPDATE certificates SET created_at = ?').run(new Date(START - (365 - left) * DAY).toISOString());
    apple.certificateDays = this.pick(16, 30);
    if (isReplaced) {
      const { serialNumber } = await this.through(this.inTry(null, () => new CertificateManager(db, apple.overNetwork(), logs).ensureCertificate(this.account.id, TEAM)));
      this.tell(`there is a new one already, ${serialNumber}`);
    } else if (apple.slots === 2 && this.chance(0.5)) this.addTheirs();
    if (isLate) {
      this.spell = { ...FINE, until: START + 3 * DAY, revoke: this.pick('refused', 'lost before', 'mixed') };
      this.tell(`Apple for 72 hours: an end is ${this.spell.revoke}`);
    }
  }

  private addTheirs(): void {
    const serial = `AC${String(this.jobs + 1).padStart(4, '0')}`;
    this.apple.addCertificate(serial, 300);
    this.tell(`another tool makes ${serial}`);
  }

  private async step(): Promise<void> {
    const { apple } = this;
    if (Date.now() >= this.spell.until) this.newSpell();
    const what = this.random();
    const apps = this.db.listInstalledApps();
    if (what < 0.5) await this.wait(this.pick(2 * MINUTE, 6 * MINUTE, 20 * MINUTE, 2 * HOUR, 9 * HOUR, DAY));
    else if (what < 0.7) {
      const app = this.pick(...apps);
      // One that was just renewed cannot last longer yet.
      const isFresh = Date.now() - Date.parse(app.lastRefreshAt ?? app.installedAt) < HOUR;
      if (this.phones.has(app.deviceUdid)) await this.press(app, !isFresh && this.chance(0.5));
    } else if (what < 0.72) await this.pressBoth(apps[0], apps[2]);
    else if (what < 0.74) await this.installNew();
    else if (what < 0.79) await this.restart();
    else if (what < 0.83) {
      const phone = this.pick('phone-1', 'phone-2');
      if (!this.phones.delete(phone)) this.phones.add(phone);
      this.tell(`${phone} ${this.phones.has(phone) ? 'is back' : 'leaves'}`);
      this.scheduler.devicesChanged();
    // These two are rare, or no certificate would ever get old.
    } else if (what < 0.84) await this.replace();
    else if (what < 0.845 && this.own().some(cert => this.rowOf(cert.serialNumber))) {
      const { serialNumber } = this.pick(...this.own().filter(cert => this.rowOf(cert.serialNumber)));
      apple.certificates = apple.certificates.filter(cert => cert.serialNumber !== serialNumber);
      this.silent.delete(serialNumber);
      this.tell(`another tool ends ${serialNumber}`);
    } else if (what < 0.87 && apple.certificates.length < apple.slots && (this.isFree || this.own().length > 0)) this.addTheirs();
    else this.newSpell();
    await this.wait(0);
  }

  /** What a person does who reads Today. */
  private async goByToday(): Promise<void> {
    // Where it is only for who does not want to wait, it says so in other words.
    if (this.today().some(({ detail }) => detail.includes('On your computer, open Apple Account and replace the certificate'))) await this.replace();
  }

  /** 6. Nothing waits for ever once Apple answers again. */
  private async end(): Promise<void> {
    this.tell('from here on Apple answers everything');
    this.spell = FINE;
    this.faults = null;
    this.apple.listsLateMs = 0;
    this.phones = new Set(['phone-1', 'phone-2']);
    this.scheduler.updateConfig({ enabled: true });
    this.scheduler.devicesChanged();
    for (let hours = 0; hours < 72; hours += 6) {
      await this.wait(6 * HOUR);
      await this.goByToday();
    }
    const serialOf = (app: InstalledApp) => this.db.getCertificateById(app.certificateId!)?.serialNumber ?? '';
    const isAtApple = (app: InstalledApp) => this.apple.certificates.some(cert => cert.serialNumber === serialOf(app));
    // Nobody tells SideLink that another tool has ended its certificate. Whoever sees that an app does not open renews it.
    const dead = this.db.listInstalledApps().find(app => !isAtApple(app));
    if (dead) {
      await this.press(dead, true);
      await this.goByToday();
      await this.wait(DAY);
    }
    for (const app of this.db.listInstalledApps()) {
      const serial = serialOf(app);
      if (Date.parse(app.expiresAt) <= Date.now()) this.broken(`rule 6: ${app.appName} has expired and was not renewed`);
      if (!isAtApple(app)) this.broken(`rule 6: ${app.appName} is still signed with ${serial}, which is not at Apple`);
    }
    if (this.db.listCertificatesInDoubt().length > 0) this.broken('rule 6: a certificate is still in doubt');
    const ownNow = () => this.own().filter(cert => Date.parse(cert.expirationDate) > Date.now()).map(cert => cert.serialNumber);
    const old = ownNow();
    await this.replace();
    await this.wait(HOUR);
    if (ownNow().length !== 1 || old.includes(ownNow()[0])) this.broken(`rule 6: after Replace there are ${ownNow().join(', ') || 'none'}`);
    for (const app of this.db.listInstalledApps()) {
      if (this.db.getCertificateById(app.certificateId!)?.serialNumber !== ownNow()[0]) this.broken(`rule 6: ${app.appName} was not renewed after Replace`);
    }
  }

  async play(days = 35): Promise<void> {
    let stop = () => {};
    try {
      await this.begin();
      stop = onInstalledAppsChanged(() => this.scheduler.appsChanged());
      this.scheduler.start();
      while (Date.now() < START + days * DAY) await this.step();
      await this.end();
    } finally {
      stop();
      await this.close();
      vi.useRealTimers();
    }
    if (this.found) throw this.found;
  }
}

// Each of these has found a fault once. The newer ones are in words in certificate-play-in-words.test.ts. PLAY_SEEDS takes other numbers, and ranges.
const seeds = (process.env.PLAY_SEEDS ?? '2,3,4,8,12,13,24,27,29,38,76,98,148,160,199,289,1000,1011,1022,20014,20026,20247,30288,30486,40021,40224,40227,40337,50077,50447').split(',').flatMap(part => {
  const [first, last = first] = part.split('-').map(Number);
  return Array.from({ length: last - first + 1 }, (_, index) => first + index);
});
const minutes = Number(process.env.PLAY_MINUTES ?? 0);

describe('weeks with an Apple that is sometimes silent', () => {
  if (minutes) {
    it(`by hand, from seed ${seeds[0]}`, async () => {
      const until = performance.now() + minutes * 60_000;
      const broken = new Map<string, string[]>();
      let played = 0;
      for (const seed of seeds) {
        if (performance.now() >= until) break;
        played++;
        await new Game(seed).play().catch((error: Error) => {
          const rule = error.message.split('\n')[0].replace(/^Seed \d+, /, '').replace(/5E\w+|AC\d+|Anna|Bert|Cleo/g, '_');
          broken.set(rule, [...broken.get(rule) ?? [], error.message]);
        });
        await new Promise(resolve => setImmediate(resolve));
      }
      const found = [...broken].sort((left, right) => right[1].length - left[1].length);
      console.log(`${played} games, ${(performance.now() - until) / 1000 + minutes * 60 | 0} s\n${found.map(([rule, all]) => `${all.length} x ${rule}\n    seeds ${all.slice(0, 8).map(text => text.match(/^Seed (\d+)/)?.[1] ?? '?').join(' ')}`).join('\n')}`);
      if (process.env.PLAY_STORY) console.log(found.map(([, all]) => all.sort((left, right) => left.length - right.length)[0]).join('\n\n'));
      expect(found.map(([rule, all]) => `${all.length} x ${rule}`)).toEqual([]);
    }, minutes * 60_000 + 60_000);
  } else {
    it.each(seeds)('seed %i', async seed => {
      await new Game(seed).play();
      await new Promise(resolve => setImmediate(resolve));
    }, 30_000);
  }
});
