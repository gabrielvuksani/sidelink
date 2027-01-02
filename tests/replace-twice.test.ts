// Someone presses Replace, waits, and presses it again. What is really at Apple
// decides its answers, a fault decides what of them arrives. After each step the
// page and the database have to agree with what Apple has said so far.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CertificateManager } from '../src/server/apple';
import { ProvisioningService } from '../src/server/services/provisioning-service';
import { listAppleCertificates } from '../src/server/services/shared-backend';
import type { Database } from '../src/server/state/database';
import { certificateStatus } from '../src/client/src/lib/plain-words';
import { isCertificateOver } from '../src/shared/certificate';
import type { AppleAccount } from '../src/shared/types';
import { appleRefusal, FakeApple } from './support/fake-apple';
import { openQuickly } from './support/quick-database';
import { reuseKeys } from './support/quick-keys';
import { letAnswersIn } from './support/time';

const MINUTE = 60_000;
const DAY = 1440 * MINUTE;
const inDays = (days: number) => new Date(Date.now() + days * DAY).toISOString();
const logs = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as any;

let root: string;
let db: Database;
let apple: FakeApple;
let account: AppleAccount;
let app: string;
/** What Apple last said about a certificate, by its serial number. A lost answer to "end this one" leaves nothing of that. */
let said: Map<string, 'there' | 'gone'>;

reuseKeys();

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-twice-'));
  db = openQuickly(path.join(root, 'test.sqlite'));
  apple = new FakeApple();
  apple.slots = 1;
  said = new Map();
  account = db.getAppleAccount(db.upsertAppleAccount({ appleId: 'owner@example.com', teamId: 'TEAM', teamName: 'Personal', accountType: 'free', status: 'active', passwordEncrypted: 'x', cookiesJson: '[]' }))!;
  db.saveIpa({ id: 'ipa', filename: 'a.ipa', originalName: 'a.ipa', filePath: 'a.ipa', fileSize: 1, bundleId: 'com.a', bundleName: 'A', bundleVersion: '1', bundleShortVersion: '1', minOsVersion: null, iconData: null, entitlements: {}, warnings: [], extensions: [], uploadedAt: inDays(0) });
  const { certificate } = await provision();
  app = db.upsertInstalledApp({ ipaId: 'ipa', accountId: account.id, deviceUdid: 'phone-1', status: 'active', bundleId: 'com.a', originalBundleId: 'com.a', appName: 'A', appVersion: '1', certificateId: certificate.id, profileId: 'p', signedIpaPath: '', installedAt: inDays(0), expiresAt: inDays(6), installRecipe: null });
});
afterEach(async () => {
  db.close();
  vi.useRealTimers();
  fs.rmSync(root, { recursive: true, force: true });
  await letAnswersIn();
});

const service = () => new ProvisioningService(db, logs);
const provision = () => service().provision(apple.overNetwork(), account, 'phone-1', 'Phone', 'com.example.notes', 'Notes', undefined, [], { bundleIdStrategy: 'randomized' });
const replace = () => new CertificateManager(db, apple.overNetwork(), logs).rotate(account.id, 'TEAM');
/** The certificates as the page Apple Account gets them. */
const canReplace = (cert: Parameters<typeof certificateStatus>[0]) => !isCertificateOver(cert);
const page = () => listAppleCertificates({ db, appleAccounts: { list: () => [account] } } as any);

const LISTS = {
  'shows what is there': (certs: any[]) => certs,
  'is empty': () => [],
  'has entries without a name': (certs: any[]) => certs.map(({ serialNumber: _serial, certificateId: _id, certContent: _content, ...rest }) => rest),
  'does not come': () => undefined,
} as const;
type List = keyof typeof LISTS;

