// Somebody sets the clock of the computer, or it was wrong and is put right. No wait gets
// shorter by that, none lasts for ever, and the week's App IDs stay the week's.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { certificateWait } from '../src/server/apple/certificate-manager';
import { CertificateManager } from '../src/server/apple';
import { Press } from '../src/server/apple/press';
import { ProvisioningService } from '../src/server/services/provisioning-service';
import { Database } from '../src/server/state/database';
import { AppleRuntimeError } from '../src/server/utils/errors';
import type { AppleAccount } from '../src/shared/types';
import { createEncryptionProvider } from './support/encryption';
import { appleRefusal, FakeApple } from './support/fake-apple';
import { setClock } from './support/time';

const MINUTE = 60_000;
const HOUR = 60;
const DAY = 24 * HOUR;
const TEAM = 'TEAM';
const logs = { info() {}, warn() {}, error() {}, debug() {} } as any;
const SET = [2 * DAY, -2 * DAY, 400 * DAY, -400 * DAY];

let root: string;
let db: Database;
let apple: FakeApple;
let account: AppleAccount;
const open = () => new Database(path.join(root, 'test.sqlite'), createEncryptionProvider('a made-up secret'));

beforeEach(() => {
  vi.setSystemTime(new Date('2026-06-01T08:00:00.000Z'));
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-clock-'));
  db = open();
  apple = new FakeApple();
  apple.slots = 3;
  apple.certificateDays = 3650;
  account = db.getAppleAccount(db.upsertAppleAccount({ appleId: 'owner@example.com', teamId: TEAM, teamName: 'Personal', accountType: 'free', status: 'active', passwordEncrypted: 'x', cookiesJson: '[]' }))!;
});
afterEach(() => {
  db.close();
  vi.useRealTimers();
  fs.rmSync(root, { recursive: true, force: true });
});

/** So many minutes go by. */
const pass = (minutes: number) => vi.setSystemTime(Date.now() + minutes * MINUTE);
const manager = () => new CertificateManager(db, apple.client, logs);
const ask = () => manager().ensureCertificate(account.id, TEAM).then(() => 'certificate', (error: { code: string }) => error.code);
const sent = () => apple.asked('submitCSR').length;
const loseAnswerTo = (call: string) => { apple.after = (name) => { if (name.startsWith(call)) { apple.after = () => {}; throw new Error('connection lost'); } }; };

describe('a request for a certificate', () => {
  it('that got no answer is checked in Apple’s list before the next one, and nobody is promised more than that', async () => {
    apple.listsLateMs = HOUR * MINUTE;
    loseAnswerTo('submitCSR');
    await expect(manager().ensureCertificate(account.id, TEAM)).rejects.toThrow(
      /^Apple did not say whether it made a signing certificate\. Try again in a few minutes\. SideLink checks Apple’s list before it asks again\.$/);
    pass(6);
    apple.calls = [];
    await ask();
    expect(apple.calls.slice(0, 2)).toEqual(['listCertificates', 'submitCSR']);
    // Apple made the first one after all, and its list was late. So there can be two.
    expect(apple.certificates).toHaveLength(2);
  });

  it.each(SET)('that got no answer is not sent again before five minutes have passed: %d minutes', async (minutes) => {
    apple.listsLateMs = 10_000 * DAY * MINUTE;
    loseAnswerTo('submitCSR');
    expect(await ask()).toBe('CERT_NO_ANSWER');
    setClock(minutes);
    expect([await ask(), sent()]).toEqual(['CERT_NO_ANSWER', 1]);
    pass(3);
    setClock(-minutes);
    expect([await ask(), sent()]).toEqual(['CERT_NO_ANSWER', 1]);
    pass(3);
    await ask();
    expect(sent()).toBe(2);
  });

  it.each(SET)('that Apple took is looked for during one day, no less and no more: %d minutes', async (minutes) => {
    apple.listsLateMs = 10_000 * DAY * MINUTE;
    expect(await ask()).toBe('CERT_NOT_LISTED');
    setClock(minutes);
    pass(23 * HOUR);
    expect([await ask(), sent()]).toEqual(['CERT_NOT_LISTED', 1]);
    pass(2 * HOUR);
    await ask();
    expect(sent()).toBe(2);
  });

  it('noted while the clock was ahead waits from now on, when SideLink was off as it was put right', async () => {
    apple.listsLateMs = 10_000 * DAY * MINUTE;
    loseAnswerTo('submitCSR');
    await ask();
    db.close();
    setClock(-2 * DAY);
    db = open();
    expect([await ask(), sent()]).toEqual(['CERT_NO_ANSWER', 1]);
    pass(6);
    await ask();
    expect(sent()).toBe(2);
  });
});

it.each(SET)('the time all apps of an account share stays as far away as it was: %d minutes', async (minutes) => {
  await ask();
  // The certificate ended, and a minute later SideLink asked for the next one in vain, for the second time.
  db.markCertificateEndedAtApple(db.getActiveCertificate(account.id, TEAM)!.id);
  pass(1);
  db.saveCertificateTries(account.id, TEAM, { lastAt: new Date().toISOString(), count: 2, profilesEndAt: null });
  const left = () => certificateWait(db, account.id, TEAM)!.atMs - Date.now();
  expect(left()).toBe(60 * MINUTE);
  setClock(minutes);
  expect(left()).toBe(60 * MINUTE);
  pass(20);
  expect(left()).toBe(40 * MINUTE);
});

