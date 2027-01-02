// What a phone hears at every address it may ask for. An app can be older than SideLink on the computer, or newer.
import fs from 'node:fs';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { startTestServer, type TestServer } from './support/test-server';

let sidelink: TestServer;
beforeAll(async () => { sidelink = await startTestServer(); });
afterAll(() => sidelink.close());

type Method = 'get' | 'post' | 'delete';
const ask = (method: Method, address: string, headers = sidelink.phone) => sidelink.request[method](`/api/helper/${address}`).set(headers).send(method === 'post' ? {} : undefined);

/** Everything the iPhone app of 0.8.6 asks for, apart from the live connection. */
const OF_THE_PUBLIC_APP: [Method, string][] = [
  ['get', 'status'], ['get', 'config'], ['get', 'auto-refresh-states'], ['get', 'accounts'], ['get', 'devices'], ['get', 'ipas'], ['get', 'jobs'], ['get', 'jobs/x'], ['get', 'jobs/x/logs'],
  ['get', 'apps'], ['get', 'logs'], ['get', 'app-ids'], ['get', 'app-ids/usage'], ['get', 'certificates'], ['get', 'trusted-sources'], ['get', 'sources'], ['get', 'devices/x/all-apps'],
  ['post', 'refresh'], ['post', 'refresh-all'], ['post', 'apps/x/deactivate'], ['post', 'apps/x/reactivate'], ['post', 'sources'], ['post', 'ipas/import-url'], ['post', 'ipas/upload'], ['post', 'install'],
  ['post', 'apple/signin'], ['post', 'apple/2fa'], ['post', 'apple/2fa/sms'], ['post', 'apple/accounts/x/reauth'], ['post', 'apple/accounts/x/reauth/2fa'],
  ['delete', 'apps/x'], ['delete', 'app-ids/x'], ['delete', 'sources/x'], ['delete', 'apple/accounts/x'],
];
/** The public version on the computer has these too, and its app does not ask for them in this way. */
const ALSO_OF_THE_PUBLIC_VERSION = ['GET events', 'GET doctor', 'POST sources/*/refresh'];
/** The app never asks for these. */
const NOT_FOR_THE_APP = ['GET apps/*/repair', 'POST apps/*/repair'];
/** It sends a code for a task here. The address has moved since. */
const MOVED: [Method, string] = ['post', 'jobs/x/2fa'];

it('answers every one of them in the form the phone knows it by', async () => {
  for (const [method, address] of OF_THE_PUBLIC_APP) {
    const { status, body } = await ask(method, address);
    const what = `${method} ${address}: ${status} ${JSON.stringify(body).slice(0, 120)}`;
    expect(body.ok, what).toBe(status < 300);
    expect(body.code, what).not.toBe('UNKNOWN_ADDRESS');
    // Without a code the phone takes this for the end of its pairing.
    if (status === 401 || status === 403) expect(body.code, what).toMatch(/^APPLE_/);
  }
});

it('says 404 for an address it does not have, and not that the phone is not paired', async () => {
  for (const [method, address] of [MOVED, ['get', 'from-a-later-version'], ['post', 'apps/x/from-a-later-version']] as [Method, string][]) {
    const { status, body } = await ask(method, address);
    expect([status, body], address).toEqual([404, { ok: false, code: 'UNKNOWN_ADDRESS', error: 'SideLink on your computer does not have this. Update SideLink on both.' }]);
  }
});

it('still tells a phone it does not know that it has to pair, at every address', async () => {
  for (const [method, address] of [MOVED, ['get', 'config'], ['get', 'from-a-later-version']] as [Method, string][]) {
    const { status, body } = await ask(method, address, { 'x-sidelink-helper-token': 'of somebody else' });
    expect([status, body], address).toEqual([401, { ok: false, error: 'Pair again with your computer.' }]);
  }
});

// What the app hears from an address that only a newer computer has says how old that computer is. The app has the list.
it('has told the app about every address that the public version does not have', () => {
  const swift = fs.readFileSync('ios-helper/SidelinkHelper/Sources/App/Networking/NewerAddresses.swift', 'utf8');
  const listed = [...swift.matchAll(/^ {8}"([A-Z]+ \S+)",$/gm)].map(([, address]) => address);
  const like = (address: string) => new RegExp(`^${address.replace(/\*/g, '[^/]+')}$`);
  const ofThePublicApp = OF_THE_PUBLIC_APP.map(([method, address]) => `${method.toUpperCase()} ${address}`);
  const routes = [...fs.readFileSync('src/server/routes/helper.ts', 'utf8').matchAll(/router\.(get|post|put|patch|delete)\(\s*'\/([^']+)'/g)]
    .map(([, method, address]) => `${method.toUpperCase()} ${address.replace(/:\w+/g, '*')}`);
  const newer = routes.filter((route) => !ofThePublicApp.some((known) => like(route).test(known)) && ![...ALSO_OF_THE_PUBLIC_VERSION, ...NOT_FOR_THE_APP].includes(route));

  expect(listed.length).toBeGreaterThan(5);
  expect([...listed].sort()).toEqual([...newer].sort());
  expect(ofThePublicApp.filter((known) => listed.some((address) => like(address).test(known)))).toEqual([]);
});
