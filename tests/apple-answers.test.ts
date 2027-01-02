// Apple can lose an answer, leave parts out of it, or show a change in its lists
// only later. Install, renewal and Rotate run through all of that, over the real
// client. What counts is what was made and given up at Apple in the end.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import plist from 'plist';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppleDeveloperServicesClient, CertificateManager } from '../src/server/apple';
import { accountTypeOf } from '../src/server/apple/team-type';
import { ProvisioningService } from '../src/server/services/provisioning-service';
import type { Database } from '../src/server/state/database';
import type { AppleAccount, CertificateRecord, ProvisioningProfileRecord } from '../src/shared/types';
import { AppleRuntimeError, didAppleRefuse, ProvisioningError, wasNeverAsked } from '../src/server/utils/errors';
import { parseMobileProvision } from '../src/server/utils/plist';
import { appleRefusal, FakeApple } from './support/fake-apple';
import { openQuickly } from './support/quick-database';
import { reuseKeys } from './support/quick-keys';
import { letAnswersIn } from './support/time';

const DAY = 86_400_000;
const MINUTE = 60_000;
const inDays = (days: number) => new Date(Date.now() + days * DAY).toISOString();
const logs = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as any;

let root: string;
let db: Database;
let apple: FakeApple;
let account: AppleAccount;
reuseKeys();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-answers-'));
  open();
  apple = new FakeApple();
  const id = db.upsertAppleAccount({ appleId: 'owner@example.com', teamId: 'TEAM', teamName: 'Personal', accountType: 'free', status: 'active', passwordEncrypted: 'x', cookiesJson: '[]' });
  account = db.getAppleAccount(id)!;
});
afterEach(async () => {
  db.close();
  vi.useRealTimers();
  fs.rmSync(root, { recursive: true, force: true });
  await letAnswersIn();
});

function open() { db = openQuickly(path.join(root, 'test.sqlite')); }
const provision = () => new ProvisioningService(db, logs).provision(apple.overNetwork(), account, 'phone-1', 'Phone', 'com.example.notes', 'Notes', undefined, [], { bundleIdStrategy: 'randomized' });
const rotate = () => new CertificateManager(db, apple.overNetwork(), logs).rotate(account.id, 'TEAM');
const own = () => apple.certificates.filter(cert => cert.serialNumber.startsWith('5E'));
const appOf = (certificateId: string) => {
  db.saveIpa({ id: 'ipa', filename: 'a.ipa', originalName: 'a.ipa', filePath: 'a.ipa', fileSize: 1, bundleId: 'com.a', bundleName: 'A', bundleVersion: '1', bundleShortVersion: '1', minOsVersion: null, iconData: null, entitlements: {}, warnings: [], extensions: [], uploadedAt: inDays(0) });
  return db.upsertInstalledApp({ ipaId: 'ipa', accountId: account.id, deviceUdid: 'phone-1', status: 'active', bundleId: 'com.a', originalBundleId: 'com.a', appName: 'A', appVersion: '1', certificateId, profileId: 'p', signedIpaPath: '', installedAt: inDays(0), expiresAt: inDays(6), installRecipe: null });
};

/** What a person does: press again at once, and every two minutes. SideLink is restarted in between. */
async function untilItWorks(action: () => Promise<unknown>): Promise<number> {
  for (let attempt = 1; attempt <= 12; attempt++) {
    try { await action(); return attempt; } catch (error) {
      expect(error).toBeInstanceOf(Error);
      db.close();
      open();
      if (attempt > 1) vi.setSystemTime(Date.now() + 2 * MINUTE);
    }
  }
  throw new Error('It never worked');
}

/** The old one still works, so SideLink asks for the next one again a day later. One fault costs a day, and a late list another. */
let waited = 0;
beforeEach(() => { waited = 0; });
function waitADay(): never {
  waited++;
  vi.setSystemTime(Date.now() + DAY);
  throw new Error('Still the old one');
}

const CHANGES = ['submitCSR', 'revoke', 'createAppId', 'registerDevice', 'deleteProfile'];
const QUESTIONS = ['listCertificates', 'listTeams', 'listAppIds', 'listDevices', 'profile'];
const FAULTS = ['never arrives', 'gets no answer', 'gets half an answer'] as const;

/** Breaks the first request of this kind. A question is lost with all its repeats. A profile is asked for twice. */
function breakFirst(kind: string, fault: typeof FAULTS[number]) {
  let left = kind === 'profile' ? 2 : QUESTIONS.includes(kind) ? 3 : 1;
  const hits = (call: string) => call.startsWith(kind) && left-- > 0;
  if (fault === 'never arrives') apple.before = call => { if (hits(call)) throw new Error('connection lost'); };
  if (fault === 'gets no answer') apple.after = call => { if (hits(call)) throw new Error('connection lost'); };
  if (fault === 'gets half an answer') apple.shorten = (call, answer) => { if (hits(call)) for (const key of Object.keys(answer)) delete answer[key]; };
}

const cases = [...CHANGES, ...QUESTIONS].flatMap(kind => FAULTS.flatMap(fault => [0, 3].map(late => [kind, fault, late] as const)));

