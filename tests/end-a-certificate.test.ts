// Every place where SideLink asks Apple to end a certificate, every answer Apple can
// give, and every list it can show right after. What SideLink asks Apple for next is
// written out below, and is compared with what the made-up Apple really got.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CertificateManager } from '../src/server/apple';
import { ProvisioningService } from '../src/server/services/provisioning-service';
import type { Database } from '../src/server/state/database';
import { AppleRuntimeError, ProvisioningError } from '../src/server/utils/errors';
import type { AppleAccount } from '../src/shared/types';
import { appleRefusal, FakeApple } from './support/fake-apple';
import { openQuickly } from './support/quick-database';
import { reuseKeys } from './support/quick-keys';
import { letAnswersIn } from './support/time';

const MINUTE = 60_000;
const DAY = 1440 * MINUTE;
const inDays = (days: number) => new Date(Date.now() + days * DAY).toISOString();
const logs = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as any;
const THEIRS = 'AC001';

let root: string;
let db: Database;
let apple: FakeApple;
let account: AppleAccount;

const firstKeyAgain = reuseKeys();
beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-end-'));
  db = openQuickly(path.join(root, 'test.sqlite'));
  apple = new FakeApple();
  account = db.getAppleAccount(db.upsertAppleAccount({ appleId: 'owner@example.com', teamId: 'TEAM', teamName: 'Personal', accountType: 'free', status: 'active', passwordEncrypted: 'x', cookiesJson: '[]' }))!;
});
afterEach(async () => {
  db.close();
  vi.useRealTimers();
  fs.rmSync(root, { recursive: true, force: true });
  await letAnswersIn();
});

const provision = (options = {}) => new ProvisioningService(db, logs).provision(apple.overNetwork(), account, 'phone-1', 'Phone', 'com.example.notes', 'Notes', undefined, [], { bundleIdStrategy: 'randomized', ...options });
const replace = () => new CertificateManager(db, apple.overNetwork(), logs).rotate(account.id, 'TEAM');
const isRevoke = (call: string) => call.startsWith('revoke');
const rowOf = (serial: string) => db.listCertificateOwnership(account.id).find(own => own.serialNumber === serial)!;
const later = (ms: number) => { vi.setSystemTime(Date.now() + ms); };

function leave(serial: string, days: number) {
  apple.certificates.find(cert => cert.serialNumber === serial)!.expirationDate = inDays(days);
  db.prepare('UPDATE certificates SET expires_at = ?, created_at = ? WHERE serial_number = ?').run(inDays(days), inDays(days - 365), serial);
}
/** SideLink can no longer read its key, so it is of no use and only takes a place. */
const spoil = (serial: string) => db.prepare("UPDATE certificates SET private_key_pem_enc = 'broken' WHERE serial_number = ?").run(serial);
/** SideLink's own, made by the first install. */
async function first(): Promise<string> { return (await provision()).certificate.serialNumber; }

const AT_APPLE = {
  'one place, taken by it': { places: 1, others: [] as string[] },
  'two places, one of them free': { places: 2, others: [] as string[] },
  'two places, one with a certificate of another tool': { places: 2, others: [THEIRS] },
} as const;
function furnish({ places, others }: { places: number; others: readonly string[] }) {
  apple.slots = places;
  for (const serial of others) apple.addCertificate(serial, 200);
}

/** Brings SideLink to the point where it asks next, and returns what asks and which certificate it is about. */
const PLACES = {
  async 'before a new certificate, asked once more'(at: keyof typeof AT_APPLE) {
    const asked = await first();
    furnish(AT_APPLE[at]);
    apple.before = call => { if (isRevoke(call)) throw new Error('connection lost'); };
    apple.shorten = (call, answer) => { if (call === 'listCertificates') answer.certificates = []; };
    await expect(replace()).rejects.toMatchObject({ code: 'CERT_NOT_CHECKED' });
    later(6 * MINUTE);
    await new ProvisioningService(db, logs).checkCertificates(apple.overNetwork(), account.id, 'TEAM');
    expect(rowOf(asked).isAssumedEnded).toBe(true);
    return { asked, go: () => provision() };
  },
  async 'to make room'(at: keyof typeof AT_APPLE) {
    const asked = await first();
    leave(asked, 100);
    if (at === 'two places, one of them free') {
      // Free places are never made, so here SideLink's own useless ones take both.
      spoil(asked);
      await provision();
      spoil('5E0004');
      apple.slots = 2;
    } else {
      spoil(asked);
      furnish(AT_APPLE[at]);
    }
    return { asked, go: () => provision() };
  },
  async 'to replace it'(at: keyof typeof AT_APPLE) {
    const asked = await first();
    // Right after it was made, a list without it can be from before that.
    later(6 * MINUTE);
    furnish(AT_APPLE[at]);
    return { asked, go: replace };
  },
  async 'for a profile that lasts longer'(at: keyof typeof AT_APPLE) {
    const asked = await first();
    leave(asked, 3);
    const requireExpiryAfter = (await provision()).profile.expiresAt;
    later(DAY);
    // From here on Apple lets no profile last longer than the first certificate of the team.
    apple.profilesEndWithCertificate = true;
    furnish({ ...AT_APPLE[at], places: apple.certificates.length + AT_APPLE[at].others.length });
    return { asked, go: () => provision({ requireExpiryAfter }) };
  },
} as const;
type Place = keyof typeof PLACES;

