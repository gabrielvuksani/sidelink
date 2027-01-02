// What the random games in certificate-play.test.ts have found, each as the smallest story that shows
// it. The number of the game stands beside it. Apple and the phone are made up, the rest is real.
// Three stories need more than this file has. 30288 signs in again in the middle of a job, see
// one-line-at-apple.test.ts. 50077 has two apps and the scheduler, see certificate-waits.test.ts.
// 160, 20026 and 40021 go on until somebody has read Today, see one-door.test.ts.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { beginUse, endUse } from '../src/server/apple/apple-line';
import { CertificateManager, certificateWait } from '../src/server/apple/certificate-manager';
import { ProvisioningService } from '../src/server/services/provisioning-service';
import type { Database } from '../src/server/state/database';
import type { AppleAccount } from '../src/shared/types';
import { appleRefusal, FakeApple } from './support/fake-apple';
import { openQuickly } from './support/quick-database';
import { reuseKeys } from './support/quick-keys';
import { letAnswersIn } from './support/time';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const TEAM = 'TEAM';
const logs = { info() {}, warn() {}, error() {}, debug() {} } as any;
reuseKeys();

let root: string;
let db: Database;
let apple: FakeApple;
let account: AppleAccount;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-in-words-'));
  db = openQuickly(path.join(root, 'test.sqlite'));
  apple = new FakeApple();
  account = db.getAppleAccount(db.upsertAppleAccount({ appleId: 'owner@example.com', teamId: TEAM, teamName: 'Personal', accountType: 'free', status: 'active', passwordEncrypted: 'x', cookiesJson: '[]' }))!;
});
afterEach(async () => {
  db.close();
  vi.useRealTimers();
  fs.rmSync(root, { recursive: true, force: true });
  await letAnswersIn();
});

const pass = (ms: number) => { vi.setSystemTime(Date.now() + ms); };
const at = (ms: number) => new Date(Date.now() + ms).toISOString();
const manager = () => new CertificateManager(db, apple.overNetwork(), logs);
/** One install, or a renewal of an app that lasts until `mustOutlast`. */
const sign = (name: string, mustOutlast?: string) => new ProvisioningService(db, logs).provision(apple.overNetwork(), account, 'phone-1', 'Phone', `com.example.${name}`, name, undefined, [],
  { bundleIdStrategy: 'deterministic', requireExpiryAfter: mustOutlast });
const inUse = () => db.getActiveCertificate(account.id, TEAM)!;
const changes = () => apple.calls.filter(call => /^(submitCSR|revoke)/.test(call));
const isAtApple = (serial: string) => apple.certificates.some(cert => cert.serialNumber === serial);
const lose = (...calls: string[]) => (call: string) => { if (calls.some(start => call.startsWith(start))) throw new Error('connection lost'); };

/** Two certificates of SideLink: the first has `left` days left, the one that replaced it has `days`. */
async function replaced(days: number, left = 4) {
  apple.certificateDays = left;
  const first = (await sign('notes')).certificate;
  // It was made long ago.
  db.prepare('UPDATE certificates SET created_at = ?').run(at(-361 * DAY));
  apple.certificateDays = days;
  const next = await manager().ensureCertificate(account.id, TEAM);
  expect(next.id).not.toBe(first.id);
  apple.calls = [];
  return { first, next };
}

