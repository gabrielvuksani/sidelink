// Signs a small iPhone app for real, with both signers, and lets Apple's codesign
// judge them. What the signer for Windows and Linux makes has to hold the same as
// what codesign makes. For GitHub's Mac only, because it tells that computer to
// trust a made-up root. It never sees the certificate between the root and the
// app's own: that one comes only from SideLink, as Apple's does on a Mac that
// never had Xcode.
//
// Without words it does everything on this Mac. To judge what another system made:
//   make <folder>   on a Mac: the app and the certificates
//   sign <folder>   on Windows or Linux: signs that app
//   judge <folder>  on a Mac: looks at the signed apps of both
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import forge from 'node-forge';
import { prepareApp } from '../src/server/signing/parts';
import { rehearseSigning } from '../src/server/signing/rehearsal';
import { signIpa } from '../src/server/signing/signer';
import { signIpa as signWithoutCodesign } from '../src/server/signing/ts-signer';
import { CPU_TYPE_ARM64, readPrograms } from '../src/server/signing/macho';
import { buildPlist, parsePlistBuffer } from '../src/server/utils/plist';

const FINDER_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
const NAME = 'Apple Development: SideLink check (TEAM)';
const run = (cmd: string, args: string[]) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const keychainList = () => run('security', ['list-keychains', '-d', 'user']);

interface Certificate { certificatePem: string; privateKeyPem: string }

function makeCertificate(name: string, issuer?: Certificate): Certificate {
  const isApp = name === NAME;
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = crypto.randomBytes(8).toString('hex').replace(/^[089a-f]/, '1');
  cert.validity.notBefore = new Date(Date.now() - 86_400_000);
  cert.validity.notAfter = new Date(Date.now() + 86_400_000);
  const subject = [{ name: 'commonName', value: name }];
  cert.setSubject(subject);
  cert.setIssuer(issuer ? forge.pki.certificateFromPem(issuer.certificatePem).subject.attributes : subject);
  cert.setExtensions(isApp ? [
    { name: 'basicConstraints', cA: false, critical: true },
    { name: 'keyUsage', digitalSignature: true, critical: true },
    { name: 'extKeyUsage', codeSigning: true, critical: true },
  ] : [
    { name: 'basicConstraints', cA: true, critical: true },
    { name: 'keyUsage', keyCertSign: true, cRLSign: true, critical: true },
  ]);
  cert.sign(issuer ? forge.pki.privateKeyFromPem(issuer.privateKeyPem) : keys.privateKey, forge.md.sha256.create());
  return { certificatePem: forge.pki.certificateToPem(cert), privateKeyPem: forge.pki.privateKeyToPem(keys.privateKey) };
}

const PARTS = [
  '', 'PlugIns/Widget.appex', 'Frameworks/Kit.framework', 'Frameworks/libNever.dylib', 'Check.debug.dylib', 'PlugIns/Widget.appex/Tools/loose.dylib',
  'Frameworks/Kit.framework/Frameworks/Inner.framework', 'PrivateFrameworks/Own.framework', 'Extra.bundle',
];
const FOR_MAC = 'Frameworks/libMac.dylib';

/**
 * An app for iPhone with an extension, a framework for two processors with another one in
 * it, a private framework, a bundle with a program, a library that was never signed,
 * libraries outside the usual folder, languages, and an old signature. Two programs have
 * other capitals than their Info.plist says.
 * One library is for a Mac, because this Mac cannot load the others.
 */
