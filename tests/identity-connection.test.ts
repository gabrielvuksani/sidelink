// SideLink asks Apple for machine identities, and fetches one piece of one file. Nothing goes anywhere else.
import type { RequestListener } from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import tls from 'node:tls';
import { X509Certificate } from 'node:crypto';
import forge from 'node-forge';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { APPLE_CLIENT } from '../src/server/apple/apple-client';
import { APPLE_ROOT_PEM, askForIdentity, fetchPiece } from '../src/server/apple/identity-connection';

const APPLE = 'https://gsa.apple.com/grandslam/GsService2/lookup';
const PIECE = { url: 'https://secure-appldnld.apple.com/a-big-file.dmg', start: 100, length: 10 };
const GOOD = '<plist version="1.0"><dict><key>Response</key><dict><key>Status</key><dict><key>ec</key><integer>0</integer></dict><key>spim</key><string>from apple</string></dict></dict></plist>';
const refused = (number: number) => GOOD.replace('<integer>0<', `<integer>${number}<`).replace('</dict><key>spim', '<key>em</key><string>No.</string></dict><key>spim');

/** Every connection ends at the made-up server, and the made-up roots stand in for the real ones. */
const made = vi.hoisted(() => ({ port: 0, roots: {} as Record<string, string>, connections: 0 }));
vi.mock('undici', async (original) => {
  const real = await original<typeof import('undici')>();
  const buildConnector = (options: any) => {
    const connect = real.buildConnector({ ...options, ca: options.ca.map((pem: string) => made.roots[pem.trim()] ?? pem) });
    return (target: any, done: any) => {
      made.connections += 1;
      connect({ ...target, hostname: '127.0.0.1', port: String(made.port) }, done);
    };
  };
  return { ...real, buildConnector };
});

function certificate(name: string, issuer?: { cert: forge.pki.Certificate; key: forge.pki.PrivateKey }) {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = `01${Math.floor(Math.random() * 1e9).toString(16).padStart(8, '0')}`;
  // Node looks at the computer's own clock, also when these tests run with another one. So they last long enough for both.
  cert.validity.notBefore = new Date(Date.now() - 2 * 365 * 86_400_000);
  cert.validity.notAfter = new Date(Date.now() + 2 * 365 * 86_400_000);
  cert.setSubject([{ name: 'commonName', value: name }]);
  cert.setIssuer(issuer ? issuer.cert.subject.attributes : [{ name: 'commonName', value: name }]);
  cert.setExtensions(issuer
    ? [{ name: 'subjectAltName', altNames: [{ type: 2, value: name }] }]
    : [{ name: 'basicConstraints', cA: true }, { name: 'keyUsage', keyCertSign: true }]);
  cert.sign((issuer?.key ?? keys.privateKey) as forge.pki.rsa.PrivateKey, forge.md.sha256.create());
  return { cert, key: keys.privateKey, pem: forge.pki.certificateToPem(cert), keyPem: forge.pki.privateKeyToPem(keys.privateKey) };
}

const roots = { apple: certificate('Made-up Apple root'), public: certificate('Made-up public root'), company: certificate('Made-up company root') };
type Signer = keyof typeof roots;
/** Who signed the certificate the server shows for a name. */
let signer: (name: string) => Signer;
let respond: RequestListener;
const seen: Array<{ method?: string; url?: string; headers: Record<string, unknown>; body: string }> = [];
const shown = new Map<string, tls.SecureContext>();
let system: string[] = [];
let server: https.Server;

function contextFor(name: string): tls.SecureContext {
  const id = `${signer(name)} ${name}`;
  if (!shown.has(id)) {
    const own = certificate(name, roots[signer(name)]);
    shown.set(id, tls.createSecureContext({ key: own.keyPem, cert: own.pem }));
  }
  return shown.get(id)!;
}

beforeAll(async () => {
  made.roots[APPLE_ROOT_PEM.trim()] = roots.apple.pem;
  made.roots[tls.rootCertificates[0].trim()] = roots.public.pem;
  vi.spyOn(tls, 'getCACertificates').mockImplementation((type) => (type === 'system' ? system : []));
  server = https.createServer({ SNICallback: (name, done) => done(null, contextFor(name)) }, (req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; }).on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      respond(req, res);
    });
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  made.port = (server.address() as AddressInfo).port;
});
afterAll(() => { server.closeAllConnections(); server.close(); vi.restoreAllMocks(); });
beforeEach(() => {
  seen.length = 0;
  made.connections = 0;
  system = [];
  signer = (name) => (name === 'gsa.apple.com' ? 'apple' : 'public');
  respond = (_req, res) => { res.end(GOOD); };
});

it('asks Apple the way SideLink names itself, whatever else is in the headers', async () => {
  expect(await askForIdentity(APPLE, { 'X-Mme-Device-Id': 'A-MACHINE' }, '<plist/>')).toMatchObject({ Response: { spim: 'from apple' } });
  expect(seen).toEqual([expect.objectContaining({ method: 'POST', url: '/grandslam/GsService2/lookup', body: '<plist/>' })]);
  const names = Object.fromEntries(Object.entries(APPLE_CLIENT).map(([name, value]) => [name.toLowerCase(), value]));
  expect(seen[0].headers).toMatchObject({ ...names, host: 'gsa.apple.com', 'x-mme-device-id': 'A-MACHINE', 'accept-encoding': 'identity' });
});

