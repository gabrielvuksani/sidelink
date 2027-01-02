import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '../src/client/src/lib/api';

afterEach(() => vi.unstubAllGlobals());

describe('installed-app client commands', () => {
  it('honors the tracking-only removal promise instead of requesting an uninstall', async () => {
    vi.stubGlobal('document', { cookie: '' });
    const fetch = vi.fn(async () => new Response(JSON.stringify({ ok: true }), {
      headers: { 'Content-Type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetch);

    await api.removeInstalledApp('saved-app');

    expect(fetch).toHaveBeenCalledWith('/api/install/apps/saved-app?force=1', expect.objectContaining({ method: 'DELETE' }));
  });

  it('sends the reviewed artifact and retained idempotency key for renewal repair', async () => {
    vi.stubGlobal('document', { cookie: '' });
    const fetch = vi.fn(async () => new Response(JSON.stringify({ ok: true, data: { id: 'repair-job' } }), {
      headers: { 'Content-Type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetch);
    const intent = { includeExtensions: true, artifactSha256: 'a'.repeat(64) };

    await api.repairInstalledApp('saved-app', intent, 'reviewed-request');

    expect(fetch).toHaveBeenCalledWith('/api/install/apps/saved-app/repair', expect.objectContaining({
      method: 'POST', body: JSON.stringify(intent),
      headers: expect.objectContaining({ 'Idempotency-Key': 'reviewed-request' }),
    }));
  });
});

it('asks SideLink each time and keeps no answer, because only a page knows which one is newer', async () => {
  vi.stubGlobal('document', { cookie: '' });
  const fetch = vi.fn(async () => new Response(JSON.stringify({ ok: true, data: [] }), { headers: { 'Content-Type': 'application/json' } }));
  vi.stubGlobal('fetch', fetch);
  await Promise.all([api.listIpas(), api.listIpas()]);
  await api.listIpas();
  expect(fetch).toHaveBeenCalledTimes(3);
});

describe('what Refresh All says', () => {
  it.each([
    [{ triggered: 1, alreadyRunning: 0, needsReview: 0, errors: [] }, '1 app queued.'],
    [{ triggered: 3, alreadyRunning: 2, needsReview: 1, errors: [] }, '3 apps queued, 2 already running. 1 app was left out. Today says what it needs.'],
    [{ triggered: 0, alreadyRunning: 0, needsReview: 2, errors: ['x'] }, '0 apps queued. 2 apps were left out. Today says what they need. 1 app could not be started.'],
  ])('%j', async (result, text) => {
    const { describeRefreshAll } = await import('../src/client/src/lib/refresh-all');
    expect(describeRefreshAll(result)).toBe(text);
  });
});