const ANSWERS = ['done', 'no such certificate', 'refused', 'no answer, and Apple never got it', 'no answer, and Apple did it'] as const;
const LISTS = ['shows it', 'is without it', 'is empty', 'does not come'] as const;

/** SideLink asks once more only while the list tells nothing, so until then it is empty. */
const isSilentBefore = (place: Place) => place === 'before a new certificate, asked once more';

/** Apple's answer to the first question from here on, and its list from then on. */
function answer(place: Place, serial: string, kind: typeof ANSWERS[number], list: typeof LISTS[number]) {
  apple.calls = [];
  const before = [...apple.certificates];
  let wasAsked = false;
  const isThis = (call: string) => !wasAsked && call === `revoke ${serial}`;
  apple.before = call => {
    if (!isThis(call)) return;
    if (kind === 'no such certificate') apple.certificates = apple.certificates.filter(cert => cert.serialNumber !== serial);
    if (kind === 'done' || kind === 'no answer, and Apple did it') return;
    wasAsked = true;
    if (kind === 'refused') throw appleRefusal(1234, 'Not now');
    if (kind === 'no answer, and Apple never got it') throw new Error('connection lost');
  };
  apple.after = call => {
    if (!isThis(call)) return;
    wasAsked = true;
    if (kind === 'no answer, and Apple did it') throw new Error('connection lost');
  };
  apple.shorten = (call, reply) => {
    if (call !== 'listCertificates') return;
    if (!wasAsked) { if (isSilentBefore(place)) reply.certificates = []; return; }
    const all = [...before, ...apple.certificates.filter(cert => !before.includes(cert))];
    if (list === 'shows it') reply.certificates = all;
    if (list === 'is without it') reply.certificates = all.filter(cert => cert.serialNumber !== serial);
    if (list === 'is empty') reply.certificates = [];
    if (list === 'does not come') delete reply.certificates;
  };
}
function listen() { Object.assign(apple, { before: () => {}, after: () => {}, shorten: () => {} }); }

/** What SideLink asked Apple to change after it had asked to end this one. */
function next(place: Place, asked: string): string {
  const calls = apple.calls.slice(apple.calls.indexOf(`revoke ${asked}`) + 1).flatMap(call => {
    if (call === 'submitCSR') return 'a new one';
    if (isRevoke(call)) return call.endsWith(asked) ? 'end it, again' : call.endsWith(THEIRS) ? 'end theirs' : 'end its other one';
    return call.startsWith('deleteProfile') && place === 'for a profile that lasts longer' ? 'a new profile' : [];
  });
  return calls.filter((call, index) => call !== calls[index - 1]).join(', ') || 'nothing';
}

