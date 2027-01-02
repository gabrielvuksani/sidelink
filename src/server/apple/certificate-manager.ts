// ─── Certificate Manager ────────────────────────────────────────────
// Generates RSA keypairs, creates CSRs, submits to Apple, and manages
// the lifecycle of development certificates.
//
// Apple decides how many certificates an account may have. SideLink asks for
// one first, and gives up others only when Apple says there is no room.
//
// Every change is sent once. An answer that is missing or late is never taken as
// a yes, and never as "it did not happen": Apple's list tells, or SideLink stops.
// Every such stop has an end, and its message names it: time, Apple's answer, or
// the person who presses Replace.

import crypto from 'node:crypto';
import forge from 'node-forge';
import { v4 as uuid } from 'uuid';
import { isCertificateOver } from '../../shared/certificate';
import { formatDate } from '../../shared/format-day';
import type { CertificateRecord } from '../../shared/types';
import type { AppleDeveloperServicesClient, AppleCertificate } from './developer-services';
import type { CertificateTries, Database, SavedCertificateRequest } from '../state/database';
import type { LogService } from '../services/log-service';
import { appSignedWith, inLine, type AppleUse } from './apple-line';
import type { Press } from './press';
import { notifyInstalledAppsChanged } from '../services/installed-app-events';
import { certificateEnd } from '../utils/certificate';
import { AppError, CertificateNotYetError, CertificatePausedError, ProvisioningError, didAppleRefuse, isAppleRefusal, isExpiredDeveloperSessionError, isJobStopped, putBack, saveFirst, wasNeverAsked } from '../utils/errors';
import { accountTypeOf } from './team-type';

const SLOTS_FULL = 'CERT_SLOTS_FULL';
/** Apple said yes and its list does not show the certificate yet. */
const NOT_LISTED = 'CERT_NOT_LISTED';
/** Nobody knows whether Apple got the request. */
const NO_ANSWER = 'CERT_NO_ANSWER';
/** Nobody knows whether a certificate is still at Apple. */
const NOT_CHECKED = 'CERT_NOT_CHECKED';

const MINUTE_MS = 60 * 1000;
/** Apple's list can be a little late. What it does not show counts only after this. */
export const LIST_IS_LATE_MS = 5 * MINUTE_MS;
/**
 * What Apple said yes to is never sent again, SideLink only looks for it. After
 * a day it is gone for good, for example because another tool ended it at once.
 */
const GIVE_UP_LOOKING_AFTER_MS = 24 * 60 * MINUTE_MS;

// Module-level inflight map so concurrent pipeline jobs for the same Apple
// account+team coalesce onto a single CSR submission. Without this, two jobs
// that race the `provision` step both call `submitCSR` and Apple rejects the
// second with `(code: 7460) You already have a current iOS Development
// certificate or a pending certificate request`. CertificateManager is
// instantiated per-call (unlike DeviceRegistrar/AppIdManager which live on
// ProvisioningService), so instance-level state would not coalesce — module
// scope is the right grain. Mirrors the inflightRefresh/inflightReauth/
// inflight2FA pattern in apple-account-service.ts.
const inflightEnsureCert = new Map<string, Promise<CertificateRecord>>();

/**
 * Generate an RSA 2048-bit keypair and a Certificate Signing Request.
 * Returns PEM-encoded private key and CSR (base64 DER).
 */
export function generateCSR(commonName: string = 'SideLink'): {
  privateKeyPem: string;
  csrBase64: string;
} {
  // Generate RSA keypair
  const keys = forge.pki.rsa.generateKeyPair(2048);

  // Create CSR
  const csr = forge.pki.createCertificationRequest();
  csr.publicKey = keys.publicKey;
  csr.setSubject([
    { name: 'commonName', value: commonName },
    { name: 'countryName', value: 'US' },
  ]);
  csr.sign(keys.privateKey, forge.md.sha256.create());

  // Export
  const privateKeyPem = forge.pki.privateKeyToPem(keys.privateKey);
  const csrDer = forge.asn1.toDer(forge.pki.certificationRequestToAsn1(csr));
  const csrBase64 = forge.util.encode64(csrDer.getBytes());

  return { privateKeyPem, csrBase64 };
}

/**
 * Convert Apple's DER certificate (base64) to PEM format.
 */
export function derToPem(base64Der: string): string {
  const derBytes = forge.util.decode64(base64Der);
  const cert = forge.pki.certificateFromAsn1(forge.asn1.fromDer(derBytes));
  return forge.pki.certificateToPem(cert);
}

const DAY_MS = 24 * 60 * 60 * 1000;
const REPLACE_BEFORE_END_MS = 14 * DAY_MS;

/**
 * An app stops with the certificate it was signed with, so SideLink asks for the
 * next one in time. A certificate that lasts less than a month is used for half
 * of its time first, or every job would ask for another.
 */
function isAboutToEnd(cert: Pick<CertificateRecord, 'createdAt' | 'expiresAt'>): boolean {
  const end = Date.parse(cert.expiresAt);
  return end - Date.now() < Math.min(REPLACE_BEFORE_END_MS, (end - Date.parse(cert.createdAt)) / 2);
}

/** Whether an app signed with it can last longer than it does now. */
function outlasts(cert: Pick<CertificateRecord, 'expiresAt'>, end: string | undefined): boolean {
  return end === undefined || Date.parse(cert.expiresAt) > Date.parse(end);
}

/** After the first try for an app that cannot do without a new certificate, after the second, and so on. */
const WAITS_MS = [30, 60, 120, 240, 480].map(minutes => minutes * MINUTE_MS);

/**
 * The tries that still count. A day later SideLink starts from the beginning. So it does
 * when the certificate has reached its date since, or counts as ended without proof.
 * Should Apple show it after all, the earlier tries count again.
 */