describe('SideLink looks at Apple’s list before it decides', () => {
  // 40224. Apple never said whether it ended this one, and its list said nothing for a while. So SideLink
  // took it for gone. Then it asked for a third one, although the list would have shown the second.
  it('a certificate it took for gone is used again, and no other is asked for', async () => {
    const { first, next } = await replaced(30);
    apple.before = lose('revoke');
    apple.shorten = (_call, answer) => { if (answer.certificates) answer.certificates = []; };
    await expect(manager().rotate(account.id, TEAM)).rejects.toMatchObject({ code: 'CERT_NOT_CHECKED' });
    pass(6 * MINUTE);
    await manager().settle(account.id, TEAM);
    expect(inUse().id).toBe(first.id);

    apple.before = () => {};
    apple.shorten = () => {};
    pass(DAY);
    apple.calls = [];
    const { certificate } = await sign('notes', first.expiresAt);
    expect(certificate.id).toBe(next.id);
    expect(changes()).toEqual([]);
  });

  // What both stories have in common. Nobody has told SideLink that this one is gone, and it made a profile for nothing first.
  it('the list is read before anything is made, so nothing is made with a certificate that is gone', async () => {
    await sign('notes');
    pass(HOUR);
    apple.certificates = [];
    apple.addCertificate('AA11');
    apple.calls = [];
    const { certificate } = await sign('trail');
    const asked = apple.calls.filter(call => /^(listCertificates|submitCSR|revoke|profile)/.test(call)).map(call => call.split(' ')[0]);
    expect(asked).toEqual(['listCertificates', 'submitCSR', 'listCertificates', 'profile']);
    expect(isAtApple(certificate.serialNumber)).toBe(true);
  });

  // 20247. Apple made a profile and the answer got lost. Then another tool ended the certificate in it. The
  // next try got that old profile, and SideLink took it as proof that the certificate is there.
  it('an older profile proves nothing: the app is not signed with a certificate that is gone', async () => {
    const { certificate } = await sign('notes');
    apple.after = lose('profile');
    await expect(sign('trail')).rejects.toThrow();
    apple.after = () => {};
    pass(HOUR);
    apple.addCertificate('AA11');
    apple.certificates = apple.certificates.filter(cert => cert.serialNumber !== certificate.serialNumber);
    const now = await sign('trail');
    expect(isAtApple(now.certificate.serialNumber)).toBe(true);
    expect(now.certificate.id).not.toBe(certificate.id);
  });

  it.each([
    ['is empty', () => { apple.shorten = (_call, answer) => { if (answer.certificates) answer.certificates = []; }; }],
    ['gets no answer', () => { apple.before = lose('listCertificates'); }],
  ])('and when the list %s, only a profile that Apple makes now is proof', async (_name, hide) => {
    const { certificate } = await sign('notes');
    apple.after = lose('profile');
    await expect(sign('trail')).rejects.toThrow();
    apple.after = () => {};
    hide();
    // It is there, so the app is signed with it.
    expect((await sign('trail')).certificate.id).toBe(certificate.id);
    expect(changes()).toEqual(['submitCSR']);

    apple.certificates = [];
    apple.addCertificate('AA11');
    db.prepare('DELETE FROM provisioning_profiles').run();
    await expect(sign('trail').then(() => 'signed')).rejects.toThrow(/without the certificate|no longer shows/);
  });
});

// 289. Another tool ended the newest of two, and Apple's list had an entry without a number, so nothing was certain. Somebody was
// asked to replace the certificate, although the older one works and the list shows it.
it('of two certificates the one that Apple shows is used, and nobody is asked to do anything', async () => {
  const { first, next } = await replaced(300);
  apple.certificates = apple.certificates.filter(cert => cert.serialNumber !== next.serialNumber);
  apple.addCertificate('AA11');
  apple.shorten = (_call, answer) => { if (answer.certificates) answer.certificates = answer.certificates.map((cert: any) => (cert.serialNumber === 'AA11' ? { ...cert, serialNumber: '', certificateId: '' } : cert)); };
  // It is about to end, and SideLink has asked for the next one today already.
  db.saveCertificateTries(account.id, TEAM, { lastAt: at(-HOUR), count: 1, profilesEndAt: null });
  for (const name of ['trail', 'radio']) expect((await sign(name)).certificate.id).toBe(first.id);
  expect(changes()).toEqual([]);
  // The other one is used again as soon as Apple shows it.
  expect(inUse().id).toBe(first.id);
  db.noteCertificateSeen(next.id);
  expect(inUse().id).toBe(next.id);
});

// The same once more, and SideLink has not asked for the next one today. The older one is about to end, so it goes as always.
it('of two certificates the one that Apple shows gives way early when it is about to end, as any other does', async () => {
  const { first, next } = await replaced(300);
  apple.certificates = apple.certificates.filter(cert => cert.serialNumber !== next.serialNumber);
  apple.addCertificate('AA11');
  apple.shorten = (_call, answer) => { if (answer.certificates) answer.certificates = answer.certificates.map((cert: any) => (cert.serialNumber === 'AA11' ? { ...cert, serialNumber: '', certificateId: '' } : cert)); };
  const { certificate } = await sign('trail');
  expect(changes()).toEqual(['submitCSR', `revoke ${first.serialNumber}`, 'submitCSR']);
  expect(isAtApple(certificate.serialNumber)).toBe(true);
  expect(isAtApple('AA11')).toBe(true);
});

// 199. Apple's list was empty and it gave no profile, so nobody knows about either of the two. SideLink went on with the older one,
// and because the app lasts as long as that, it asked for a third.
it('of two certificates that Apple does not show neither is better, and no other is asked for', async () => {
  const { first, next } = await replaced(300);
  apple.before = call => { if (call.startsWith('profile')) throw appleRefusal(4321, 'No profile now'); };
  apple.shorten = (_call, answer) => { if (answer.certificates) answer.certificates = []; };
  const lastsAsLong = new Date(Date.parse(first.expiresAt) + 999).toISOString();
  await expect(sign('trail', lastsAsLong)).rejects.toThrow(/^Apple no longer shows SideLink’s signing certificate/);
  expect(changes()).toEqual([]);
  expect(inUse().id).toBe(next.id);
  // As soon as Apple answers as usual it goes on, with the one that lasts longer.
  apple.before = () => {};
  apple.shorten = () => {};
  apple.profileDays = 300;
  expect((await sign('trail', lastsAsLong)).certificate.id).toBe(next.id);
  expect(changes()).toEqual([]);
});