function makeApp(dir: string, name: string): string {
  const app = path.join(dir, name, 'Payload', 'Check.app');
  const write = (file: string, content: string) => {
    fs.mkdirSync(path.dirname(path.join(app, file)), { recursive: true });
    fs.writeFileSync(path.join(app, file), content);
  };
  const source = path.join(dir, 'main.c');
  fs.writeFileSync(source, 'int main(void) { return 0; }\n');
  const build = (file: string, ...how: string[]) => {
    fs.mkdirSync(path.dirname(path.join(app, file)), { recursive: true });
    run('xcrun', ['--sdk', 'iphoneos', 'clang', '-miphoneos-version-min=15.0', ...how, '-o', path.join(app, file), source]);
  };
  const plist = (id: string, program: string, type: string) => buildPlist({ CFBundleIdentifier: id, CFBundleExecutable: program, CFBundlePackageType: type });
  build('Check', '-arch', 'arm64');
  build('PlugIns/Widget.appex/Widget', '-arch', 'arm64');
  build('Frameworks/Kit.framework/Kit', '-arch', 'arm64', '-arch', 'arm64e', '-dynamiclib');
  build('Frameworks/libNever.dylib', '-arch', 'arm64', '-dynamiclib');
  build('Check.debug.dylib', '-arch', 'arm64', '-dynamiclib');
  build('PlugIns/Widget.appex/Tools/loose.dylib', '-arch', 'arm64', '-dynamiclib');
  build('Frameworks/Kit.framework/Frameworks/Inner.framework/Inner', '-arch', 'arm64', '-dynamiclib');
  build('PrivateFrameworks/Own.framework/Own', '-arch', 'arm64', '-dynamiclib');
  build('Extra.bundle/Extra', '-arch', 'arm64', '-bundle');
  run('xcrun', ['--sdk', 'macosx', 'clang', '-mmacosx-version-min=12.0', '-arch', 'arm64', '-arch', 'x86_64', '-dynamiclib', '-Wl,-no_adhoc_codesign', '-o', path.join(app, FOR_MAC), source]);
  write('Info.plist', plist('com.old.check', 'CHECK', 'APPL'));
  write('PkgInfo', 'APPL????');
  write('PlugIns/Widget.appex/Info.plist', plist('com.old.check.widget', 'Widget', 'XPC!'));
  write('Frameworks/Kit.framework/Info.plist', plist('org.check.kit', 'Kit', 'FMWK'));
  write('Frameworks/Kit.framework/Frameworks/Inner.framework/Info.plist', plist('org.check.inner', 'Inner', 'FMWK'));
  write('PrivateFrameworks/Own.framework/Info.plist', plist('org.check.own', 'own', 'FMWK'));
  write('Extra.bundle/Info.plist', plist('org.check.extra', 'Extra', 'BNDL'));
  for (const folder of ['', 'PlugIns/Widget.appex/', 'Frameworks/Kit.framework/', 'Extra.bundle/']) {
    write(`${folder}en.lproj/Localizable.strings`, '"hello" = "Hello";\n');
    write(`${folder}Base.lproj/Main.strings`, '"hello" = "Hello";\n');
  }
  write('en.lproj/locversion.plist', plist('com.old.check', 'Check', 'APPL'));
  write('Sounds/Grüße an alle.txt', 'a name with spaces and letters of another language\n');
  write('.hidden', 'a hidden file\n');
  for (const part of ['Extra.bundle', 'Frameworks/Kit.framework', 'PlugIns/Widget.appex', '']) run('codesign', ['-f', '-s', '-', path.join(app, part)]);
  const ipa = path.join(dir, `${name}.ipa`);
  execFileSync('zip', ['-qry', ipa, 'Payload'], { cwd: path.join(dir, name) });
  return ipa;
}

const profile = (bundleId: string) => Buffer.from(`made up ${buildPlist({ Entitlements: {
  'application-identifier': `TEAM.${bundleId}`, 'get-task-allow': true, 'keychain-access-groups': ['TEAM.*'], 'aps-environment': 'development',
  'made-up-number': 300, 'made-up-list': [{ b: false, a: 'x' }],
} })}`);
const job = async (ipaPath: string, identity: Certificate, ...issuers: Certificate[]) => ({
  app: await prepareApp(ipaPath, ['com.old.check.widget']),
  ...identity, intermediatesPem: issuers.map((entry) => entry.certificatePem), teamId: 'TEAM', targetBundleId: 'com.new.check',
  provisioningProfileData: profile('com.new.check'),
  extensionProfiles: [{ bundleId: 'com.new.check.widget', profileData: profile('com.new.check.widget') }],
});

/** Signatures are not equally long, so these four numbers may differ. */
function withoutSizes(commands: string): string[] {
  return commands.split(/^Load command \d+\n/m).map((command) => command
    .replace(/^ *datasize .*\n/m, /cmd LC_CODE_SIGNATURE/.test(command) ? '' : '$&')
    .replace(/^ *(?:vmsize|filesize) .*\n/gm, /segname __LINKEDIT/.test(command) ? '' : '$&'));
}

/** Whether this Mac's kernel takes the signature. It checks each page of a library while it loads. */
function loads(library: string, dir: string): string {
  const program = path.join(dir, 'load');
  if (!fs.existsSync(program)) {
    fs.writeFileSync(`${program}.c`, `#include <dlfcn.h>
      #include <stdio.h>
      int main(int count, char **words) { void *library = dlopen(words[1], RTLD_NOW); if (!library) puts(dlerror());
        return library && ((int (*)(void))dlsym(library, "main"))() == 0 ? 0 : 1; }`);
    run('clang', ['-o', program, `${program}.c`]);
    // An iPhone ends a program at the first page with a wrong checksum. A Mac does that only when asked.
    run('codesign', ['-f', '-s', '-', '-o', 'kill,hard', program]);
  }
  return execFileSync('/bin/sh', ['-c', '"$1" "$2" 2>&1 && echo yes || echo "no, $?"', 'sh', program, library], { encoding: 'utf8' }).replaceAll(library, 'it').trim();
}