it.each(SET)('a press for a new certificate counts for an hour and a day, no less and no more: %d minutes', async (minutes) => {
  const press = () => new Press(db, account.id).count(async () => 'done').catch((error: { code: string }) => error.code);
  for (let i = 0; i < 4; i++) expect(await press()).toBe('done');
  setClock(minutes);
  pass(59);
  expect(await press()).toBe('CERT_PAUSED');
  pass(1);
  expect([await press(), await press()]).toEqual(['done', 'done']);
  setClock(-minutes);
  pass(22 * HOUR + 59);
  expect(await press()).toBe('CERT_PAUSED');
  pass(1);
  expect(await press()).toBe('done');
});

it.each(SET)('a certificate SideLink asked Apple to end is looked for after five minutes: %d minutes', async (minutes) => {
  await ask();
  apple.before = (call) => { if (call.startsWith('revoke')) throw new Error('connection lost'); };
  await expect(manager().rotate(account.id, TEAM)).rejects.toMatchObject({ code: 'CERT_NOT_CHECKED' });
  apple.before = () => {};
  setClock(minutes);
  // The list shows it, and right after the question that proves nothing.
  await manager().settle(account.id, TEAM);
  expect(db.listCertificatesInDoubt()).toHaveLength(1);
  pass(6);
  await manager().settle(account.id, TEAM);
  expect(db.listCertificatesInDoubt()).toEqual([]);
});

describe('the App IDs of a week', () => {
  const provision = (name: string) => new ProvisioningService(db, logs).provision(apple.client, account, 'phone-1', 'Phone', `com.example.${name}`, name);
  const week = () => db.countAppIdsCreatedSince(account.id, TEAM, new Date(Date.now() - 7 * DAY * MINUTE).toISOString());

  it.each([2 * DAY, 30 * DAY, -2 * DAY, -30 * DAY])('are counted for seven days: %d minutes', async (minutes) => {
    await provision('notes');
    setClock(minutes);
    expect(week()).toBe(1);
    pass(6 * DAY);
    expect(week()).toBe(1);
    pass(2 * DAY);
    expect(week()).toBe(0);
  });

  describe('with an answer that got lost, count from the latest time at which it can have been made', () => {
    /** SideLink sends the request and hears nothing. Apple made the App ID or it did not, and its list does not show it yet. */
    const unanswered = async (isMade: boolean) => {
      apple.listsLateMs = DAY * MINUTE;
      const lose = (call: string) => { if (call.startsWith('createAppId')) throw new Error('connection lost'); };
      if (isMade) apple.after = lose; else apple.before = lose;
      await expect(provision('notes')).rejects.toMatchObject({ code: 'APP_ID_NOT_LISTED' });
      apple.before = () => {};
      apple.after = () => {};
      // Only what has just changed is listed late.
      apple.listsLateMs = 0;
    };

    it('the second of two requests, when the first made none', async () => {
      await unanswered(false);
      pass(8 * DAY);
      await unanswered(true);
      pass(2 * DAY);
      await provision('notes');
      expect([apple.asked('createAppId').length, apple.appIds.length, week()]).toEqual([2, 1, 1]);
      pass(6 * DAY);
      expect(week()).toBe(0);
    });

    it('the first one, when its App ID only turns up late', async () => {
      await unanswered(true);
      pass(8 * DAY);
      await provision('notes');
      expect([apple.asked('createAppId').length, apple.appIds.length, week()]).toEqual([1, 1, 0]);
    });

    it.each([
      ['says that it is there already', () => { apple.before = call => { if (call.startsWith('createAppId')) throw appleRefusal(9401, 'is not available'); }; }, 'APP_ID_NOT_LISTED'],
      ['has no more for this week', () => { apple.before = call => { if (call.startsWith('createAppId')) throw appleRefusal(9120, 'Your maximum App ID limit has been reached'); }; }, 'APP_ID_WEEKLY_LIMIT_REACHED'],
      ['never hears of it', () => { apple.before = call => { if (call.startsWith('createAppId')) throw new AppleRuntimeError('made-up fault'); }; }, 'APPLE_RUNTIME_ERROR'],
    ])('the first one, when Apple %s at the second request', async (_what, refuse, code) => {
      await unanswered(true);
      pass(20 * HOUR);
      refuse();
      await expect(provision('notes')).rejects.toMatchObject({ code });
      apple.before = () => {};
      pass(6 * DAY);
      await provision('notes');
      expect([apple.appIds.length, week()]).toEqual([1, 1]);
      // Seven days after the first request, and 20 hours less after the second.
      pass(6 * HOUR);
      expect(week()).toBe(0);
    });
  });

  it('a request without an answer is remembered for a day', async () => {
    apple.before = (call) => { if (call.startsWith('createAppId')) throw new Error('connection lost'); };
    await expect(provision('notes')).rejects.toMatchObject({ code: 'APP_ID_NOT_LISTED' });
    setClock(3 * DAY);
    // Apple calls it taken and does not show it. It is still the one SideLink asked for.
    apple.before = (call) => { if (call.startsWith('createAppId')) throw appleRefusal(9401, 'is not available'); };
    await expect(provision('notes')).rejects.toMatchObject({ code: 'APP_ID_NOT_LISTED' });
    pass(2 * DAY);
    await expect(provision('notes')).rejects.toMatchObject({ code: 'APP_ID_CONFLICT' });
  });
});