describe('when a request gets lost', () => {
  it.each(cases)('install, slots free: %s %s, lists %i minutes late', async (kind, fault, late) => {
    apple.addCertificate('AA11');
    apple.listsLateMs = late * MINUTE;
    breakFirst(kind, fault);
    await untilItWorks(provision);
    expect(own()).toHaveLength(1);
    expect(apple.asked('revoke')).toEqual([]);
    expect(apple.appIds).toHaveLength(1);
    expect(new Set(apple.asked('createAppId')).size).toBe(1);
    expect(apple.devices).toHaveLength(1);
    expect(db.getActiveCertificate(account.id, 'TEAM')!.serialNumber).toBe(own()[0].serialNumber);
    expect(db.getCertificateRequest(account.id, 'TEAM')).toBeNull();
  });

  it.each(cases)('install, slots full: %s %s, lists %i minutes late', async (kind, fault, late) => {
    apple.addCertificate('AA11', 300);
    apple.addCertificate('BB22', 100);
    apple.listsLateMs = late * MINUTE;
    breakFirst(kind, fault);
    await untilItWorks(provision);
    // One slot was needed, so one certificate went.
    expect(apple.certificates.map(cert => cert.serialNumber)).toEqual([expect.stringMatching(/^(AA11|BB22)$/), expect.stringMatching(/^5E/)]);
    expect(own()).toHaveLength(1);
  });

  it.each(cases)('renewal with an old certificate, slots full: %s %s, lists %i minutes late', async (kind, fault, late) => {
    const first = (await provision()).certificate;
    apple.addCertificate('AA11');
    apple.certificates[0].expirationDate = inDays(10);
    db.prepare('UPDATE certificates SET expires_at = ?, created_at = ?').run(inDays(10), inDays(-355));
    const app = appOf(first.id);
    apple.listsLateMs = late * MINUTE;
    breakFirst(kind, fault);
    const renew = async () => { const { certificate } = await provision(); if (certificate.id === first.id) waitADay(); };
    await untilItWorks(renew);
    expect(waited).toBeLessThanOrEqual(2);
    expect(apple.certificates.map(cert => cert.serialNumber)).toEqual(['AA11', expect.stringMatching(/^5E/)]);
    expect(db.getInstalledApp(app)!.certificateEndedAt).toBeTruthy();
  });

  it.each(cases)('Rotate: %s %s, lists %i minutes late', async (kind, fault, late) => {
    const first = (await provision()).certificate;
    apple.addCertificate('AA11');
    const app = appOf(first.id);
    apple.listsLateMs = late * MINUTE;
    breakFirst(kind, fault);
    await untilItWorks(rotate);
    expect(apple.certificates.map(cert => cert.serialNumber)).toEqual(['AA11', expect.stringMatching(/^5E/)]);
    expect(own()[0].serialNumber).not.toBe(first.serialNumber);
    expect(db.getInstalledApp(app)!.certificateEndedAt).toBeTruthy();
  });
});

type Outcome = { certificate: CertificateRecord; profile?: ProvisioningProfileRecord };

/**
 * What a person does who goes by the message: press Replace when it says so, or
 * else press the same again at once and every two minutes. Ends when the app or
 * the certificate that came out works.
 */
async function goByTheMessage(action: () => Promise<Outcome>): Promise<{ outcome: Outcome; replaced: number }> {
  let press = action;
  let replaced = 0;
  let last = '';
  for (let attempt = 1; attempt <= 12; attempt++) {
    try {
      const outcome = await press();
      if (press === action) return { outcome, replaced };
      replaced++;
      press = action;
    } catch (error) {
      last = (error as Error).message;
      db.close();
      open();
      if (/replace the certificate/i.test(last)) press = rotate;
      if (attempt > 1) vi.setSystemTime(Date.now() + 2 * MINUTE);
    }
  }
  throw new Error(`It never ended. The last message: ${last}`);
}

/** Signed with a certificate that Apple still has, and the profile has it too. Anything else does not open. */
function expectToWork({ certificate, profile }: Outcome) {
  expect(apple.certificates.map(cert => cert.serialNumber)).toContain(certificate.serialNumber);
  if (!profile) return;
  const inside = parseMobileProvision(Buffer.from(profile.profileData, 'base64'))['DeveloperCertificates'] as Buffer[];
  expect(inside.map(cert => new crypto.X509Certificate(cert).fingerprint256)).toContain(new crypto.X509Certificate(certificate.certificatePem).fingerprint256);
}

/** What the page Apple Account shows "Not seen at Apple" for. */
const notSeen = () => db.listCertificateMetadata(account.id).filter(cert => cert.notSeenSince && !cert.revokedAt).map(cert => cert.serialNumber);

const provisionApp = (name: string, requireExpiryAfter?: string) => new ProvisioningService(db, logs)
  .provision(apple.overNetwork(), account, 'phone-1', 'Phone', `com.example.${name}`, name, undefined, [], { bundleIdStrategy: 'randomized', requireExpiryAfter });