// The columns are the lists: shows it, is without it, is empty, does not come. A list
// without it that has no other entry is an empty list. Null cannot happen: Apple never
// got the question, so it still has it.
const NEW = ['a new one', 'a new one', 'a new one', 'a new one'];
const PROFILE = ['a new profile', 'a new profile', 'a new profile', 'a new profile'];
const STOPS = ['nothing', 'nothing', 'nothing', 'nothing'];
const LOST = ['nothing', null, 'nothing', 'nothing'];
const TABLE: Record<Place, Partial<Record<keyof typeof AT_APPLE, Record<typeof ANSWERS[number], Array<string | null>>>>> = {
  'before a new certificate, asked once more': {
    'one place, taken by it': { done: NEW, 'no such certificate': NEW, refused: STOPS, 'no answer, and Apple never got it': LOST, 'no answer, and Apple did it': STOPS },
    'two places, one of them free': { done: NEW, 'no such certificate': NEW, refused: STOPS, 'no answer, and Apple never got it': LOST, 'no answer, and Apple did it': STOPS },
    'two places, one with a certificate of another tool': { done: NEW, 'no such certificate': NEW, refused: STOPS, 'no answer, and Apple never got it': LOST, 'no answer, and Apple did it': ['nothing', 'a new one', 'nothing', 'nothing'] },
  },
  'to make room': {
    'one place, taken by it': { done: NEW, 'no such certificate': NEW, refused: NEW, 'no answer, and Apple never got it': LOST, 'no answer, and Apple did it': STOPS },
    'two places, one of them free': { done: NEW, 'no such certificate': NEW, refused: ['a new one, end its other one, a new one', 'a new one, end its other one, a new one', 'a new one', 'a new one'], 'no answer, and Apple never got it': LOST, 'no answer, and Apple did it': ['nothing', 'a new one', 'nothing', 'nothing'] },
    // Apple said no to ending its own, and this is a free account, where nobody else can make room.
    'two places, one with a certificate of another tool': { done: NEW, 'no such certificate': NEW, refused: ['a new one, end theirs, a new one', 'a new one, end theirs, a new one', 'a new one', 'a new one'], 'no answer, and Apple never got it': LOST, 'no answer, and Apple did it': ['nothing', 'a new one', 'nothing', 'nothing'] },
  },
  'to replace it': {
    'one place, taken by it': { done: NEW, 'no such certificate': NEW, refused: STOPS, 'no answer, and Apple never got it': LOST, 'no answer, and Apple did it': STOPS },
    'two places, one of them free': { done: NEW, 'no such certificate': NEW, refused: STOPS, 'no answer, and Apple never got it': LOST, 'no answer, and Apple did it': STOPS },
    'two places, one with a certificate of another tool': { done: NEW, 'no such certificate': NEW, refused: STOPS, 'no answer, and Apple never got it': LOST, 'no answer, and Apple did it': ['nothing', 'a new one', 'nothing', 'nothing'] },
  },
  // Only a certificate that has a successor gets here, so one place is never enough.
  'for a profile that lasts longer': {
    'two places, one of them free': { done: PROFILE, 'no such certificate': PROFILE, refused: STOPS, 'no answer, and Apple never got it': LOST, 'no answer, and Apple did it': ['nothing', 'a new profile', 'nothing', 'nothing'] },
    'two places, one with a certificate of another tool': { done: PROFILE, 'no such certificate': PROFILE, refused: STOPS, 'no answer, and Apple never got it': LOST, 'no answer, and Apple did it': ['nothing', 'a new profile', 'nothing', 'nothing'] },
  },
};

const cells = Object.entries(TABLE).flatMap(([place, rows]) => Object.entries(rows).flatMap(([at, byAnswer]) =>
  ANSWERS.flatMap(kind => LISTS.flatMap((list, column) => {
    const expected = byAnswer[kind][column];
    return expected === null ? [] : [[place as Place, at as keyof typeof AT_APPLE, kind, list, expected] as const];
  }))));

describe('SideLink asks Apple to end a certificate', () => {
  it.each(cells)('%s, %s: Apple says "%s", and its list %s. Next: %s', async (place, at, kind, list, expected) => {
    const { asked, go } = await PLACES[place](at);
    listen();
    const theirs = () => apple.certificates.some(cert => cert.serialNumber === THEIRS);
    const hadTheirs = theirs();
    answer(place, asked, kind, list);
    const failure = await go().then(() => null, (error: any) => error);
    expect(apple.asked(`revoke ${asked}`)).not.toEqual([]);
    expect(next(place, asked)).toBe(expected);
    if (!expected.includes('theirs')) expect(theirs()).toBe(hadTheirs);
    if (expected !== 'nothing' || !kind.startsWith('no answer')) return;

    // It says so, and holds neither for true: not that it ended, and not that it is there.
    expect(failure).toMatchObject({ code: 'CERT_NOT_CHECKED' });
    expect(rowOf(asked)).toMatchObject({ endedAtApple: null, askedToEndAt: expect.any(String) });
    // When Apple answers again, it goes on by itself. Nobody has to press anything. The one
    // SideLink has replaced already waits for the time all questions share, half an hour.
    listen();
    const attempts = place === 'for a profile that lasts longer' ? 15 : 5;
    for (let attempt = 1; ; attempt++) {
      later(2 * MINUTE);
      const done = await provision().catch(error => { if (attempt === attempts) throw error; });
      if (!done) continue;
      expect(apple.certificates.map(cert => cert.serialNumber)).toContain(done.certificate.serialNumber);
      break;
    }
    expect(theirs()).toBe(hadTheirs);
  });
});