/** The parts of a signature by their number, as Apple's tools print it. */
function blobsOf(signature: Buffer): Record<string, Buffer> {
  return Object.fromEntries(Array.from({ length: signature.readUInt32BE(8) }, (_, index) => {
    const offset = signature.readUInt32BE(16 + index * 8);
    return [signature.readUInt32BE(12 + index * 8).toString(16), signature.subarray(offset, offset + signature.readUInt32BE(offset + 4))];
  }));
}

/** Which certificates it brings, and what it says about itself. */
function insideSignature(cms: Buffer): string {
  const message = forge.pkcs7.messageFromAsn1(forge.asn1.fromDer(cms.toString('binary'), { parseAllBytes: false } as never)) as any;
  const names = message.certificates.map((entry: forge.pki.Certificate) => entry.subject.getField('CN').value).sort();
  const says = message.rawCapture.authenticatedAttributes.map((entry: any) => forge.asn1.derToOid(entry.value[0].value)).sort();
  return `${names.join(', ')} | ${says.join(' ')}`;
}

/** Everything about a signed app that a phone could look at. */
async function look(signedIpa: string, dir: string): Promise<Record<string, unknown>> {
  const out = fs.mkdtempSync(path.join(dir, 'signed-'));
  run('unzip', ['-q', signedIpa, '-d', out]);
  // Apple's own program for these archives has to find the same in it.
  const again = fs.mkdtempSync(path.join(dir, 'again-'));
  run('ditto', ['-x', '-k', signedIpa, again]);
  run('diff', ['-r', out, again]);
  const app = path.join(out, 'Payload', 'Check.app');
  const say = (args: string[]) => execFileSync('/bin/sh', ['-c', 'codesign "$@" 2>&1 || true', 'sh', ...args], { encoding: 'utf8' }).replaceAll(app, 'Check.app').trim();
  const facts: Record<string, unknown> = {
    verified: say(['--verify', '--deep', '--strict', app]),
    'may run': run('find', [app, '-type', 'f', '-perm', '+111']).replaceAll(`${app}/`, '').trim().split('\n').sort(),
    files: run('find', [app, '-type', 'f']).replaceAll(`${app}/`, '').trim().split('\n').sort(),
  };
  facts[`${FOR_MAC} verified`] = say(['--verify', '--strict', path.join(app, FOR_MAC)]);
  facts[`${FOR_MAC} loads`] = loads(path.join(app, FOR_MAC), dir);
  for (const name of PARTS) {
    const part = path.join(app, name);
    const about = (what: string) => `${name || 'the app'}: ${what}`;
    facts[about('verified')] = say(['--verify', '--strict', part]);
    const words = say(['-dvvvv', part]);
    for (const line of words.match(/^(?:Identifier|Format|Internal requirements.*|Hash type|Hash choices|Page size|Executable Segment.*|TeamIdentifier|Authority|Sealed Resources.*)=.*$|^CodeDirectory v=\S+|flags=\S+|hashes=\S+/gm) ?? []) {
      const [key, ...value] = line.split('=');
      facts[about(key)] = [facts[about(key)], value.join('=')].filter(Boolean).join(' > ');
    }
    facts[about('entitlements')] = say(['-d', '--entitlements', '-', '--xml', part]).replace(/^Executable=.*\n?/, '').replace(/>\s+</g, '><');
    const program = fs.statSync(part).isDirectory() ? path.join(part, path.basename(part).replace(/\..*/, '')) : part;
    const file = fs.readFileSync(program);
    facts[about('what the system reads first')] = withoutSizes(run('otool', ['-arch', 'all', '-l', program]).replaceAll(app, ''));
    for (const [index, { offset, size, signature, last }] of (await readPrograms(file))!.programs.entries()) {
      const blobs = signature ? blobsOf(file.subarray(offset + signature.offset)) : {};
      facts[about(`slots ${index}`)] = Object.keys(blobs).join(' ');
      facts[about(`the signature is the end ${index}`)] = [last!.offset + last!.size, signature && signature.offset + signature.size].every((end) => end === size);
      facts[about(`entitlements in the new form ${index}`)] = blobs['7']?.toString('hex');
      if (blobs['10000']) Object.assign(facts, { [about(`signature ${index}`)]: insideSignature(blobs['10000'].subarray(8)) });
    }
    const seal = path.join(part, '_CodeSignature', 'CodeResources');
    if (fs.existsSync(seal)) {
      for (const [list, entries] of Object.entries(parsePlistBuffer(fs.readFileSync(seal)))) {
        for (const [file, entry] of Object.entries(entries as Record<string, any>)) {
          // The programs differ by their signatures, so only what is said about each file counts.
          facts[about(`${list} ${file}`)] = list.startsWith('rules') ? entry : Buffer.isBuffer(entry) ? 'hash' : Object.keys(entry).sort().join(' ');
        }
      }
    }
  }

  // One changed byte that no program uses, in the part this Mac loads. If it still does, loading says nothing.
  const changed = path.join(out, 'changed.dylib');
  const library = fs.readFileSync(path.join(app, FOR_MAC));
  const { offset, head } = (await readPrograms(library))!.programs.find(({ cpu }) => cpu === CPU_TYPE_ARM64)!;
  library[offset + head.length + 64] ^= 1;
  fs.writeFileSync(changed, library);
  if (loads(changed, dir) === 'yes') throw new Error('This Mac loads a library that was changed after it was signed, so this check proves nothing.');
  return facts;
}