describe("when a request gets lost and SideLink's certificate is the only one", () => {
  it.each(cases)('install: %s %s, lists %i minutes late', async (kind, fault, late) => {
    apple.slots = 1;
    apple.listsLateMs = late * MINUTE;
    breakFirst(kind, fault);
    const { outcome, replaced } = await goByTheMessage(provision);
    expectToWork(outcome);
    expect(replaced).toBe(0);
    expect(apple.asked('revoke')).toEqual([]);
  });

  it.each([1, 2].flatMap(slots => cases.map(entry => [slots, ...entry] as const)))('renewal with an old certificate, slots %i: %s %s, lists %i minutes late', async (slots, kind, fault, late) => {
    apple.slots = slots;
    const { certificate: first, profile } = await provision();
    const app = appOf(first.id);
    apple.certificates[0].expirationDate = inDays(10);
    db.prepare('UPDATE certificates SET expires_at = ?, created_at = ?').run(inDays(10), inDays(-355));
    vi.setSystemTime(Date.now() + DAY);
    apple.listsLateMs = late * MINUTE;
    breakFirst(kind, fault);
    const { outcome } = await goByTheMessage(async () => {
      const result = await provisionApp('notes', profile.expiresAt);
      expectToWork(result);
      if (result.certificate.id === first.id) waitADay();
      return result;
    });
    expectToWork(outcome);
    expect(waited).toBeLessThanOrEqual(2);
    expect(!!db.getInstalledApp(app)!.certificateEndedAt).toBe(slots === 1);
    expect(apple.certificates).toHaveLength(slots);
  });

  it.each([1, 2].flatMap(slots => cases.map(entry => [slots, ...entry] as const)))('Replace, slots %i: %s %s, lists %i minutes late', async (slots, kind, fault, late) => {
    apple.slots = slots;
    const first = (await provision()).certificate;
    const app = appOf(first.id);
    apple.listsLateMs = late * MINUTE;
    breakFirst(kind, fault);
    const { outcome } = await goByTheMessage(rotate);
    expectToWork(outcome);
    expect(outcome.certificate.id).not.toBe(first.id);
    expect(own()).toHaveLength(1);
    expect(db.getInstalledApp(app)!.certificateEndedAt).toBeTruthy();
    const after = await goByTheMessage(provision);
    expectToWork(after.outcome);
    expect(after.replaced).toBe(0);
  });
});

describe("when somebody else ended SideLink's only certificate, so Apple's list is empty", () => {
  const ways = [
    ['a new app', () => provisionApp('other')],
    ['a renewal', (until: string) => provisionApp('notes', until)],
    ['the same app again, its profile is still good', () => provisionApp('notes')],
  ] as const;
  const faults = cases.filter(([, , late]) => late === 0);

  async function endedElsewhere(refusesEmptyProfiles: boolean) {
    apple.slots = 1;
    const { certificate, profile } = await provision();
    const app = appOf(certificate.id);
    vi.setSystemTime(Date.now() + DAY);
    apple.certificates = [];
    apple.refusesEmptyProfiles = refusesEmptyProfiles;
    apple.calls = [];
    return { app, until: profile.expiresAt };
  }

  describe.each(ways)('%s', (_name, action) => {
    it.each([['a profile without it', false], ['no profile', true]])('says so before anything is signed, and the message leads to Replace: Apple gives %s', async (_answer, refuses) => {
      const { app, until } = await endedElsewhere(refuses);
      await expect(action(until)).rejects.toThrow(/Open the page Apple Account, replace the certificate there, and try again/);
      // Nothing is ended or asked for without the press.
      expect([...apple.asked('revoke'), ...apple.asked('submitCSR')]).toEqual([]);
      expect(notSeen()).toHaveLength(1);
      await rotate();
      expect(notSeen()).toEqual([]);
      expect(db.getInstalledApp(app)!.certificateEndedAt).toBeTruthy();
      expectToWork(await action(until));
    });

    it.each([false, true].flatMap(refuses => faults.map(([kind, fault]) => [kind, fault, refuses ? 'refuses the profile' : 'gives an empty profile', refuses] as const)))('%s %s, Apple %s', async (kind, fault, _answer, refuses) => {
      const { app, until } = await endedElsewhere(refuses);
      breakFirst(kind, fault);
      const { outcome, replaced } = await goByTheMessage(() => action(until));
      expectToWork(outcome);
      expect(replaced).toBeGreaterThan(0);
      expect(own()).toHaveLength(1);
      expect(db.getInstalledApp(app)!.certificateEndedAt).toBeTruthy();
    });
  });
});

describe('a certificate Apple said yes to and does not list', () => {
  const HOUR = 60 * MINUTE;
  beforeEach(() => { apple.listsLateMs = 400 * DAY; });

  it('is never asked for again, for a day', async () => {
    await expect(provision()).rejects.toMatchObject({ code: 'CERT_NOT_LISTED' });
    for (const hours of [0, 1, 22]) {
      vi.setSystemTime(Date.now() + hours * HOUR);
      await expect(provision()).rejects.toMatchObject({ code: 'CERT_NOT_LISTED' });
    }
    expect(apple.asked('submitCSR')).toHaveLength(1);
  });

  it('is given up after a day, so it does not stand in the way forever', async () => {
    await expect(provision()).rejects.toMatchObject({ code: 'CERT_NOT_LISTED' });
    // Another tool ended it before Apple ever showed it.
    apple.certificates = [];
    apple.listsLateMs = 0;
    apple.addCertificate('AA11');
    vi.setSystemTime(Date.now() + 25 * HOUR);
    vi.spyOn(apple.client, 'listCertificates').mockImplementation(async () => apple.certificates.slice());
    const { certificate } = await provision();
    expect(apple.asked('submitCSR')).toHaveLength(2);
    expect(own().map(cert => cert.serialNumber)).toEqual([certificate.serialNumber]);
  });
});