// SideLink's own helper failed, or the session was over. Then nothing has reached Apple.
const NEVER_ASKED = {
  'its own helper fails': () => new AppleRuntimeError('The identity program took too long'),
  'the session is over': () => new ProvisioningError('APPLE_SESSION_EXPIRED', 'Your Apple session has expired.'),
} as const;

describe('SideLink wants to ask Apple to end a certificate, and Apple is never asked', () => {
  const places = Object.entries(TABLE).flatMap(([place, rows]) => Object.keys(rows).flatMap(at => (Object.keys(NEVER_ASKED) as Array<keyof typeof NEVER_ASKED>).map(why =>
    [place as Place, at as keyof typeof AT_APPLE, why] as const)));
  it.each(places)('%s, %s: %s. Everything is as it was, and whoever asked hears it', async (place, at, why) => {
    const { asked, go } = await PLACES[place](at);
    listen();
    const standsAs = () => { const { askedToEndAt, endedAtApple, isAssumedEnded } = rowOf(asked); return { askedToEndAt, endedAtApple, isAssumedEnded }; };
    const atApple = () => apple.certificates.map(cert => cert.serialNumber);
    const before = { row: standsAs(), atApple: atApple() };
    answer(place, asked, 'done', 'shows it');
    apple.before = call => { if (isRevoke(call)) throw NEVER_ASKED[why](); };
    await expect(go()).rejects.toMatchObject({ message: NEVER_ASKED[why]().message });
    expect(next(place, asked)).toBe('nothing');
    expect({ row: standsAs(), atApple: atApple() }).toEqual(before);
    // The next one gets through, and nothing has to wait for it.
    listen();
    answer(place, asked, 'done', 'shows it');
    await expect(go()).resolves.toBeTruthy();
    expect(atApple()).not.toContain(asked);
    if (at.includes('another tool')) expect(atApple()).toContain(THEIRS);
  });

  it('a certificate that SideLink does not see at Apple stays "not seen"', async () => {
    const asked = await first();
    db.noteCertificateNotSeen(rowOf(asked).id);
    apple.shorten = (call, reply) => { if (call === 'listCertificates') reply.certificates = []; };
    apple.before = call => { if (isRevoke(call)) throw NEVER_ASKED['its own helper fails'](); };
    await expect(replace()).rejects.toThrow('took too long');
    expect(db.listCertificateMetadata(account.id)[0].notSeenSince).toBeTruthy();
  });

  it('the session is over when SideLink looks whether its certificate is still there: the person hears that too', async () => {
    await first();
    apple.calls = [];
    apple.before = call => { if (call === 'listCertificates') throw NEVER_ASKED['the session is over'](); };
    await expect(provision()).rejects.toMatchObject({ code: 'APPLE_SESSION_EXPIRED' });
    expect(apple.asked('profile')).toEqual([]);
  });

  // Signing in again helps then, and nothing else that a message could ask for.
  it.each([['to make room', 'refused'], ['for a profile that lasts longer', 'done']] as const)('%s, %s: whichever request finds the session over, the person hears that', async (place, kind) => {
    const go = async (over: number) => {
      vi.setSystemTime(Date.parse('2026-06-01T08:00:00.000Z') + over * 100 * DAY);
      account = db.getAppleAccount(db.upsertAppleAccount({ appleId: `owner-${over}@example.com`, teamId: 'TEAM', teamName: 'Personal', accountType: 'free', status: 'active', passwordEncrypted: 'x', cookiesJson: '[]' }))!;
      apple = new FakeApple();
      firstKeyAgain();
      const { asked, go: ask } = await PLACES[place]('two places, one with a certificate of another tool');
      listen();
      answer(place, asked, kind, 'shows it');
      const { before } = apple;
      apple.before = call => { if (apple.calls.length === over) throw NEVER_ASKED['the session is over'](); return before(call); };
      const failure = await ask().then(() => null, (error: any) => error);
      return { failure, calls: [...apple.calls] };
    };
    const { failure, calls } = await go(0);
    expect(failure).toBeNull();
    expect(calls).toContain(place === 'to make room' ? 'listTeams' : 'listCertificates');
    for (let request = 1; request <= calls.length; request++) expect([calls[request - 1], (await go(request)).failure?.code]).toEqual([calls[request - 1], 'APPLE_SESSION_EXPIRED']);
  });
});