// codesign adds a rule for who may bring an update. A Mac asks for it. An iPhone
// goes by the identifier of the app and the profile.
const MAY_DIFFER = /: Internal requirements.*$/;

/** What is different between them, one line each. */
function differences(expected: Record<string, unknown>, found: Record<string, unknown>): string[] {
  return [...new Set([...Object.keys(expected), ...Object.keys(found)])]
    .filter((key) => !MAY_DIFFER.test(key))
    .filter((key) => JSON.stringify(expected[key]) !== JSON.stringify(found[key]))
    .map((key) => `${key}\n      codesign: ${JSON.stringify(expected[key])}\n      SideLink: ${JSON.stringify(found[key])}`);
}

/** For the open question whether the person's own keychain list has to be touched at all. */
function worksWithoutTheList(dir: string, identity: Certificate, middle: Certificate): string {
  const keychain = path.join(dir, 'unlisted.keychain-db');
  const p12 = path.join(dir, 'unlisted.p12');
  const asn1 = forge.pkcs12.toPkcs12Asn1(forge.pki.privateKeyFromPem(identity.privateKeyPem), [identity, middle].map((entry) => forge.pki.certificateFromPem(entry.certificatePem)), 'check', { algorithm: '3des' });
  fs.writeFileSync(p12, Buffer.from(forge.asn1.toDer(asn1).getBytes(), 'binary'));
  const program = path.join(dir, 'unlisted-program');
  const source = path.join(dir, 'unlisted.c');
  fs.writeFileSync(source, 'int main(void) { return 0; }\n');
  run('clang', ['-o', program, source]);
  run('security', ['create-keychain', '-p', 'check', keychain]);
  try {
    run('security', ['unlock-keychain', '-p', 'check', keychain]);
    run('security', ['import', p12, '-k', keychain, '-P', 'check', '-T', '/usr/bin/codesign']);
    run('security', ['set-key-partition-list', '-S', 'apple-tool:,apple:,codesign:', '-s', '-k', 'check', keychain]);
    run('codesign', ['-f', '-s', NAME, '--keychain', keychain, program]);
    return 'yes';
  } catch (error) {
    return `no: ${String((error as { stderr?: string }).stderr ?? error).trim()}`;
  } finally {
    run('security', ['delete-keychain', keychain]);
  }
}

interface Made { ipa: string; root: Certificate; middle: Certificate; identity: Certificate }

function make(dir: string): Made {
  const root = makeCertificate('SideLink check root');
  const middle = makeCertificate('SideLink check middle', root);
  return { ipa: makeApp(dir, 'made'), root, middle, identity: makeCertificate(NAME, middle) };
}

/** The certificates are made up and nobody else trusts them, so they may be handed on in a file. */
const handedOn = (folder: string): Made => ({ ...JSON.parse(fs.readFileSync(path.join(folder, 'made.json'), 'utf8')), ipa: path.join(folder, 'made.ipa') });

async function signHere(made: Made, target: string): Promise<string> {
  const params = await job(made.ipa, made.identity, made.middle, made.root);
  fs.copyFileSync((await signWithoutCodesign(params)).signedIpaPath, target);
  await params.app.cleanup();
  return target;
}

