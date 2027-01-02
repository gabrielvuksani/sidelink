import { randomUUID } from 'node:crypto';
import { beforeEach, expect, it, vi } from 'vitest';
import { AppleAccountService } from '../src/server/services/apple-account-service';
import { ProvisioningError } from '../src/server/utils/errors';

const auth = vi.hoisted(() => ({ listTeams: vi.fn(), initiateAuth: vi.fn() }));
vi.mock('../src/server/apple/apple-auth', () => ({
  initiateAuth: auth.initiateAuth, enterCode: vi.fn(), requireCodeRequest: vi.fn(), resendCode: vi.fn(), requestSMS2FA: vi.fn(), getOpenCodeRequest: () => null, closeCodeRequest: vi.fn(),
}));
vi.mock('../src/server/apple/machine-identity', () => ({ readMachineIdentity: () => ({ takenAt: 'then' }), hasOnlyOlderIdentity: () => false }));
vi.mock('../src/server/apple/developer-services', () => ({
  AppleDeveloperServicesClient: class { listTeams = auth.listTeams; },
}));

function fixture() {
  const account = {
    id: randomUUID(), appleId: 'owner@example.com', teamId: 'team', status: 'active',
    cookiesJson: JSON.stringify(['myacinfo=saved-token']), sessionId: 'saved-dsid',
    lastAuthAt: new Date(Date.now() - 7 * 86400_000).toISOString(),
    passwordEncrypted: 'encrypted-password',
  };
  const db = { getAppleAccount: vi.fn(() => account), upsertAppleAccount: vi.fn(() => account.id), updateAppleAccountTeam: vi.fn(), listInstalledApps: () => [],
    listAppleAccounts: () => [account], listAppleSignIns: () => [], endAppleSignIn: vi.fn() };
  const encryption = { decrypt: vi.fn(() => 'password'), encrypt: vi.fn(() => 'encrypted-password') };
  const logs = { info: vi.fn() };
  const service = new AppleAccountService(db as any, logs as any, encryption as any);
  return { account, db, encryption, service };
}

beforeEach(() => {
  vi.resetAllMocks();
  auth.listTeams.mockResolvedValue([{ teamId: 'team' }]);
  auth.initiateAuth.mockResolvedValue({ session: {
    cookies: ['myacinfo=fresh-token'], sessionToken: 'fresh-token', sessionId: 'fresh-dsid', scnt: '',
  } });
});

it('validates and reuses an older persisted session without another password sign-in', async () => {
  const { account, db, encryption, service } = fixture();
  const result = await service.refreshAuth(account.id);
  expect(result.sessionToken).toBe('saved-token');
  expect(auth.listTeams).toHaveBeenCalledTimes(1);
  expect(auth.initiateAuth).not.toHaveBeenCalled();
  expect(encryption.decrypt).not.toHaveBeenCalled();
  expect(db.upsertAppleAccount).not.toHaveBeenCalled();
  expect(await service.refreshAuth(account.id)).toBe(result);
  expect(auth.listTeams).toHaveBeenCalledTimes(1);
});

it.each([
  new ProvisioningError('APPLE_SESSION_EXPIRED', 'Expired'),
  new ProvisioningError('APPLE_DEVELOPER_API_ERROR', 'Apple: Your session has expired (code: 1100)'),
])('reauthenticates when Apple rejects the persisted session: %s', async error => {
  const { account, service } = fixture();
  auth.listTeams.mockRejectedValue(error);
  expect((await service.refreshAuth(account.id)).sessionToken).toBe('fresh-token');
  expect(auth.initiateAuth).toHaveBeenCalledTimes(1);
});

it('propagates network errors without triggering another authentication challenge', async () => {
  const { account, service } = fixture();
  const error = new ProvisioningError('APPLE_DEVELOPER_API_ERROR', 'Network unavailable');
  auth.listTeams.mockRejectedValue(error);
  await expect(service.refreshAuth(account.id)).rejects.toBe(error);
  expect(auth.initiateAuth).not.toHaveBeenCalled();
});

it('honors an explicitly forced sign-in without reusing the saved session', async () => {
  const { account, service } = fixture();
  expect((await service.refreshAuth(account.id, { forceRefresh: true })).sessionToken).toBe('fresh-token');
  expect(auth.listTeams).not.toHaveBeenCalled();
  expect(auth.initiateAuth).toHaveBeenCalledTimes(1);
});