function countingTries(db: Database, accountId: string, teamId: string): CertificateTries | null {
  const tries = db.getCertificateTries(accountId, teamId);
  if (!tries || msSince(tries.lastAt) >= DAY_MS) return null;
  if (db.getCertificateInUse(accountId, teamId)) return tries;
  const isOverSince = db.listCertificateOwnership(accountId).filter(own => own.teamId === teamId && !own.endedAtApple)
    .some(own => Date.parse(own.assumedEndedAt ?? own.revokedAt ?? own.expiresAt) > Date.parse(tries.lastAt));
  return isOverSince ? null : tries;
}

/** When the wait after these tries is over. Null when it is over already. */
function waitEnd(tries: CertificateTries | null): number | null {
  if (!tries) return null;
  const waitMs = WAITS_MS[Math.min(tries.count, WAITS_MS.length) - 1];
  return msSince(tries.lastAt) < waitMs ? Date.parse(tries.lastAt) + waitMs : null;
}

/** The count after one more try. One before its time is new, but does not make the next wait longer. */
function oneMore(tries: CertificateTries | null): CertificateTries {
  const count = tries ? tries.count + (waitEnd(tries) === null ? 1 : 0) : 1;
  return { lastAt: new Date().toISOString(), count, profilesEndAt: tries?.profilesEndAt ?? null };
}

/**
 * One time for all apps of an account: when SideLink tries again to get what this app
 * cannot do without, and what that is. `mustOutlast` is how long the app lasts now. Null
 * when it has nothing to wait for: it would last longer already, or the time has come.
 */
export function certificateWait(db: Database, accountId: string, teamId: string, mustOutlast?: string): { waitsFor: 'certificate-retry' | 'old-certificate' | 'apple-answer' | 'retry'; atMs: number } | null {
  const tries = countingTries(db, accountId, teamId);
  const atMs = waitEnd(tries);
  if (atMs === null) return null;
  const inUse = db.getCertificateInUse(accountId, teamId);
  if (inUse && outlasts(inUse, mustOutlast)) {
    // It would do, but SideLink has just asked Apple to end it, and nobody knows yet whether it did.
    if (inUse.askedToEndAt && !isLongAgo(inUse.askedToEndAt)) return { waitsFor: 'apple-answer', atMs: Date.parse(inUse.askedToEndAt) + LIST_IS_LATE_MS };
    // The certificate would do, but every profile ends sooner. That is over at the latest when it ends.
    const profilesEndMs = Date.parse(tries!.profilesEndAt ?? '');
    return profilesEndMs > Date.now() && mustOutlast !== undefined && Date.parse(mustOutlast) >= profilesEndMs
      ? { waitsFor: 'old-certificate', atMs: Math.min(atMs, profilesEndMs) } : null;
  }
  // Once Apple has said yes to a new one SideLink only looks for it, and looking changes nothing at Apple.
  if ((inUse && !isAboutToEnd(inUse)) || db.isCertificateRequestAccepted(accountId, teamId)) return null;
  return { waitsFor: inUse ? 'certificate-retry' : 'retry', atMs };
}

function hasEnded(expiresAt: string): boolean {
  return Date.parse(expiresAt) <= Date.now();
}

type SavedCertificate = { portalCertificateId: string; serialNumber: string };

/** Apple can leave a field out, and it writes serial numbers with or without zeros in front. Null when nothing can be compared. */
function isSameCertificate(cert: Pick<AppleCertificate, 'certificateId' | 'serialNumber'>, saved: SavedCertificate): boolean | null {
  const plain = (serial: string) => serial.toUpperCase().replace(/^0+/, '');
  if (cert.certificateId && cert.certificateId === saved.portalCertificateId) return true;
  if (plain(cert.serialNumber) && plain(saved.serialNumber)) return plain(cert.serialNumber) === plain(saved.serialNumber);
  return cert.certificateId && saved.portalCertificateId ? false : null;
}

/** Enough to ask Apple to end it, also when the list does not show it. */
type CertificateToEnd = Pick<AppleCertificate, 'certificateId' | 'serialNumber' | 'expirationDate'> & Partial<Pick<AppleCertificate, 'name' | 'machineName'>>;

/** As SideLink saved it, for when the list does not show it. */
function savedOne(own: SavedCertificate & { expiresAt: string }): CertificateToEnd {
  return { certificateId: own.portalCertificateId, serialNumber: own.serialNumber, expirationDate: own.expiresAt };
}

function nameOf(cert: CertificateToEnd, isOwn = false): string {
  const name = cert.name || cert.machineName;
  return name ? `the certificate "${name}"` : isOwn ? 'SideLink’s signing certificate' : 'a certificate without a name';
}

type Standing = 'there' | 'gone' | 'unknown';
/** What became of the older certificate that makes Apple's profiles short. */
type OlderOne = 'there' | 'gone' | 'none';

/**
 * What the list alone says to "is it still at Apple?". An empty list proves
 * nothing about a certificate that should be there, and neither does one with an
 * entry that could be this one.
 */
function standingOf(saved: SavedCertificate, listed: AppleCertificate[]): Standing {
  const matches = listed.map(cert => isSameCertificate(cert, saved));
  if (matches.includes(true)) return 'there';
  return listed.length === 0 || matches.includes(null) ? 'unknown' : 'gone';
}

/** The same for one of SideLink's own. Right after it was made, Apple's list can still be from before that. */
function standingOfOwn(own: SavedCertificate & { createdAt: string }, listed: AppleCertificate[]): Standing {
  const standing = standingOf(own, listed);
  return standing === 'gone' && !isLongAgo(own.createdAt) ? 'unknown' : standing;
}

function hasCertEnded(cert: AppleCertificate): boolean {
  return hasEnded(certificateEnd(derToPem(cert.certContent)) ?? cert.expirationDate);
}