describe('Apple never says whether it ended it, and its list goes on showing it', () => {
  async function keepTrying(place: Place, at: keyof typeof AT_APPLE) {
    const { asked, go } = await PLACES[place](at);
    listen();
    apple.calls = [];
    apple.before = call => { if (isRevoke(call)) throw new Error('connection lost'); };
    apple.shorten = (call, reply) => { if (call === 'listCertificates' && isSilentBefore(place) && apple.asked('revoke').length === 0) reply.certificates = []; };
    await expect(go()).rejects.toMatchObject({ code: 'CERT_NOT_CHECKED' });
    const works: string[] = [];
    for (let minutes = 2; minutes <= 20; minutes += 2) {
      later(2 * MINUTE);
      const done = await provision().catch(error => { expect(error).toMatchObject({ code: 'CERT_NOT_CHECKED' }); });
      if (done) works.push(`${minutes} minutes: ${done.certificate.serialNumber === asked ? 'the old one' : 'another one'}`);
    }
    return { asked, works };
  }

  it.each(['before a new certificate, asked once more', 'to replace it'] as const)('%s: the old one is used again after five minutes', async (place) => {
    const { works } = await keepTrying(place, 'two places, one with a certificate of another tool');
    expect(works[0]).toBe('6 minutes: the old one');
    expect(works).toHaveLength(8);
    expect(apple.asked('submitCSR')).toEqual([]);
    expect(apple.certificates).toHaveLength(2);
  });

  /** About to end, its place is the only one, and Apple never says whether it ended it. */
  async function endsSoon(): Promise<string> {
    const asked = await first();
    apple.slots = 1;
    leave(asked, 10);
    apple.before = call => { if (isRevoke(call)) throw new Error('connection lost'); };
    await expect(provision()).rejects.toMatchObject({ code: 'CERT_NOT_CHECKED' });
    apple.calls = [];
    return asked;
  }
  const look = () => new ProvisioningService(db, logs).checkCertificates(apple.overNetwork(), account.id, 'TEAM');
  const signsWith = async (options = {}) => (await provision(options)).certificate.serialNumber;

  it.each([
    ['the scheduler looks in between', async () => { later(5 * MINUTE + 1_000); await look(); later(10 * MINUTE); }],
    ['nobody looks in between', async () => { later(6 * MINUTE); }],
    ['SideLink starts again in between', async () => { later(6 * MINUTE); db.close(); db = openQuickly(path.join(root, 'test.sqlite')); }],
    ['the list was empty for a while, so it counted as ended', async () => {
      apple.shorten = (call, reply) => { if (call === 'listCertificates') reply.certificates = []; };
      later(5 * MINUTE + 1_000);
      await look();
      expect(db.getActiveCertificate(account.id, 'TEAM')).toBeNull();
      apple.shorten = () => {};
      later(10 * MINUTE);
    }],
  ])('one that still works is asked to go early once a day, and every app uses it until then: %s', async (_name, wait) => {
    const asked = await endsSoon();
    await wait();
    for (let app = 1; app <= 3; app++) { expect(await signsWith()).toBe(asked); await look(); later(MINUTE); }
    later(22 * 60 * MINUTE);
    expect(await signsWith()).toBe(asked);
    expect(apple.asked('revoke')).toEqual([]);
    expect(apple.asked('submitCSR')).toEqual([]);

    later(2 * 60 * MINUTE);
    await expect(provision()).rejects.toMatchObject({ code: 'CERT_NOT_CHECKED' });
    expect(apple.asked('revoke')).toHaveLength(1);
    later(6 * MINUTE);
    for (let app = 1; app <= 2; app++) expect(await signsWith()).toBe(asked);
    expect(apple.asked('revoke')).toHaveLength(1);
  });

  it('an app that already lasts as long as this one waits half an hour, says so, and Apple hears nothing until then', async () => {
    apple.profileDays = 40;
    const asked = await endsSoon();
    listen();
    later(6 * MINUTE);
    const { expiresAt } = rowOf(asked);
    await expect(provision({ requireExpiryAfter: expiresAt })).rejects.toMatchObject({ code: 'CERT_NOT_YET' });
    expect(apple.asked('revoke')).toEqual([]);
    expect(rowOf(asked).askedToEndAt).toBeTruthy();
    later(24 * MINUTE);
    expect(await signsWith({ requireExpiryAfter: expiresAt })).not.toBe(asked);
    expect(apple.certificates).toHaveLength(1);
  });

  it('a profile that ends with the certificate is taken when it helps the app, although that is soon', async () => {
    apple.profilesEndWithCertificate = true;
    const asked = await first();
    apple.slots = 1;
    leave(asked, 1.5);
    db.saveCertificateTries(account.id, 'TEAM', { lastAt: new Date().toISOString(), count: 1, profilesEndAt: null });
    apple.profiles.clear();
    db.prepare('DELETE FROM provisioning_profiles').run();
    apple.calls = [];
    const { certificate, profile } = await provision({ requireExpiryAfter: inDays(1) });
    expect(certificate.serialNumber).toBe(asked);
    expect(Date.parse(profile.expiresAt)).toBeGreaterThan(Date.now() + 1.4 * DAY);
    // No other one can last longer, so the first is taken, and none is deleted.
    expect(apple.calls.filter(call => /profile/i.test(call))).toHaveLength(1);
    expect(apple.asked('submitCSR')).toHaveLength(0);
  });

  it('Replace never waits for that day', async () => {
    const asked = await endsSoon();
    listen();
    expect((await replace()).certificate.serialNumber).not.toBe(asked);
    expect(rowOf(asked).endedAtApple).toBeTruthy();
  });

  it('one that has ended is replaced at once', async () => {
    const asked = await endsSoon();
    later(6 * MINUTE);
    expect(await signsWith()).toBe(asked);
    listen();
    leave(asked, -1);
    expect(await signsWith()).not.toBe(asked);
  });

  it('when Apple was never asked, the day does not start', async () => {
    const asked = await first();
    leave(asked, 10);
    apple.before = call => { if (call === 'submitCSR') throw NEVER_ASKED['its own helper fails'](); };
    expect(await signsWith()).toBe(asked);
    listen();
    expect(await signsWith()).not.toBe(asked);
  });

  it('to make room: one it cannot use stands in the way until Apple answers, and theirs stays', async () => {
    const { asked, works } = await keepTrying('to make room', 'two places, one with a certificate of another tool');
    expect(works).toEqual([]);
    expect(apple.certificates.map(cert => cert.serialNumber)).toEqual([asked, THEIRS]);
    listen();
    expect((await provision()).certificate.serialNumber).not.toBe(asked);
    expect(apple.certificates.map(cert => cert.serialNumber)).toContain(THEIRS);
  });
});