it('makes a new connection for each request, because Apple refuses the later ones on the same', async () => {
  for (const body of [undefined, 'start', 'finish']) await askForIdentity(APPLE, {}, body);
  expect(made.connections).toBe(3);
  expect(seen.map(({ method, headers }) => [method, headers.connection])).toEqual([['GET', 'close'], ['POST', 'close'], ['POST', 'close']]);
});

it.each(['https://example.com/', 'http://gsa.apple.com/', 'https://gsa.apple.com:8443/', 'https://gsa.apple.com.example.com/', 'https://gsa.apple.com@example.com/', 'https://other.apple.com/', 'nothing'])('asks nobody else: %s', async (url) => {
  await expect(askForIdentity(url, {})).rejects.toThrow('SideLink does not ask');
  expect(made.connections).toBe(0);
});

it.each([
  ['its own number', 401, refused(-29003), -29003, 'Apple said: No. (-29003)'],
  ['its own number with a good status', 200, refused(-29004), -29004, 'Apple said: No. (-29004)'],
  ['its own number beside too many requests', 429, refused(-29004), -29004, 'Apple said: No. (-29004)'],
  ['a page', 503, '<html>no</html>', 503, 'Apple answered with an error (HTTP 503)'],
  ['another address', 302, '', 302, 'Apple answered with an error (HTTP 302)'],
])('says what Apple refused with: %s', async (_name, status, body, code, message) => {
  respond = (_req, res) => { res.writeHead(status, { location: 'https://example.com/' }).end(body); };
  await expect(askForIdentity(APPLE, {})).rejects.toMatchObject({ name: 'AppleRefusal', code, message, httpStatus: status });
  expect(made.connections).toBe(1);
});

it.each([[429, { name: 'AppleRefusal', code: 429, httpStatus: 429 }], [503, { name: 'AppleRefusal', code: 503 }], [200, { name: 'NoAnswerError', wasSent: true }]])('keeps the status of a refusal when the rest breaks off: %d', async (status, said) => {
  respond = (_req, res) => { res.writeHead(status, { 'content-length': 16 }); res.write('no', () => res.destroy()); };
  await expect(askForIdentity(APPLE, {})).rejects.toMatchObject(said);
});

it('fetches exactly the piece it wants, and says nothing about this computer', async () => {
  respond = (_req, res) => { res.writeHead(206).end('ten bytes!'); };
  expect((await fetchPiece(PIECE)).toString()).toBe('ten bytes!');
  expect(seen[0].headers).toEqual({ host: 'secure-appldnld.apple.com', connection: 'close', range: 'bytes=100-109', 'accept-encoding': 'identity' });
});

it('does not take the whole file for the piece', async () => {
  respond = (_req, res) => { res.writeHead(200).end('ten bytes!'); };
  await expect(fetchPiece(PIECE)).rejects.toThrow('answered with an error (HTTP 200)');
  respond = (_req, res) => { res.writeHead(206).end('more than ten bytes'); };
  await expect(fetchPiece(PIECE)).rejects.toThrow('gave no whole answer (UND_ERR_RES_EXCEEDED_MAX_SIZE)');
});

it.each<[string, 'identity' | 'piece', Signer, boolean, boolean]>([
  ['Apple with its own root', 'identity', 'apple', false, true],
  ['Apple with another public root', 'identity', 'public', false, false],
  ['Apple through a company that looks into connections', 'identity', 'company', true, true],
  ['Apple with a root nobody knows', 'identity', 'company', false, false],
  ['the piece with a public root', 'piece', 'public', false, true],
  ['the piece through a company that looks into connections', 'piece', 'company', true, true],
  ['the piece with a root nobody knows', 'piece', 'company', false, false],
])('%s', async (_name, what, root, companyIsTrusted, works) => {
  signer = () => root;
  if (companyIsTrusted) system = [roots.company.pem];
  if (what === 'piece') respond = (_req, res) => { res.writeHead(206).end('ten bytes!'); };
  vi.stubEnv('NODE_TLS_REJECT_UNAUTHORIZED', '0');
  const answer = (what === 'piece' ? fetchPiece(PIECE) : askForIdentity(APPLE, { 'X-Mme-Device-Id': 'A-MACHINE' })).finally(() => vi.unstubAllEnvs());
  if (works) await expect(answer).resolves.toBeTruthy();
  else {
    await expect(answer).rejects.toThrow(/^[\w.-]+ could not be reached \([A-Z_]+\)$/);
    expect(seen).toEqual([]);
  }
});

it('takes no certificate made for another name', async () => {
  const other = certificate('other.example', roots.apple);
  shown.set('apple gsa.apple.com', tls.createSecureContext({ key: other.keyPem, cert: other.pem }));
  await expect(askForIdentity(APPLE, {})).rejects.toThrow('gsa.apple.com could not be reached (ERR_TLS_CERT_ALTNAME_INVALID)');
  shown.delete('apple gsa.apple.com');
});

it('has the root that Apple publishes', () => {
  expect(new X509Certificate(APPLE_ROOT_PEM).fingerprint256.replaceAll(':', '').toLowerCase())
    .toBe('b0b1730ecbc7ff4505142c49f1295e6eda6bcaed7e2c68c5be91b5a11001f024');
});