/** Certificates that have ended are no answer to a request. */
function findIssued(listed: AppleCertificate[], privateKeyPem: string): AppleCertificate | undefined {
  return listed.find(cert => belongsToKey(cert, privateKeyPem) && !hasCertEnded(cert));
}

/**
 * Whether a profile can be short because of this one. Apple may end a profile with the first certificate
 * of the team, so both end together. One without a date could be it.
 */
function endsTogether(expiresAt: string, profileEndsMs: number): boolean {
  return !(Math.abs(Date.parse(expiresAt) - profileEndsMs) > 60 * MINUTE_MS);
}

/** The database moves these times along when somebody sets the clock, so none of them is later than now. */
function msSince(at: string): number {
  return Date.now() - Date.parse(at);
}

/** Long enough for Apple's list to show what was done then. */
function isLongAgo(at: string): boolean {
  return msSince(at) >= LIST_IS_LATE_MS;
}

function belongsToKey(cert: AppleCertificate, privateKeyPem: string): boolean {
  try {
    return new crypto.X509Certificate(Buffer.from(cert.certContent, 'base64')).checkPrivateKey(crypto.createPrivateKey(privateKeyPem));
  } catch {
    return false;
  }
}

function recordOf(accountId: string, teamId: string, cert: AppleCertificate, privateKeyPem: string): CertificateRecord {
  const certificatePem = derToPem(cert.certContent);
  return {
    id: uuid(),
    accountId,
    teamId,
    serialNumber: cert.serialNumber || new crypto.X509Certificate(certificatePem).serialNumber,
    commonName: cert.name,
    certificatePem,
    privateKeyPem,
    portalCertificateId: cert.certificateId,
    expiresAt: certificateEnd(certificatePem) ?? cert.expirationDate,
    revokedAt: null,
    createdAt: new Date().toISOString(),
  };
}

function otherToolsError(certs: AppleCertificate[], isPaid: boolean): ProvisioningError {
  const lines = certs.map((cert) => {
    const cn = cert.name || cert.machineName || 'Certificate without a name';
    const serialTail = (cert.serialNumber || '').slice(-8) || 'unknown';
    const end = Number.isNaN(Date.parse(cert.expirationDate)) ? 'nobody knows when it ends' : `ends on ${formatDate(cert.expirationDate)}`;
    return `  • "${cn}", serial number ending in ${serialTail}, ${end}`;
  }).join('\n');

  // The page only works for paid teams. When SideLink could not tell, it names both ways.
  const guidance = !isPaid
    ? '\n\nWith a free Apple Account, open Xcode → Settings → Accounts → ' +
      'select your account → Manage Certificates, then delete one of these.\n\n' +
      'With a paid Apple Developer account, sign in to ' +
      'https://developer.apple.com/account/resources/certificates/list and ' +
      'revoke one of these, then try again:\n'
    : '\nSign in to https://developer.apple.com/account/resources/certificates/list and ' +
      'revoke one of these, then try again:\n';

  return new ProvisioningError(
    'EXTERNAL_DEV_CERT_PRESENT',
    'Apple already has certificates for this team that SideLink did not make. ' +
    'SideLink does not end them, because Xcode or another tool may need them.' +
    guidance + lines,
  );
}

// ─── Certificate Manager Service ────────────────────────────────────

export class CertificateManager {
  /** Of this try. A job keeps it, because after a new sign-in it begins again with a new manager. */
  private readonly attempt: Pick<AppleUse, 'isTryCounted'>;
  /** The certificates Apple has shown in this try. What was there before it proves nothing. */
  private shown = new Set<string>();

  constructor(
    private db: Database,
    private client: AppleDeveloperServicesClient,
    private logs?: LogService,
    /** Of the job that asks. Without one it is Replace or the check in the background. */
    private use?: AppleUse,
    /** Of the person who wants this. Without one SideLink does it by itself. */
    private press?: Press,
  ) {
    this.attempt = use ?? { isTryCounted: false };
  }

  /**
   * The saved certificate for this account and team, or a new one when there is
   * none or it is about to end.
   *
   * Concurrent callers coalesce onto a single CSR submission via
   * `inflightEnsureCert`. Without this, two pipeline jobs that race the
   * `provision` step both call `submitCSR` and Apple refuses the second.
   */
  async ensureCertificate(accountId: string, teamId: string, mustOutlast?: string): Promise<CertificateRecord> {
    const key = `${accountId}::${teamId}`;
    // What another job is getting can be of no use to this one, and what stopped that job
    // need not stop this one. So this one looks again. The other try counts for both.
    for (let pending = inflightEnsureCert.get(key); pending; pending = inflightEnsureCert.get(key)) {
      const answer = await pending.catch((error: unknown) => {
        // That the other job was cancelled, or was one press too many, says nothing about this one.
        if (!isJobStopped(error) && !(error instanceof CertificatePausedError) && !this.db.getCertificateInUse(accountId, teamId)) throw error;
        return null;
      });
      if (answer && outlasts(answer, mustOutlast) && await inLine(accountId, teamId, async () => this.take(answer))) return answer;
    }

    const task = inLine(accountId, teamId, async () => {
      const certificate = await this.ensureCertificateImpl(accountId, teamId, mustOutlast);
      this.take(certificate);
      return certificate;
    });
    inflightEnsureCert.set(key, task);
    try {
      return await task;
    } finally {
      inflightEnsureCert.delete(key);
    }
  }

  /** From here on nobody ends it until the job is over. False when somebody just has. */
  private take(certificate: CertificateRecord): boolean {
    if (this.db.mayCertificateHaveEnded(certificate.id)) return false;
    if (this.use) this.use.certificateId = certificate.id;
    return true;
  }

