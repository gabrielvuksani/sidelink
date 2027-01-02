// Who may send SideLink to an address in the home network: a person who types it
// and a source at home, but not a source on the Internet.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import AdmZip from 'adm-zip';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildPlist } from '../src/server/utils/plist';
import { startTestServer, type TestServer } from './support/test-server';

let sidelink: TestServer;
let home: http.Server;
let port: number;
let asked: string[];
let connections: number;

beforeEach(async () => {
  asked = [];
  connections = 0;
  const zip = new AdmZip();
  zip.addFile('Payload/Notes.app/Info.plist', Buffer.from(buildPlist({ CFBundleIdentifier: 'com.example.notes', CFBundleName: 'Notes' })));
  home = http.createServer((request, response) => { asked.push(request.url!); response.end(zip.toBuffer()); });
  home.on('connection', () => { connections += 1; });
  await new Promise<void>((resolve) => home.listen(0, '127.0.0.1', resolve));
  port = (home.address() as AddressInfo).port;
  sidelink = await startTestServer();
});
afterEach(async () => {
  sidelink.close();
  home.closeAllConnections();
  await new Promise((resolve) => home.close(resolve));
});

function addSource(url: string, named: string, field: 'app' | 'version' = 'app'): void {
  const app = { name: 'Notes', bundleIdentifier: 'com.example.notes' };
  sidelink.ctx.db.upsertSource({ id: url, name: url, url, identifier: null, iconURL: null, enabled: true, isBuiltIn: false, lastFetchedAt: null, createdAt: new Date().toISOString(),
    cachedManifest: { name: url, apps: [field === 'app' ? { ...app, downloadURL: named } : { ...app, versions: [{ version: '1', downloadURL: named }] }] } as any });
}
const importFrom = (visitor: 'page' | 'phone', url: string) =>
  sidelink.request.post(visitor === 'page' ? '/api/ipas/import-url' : '/api/helper/ipas/import-url').set(sidelink[visitor]).send({ url });

describe.each(['page', 'phone'] as const)('from the %s', (visitor) => {
  it('refuses an address at home that a public source names', async () => {
    addSource('https://apps.example.com/source.json', `http://127.0.0.1:${port}/reboot`);
    addSource('https://more.example.com/source.json', `http://127.1:${port}/turn-off`, 'version');
    for (const path of ['reboot', 'turn-off']) {
      const answer = await importFrom(visitor, `http://127.0.0.1:${port}/${path}`);
      expect(answer.status).toBe(400);
    }
    expect(asked).toEqual([]);
  });

  it('refuses https to an address at home that a public source names', async () => {
    for (const host of ['127.0.0.1', 'localhost', '[::1]']) {
      addSource(`https://${host.length}.example.com/source.json`, `https://${host}:${port}/app.ipa`);
      expect((await importFrom(visitor, `https://${host}:${port}/app.ipa`)).status).toBe(400);
    }
    // This server speaks no https, so a request would not show. A connection does.
    expect(connections).toBe(0);
  });

  it('goes to an address at home that a person types with https', async () => {
    expect((await importFrom(visitor, `https://127.0.0.1:${port}/app.ipa`)).status).toBe(400);
    expect(connections).toBe(1);
  });

  it('still takes what a person types and what a source at home names', async () => {
    addSource('https://apps.example.com/source.json', `http://127.0.0.1:${port}/reboot`);
    addSource(`http://127.0.0.1:${port}/source.json`, `http://127.0.0.1:${port}/named.ipa`);
    addSource('https://nas.local/source.json', `http://127.0.0.1:${port}/over-https.ipa`);
    for (const path of ['typed.ipa', 'named.ipa', 'over-https.ipa']) expect((await importFrom(visitor, `http://127.0.0.1:${port}/${path}`)).status).toBe(200);
    expect(asked).toEqual(['/typed.ipa', '/named.ipa', '/over-https.ipa']);
  });
});

it('wants a public address behind every name that does not say it is at home', () => {
  const mustBePublic = (url: string) => sidelink.ctx.sources.mustBePublic(new URL(url));
  for (const url of ['https://nas.example.com/app.ipa', 'https://8.8.8.8/app.ipa', 'https://127.example.com/app.ipa', 'https://nas.local.example.com/app.ipa']) expect(mustBePublic(url)).toBe(true);
  for (const url of ['https://nas.local/app.ipa', 'https://192.168.1.5/app.ipa', 'http://nas.local/app.ipa', 'https://localhost/app.ipa', 'https://127.1/app.ipa', 'https://[fd00::1]/app.ipa']) expect(mustBePublic(url)).toBe(false);
});