describe('while a request is open', () => {
  /** A saved certificate with ten days left, and one free slot. */
  async function almostEnded() {
    const { certificate } = await provision();
    db.prepare('UPDATE certificates SET expires_at = ?, created_at = ?').run(inDays(10), inDays(-355));
    return certificate.id;
  }

  it.each([
    ['Apple never answers it', () => breakFirst('submitCSR', 'never arrives')],
    ['Apple does not list it yet', () => { apple.listsLateMs = 3 * MINUTE; }],
  ])('apps are still renewed with the certificate that works: %s', async (_name, fault) => {
    const saved = await almostEnded();
    fault();
    for (let i = 0; i < 2; i++) expect((await provision()).certificate.id).toBe(saved);
    vi.setSystemTime(Date.now() + 6 * MINUTE);
    expect((await provision()).certificate.id).toBe(saved);
    expect(apple.asked('submitCSR')).toHaveLength(2);
    vi.setSystemTime(Date.now() + DAY);
    expect((await provision()).certificate.id).not.toBe(saved);
    expect(own()).toHaveLength(2);
  });

  it('a certificate that has ended is not taken as the answer', async () => {
    apple.after = call => { if (call === 'submitCSR') throw new Error('connection lost'); };
    apple.listsLateMs = MINUTE;
    await expect(provision()).rejects.toMatchObject({ code: 'CERT_NO_ANSWER' });
    apple.after = () => {};
    apple.listsLateMs = 0;
    vi.setSystemTime(Date.now() + 366 * DAY);
    const { certificate } = await provision();
    expect(Date.parse(certificate.expiresAt)).toBeGreaterThan(Date.now());
  });

  it('nothing is signed with a certificate that was asked to go when nobody knows whether it did', async () => {
    apple.slots = 1;
    const saved = await almostEnded();
    apple.listsLateMs = 3 * MINUTE;
    apple.after = call => { if (call.startsWith('revoke')) throw new Error('connection lost'); };
    // The late list still shows it. That is no proof, so no other is asked for either.
    await expect(provision()).rejects.toMatchObject({ code: 'CERT_NOT_CHECKED' });
    expect(apple.asked('submitCSR')).toHaveLength(2); // The first install, and the one Apple had no room for.
    // Also not after a restart.
    db.close();
    open();
    await expect(provision()).rejects.toMatchObject({ code: 'CERT_NOT_CHECKED' });
    expect(apple.asked('revoke')).toHaveLength(1);
    apple.after = () => {};
    await untilItWorks(provision);
    expect(db.getInstalledApp(appOf(saved))!.certificateEndedAt).toBeTruthy();
    expect(own()).toHaveLength(1);
  });
});

