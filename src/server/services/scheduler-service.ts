// ─── Scheduler Service ───────────────────────────────────────────────
// Automatically refreshes (re-signs + re-installs) apps before they
// expire. For free accounts the 7-day certificate lifespan means apps
// need to be refreshed every ~6 days.
//
// The scheduler checks periodically (default: every 30 minutes), and also when
// an app enters its renewal window, a phone appears, a job ends or an owner
// signs in again. It renews one app per Apple account at a time, so a sign-in
// that needs the owner is tried only once.

import type { Database } from '../state/database';
import type { LogService } from '../services/log-service';
import type { DeviceService } from '../services/device-service';
import {
  awaitJobTerminal,
  bindInstallJobIdempotencyKey,
  findIdempotentInstallJob,
  findIdempotentOperationJob,
  startInstallPipelineWithDisposition,
  type InstallPipelineParams,
} from '../pipeline/pipeline';
import type { PipelineDeps } from '../pipeline/pipeline';
import type {
  AppleAccount,
  AutoRefreshState,
  Circumstances,
  InstallJob,
  InstalledApp,
  RefreshJobReceipt,
  RenewalWait,
  SchedulerConfig,
  SchedulerSnapshot,
} from '../../shared/types';
import { LOG_CODES, DEFAULTS } from '../../shared/constants';
import { asksToReplaceCertificate, isKeptByOldCertificate, NotFoundError, signInPauseEnd } from '../utils/errors';
import { askedToRenewEarly, IdempotencyConflictError } from '../utils/idempotency';
import { ClockWatch } from '../utils/clock-watch';
import { postJsonToPublicUrl } from '../utils/public-http';
import { isInstallJobTerminal } from '../../shared/job-lifecycle';
import { dueAt, hasToLastLonger, isRenewalDue, nextStepOf } from '../../shared/renewal-due';
import { certificateWait, LIST_IS_LATE_MS } from '../apple/certificate-manager';
import { renewalBlockedError, renewalBlockedMessage, resolveInstalledCommand } from './install-recipe';
import { endsWait, getPublicRefreshFailure, isAnsweredBy, isSettled, readCircumstances } from './settled-failure';
import { isReachable } from './reachable-phone';
import { readSchedulerConfig } from './scheduler-config';
import { JobAdmissionError } from '../pipeline/job-admission';

/** A renewal that failed. It is announced once and tried again, waiting longer each time. */
interface Retry {
  attempt: number;
  nextAtMs: number;
  error: string;
  /** The app waited for the time all apps share, and not for its own. */
  isForCertificate?: boolean;
}

interface RefreshError {
  message: string;
  at: string;
  /** Missing in what an older version saved. */
  when?: Circumstances;
}

/** Everything the owner asked for one app. Requests that come together share one renewal. */
interface Asked {
  /** One of them wants it before the app is due. */
  renewEarly: boolean;
  /** Their keys, and whether each one wanted it early. */
  keys: ReadonlyMap<string, boolean>;
  /** How often the app had been renewed when the first one came. */
  renewals: number;
}

/** What keeps SideLink from renewing an app by itself now. Without `waitsFor` there is nothing to do, or it is not its turn. */
interface Hold {
  waitsFor: RenewalWait | null;
  untilMs?: number;
}

const FIRST_RETRY_MS = DEFAULTS.schedulerInitialBackoffMinutes * 60_000;
const LONGEST_RETRY_MS = DEFAULTS.schedulerMaxBackoffMinutes * 60_000;

/** How long an app waits after it has failed so many times. The wait all apps share counts for itself. */
function waitAfter({ attempt, isForCertificate }: Pick<Retry, 'attempt' | 'isForCertificate'>): number {
  return isForCertificate ? 0 : Math.min(FIRST_RETRY_MS * 2 ** (attempt - 1), LONGEST_RETRY_MS);
}

/** From when on somebody can sign in to this account, when that is later than now. */
function pauseEndOf(account: Pick<AppleAccount, 'signInPausedUntil'> | null): number | undefined {
  return account?.signInPausedUntil ? Date.parse(account.signInPausedUntil) : undefined;
}

type SchedulerListener = (snapshot: SchedulerSnapshot) => void;

export class SchedulerService {
  private timer: NodeJS.Timeout | null = null;
  /** For what comes up before the next regular check. */
  private wakeTimer: NodeJS.Timeout | null = null;
  /** Set by a host that runs background work. Scripts and tests never set it. */
  private started = false;
  private config: Required<SchedulerConfig>;
  private refreshInProgress = new Map<string, Promise<InstallJob>>();
  private retries = new Map<string, Retry>();
  private clock = new ClockWatch();
  /** The last job of each app that is no news: it failed the way the one before did, or cost the app nothing. */
  private repeatedFailures = new Map<string, string>();
  private refreshErrors = new Map<string, RefreshError>();
  private lastCheckAt: string | null = null;
  private lastError: string | null = null;
  private listeners: SchedulerListener[] = [];
  /** Accounts whose renewals wait until the owner signs in. */
  private waitingAccounts = new Set<string>();
  /** Apps the owner asked for while the queue was full, in that order. */
  private waitingForPlace = new Map<string, Asked>();
  private knownPhones = new Set<string>();