/** Every answer passes here before SideLink gets it. */
function listen(list: List) {
  apple.shorten = (call, answer) => {
    if (call.startsWith('revoke ')) said.set(call.slice(7), answer.resultCode === 0 || answer.resultCode === 7252 ? 'gone' : 'there');
    // With one place a new certificate means that no other is left.
    if (call === 'submitCSR' && answer.resultCode === 0 && apple.slots === 1) for (const { serialNumber } of page()) said.set(serialNumber, 'gone');
    if (call !== 'listCertificates') return;
    answer.certificates = LISTS[list](answer.certificates);
    if (list !== 'shows what is there' || answer.certificates.length === 0) return;
    const shown = answer.certificates.map((cert: any) => cert.serialNumber);
    for (const { serialNumber } of page()) said.set(serialNumber, shown.includes(serialNumber) ? 'there' : 'gone');
  };
}

const ANSWERS = ['arrives', 'is a refusal', 'is lost, and so was the request', 'is lost, but Apple did it'] as const;
type Answer = typeof ANSWERS[number];

/** Presses Replace while Apple's answer to "end this one" goes this way. */
async function press(answer: Answer): Promise<void> {
  const isRevoke = (call: string) => call.startsWith('revoke');
  const lose = (call: string) => { said.delete(call.slice(7)); throw new Error('connection lost'); };
  apple.before = call => {
    if (isRevoke(call) && answer === 'is a refusal') throw appleRefusal(1234, 'Not now');
    if (isRevoke(call) && answer === 'is lost, and so was the request') lose(call);
  };
  apple.after = call => { if (isRevoke(call) && answer === 'is lost, but Apple did it') lose(call); };
  await replace().catch(() => {});
  apple.before = () => {};
  apple.after = () => {};
}

const WAITS = {
  'at once': async () => {},
  'six minutes later': async () => { vi.setSystemTime(Date.now() + 6 * MINUTE); },
  'six minutes later, after the check in the background': async () => { vi.setSystemTime(Date.now() + 6 * MINUTE); await inBackground(); },
  'a day later, after the check and a renewal': async () => {
    vi.setSystemTime(Date.now() + 6 * MINUTE);
    await inBackground();
    vi.setSystemTime(Date.now() + DAY);
    await provision().catch(() => {});
  },
} as const;
/** What the scheduler does with a certificate that is in doubt. */
async function inBackground() {
  for (const { accountId, teamId } of db.listCertificatesInDoubt()) await service().checkCertificates(apple.overNetwork(), accountId, teamId).catch(() => {});
}

function expectToAgree(step: string) {
  const shown = page();
  for (const cert of shown) {
    const about = `${step}: ${cert.serialNumber}, Apple said ${said.get(cert.serialNumber) ?? 'nothing'}`;
    const word = said.get(cert.serialNumber);
    if (word === 'gone') expect([certificateStatus(cert), canReplace(cert)], about).toEqual(['Ended early', false]);
    else expect([certificateStatus(cert) === 'Ended early', canReplace(cert)], about).toEqual([false, true]);
  }
  const inUse = db.getActiveCertificate(account.id, 'TEAM');
  if (inUse) expect(said.get(inUse.serialNumber), `${step}: in use`).not.toBe('gone');
  const signedWith = shown.find(cert => cert.id === db.getInstalledApp(app)!.certificateId)!;
  if (said.has(signedWith.serialNumber)) expect(db.getInstalledApp(app)!.certificateEndedAt !== null, `${step}: the app may not open`).toBe(said.get(signedWith.serialNumber) === 'gone');
}

/** What a person does who goes by the message. */
async function untilItWorks(): Promise<Awaited<ReturnType<typeof provision>>> {
  let last = '';
  for (let attempt = 0; attempt < 12; attempt++) {
    try { return await provision(); } catch (error) {
      last = (error as Error).message;
      if (/replace the certificate/i.test(last)) await press('arrives');
      vi.setSystemTime(Date.now() + 2 * MINUTE);
    }
  }
  throw new Error(`It never ended. The last message: ${last}`);
}

const rows = (['is still there', 'is gone'] as const).flatMap(truth => (Object.keys(LISTS) as List[]).flatMap(list => ANSWERS.flatMap(first =>
  (Object.keys(WAITS) as Array<keyof typeof WAITS>).flatMap(wait => ANSWERS.map(second => [truth, list, first, wait, second] as const)))));