async function judge(dir: string, made: Made, fromElsewhere: string[]): Promise<void> {
  const certificate = path.join(dir, 'root.pem');
  fs.writeFileSync(certificate, made.root.certificatePem);
  run('sudo', ['security', 'add-trusted-cert', '-d', '-r', 'trustRoot', '-p', 'codeSign', '-k', '/Library/Keychains/System.keychain', certificate]);
  const before = keychainList();
  process.env.PATH = FINDER_PATH;

  // What SideLink does first has to take a real app, or nobody could install anything.
  for (const [name, sign] of Object.entries({ codesign: signIpa, 'the signer for Windows and Linux': signWithoutCodesign })) {
    await rehearseSigning(sign, made.ipa, ['com.old.check.widget']);
    console.log(`Trying to sign it first works with ${name}.`);
  }
  if (keychainList() !== before) throw new Error('Trying to sign touched the keychain list.');

  // Two phones at once, as in a real renewal.
  const jobs = await Promise.all([1, 2].map(() => job(made.ipa, made.identity, made.middle)));
  const results = await Promise.all(jobs.map((params) => signIpa(params)));
  const [expected, second] = await Promise.all(results.map((result) => look(result.signedIpaPath, dir)));
  await Promise.all(jobs.map(({ app }) => app.cleanup()));
  if (keychainList() !== before) throw new Error(`The keychain list changed.\nBefore:\n${before}\nAfter:\n${keychainList()}`);
  const unlike = differences(expected, second);
  if (unlike.length) throw new Error(`Two apps signed at the same time differ:\n${unlike.join('\n')}`);
  for (const name of PARTS) {
    const part = name || 'the app';
    if (expected.verified || expected[`${part}: verified`]) throw new Error(`codesign does not take what it signed: ${expected.verified} ${expected[`${part}: verified`]}`);
    const chain = [NAME, 'SideLink check middle', 'SideLink check root'].join(' > ');
    if (expected[`${part}: Authority`] !== chain) throw new Error(`The signature of ${part} holds another chain: ${expected[`${part}: Authority`] ?? 'none'}`);
  }
  if (expected[`${FOR_MAC} loads`] !== 'yes') throw new Error(`This Mac does not load what codesign signed: ${expected[`${FOR_MAC} loads`]}`);
  for (const [part, id] of [['the app', 'com.new.check'], ['PlugIns/Widget.appex', 'com.new.check.widget']]) {
    if (!String(expected[`${part}: entitlements`]).includes(`TEAM.${id}`)) throw new Error(`${part} was signed with other entitlements: ${expected[`${part}: entitlements`]}`);
  }
  console.log('codesign: signed and verified two apps with everything in them, at the same time, with a middle certificate only SideLink had. The keychain list is as it was.');
  console.log(`Signing works without the keychain list: ${worksWithoutTheList(dir, made.identity, made.middle)}`);

  let wrong = 0;
  for (const file of [await signHere(made, path.join(dir, 'this Mac.ipa')), ...fromElsewhere]) {
    const found = differences(expected, await look(file, dir));
    wrong += found.length;
    console.log(`Without codesign, ${path.basename(file, '.ipa')}: ${found.length ? `${found.length} things are not as codesign makes them\n   ${found.join('\n   ')}` : 'verified, and everything is as codesign makes it'}`);
  }
  if (wrong) throw new Error('The signer for Windows and Linux makes something else than codesign.');
}

async function main() {
  const [step, folder] = process.argv.slice(2);
  if (step === 'sign') {
    await signHere(handedOn(folder), path.join(folder, `${process.platform}.ipa`));
    return;
  }
  if (process.platform !== 'darwin' || process.env.GITHUB_ACTIONS !== 'true') {
    throw new Error('This changes which certificates a computer trusts, so it only runs on GitHub\'s Mac.');
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-signing-check-'));
  if (step === 'make') {
    const { ipa, ...certificates } = make(dir);
    fs.mkdirSync(folder, { recursive: true });
    fs.copyFileSync(ipa, path.join(folder, 'made.ipa'));
    fs.writeFileSync(path.join(folder, 'made.json'), JSON.stringify(certificates));
  } else {
    // From both, or this says nothing about the missing one.
    const elsewhere = folder ? ['linux.ipa', 'win32.ipa'].map((name) => path.join(folder, name)) : [];
    await judge(dir, folder ? handedOn(folder) : make(dir), elsewhere);
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