  private async ensureCertificateImpl(accountId: string, teamId: string, mustOutlast?: string): Promise<CertificateRecord> {
    this.stopBeforeItsTime(accountId, teamId, mustOutlast);
    let saved = this.db.getActiveCertificate(accountId, teamId);
    // First the look, then the decision. What is saved can be old: another tool has ended the
    // certificate, or SideLink only assumed that one is gone. Without an answer it still counts.
    if (this.db.listCertificateOwnership(accountId).some(own => own.teamId === teamId && !own.endedAtApple && !hasEnded(own.expiresAt))) {
      await this.settleImpl(accountId, teamId).catch(error => { if (wasNeverAsked(error) || saved?.askedToEndAt) throw error; });
      saved = this.db.getActiveCertificate(accountId, teamId);
      if (saved?.askedToEndAt) throw notCheckedError('SideLink asked Apple to end its signing certificate a moment ago.');
    }
    if (!saved) {
      // What was only assumed is asked once more before there is another one. Then
      // no old certificate stays behind at Apple, and one it refuses to end is used.
      const assumed = () => this.asked(accountId, teamId).filter(own => own.isAssumedEnded && !hasEnded(own.expiresAt));
      if (assumed().some(own => !isLongAgo(own.askedToEndAt!))) throw notCheckedError('SideLink asked Apple once more to end its old signing certificate a moment ago.');
      for (const own of assumed()) {
        const { standing } = await this.giveUp(accountId, teamId, savedOne(own));
        if (standing === 'unknown') throw notCheckedError('SideLink asked Apple once more to end its old signing certificate.');
      }
      this.stopBeforeItsTime(accountId, teamId, mustOutlast);
      saved = this.db.getActiveCertificate(accountId, teamId);
    }
    if (saved && !this.isTimeToReplace(saved, mustOutlast)) return saved;

    let issued: { cert: AppleCertificate; privateKeyPem: string };
    try {
      issued = await this.requestCertificate(accountId, teamId);
    } catch (error) {
      // Whatever went wrong with the next one, the saved one works until it ends. Apple
      // may have said in the meantime that it is gone, or nobody knows for a moment.
      saved = this.db.getActiveCertificate(accountId, teamId);
      if (!saved || saved.askedToEndAt || !outlasts(saved, mustOutlast) || isExpiredDeveloperSessionError(error) || isJobStopped(error)) throw error;
      this.logs?.warn('CERT_EXPIRING', `There is no new signing certificate yet, so SideLink uses the one that ends on ${formatDate(saved.expiresAt)}: ${String((error as Error).message)}`, { accountId, teamId });
      return saved;
    }

    const certRecord = recordOf(accountId, teamId, issued.cert, issued.privateKeyPem);
    this.closeDoubts(accountId, teamId);
    this.db.saveIssuedCertificate(certRecord);
    this.attempt.isTryCounted = false;
    return certRecord;
  }

  /** What this app waits for. The wait that this very try began is none for itself: it has not asked for everything yet. */
  private waitOf(accountId: string, teamId: string, mustOutlast: string | undefined): ReturnType<typeof certificateWait> {
    return this.attempt.isTryCounted ? null : certificateWait(this.db, accountId, teamId, mustOutlast);
  }

  /**
   * An app that cannot last longer now waits for the time all apps share, and Apple hears
   * nothing. With no certificate in use a press goes through, and only the scheduler waits.
   * Whether Apple has ended one is for its list to say, and that is read first.
   */
  private stopBeforeItsTime(accountId: string, teamId: string, mustOutlast: string | undefined): void {
    const wait = this.waitOf(accountId, teamId, mustOutlast);
    if (wait?.waitsFor === 'certificate-retry' || wait?.waitsFor === 'old-certificate') throw new CertificateNotYetError(wait.waitsFor, wait.atMs);
  }

  /**
   * Whether SideLink asks Apple for the next one now. While this one carries an app that
   * can wait, so SideLink tries it once a day and signs with this one in between.
   */
  private isTimeToReplace(cert: CertificateRecord, mustOutlast: string | undefined): boolean {
    if (!isAboutToEnd(cert)) return false;
    return outlasts(cert, mustOutlast) ? countingTries(this.db, cert.accountId, cert.teamId) === null : this.waitOf(cert.accountId, cert.teamId, mustOutlast) === null;
  }

  /**
   * Asks Apple to change something, and counts the try. That is saved before Apple is
   * asked, so a restart is no way around the wait. What Apple never heard does not count.
   * A press has a count of its own beside that, and is over here when there were too many.
   */
  private async change<T>(accountId: string, teamId: string, ask: () => Promise<T>): Promise<T> {
    const before = this.db.getCertificateTries(accountId, teamId);
    if (!this.attempt.isTryCounted) saveFirst(() => this.db.saveCertificateTries(accountId, teamId, oneMore(countingTries(this.db, accountId, teamId))));
    try {
      const answer = await (this.press ? this.press.count(ask) : ask());
      this.attempt.isTryCounted = true;
      return answer;
    } catch (error) {
      if (!wasNeverAsked(error)) this.attempt.isTryCounted = true;
      else if (!this.attempt.isTryCounted) putBack(() => this.db.saveCertificateTries(accountId, teamId, before));
      throw error;
    }
  }