  constructor(
    private pipelineDeps: PipelineDeps,
    private db: Database,
    private logs: LogService,
    private devices: DeviceService,
  ) {
    this.config = readSchedulerConfig(db);
    this.loadRefreshErrors();
    this.loadRetries();
  }

  // ─── Lifecycle ──────────────────────────────────────────────────

  /** Call once, when the host starts its background work. */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.reconcileTerminalRefreshOutcomes();
    // Who has to sign in is saved, and so are the waits that end with it.
    this.accountsChanged();
    this.applySetting();
  }

  stop(): void {
    this.started = false;
    this.waitingForPlace.clear();
    this.applySetting();
  }

  /** The saved setting alone decides whether checks run. */
  private applySetting(): void {
    const wasRunning = this.timer !== null;
    if (this.timer) clearInterval(this.timer);
    if (this.wakeTimer) clearTimeout(this.wakeTimer);
    this.timer = null;
    this.wakeTimer = null;

    if (this.started && this.config.enabled) {
      this.timer = setInterval(() => this.tick(), this.config.checkIntervalMs);
      this.logs.info(LOG_CODES.REFRESH_SCHEDULED, 'Automatic renewal is on', { intervalMs: this.config.checkIntervalMs });
      this.notifyListeners();
      this.tick();
    } else {
      if (wasRunning) this.logs.info(LOG_CODES.REFRESH_SCHEDULED, 'Automatic renewal is off');
      this.notifyListeners();
    }
  }

  /**
   * Get a snapshot of the scheduler state.
   */
  getSnapshot(): SchedulerSnapshot {
    return {
      enabled: this.config.enabled,
      running: this.timer !== null,
      checkIntervalMs: this.config.checkIntervalMs,
      refreshThresholdMs: this.config.refreshThresholdMs,
      lastCheckAt: this.lastCheckAt,
      lastError: this.lastError,
      pendingRefreshCount: this.refreshInProgress.size,
    };
  }

  /**
   * Update scheduler configuration.
   */
  updateConfig(updates: Partial<SchedulerConfig>): SchedulerSnapshot {
    const config = { ...this.config, ...updates };
    // Jobs read what is saved. With another setting here, one would find nothing to do and the next would start at once.
    this.db.setSetting('scheduler_config', JSON.stringify(config));
    this.config = config;
    if (this.started) this.applySetting();
    else this.notifyListeners();
    return this.getSnapshot();
  }

  /** A phone that just appeared may have an app that is due. */
  devicesChanged(): void {
    const phones = this.reachablePhones();
    const appeared = [...phones].some(udid => !this.knownPhones.has(udid));
    this.knownPhones = phones;
    if (appeared && this.timer) this.startDueRenewals();
  }

  /** Signing in again lets the renewals that waited for it start at once. A lock or an open code that ends is no sign-in, so this goes by what is saved. */
  accountsChanged(signedInId?: string): void {
    let signedIn = false;
    for (const account of this.db.listAppleAccounts()) {
      if (account.status !== 'active') {
        this.waitingAccounts.add(account.id);
      } else if (this.waitingAccounts.delete(account.id) || account.id === signedInId) {
        signedIn = true;
        for (const app of this.db.listInstalledApps()) if (app.accountId === account.id) this.forgetFailure(app.id);
      }
    }
    if (signedIn && this.timer) this.startDueRenewals();
  }

  /** An app can become due at once, when its certificate had to go. */
  appsChanged(): void {
    if (!this.timer) return;
    this.reportBlockedApps(Date.now());
    this.startDueRenewals();
  }

  onChange(listener: SchedulerListener): () => void {
    this.listeners.push(listener);
    return () => {
      this.listeners = this.listeners.filter((entry) => entry !== listener);
    };
  }

  /**
   * Get auto-refresh state for each installed app.
   */
  getAutoRefreshStates(): AutoRefreshState[] {
    const installed = this.db.listInstalledApps();
    const now = Date.now();
    const inProgress = this.db.appsInProgress();
    const holdOf = this.openDoor();

    return installed.map(app => {
      const expiresMs = new Date(app.expiresAt).getTime();
      const msUntilExpiry = expiresMs - now;
      const isExpired = msUntilExpiry <= 0;
      const isDue = app.status !== 'deactivated' && isRenewalDue(app, this.config.refreshThresholdMs, now);
      // One that needs its owner would only fail.
      const needsRefresh = isDue && !app.renewalRepairRequired;
      const refreshInProgress = this.refreshInProgress.has(app.id) || inProgress.has(app.id);
      const hold = holdOf(app);
      const waitsFor = hold?.waitsFor ?? null;
      const lastError = this.currentRefreshError(app);

      const state = {
        installedAppId: app.id,
        bundleId: app.bundleId,
        appName: app.appName,
        deviceUdid: app.deviceUdid,
        expiresAt: app.expiresAt,
        isExpired,
        isDue,
        needsRefresh,
        // The iPhone app needs a number here, also when nobody knows the end.
        msUntilExpiry: Math.max(0, msUntilExpiry) || 0,
        refreshInProgress,
        waitsFor,
        nextTryAt: hold?.untilMs === undefined ? null : new Date(hold.untilMs).toISOString(),
        lastRefreshAt: app.lastRefreshAt ?? null,
        lastError,
        failureReason: lastError && isAnsweredBy(waitsFor, lastError) ? null : lastError,
      };
      return { ...state, nextStep: nextStepOf(app, state) };
    });
  }

  /**
   * The one door for work that nobody pressed. SideLink's own checks, every retry and the phone in
   * the background ask here, and the pages show the same answer. It names what holds an app up, first
   * what only the owner can end, or gives null when its renewal may start now.
   */
  private openDoor(): (app: InstalledApp) => Hold | null {
    const now = Date.now();
    const phones = this.reachablePhones();
    // A review starts its task without the scheduler.
    const inProgress = this.db.appsInProgress();

    return app => {
      // In front of everything: this one needs its owner first, and its page says what helps. See `answerRenewal`.
      if (app.renewalRepairRequired) return { waitsFor: null };
      const isToRenew = app.status !== 'deactivated' && isRenewalDue(app, this.config.refreshThresholdMs, now);
      if (!isToRenew || this.refreshInProgress.has(app.id) || inProgress.has(app.id)) return { waitsFor: null };
      const account = this.accountOf(app);
      if (account?.status === 'locked') return { waitsFor: 'unlock' };
      if (account?.status !== 'active') return { waitsFor: 'sign-in', untilMs: pauseEndOf(account) };
      if (this.needsCertificate(app)) return { waitsFor: 'certificate' };
      if (!this.config.enabled) return { waitsFor: 'owner' };
      if (!phones.has(app.deviceUdid)) return { waitsFor: 'phone' };
      const wait = this.waitOver(app);
      if (wait && wait.atMs > now) return { waitsFor: wait.waitsFor, untilMs: wait.atMs };
      // One at a time for each account, so this one comes next.
      return this.isAccountBusy(app.accountId) ? { waitsFor: null } : null;
    };
  }

  /** Another try would only fail the same way. It goes by the failure and not by the wait, because a sign-in ends the wait and brings no certificate. */
  private needsCertificate(app: InstalledApp): boolean {
    const error = this.refreshErrors.get(app.id);
    return !!error && asksToReplaceCertificate(error.message) && !endsWait(this.db, { ...error, accountId: app.accountId }, app);
  }

  private isAccountBusy(accountId: string): boolean {
    return [...this.refreshInProgress.keys()].some(id => this.db.getInstalledApp(id)?.accountId === accountId);
  }

  /** As it is now. What is in the database does not know of a lock or an open code. */
  private accountOf({ accountId }: { accountId: string }) {
    return this.pipelineDeps.accounts.get(accountId);
  }

  /**
   * When SideLink tries this app again, and what for. An app that cannot last longer now
   * waits for the time all apps of the account share, also when it has not failed itself:
   * until then it could only fail. That takes the place of its own wait, but not of the
   * one before a sign-in: the later of the two counts.
   */
  private waitOver(app: InstalledApp): { waitsFor: NonNullable<ReturnType<typeof certificateWait>>['waitsFor'] | 'sign-in-pause'; atMs: number } | null {
    const retry = this.retryOf(app);
    const own = this.sharedWait(app) ?? (retry && !retry.isForCertificate ? { waitsFor: 'retry' as const, atMs: retry.nextAtMs } : null);
    const pauseEnd = this.signInPauseOf(app.accountId);
    return pauseEnd > (own?.atMs ?? 0) ? { waitsFor: 'sign-in-pause', atMs: pauseEnd } : own;
  }

  /**
   * The first app that ran into it waits for all of the account: they need the same sign-in. 0 when none did, or
   * when it is over. Only the gate knows until when, so nothing here keeps that.
   */
  private signInPauseOf(accountId: string): number {
    if (![...this.retries.values()].some(({ error }) => signInPauseEnd(error))) return 0;
    const ranIntoIt = this.db.listInstalledApps().some(app => app.accountId === accountId && signInPauseEnd(this.retryOf(app)?.error));
    return ranIntoIt ? pauseEndOf(this.accountOf({ accountId })) ?? 0 : 0;
  }

  private sharedWait(app: InstalledApp): ReturnType<typeof certificateWait> {
    const teamId = this.db.getAppleAccount(app.accountId)?.teamId;
    return teamId ? certificateWait(this.db, app.accountId, teamId, hasToLastLonger(app) ? app.expiresAt : undefined) : null;
  }

  /** The last failure, unless it has been dealt with since. */
  private currentRefreshError(app: InstalledApp): string | null {
    const error = this.refreshErrors.get(app.id);
    return !error || isSettled(this.db, { ...error, accountId: app.accountId }, app) ? null : error.message;
  }

  /**
   * An app that waits for its owner never gets a renewal job, so nothing would
   * report the missed renewal. Send the usual failure notice once instead.
   */
  private reportBlockedApps(nowMs: number): void {
    for (const app of this.db.listInstalledApps()) {
      if (app.status !== 'active' || !app.renewalRepairRequired) continue;
      if (!isRenewalDue(app, this.config.refreshThresholdMs, nowMs)) continue;
      const message = renewalBlockedMessage(app);
      if (this.currentRefreshError(app) === message) continue;
      this.saveRefreshError(app, message);
      this.announceFailure(app, message, null);
    }
  }

  /**
   * The owner asked for this one, so an earlier failure no longer holds it back.
   * An app that is not due is left alone unless the owner chose to renew it early.
   */
  async triggerRefresh(
    installedAppId: string,
    idempotencyKey?: string | null,
    options: { renewEarly?: boolean } = {},
  ): Promise<RefreshJobReceipt> {
    const renewEarly = Boolean(options.renewEarly);
    const earlier = idempotencyKey ? this.findEarlier(installedAppId, idempotencyKey, renewEarly) : null;
    if (earlier) return earlier;

    const app = this.db.getInstalledApp(installedAppId);
    if (!app) throw new NotFoundError('app');
    this.forgetFailure(app.id);
    const receipt = await this.refreshApp(app, this.addToWaiting(app, idempotencyKey, renewEarly));
    this.waitingForPlace.delete(app.id);
    return receipt;
  }

  /**
   * A phone asks for this one in the background. Nobody pressed, so it gets the same answer as
   * SideLink's own checks: a task, one that already runs, or what the app waits for now.
   */
  async renewByItself(installedAppId: string, idempotencyKey?: string | null): Promise<RefreshJobReceipt | { disposition: 'waiting'; state: AutoRefreshState }> {
    const earlier = idempotencyKey ? this.findEarlier(installedAppId, idempotencyKey, false) : null;
    if (earlier) return earlier;

    const app = this.db.getInstalledApp(installedAppId);
    if (!app) throw new NotFoundError('app');
    if (this.refreshInProgress.has(app.id) || this.openDoor()(app) === null) {
      const keys = new Map(idempotencyKey ? [[idempotencyKey, false] as const] : []);
      try {
        return await this.refreshApp(app, { renewEarly: false, keys, isByItself: true });
      } catch (error) {
        // Without room it starts when a job ends, as every other one does.
        if (!(error instanceof JobAdmissionError)) throw error;
      }
    }
    return { disposition: 'waiting', state: this.getAutoRefreshStates().find(state => state.installedAppId === app.id)! };
  }

  /** What became of the same request, when it was sent before. */
  private findEarlier(installedAppId: string, idempotencyKey: string, renewEarly: boolean): RefreshJobReceipt | null {
    const replayed = findIdempotentOperationJob(this.db, idempotencyKey, 'refresh', installedAppId);
    if (replayed) {
      if (askedToRenewEarly(this.db, idempotencyKey) !== renewEarly) throw new IdempotencyConflictError();
      return { disposition: isInstallJobTerminal(replayed.status) ? 'accepted' : 'already_running', job: replayed };
    }
    for (const [id, { keys }] of this.waitingForPlace) {
      if (keys.has(idempotencyKey) && (id !== installedAppId || keys.get(idempotencyKey) !== renewEarly)) throw new IdempotencyConflictError();
    }
    return null;
  }

  /**
   * Renews an app the owner asked for, or keeps it for the next free place.
   * A full queue is not a failure.
   */
  async triggerRefreshOrWait(
    installedAppId: string,
    idempotencyKey?: string | null,
    options: { renewEarly?: boolean } = {},
  ): Promise<RefreshJobReceipt | 'waiting'> {
    try {
      return await this.triggerRefresh(installedAppId, idempotencyKey, options);
    } catch (error) {
      const app = this.db.getInstalledApp(installedAppId);
      if (!app || !(error instanceof JobAdmissionError)) throw error;
      this.waitingForPlace.set(app.id, this.addToWaiting(app, idempotencyKey, Boolean(options.renewEarly)));
      return 'waiting';
    }
  }

  /** This request together with those that already wait for the same app. */
  private addToWaiting(app: InstalledApp, idempotencyKey: string | null | undefined, renewEarly: boolean): Asked {
    const waiting = this.waitingForPlace.get(app.id);
    return {
      renewEarly: renewEarly || Boolean(waiting?.renewEarly),
      keys: new Map([...waiting?.keys ?? [], ...idempotencyKey ? [[idempotencyKey, renewEarly] as const] : []]),
      renewals: waiting?.renewals ?? app.refreshCount ?? 0,
    };
  }

  // ─── Tick Logic ─────────────────────────────────────────────────

  private tick(): void {
    try {
      this.lastCheckAt = new Date().toISOString();
      this.lastError = null;
      this.notifyListeners();
      this.reportBlockedApps(Date.now());
      this.checkCertificates();
      this.lookForCertificates();
      this.startDueRenewals();
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      this.logs.error(LOG_CODES.REFRESH_SCHEDULED, `Looking for due apps failed: ${this.lastError}`);
      this.notifyListeners();
    }
  }

  /**
   * Apple was asked to end a certificate and gave no clear answer. The apps signed
   * with it may have stopped, so SideLink looks again. What is gone makes them due.
   */
  private checkCertificates(): void {
    for (const { accountId, teamId, askedToEndAt } of this.db.listCertificatesInDoubt()) {
      const account = this.accountOf({ accountId });
      // Another team's list says nothing about it.
      if (Date.now() - Date.parse(askedToEndAt) < LIST_IS_LATE_MS || account?.status !== 'active' || account.teamId !== teamId) continue;
      void this.checkCertificatesOf(accountId, teamId, 'withDevClient');
    }
  }

  /**
   * Somebody is asked to replace a certificate that Apple did not show, whether an app is due or not. Its
   * list can have been late, so SideLink reads it again. That changes nothing at Apple and never signs in, so it sends no code.
   */
  private lookForCertificates(): void {
    const asking = new Set(this.db.listInstalledApps().filter(app => app.status === 'active' && this.needsCertificate(app)).map(app => app.accountId));
    for (const accountId of asking) {
      const { teamId, status } = this.accountOf({ accountId }) ?? {};
      if (teamId && status === 'active') void this.checkCertificatesOf(accountId, teamId, 'withSavedSession').then(() => { if (this.timer) this.startDueRenewals(); });
    }
  }

  private async checkCertificatesOf(accountId: string, teamId: string, ask: 'withDevClient' | 'withSavedSession'): Promise<void> {
    const { accounts, provisioning } = this.pipelineDeps;
    await accounts[ask](accountId, client => provisioning.checkCertificates(client, accountId, teamId)).catch(error => {
      this.logs.warn(LOG_CODES.REFRESH_SCHEDULED, `Could not check a signing certificate at Apple yet: ${String(error)}`, { accountId });
    });
  }

  private reachablePhones(): Set<string> {
    return new Set(this.devices.list().filter(isReachable).map(phone => phone.udid));
  }

  /**
   * Starts what can start now: one app per Apple account, first those whose
   * certificate has ended, then the most urgent. The rest follow when that one
   * ends. A sign-in that needs the owner is therefore tried once, and the queue
   * never fills up. A phone without room does not hold up the others.
   */
  private startDueRenewals(fullPhones: ReadonlySet<string> = new Set()): void {
    this.planWake();
    // Whatever is out of reach now gets its turn when it appears.
    this.knownPhones = this.reachablePhones();
    const holdOf = this.openDoor();
    const due = this.db.listInstalledApps()
      .filter(app => holdOf(app) === null && !fullPhones.has(app.deviceUdid))
      .sort((left, right) => Number(!left.certificateEndedAt) - Number(!right.certificateEndedAt)
        || Date.parse(left.expiresAt) - Date.parse(right.expiresAt));

    for (const app of due) {
      // The one before it may have the same account.
      if (holdOf(app) !== null) continue;
      this.refreshApp(app, { renewEarly: false, keys: new Map(), isByItself: true }).catch(error => {
        if (error instanceof JobAdmissionError) {
          // Not a try. It starts when a job ends, and until then another phone may have room.
          if (error.scope === 'device' && this.timer) this.startDueRenewals(new Set([...fullPhones, app.deviceUdid]));
          return;
        }
        this.logs.error(LOG_CODES.REFRESH_FAILED, `The renewal failed: ${app.appName}`, {
          installedAppId: app.id, error: String(error),
        });
        if (this.timer) this.startDueRenewals();
      });
    }
  }

  /**
   * Whatever interval and window are saved, an app is looked at when it is due,
   * and a failed one when its wait is over.
   */
  private planWake(): void {
    if (this.wakeTimer) clearTimeout(this.wakeTimer);
    this.wakeTimer = null;
    if (!this.timer) return;
    const now = Date.now();
    const times = [
      ...this.db.listInstalledApps().filter(app => app.status === 'active')
        .map(app => Math.max(dueAt(app, this.config.refreshThresholdMs), this.waitOver(app)?.atMs ?? 0)),
      ...this.db.listCertificatesInDoubt().map(({ askedToEndAt }) => Date.parse(askedToEndAt) + LIST_IS_LATE_MS),
    ];
    const next = Math.min(...times.filter(at => at > now));
    // Later than that, a regular check comes first and plans again.
    if (next - now < this.config.checkIntervalMs) this.wakeTimer = setTimeout(() => this.tick(), next - now + 1_000);
  }

  /** A job has ended, so apps that wait for a place may have one now. */
  placeFreed(): void {
    void this.startWaiting().catch(error => {
      this.logs.error(LOG_CODES.REFRESH_FAILED, `Could not start waiting renewals: ${String(error)}`);
    });
  }

  private async startWaiting(): Promise<void> {
    const fullPhones = new Set<string>();
    for (const [id, { renewals }] of [...this.waitingForPlace]) {
      const app = this.db.getInstalledApp(id);
      if (app && fullPhones.has(app.deviceUdid)) continue;
      try {
        // Renewed since then, so there is nothing left to do.
        if (app && (app.refreshCount ?? 0) === renewals) await this.triggerRefresh(id);
      } catch (error) {
        if (error instanceof JobAdmissionError) {
          if (error.scope === 'global') break;
          fullPhones.add(app!.deviceUdid);
          continue;
        }
        // Other failures are recorded.
      }
      this.waitingForPlace.delete(id);
    }
    if (this.timer) this.startDueRenewals();
  }

  // ─── Webhook ───────────────────────────────────────────────────

  /**
   * POST an event payload to the user-configured webhook.
   *
   * Defence-in-depth SSRF guard: even though the PUT /system/webhook
   * route validates the URL at write time, we re-validate at call time.
   * A DB write that bypasses the route (migrations, manual SQL, etc.)
   * cannot cause us to fetch an internal / loopback / RFC1918 host.
   */
  private async fireWebhook(event: string, data: Record<string, unknown>): Promise<void> {
    const raw = this.db.getSetting('webhook_url');
    if (!raw) return;

    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      this.logs.warn(
        LOG_CODES.REFRESH_SCHEDULED,
        'The saved webhook address is not a web address, so SideLink does not use it',
      );
      return;
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return;
    }
    if (parsed.username || parsed.password) {
      return;
    }
    try {
      await postJsonToPublicUrl(parsed.href, {
        event,
        data,
        timestamp: new Date().toISOString(),
      });
    } catch {
      this.logs.warn(LOG_CODES.REFRESH_SCHEDULED, 'Sending to the webhook did not work');
    }
  }

  // ─── Refresh Logic ─────────────────────────────────────────────

  /** `isByItself` when nobody pressed for it. Only what came through the door may say that. */
  private async refreshApp(app: InstalledApp, asked: Pick<Asked, 'renewEarly' | 'keys'> & { isByItself?: boolean }): Promise<RefreshJobReceipt> {
    if (!app.ipaId) throw renewalBlockedError(app);
    const { renewEarly } = asked;
    const keys = [...asked.keys];
    // The job is made with a key that asked for just this. The others are added to it.
    const idempotencyKey = keys.find(([, early]) => early === renewEarly)?.[0];
    const params: InstallPipelineParams = resolveInstalledCommand(this.db, {
      accountId: app.accountId,
      ipaId: app.ipaId,
      deviceUdid: app.deviceUdid,
      operation: 'refresh',
      installedAppId: app.id,
      ...(idempotencyKey ? { idempotencyKey } : {}),
      ...(renewEarly ? { renewEarly } : {}),
      ...(asked.isByItself ? { isByItself: true } : {}),
    });
    const addKeys = (job: InstallJob, added: typeof keys) => {
      for (const [key, early] of added) bindInstallJobIdempotencyKey(this.db, job, { ...params, idempotencyKey: key, renewEarly: early }, key);
    };

    if (idempotencyKey) {
      const replayed = findIdempotentInstallJob(this.db, params, idempotencyKey);
      if (replayed) {
        return {
          disposition: isInstallJobTerminal(replayed.status) ? 'accepted' : 'already_running',
          job: replayed,
        };
      }
    }

    const activeEnqueue = this.refreshInProgress.get(app.id);
    if (activeEnqueue) {
      const activeJob = await activeEnqueue;
      // That one would find nothing to do, so the early one comes after it.
      if (renewEarly && !activeJob.renewEarly && !isRenewalDue(app, this.config.refreshThresholdMs)) throw new JobAdmissionError('device');
      addKeys(activeJob, keys);
      return { disposition: 'already_running', job: activeJob };
    }

    const start = startInstallPipelineWithDisposition(this.pipelineDeps, params);
    const enqueue = start.then((result) => result.job);
    // The caller gets the error from `start`. This copy may have no reader.
    enqueue.catch(() => {});
    this.refreshInProgress.set(app.id, enqueue);
    this.notifyListeners();
    const isOver = () => {
      if (this.refreshInProgress.get(app.id) === enqueue) this.refreshInProgress.delete(app.id);
      this.notifyListeners();
    };

    try {
      const result = await start;
      const job = result.job;
      if (result.disposition === 'replayed') {
        isOver();
        return {
          disposition: isInstallJobTerminal(job.status) ? 'accepted' : 'already_running',
          job,
        };
      }

      this.logs.info(LOG_CODES.REFRESH_SCHEDULED, `Renewing ${app.appName}`, {
        installedAppId: app.id, bundleId: app.bundleId, deviceUdid: app.deviceUdid,
      });
      void this.observeRefreshOutcome(app, job.id, enqueue);
      addKeys(job, keys.filter(([key]) => key !== idempotencyKey));
      return { disposition: 'accepted', job };
    } catch (err) {
      isOver();
      if (!(err instanceof IdempotencyConflictError) && !(err instanceof JobAdmissionError)) {
        this.recordRefreshFailure(app, err instanceof Error ? err.message : String(err), null);
      }
      throw err;
    }
  }

  private async observeRefreshOutcome(
    app: InstalledApp,
    jobId: string,
    enqueue: Promise<InstallJob>,
  ): Promise<void> {
    try {
      const terminalJob = await awaitJobTerminal(this.db, jobId);
      this.reconcileRefreshOutcome(app, terminalJob);
    } catch (err) {
      this.recordRefreshFailure(
        app,
        err instanceof Error ? err.message : String(err),
        jobId,
      );
    } finally {
      if (this.refreshInProgress.get(app.id) === enqueue) {
        this.refreshInProgress.delete(app.id);
      }
      this.notifyListeners();
      if (this.waitingForPlace.has(app.id)) this.placeFreed();
      if (this.timer) this.startDueRenewals();
    }
  }

  private reconcileTerminalRefreshOutcomes(): void {
    for (const job of this.db.listUnreconciledRefreshJobs()) {
      const app = job.installedAppId ? this.db.getInstalledApp(job.installedAppId) : null;
      if (!app) {
        this.logs.warn(
          LOG_CODES.REFRESH_FAILED,
          `The app of renewal ${job.id} is no longer in Apps`,
          { jobId: job.id, installedAppId: job.installedAppId },
        );
        this.noteReconciled(job.id);
        continue;
      }
      this.reconcileRefreshOutcome(app, job);
    }
  }

  private reconcileRefreshOutcome(app: InstalledApp, job: InstallJob): void {
    // Nothing was tried, so why the last real try failed still counts.
    if (job.status === 'completed' && job.outcome === 'not_needed') {
      this.noteReconciled(job.id);
      return;
    }
    if (job.status === 'completed') {
      this.refreshErrors.delete(app.id);
      this.persistRefreshErrors();
      this.forgetFailure(app.id);
      void this.fireWebhook('refresh.success', {
        appName: app.appName,
        bundleId: app.bundleId,
        jobId: job.id,
      });
    } else {
      this.recordRefreshFailure(
        app,
        job.error ?? 'The renewal failed',
        job.id,
      );
    }
    this.noteReconciled(job.id);
  }

  /** When the disk does not take it, the next start goes through this job once more. That is no failure of the renewal. */
  private noteReconciled(jobId: string): void {
    try {
      this.db.markJobOutcomeReconciled(jobId, new Date().toISOString());
    } catch (error) {
      console.warn('[scheduler-service] Could not note that a renewal has been dealt with:', error);
    }
  }

  private recordRefreshFailure(app: InstalledApp, message: string, jobId: string | null): void {
    const wait = this.sharedWait(this.db.getInstalledApp(app.id) ?? app);
    const isQuiet = isKeptByOldCertificate(message);
    // The app says already when all of them go on, and that wait counts for itself.
    if (isQuiet && wait) {
      if (jobId) this.repeatedFailures.set(app.id, jobId);
      return;
    }
    const before = this.retryOf(app);
    const isForCertificate = wait !== null;
    // The wait before a sign-in counts for itself too, and only the gate knows until when.
    const hasOwnWait = !isForCertificate && !signInPauseEnd(message);
    const attempt = (before?.attempt ?? 0) + (hasOwnWait ? 1 : 0);
    this.saveRefreshError(app, message);
    this.retries.set(app.id, { attempt, nextAtMs: Date.now() + (hasOwnWait ? waitAfter({ attempt, isForCertificate }) : 0), error: message, isForCertificate });
    this.persistRetries();

    // The same app with the same error is news only once. The time in it makes no other one.
    if (isQuiet || before?.error === message || (signInPauseEnd(before?.error) && signInPauseEnd(message))) {
      if (jobId) this.repeatedFailures.set(app.id, jobId);
      return;
    }
    this.announceFailure(app, message, jobId);
  }

  private saveRefreshError(app: InstalledApp, message: string): void {
    this.refreshErrors.set(app.id, { message, at: new Date().toISOString(), when: readCircumstances(this.db, app.accountId, this.db.getInstalledApp(app.id) ?? app) });
    this.persistRefreshErrors();
  }

  /** The desktop app shows no second notice for it. */
  isRepeatedFailure(job: Pick<InstallJob, 'id' | 'installedAppId'>): boolean {
    return job.installedAppId !== null && this.repeatedFailures.get(job.installedAppId) === job.id;
  }

  /** The last failed try, unless something has changed for this app since. */
  private retryOf(app: InstalledApp): Retry | null {
    this.clock.follow((byMs, nowMs) => {
      for (const [id, retry] of this.retries) this.retries.set(id, { ...retry, nextAtMs: Math.min(retry.nextAtMs + byMs, nowMs + waitAfter(retry)) });
      this.persistRetries();
    });
    const error = this.refreshErrors.get(app.id);
    return !error || endsWait(this.db, { ...error, accountId: app.accountId }, app) ? null : this.retries.get(app.id) ?? null;
  }

  private forgetFailure(installedAppId: string): void {
    if (this.retries.delete(installedAppId)) this.persistRetries();
  }

  private announceFailure(app: InstalledApp, message: string, jobId: string | null): void {
    if (/2fa|two.?factor|verification code|no code was entered|wants a code|session.*expired|auth.*required/i.test(message)) {
      this.logs.warn(
        LOG_CODES.REFRESH_FAILED,
        `${app.appName} was not renewed, because Apple wants a code or a new sign-in. Sign in on the page Apple Account.`,
        { installedAppId: app.id, bundleId: app.bundleId, jobId },
      );
    }

    const publicFailure = getPublicRefreshFailure(message);
    void this.fireWebhook('refresh.failed', {
      appName: app.appName,
      bundleId: app.bundleId,
      error: publicFailure.message,
      errorCode: publicFailure.code,
      jobId,
    });
  }

  // ─── Saved State ────────────────────────────────────────────────

  private persistRefreshErrors(): void {
    this.persist('scheduler_refresh_errors', this.refreshErrors);
  }

  /** What is in memory counts also when the disk takes nothing. Without that, a failed app would start again at once. */
  private persist(key: string, entries: Map<string, unknown>): void {
    try {
      this.db.setSetting(key, JSON.stringify(Object.fromEntries(entries)));
    } catch (error) {
      console.warn('[scheduler-service] Could not save why a renewal failed:', error);
    }
  }

  private loadRefreshErrors(): void {
    const raw = this.db.getSetting('scheduler_refresh_errors');
    if (!raw) return;
    try {
      const obj = JSON.parse(raw) as Record<string, RefreshError>;
      for (const [key, value] of Object.entries(obj)) {
        this.refreshErrors.set(key, value);
      }
    } catch {
      // Ignore corrupt data
    }
  }

  private persistRetries(): void {
    this.persist('scheduler_retries', this.retries);
  }

  /** Kept over a restart, so that one is not a way around the wait. */
  private loadRetries(): void {
    try {
      const saved = JSON.parse(this.db.getSetting('scheduler_retries') ?? '{}') as Record<string, Retry>;
      for (const [id, retry] of Object.entries(saved)) {
        if (typeof retry?.attempt !== 'number' || typeof retry.nextAtMs !== 'number' || typeof retry.error !== 'string') continue;
        // Noted while the clock was ahead, the wait begins now.
        this.retries.set(id, { ...retry, nextAtMs: Math.min(retry.nextAtMs, Date.now() + waitAfter(retry)) });
      }
    } catch {
      // Unreadable entries count as missing.
    }
  }

  private notifyListeners(): void {
    const snapshot = this.getSnapshot();
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch (err) {
        console.warn('[scheduler-service] Listener error:', err);
      }
    }
  }
}