// Found on the way: every try looks now, so an old list must do no harm.
it('a list from before it was made does not end a new certificate', async () => {
  apple.addCertificate('AA11');
  const { certificate } = await sign('notes');
  apple.calls = [];
  apple.shorten = (_call, answer) => { if (answer.certificates) answer.certificates = answer.certificates.filter((cert: any) => cert.serialNumber === 'AA11'); };
  pass(2 * MINUTE);
  expect((await sign('trail')).certificate.id).toBe(certificate.id);
  expect(changes()).toEqual([]);
  // Not when somebody replaces it and the answer gets lost either.
  apple.before = lose('revoke');
  await expect(manager().rotate(account.id, TEAM)).rejects.toThrow(/^Apple did not say whether it ended the old signing certificate/);
  expect(changes()).toEqual([`revoke ${certificate.serialNumber}`]);
  expect(isAtApple(certificate.serialNumber)).toBe(true);
  // After five minutes it counts.
  pass(4 * MINUTE);
  await manager().settle(account.id, TEAM);
  expect(db.getActiveCertificate(account.id, TEAM)).toBeNull();
});

// 148. Once a day SideLink asks for the next certificate early. Apple said no, and with that a wait began
// that all apps share. It also stopped this very try, which only needed the older certificate to go.
it('a try is not stopped by the wait that it began itself', async () => {
  const { first, next } = await replaced(12);
  // More than half of its time is over, so SideLink looks for the next one.
  db.prepare('UPDATE certificates SET created_at = ? WHERE id = ?').run(at(-20 * DAY), next.id);
  apple.profileDays = 365;
  apple.profilesEndWithCertificate = true;
  db.prepare('DELETE FROM provisioning_profiles').run();
  apple.profiles.clear();
  apple.before = call => { if (call === 'submitCSR') throw appleRefusal(1234, 'Not now'); };
  // The app lasts as long as the first certificate. A certificate has whole seconds here, and a profile has not.
  const { certificate, profile } = await sign('notes', new Date(Date.parse(first.expiresAt) + 999).toISOString());
  expect(changes()).toEqual(['submitCSR', `revoke ${first.serialNumber}`]);
  expect(certificate.id).toBe(next.id);
  expect(Date.parse(profile.expiresAt)).toBeGreaterThan(Date.parse(first.expiresAt));
});

// 30486 and 40227. Two people renew the same app in the same moment. It lasts as long as Apple allows then,
// and SideLink blamed an older certificate. There was none, and every app waited for it.
it('an older certificate is only blamed when there is one', async () => {
  const { profile } = await sign('notes');
  await expect(sign('notes', profile.expiresAt)).rejects.toThrow(/^Apple only offered a profile that does not last longer than the one in use\. Nothing was installed\. Try again later\.$/);
  expect(certificateWait(db, account.id, TEAM, profile.expiresAt)).toBeNull();
  expect(changes()).toEqual(['submitCSR']);
});

// 40337. An app was renewed twice in one moment, so it could not last longer. SideLink blamed its older certificate and ended it.
// The profile lasts seven days, and that certificate ended sooner or later than that, so nothing got better. An app signed with it may stop.
it.each([4, 10])('an older certificate with %i days left stays when it is not what ends a profile of seven days', async (left) => {
  const { first } = await replaced(300, left);
  const { profile } = await sign('notes');
  await expect(sign('notes', profile.expiresAt)).rejects.toThrow(/^Apple only offered a profile that does not last longer/);
  expect(changes()).toEqual([]);
  expect(isAtApple(first.serialNumber)).toBe(true);
});

// 20014. Two apps are renewed together, and both need the same place at Apple. The certificate in it carries the first one right now.
it('a certificate that carries another app at this moment stays, and the sentence promises no time', async () => {
  const { certificate } = await sign('notes');
  const soon = at(7 * DAY);
  db.prepare('UPDATE certificates SET expires_at = ?, created_at = ?').run(soon, at(-358 * DAY));
  apple.slots = 1;
  apple.calls = [];
  beginUse('a job', account.id, 'Notes').certificateId = certificate.id;
  await expect(sign('trail', soon)).rejects.toThrow(/^Apple has no room for another certificate, and SideLink is installing Notes with the one it has\. Try again later\.$/);
  endUse('a job');
  expect(changes()).toEqual(['submitCSR']);
  expect(isAtApple(certificate.serialNumber)).toBe(true);
});
