// Asks every route SideLink registers as somebody who may not use it.
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTestServer, type TestServer } from './support/test-server';

const SERVER = path.resolve(__dirname, '../src/server');
type Route = { method: 'get' | 'post' | 'put' | 'delete'; path: string };

/** Read from the source, so a new route is asked too. */
function registeredRoutes(): Route[] {
  const app = fs.readFileSync(path.join(SERVER, 'app.ts'), 'utf8');
  const base = new Map([...app.matchAll(/app\.use\('(\/api[^']*)'[^;]*?(\w+Routes)\(ctx\)/g)].map((match) => [match[2], match[1]]));
  const routes = [...app.matchAll(/app\.(get|post|put|delete)\('(\/api[^']+)', \(/g)].map((match) => ({ method: match[1], path: match[2] }));
  for (const file of fs.readdirSync(path.join(SERVER, 'routes'))) {
    const parts = fs.readFileSync(path.join(SERVER, 'routes', file), 'utf8').split(/export function (?=\w+Routes\()/).slice(1);
    for (const part of parts) {
      const mount = base.get(part.slice(0, part.indexOf('(')))!;
      for (const match of part.matchAll(/router\.(get|post|put|delete)\(\s*'([^']+)'/g)) routes.push({ method: match[1], path: (mount + match[2]).replace(/\/$/, '') });
    }
  }
  return routes as Route[];
}

/** For everybody. The first login and signing in check on their own who asks. */
const OPEN = ['get /api/health', 'get /api/auth/status', 'post /api/auth/login', 'post /api/auth/setup', 'post /api/auth/logout', 'post /api/system/pair', 'get /api/sources/self-hosted'];
const name = (route: Route) => `${route.method} ${route.path}`;
const routes = registeredRoutes();
const closed = routes.filter((route) => !OPEN.includes(name(route)));
const phone = closed.filter((route) => route.path.startsWith('/api/helper'));
const page = closed.filter((route) => !phone.includes(route));

let sidelink: TestServer;
/** Anybody gets a page token with any answer. Alone it must open nothing. */
let pageToken: Record<string, string>;
beforeAll(async () => {
  sidelink = await startTestServer();
  const token = sidelink.page['x-csrf-token'];
  pageToken = { Cookie: `_csrf=${token}`, 'x-csrf-token': token };
});
afterAll(() => sidelink.close());

async function answers(asked: Route[], headers: Record<string, string>): Promise<Record<string, number>> {
  const found: Record<string, number> = {};
  for (const route of asked) {
    const request = sidelink.request[route.method](route.path.replace(/:\w+/g, 'x')).set(headers);
    // A new password is checked before the session, so it has to be a good one.
    found[name(route)] = (await (route.path === '/api/auth/password' ? request.send({ currentPassword: 'a made-up one', newPassword: 'another made-up one' }) : request)).status;
  }
  return found;
}
const all = (asked: Route[], status: number) => Object.fromEntries(asked.map((route) => [name(route), status]));

describe('every route', () => {
  it('was found', () => {
    expect(OPEN.filter((entry) => !routes.some((route) => name(route) === entry))).toEqual([]);
    expect([page.length, phone.length].every((count) => count > 40)).toBe(true);
  });

  it('is closed to a stranger', async () => {
    expect(await answers(closed, pageToken)).toEqual(all(closed, 401));
  });

  it('of the page is closed to a phone, and the other way round', async () => {
    expect(await answers(page, { ...pageToken, ...sidelink.phone })).toEqual(all(page, 401));
    expect(await answers(phone, sidelink.page)).toEqual(all(phone, 401));
  });

  it('that changes something needs the page token, not only the cookie', async () => {
    const changing = page.filter((route) => route.method !== 'get');
    expect(await answers(changing, { Cookie: sidelink.page.Cookie })).toEqual(all(changing, 403));
  });
});