it('a certificate past its date is not asked about once more', async () => {
  const { asked } = await PLACES['before a new certificate, asked once more']('one place, taken by it');
  listen();
  leave(asked, -1);
  apple.certificates = [];
  apple.calls = [];
  apple.before = call => { if (isRevoke(call)) throw new Error('connection lost'); };
  expect((await provision()).certificate.serialNumber).not.toBe(asked);
  expect(apple.asked('revoke')).toEqual([]);
});

describe('for a profile that lasts longer, what counts is that Apple still has the old one', () => {
  it.each([
    ['SideLink had set it aside, because it can no longer read its key', (serial: string) => { db.prepare('UPDATE certificates SET revoked_at = ? WHERE serial_number = ?').run(new Date().toISOString(), serial); }],
    ['SideLink took it for ended a moment ago', (serial: string) => { db.noteCertificateAskedToEnd(rowOf(serial).id, new Date().toISOString()); db.assumeCertificateEnded(rowOf(serial).id); }],
  ])('%s', async (_name, change) => {
    const { asked, go } = await PLACES['for a profile that lasts longer']('two places, one with a certificate of another tool');
    change(asked);
    const { profile } = await go();
    expect(apple.asked(`revoke ${asked}`)).toHaveLength(1);
    expect(Date.parse(profile.expiresAt)).toBeGreaterThan(Date.now() + 6 * DAY);
    expect(apple.certificates.map(cert => cert.serialNumber)).toContain(THEIRS);
  });
});

