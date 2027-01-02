import { describe, expect, it } from 'vitest';
import {
  projectDailyOperations,
  type DailyOperationsProjectionInput,
} from '../src/server/services/daily-operations-projector';
import { formatDay, formatSpan, formatTime, formatWhen } from '../src/shared/format-day';
import { Apple2FARequiredError, CertificateMissingError, CertificatePausedError, ProvisioningError, ShortProfileError, SignInPausedError, describeError } from '../src/server/utils/errors';
import type { AppleAccountStatus, InstallJob, InstalledApp, RenewalWait } from '../src/shared/types';
import { installAgainText } from '../src/shared/renewal-due';
import { accountLocked } from '../src/server/apple/apple-refusal';

const NOW = new Date('2026-07-20T12:00:00.000Z');

function job(overrides: Partial<InstallJob> = {}): InstallJob {
  return {
    id: 'job-1',
    ipaId: 'ipa-1',
    deviceUdid: 'udid-secret',
    accountId: 'account-1',
    includeExtensions: false,
    bundleIdStrategy: 'randomized',
    customDisplayName: null,
    operation: 'install',
    installedAppId: null,
    outcomeReconciledAt: null,
    status: 'completed',
    currentStep: 'register',
    steps: [],
    error: null,
    revision: 1,
    createdAt: '2026-07-20T10:00:00.000Z',
    updatedAt: '2026-07-20T10:01:00.000Z',
    ...overrides,
    receiptAppName: overrides.receiptAppName ?? 'Demo',
  };
}

function installedApp(overrides: Partial<InstalledApp> = {}): InstalledApp {
  return {
    id: 'installed-1',
    deviceUdid: 'udid-secret',
    accountId: 'account-1',
    ipaId: 'ipa-1',
    status: 'active',
    bundleId: 'com.example.demo',
    originalBundleId: 'com.example.demo',
    appName: 'Demo',
    appVersion: '1.0',
    certificateId: 'certificate-secret',
    profileId: 'profile-secret',
    signedIpaPath: '/private/secret/signed.ipa',
    installedAt: '2026-07-19T12:00:00.000Z',
    expiresAt: '2026-07-21T12:00:00.000Z',
    ...overrides,
  };
}

function input(overrides: Partial<DailyOperationsProjectionInput> = {}): DailyOperationsProjectionInput {
  return {
    settledJobIds: new Set(),
    accounts: [{
      id: 'account-1',
      appleId: 'owner@example.com',
      teamName: 'Personal Team',
      accountType: 'free',
      status: 'active',
    }],
    devices: [{
      udid: 'udid-secret',
      name: 'My iPhone',
      connection: 'online',
      paired: true,
    }],
    ipas: [{ id: 'ipa-1', bundleName: 'Demo' }],
    jobs: [],
    installedApps: [installedApp()],
    scheduler: {
      enabled: true,
      running: true,
      checkIntervalMs: 900_000,
      refreshThresholdMs: 3 * 24 * 60 * 60 * 1_000,
      lastCheckAt: '2026-07-20T11:45:00.000Z',
      lastError: null,
      pendingRefreshCount: 0,
    },
    renewals: [],
    weeklyAppIdUsage: {
      'account-1': {
        accountId: 'account-1',
        teamId: 'TEAM-SECRET',
        used: 2,
        limit: 10,
        windowDays: 7,
      },
    },
    readiness: {
      runtimeSetupComplete: true,
      appleAuthReady: true,
      helperIpaExists: true,
      helperPairingStored: true,
    },
    ...overrides,
  };
}