  /**
   * Asks Apple for a certificate. Only when Apple says the slots are full does
   * SideLink give one up, the useless ones first, and then it asks again. So no
   * second one goes without a new "no room" from Apple.
   */
  private async requestCertificate(accountId: string, teamId: string): Promise<{ cert: AppleCertificate; privateKeyPem: string }> {
    // The key and the request are on disk before Apple is asked. If the answer
    // gets lost, the certificate for this key is at Apple, and it is used.
    let request = this.db.getCertificateRequest(accountId, teamId);
    if (request && (request.acceptedAt ?? request.sentAt)) {
      const cert = await this.lookForEarlier(accountId, teamId, request);
      if (cert) return { cert, privateKeyPem: request.privateKeyPem };
      request = this.db.getCertificateRequest(accountId, teamId);
    }
    if (!request) {
      request = { ...generateCSR(`SideLink (${accountId.slice(0, 8)})`), sentAt: null, acceptedAt: null };
      const saved = { accountId, teamId, ...request };
      saveFirst(() => this.db.saveCertificateRequest(saved));
    }

    const { privateKeyPem } = request;
    const tried: CertificateToEnd[] = [];
    let isFree: boolean | null = null;
    let cert = await this.submit(accountId, teamId, request);
    while (!cert) {
      const listed = await this.look(accountId, teamId);
      // What fills the last slot can be this very request, sent earlier without an answer.
      const given = findIssued(listed, privateKeyPem);
      if (given) return { cert: given, privateKeyPem };

      const { own, others, busyWith } = this.sortForRemoval(listed, accountId, tried);
      let next: CertificateToEnd | undefined = own[0];
      if (!next && busyWith) {
        throw new ProvisioningError(SLOTS_FULL,
          `Apple has no room for another certificate, and SideLink is installing ${busyWith} with the one it has. Try again later.`);
      }
      // A free account has no page to manage certificates, so there SideLink may
      // give up one from another tool, as long as it has none of its own that works.
      // Everyone else decides for themselves. What was saved about the account can be
      // old or a guess, so Apple is asked now.
      if (!next && others.length > 0 && !this.db.getActiveCertificate(accountId, teamId)) {
        isFree ??= await this.isFreeAccount(accountId, teamId, others);
        next = others[0];
      }
      if (!next) {
        throw new ProvisioningError(
          SLOTS_FULL,
          'Apple says this Apple Account has no room for another certificate. Try again later.',
        );
      }
      tried.push(next);
      const { standing } = await this.giveUp(accountId, teamId, next);
      if (standing === 'unknown') throw notCheckedError(`SideLink asked Apple to end ${nameOf(next)}.`);
      cert = await this.submit(accountId, teamId, request);
    }
    return { cert, privateKeyPem };
  }

  /**
   * An earlier request may have reached Apple. Returns its certificate, or null
   * when it is time to ask again. Until then it says so and sends nothing, also
   * after a restart or when the person tries again at once. When Apple said yes and
   * still does not show it after a day, SideLink asks again with the same key, so the
   * first one is used if it turns up after all. Only one that has ended takes its key along.
   */
  private async lookForEarlier(accountId: string, teamId: string, request: SavedCertificateRequest): Promise<AppleCertificate | null> {
    const listed = await this.look(accountId, teamId);
    const cert = findIssued(listed, request.privateKeyPem);
    if (cert) return cert;
    const isOver = listed.some(entry => belongsToKey(entry, request.privateKeyPem));
    if (!isOver && request.acceptedAt && msSince(request.acceptedAt) < GIVE_UP_LOOKING_AFTER_MS) throw notListedError();
    if (!isOver && !request.acceptedAt && msSince(request.sentAt!) < LIST_IS_LATE_MS) throw noAnswerError();
    if (isOver) this.db.deleteCertificateRequest(accountId, teamId);
    else if (request.acceptedAt) this.db.noteCertificateRequest(accountId, teamId, { sentAt: null, acceptedAt: null });
    return null;
  }

  /** Throws unless Apple says right now that this is a free account. */
  private async isFreeAccount(accountId: string, teamId: string, others: AppleCertificate[]): Promise<true> {
    const team = await this.client.listTeams().then(teams => teams.find(entry => entry.teamId === teamId), error => {
      if (wasNeverAsked(error)) throw error;
      return undefined;
    });
    if (team) this.db.updateAppleAccountType(accountId, accountTypeOf(team));
    if (!team || accountTypeOf(team) !== 'free') throw otherToolsError(others, !!team && accountTypeOf(team) === 'paid');
    return true;
  }

  /**
   * Sends the request once. Returns null when Apple says the slots are full, the
   * only answer after which it may be sent again in the same attempt.
   */
  private async submit(accountId: string, teamId: string, request: SavedCertificateRequest): Promise<AppleCertificate | null> {
    const note = (sentAt: string | null, acceptedAt: string | null) => this.db.noteCertificateRequest(accountId, teamId, { sentAt, acceptedAt });
    saveFirst(() => note(new Date().toISOString(), null));
    try {
      await this.change(accountId, teamId, () => this.client.submitCSR(teamId, request.csrBase64, 'SideLink'));
    } catch (error) {
      if (didAppleRefuse(error) || wasNeverAsked(error)) {
        putBack(() => note(request.sentAt, null));
        if (!isAppleRefusal(error, 'certificateSlotsFull')) throw error;
        // That says nothing about any one certificate: another tool can have taken a free slot.
        return null;
      }
      const arrived = findIssued(await this.look(accountId, teamId).catch(() => []), request.privateKeyPem);
      if (arrived) return arrived;
      throw noAnswerError();
    }
    note(new Date().toISOString(), new Date().toISOString());

    const listed = await this.look(accountId, teamId).catch(error => {
      if (wasNeverAsked(error)) throw error;
      return [];
    });
    const issued = findIssued(listed, request.privateKeyPem);
    if (issued) return issued;
    // Apple had no room, was asked to end these, and now has room. The list that
    // would show it is late, and the apps signed with them cannot wait for it.
    this.closeDoubts(accountId, teamId);
    throw notListedError();
  }

  private asked(accountId: string, teamId: string) {
    return this.db.listCertificateOwnership(accountId).filter(own => own.teamId === teamId && own.askedToEndAt);
  }

  /** There is a new certificate, so nothing waits any more for whether those SideLink asked to end are gone. */
  private closeDoubts(accountId: string, teamId: string): void {
    for (const own of this.asked(accountId, teamId)) this.assumeEnded(accountId, own);
  }