describe('a list that does not tell', () => {
  const empty = () => { apple.shorten = (call, answer) => { if (call === 'listCertificates') answer.certificates = []; }; };
  const anonymous = () => { apple.shorten = (call, answer) => { if (call === 'listCertificates') answer.certificates = answer.certificates.map(({ serialNumber: _serial, certificateId: _id, certContent: _content, ...rest }: any) => rest); }; };

  const lists = [
    ['shows it', () => {}],
    ['is empty', empty],
    ['has an entry without a name', anonymous],
    ['does not come', () => { apple.shorten = (call, answer) => { if (call === 'listCertificates') delete answer.certificates; }; }],
  ] as const;

  describe.each(lists)("Replace goes by Apple's answer about that one certificate when the list %s", (_list, setList) => {
    /** SideLink's only certificate, an app signed with it, and this list from now on. */
    async function setUp() {
      apple.slots = 1;
      const { certificate } = await provision();
      const app = appOf(certificate.id);
      apple.calls = [];
      setList();
      return { certificate, app };
    }
    const listsAgain = () => { apple.shorten = () => {}; };
    const revoke = (work: () => void) => (call: string) => { if (call.startsWith('revoke')) work(); };

    it.each([
      ['done', () => {}],
      ['there is no such certificate', () => { apple.certificates = []; }],
    ])('"%s" means it is gone', async (_answer, prepare) => {
      const { certificate, app } = await setUp();
      prepare();
      // The new one has to be in the list, so that comes back once it is made.
      apple.after = call => { if (call === 'submitCSR') listsAgain(); };
      const rotated = await rotate();
      expect(rotated.certificate.id).not.toBe(certificate.id);
      expectToWork(rotated);
      expect(own()).toHaveLength(1);
      expect(db.getInstalledApp(app)!.certificateEndedAt).toBeTruthy();
    });

    it('another refusal means it is still there, and nothing new is made', async () => {
      const { certificate, app } = await setUp();
      apple.before = revoke(() => { throw appleRefusal(1234, 'Not now'); });
      await expect(rotate()).rejects.toThrow(/did not end the old signing certificate, so SideLink made no new one.*Not now/);
      expect(apple.asked('revoke')).toHaveLength(1);
      expect(apple.asked('submitCSR')).toEqual([]);
      expect(db.getInstalledApp(app)!.certificateEndedAt).toBeNull();
      // Apple said that it is there, so apps are signed with it as before.
      listsAgain();
      expect((await provision()).certificate.id).toBe(certificate.id);
    });

    it.each([
      ['the answer is lost', () => { apple.after = revoke(() => { throw new Error('connection lost'); }); }],
      ['the request is lost', () => { apple.before = revoke(() => { throw new Error('connection lost'); }); }],
    ])('%s: nothing new is made, and the next press ends it', async (_answer, lose) => {
      const { certificate, app } = await setUp();
      lose();
      await expect(rotate()).rejects.toThrow(/replace the certificate|replace it/i);
      expect(apple.asked('submitCSR')).toEqual([]);
      db.close();
      open();
      apple.before = () => {};
      apple.after = call => { if (call === 'submitCSR') listsAgain(); };
      const rotated = await rotate();
      expect(rotated.certificate.id).not.toBe(certificate.id);
      expectToWork(rotated);
      expect(db.getInstalledApp(app)!.certificateEndedAt).toBeTruthy();
    });
  });

  it('an empty list does not stop an app whose certificate is fine, because the profile shows it', async () => {
    const { certificate } = await provision();
    apple.calls = [];
    empty();
    const again = await provision();
    expect(again.certificate.id).toBe(certificate.id);
    expectToWork(again);
    expect([...apple.asked('revoke'), ...apple.asked('submitCSR')]).toEqual([]);
    expect(notSeen()).toEqual([]);
  });

  it.each([
    ['refuses the profile for another reason', () => { apple.before = call => { if (call.startsWith('profile')) throw appleRefusal(1234, 'This app is not allowed'); }; }, /gave no profile for this app\..*replace the certificate there, and try again\. The reason: .*This app is not allowed/],
    ['only has the old profile', () => { apple.ignoreProfileDeletes = 9; }, /^Apple no longer shows SideLink’s signing certificate\. .*replace the certificate there, and try again\.$/],
  ])('nobody can tell that the certificate is fine when the list is empty and Apple %s: nothing changes by itself, and it ends without a press too', async (_name, fault, words) => {
    const { certificate } = await provision();
    const app = appOf(certificate.id);
    apple.calls = [];
    empty();
    fault();
    await expect(provision()).rejects.toThrow(words);
    expect([...apple.asked('revoke'), ...apple.asked('submitCSR')]).toEqual([]);
    expect(db.getInstalledApp(app)!.certificateEndedAt).toBeNull();
    expect(notSeen()).toEqual([certificate.serialNumber]);
    apple.shorten = () => {};
    apple.before = () => {};
    const again = await provision();
    expect(again.certificate.id).toBe(certificate.id);
    expectToWork(again);
    expect(notSeen()).toEqual([]);
  });

  it('"Not seen at Apple" also goes when only the new profile shows the certificate', async () => {
    const { certificate } = await provision();
    empty();
    apple.before = call => { if (call.startsWith('profile')) throw appleRefusal(1234, 'Not now'); };
    await expect(provision()).rejects.toThrow(/replace the certificate there/);
    expect(notSeen()).toEqual([certificate.serialNumber]);
    apple.before = () => {};
    expectToWork(await provision());
    expect(notSeen()).toEqual([]);
  });

  it('"Not seen at Apple" is not said when the list shows the certificate and only the profile is without it', async () => {
    const { profile } = await provision();
    vi.setSystemTime(Date.now() + DAY);
    let atApple = apple.certificates;
    apple.before = call => { if (call.startsWith('profile')) { atApple = apple.certificates; apple.certificates = []; } };
    apple.after = call => { if (call.startsWith('profile')) apple.certificates = atApple; };
    // And nobody is asked to replace a certificate that is fine.
    await expect(provisionApp('notes', profile.expiresAt)).rejects.toThrow(/^Apple sent a profile without the certificate SideLink uses now\. Nothing was installed\. Try again later\.$/);
    expect(notSeen()).toEqual([]);
  });

  describe('SideLink asked Apple to end its only certificate, and no answer came', () => {
    /** Leaves the note "asked to end". The request arrived or it did not. */
    async function askedToEnd(arrived: boolean) {
      apple.slots = 1;
      const { certificate } = await provision();
      const app = appOf(certificate.id);
      const lose = (call: string) => { if (call.startsWith('revoke')) throw new Error('connection lost'); };
      if (arrived) apple.after = lose; else apple.before = lose;
      empty();
      await expect(rotate()).rejects.toMatchObject({ code: 'CERT_NOT_CHECKED' });
      apple.before = () => {};
      apple.after = () => {};
      return { certificate, app };
    }

    it.each([['is empty', empty], ['has an entry without a name', anonymous]])('for five minutes nothing is signed with it, and after that it counts as gone when the list %s', async (_name, setList) => {
      const { certificate, app } = await askedToEnd(true);
      apple.addCertificate('AA11');
      apple.slots = 2;
      setList();
      vi.setSystemTime(Date.now() + 4 * MINUTE);
      await expect(provision()).rejects.toMatchObject({ code: 'CERT_NOT_CHECKED' });
      expect(apple.asked('submitCSR')).toHaveLength(1);
      vi.setSystemTime(Date.now() + 2 * MINUTE);
      apple.after = call => { if (call === 'submitCSR') apple.shorten = () => {}; };
      const next = await provision();
      expect(next.certificate.id).not.toBe(certificate.id);
      expectToWork(next);
      expect(db.getInstalledApp(app)!.certificateEndedAt).toBeTruthy();
    });

    it('is used again when the list shows it after five minutes', async () => {
      const { certificate, app } = await askedToEnd(false);
      apple.shorten = () => {};
      vi.setSystemTime(Date.now() + 6 * MINUTE);
      const next = await provision();
      expect(next.certificate.id).toBe(certificate.id);
      expectToWork(next);
      expect(db.getInstalledApp(app)!.certificateEndedAt).toBeNull();
    });

    it('a wrong "gone" is asked to end again before there is another one, whether the list shows it or not', async () => {
      const { certificate } = await askedToEnd(false);
      apple.calls = [];
      vi.setSystemTime(Date.now() + 6 * MINUTE);
      // The list is still empty, so the new one is not in it yet.
      await expect(provision()).rejects.toMatchObject({ code: 'CERT_NOT_LISTED' });
      expect(apple.asked('submitCSR')).toHaveLength(1);
      apple.shorten = () => {};
      const { outcome } = await goByTheMessage(provision);
      expectToWork(outcome);
      expect(apple.asked('revoke')).toEqual([`revoke ${certificate.serialNumber}`]);
      expect(own()).toHaveLength(1);
    });

    it('and when that gets no answer either, SideLink stops there and goes on later', async () => {
      const { certificate } = await askedToEnd(false);
      apple.calls = [];
      vi.setSystemTime(Date.now() + 6 * MINUTE);
      breakFirst('revoke', 'never arrives');
      await expect(provision()).rejects.toMatchObject({ code: 'CERT_NOT_CHECKED' });
      expect(apple.asked('revoke')).toEqual([`revoke ${certificate.serialNumber}`]);
      expect(apple.asked('submitCSR')).toEqual([]);
      apple.shorten = () => {};
      expectToWork((await goByTheMessage(provision)).outcome);
      expect(own()).toHaveLength(1);
    });
  });

  it('Rotate still works for an account that never had a certificate', async () => {
    expect((await rotate()).revokedCount).toBe(0);
    expect(own()).toHaveLength(1);
  });

  it('SideLink stops when it cannot tell whether a certificate went', async () => {
    apple.addCertificate('AA11');
    apple.addCertificate('BB22', 100);
    const revoked = () => apple.asked('revoke').length > 0;
    apple.after = call => { if (call.startsWith('revoke')) throw new Error('connection lost'); };
    apple.shorten = (call, answer) => { if (call === 'listCertificates' && revoked()) answer.certificates = []; };
    await expect(provision()).rejects.toMatchObject({ code: 'CERT_NOT_CHECKED' });
    expect(apple.asked('submitCSR')).toHaveLength(1);
    expect(apple.asked('revoke')).toEqual(['revoke BB22']);
  });
});

