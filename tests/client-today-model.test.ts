import { describe, expect, it } from 'vitest';
import {
  buildTodayModel,
  dailyOperationsTargetPath,
} from '../src/client/src/features/today/today-model';
import type {
  DailyOperationsAction,
  DailyOperationsSnapshot,
  DailyOperationsTarget,
} from '../src/shared/daily-operations';

function snapshot(): DailyOperationsSnapshot {
  return {
    schemaVersion: 1,
    jobCommandPreconditionVersion: 1,
    generatedAt: '2026-07-20T12:00:00.000Z',
    headline: 'Server-owned headline',
    summary: 'Server-owned summary',
    actions: [{
      id: 'waiting-2fa',
      title: 'Server-owned action',
      detail: 'Server-owned detail',
      action: 'Open operation',
      tone: 'critical',
      target: { kind: 'job', jobId: 'job-a' },
    }],
    operations: [{
      jobId: 'job-a',
      title: 'Refresh Demo',
      detail: 'Waiting for two-factor authentication',
      status: 'waiting_2fa',
      operation: 'refresh',
      revision: 4,
      currentStep: 'authenticate',
      appName: 'Demo',
      deviceName: 'iPhone',
      updatedAt: '2026-07-20T11:59:00.000Z',
      eligibleCommands: ['cancel', 'submit_2fa'],
      target: { kind: 'job', jobId: 'job-a' },
    }],
    dueNextSteps: [],
    expiryPressure: [],
    renewalWindowMs: 3 * 24 * 3_600_000,
    expiryHorizonDays: 3,
    quotaPressure: [],
    quotaAvailability: 'unknown',
    recentOutcomes: [],
    fleet: {
      accounts: { active: 1, total: 1 },
      devices: { online: 1, detected: 1, paired: 1, managed: 1 },
      apps: { active: 1, total: 1 },
      library: { total: 1 },
    },
    readiness: { status: 'checking', issues: [], helperPairing: 'paired' },
  };
}

describe('desktop Today adapter', () => {
  it('maps semantic targets to native React routes without changing server policy', () => {
    const source = snapshot();
    const model = buildTodayModel(source);

    expect(model).toMatchObject({
      headline: source.headline,
      summary: source.summary,
      operations: source.operations,
      readiness: source.readiness,
    });
    expect(model.actions).toEqual([
      expect.objectContaining({ id: 'waiting-2fa', to: '/install' }),
    ]);
    expect(source.actions[0]).not.toHaveProperty('to');
  });

  it('leads straight to the review of the app that needs it', () => {
    const source = snapshot();
    source.actions = [{ ...source.actions[0], id: 'renewal-repair', target: { kind: 'installed_app', installedAppId: 'app/a' } }];
    expect(buildTodayModel(source).actions[0].to).toBe('/installed?review=app%2Fa');
  });

  it.each<[DailyOperationsTarget, string]>([
    [{ kind: 'job', jobId: 'job-a' }, '/install'],
    [{ kind: 'accounts' }, '/apple'],
    [{ kind: 'devices' }, '/devices'],
    [{ kind: 'library' }, '/apps'],
    [{ kind: 'installed_apps' }, '/installed'],
    [{ kind: 'installed_app', installedAppId: 'app-a' }, '/installed'],
    [{ kind: 'settings' }, '/settings'],
  ])('maps %j to %s', (target, route) => {
    expect(dailyOperationsTargetPath(target)).toBe(route);
  });
});

it('leads nowhere when no page can help with a taken port', () => {
  const action = (id: string): DailyOperationsAction => ({ id, title: '', detail: '', action: 'Open Settings', tone: 'critical', target: { kind: 'settings' } });
  expect(buildTodayModel({ ...snapshot(), actions: [action('port-taken'), action('runtime-setup')] }).actions.map(({ to }) => to)).toEqual([null, '/settings']);
});
