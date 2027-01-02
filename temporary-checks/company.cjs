// A made-up company that looks into connections: gsa.apple.com leads to this computer, and the certificate is signed by
// the company's own root. SideLink runs unchanged, with the finished identity program.
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path'); const https = require('node:https'); const dns = require('node:dns');
const forge = require('node-forge'); const plist = require('plist');
const folder = path.join(process.env.RUNNER_TEMP, 'company'); const file = (name) => path.join(folder, name);

function make(name, issuer) {
  const keys = forge.pki.rsa.generateKeyPair(2048); const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey; cert.serialNumber = `01${Date.now().toString(16).padStart(12, '0')}${issuer ? '02' : '01'}`;
  cert.validity.notBefore = new Date(Date.now() - 86400000); cert.validity.notAfter = new Date(Date.now() + 30 * 86400000);
  cert.setSubject([{ name: 'commonName', value: name }]); cert.setIssuer(issuer ? issuer.cert.subject.attributes : cert.subject.attributes);
  cert.setExtensions(issuer ? [{ name: 'subjectAltName', altNames: [{ type: 2, value: name }] }, { name: 'extKeyUsage', serverAuth: true }]
    : [{ name: 'basicConstraints', cA: true, critical: true }, { name: 'keyUsage', keyCertSign: true, cRLSign: true, critical: true }, { name: 'subjectKeyIdentifier' }]);
  cert.sign(issuer?.key ?? keys.privateKey, forge.md.sha256.create());
  return { cert, key: keys.privateKey };
}

if (process.argv[2] === 'make') {
  fs.mkdirSync(folder, { recursive: true });
  const root = make('SideLink made-up company'); const own = make('gsa.apple.com', root);
  fs.writeFileSync(file('root.crt'), forge.pki.certificateToPem(root.cert)); fs.writeFileSync(file('own.crt'), forge.pki.certificateToPem(own.cert)); fs.writeFileSync(file('own.key'), forge.pki.privateKeyToPem(own.key));
  process.exit(0);
}

(async () => {
  const trusted = process.argv[3] === 'trusted';
  const addresses = (await dns.promises.lookup('gsa.apple.com', { all: true })).map(({ address }) => address);
  if (!addresses.length || addresses.some((address) => !['127.0.0.1', '::1'].includes(address))) throw new Error('gsa.apple.com does not lead to this computer');
  const seen = []; let connections = 0;
  const mid = 'https://gsa.apple.com/grandslam/MidService/';
  const server = https.createServer({ key: fs.readFileSync(file('own.key')), cert: fs.readFileSync(file('own.crt')) }, (req, res) => {
    seen.push(`${req.method} ${req.url}`); req.resume();
    if (req.url.endsWith('/lookup')) res.end(plist.build({ urls: { midStartProvisioning: `${mid}startMachineProvisioning`, midFinishProvisioning: `${mid}finishMachineProvisioning` } }));
    else res.end(plist.build({ Response: { spim: Buffer.alloc(300, 7).toString('base64') } }));
  });
  server.on('secureConnection', () => { connections += 1; });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(443, resolve); });
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'é 你 data-')); process.env.SIDELINK_DATA_DIR = data;
  const { findBundledProgram } = require(path.resolve('dist/server/utils/paths.js'));
  const { makeMachineIdentity, checkIdentityProgram, identityHeaders } = require(path.resolve('dist/server/apple/machine-identity.js'));
  console.log('runtime', process.versions.node, process.versions.electron ?? '', '| program', findBundledProgram('sidelink-identity'), '| certificates of the system', require('node:tls').getCACertificates('system').length);
  const check = await checkIdentityProgram(); console.log('check', check.exitCode, `0x${(check.exitCode >>> 0).toString(16)}`, check.stdout.trim(), check.stderr.trim());
  const started = Date.now();
  const problem = await makeMachineIdentity().then(() => 'no problem', (error) => error.message);
  console.log(`after ${Date.now() - started} ms:`, problem); console.log('the server saw', JSON.stringify(seen), 'on', connections, 'connection(s)', '| left behind', fs.readdirSync(data));
  const wanted = trusted ? ['GET /grandslam/GsService2/lookup', 'POST /grandslam/MidService/startMachineProvisioning'] : [];
  // Apple's own library runs here and says that this made-up answer is not from Apple.
  let good = check.exitCode === 0 && JSON.stringify(seen) === JSON.stringify(wanted) && fs.readdirSync(data).join() === 'apple-library-itunes-12.8.3'
    && (trusted ? connections === 2 && /could not start an identity \(-4503\d\)/.test(problem) : /SideLink could not reach Apple \([A-Z_]*(CERT|SIGNATURE)[A-Z_]*\)/.test(problem));
  if (trusted && fs.existsSync('temporary-checks/replay.json')) good = await replay(JSON.parse(fs.readFileSync('temporary-checks/replay.json', 'utf8')), identityHeaders) && good;
  console.log(good ? 'GOOD' : 'WRONG'); process.exit(good ? 0 : 1);
})().catch((error) => { console.error(error); process.exit(1); });

// A throwaway identity Apple made on a Mac, with Apple's own answers from then. Does this computer get to the same machine?
async function replay({ host, spim, identity, machine }, identityHeaders) {
  const headers = await identityHeaders({ host, identity, routing: '0', client: {} });
  const same = headers['X-Apple-I-MD-M'] === machine; const size = Buffer.from(headers['X-Apple-I-MD'], 'base64').length;
  const program = require(path.resolve('dist/server/utils/paths.js')).findBundledProgram('sidelink-identity'); let start = 'not asked from source';
  if (program) {
    const line = JSON.stringify({ do: 'start', library: path.join(process.env.SIDELINK_DATA_DIR, 'apple-library-itunes-12.8.3'), host, from_apple: spim }) + '\n';
    start = Buffer.from(JSON.parse(String(require('node:child_process').spawnSync(program, [], { input: line }).stdout).split('\n')[0]).for_apple ?? '', 'base64').length;
  }
  console.log('replay: the same machine as on the Mac:', same, '| a password of', size, 'bytes | an answer to what Apple really sent:', start, 'bytes');
  return same && size === 28 && (!program || start === 276);
}