it('Apple does not end SideLink’s own, which still works: then the one of another tool stays, although this is a free account', async () => {
  const mine = await first();
  leave(mine, 10);
  furnish(AT_APPLE['two places, one with a certificate of another tool']);
  apple.before = call => { if (call === `revoke ${mine}`) throw appleRefusal(1234, 'Not now'); };
  expect((await provision()).certificate.serialNumber).toBe(mine);
  expect(apple.asked('revoke')).toEqual([`revoke ${mine}`]);
  expect(apple.certificates.map(cert => cert.serialNumber)).toEqual([mine, THEIRS]);
});

it('Apple said yes, and does not show the new one for more than a day: its key is kept, and it is used when it turns up', async () => {
  apple.slots = 1;
  apple.shorten = (call, reply) => { if (call === 'listCertificates') reply.certificates = []; };
  await expect(provision()).rejects.toMatchObject({ code: 'CERT_NOT_LISTED' });
  later(25 * 60 * MINUTE);
  await expect(provision()).rejects.toMatchObject({ code: 'CERT_SLOTS_FULL' });
  listen();
  const [made] = apple.certificates;
  expect((await provision()).certificate.serialNumber).toBe(made.serialNumber);
  expect(apple.asked('revoke')).toEqual([]);
});

it('another tool has ended SideLink’s and taken its place: a free account gets on, because by then SideLink has none', async () => {
  const mine = await first();
  leave(mine, 10);
  apple.slots = 1;
  apple.certificates = [];
  apple.addCertificate(THEIRS, 200);
  const { certificate } = await provision();
  expect(certificate.serialNumber).not.toBe(mine);
  expect(apple.certificates.map(cert => cert.serialNumber)).toEqual([certificate.serialNumber]);
});

it('Apple showed the first one after more than a day, and made a second one for the same request: both are SideLink’s', async () => {
  apple.shorten = (call, reply) => { if (call === 'listCertificates') reply.certificates = []; };
  await expect(provision()).rejects.toMatchObject({ code: 'CERT_NOT_LISTED' });
  later(25 * 60 * MINUTE);
  await expect(provision()).rejects.toMatchObject({ code: 'CERT_NOT_LISTED' });
  expect(apple.certificates).toHaveLength(2);
  listen();
  const both = apple.certificates.map(cert => cert.serialNumber);
  await provision();
  await new ProvisioningService(db, logs).checkCertificates(apple.overNetwork(), account.id, 'TEAM');
  expect(db.listCertificateMetadata(account.id).map(row => row.serialNumber).sort()).toEqual(both);
  await replace();
  expect(apple.certificates).toHaveLength(1);
});

it('"no room" says nothing about one that SideLink took for ended: another tool can have its place', async () => {
  const older = await first();
  leave(older, 10);
  const ended = await first();
  expect(ended).not.toBe(older);
  apple.certificates = apple.certificates.filter(cert => cert.serialNumber !== ended);
  apple.addCertificate(THEIRS, 200);
  db.noteCertificateAskedToEnd(rowOf(ended).id, new Date().toISOString());
  db.assumeCertificateEnded(rowOf(ended).id);
  later(DAY + MINUTE);
  apple.shorten = (call, reply) => { if (call === 'listCertificates') reply.certificates = []; };
  expect((await provision()).certificate.serialNumber).toBe(older);
  expect(rowOf(ended).isAssumedEnded).toBe(true);
});

it('one past its date is in doubt no more, so nobody asks Apple about it for ever', async () => {
  const asked = await first();
  db.noteCertificateAskedToEnd(rowOf(asked).id, new Date().toISOString());
  expect(db.listCertificatesInDoubt()).toHaveLength(1);
  leave(asked, -1);
  expect(db.listCertificatesInDoubt()).toEqual([]);
});

it.each([
  ['no answer', () => new Error('connection lost'), 'APPLE_NO_ANSWER'],
  ['its own helper fails', NEVER_ASKED['its own helper fails'], new AppleRuntimeError('').code],
])('Apple did not delete the old profile (%s): that is no reason to replace the certificate', async (_name, failure, code) => {
  const old = await first();
  apple.certificates = [];
  apple.addCertificate(THEIRS, 200);
  apple.before = call => { if (call.startsWith('deleteProfile')) throw failure(); };
  await expect(provision()).rejects.toMatchObject({ code });
  listen();
  const { certificate } = await provision();
  expect(certificate.serialNumber).not.toBe(old);
  expect(apple.certificates.map(cert => cert.serialNumber)).toEqual([THEIRS, certificate.serialNumber]);
});