describe('Daily Operations projector', () => {
  it('prefers the immutable receipt name while retaining legacy source fallbacks', () => {
    const durable = projectDailyOperations(input({
      jobs: [job({
        status: 'running',
        receiptAppName: 'Durable Receipt Name',
        customDisplayName: 'Changed Signing Name',
      })],
      installedApps: [installedApp({ appName: 'Changed Installed Name' })],
      ipas: [{ id: 'ipa-1', bundleName: 'Changed IPA Name' }],
    }), NOW);
    expect(durable.operations[0]).toMatchObject({
      appName: 'Durable Receipt Name',
      title: 'Install Durable Receipt Name',
    });

    const legacy = projectDailyOperations(input({
      jobs: [job({
        status: 'running',
        receiptAppName: '',
        customDisplayName: null,
      })],
      installedApps: [installedApp({ appName: 'Legacy Installed Name' })],
      ipas: [{ id: 'ipa-1', bundleName: 'Legacy IPA Name' }],
    }), NOW);
    expect(legacy.operations[0]).toMatchObject({
      appName: 'Legacy IPA Name',
      title: 'Install Legacy IPA Name',
    });
  });

  it('orders every active operation deterministically and bounds terminal outcomes independently', () => {
    const terminal = Array.from({ length: 55 }, (_, index) => job({
      id: `terminal-${String(index).padStart(2, '0')}`,
      status: index % 2 === 0 ? 'completed' : 'failed',
      revision: index,
      updatedAt: new Date(NOW.getTime() - index * 1_000).toISOString(),
    }));
    const active = [
      job({ id: 'queued', status: 'queued', currentStep: null, updatedAt: '2026-07-20T11:59:59.000Z' }),
      job({ id: 'running-b', status: 'running', currentStep: 'install', updatedAt: '2026-07-20T11:58:00.000Z' }),
      job({ id: 'running-a', status: 'running', currentStep: 'sign', updatedAt: '2026-07-20T11:58:00.000Z' }),
      job({ id: 'waiting', status: 'waiting_2fa', currentStep: 'authenticate', updatedAt: '2026-07-19T00:00:00.000Z' }),
    ];

    const snapshot = projectDailyOperations(input({ jobs: [...terminal, ...active] }), NOW);

    expect(snapshot.operations.map((operation) => operation.jobId)).toEqual([
      'waiting', 'running-a', 'running-b', 'queued',
    ]);
    expect(snapshot.operations).toEqual(expect.arrayContaining([
      expect.objectContaining({
        jobId: 'waiting',
        revision: 1,
        eligibleCommands: ['cancel', 'submit_2fa'],
        target: { kind: 'job', jobId: 'waiting' },
      }),
      expect.objectContaining({ jobId: 'queued', eligibleCommands: ['cancel'] }),
      expect.objectContaining({ jobId: 'running-a', eligibleCommands: ['cancel'] }),
      // The phone is already installing this one.
      expect.objectContaining({ jobId: 'running-b', eligibleCommands: [] }),
    ]));
    expect(snapshot.actions[0]).toMatchObject({ id: 'waiting-2fa', tone: 'critical' });
    expect(snapshot.recentOutcomes).toHaveLength(4);
    expect(snapshot.recentOutcomes.map((outcome) => outcome.jobId)).toEqual([
      'terminal-00', 'terminal-01', 'terminal-02', 'terminal-03',
    ]);
    expect(snapshot.recentOutcomes.every((outcome) => ['completed', 'failed'].includes(outcome.status))).toBe(true);
  });

  it('does not duplicate expired recovery work and does not turn completed jobs into attention', () => {
    const expired = installedApp({ expiresAt: '2026-07-19T12:00:00.000Z' });
    const snapshot = projectDailyOperations(input({
      installedApps: [expired],
      jobs: [
        job({
          id: 'refreshing',
          operation: 'refresh',
          installedAppId: expired.id,
          status: 'running',
        }),
        job({ id: 'completed', status: 'completed' }),
      ],
    }), NOW);

    expect(snapshot.expiryPressure[0]).toMatchObject({ expired: true, recoveryInFlight: true });
    expect(snapshot.actions.map((action) => action.id)).not.toContain('expired-apps');
    expect(snapshot.actions.map((action) => action.id)).not.toContain('completed');
  });

  it('says that paired iPhones cannot connect while another program has the port', () => {
    const entry = (portTaken: number | null) => projectDailyOperations(input({ portTaken }), NOW).actions.find(({ id }) => id === 'port-taken');
    expect(entry(null)).toBeUndefined();
    expect(entry(4010)).toMatchObject({
      title: 'Paired iPhones cannot connect',
      detail: 'Another program on this computer uses port 4010. Quit that program, then restart SideLink.',
      tone: 'critical',
    });
  });

  describe('apps whose file was deleted', () => {
    const inDays = (days: number) => new Date(NOW.getTime() + days * 86_400_000).toISOString();
    const missing = (...apps: Array<Parameters<typeof installedApp>[0]>) => projectDailyOperations(input({
      installedApps: apps.map((app, index) => installedApp({ id: `app-${index}`, ipaId: null, renewalRepairRequired: true, sourceFileMissing: true, ...app })),
    }), NOW);

    it('get one entry that asks for the file, by when, and does not blame an older version', () => {
      const snapshot = missing({ appName: 'Field Notes', expiresAt: inDays(4) });
      expect(snapshot.actions).toHaveLength(1);
      expect(snapshot.actions[0]).toMatchObject({
        id: 'missing-source-ipa',
        title: 'Field Notes will stop renewing',
        detail: `It stops working on ${formatDay(inDays(4))}. SideLink no longer has the file it was installed from. Upload the same file again.`,
        action: 'Open Library',
        tone: 'warning',
        target: { kind: 'library' },
      });
      expect(snapshot.headline).toBe('Field Notes will stop renewing');
      expect(snapshot.summary).not.toMatch(/older version/);
    });

    it('are urgent once a renewal is due', () => {
      const snapshot = missing({ appName: 'Trail Log', expiresAt: inDays(5) }, { appName: 'Field Notes', expiresAt: inDays(-1) });
      expect(snapshot.actions).toHaveLength(1);
      expect(snapshot.actions[0]).toMatchObject({
        title: '2 apps will stop renewing',
        detail: 'Field Notes has already expired. SideLink no longer has the files they were installed from. Upload the same files again.',
        tone: 'critical',
      });
    });

    it('are to be installed again when they have another Apple team, whatever else they need, and their data comes first', () => {
      const snapshot = missing({ appName: 'Field Notes', expiresAt: inDays(4), mustInstallAgain: 'other-team' });
      expect(snapshot.actions).toMatchObject([{ id: 'other-team', title: 'Field Notes will stop renewing', action: 'Open Library', target: { kind: 'library' },
        detail: `It stops working on ${formatDay(inDays(4))}. ${installAgainText('other-team')}` }]);
      const both = missing({ mustInstallAgain: 'other-team', expiresAt: inDays(4) }, { mustInstallAgain: 'other-team', expiresAt: inDays(5) });
      expect(both.actions[0].detail).toContain(installAgainText('other-team', false));
    });

    it('are asked for the review only when it has to come first', () => {
      const snapshot = missing({ sourceFileMissing: false });
      expect(snapshot.actions.map(({ id }) => id)).toEqual(['renewal-repair']);
    });
  });

  describe('apps an older version installed', () => {
    const review = (apps: Array<Parameters<typeof installedApp>[0]>, overrides: Parameters<typeof input>[0] = {}) => {
      const snapshot = projectDailyOperations(input({
        installedApps: apps.map((app, index) => installedApp({ id: `old-${index}`, renewalRepairRequired: true, ...app })),
        ...overrides,
      }), NOW);
      return { snapshot, action: snapshot.actions.find((action) => action.id === 'renewal-repair') };
    };
    const inDays = (days: number) => new Date(NOW.getTime() + days * 86_400_000).toISOString();

    it('says which app stops renewing and by when', () => {
      const { snapshot, action } = review([{ appName: 'Field Notes', expiresAt: inDays(1) }]);
      expect(action).toMatchObject({
        title: 'Field Notes will stop renewing',
        detail: `It stops working on ${formatDay(inDays(1))}. Review its settings once on your computer so SideLink can keep renewing it.`,
        action: 'Review settings',
        tone: 'critical',
        target: { kind: 'installed_app', installedAppId: 'old-0' },
      });
      expect(snapshot.headline).toBe('Field Notes will stop renewing');
    });

    it('counts several and opens the one that stops first', () => {
      const { action } = review([
        { appName: 'Trail Log', expiresAt: inDays(6) },
        { appName: 'Field Notes', expiresAt: inDays(4) },
        { appName: 'Tide Table', expiresAt: inDays(5) },
      ]);
      expect(action).toMatchObject({
        title: '3 apps will stop renewing',
        detail: `The first, Field Notes, stops working on ${formatDay(inDays(4))}. Review each one once on your computer so SideLink can keep renewing them.`,
        tone: 'warning',
        target: { installedAppId: 'old-1' },
      });
    });

    it('stays first when other problems look more urgent', () => {
      const { snapshot } = review([{ expiresAt: inDays(6) }], { devices: [] });
      expect(snapshot.actions.map((action) => action.id)).toEqual(['renewal-repair', 'device-unavailable']);
      expect(snapshot.headline).toBe('Demo will stop renewing');
    });

    it('says so when an app has already expired, without asking for a refresh that would fail', () => {
      const { snapshot, action } = review([{ appName: 'Field Notes', expiresAt: inDays(-1) }]);
      expect(action).toMatchObject({
        title: 'Field Notes has expired',
        detail: 'SideLink cannot renew it until you review its settings once on your computer.',
        tone: 'critical',
      });
      expect(snapshot.actions.map(({ id }) => id)).not.toContain('expired-apps');
      expect(review([{ appName: 'Field Notes', expiresAt: inDays(-1) }, { expiresAt: inDays(-1) }, { expiresAt: inDays(3) }]).action).toMatchObject({
        title: '3 apps will stop renewing',
        detail: '2 have already expired. Review each one once on your computer so SideLink can keep renewing them.',
      });
    });

    it('does not invent a date it does not have', () => {
      expect(review([{ appName: 'Field Notes', expiresAt: '' }]).action?.detail)
        .toBe('Its expiry date is unknown. Review its settings once on your computer so SideLink can keep renewing it.');
    });

    it('leaves out reviewed apps, removed ones, and one whose review is already running', () => {
      expect(review([{ renewalRepairRequired: false }, { status: 'deactivated' }]).action).toBeUndefined();
      const { action } = review([{ appName: 'Field Notes', expiresAt: inDays(1) }, { appName: 'Tide Table', expiresAt: inDays(2) }], {
        jobs: [job({ id: 'reviewing', operation: 'repair', installedAppId: 'old-0', status: 'running' })],
      });
      expect(action).toMatchObject({ title: 'Tide Table will stop renewing', target: { installedAppId: 'old-1' } });
    });
  });

  describe('an Apple Account that needs its owner', () => {
    const account = (status: AppleAccountStatus, id = 'account-1', statusReason: string | null = null, signInPausedUntil: string | null = null) => ({ id, appleId: `${id}@example.com`, teamName: 'Team', accountType: 'free' as const, status, statusReason, signInPausedUntil });
    const signIn = (overrides: Partial<DailyOperationsProjectionInput>) => projectDailyOperations(input(overrides), NOW).actions
      .filter((action) => /^(signing-|waiting-2fa|recent-failures)/.test(action.id));

    it('has one entry that says what Apple wants and what waits for it', () => {
      const jobs = [job({ id: 'failed', operation: 'refresh', status: 'failed', currentStep: 'authenticate', updatedAt: '2026-07-20T11:00:00.000Z' })];
      expect(signIn({ accounts: [account('requires_2fa')], jobs })).toEqual([expect.objectContaining({
        id: 'signing-unavailable', title: 'Sign in to Apple again', tone: 'critical',
        detail: 'Apple wants a code. 1 app will not renew until you do.', action: 'Open Apple Account',
      })]);
      expect(signIn({ accounts: [account('session_expired'), account('active', 'account-2')], jobs })).toEqual([expect.objectContaining({
        id: 'signing-attention', tone: 'critical', detail: 'Apple refused the saved password. SideLink does not send it again. 1 app will not renew until you do.',
      })]);
    });

    it.each([
      ['unauthenticated', null, 'Apple did not let SideLink sign in. '],
      ['unauthenticated', 'APPLE_NEW_WAY', 'SideLink signs in to Apple in a new way. Apple asks for a new code once. Your apps and certificates stay. '],
      ['unauthenticated', 'APPLE_REFUSES_IDENTITY', 'Apple did not accept your computer. It is not about your password. '],
      ['unauthenticated', 'SOMETHING_NEW', 'Apple did not let SideLink sign in. '],
      ['locked', null, 'Apple has locked this Apple Account. Unlock it at iforgot.apple.com, then wait about ten minutes. '],
    ] as const)('does not blame the password when it is %s (%s)', (status, reason, words) => {
      expect(signIn({ accounts: [account(status, 'account-1', reason)] })).toEqual([expect.objectContaining({ detail: `${words}1 app will not renew until you do.` })]);
    });

    it('says why for each of several accounts, and once when it is the same', () => {
      const both = (...second: Parameters<typeof account>) => signIn({ accounts: [account('unauthenticated', 'account-1', 'APPLE_NEW_WAY'), account(...second)] })[0].detail;
      expect(both('unauthenticated', 'account-2', 'APPLE_NEW_WAY')).toBe('SideLink signs in to Apple in a new way. Apple asks for a new code once. Your apps and certificates stay. 1 app will not renew until you do.');
      // One that is locked needs something else, and nobody may miss that.
      expect(both('locked', 'account-2')).toBe('account-1@example.com: SideLink signs in to Apple in a new way. Apple asks for a new code once. Your apps and certificates stay.\n'
        + 'account-2@example.com: Apple has locked this Apple Account. Unlock it at iforgot.apple.com, then wait about ten minutes.\n1 app will not renew until you do.');
    });

    it('says from when on it is possible again, and no longer when that is over', () => {
      const detail = (until: string | null) => signIn({ accounts: [account('unauthenticated', 'account-1', 'APPLE_WANTS_A_PAUSE', until)] })[0].detail;
      expect(detail('2026-07-21T09:00:00.000Z')).toBe(`Apple did not take the last sign-in, because it got too many from your computer. You can sign in again after ${formatWhen('2026-07-21T09:00:00.000Z')}. 1 app will not renew until you do.`);
      expect(detail(null)).not.toMatch(/after|hour/);
    });

    it('leaves it to the waiting operation while a code can still be entered there', () => {
      const jobs = [job({ id: 'waiting', operation: 'refresh', status: 'waiting_2fa', currentStep: 'authenticate' })];
      expect(signIn({ accounts: [account('requires_2fa')], jobs }).map((action) => action.id)).toEqual(['waiting-2fa']);
    });

    it('is only a warning when no app depends on it', () => {
      expect(signIn({ accounts: [account('requires_2fa', 'account-3'), account('active')] })).toEqual([expect.objectContaining({
        tone: 'warning', detail: 'Apple wants a code. SideLink cannot install apps with it until you do.',
      })]);
    });

    it.each([
      ['install', null, true],
      ['provision', 'Apple says this Apple Account has no room for another App ID.', true],
      ['provision', new Apple2FARequiredError('trustedDeviceSecondaryAuth').message, false],
      ['provision', describeError(new ProvisioningError('APPLE_SESSION_EXPIRED', 'Your Apple session has expired.', 'Try again in a few minutes.')), false],
    ] as const)('keeps a failure that has another cause: %s, %s', (currentStep, error, isTold) => {
      const jobs = [job({ id: 'failed', operation: 'refresh', status: 'failed', currentStep, error, updatedAt: '2026-07-20T11:00:00.000Z' })];
      expect(signIn({ accounts: [account('requires_2fa')], jobs }).map((action) => action.id).sort()).toEqual([...isTold ? ['recent-failures'] : [], 'signing-unavailable']);
    });
  });

  it('names the app in single failure and expiry actions', () => {
    const snapshot = projectDailyOperations(input({
      installedApps: [installedApp({ appName: 'Field Notes', expiresAt: '2026-07-19T12:00:00.000Z' })],
      jobs: [job({ id: 'failed', operation: 'refresh', status: 'failed', currentStep: 'authenticate', receiptAppName: 'Field Notes', updatedAt: '2026-07-20T11:00:00.000Z' })],
    }), NOW);
    expect(snapshot.actions.find((action) => action.id === 'recent-failures')).toMatchObject({ title: 'Renewal failed: Field Notes' });
    expect(snapshot.actions.find((action) => action.id === 'expired-apps')).toMatchObject({ title: 'Field Notes has expired' });
  });

  it('preserves unknown readiness/quota and ignores a disabled scheduler stale error', () => {
    const snapshot = projectDailyOperations(input({
      weeklyAppIdUsage: undefined,
      readiness: {
        runtimeSetupComplete: null,
        appleAuthReady: null,
        helperIpaExists: null,
        helperPairingStored: null,
      },
      scheduler: {
        ...input().scheduler,
        enabled: false,
        running: false,
        lastError: 'RAW-SCHEDULER-ERROR',
      },
    }), NOW);

    expect(snapshot.quotaAvailability).toBe('unknown');
    expect(snapshot.readiness).toMatchObject({ status: 'checking', helperPairing: 'unknown' });
    expect(snapshot.actions.map((action) => action.id)).not.toContain('scheduler-error');
  });

  it('returns an allowlisted semantic DTO without credentials, paths, UDIDs, logs, or raw errors', () => {
    const poisonedJob = job({
      status: 'failed',
      currentStep: 'sign',
      customDisplayName: '/private/secret/raw-label',
      error: 'RAW-JOB-ERROR /private/secret',
      steps: [{
        name: 'sign',
        status: 'failed',
        startedAt: null,
        completedAt: null,
        error: 'RAW-STEP-ERROR',
      }],
    });
    const snapshot = projectDailyOperations(input({
      jobs: [poisonedJob],
      devices: [{
        udid: 'udid-secret',
        name: 'file:///private/secret/device-name',
        connection: 'online',
        paired: true,
      }],
      installedApps: [installedApp({ appName: '/private/secret/app-name' })],
      scheduler: { ...input().scheduler, lastError: 'RAW-SCHEDULER-ERROR token=abc' },
    }), NOW);
    const serialized = JSON.stringify(snapshot);

    expect(snapshot.schemaVersion).toBe(1);
    expect(snapshot.jobCommandPreconditionVersion).toBe(1);
    expect(snapshot.generatedAt).toBe(NOW.toISOString());
    expect(serialized).not.toMatch(/RAW-|udid-secret|TEAM-SECRET|certificate-secret|profile-secret|signed\.ipa|\/private\//);
    expect(serialized).not.toMatch(/"(?:appleId|passwordEncrypted|cookiesJson|filePath|signedIpaPath|deviceUdid|teamId|error|steps|logs|meta)"/);
    expect(snapshot.actions.every((action) => !JSON.stringify(action.target).includes('/'))).toBe(true);
    expect(Object.keys(snapshot).sort()).toEqual([
      'actions', 'dueNextSteps', 'expiryHorizonDays', 'expiryPressure', 'fleet', 'generatedAt', 'headline',
      'jobCommandPreconditionVersion',
      'operations', 'quotaAvailability', 'quotaPressure', 'readiness', 'recentOutcomes', 'renewalWindowMs',
      'schemaVersion', 'summary',
    ]);
  });
});

describe('an app whose certificate has ended', () => {
  const ENDED = '2026-07-20T11:00:00.000Z';
  const cutOff = (id: string, appName: string) => installedApp({ id, appName, expiresAt: '2026-07-26T12:00:00.000Z', certificateEndedAt: ENDED });
  const about = (overrides: Partial<DailyOperationsProjectionInput>) => projectDailyOperations(input({ installedApps: [cutOff('a', 'Notes')], ...overrides }), NOW)
    .actions.find((action) => action.id === 'certificate-ended')!;
  const renewal = (status: InstallJob['status'], installedAppId = 'a') => job({ id: `job-${installedAppId}`, status, operation: 'refresh', installedAppId });
  const waits = (waitsFor: 'sign-in' | 'certificate' | 'owner' | 'phone' | 'retry' | null, installedAppId = 'a', nextTryAt: string | null = null) => ({ installedAppId, waitsFor, nextTryAt });
  const AGAIN = '2026-07-20T13:15:00.000Z';

  it('is called renewing only while a job renews it', () => {
    expect(about({ jobs: [renewal('running')] }).detail).toBe('The certificate it was signed with has ended. SideLink is renewing it now. Keep the device nearby.');
    for (const other of [about({}), about({ jobs: [renewal('failed')] }), about({ jobs: [renewal('queued')] }), about({ jobs: [renewal('running', 'b')] }), about({ renewals: [waits('retry', 'a', AGAIN)] })]) {
      expect(other.detail).not.toMatch(/is renewing/);
    }
    expect(about({}).detail).toMatch(/SideLink renews it next\.$/);
  });

  it.each([
    ['sign-in', null, 'Sign in to Apple again so SideLink can renew it.', 'Open Apple Account', 'accounts'],
    ['certificate', null, 'On your computer, open Apple Account and replace the certificate, so SideLink can renew this app.', 'Open Apple Account', 'accounts'],
    ['phone', null, 'SideLink renews it as soon as the device is back in reach.', 'Open Apps', 'installed_app'],
    ['owner', null, 'Automatic renewal is off, so SideLink waits until you renew it yourself.', 'Open Apps', 'installed_app'],
    ['retry', AGAIN, `SideLink tries again at ${formatTime(AGAIN)}, or at once when you renew it yourself.`, 'Open Apps', 'installed_app'],
  ] as const)('says that it waits: %s', (waitsFor, nextTryAt, words, action, kind) => {
    const entry = about({ renewals: [waits(waitsFor, 'a', nextTryAt)] });
    expect(entry).toMatchObject({ tone: 'critical', action, target: { kind }, title: 'Notes may not open until it is renewed' });
    expect(entry.detail).toBe(`The certificate it was signed with has ended. ${words}`);
  });

  it('asks for the code when the renewal waits for one', () => {
    expect(about({ jobs: [renewal('waiting_2fa')] }).detail).toMatch(/Enter the code from Apple so SideLink can go on with it\.$/);
  });

  it('names each app that waits for something else', () => {
    const installedApps = [cutOff('a', 'Notes'), cutOff('b', 'Maps'), cutOff('c', 'Radio'), cutOff('d', 'Mail')];
    const jobs = [renewal('running')];
    expect(about({ installedApps, jobs, renewals: [waits(null), waits('phone', 'b'), waits('phone', 'c'), waits('sign-in', 'd')] })).toMatchObject({
      title: '4 apps may not open until they are renewed',
      detail: 'The certificate they were signed with has ended. Sign in to Apple again so SideLink can renew Mail. '
        + 'SideLink renews Maps and Radio as soon as the device is back in reach. SideLink is renewing Notes now. Keep the device nearby.',
    });
  });

  it('stands with the apps that need a refresh, once, however many days are left', () => {
    const snapshot = projectDailyOperations(input({ installedApps: [installedApp({ id: 'due' }), cutOff('a', 'Notes'), { ...cutOff('b', 'Maps'), expiresAt: '2026-07-20T10:00:00.000Z' }] }), NOW);
    expect(snapshot.expiryPressure.map((app) => [app.installedAppId, app.certificateEnded])).toEqual([['b', true], ['a', true], ['due', false]]);
    expect(snapshot.actions.map((action) => action.id)).toEqual(['certificate-ended']);
  });
});

describe('renewals that wait for a new certificate', () => {
  const due = (id: string, appName: string, change: Partial<InstalledApp> = {}) => installedApp({ id, appName, expiresAt: '2026-07-21T12:00:00.000Z', ...change });
  const waits = (installedAppId: string) => ({ installedAppId, waitsFor: 'certificate' as const, nextTryAt: null });
  const failed = (installedAppId: string | null) => job({ id: `job-${installedAppId}`, status: 'failed', currentStep: 'provision', operation: installedAppId ? 'refresh' : 'install', installedAppId,
    error: new CertificateMissingError('RAW-ERROR').message, updatedAt: '2026-07-20T11:30:00.000Z' });
  const today = (overrides: Partial<DailyOperationsProjectionInput>) => projectDailyOperations(input(overrides), NOW);
  const REPLACE = 'On your computer, open Apple Account and replace the certificate, so SideLink can renew';

  it('are named first, once, and lead to Replace, although the apps still open', () => {
    const snapshot = today({ installedApps: [due('a', 'Notes')], renewals: [waits('a')], jobs: [failed('a')] });
    expect(snapshot.actions).toEqual([{ id: 'certificate-missing', title: 'Notes needs a new certificate', detail: `SideLink can no longer use the one it has. ${REPLACE} this app.`,
      action: 'Open Apple Account', tone: 'critical', target: { kind: 'accounts' } }]);
    expect(snapshot.headline).toBe('Notes needs a new certificate');
    expect(today({ installedApps: [due('a', 'Notes'), due('b', 'Maps')], renewals: [waits('a'), waits('b')] }).actions[0]).toMatchObject({ title: '2 apps need a new certificate', detail: expect.stringContaining(`${REPLACE} them.`) });
  });

  it('are named for an app that is not due too, until it is done, because it may not open now', () => {
    const lastError = new CertificateMissingError('RAW-ERROR').message;
    const fine = due('a', 'Notes', { expiresAt: '2026-08-20T12:00:00.000Z' });
    const renewals = [{ installedAppId: 'a', waitsFor: null, nextTryAt: null, lastError }];
    expect(today({ installedApps: [fine], renewals, jobs: [failed('a')] }).actions).toMatchObject([{ id: 'certificate-missing', title: 'Notes needs a new certificate' }]);
    // Three days later the task is no news any more.
    expect(today({ installedApps: [fine], renewals }).actions).toMatchObject([{ id: 'certificate-missing' }]);
  });

  it('are not told to renew an app that has expired, because that fails the same way', () => {
    const { actions } = today({ installedApps: [due('a', 'Notes', { expiresAt: '2026-07-19T12:00:00.000Z' })], renewals: [waits('a')], jobs: [failed('a')] });
    expect(actions.map((action) => action.id)).toEqual(['certificate-missing']);
  });

  it('say nothing more once there is a new one, and a failed first install still leads to its task', () => {
    expect(today({ installedApps: [due('a', 'Notes')], jobs: [failed('a')], renewals: [{ installedAppId: 'a', waitsFor: 'phone', nextTryAt: null }], settledJobIds: new Set(['job-a']) }).actions).toEqual([]);
    expect(today({ installedApps: [due('a', 'Notes')], renewals: [{ installedAppId: 'a', waitsFor: null, nextTryAt: null }] }).actions).toEqual([]);
    expect(today({ installedApps: [due('a', 'Notes')], jobs: [failed(null)] }).actions).toMatchObject([{ id: 'recent-failures', target: { kind: 'job' } }]);
  });
});

describe('why something failed', () => {
  const today = (error: string, settledJobIds = new Set<string>()) => projectDailyOperations(input({ settledJobIds,
    jobs: [job({ id: 'failed', status: 'failed', currentStep: 'authenticate', operation: 'refresh', installedAppId: installedApp().id, error, updatedAt: '2026-07-20T11:30:00.000Z' })] }), NOW);
  const detail = (error: string) => today(error).actions.find((action) => action.id === 'recent-failures')?.detail;

  it.each([
    ['The device is not connected. Connect it with a cable, or bring it to the same Wi-Fi, and try again.', 'The device is not connected'],
    ['SideLink could not check whether the device is still connected, so it stopped. Connect the device again with a cable, and try again.', 'SideLink could not check whether the device is connected'],
    ['This was cancelled', 'It was cancelled'],
    ['xcodebuild took too long', 'It took too long'],
    [describeError(accountLocked()), 'Apple has locked this Apple Account'],
    ['No code was entered in time. Sign in again on the page Apple Account, then start again.', 'No code was entered in time'],
    // What helps is an instruction of its own, and it stands behind this one.
    [installAgainText('account-gone'), 'The Apple Account of this app is no longer in SideLink'],
    [installAgainText('other-team'), 'This app belongs to another Apple team'],
    [installAgainText('unclear-team'), 'SideLink cannot tell which Apple team this app belongs to'],
  ])('is said on Today when SideLink knows it: %s', (error, reason) => {
    expect(detail(error)).toBe(`${reason}. Open it to see what to do next.`);
    expect(today(error).recentOutcomes[0].detail).toBe(reason);
  });

  it('is the step when it is not known, and nothing of the raw error gets out', () => {
    expect(detail('RAW-ERROR')).toBe('Failed while signing in to Apple. Open it to see what to do next.');
  });

  it('asks for nothing any more when it is settled', () => {
    expect(today(new CertificateMissingError('RAW-ERROR').message, new Set(['failed'])).recentOutcomes[0].detail).toBe('Failed while signing in to Apple');
  });
});

describe('a renewal that failed over an older certificate at Apple', () => {
  const actions = (error: string, waitsFor: RenewalWait | null) => projectDailyOperations(input({ renewals: [{ installedAppId: installedApp().id, waitsFor, nextTryAt: null }],
    jobs: [job({ id: 'failed', status: 'failed', currentStep: 'provision', operation: 'refresh', installedAppId: installedApp().id, error, updatedAt: '2026-07-20T11:30:00.000Z' })] }), NOW).actions.map((action) => action.id);

  it.each(['old-certificate', 'apple-answer', 'phone', 'owner', null] as const)('alarms nobody, and every other failure is told, while it waits for: %s', (waitsFor) => {
    expect(actions(new ShortProfileError(0, true).message, waitsFor)).toEqual([]);
    // An old profile that Apple hands out again has nothing to do with an older certificate.
    for (const other of [new ShortProfileError(0, false).message, 'SideLink could not sign this app. Its program is damaged.', 'The device is not connected.']) expect(actions(other, waitsFor)).toEqual(['recent-failures']);
  });
});

describe('what the apps that are due wait for', () => {
  const AGAIN = '2026-07-20T13:15:00.000Z';
  const due = (id: string, appName: string, change: Partial<InstalledApp> = {}) => installedApp({ id, appName, expiresAt: '2026-07-21T12:00:00.000Z', ...change });
  const renewal = (installedAppId: string, waitsFor: RenewalWait | null, nextTryAt: string | null = null) => ({ installedAppId, waitsFor, nextTryAt });
  const steps = (overrides: Partial<DailyOperationsProjectionInput>) => projectDailyOperations(input(overrides), NOW).dueNextSteps;
  const ASKS = (who: string) => `SideLink asks Apple for a new certificate again at ${formatTime(AGAIN)}, and then renews ${who}. If you do not want to wait, open Apple Account on your computer and replace the certificate.`;

  it('is said once for all that wait for the same, and by name where it is not clear', () => {
    const waits = (id: string) => renewal(id, 'certificate-retry', AGAIN);
    expect(steps({ installedApps: [due('a', 'Notes')], renewals: [waits('a')] })).toEqual([ASKS('this app')]);
    expect(steps({ installedApps: [due('a', 'Notes'), due('b', 'Maps')], renewals: [waits('a'), waits('b')] })).toEqual([ASKS('them')]);
    expect(steps({ installedApps: [due('a', 'Notes'), due('b', 'Maps'), due('c', 'Radio')], renewals: [waits('a'), waits('b'), renewal('c', 'phone')] }))
      .toEqual([ASKS('Notes and Maps'), 'SideLink renews Radio as soon as the device is back in reach.']);
    // An app that is not due stands beside them on the phone, so there "it" could be either.
    const fine = due('z', 'Trail Log', { expiresAt: '2026-08-20T12:00:00.000Z' });
    expect(steps({ installedApps: [due('a', 'Notes'), fine], renewals: [waits('a')] })).toEqual([ASKS('Notes')]);
    expect(steps({ installedApps: [due('a', 'Notes'), due('b', 'Maps'), due('c', 'Radio'), fine], renewals: [waits('a'), waits('b'), waits('c')] })).toEqual([ASKS('3 apps')]);
    // One that is not on the phone is not in that list.
    expect(steps({ installedApps: [due('a', 'Notes'), { ...fine, status: 'deactivated' }], renewals: [waits('a')] })).toEqual([ASKS('this app')]);
    expect(steps({ installedApps: [due('a', 'Notes')], renewals: [renewal('a', 'old-certificate', AGAIN)] })).toEqual([`An older certificate at Apple keeps this app from lasting longer. SideLink tries again at ${formatTime(AGAIN)}.`]);
  });

  it('is one sentence only for apps that wait for the same until the same time', () => {
    const LATER = '2026-07-21T05:25:00.000Z';
    const apps = [due('a', 'Notes'), due('b', 'Timer'), due('c', 'Ledger')];
    const said = steps({ installedApps: apps, renewals: [renewal('a', 'sign-in-pause', AGAIN), renewal('b', 'sign-in-pause', LATER), renewal('c', 'sign-in-pause', AGAIN)] });
    expect(said).toEqual([[AGAIN, 'Notes and Ledger'], [LATER, 'Timer']].map(([at, who]) => `SideLink waits until ${formatWhen(at)} before it signs in to Apple again, so that Apple does not lock the account. Then it renews ${who}.`));
  });

  it('offers no press that cannot work, after too many for a new certificate', () => {
    const lastError = describeError(new CertificatePausedError(NOW.getTime() + 3_600_000));
    expect(steps({ installedApps: [due('a', 'Notes')], renewals: [{ ...renewal('a', 'retry', AGAIN), lastError }] })).toEqual([`SideLink tries again at ${formatTime(AGAIN)}.`]);
    expect(steps({ installedApps: [due('a', 'Notes')], renewals: [renewal('a', 'retry', AGAIN)] })).toEqual([`SideLink tries again at ${formatTime(AGAIN)}, or at once when you renew it yourself.`]);
  });

  it('is said for one that may not sign in yet, and its last try is no failure to look at', () => {
    const failed = (error: string) => [job({ id: 'job-a', status: 'failed', currentStep: 'authenticate', operation: 'refresh', installedAppId: 'a', error, updatedAt: '2026-07-20T11:30:00.000Z' })];
    const paused = new SignInPausedError('Apple wants SideLink to wait. The next sign-in is possible at', formatTime(AGAIN), '').message;
    const waits = { installedApps: [due('a', 'Notes')], renewals: [renewal('a', 'sign-in-pause', AGAIN)], jobs: failed(paused) };
    expect(steps(waits)).toEqual([expect.stringMatching(/^SideLink waits until .* before it signs in to Apple again/)]);
    expect(projectDailyOperations(input(waits), NOW).actions).toEqual([]);
    // It is quiet for its reason and not for what the app waits for.
    expect(projectDailyOperations(input({ ...waits, jobs: failed('RAW-ERROR') }), NOW).actions).toMatchObject([{ id: 'recent-failures' }]);
  });

  it('is not repeated for apps that have an entry or a task of their own, and an app that is not due says nothing', () => {
    expect(steps({ installedApps: [due('a', 'Notes', { certificateEndedAt: '2026-07-20T11:00:00.000Z' })], renewals: [renewal('a', 'retry', AGAIN)] })).toEqual([]);
    expect(steps({ installedApps: [due('a', 'Notes')], renewals: [renewal('a', 'certificate')] })).toEqual([]);
    expect(steps({ installedApps: [due('a', 'Notes')], renewals: [renewal('a', 'sign-in')] })).toEqual([]);
    expect(steps({ installedApps: [due('a', 'Notes')], renewals: [renewal('a', 'unlock')] })).toEqual([]);
    // One that comes next waits for nothing.
    expect(steps({ installedApps: [due('a', 'Notes')], renewals: [renewal('a', null)] })).toEqual([]);
    expect(steps({ installedApps: [due('a', 'Notes', { renewalRepairRequired: true })], renewals: [renewal('a', null)] })).toEqual([]);
    expect(steps({ installedApps: [due('a', 'Notes')], renewals: [renewal('a', null)], jobs: [job({ id: 'j', status: 'running', operation: 'refresh', installedAppId: 'a' })] })).toEqual([]);
    expect(steps({ installedApps: [due('a', 'Notes', { expiresAt: '2026-07-26T12:00:00.000Z' })], renewals: [renewal('a', null)] })).toEqual([]);
  });
});

describe('the renewal window', () => {
  const HOUR = 3_600_000;
  it.each([[1, '1 hour', 1], [25, '25 hours', 2], [48, '2 days', 2], [1.5, '1 hour 30 minutes', 1], [144, '6 days', 6]])('of %s hours is said as it is', (hours, words, days) => {
    const snapshot = projectDailyOperations(input({ installedApps: [], scheduler: { ...input().scheduler, refreshThresholdMs: hours * HOUR } }), NOW);
    expect(snapshot).toMatchObject({ renewalWindowMs: hours * HOUR, expiryPressure: [] });
    expect(formatSpan(snapshot.renewalWindowMs)).toBe(words);
    // Older phone apps know only this one.
    expect(snapshot.expiryHorizonDays).toBe(days);
  });
});

describe('Daily Operations renewal outcomes', () => {
  it('projects a no-op as not needed without claiming completion of a renewal', () => {
    const snapshot = projectDailyOperations(input({ jobs: [job({ operation: 'refresh', outcome: 'not_needed', outcomeReason: 'not_due' })] }), NOW);
    expect(snapshot.recentOutcomes[0]).toMatchObject({ outcome: 'not_needed', outcomeReason: 'not_due', detail: 'Not due yet, so nothing was done' });
  });
});

describe('an app whose device is away while another one is connected', () => {
  const inHours = (hours: number) => new Date(NOW.getTime() + hours * 3_600_000).toISOString();
  const tablet = { udid: 'udid-tablet', name: 'My iPad', connection: 'online' as const, paired: true };
  const phone = { udid: 'udid-secret', name: 'My iPhone', connection: 'online' as const, paired: true, isUncertain: true as const };
  const app = (id: string, hours: number, overrides: Partial<InstalledApp> = {}) => installedApp({ id, appName: id, expiresAt: inHours(hours), ...overrides });
  const today = (apps: InstalledApp[], change: Partial<DailyOperationsProjectionInput> = {}) => projectDailyOperations(input({
    devices: [phone, tablet], installedApps: apps, renewals: apps.map(({ id }) => ({ installedAppId: id, waitsFor: 'phone', nextTryAt: null })), ...change,
  }), NOW);

  it('is urgent in its last day, and Today says what to do, once', () => {
    const snapshot = today([app('Notes', 9.5)]);
    expect(snapshot).toMatchObject({ headline: '1 thing needs you now', summary: 'Notes expires in 9 hours.', dueNextSteps: [] });
    expect(snapshot.actions).toEqual([{
      id: 'device-away', title: 'Notes expires in 9 hours', tone: 'critical', action: 'Open Devices', target: { kind: 'devices' },
      detail: 'Unlock My iPhone, and connect it with a cable or bring it to the same Wi-Fi. SideLink then renews the app.',
    }]);
    expect(JSON.stringify(snapshot)).not.toContain('udid-');
  });

  it('can still wait before that, and says so where it is listed', () => {
    const snapshot = today([app('Notes', 30)]);
    expect(snapshot.actions).toEqual([]);
    expect(snapshot.dueNextSteps).toEqual(['SideLink renews it as soon as the device is back in reach.']);
  });

  it('needs its device too when it has expired, and is not in both entries', () => {
    expect(today([app('Notes', -1)]).actions).toMatchObject([{ id: 'expired-apps', title: 'Notes has expired',
      detail: 'Unlock My iPhone, and connect it with a cable or bring it to the same Wi-Fi. SideLink then renews the app, and it opens again.' }]);
    const both = today([app('Notes', -1), app('Maps', 0.5), app('Tides', -2, { deviceUdid: 'udid-tablet' })], {
      renewals: [{ installedAppId: 'Notes', waitsFor: 'phone', nextTryAt: null }, { installedAppId: 'Maps', waitsFor: 'phone', nextTryAt: null }, { installedAppId: 'Tides', waitsFor: null, nextTryAt: null }],
    });
    expect(both.actions).toMatchObject([
      { id: 'expired-apps', title: '2 installed apps have expired', detail: 'Renew them to open them again. For Notes, first unlock My iPhone, and connect it with a cable or bring it to the same Wi-Fi.' },
      { id: 'device-away', title: 'Maps expires in less than an hour' },
    ]);
  });

  it('is told once for several apps, also when SideLink does not know what their devices are called', () => {
    const [entry] = today([app('Notes', 20), app('Maps', 3, { deviceUdid: 'udid-other' })], { devices: [tablet] }).actions;
    expect(entry).toMatchObject({ title: '2 apps expire in less than a day', detail: 'The first is Maps, in 3 hours. Unlock the devices they are on, and connect them with a cable or bring them to the same Wi-Fi. SideLink then renews the apps.' });
  });

  it.each([
    ['no device is connected at all', { devices: [phone] }, ['device-unavailable']],
    ['its renewal waits for something else', { renewals: [{ installedAppId: 'Notes', waitsFor: 'owner' as const, nextTryAt: null }] }, []],
    ['a renewal has started', { jobs: [job({ operation: 'refresh', installedAppId: 'Notes', status: 'running', currentStep: 'sign' })] }, []],
  ])('has no entry of its own when %s', (_, change, ids) => {
    expect(today([app('Notes', 9)], change).actions.map(({ id }) => id)).toEqual(ids);
  });

  it.each([
    ['the last look failed', { couldNotLookForDevices: true }, 'SideLink could not look for devices'],
    ['nobody has looked for a while', {}, 'SideLink cannot find your devices'],
  ])('asks for it once, and counts none as connected, when SideLink only knows it from before: %s', (_, change, title) => {
    const { actions, fleet, readiness } = today([app('Notes', 9)], { devices: [{ ...tablet, isUncertain: true as const }], ...change });
    expect(actions).toMatchObject([{ id: 'device-unavailable', title }]);
    expect(readiness.issues).toContainEqual(expect.objectContaining({ code: 'device_unavailable', title }));
    expect(fleet.devices).toMatchObject({ online: 0, detected: 1 });
  });

  it('keeps the entry it already has when it needs a review or has lost its certificate', () => {
    expect(today([app('Notes', 9, { renewalRepairRequired: true })]).actions.map(({ id }) => id)).toEqual(['renewal-repair']);
    expect(today([app('Notes', 9, { certificateEndedAt: inHours(-1) })]).actions.map(({ id }) => id)).toEqual(['certificate-ended']);
  });
});