  /**
   * Apple's list, and only what it proves is noted here: a certificate that is
   * gone, whoever ended it, or one that is still there. What the list leaves open
   * stays open. See `settle` for what SideLink assumes after some time.
   */
  async look(accountId: string, teamId: string): Promise<AppleCertificate[]> {
    const listed = await this.client.listCertificates(teamId);
    const known = this.db.listCertificateOwnership(accountId);
    // Apple made two for one request: it did not show the first for a day, and SideLink
    // asked again. Whatever has SideLink's key is SideLink's, or nobody would end it.
    const key = this.db.getActiveCertificate(accountId, teamId)?.privateKeyPem;
    for (const cert of key ? listed.filter(entry => known.every(own => isSameCertificate(entry, own) === false)) : []) {
      if (belongsToKey(cert, key!) && !hasCertEnded(cert)) this.db.saveCertificate(recordOf(accountId, teamId, cert, key!));
    }
    for (const own of known) {
      if (own.teamId !== teamId || own.endedAtApple || hasEnded(own.expiresAt)) continue;
      const standing = standingOfOwn(own, listed);
      if (standing === 'there') {
        this.shown.add(own.id);
        this.db.noteCertificateSeen(own.id);
        // The list can be a little late, so right after the question it proves nothing.
        if (own.askedToEndAt && isLongAgo(own.askedToEndAt)) {
          this.db.noteCertificateStillThere(own.id);
          if (own.isAssumedEnded) notifyInstalledAppsChanged(this.db.listInstalledApps());
        }
      }
      if (standing !== 'gone') continue;
      this.markEnded(accountId, own);
      this.logs?.warn('CERT_REVOKED', 'Apple no longer lists a signing certificate of SideLink', { accountId, teamId, serialNumber: own.serialNumber });
    }
    return listed;
  }

  /**
   * For whoever goes on without a press: an install, a renewal, the check in the
   * background. One that SideLink asked to end some minutes ago counts as gone
   * unless the list shows it, or it would stop every app of this person. That is
   * no proof, so Apple's next answer still counts. Replace never assumes: it asks.
   */
  settle(accountId: string, teamId: string): Promise<void> {
    return inLine(accountId, teamId, () => this.settleImpl(accountId, teamId));
  }

  private async settleImpl(accountId: string, teamId: string): Promise<void> {
    const listed = await this.look(accountId, teamId);
    for (const own of this.asked(accountId, teamId)) {
      if (own.isAssumedEnded || hasEnded(own.expiresAt) || !isLongAgo(own.askedToEndAt!) || standingOf(own, listed) !== 'unknown') continue;
      this.logs?.warn('CERT_REVOKED', 'SideLink asked Apple to end a signing certificate and got no answer. It counts as ended now', { accountId, teamId, serialNumber: own.serialNumber });
      this.assumeEnded(accountId, own);
    }
  }

  /**
   * What SideLink may give up without asking anyone: ended ones, then its own.
   * It only gets here when none of its own has 14 days or more left that it can
   * sign with. Ownership also covers rows whose key can no longer be read. One that
   * another job uses right now is no candidate, and `busyWith` is the app of that job.
   */
  private sortForRemoval(listed: AppleCertificate[], accountId: string, tried: CertificateToEnd[]) {
    const saved = this.db.listCertificateOwnership(accountId);
    const rank = (cert: AppleCertificate) => {
      if (cert.expirationDate && hasEnded(cert.expirationDate)) return 0;
      const row = saved.find(entry => isSameCertificate(cert, entry));
      return !row ? 3 : row.revokedAt || row.isAssumedEnded ? 1 : 2;
    };
    const appOf = (cert: AppleCertificate) => {
      const row = saved.find(entry => isSameCertificate(cert, entry));
      return row ? appSignedWith(row.id, this.use) : null;
    };
    const candidates = listed
      .filter(cert => cert.certificateType?.name?.includes('Development') || cert.name?.includes('Development'))
      .filter(cert => cert.serialNumber && !appOf(cert) && !tried.some(entry => entry.serialNumber === cert.serialNumber))
      .map(cert => ({ cert, rank: rank(cert), end: Date.parse(cert.expirationDate) || 0 }))
      .sort((left, right) => left.rank - right.rank || left.end - right.end);
    return {
      own: candidates.filter(entry => entry.rank < 3).map(entry => entry.cert),
      others: candidates.filter(entry => entry.rank === 3).map(entry => entry.cert),
      busyWith: listed.map(appOf).find(Boolean) ?? null,
    };
  }

  /**
   * Asks Apple once to end this certificate. "Done" and "there is no such
   * certificate" both mean it is gone. Another refusal means it is still there.
   * Without an answer only a list without it counts. One that shows it may be late,
   * so nobody knows, and whoever asked stops there.
   */
  private async giveUp(accountId: string, teamId: string, cert: CertificateToEnd): Promise<{ standing: Standing; failure: Error | null }> {
    const own = this.db.listCertificateOwnership(accountId).find(entry => isSameCertificate(cert, entry));
    const name = nameOf(cert, !!own);
    if (own) saveFirst(() => this.db.noteCertificateAskedToEnd(own.id, new Date().toISOString()));
    const failure = await this.change(accountId, teamId, () => this.client.revokeCertificate(teamId, cert.serialNumber)).then(() => null, (error: Error) => error);
    if (wasNeverAsked(failure)) {
      // So everything is as it was before.
      if (own) putBack(() => this.db.noteCertificateAskedToEnd(own.id, own.askedToEndAt));
      throw failure;
    }
    const isRefused = didAppleRefuse(failure) && !isAppleRefusal(failure, 'certificateGone');
    if (own && isRefused) {
      this.db.noteCertificateStillThere(own.id);
      if (own.isAssumedEnded) notifyInstalledAppsChanged(this.db.listInstalledApps());
    }

    let standing: Standing = isRefused ? 'there' : 'gone';
    if (failure && !didAppleRefuse(failure)) {
      const listed = await this.look(accountId, teamId).catch(() => []);
      const seen = own ? standingOfOwn(own, listed) : standingOf({ ...cert, portalCertificateId: cert.certificateId }, listed);
      standing = seen === 'gone' ? 'gone' : 'unknown';
    } else if (own && !isRefused) {
      this.markEnded(accountId, own);
    }
    const details = { accountId, teamId, serialNumber: cert.serialNumber, expirationDate: cert.expirationDate, madeBySideLink: !!own };
    if (standing === 'gone') this.logs?.info('CERT_REVOKED', `Apple ended ${name}, to make room for a new certificate`, details);
    else this.logs?.warn('CERT_REVOKED', `Apple ${isRefused ? 'did not end' : 'did not say whether it ended'} ${name}: ${failure!.message}`, details);
    return { standing, failure };
  }

