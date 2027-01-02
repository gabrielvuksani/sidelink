import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Express } from 'express';
import type supertest from 'supertest';
import { localRequest } from './support/local-request';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/server/app';
import { createAppContext, type AppContext } from '../src/server/context';
import { consumePairingCode, createPairingCode } from '../src/server/services/helper-pairing-service';
import { HELPER_ERROR_MESSAGES, isHelperErrorBoundaryPath } from '../src/server/services/helper-error-projector';
import { describeLeftOut } from '../src/server/signing/parts';
import {
  projectHelperApple2FAChallenge,
  projectHelperAutoRefreshState,
  projectHelperInstalledApp,
  projectHelperIpa,
  projectHelperLog,
  projectHelperWaitingRenewal,
} from '../src/server/services/helper-rest-projector';
import { projectHelperJob } from '../src/server/services/helper-job-projector';
import { listAppleCertificates, serializeHelperInstall } from '../src/server/services/shared-backend';
import { projectHelperSource } from '../src/server/services/helper-source-projector';
import { CertificateMissingError, CertificatePausedError, AppError, Apple2FARequiredError, AppleAuthError, SignInPausedError, CODE_PROBLEMS, describeError } from '../src/server/utils/errors';
import { formatWhen } from '../src/shared/format-day';
import type {
  AutoRefreshState,
  IpaArtifact,
  InstalledApp,
  InstallJob,
  LogEntry,
  UserSourceWithManifest,
} from '../src/shared/types';
import { installAgainText, nextStepOf } from '../src/shared/renewal-due';
import { createEncryptionProvider } from './support/encryption';
import { accountLocked } from '../src/server/apple/apple-refusal';

// This file is about words and sends more sign-ins than a phone may. tests/client-answers.test.ts is about that limit.
vi.mock('../src/server/utils/security', async (original) => ({
  ...await original<typeof import('../src/server/utils/security')>(),
  createHelperAppleRateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));

const NOW = '2026-07-20T12:00:00.000Z';
const RAW_SENTINELS = [
  'RAW-CERTIFICATE-PEM',
  'RAW-PRIVATE-KEY',
  'RAW-COOKIE',
  'RAW-PASSWORD',
  'RAW-SESSION',
  'RAW-IPA-PATH',
  'RAW-SIGNED-PATH',
  'RAW-PROFILE',
  'RAW-META',
  'RAW-ERROR',
  'RAW-FUTURE-FIELD',
  'RAW-UPSTREAM-SECRET',
];
const FORBIDDEN_KEYS = new Set([
  'certificateId',
  'certificatePem',
  'cookiesJson',
  'error',
  'filePath',
  'filename',
  'ipaId',
  'meta',
  'password',
  'passwordEncrypted',
  'portalCertificateId',
  'portalAppIdId',
  'previousVersion',
  'privateKeyPem',
  'profileData',
  'profileId',
  'sessionId',
  'signedIpaPath',
]);

const IPA_KEYS = [
  'bundleId', 'bundleName', 'bundleShortVersion', 'bundleVersion', 'entitlements',
  'extensions', 'fileSize', 'iconData', 'id', 'minOsVersion', 'originalName',
  'uploadedAt', 'warnings',
];
const INSTALLED_APP_KEYS = [
  'accountId', 'appName', 'appVersion', 'bundleId', 'certificateEndedAt', 'deviceUdid', 'expiresAt',
  'id', 'installAgainText', 'installedAt', 'installedBuild', 'lastRefreshAt', 'mustInstallAgain', 'originalBundleId', 'refreshCount', 'renewalRepairRequired', 'sourceFileMissing', 'status',
];
const CERTIFICATE_KEYS = [
  'accountAppleId', 'accountId', 'commonName', 'createdAt', 'expiresAt', 'id',
  'notSeenSince', 'revokedAt', 'serialNumber', 'teamId', 'teamName',
];
const APP_ID_KEYS = [
  'accountAppleId', 'accountId', 'bundleId', 'createdAt', 'id', 'inUse', 'name',
  'originalBundleId', 'teamId', 'teamName', 'usedBy',
];

function collectKeys(value: unknown, keys = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    value.forEach((item) => collectKeys(item, keys));
  } else if (value && typeof value === 'object') {
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      keys.add(key);
      collectKeys(nested, keys);
    }
  }
  return keys;
}

function expectNoRawHostState(value: unknown): void {
  const keys = collectKeys(value);
  for (const key of FORBIDDEN_KEYS) expect(keys.has(key), key).toBe(false);
  const serialized = JSON.stringify(value);
  for (const sentinel of RAW_SENTINELS) expect(serialized, sentinel).not.toContain(sentinel);
}

function poison<T extends object>(value: T): T {
  return Object.assign(value, {
    privateKeyPem: 'RAW-PRIVATE-KEY',
    certificatePem: 'RAW-CERTIFICATE-PEM',
    filePath: '/private/RAW-IPA-PATH/app.ipa',
    signedIpaPath: '/private/RAW-SIGNED-PATH/app.ipa',
    passwordEncrypted: 'RAW-PASSWORD',
    cookiesJson: 'RAW-COOKIE',
    sessionId: 'RAW-SESSION',
    profileData: 'RAW-PROFILE',
    meta: { poison: 'RAW-META' },
    error: 'RAW-ERROR',
    futureField: 'RAW-FUTURE-FIELD',
  });
}

