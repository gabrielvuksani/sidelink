import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import type { RequestOptions } from 'node:https';
import path from 'node:path';
import express from 'express';
import { localRequest } from './support/local-request';
import { MockAgent } from 'undici';
import { postJsonToPublicUrl } from '../src/server/utils/public-http';

const require = createRequire(path.join(process.cwd(), 'package.json'));
// Resolve the shipping updater's dependencies, which may differ from the
// electron-builder tooling copy at the repository's node_modules root.
const updaterRequire = createRequire(require.resolve('electron-updater/package.json'));
const { HttpExecutor } = updaterRequire('builder-util-runtime') as {
  HttpExecutor: { prepareRedirectUrlOptions(url: string, options: RequestOptions): RequestOptions };
};
const { parseUpdateInfo } = updaterRequire('./out/providers/Provider.js') as {
  parseUpdateInfo(data: string, channel: string, url: URL): Record<string, unknown>;
};

describe('shipping updater dependencies', () => {
  const options = (): RequestOptions => ({
    protocol: 'https:', hostname: 'updates.example.test', path: '/latest.yml',
    headers: { Authorization: 'Bearer test-only', 'PRIVATE-TOKEN': 'test-only', Cookie: 'test-only', Accept: 'application/yaml' },
  });

  it('strips mixed-case credentials when update downloads redirect across origins', () => {
    const redirected = HttpExecutor.prepareRedirectUrlOptions('https://assets.example.test/app.zip', options());
    expect(redirected.headers).toEqual({
      Accept: 'application/yaml', 'Cache-Control': 'no-cache', 'User-Agent': 'electron-builder',
    });
  });

  it('retains credentials when an update redirect stays on the same origin', () => {
    const original = options();
    const redirected = HttpExecutor.prepareRedirectUrlOptions('https://updates.example.test/app.zip', original);
    expect(redirected.headers).toEqual({
      ...original.headers, 'Cache-Control': 'no-cache', 'User-Agent': 'electron-builder',
    });
    expect(redirected.headers).toHaveProperty('Authorization', 'Bearer test-only');
  });

  it('parses release metadata through the updater with the patched YAML dependency', () => {
    const result = parseUpdateInfo('version: 0.8.10\nfiles:\n  - url: SideLink.zip\n    sha512: dGVzdA==\n',
      'latest.yml', new URL('https://updates.example.test/latest.yml'));
    expect(result).toEqual({ version: '0.8.10', files: [{ url: 'SideLink.zip', sha512: 'dGVzdA==' }] });
  });
});

describe('Express query and form compatibility', () => {
  const app = express();
  app.use(express.urlencoded({ extended: true }));
  app.get('/query', (req, res) => res.json(req.query));
  app.post('/form', (req, res) => res.json(req.body));
  const encoded = 'filters[status]=active&deviceIds[0]=first&deviceIds[1]=second';
  const expected = { filters: { status: 'active' }, deviceIds: ['first', 'second'] };

  it('retains nested query parsing after the qs update', async () => {
    const response = await (await localRequest(app)).get(`/query?${encoded}`);
    expect(response.status).toBe(200);
    expect(response.body).toEqual(expected);
  });

  it('uses the patched qs branch without changing nested form parsing', async () => {
    const response = await (await localRequest(app)).post('/form').type('form').send(encoded);
    expect(response.status).toBe(200);
    expect(response.body).toEqual(expected);
  });
});

describe('public HTTP delivery with the installed Undici', () => {
  it.each([200, 307])('handles HTTP %i without following a webhook redirect', async status => {
    const dispatcher = new MockAgent();
    dispatcher.disableNetConnect();
    const payload = { event: 'renewal-completed' };
    dispatcher.get('https://hooks.example.test')
      .intercept({ path: '/event', method: 'POST', body: JSON.stringify(payload) })
      .reply(status, '{}', { headers: status === 307 ? { location: 'https://other.example.test/event' } : {} });

    const delivery = postJsonToPublicUrl('https://hooks.example.test/event', payload, {
      resolver: async () => [{ address: '93.184.216.34', family: 4 }],
      agentFactory: () => dispatcher,
    });
    if (status === 307) await expect(delivery).rejects.toThrow('which it does not follow');
    else await expect(delivery).resolves.toBeUndefined();
    dispatcher.assertNoPendingInterceptors();
  });
});