  /** Its apps are due as well, but the next thing Apple says still counts. */
  private assumeEnded(accountId: string, own: { id: string; teamId: string; isAssumedEnded: boolean }): void {
    if (own.isAssumedEnded) return;
    this.db.assumeCertificateEnded(own.id);
    this.noteProfileEnd(accountId, own.teamId, null);
    notifyInstalledAppsChanged(this.db.listInstalledApps());
  }

  /** For certain. From here on the apps signed with it are due, and every page says so. */
  private markEnded(accountId: string, own: { id: string; teamId: string; expiresAt: string; endedAtApple: string | null; isAssumedEnded: boolean }): void {
    // One end is one new beginning. It can have been over before: assumed, past its date, or Apple lists it although it has ended.
    const wasOver = own.isAssumedEnded || own.endedAtApple !== null || hasEnded(own.expiresAt);
    const hasBegunAgain = wasOver && countingTries(this.db, accountId, own.teamId) !== null;
    this.db.markCertificateEndedAtApple(own.id);
    if (!hasBegunAgain && !this.db.getCertificateInUse(accountId, own.teamId)) {
      // The last one is gone, so its apps cannot wait for what counted while it worked.
      this.db.saveCertificateTries(accountId, own.teamId, null);
      this.attempt.isTryCounted = false;
    }
    this.noteProfileEnd(accountId, own.teamId, null);
    notifyInstalledAppsChanged(this.db.listInstalledApps());
  }

  /** Whether Apple's list has shown it in this try. */
  hasShown(certificateId: string): boolean {
    return this.shown.has(certificateId);
  }

  /** All that Apple's list has not shown in this try. About those nobody knows more than about the one that was asked for. */
  noteNotShown(accountId: string, teamId: string): void {
    for (const own of this.db.listCertificateOwnership(accountId)) {
      if (own.teamId === teamId && !own.revokedAt && !hasEnded(own.expiresAt) && !this.shown.has(own.id)) this.db.noteCertificateNotSeen(own.id);
    }
  }

  /**
   * Another tool can end SideLink's certificate. This is where it stands at Apple
   * right now, as far as the list tells. Null when Apple did not answer. A profile that
   * Apple has just made without it proves the same, so then even a new one is gone.
   */
  check(certificate: CertificateRecord, isMissingInNewProfile = false): Promise<Standing | null> {
    return inLine(certificate.accountId, certificate.teamId, async () => {
      const listed = await this.look(certificate.accountId, certificate.teamId).catch(error => {
        if (wasNeverAsked(error)) throw error;
        return null;
      });
      if (this.db.mayCertificateHaveEnded(certificate.id)) return 'gone';
      if (isMissingInNewProfile && listed && standingOf(certificate, listed) === 'gone') {
        this.markEnded(certificate.accountId, { ...certificate, endedAtApple: null, isAssumedEnded: false });
        return 'gone';
      }
      return listed && standingOfOwn(certificate, listed);
    });
  }

  /**
   * A profile holds every certificate of the team, and Apple may end it with the
   * first of them. When it does, the one SideLink has already replaced has to go
   * too, the one that ends with the profile. One that ends sooner or later changes nothing, and
   * an app signed with it may still run. What counts is that Apple still has it, whatever
   * SideLink thought about it. 'gone' when one has gone that is not in `endedBefore`, because
   * then the next profile lasts longer. Another job may have ended it. When it is still there
   * and the profile `isNew`, every app that lasts as long as Apple's profiles do now has to wait.
   * 'none' when Apple shows no other one that ends then. Then something else is the reason, and nobody waits.
   */
  retireReplaced(current: CertificateRecord, endedBefore: ReadonlySet<string>, short: { expiresAt: number; isNew: boolean }): Promise<OlderOne> {
    return inLine(current.accountId, current.teamId, () => this.retireReplacedImpl(current, endedBefore, short));
  }

  private async retireReplacedImpl(current: CertificateRecord, endedBefore: ReadonlySet<string>, short: { expiresAt: number; isNew: boolean }): Promise<OlderOne> {
    const profilesEndAt = short.isNew ? new Date(short.expiresAt).toISOString() : null;
    try {
      const listed = await this.look(current.accountId, current.teamId);
      if (await this.endReplaced(current, listed, short.expiresAt) || this.db.listCertificateOwnership(current.accountId)
        .some(own => own.teamId === current.teamId && own.id !== current.id && own.endedAtApple !== null && !endedBefore.has(own.id))) return 'gone';
      if (profilesEndAt && this.isAlone(current, listed, short.expiresAt)) return 'none';
    } catch (error) {
      if (profilesEndAt && !wasNeverAsked(error)) this.noteProfileEnd(current.accountId, current.teamId, profilesEndAt);
      throw error;
    }
    if (profilesEndAt) this.noteProfileEnd(current.accountId, current.teamId, profilesEndAt);
    return 'there';
  }