function makeJob(accountId: string): InstallJob {
  return {
    id: 'helper-projection-job',
    ipaId: 'helper-projection-ipa',
    deviceUdid: 'helper-projection-device',
    accountId,
    includeExtensions: false,
    bundleIdStrategy: 'randomized',
    customDisplayName: null,
    receiptAppName: 'Durable Helper Name',
    operation: 'install',
    installedAppId: null,
    outcomeReconciledAt: null,
    status: 'running',
    currentStep: 'sign',
    steps: [{
      name: 'sign',
      status: 'running',
      startedAt: NOW,
      completedAt: null,
      error: 'RAW-ERROR',
    }],
    error: 'RAW-ERROR',
    revision: 2,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

describe('helper REST projectors', () => {
  it('recursively rejects persistence secrets and future fields from every non-job response DTO', () => {
    const ipa = poison<IpaArtifact>({
      id: 'ipa',
      filename: 'private-host-name.ipa',
      originalName: 'Demo.ipa',
      filePath: '/private/RAW-IPA-PATH/app.ipa',
      fileSize: 100,
      bundleId: 'com.example.demo',
      bundleName: 'Demo',
      bundleVersion: '1',
      bundleShortVersion: '1.0',
      minOsVersion: null,
      iconData: 'RAW-PRIVATE-KEY',
      entitlements: {
        'aps-environment': 'development',
        privateKeyPem: 'RAW-PRIVATE-KEY',
        nested: { signedIpaPath: 'RAW-SIGNED-PATH' },
      },
      warnings: ['Review this capability'],
      extensions: [{ bundleId: 'com.example.demo.extension', name: 'Extension' }],
      uploadedAt: NOW,
      previousVersion: { id: 'old', version: '0.9', fileSize: 90 },
    });
    const installed = poison<InstalledApp>({
      id: 'installed',
      deviceUdid: 'device',
      accountId: 'account',
      ipaId: 'ipa',
      status: 'active',
      bundleId: 'com.example.demo.signed',
      originalBundleId: 'com.example.demo',
      appName: 'Demo',
      appVersion: '1.0',
      certificateId: 'certificate',
      profileId: 'profile',
      signedIpaPath: '/private/RAW-SIGNED-PATH/app.ipa',
      installedAt: NOW,
      expiresAt: NOW,
      lastRefreshAt: null,
      refreshCount: 1,
    });
    const state = poison<AutoRefreshState>({
      installedAppId: 'installed',
      bundleId: 'com.example.demo.signed',
      appName: 'Demo',
      deviceUdid: 'device',
      expiresAt: NOW,
      isExpired: false,
      isDue: true,
      needsRefresh: true,
      msUntilExpiry: 1,
      refreshInProgress: false,
      waitsFor: 'owner',
      nextTryAt: null,
      nextStep: 'Automatic renewal is off, so SideLink waits until you renew it yourself.',
      lastRefreshAt: null,
      lastError: '/private/RAW-ERROR',
      failureReason: '/private/RAW-ERROR',
    });
    const log = poison<LogEntry>({
      id: 'log',
      level: 'error',
      code: 'not safe /private/RAW-IPA-PATH',
      message: 'RAW-PRIVATE-KEY RAW-PASSWORD RAW-ERROR',
      meta: { privateKeyPem: 'RAW-PRIVATE-KEY' },
      at: NOW,
    });
    const source = poison<UserSourceWithManifest>({
      id: 'source',
      name: 'Source',
      url: 'https://example.com/source.json',
      identifier: 'com.example.source',
      iconURL: null,
      enabled: true,
      isBuiltIn: false,
      appCount: 1,
      lastFetchedAt: NOW,
      createdAt: NOW,
      cachedManifest: poison({
        name: 'Source',
        apps: [poison({
          name: 'Demo',
          bundleIdentifier: 'com.example.demo',
          downloadURL: 'https://example.com/demo.ipa',
          appPermissions: {
            entitlements: ['push-notifications'],
            privacy: {
              NSCameraUsageDescription: 'Camera access',
              privateKeyPem: 'RAW-PRIVATE-KEY',
            },
          },
        })],
      }),
    });

    const outputs = [
      projectHelperIpa(ipa),
      projectHelperInstalledApp(installed),
      projectHelperAutoRefreshState(state, true),
      projectHelperLog(log),
      projectHelperSource(source),
      projectHelperApple2FAChallenge(Object.assign(new Apple2FARequiredError('trustedDeviceSecondaryAuth', [poison({
        id: 1,
        numberWithDialCode: '+1 ••• ••• 1234',
      })]), { delivery: { sentTo: 1, problem: new Error('RAW-ERROR') } })),
    ];

    outputs.forEach(expectNoRawHostState);
    expect(Object.keys(outputs[0] as object).sort()).toEqual(IPA_KEYS);
    expect(Object.keys(outputs[1] as object).sort()).toEqual(INSTALLED_APP_KEYS);
    expect(outputs[2]).toMatchObject({ lastError: 'The last renewal did not work.' });
    expect(outputs[3]).toMatchObject({ code: 'HOST_EVENT', message: 'Error: host event.' });
  });
});

it('every name an error can have on the phone is in the API reference, and no other', () => {
  const [, list] = fs.readFileSync(path.resolve(__dirname, '../docs/api-reference.md'), 'utf8').match(/^The fixed helper exception vocabulary is: (.*?)\. Pairing/m)!;
  // Deleting an App ID has a name of its own, with the reason behind it.
  expect([...list.matchAll(/`(\w+)`/g)].map(([, name]) => name).sort()).toEqual([...Object.keys(HELPER_ERROR_MESSAGES), 'APP_ID_NOT_DELETED'].sort());
});

describe('an app whose certificate has ended, on the phone', () => {
  const app = { id: 'a', status: 'active', bundleId: 'b', originalBundleId: 'b', appName: 'Demo', deviceUdid: 'd', accountId: 'c', installedAt: NOW,
    expiresAt: new Date(Date.now() + 6 * 86_400_000).toISOString(), certificateEndedAt: NOW, renewalRepairRequired: false } as InstalledApp;
  const state = { installedAppId: 'a', bundleId: 'b', appName: 'Demo', deviceUdid: 'd', expiresAt: app.expiresAt, isExpired: false, isDue: true, needsRefresh: true,
    msUntilExpiry: 1, refreshInProgress: false, lastRefreshAt: null, lastError: null, waitsFor: null, nextTryAt: null } as AutoRefreshState;

  it('is never called healthy, and says when it ended', () => {
    expect(projectHelperInstalledApp(app).certificateEndedAt).toBe(NOW);
    expect(serializeHelperInstall(app).health).toBe('critical');
    expect(serializeHelperInstall({ ...app, expiresAt: new Date(Date.now() - 1).toISOString() }).health).toBe('expired');
    expect(projectHelperInstalledApp({ ...app, certificateEndedAt: null }).certificateEndedAt).toBeNull();
    expect(serializeHelperInstall({ ...app, certificateEndedAt: null }).health).toBe('healthy');
  });

  it.each([
    [{}, 'SideLink renews it next.'],
    [{ refreshInProgress: true }, 'A renewal has started. Follow it in Activity.'],
    [{ waitsFor: 'phone' }, 'SideLink renews it as soon as the device is back in reach.'],
    [{ waitsFor: 'sign-in' }, 'Sign in to Apple again so SideLink can renew it.'],
    [{ waitsFor: 'certificate' }, 'On your computer, open Apple Account and replace the certificate, so SideLink can renew this app.'],
    [{ waitsFor: 'unlock' }, 'Apple has locked your Apple Account. Unlock it at iforgot.apple.com and wait about ten minutes. Then sign in on your computer, so SideLink can renew it.'],
    [{ isDue: false, needsRefresh: false }, null],
  ] as Array<[Partial<AutoRefreshState>, string | null]>)('says what happens next: %j', (change, nextStep) => {
    const now = { ...state, ...change };
    expect(projectHelperAutoRefreshState({ ...now, nextStep: nextStepOf(app, now) }, true)).toMatchObject({ nextStep, waitsFor: change.waitsFor ?? null });
  });
});

describe('an app that can only be installed again, on the phone', () => {
  const app = { id: 'a', bundleId: 'b', originalBundleId: 'b', status: 'active', expiresAt: NOW, renewalRepairRequired: true, sourceFileMissing: true } as InstalledApp;

  it.each(['account-gone', 'other-team', 'unclear-team'] as const)('says why and what helps, and leads to no review: %s', (mustInstallAgain) => {
    expect(projectHelperInstalledApp({ ...app, mustInstallAgain })).toMatchObject({
      mustInstallAgain, installAgainText: installAgainText(mustInstallAgain), renewalRepairRequired: false, sourceFileMissing: false,
    });
  });

  it('says nothing for an app that only needs a file', () => {
    expect(projectHelperInstalledApp({ ...app, mustInstallAgain: null })).toMatchObject({ mustInstallAgain: null, installAgainText: null, sourceFileMissing: true });
  });
});

describe('an older phone app, which renews whatever needs a refresh', () => {
  const state = { installedAppId: 'a', bundleId: 'b', appName: 'Demo', deviceUdid: 'd', expiresAt: NOW, isExpired: false, isDue: true, needsRefresh: true,
    msUntilExpiry: 1, refreshInProgress: false, lastRefreshAt: null, lastError: null, waitsFor: null, nextTryAt: null } as AutoRefreshState;
  it.each([
    [{}, true, true], [{}, false, false], [{ refreshInProgress: true }, true, false], [{ needsRefresh: false }, true, false],
    ...(['sign-in', 'unlock', 'sign-in-pause', 'certificate', 'retry', 'certificate-retry', 'old-certificate', 'apple-answer', 'phone', 'owner'] as const).map((waitsFor) => [{ waitsFor }, true, false] as const),
  ] as Array<[Partial<AutoRefreshState>, boolean, boolean]>)('leaves alone what waits for something: %j, automatic %s', (change, automatic, renews) => {
    expect(projectHelperAutoRefreshState({ ...state, ...change }, automatic)).toMatchObject({ needsRefresh: renews, mayRenewInBackground: renews, isDue: true });
  });
});

describe('what the phone hears about a renewal that did not start in the background', () => {
  const state = { installedAppId: 'a', bundleId: 'b', appName: 'Demo', deviceUdid: 'd', expiresAt: NOW, isExpired: false, isDue: true, needsRefresh: true,
    msUntilExpiry: 1, refreshInProgress: false, lastRefreshAt: null, lastError: 'RAW-ERROR', failureReason: 'RAW-ERROR', waitsFor: 'retry', nextTryAt: NOW, nextStep: 'SideLink tries again at 5:00 PM.' } as AutoRefreshState;
  // The phone counts a renewal that did not start as requested without a task, and as a failure with any refusal. Only this is neither.
  it.each([
    [{}, 'too_early', 'SideLink tries again at 5:00 PM.'],
    [{ waitsFor: 'phone', nextTryAt: null, nextStep: 'SideLink renews it as soon as the device is back in reach.' }, null, 'SideLink renews it as soon as the device is back in reach.'],
    [{ isDue: false, needsRefresh: false, waitsFor: null, nextTryAt: null, nextStep: null }, 'not_due', 'Not due yet, so nothing was done'],
  ] as Array<[Partial<AutoRefreshState>, string | null, string]>)('has everything the phone needs to read a task, and says why: %j', (change, outcomeReason, detail) => {
    const answer = projectHelperWaitingRenewal({ ...state, ...change });
    expect(answer).toEqual({ disposition: 'waiting', job: {
      id: 'waiting-a', title: 'Renew Demo', detail, operation: 'refresh', status: 'completed', outcome: 'not_needed', outcomeReason, currentStep: null, steps: [], revision: 0,
      createdAt: expect.any(String), updatedAt: expect.any(String), eligibleCommands: [],
    } });
    expect(JSON.stringify(answer)).not.toContain('RAW-ERROR');
  });
});

describe('what the phone hears about a renewal that failed', () => {
  const lastError = (change: Partial<AutoRefreshState>) => projectHelperAutoRefreshState({ installedAppId: 'a', bundleId: 'b', appName: 'Demo', deviceUdid: 'd', expiresAt: NOW, isExpired: false, isDue: true, needsRefresh: true,
    msUntilExpiry: 1, refreshInProgress: false, lastRefreshAt: null, lastError: 'RAW-ERROR', waitsFor: 'retry', nextTryAt: null, nextStep: null, failureReason: 'RAW-ERROR', ...change }, true).lastError;
  it('says what to do when only that helps', () => {
    expect(lastError({})).toBe('The last renewal did not work.');
    const missing = new CertificateMissingError('Apple no longer shows it.').message;
    expect(lastError({ waitsFor: 'certificate', lastError: missing })).toBe('Replace the certificate on your computer.');
    // A pause is no failure, and the next step says how long.
    expect(lastError({ waitsFor: 'sign-in-pause' })).toBeNull();
    // An older phone app shows this line alone, and would blame the renewal for a locked account.
    expect(lastError({ waitsFor: 'unlock' })).toBeNull();
    // An early renewal by hand: the app is not due, so nothing waits.
    expect(lastError({ waitsFor: null, needsRefresh: false, isDue: false, lastError: missing })).toBe('Replace the certificate on your computer.');
    expect(lastError({ waitsFor: null, lastError: null })).toBeNull();
  });
});

describe('what the phone hears about a job that failed', () => {
  const detail = (error: string) => projectHelperJob({ db: { getInstalledApp: () => null, getIpaMetadata: () => null, getAppleAccount: () => null, listCertificateMetadata: () => [{ createdAt: '2026-01-01T00:00:00.000Z', revokedAt: null, expiresAt: '2999-01-01T00:00:00.000Z', notSeenSince: '2026-01-01T00:00:00.000Z' }] }, appleAccounts: { get: () => null, getCodeRequest: () => null } } as unknown as AppContext,
    { ...makeJob('account'), status: 'failed', currentStep: 'provision', error }).detail;

  it('says the reason when SideLink knows it, and else the step', () => {
    expect(detail('The device is not connected. Connect it with a cable, or bring it to the same Wi-Fi, and try again.')).toBe('Failed. The device is not connected.');
    expect(detail('RAW-ERROR')).toBe('Failed while setting the app up at Apple');
    expect(detail(describeError(accountLocked()))).toBe('Failed. Apple has locked this Apple Account.');
  });

  it('leads to the computer when only a new certificate helps', () => {
    expect(detail(new CertificateMissingError('RAW-ERROR').message)).toBe('Failed. On your computer, open Apple Account and replace the certificate. Then try again.');
  });

  it('says when it works again after one press too many, and nothing else from the saved error', () => {
    const at = Date.now() + 3 * 86_400_000;
    const message = describeError(new CertificatePausedError(at));
    expect(detail(`${message} RAW-ERROR`)).toBe(`Failed. SideLink has asked Apple for a new certificate with this account several times. You can try again after ${formatWhen(at)}.`);
    expect(detail('RAW-ERROR You can try again after 2:05 PM')).not.toContain('RAW-ERROR');
    expect(detail('RAW-ERROR')).toMatch(/^Failed /);
  });

  it('says until when SideLink waits before it signs in, as it is now, and nothing of that when it is over', () => {
    const at = new Date(Date.now() + 3 * 86_400_000).toISOString();
    const job = { ...makeJob('account'), status: 'failed', currentStep: 'authenticate', error: new SignInPausedError('RAW-ERROR The next sign-in is possible at', '2:05 PM', '').message } as const;
    const detail = (signInPausedUntil: string | null) => projectHelperJob({ db: { getInstalledApp: () => null, getIpaMetadata: () => null, getAppleAccount: () => null, listCertificateMetadata: () => [] }, appleAccounts: { get: () => ({ signInPausedUntil }), getCodeRequest: () => null } } as unknown as AppContext, job).detail;
    expect(detail(at)).toBe(`SideLink waits before it signs in to Apple again, so that Apple does not lock the account. The next time is possible at ${formatWhen(at)}.`);
    expect(detail(null)).toBe('Failed. It was too early to sign in to Apple again.');
  });
});

it('the phone hears what an install left out, in whole sentences and without what does not belong there', () => {
  const noteOf = (note?: string) => {
    const job = makeJob('account');
    return projectHelperJob({ db: { getInstalledApp: () => null, getIpaMetadata: () => null }, appleAccounts: { get: () => null, getCodeRequest: () => null } } as unknown as AppContext,
      { ...job, steps: [{ ...job.steps[0], note }] }).steps[0];
  };
  const longest = describeLeftOut(['watch app', 'App Clip']);
  expect(noteOf(longest).note).toBe(longest);
  expect(noteOf('Left\n out\u202e').note).toBe('Left out');
  for (const nothing of [undefined, ' ', '/Users/someone/trail.ipa']) expect(noteOf(nothing)).not.toHaveProperty('note');
});

describe('what the phone hears about a job that waits for a code', () => {
  const detail = (error: string | null, request: Apple2FARequiredError | null = null) => projectHelperJob({
    db: { getInstalledApp: () => null, getIpaMetadata: () => null }, appleAccounts: { get: () => ({ appleId: 'owner@example.com' }), getCodeRequest: () => request },
  } as unknown as AppContext, { ...makeJob('account'), status: 'waiting_2fa', currentStep: 'authenticate', error }).detail;
  const open = (delivery: Apple2FARequiredError['delivery']) => Object.assign(new Apple2FARequiredError('secondaryAuth', [{ id: 1, numberWithDialCode: '••12' }]), { delivery });

  it.each([
    [CODE_PROBLEMS.APPLE_2FA_INVALID_CODE, 'That code was wrong. Enter the newest code from Apple.'],
    [CODE_PROBLEMS.APPLE_2FA_NOT_CHECKED, 'Your computer could not reach Apple to check the code. Try again.'],
    [CODE_PROBLEMS.APPLE_2FA_ASKED_AGAIN, 'Apple sent another code. Enter that one.'],
    ['RAW-ERROR', 'That code did not work. Enter the newest one.'],
  ])('%s', (error, words) => expect(detail(error)).toBe(words));

  it('says where the code went, or that none was sent', () => {
    expect(detail(null)).toBe('Enter the 6-digit code from Apple.');
    expect(detail(null, open({ sentTo: 1 }))).toBe('Enter the 6-digit code Apple sent by SMS to ••12.');
    // This screen cannot ask for another code, so it says where that works.
    expect(detail(null, open({ sentTo: null, problem: new AppleAuthError('APPLE_2FA_SMS_FAILED', 'RAW-ERROR') })))
      .toBe('Apple did not send a code. Ask for one in SideLink on your computer.');
    expect(detail(null, open({ sentTo: null, problem: new AppleAuthError('GSA_HELPER_TIMEOUT', 'RAW-ERROR') })))
      .toBe('Your computer could not reach Apple to send a code. Ask for one in SideLink on your computer.');
    // A refused SMS does not take the code on the devices away.
    expect(detail(null, open({ sentTo: 'devices', problem: new AppleAuthError('APPLE_2FA_SMS_FAILED', 'RAW-ERROR') })))
      .toBe('Enter the 6-digit code shown on your other Apple devices.');
  });
});

describe('helper REST route allowlists', () => {
  let root = '';
  let ctx: AppContext;
  let app: Express;
  let request: ReturnType<typeof supertest>;
  let token = '';
  let accountId = '';

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-helper-projection-'));
    ctx = createAppContext({
      dataDir: root,
      uploadDir: path.join(root, 'uploads'),
      encryption: createEncryptionProvider('helper-projection-test-secret'),
    });
    app = createApp(ctx);
    request = await localRequest(app);
    token = consumePairingCode(ctx, createPairingCode(ctx).code)!.token;

    accountId = ctx.db.upsertAppleAccount({
      appleId: 'paired-user@example.com',
      teamId: 'TEAMSAFE',
      teamName: 'Personal Team',
      accountType: 'free',
      passwordEncrypted: 'RAW-PASSWORD',
      cookiesJson: 'RAW-COOKIE',
      sessionId: 'RAW-SESSION',
      status: 'active',
    });
    ctx.db.saveCertificate({
      id: 'certificate',
      accountId,
      teamId: 'TEAMSAFE',
      serialNumber: 'SERIAL',
      commonName: 'Development Certificate',
      certificatePem: '-----BEGIN CERTIFICATE-----\nRAW-CERTIFICATE-PEM\n-----END CERTIFICATE-----',
      privateKeyPem: '-----BEGIN PRIVATE KEY-----\nRAW-PRIVATE-KEY\n-----END PRIVATE KEY-----',
      portalCertificateId: 'RAW-PORTAL-CERTIFICATE-ID',
      expiresAt: NOW,
      revokedAt: null,
      createdAt: NOW,
    });
    ctx.db.saveIpa({
      id: 'helper-projection-ipa',
      filename: 'host-generated-name.ipa',
      originalName: 'Demo.ipa',
      filePath: '/private/RAW-IPA-PATH/app.ipa',
      fileSize: 100,
      bundleId: 'com.example.demo',
      bundleName: 'Demo',
      bundleVersion: '1',
      bundleShortVersion: '1.0',
      minOsVersion: null,
      iconData: null,
      entitlements: { privateKeyPem: 'RAW-PRIVATE-KEY', safe: true },
      warnings: [],
      extensions: [],
      uploadedAt: NOW,
    });
    ctx.db.upsertInstalledApp({
      id: 'installed',
      deviceUdid: 'helper-projection-device',
      accountId,
      ipaId: 'helper-projection-ipa',
      status: 'active',
      bundleId: 'com.example.demo.signed',
      originalBundleId: 'com.example.demo',
      appName: 'Demo',
      appVersion: '1.0',
      certificateId: 'certificate',
      profileId: 'RAW-PROFILE',
      signedIpaPath: '/private/RAW-SIGNED-PATH/app.ipa',
      installedAt: NOW,
      expiresAt: NOW,
      lastRefreshAt: null,
      refreshCount: 1,
    });
    ctx.db.saveAppId({
      id: 'app-id',
      accountId,
      teamId: 'TEAMSAFE',
      portalAppIdId: 'portal-app-id',
      bundleId: 'com.example.demo.signed',
      name: 'Demo',
      originalBundleId: 'com.example.demo',
      createdAt: NOW,
    });
    ctx.db.upsertSource({
      id: 'source',
      name: 'Source',
      url: 'https://example.com/source.json',
      identifier: 'com.example.source',
      iconURL: null,
      enabled: true,
      isBuiltIn: false,
      cachedManifest: poison({
        name: 'Source',
        apps: [poison({
          name: 'Demo',
          bundleIdentifier: 'com.example.demo',
          downloadURL: 'https://example.com/demo.ipa',
        })],
      }),
      lastFetchedAt: NOW,
      createdAt: NOW,
    });
    ctx.db.appendLog(poison({
      id: 'log',
      level: 'error',
      code: 'SYS_ERROR',
      message: 'RAW-ERROR /private/RAW-IPA-PATH private@example.com',
      meta: { poison: 'RAW-META' },
      at: NOW,
    }));
    ctx.db.createJob(makeJob(accountId));
    ctx.db.appendJobLog({
      id: 'job-log',
      jobId: 'helper-projection-job',
      step: 'sign',
      level: 'error',
      message: 'password=RAW-PASSWORD /private/RAW-IPA-PATH private@example.com',
      meta: { poison: 'RAW-META' },
      at: NOW,
    });

    vi.spyOn(ctx.scheduler, 'getAutoRefreshStates').mockReturnValue([{
      installedAppId: 'installed',
      bundleId: 'com.example.demo.signed',
      appName: 'Demo',
      deviceUdid: 'helper-projection-device',
      expiresAt: NOW,
      isExpired: false,
      isDue: true,
      needsRefresh: true,
      msUntilExpiry: 1,
      refreshInProgress: false,
      waitsFor: 'owner',
      nextTryAt: null,
      nextStep: 'Automatic renewal is off, so SideLink waits until you renew it yourself.',
      lastRefreshAt: null,
      lastError: 'RAW-ERROR /private/RAW-IPA-PATH',
      failureReason: 'RAW-ERROR /private/RAW-IPA-PATH',
    }]);
    vi.spyOn(ctx.devices, 'get').mockReturnValue({
      udid: 'helper-projection-device',
      name: 'Test iPhone',
      model: 'iPhone',
      productType: 'iPhone17,1',
      iosVersion: '26.0',
      connection: 'online',
      transport: 'usb',
      wifiAddress: null,
      paired: true,
    });
    vi.spyOn(ctx.devices, 'list').mockReturnValue([ctx.devices.get('helper-projection-device')!]);
    vi.spyOn(ctx.devices, 'listInstalledApps').mockResolvedValue([
      'com.example.demo.signed',
      'com.example.unmanaged',
    ]);
  });

  afterAll(() => {
    ctx.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('uses a metadata-only certificate query and returns only Swift-required metadata', async () => {
    const decrypt = vi.spyOn(ctx.encryption, 'decrypt');
    const response = await request.get('/api/helper/certificates')
      .set('x-sidelink-helper-token', token);

    expect(response.status).toBe(200);
    expect(response.body.data).toHaveLength(1);
    expect(Object.keys(response.body.data[0]).sort()).toEqual(CERTIFICATE_KEYS);
    // The private key is not opened for a list.
    const { key } = ctx.db.prepare('SELECT private_key_pem_enc AS key FROM certificates').get() as { key: string };
    expect(key).toBeTruthy();
    expect(decrypt).not.toHaveBeenCalledWith(key);
    decrypt.mockRestore();
    expectNoRawHostState(response.body);
    expect(JSON.stringify(response.body)).not.toContain('RAW-PORTAL-CERTIFICATE-ID');
  });

  it('tells the page and the phone that SideLink cannot see a certificate at Apple, until it has ended', () => {
    const seen = () => listAppleCertificates(ctx).map(({ notSeenSince }) => notSeenSince);
    expect(seen()).toEqual([null]);
    ctx.db.noteCertificateNotSeen('certificate');
    expect(seen()).toEqual([expect.any(String)]);
    ctx.db.markCertificateEndedAtApple('certificate');
    expect(seen()).toEqual([null]);
  });

  it('keeps every helper GET response behind recursive allowlists', async () => {
    const paths = [
      '/api/helper/today',
      '/api/helper/status',
      '/api/helper/config',
      '/api/helper/sources',
      '/api/helper/auto-refresh-states',
      '/api/helper/accounts',
      `/api/helper/apple/accounts/${accountId}/removal`,
      '/api/helper/devices',
      '/api/helper/ipas',
      '/api/helper/jobs',
      '/api/helper/jobs/helper-projection-job',
      '/api/helper/jobs/helper-projection-job/logs',
      '/api/helper/jobs/by-key/a-key-nobody-sent',
      '/api/helper/apps',
      '/api/helper/logs',
      '/api/helper/app-ids',
      '/api/helper/app-ids/usage',
      '/api/helper/certificates',
      '/api/helper/trusted-sources',
      '/api/helper/devices/helper-projection-device/all-apps',
      '/api/helper/doctor',
    ];

    const responses = await Promise.all(paths.map((route) => request.get(route)
      .set('x-sidelink-helper-token', token)));
    for (const [index, response] of responses.entries()) {
      expect(response.status, paths[index]).toBe(200);
      expectNoRawHostState(response.body);
    }

    const byPath = new Map(paths.map((route, index) => [route, responses[index].body]));
    expect(Object.keys(byPath.get('/api/helper/ipas').data[0]).sort()).toEqual(IPA_KEYS);
    expect(Object.keys(byPath.get('/api/helper/apps').data[0]).sort()).toEqual(INSTALLED_APP_KEYS);
    expect(byPath.get('/api/helper/jobs/helper-projection-job').data.title)
      .toBe('Install Durable Helper Name');
    expect(byPath.get('/api/helper/jobs/by-key/a-key-nobody-sent')).toEqual({ ok: true, data: null });
    expect(byPath.get(`/api/helper/apple/accounts/${accountId}/removal`).data.message).toContain('Remove paired-user@example.com?');
    expect(byPath.get('/api/helper/auto-refresh-states').data[0].lastError)
      .toBe('The last renewal did not work.');
    expect(Object.keys(byPath.get('/api/helper/logs').data[0]).sort())
      .toEqual(['at', 'code', 'id', 'level', 'message']);
    expect(byPath.get('/api/helper/logs').data[0].message).toBe('Error: sys error.');
    expect(Object.keys(byPath.get('/api/helper/app-ids').data[0]).sort()).toEqual(APP_ID_KEYS);
    expect(JSON.stringify(byPath.get('/api/helper/config'))).not.toContain(accountId);
  });

  it.each(['GSA_UNANSWERED', 'GSA_HELPER_TIMEOUT', 'GSA_HELPER_NO_OUTPUT', 'APPLE_NO_ANSWER'])('does not blame the account when Apple was not reached: %s', async (internal) => {
    const signIn = vi.spyOn(ctx.appleAccounts, 'signIn').mockRejectedValueOnce(new AppleAuthError(internal, 'RAW-UPSTREAM-SECRET'));
    try {
      const response = await request.post('/api/helper/apple/signin').set('x-sidelink-helper-token', token).send({ appleId: 'paired-user@example.com', password: 'valid-password' });
      expect(response.body).toEqual({ ok: false, code: 'APPLE_NOT_REACHED', error: 'Your computer could not reach Apple. Try again.' });
    } finally {
      signIn.mockRestore();
    }
  });

  it.each([
    ['APPLE_REFUSES_SIGN_IN', /did not look at your password/],
    ['APPLE_REFUSES_IDENTITY', /not about your password/],
    ['APPLE_WANTS_A_PAUSE', /too many from your computer\. Sign in again later/],
    ['APPLE_NO_IDENTITY', /asks for a new code/],
  ])('does not blame the password when Apple did not look at it: %s', async (code, words) => {
    const signIn = vi.spyOn(ctx.appleAccounts, 'signIn').mockRejectedValueOnce(new AppleAuthError(code, 'RAW-UPSTREAM-SECRET'));
    try {
      const response = await request.post('/api/helper/apple/signin').set('x-sidelink-helper-token', token).send({ appleId: 'paired-user@example.com', password: 'valid-password' });
      expect(response.body).toEqual({ ok: false, code, error: expect.stringMatching(words) });
    } finally {
      signIn.mockRestore();
    }
  });

  it.each([
    [new AppleAuthError('APPLE_AUTH_ACCOUNT_LOCKED', 'RAW-UPSTREAM-SECRET'), 'APPLE_ACCOUNT_LOCKED', /iforgot\.apple\.com .* on your computer\.$/],
    [new AppleAuthError('APPLE_AUTH_SAME_PASSWORD', 'RAW-UPSTREAM-SECRET'), 'APPLE_SAME_PASSWORD', /Type another one\.$/],
    [new AppleAuthError('APPLE_IDENTITY_REFUSED', 'RAW-UPSTREAM-SECRET'), 'APPLE_REFUSES_IDENTITY', /not about your password/],
    [new AppleAuthError('GSA_NOT_REACHED', 'RAW-UPSTREAM-SECRET'), 'APPLE_NOT_REACHED', /could not reach Apple/],
    [new SignInPausedError('RAW-UPSTREAM-SECRET', '2:05 PM', 'RAW'), 'APPLE_SIGN_IN_PAUSED', /possible at 2:05 PM\.$/],
    [new SignInPausedError('RAW-UPSTREAM-SECRET', '2:05 PM', 'RAW', 'APPLE_WANTS_A_PAUSE'), 'APPLE_SIGN_IN_PAUSED', /possible at 2:05 PM\.$/],
  ])('says on the phone why SideLink does not sign in: %#', async (problem, code, words) => {
    const signIn = vi.spyOn(ctx.appleAccounts, 'signIn').mockRejectedValueOnce(problem);
    try {
      const response = await request.post('/api/helper/apple/signin').set('x-sidelink-helper-token', token).send({ appleId: 'paired-user@example.com', password: 'valid-password' });
      expect(response.body).toEqual({ ok: false, code, error: expect.stringMatching(words) });
      expect(JSON.stringify(response.body)).not.toContain('RAW');
    } finally {
      signIn.mockRestore();
    }
  });

  it('projects Apple sign-in and 2FA failures into exact safe helper errors', async () => {
    const signIn = vi.spyOn(ctx.appleAccounts, 'signIn').mockRejectedValueOnce(
      new AppleAuthError('GSA_ERROR', 'RAW-UPSTREAM-SECRET sign-in diagnostics'),
    );
    const submit2FA = vi.spyOn(ctx.appleAccounts, 'submit2FA').mockRejectedValueOnce(
      new AppleAuthError('APPLE_2FA_FAILED', 'RAW-UPSTREAM-SECRET 2FA diagnostics'),
    );

    try {
      const signInResponse = await request.post('/api/helper/apple/signin')
        .set('x-sidelink-helper-token', token)
        .send({ appleId: 'paired-user@example.com', password: 'valid-password' });
      const twoFAResponse = await request.post('/api/helper/apple/2fa')
        .set('x-sidelink-helper-token', token)
        .send({
          appleId: 'paired-user@example.com',
          password: 'valid-password',
          code: '123456',
        });

      expect(signInResponse.status).toBe(401);
      expect(signInResponse.body).toEqual({
        ok: false,
        code: 'APPLE_AUTH_FAILED',
        error: 'Signing in to Apple did not work. Check the Apple Account on your computer.',
      });
      expect(twoFAResponse.status).toBe(401);
      expect(twoFAResponse.body).toEqual({
        ok: false,
        code: 'APPLE_2FA_FAILED',
        error: 'Apple did not accept the code. Sign in again.',
        // No request is open any more, so only a new sign-in helps.
        data: null,
      });
      expect(JSON.stringify([signInResponse.body, twoFAResponse.body]))
        .not.toContain('RAW-UPSTREAM-SECRET');
    } finally {
      signIn.mockRestore();
      submit2FA.mockRestore();
    }
  });

  it.each([
    ['APPLE_2FA_INVALID_CODE', 'APPLE_2FA_INVALID_CODE', 'That code was wrong. Enter the newest code from Apple.'],
    ['APPLE_2FA_ASKED_AGAIN', 'APPLE_2FA_ASKED_AGAIN', 'Apple sent another code. Enter that one.'],
    ['APPLE_2FA_NOT_CHECKED', 'APPLE_2FA_NOT_CHECKED', 'Your computer could not reach Apple to check the code. Try again.'],
    ['APPLE_2FA_PUSH_FAILED', 'APPLE_2FA_DELIVERY_FAILED', 'Apple did not send a code. Try another phone number, or ask again later.'],
    ['APPLE_2FA_SMS_FAILED', 'APPLE_2FA_DELIVERY_FAILED', 'Apple did not send a code. Try another phone number, or ask again later.'],
    ['APPLE_2FA_SEND_UNANSWERED', 'APPLE_2FA_SEND_UNANSWERED', 'Your computer could not reach Apple to send a code. Try again.'],
  ])('tells the phone what to do after %s', async (internal, code, error) => {
    const complete = vi.spyOn(ctx.appleAccounts, 'complete2FAForAccount')
      .mockRejectedValueOnce(new AppleAuthError(internal, 'RAW-UPSTREAM-SECRET'));
    try {
      const response = await request.post(`/api/helper/apple/accounts/${accountId}/reauth/2fa`)
        .set('x-sidelink-helper-token', token)
        .send({ code: '123456' });
      expect(response.status).toBe(401);
      expect(response.body).toEqual({ ok: false, code, error, data: null });
    } finally {
      complete.mockRestore();
    }
  });

  describe('a code request in the phone\'s own account form', () => {
    const phones = [{ id: 1, numberWithDialCode: '+1 (•••) •••-••12' }, { id: 2, numberWithDialCode: '+1 (•••) •••-••34' }];
    const appleId = 'paired-user@example.com';
    const open = (delivery: Apple2FARequiredError['delivery']) => Object.assign(new Apple2FARequiredError('secondaryAuth', phones), { delivery });
    const refused = new AppleAuthError('APPLE_2FA_SMS_FAILED', 'Apple did not send the SMS: RAW-UPSTREAM-SECRET');
    const post = (path: string, body: object) => request.post(`/api/helper/apple/${path}`).set('x-sidelink-helper-token', token).send(body);
    afterEach(() => vi.restoreAllMocks());

    it.each([
      [{ sentTo: 'devices' }, 'Enter the 6-digit code shown on your other Apple devices.', null],
      [{ sentTo: 2 }, 'Enter the 6-digit code Apple sent by SMS to +1 (•••) •••-••34.', null],
      [{ sentTo: null, problem: refused }, 'Apple has not sent a code yet.', 'Apple did not send a code. Try another phone number, or ask again later.'],
      [{ sentTo: 1, problem: new AppleAuthError('APPLE_2FA_SEND_UNANSWERED', 'RAW-UPSTREAM-SECRET') }, 'Enter the 6-digit code Apple sent by SMS to +1 (•••) •••-••12.', 'Your computer could not reach Apple to send a code. Try again.'],
      [{ sentTo: null, problem: new AppleAuthError('GSA_HELPER_TIMEOUT', 'RAW-UPSTREAM-SECRET') }, 'Apple has not sent a code yet.', 'Your computer could not reach Apple to send a code. Try again.'],
      [{ sentTo: null, problem: new Error('RAW-UPSTREAM-SECRET') }, 'Apple has not sent a code yet.', 'Your computer could not reach Apple to send a code. Try again.'],
    ] as Array<[Apple2FARequiredError['delivery'], string, string | null]>)('says where the code went and what went wrong: %#', async (delivery, codeHint, codeProblem) => {
      const data = { requires2FA: true, id: expect.stringMatching(/^[0-9a-f-]{36}$/), msLeft: expect.any(Number), authType: 'secondaryAuth', trustedPhoneNumbers: phones, codesSent: 0, codeHint, codeProblem };
      vi.spyOn(ctx.appleAccounts, 'signIn').mockRejectedValue(open(delivery));
      vi.spyOn(ctx.appleAccounts, 'reauthenticate').mockRejectedValue(open(delivery));
      vi.spyOn(ctx.appleAccounts, 'requestSMS').mockResolvedValue(open(delivery));
      vi.spyOn(ctx.appleAccounts, 'resendCode').mockResolvedValue(open(delivery));
      for (const response of await Promise.all([
        post('signin', { appleId, password: 'valid-password' }), post(`accounts/${accountId}/reauth`, {}),
        post('2fa/sms', { appleId, phoneId: 2 }), post('2fa/resend', { appleId }),
      ])) {
        expect(response.status).toBe(200);
        expect(response.body).toEqual({ ok: true, data });
      }
    });

    it('stays open after a wrong code and a refused SMS, and says so', async () => {
      vi.spyOn(ctx.appleAccounts, 'getCodeRequest').mockReturnValue(open({ sentTo: 'devices', problem: refused }));
      vi.spyOn(ctx.appleAccounts, 'submit2FA').mockRejectedValue(new AppleAuthError('APPLE_2FA_INVALID_CODE', 'RAW-UPSTREAM-SECRET'));
      vi.spyOn(ctx.appleAccounts, 'requestSMS').mockRejectedValue(refused);
      const wrong = await post('2fa', { appleId, password: 'valid-password', code: '123456' });
      expect(wrong.body).toMatchObject({ code: 'APPLE_2FA_INVALID_CODE', data: { requires2FA: true, codeHint: 'Enter the 6-digit code shown on your other Apple devices.' } });
      const sms = await post('2fa/sms', { appleId, phoneId: 2 });
      expect(sms.body).toMatchObject({ code: 'APPLE_2FA_DELIVERY_FAILED', data: { trustedPhoneNumbers: phones } });
      expect(JSON.stringify([wrong.body, sms.body])).not.toContain('RAW-UPSTREAM-SECRET');
    });
  });

  it('sends a new code when the phone asks for one', async () => {
    const resend = vi.spyOn(ctx.appleAccounts, 'resendCode')
      .mockResolvedValueOnce(new Apple2FARequiredError('trustedDeviceSecondaryAuth', []));
    try {
      const response = await request.post('/api/helper/apple/2fa/resend')
        .set('x-sidelink-helper-token', token)
        .send({ appleId: 'paired-user@example.com', requestId: 'the one on the screen' });
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ ok: true, data: { requires2FA: true, authType: 'trustedDeviceSecondaryAuth' } });
      expect(resend).toHaveBeenCalledWith('paired-user@example.com', 'the one on the screen');

      const stranger = await request.post('/api/helper/apple/2fa/resend').send({ appleId: 'paired-user@example.com' });
      expect(stranger.status).toBe(401);
      expect(resend).toHaveBeenCalledTimes(1);
    } finally {
      resend.mockRestore();
    }
  });

  it('projects representative source and internal failures without raw messages', async () => {
    const add = vi.spyOn(ctx.sources, 'add').mockRejectedValueOnce(
      new AppError('REMOTE_HTTP_ERROR', 'RAW-UPSTREAM-SECRET remote response', 400),
    );
    const refresh = vi.spyOn(ctx.sources, 'refresh').mockRejectedValueOnce(
      new Error('RAW-UPSTREAM-SECRET internal stack'),
    );

    try {
      const remoteResponse = await request.post('/api/helper/sources')
        .set('x-sidelink-helper-token', token)
        .send({ url: 'https://example.com/another-source.json' });
      const internalResponse = await request.post('/api/helper/sources/source/refresh')
        .set('x-sidelink-helper-token', token);

      expect(remoteResponse.status).toBe(400);
      expect(remoteResponse.body).toEqual({
        ok: false,
        code: 'REMOTE_RESOURCE_UNAVAILABLE',
        error: 'Your computer could not load that address. Check it, or try again later.',
      });
      expect(internalResponse.status).toBe(500);
      expect(internalResponse.body).toEqual({
        ok: false,
        code: 'INTERNAL_ERROR',
        error: 'Something went wrong on your computer.',
      });
      expect(JSON.stringify([remoteResponse.body, internalResponse.body]))
        .not.toContain('RAW-UPSTREAM-SECRET');
    } finally {
      add.mockRestore();
      refresh.mockRestore();
    }
  });

  it('uses the same safe exception boundary for pairing but not desktop administration', async () => {
    expect(isHelperErrorBoundaryPath('/api/helper/apple/signin?retry=true')).toBe(true);
    expect(isHelperErrorBoundaryPath('/api/system/pair')).toBe(true);
    expect(isHelperErrorBoundaryPath('/API/HELPER/apple/signin/')).toBe(true);
    expect(isHelperErrorBoundaryPath('/API/SYSTEM/PAIR/')).toBe(true);
    expect(isHelperErrorBoundaryPath('/api/apple/signin')).toBe(false);
    expect(isHelperErrorBoundaryPath('/api/system/pairing')).toBe(false);

    const malformedPairing = await request.post('/api/system/pair')
      .set('Content-Type', 'application/json')
      .send('{"code":"RAW-UPSTREAM-SECRET"');

    expect(malformedPairing.status).toBe(400);
    expect(malformedPairing.body).toEqual({
      ok: false,
      code: 'INVALID_REQUEST',
      error: 'Something in this request was wrong or missing. Check what you entered.',
    });
    expect(JSON.stringify(malformedPairing.body)).not.toContain('RAW-UPSTREAM-SECRET');
  });

  it('preserves the desktop administrator AppError response contract', async () => {
    const desktopRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-desktop-error-contract-'));
    const desktopContext = createAppContext({
      dataDir: desktopRoot,
      uploadDir: path.join(desktopRoot, 'uploads'),
      encryption: createEncryptionProvider('desktop-error-contract-test-secret'),
    });
    const desktopRequest = await localRequest(createApp(desktopContext));

    try {
      const setup = await desktopRequest.post('/api/auth/setup').send({
        username: 'desktop-admin',
        password: 'desktop-password',
      });
      const setCookie = setup.headers['set-cookie'];
      const cookie = (Array.isArray(setCookie) ? setCookie[0] : setCookie).split(';')[0];
      const add = vi.spyOn(desktopContext.sources, 'add').mockRejectedValueOnce(
        new AppError('DESKTOP_TEST_ERROR', 'RAW-UPSTREAM-SECRET desktop detail', 400),
      );

      try {
        const response = await desktopRequest.post('/api/sources')
          .set('Cookie', cookie)
          .send({ url: 'https://example.com/desktop-source.json' });

        expect(response.status).toBe(400);
        expect(response.body).toEqual({
          ok: false,
          error: 'RAW-UPSTREAM-SECRET desktop detail',
        });
      } finally {
        add.mockRestore();
      }
    } finally {
      desktopContext.shutdown();
      fs.rmSync(desktopRoot, { recursive: true, force: true });
    }
  });
});