describe('Replace, pressed twice', () => {
  it.each(rows)('the certificate %s, the list %s, the first answer %s, then %s the second %s', async (truth, list, first, wait, second) => {
    if (truth === 'is gone') apple.certificates = [];
    listen(list);

    await press(first);
    expectToAgree('after the first press');
    await WAITS[wait]();
    expectToAgree('after the wait');
    // Without a button nobody can press it.
    if (page().some(canReplace)) await press(second);
    expectToAgree('after the second press');

    listen('shows what is there');
    const { certificate, profile } = await untilItWorks();
    expectToAgree('in the end');
    expect(apple.certificates.map(cert => cert.serialNumber)).toEqual([certificate.serialNumber]);
    expect(Buffer.from(profile.profileData, 'base64').toString()).toContain(new crypto.X509Certificate(certificate.certificatePem).raw.toString('base64').slice(0, 40));
  });
});

describe('one lost answer, and nobody presses again', () => {
  const lost = ANSWERS.filter(answer => answer.startsWith('is lost'));
  const waits = ['six minutes later, after the check in the background', 'a day later, after the check and a renewal'] as const;

  // With a second place Apple has room for a new one, so nothing there says that the old one is left.
  it.each([1, 2].flatMap(places => (Object.keys(LISTS) as List[]).flatMap(list => lost.flatMap(answer => waits.map(wait => [places, list, answer, wait] as const)))))(
    'leaves no old certificate behind at Apple: %i places, the list %s, the answer %s, %s', async (places, list, answer, wait) => {
      apple.slots = places;
      listen(list);
      await press(answer);
      await WAITS[wait]();
      await provision().catch(() => {});
      listen('shows what is there');
      const { certificate } = await untilItWorks();
      expect(apple.certificates.map(cert => cert.serialNumber)).toEqual([certificate.serialNumber]);
      expect(page().filter(canReplace).map(cert => cert.serialNumber)).toEqual([certificate.serialNumber]);
    });

  it.each([1, 2])('stops when the question asked once more gets no answer either: %i places at Apple', async (places) => {
    const old = db.getActiveCertificate(account.id, 'TEAM')!;
    apple.slots = places;
    listen('is empty');
    await press('is lost, and so was the request');
    await WAITS['six minutes later, after the check in the background']();
    apple.before = call => { if (call.startsWith('revoke')) throw new Error('connection lost'); };
    apple.calls = [];
    // The second try comes too soon to know more, so it does not ask Apple again.
    for (let attempt = 0; attempt < 2; attempt++) await expect(provision()).rejects.toMatchObject({ code: 'CERT_NOT_CHECKED' });
    expect(apple.asked('revoke')).toHaveLength(1);
    expect(apple.asked('submitCSR')).toEqual([]);
    apple.before = () => {};
    listen('shows what is there');
    const { certificate } = await untilItWorks();
    expect(apple.certificates.map(cert => cert.serialNumber)).toEqual([certificate.serialNumber]);
    expect(page().filter(cert => !canReplace(cert)).map(cert => cert.serialNumber)).toEqual(certificate.id === old.id ? [] : [old.serialNumber]);
  });

  it('keeps the old one when Apple refuses to end it, and asks for no other', async () => {
    const old = db.getActiveCertificate(account.id, 'TEAM')!;
    apple.slots = 2;
    listen('is empty');
    await press('is lost, and so was the request');
    await WAITS['six minutes later, after the check in the background']();
    expect(db.getActiveCertificate(account.id, 'TEAM')).toBeNull();
    expect(db.getInstalledApp(app)!.certificateEndedAt).toBeTruthy();
    apple.before = call => { if (call.startsWith('revoke')) throw appleRefusal(1234, 'Not now'); };
    apple.calls = [];
    listen('shows what is there');
    expect((await provision()).certificate.id).toBe(old.id);
    expect(apple.asked('submitCSR')).toEqual([]);
    expect(db.getInstalledApp(app)!.certificateEndedAt).toBeNull();
  });
});