describe('an App ID', () => {
  it('that belongs to someone else is not kept', async () => {
    apple.before = call => { if (call.startsWith('createAppId')) { apple.before = () => {}; throw appleRefusal(9401, 'not available'); } };
    await expect(provision()).rejects.toMatchObject({ code: 'APP_ID_CONFLICT' });
  });

  it('is not taken for one of someone else when only the answer was lost', async () => {
    apple.listsLateMs = 3 * MINUTE;
    breakFirst('createAppId', 'gets no answer');
    for (let i = 0; i < 2; i++) await expect(provision()).rejects.toMatchObject({ code: 'APP_ID_NOT_LISTED' });
    vi.setSystemTime(Date.now() + 4 * MINUTE);
    await untilItWorks(provision);
    expect(new Set(apple.asked('createAppId')).size).toBe(1);
    expect(db.countAppIdsCreatedSince(account.id, 'TEAM', inDays(-7))).toBe(1);
  });
});

describe('what an answer means', () => {
  const reply = (status: number, text: string) => {
    const send = vi.fn(async () => ({ status, text }));
    const session = { cookies: [], sessionToken: 'token', scnt: '', sessionId: 'id' };
    return { send, client: new AppleDeveloperServicesClient(session, undefined, { retryDelayMs: 0, getHeaders: async () => ({}), send }) };
  };
  const answer = (content: object) => plist.build(content as any);

  it.each([
    ['result code 0', 200, answer({ resultCode: 0 }), 'yes'], ['the part that was asked for', 200, answer({ certRequest: { serialNum: '1' } }), 'yes'],
    ['neither', 200, answer({ creationTimestamp: 'now' }), 'none'], ['a web page', 200, '<html><body>Sorry</body></html>', 'none'], ['nothing', 200, '', 'none'],
    ['a fault at Apple, whatever it holds', 503, answer({ resultCode: 0 }), 'none'], ['too many requests', 429, '', 'none'],
    ['a refusal', 200, answer({ resultCode: 7460, userString: 'No room' }), 'no'], ['an ended session', 401, '', 'never asked'],
    ['an ended session, said in words', 200, answer({ resultCode: 1100, userString: 'Your session has expired. Please log in.' }), 'never asked'],
    ['a yes written as text', 200, answer({ resultCode: '0' }), 'yes'], ['a refusal written as text', 200, answer({ resultCode: '7460', userString: 'No room' }), 'no'],
    ...['""', '" "', '"unavailable"', 'null', 'false', '[]', '{}', '0.5'].map((result) => [`a result nobody can read beside the part that was asked for: ${result}`, 200, `{"resultCode":${result},"certRequest":{"serialNum":"1"}}`, 'none'] as [string, number, string, string]),
  ])('%s', async (_name, status, text, meaning) => {
    const { client, send } = reply(status, text);
    const error = await client.submitCSR('TEAM', 'csr').then(() => null, reason => reason);
    expect([error === null && 'yes', didAppleRefuse(error) && 'no', wasNeverAsked(error) && 'never asked'].filter(Boolean)).toEqual(meaning === 'none' ? [] : [meaning]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  const lists: Array<[string, (client: AppleDeveloperServicesClient) => Promise<unknown[]>]> = [
    ['certificates', (client) => client.listCertificates('TEAM')], ['devices', (client) => client.listDevices('TEAM')],
    ['appIds', (client) => client.listAppIds('TEAM')], ['provisioningProfiles', (client) => client.listProvisioningProfiles('TEAM')],
  ];
  it.each(lists.flatMap(([name, list]) => ['""', '"none"', '{}', '0', 'null', '[null]', '["one"]', '[[]]'].map((content) => [name, content, list] as const)))('something else in place of the %s is no answer: %s', async (name, content, list) => {
    await expect(list(reply(200, `{"resultCode":0,"${name}":${content}}`).client)).rejects.toMatchObject({ code: 'APPLE_NO_ANSWER' });
  });
  it.each(lists)('a list of %s that is empty or left out beside a yes is one', async (name, list) => {
    expect([await list(reply(200, answer({ resultCode: 0, [name]: [] })).client), await list(reply(200, answer({ resultCode: 0 })).client)]).toEqual([[], []]);
  });

  it('a day nobody can read takes no certificate off the list', async () => {
    const text = '<plist version="1.0"><dict><key>resultCode</key><integer>0</integer><key>certificates</key><array><dict><key>serialNumber</key><string>5E01</string><key>expirationDate</key><date>soon</date></dict></array></dict></plist>';
    expect(await reply(200, text).client.listCertificates('TEAM')).toEqual([expect.objectContaining({ serialNumber: '5E01', expirationDate: '' })]);
  });

  it.each<[string, object, (client: AppleDeveloperServicesClient) => Promise<unknown>]>([
    ['a device without a number', { device: { deviceId: ' ' } }, (client) => client.registerDevice('TEAM', '1', 'A')],
    ['a device whose number is none', { device: { deviceId: {} } }, (client) => client.registerDevice('TEAM', '1', 'A')],
    ['an App ID whose number is none', { appId: { appIdId: [] } }, (client) => client.createAppId('TEAM', 'a', 'A')],
    ['a profile that is none', { provisioningProfile: { encodedProfile: {} } }, (client) => client.downloadProvisioningProfile('TEAM', '1')],
  ])('%s is no answer', async (_what, content, ask) => {
    await expect(ask(reply(200, JSON.stringify({ resultCode: 0, ...content })).client)).rejects.toMatchObject({ code: 'APPLE_NO_ANSWER' });
  });

  it('only a question is asked again', async () => {
    for (const [ask, times] of [
      [(client: AppleDeveloperServicesClient) => client.listCertificates('TEAM'), 3],
      // It makes the profile when there is none, so ProfileManager looks at the list before it asks again.
      [(client: AppleDeveloperServicesClient) => client.downloadProvisioningProfile('TEAM', '1'), 1],
      [(client: AppleDeveloperServicesClient) => client.submitCSR('TEAM', 'csr'), 1], [(client: AppleDeveloperServicesClient) => client.revokeCertificate('TEAM', '1'), 1],
      [(client: AppleDeveloperServicesClient) => client.createAppId('TEAM', 'a', 'A'), 1], [(client: AppleDeveloperServicesClient) => client.deleteAppId('TEAM', '1'), 1],
      [(client: AppleDeveloperServicesClient) => client.registerDevice('TEAM', '1', 'A'), 1], [(client: AppleDeveloperServicesClient) => client.deleteProvisioningProfile('TEAM', '1'), 1],
    ] as const) {
      const { client, send } = reply(503, '');
      await expect(ask(client)).rejects.toMatchObject({ code: 'APPLE_NO_ANSWER' });
      expect(send).toHaveBeenCalledTimes(times);
    }
  });

  it('and not at once when Apple had too many', async () => {
    const { client, send } = reply(429, '');
    await expect(client.listCertificates('TEAM')).rejects.toMatchObject({ code: 'APPLE_NO_ANSWER' });
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('what kind of account it is', () => {
  const free = { name: 'Xcode Free Provisioning Program' };
  it.each([
    ['one membership with "free" in its name', 'Individual', [free], 'free'],
    ['the same with the word developer', 'Individual', [{ name: 'Apple Developer Program (Free)' }], 'free'],
    ['two memberships', 'Individual', [free, free], 'unknown'],
    ['a free one beside a paid one', 'Individual', [free, { name: 'Apple Developer Program' }], 'unknown'],
    ['no membership', 'Individual', [], 'unknown'], ['a membership without a name', 'Individual', [{}], 'unknown'],
    ['free only in another field', 'Individual', [{ membershipType: 'free' }], 'unknown'],
    ['a company Apple calls free', 'Company/Organization', [free], 'unknown'], ['a kind of team nobody knows', undefined, [free], 'unknown'],
    ['a university', 'Individual', [{ name: 'iOS Developer University Program' }], 'unknown'],
    ['a person who pays', 'Individual', [{ name: 'Apple Developer Program' }], 'paid'],
    ['the same with a type beside it', 'Individual', [{ membershipType: 'Individual', name: 'Apple Developer Program' }], 'paid'],
    ['a company that pays', 'Company/Organization', [{ name: 'Apple Developer Enterprise Program' }], 'paid'],
  ])('%s', (_name, type, memberships, expected) => {
    expect(accountTypeOf({ teamId: 'TEAM', name: 'Team', status: 'active', type: type as string, memberships })).toBe(expected);
  });

  it.each([[[{}]], [[{ membershipType: 'Individual', name: 'Apple Developer Program' }]], [[]], [[{ name: 'iOS Developer University Program' }]]])('nothing of another tool is given up for %j', async memberships => {
    apple.addCertificate('AA11');
    apple.addCertificate('BB22');
    apple.teams = [{ ...apple.teams[0], memberships }];
    await expect(provision()).rejects.toThrow(/that SideLink did not make/);
    expect(apple.asked('revoke')).toEqual([]);
    expect(db.getAppleAccount(account.id)!.accountType).not.toBe('free');
  });
});

describe('nobody knows what is on the list, and that is not the same as not being on it', () => {
  const UNKNOWN = {
    'the session is over': [() => new ProvisioningError('APPLE_SESSION_EXPIRED', 'Your Apple session has expired.'), 'APPLE_SESSION_EXPIRED'],
    'its own helper fails': [() => new AppleRuntimeError('The identity program took too long'), 'APPLE_RUNTIME_ERROR'],
    'Apple does not answer': [() => new Error('connection lost'), null],
  } as const;
  const whys = Object.keys(UNKNOWN) as Array<keyof typeof UNKNOWN>;
  const chosen = () => db.getBundleIdMapping(account.id, 'TEAM', 'phone-1', 'com.example.notes')?.effectiveBundleId;

  it.each(whys)('Apple calls the App ID taken, then %s: SideLink keeps the bundle ID it chose, and uses up no other', async (why) => {
    const [failure, code] = UNKNOWN[why];
    await provision();
    const before = chosen();
    // Apple has it, and SideLink has lost its own record of it.
    db.prepare('DELETE FROM app_ids').run();
    db.prepare('DELETE FROM app_id_creations').run();
    let lists = 0;
    apple.shorten = (call, answer) => { if (call === 'listAppIds') answer.appIds = []; };
    apple.before = call => { if (call === 'listAppIds' && ++lists > 1) throw failure(); };
    await expect(provision()).rejects.toMatchObject({ code: code ?? 'APP_ID_NOT_LISTED' });
    expect(chosen()).toBe(before);
    apple.before = () => {};
    apple.shorten = () => {};
    await provision();
    expect(chosen()).toBe(before);
    expect(apple.appIds).toHaveLength(1);
  });

  it('Apple calls it taken and its list came without it: it belongs to somebody else, so SideLink chooses again', async () => {
    await provision();
    db.prepare('DELETE FROM app_ids').run();
    db.prepare('DELETE FROM app_id_creations').run();
    apple.shorten = (call, answer) => { if (call === 'listAppIds') answer.appIds = []; };
    await expect(provision()).rejects.toMatchObject({ code: 'APP_ID_CONFLICT' });
    expect(chosen()).toBeUndefined();
  });

  it.each(whys)('Apple gave no answer about a device, then %s', async (why) => {
    const [failure, code] = UNKNOWN[why];
    let lists = 0;
    apple.after = call => { if (call === 'registerDevice') throw new Error('connection lost'); };
    apple.before = call => { if (call === 'listDevices' && ++lists > 1) throw failure(); };
    await expect(provision()).rejects.toMatchObject({ code: code ?? 'DEVICE_NOT_LISTED' });
  });
});

it.each([[1100, true], [11001, false], [21100, false]])('Apple refuses with the number %i: the session is over, %s', (code, isOver) => {
  expect(wasNeverAsked(appleRefusal(code, 'Something'))).toBe(isOver);
  expect(didAppleRefuse(appleRefusal(code, 'Something'))).toBe(!isOver);
});