  /** Only a list that shows this one says anything about the others. */
  private isAlone(current: CertificateRecord, listed: AppleCertificate[], profilesEndMs: number): boolean {
    return standingOf(current, listed) === 'there' && listed.every(cert => isSameCertificate(cert, current) || !endsTogether(cert.expirationDate, profilesEndMs));
  }

  /** Apple's newest profile lasts longer than the short ones did, so nobody has to wait for that any more. */
  noteNewProfile(accountId: string, teamId: string, expiresAt: string): void {
    const shortEnd = this.db.getCertificateTries(accountId, teamId)?.profilesEndAt;
    if (shortEnd && Date.parse(expiresAt) > Date.parse(shortEnd)) this.noteProfileEnd(accountId, teamId, null);
  }

  /** Until when every profile lasts that Apple gives now. That is a try as well, unless SideLink waits already. Null when nothing cuts them short any more. */
  private noteProfileEnd(accountId: string, teamId: string, profilesEndAt: string | null): void {
    const counting = countingTries(this.db, accountId, teamId);
    if (profilesEndAt) this.db.saveCertificateTries(accountId, teamId, { ...(waitEnd(counting) === null ? oneMore(counting) : counting!), profilesEndAt });
    else if (counting?.profilesEndAt) this.db.saveCertificateTries(accountId, teamId, { ...counting, profilesEndAt });
  }

  /** False when there is none, when another job uses it, when Apple refuses, or when SideLink has asked a short time ago and has to wait. */
  private async endReplaced(current: CertificateRecord, listed: AppleCertificate[], profileEndsMs: number): Promise<boolean> {
    const [replaced] = this.db.listCertificateOwnership(current.accountId)
      .filter(own => own.teamId === current.teamId && own.id !== current.id && !own.endedAtApple && isAboutToEnd(own) && endsTogether(own.expiresAt, profileEndsMs))
      .sort((left, right) => Date.parse(left.expiresAt) - Date.parse(right.expiresAt));
    const atApple = replaced && listed.find(cert => isSameCertificate(cert, replaced));
    // As in `waitOf`: it can have asked for a new one first.
    const hasToWait = !this.attempt.isTryCounted && waitEnd(countingTries(this.db, current.accountId, current.teamId)) !== null;
    if (!atApple || appSignedWith(replaced.id, this.use) || hasToWait) return false;
    const { standing } = await this.giveUp(current.accountId, current.teamId, atApple);
    if (standing === 'unknown') throw notCheckedError(`SideLink asked Apple to end ${nameOf(atApple)}.`);
    return standing === 'gone';
  }

  /**
   * The person wants a new certificate, and the old one to end. So Apple is asked
   * to end it by its saved serial number, whether the list shows it or not. That
   * is also the way out when somebody else ended it: Apple then says that there
   * is no such certificate. No new one is made while the old one may be there, and
   * nothing happens while a job uses it.
   */
  rotate(accountId: string, teamId: string, toReplace = certificatesInUse(this.db, accountId, teamId)): Promise<{ certificate: CertificateRecord; revokedCount: number }> {
    return inLine(accountId, teamId, () => this.rotateImpl(accountId, teamId, toReplace));
  }

  private async rotateImpl(accountId: string, teamId: string, toReplace: string[]): Promise<{ certificate: CertificateRecord; revokedCount: number }> {
    const appName = toReplace.map(id => appSignedWith(id)).find(Boolean);
    if (appName) throw new AppError('CERTIFICATE_IN_USE', `SideLink is installing ${appName} with this certificate right now. Replace it when that is done, or cancel that in Activity first.`, 409);
    const listed = await this.look(accountId, teamId).catch((error) => {
      if (wasNeverAsked(error)) throw error;
      return [];
    });
    for (const own of this.db.listCertificateOwnership(accountId)) {
      if (!toReplace.includes(own.id) || own.endedAtApple) continue;
      const atApple = listed.find(cert => isSameCertificate(cert, own));
      const { standing, failure } = await this.giveUp(accountId, teamId, { ...savedOne(own), name: atApple?.name, serialNumber: atApple?.serialNumber || own.serialNumber });
      if (standing === 'gone') continue;
      throw new ProvisioningError(NOT_CHECKED, didAppleRefuse(failure)
        ? `Apple did not end the old signing certificate, so SideLink made no new one. Try to replace it again in a few minutes. The reason: ${failure!.message}`
        : 'Apple did not say whether it ended the old signing certificate, so SideLink made no new one. Try to replace it again in a few minutes.');
    }
    const certificate = await this.ensureCertificateImpl(accountId, teamId);
    // Renewals that waited for it can go on.
    notifyInstalledAppsChanged(this.db.listInstalledApps());
    return { certificate, revokedCount: toReplace.length };
  }
}

/**
 * What Replace replaces: the certificates in use when the person pressed. When it
 * has to be repeated, one that was made since then stays.
 */
export function certificatesInUse(db: Database, accountId: string, teamId: string): string[] {
  return db.listCertificateOwnership(accountId)
    .filter(own => own.teamId === teamId && !isCertificateOver(own))
    .map(own => own.id);
}

const notListedError = () => new ProvisioningError(NOT_LISTED,
  'Apple accepted the request for a signing certificate but does not list it yet. Try again in a few minutes. SideLink looks for it for a day before it asks for another.');

const noAnswerError = () => new ProvisioningError(NO_ANSWER,
  'Apple did not say whether it made a signing certificate. Try again in a few minutes. SideLink checks Apple’s list before it asks again.');

const notCheckedError = (what: string) => new ProvisioningError(NOT_CHECKED,
  `${what} It could not check what Apple did, so it stopped there. Try again in a few minutes.`);
