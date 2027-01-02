// Signing. On a Mac: the identity file, the keychain list, two runs at once and leftovers.
// Everywhere: what the signer makes that Windows and Linux use.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import forge from 'node-forge';
import { prepareApp } from '../src/server/signing/parts';
import { rehearseSigning } from '../src/server/signing/rehearsal';
import { signIpa as signPreparedOnMac } from '../src/server/signing/signer';
import { signIpa as signPreparedWithTypeScript } from '../src/server/signing/ts-signer';
import { APPLE_G3_PEM, APPLE_ROOT_PEM, issuersOf } from '../src/server/signing/apple-intermediate';
import { removeSigningLeftovers } from '../src/server/signing/leftovers';
import type { CommandAuditWriter, SigningParams } from '../src/server/types';
import { describeError } from '../src/server/utils/errors';
import { readPrograms } from '../src/server/signing/macho';
import { getPublicRefreshFailure } from '../src/server/services/settled-failure';
import { buildPlist, parsePlistBuffer } from '../src/server/utils/plist';
import { installFakeMacSigning, type FakeMacSigning } from './support/fake-mac-signing';
import { realProgram, twoProcessors } from './support/programs';

function certificate(name: string, issuer?: { keys: forge.pki.rsa.KeyPair; cert: forge.pki.Certificate }, isAuthority = false, team?: string) {
  const keys = forge.pki.rsa.generateKeyPair(1024);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = '01';
  cert.validity.notBefore = new Date(Date.now() - 86_400_000);
  cert.validity.notAfter = new Date(Date.now() + 86_400_000);
  cert.setSubject([{ name: 'commonName', value: name }, ...(team ? [{ shortName: 'OU', value: team }] : [])]);
  cert.setIssuer(issuer ? issuer.cert.subject.attributes : [{ name: 'commonName', value: 'Demo issuer' }]);
  if (isAuthority) cert.setExtensions([{ name: 'basicConstraints', cA: true }]);
  cert.sign((issuer?.keys ?? keys).privateKey, forge.md.sha256.create());
  return { keys, cert, certificatePem: forge.pki.certificateToPem(cert), privateKeyPem: forge.pki.privateKeyToPem(keys.privateKey) };
}

const root = certificate('Made-up root', undefined, true);
const middle = certificate('Made-up middle', root, true);
const stranger = certificate('Another middle', root, true);
const chained = certificate('Apple Development: Demo (TEAM)', middle);
const { certificatePem, privateKeyPem } = certificate('Apple Development: Demo (TEAM)');
const identity = { certificatePem, privateKeyPem };
const names = (pems: string[]) => pems.map((pem) => forge.pki.certificateFromPem(pem).subject.getField('CN').value);
const profile = Buffer.from(`junk${buildPlist({ Entitlements: { 'application-identifier': 'TEAM.com.new.app' } })}junk`);

type FromFile = Omit<SigningParams, 'app'> & { ipaPath: string; includeExtensions: boolean };
/** The extensions Library knows of a file. */
const extensionsIn = (ipaPath: string) => new AdmZip(ipaPath).getEntries().filter(({ entryName }) => /^Payload\/[^/]+\/PlugIns\/[^/]+\/Info\.plist$/.test(entryName))
  .map((entry) => String(parsePlistBuffer(entry.getData()).CFBundleIdentifier));
/** As a job does it: the file is looked through first, and at the end its folder goes. */
const fromFile = (sign: typeof signPreparedOnMac) => async ({ ipaPath, includeExtensions, ...params }: FromFile, audit?: CommandAuditWriter, jobId?: string) => {
  const app = await prepareApp(ipaPath, includeExtensions ? extensionsIn(ipaPath) : null);
  try {
    return { ...await sign({ app, ...params }, audit, jobId), workDir: app.workDir, cleanup: app.cleanup };
  } catch (error) {
    await app.cleanup();
    throw error;
  }
};
const signOnMac = fromFile(signPreparedOnMac);
const signWithTypeScript = fromFile(signPreparedWithTypeScript);

const onMac = process.platform !== 'win32';
/** With the stand-ins for codesign and the keychain, which Windows cannot start. */
const withTools = it.skipIf(!onMac);
const signers = ([['with codesign', signOnMac], ['without codesign', signWithTypeScript]] as const).filter(([, sign]) => onMac || sign !== signOnMac);

describe('signing an app', () => {
  let fake: FakeMacSigning;
  let dir: string;
  let savedTmp: string | undefined;

  beforeEach(() => {
    savedTmp = process.env.TMPDIR;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-mac-test-'));
    process.env.TMPDIR = dir;
  });

  afterEach(() => {
    fake?.restore();
    if (savedTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = savedTmp;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** The shortest thing both signers take for a program. */
  const program = (() => { const buf = Buffer.alloc(4096); buf.writeUInt32LE(0xfeedfacf, 0); buf.writeUInt32LE(0x0100000c, 4); buf.writeUInt32LE(2, 12); return buf; })();
  /** A program by its first bytes, and garbage after that. */
  const brokenProgram = Buffer.concat([program.subarray(0, 16), Buffer.alloc(100, 0xff)]);

  /** An app with two extensions, the first of which holds a framework and a library. */
  function makeFullIpa(change: Record<string, Buffer | null> = {}): string {
    const app = 'Payload/Demo.app';
    const plist = (id: string, name: string) => Buffer.from(buildPlist({ CFBundleIdentifier: id, CFBundleExecutable: name }));
    const files: Record<string, Buffer | null> = {
      'Info.plist': plist('com.old.app', 'Demo'), Demo: program,
      'Frameworks/Kit.framework/Info.plist': plist('org.kit', 'Kit'), 'Frameworks/Kit.framework/Kit': program,
      'Frameworks/Images.framework/Info.plist': plist('org.images', 'Images'), 'Frameworks/Images.framework/a.png': Buffer.from('picture'),
      'Frameworks/libOne.dylib': program,
      'PlugIns/A.appex/Info.plist': plist('com.old.app.a', 'A'), 'PlugIns/A.appex/A': program, 'PlugIns/A.appex/Frameworks/libTwo.dylib': program,
      'PlugIns/B.appex/Info.plist': plist('com.old.app.b', 'B'), 'PlugIns/B.appex/B': program, ...change,
    };
    const zip = new AdmZip();
    for (const [name, content] of Object.entries(files)) if (content) zip.addFile(`${app}/${name}`, content);
    const file = path.join(dir, 'full.ipa');
    zip.writeZip(file);
    return file;
  }
  const profileFor = (id: string) => Buffer.from(`junk${buildPlist({ Entitlements: { 'application-identifier': `TEAM.${id}` } })}junk`);
  const extensionProfiles = ['com.new.app.a', 'com.new.app.b'].map((bundleId) => ({ bundleId, profileData: profileFor(bundleId) }));

  function makeIpa(name: string, plist: Record<string, unknown> = {}, extension?: Record<string, unknown>): string {
    const zip = new AdmZip();
    zip.addFile('Payload/Demo.app/Info.plist', Buffer.from(buildPlist({ CFBundleIdentifier: 'com.old.app', CFBundleExecutable: 'Demo', ...plist })));
    zip.addFile('Payload/Demo.app/Demo', program);
    if (extension) zip.addFile('Payload/Demo.app/PlugIns/Widget.appex/Info.plist', Buffer.from(buildPlist({ CFBundleIdentifier: 'com.old.app.widget', ...extension })));
    const file = path.join(dir, `${name}.ipa`);
    zip.writeZip(file);
    return file;
  }

  const params = (ipaPath: string) => ({
    ipaPath, ...identity, provisioningProfileData: profile, targetBundleId: 'com.new.app', teamId: 'TEAM', includeExtensions: true,
  });

  withTools('signs with the PATH an app opened from Finder gets, without openssl', async () => {
    fake = installFakeMacSigning();
    const result = await signOnMac(params(makeIpa('demo')));
    expect(fs.existsSync(result.signedIpaPath)).toBe(true);
    expect(fake.calls().map(call => call.tool)).not.toContain('openssl');
    await result.cleanup();
    expect(fs.existsSync(result.workDir)).toBe(false);
  });

  withTools('makes an identity file that macOS can read, with the same key and certificate', async () => {
    fake = installFakeMacSigning();
    const result = await signOnMac(params(makeIpa('demo')));
    await result.cleanup();
    const password = fs.readFileSync(path.join(fake.state, 'identity.password'), 'utf8');
    if (!fs.existsSync('/usr/bin/openssl')) return;
    const text = execFileSync('/usr/bin/openssl', ['pkcs12', '-in', path.join(fake.state, 'identity.p12'), '-passin', 'env:P12_PASSWORD', '-nodes'],
      { env: { P12_PASSWORD: password }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const certificate = text.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/)![0];
    const key = text.match(/-----BEGIN (?:RSA )?PRIVATE KEY-----[\s\S]+?-----END (?:RSA )?PRIVATE KEY-----/)![0];
    expect(new crypto.X509Certificate(certificate).fingerprint256).toBe(new crypto.X509Certificate(identity.certificatePem).fingerprint256);
    expect(new crypto.X509Certificate(certificate).checkPrivateKey(crypto.createPrivateKey(key))).toBe(true);
  });

  withTools('keeps every password and the key off command lines and off the disk', async () => {
    fake = installFakeMacSigning();
    const result = await signOnMac(params(makeIpa('demo')));
    const password = fs.readFileSync(path.join(fake.state, 'identity.password'), 'utf8');
    expect(password.length).toBeGreaterThanOrEqual(32);
    const calls = fake.calls();
    const keychainPassword = calls.find(call => call.input?.includes('create-keychain'))!.input!.match(/"-p" "([^"]+)"/)![1];
    expect(keychainPassword.length).toBeGreaterThanOrEqual(32);
    const commandLines = JSON.stringify(calls.map(call => call.args));
    expect(commandLines).not.toContain(password);
    expect(commandLines).not.toContain(keychainPassword);
    expect(fs.readdirSync(result.workDir).filter(name => /pem|p12|keychain/.test(name))).toEqual([]);
    await result.cleanup();
  });

  withTools('tries all of it before, without a keychain and without leaving anything', async () => {
    fake = installFakeMacSigning();
    await rehearseSigning(signPreparedOnMac, makeFullIpa(), ['com.old.app.a', 'com.old.app.b'], 'My name');
    const signed = (calls: ReturnType<FakeMacSigning['calls']>) => calls.filter(({ tool, args }) => tool === 'codesign' && args[0] !== '--verify').map(({ args }) => args.at(-1)!.split('/Payload/')[1]);
    const tried = fake.calls();
    expect(tried.map(({ tool }) => tool)).not.toContain('security');
    expect(tried.every(({ args }) => args[0] === '--verify' || args[args.indexOf('-s') + 1] === '-')).toBe(true);
    expect(fs.readdirSync(dir).filter((name) => name.startsWith('sidelink-sign-'))).toEqual([]);

    await (await signOnMac({ ...params(makeFullIpa()), extensionProfiles })).cleanup();
    expect(signed(fake.calls().slice(tried.length))).toEqual(signed(tried));

    fake.flag('fail-codesign-on', 'libOne.dylib');
    await expect(rehearseSigning(signPreparedOnMac, makeFullIpa(), null)).rejects.toThrow('SideLink could not sign libOne.dylib, a part of this app.');
    expect(fs.readdirSync(dir).filter((name) => name.startsWith('sidelink-sign-'))).toEqual([]);
  });

  it.each(signers)('%s: refuses a program or a folder where the profile belongs, before it is overwritten', async (_name, sign) => {
    fake = installFakeMacSigning();
    const place = 'embedded.mobileprovision';
    const app = { 'Info.plist': Buffer.from(buildPlist({ CFBundleIdentifier: 'com.old.app', CFBundleExecutable: place })), Demo: null, [place]: program };
    await expect(sign({ ...params(makeFullIpa(app)), extensionProfiles })).rejects.toThrow('SideLink could not sign this app. It has a program with the name of the profile that belongs there.');
    await expect(sign({ ...params(makeFullIpa({ [`${place}/readme`]: Buffer.from('x') })), extensionProfiles })).rejects.toThrow('SideLink could not sign this app. It has a folder with the name of the profile that belongs there.');
  });

  withTools('puts the keychain list back as soon as signing ends', async () => {
    fake = installFakeMacSigning();
    const before = fake.list();
    const result = await signOnMac(params(makeIpa('demo')));
    expect(fake.list()).toEqual(before);
    await result.cleanup();
    expect(fake.list()).toEqual(before);
  });

  withTools('puts the keychain list back after a failure', async () => {
    fake = installFakeMacSigning();
    fake.flag('fail-codesign');
    const before = fake.list();
    await expect(signOnMac(params(makeIpa('demo')))).rejects.toThrow(/made-up failure/);
    expect(fake.list()).toEqual(before);
    expect(fs.readdirSync(dir).filter(name => name.startsWith('sidelink-sign-'))).toEqual([]);
  });

  withTools('keeps a keychain the person adds while an app is being signed', async () => {
    fake = installFakeMacSigning();
    fake.flag('person-adds', '/Users/someone/Library/Keychains/new.keychain-db');
    const before = fake.list();
    await (await signOnMac(params(makeIpa('demo')))).cleanup();
    expect(fake.list()).toEqual([...before, '/Users/someone/Library/Keychains/new.keychain-db']);
  });

  withTools('never writes the list when it cannot be read', async () => {
    fake = installFakeMacSigning();
    fake.flag('fail-list');
    const before = fake.list();
    await expect(signOnMac(params(makeIpa('demo')))).rejects.toThrow();
    expect(fake.list()).toEqual(before);
  });

  // The program really runs and waits. Only the clock that SideLink goes by is moved.
  describe.skipIf(!onMac)('a program that takes long', () => {
    const sleep = setTimeout;
    afterEach(() => { vi.useRealTimers(); });
    /** Signs, and lets this many minutes pass while the program is at work. */
    async function signWhile(program: string, minutes: number, app: Partial<Parameters<typeof signOnMac>[0]> = {}) {
      fake = installFakeMacSigning();
      fake.flag('work-long', program);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const work = signOnMac({ ...params(makeIpa('demo')), ...app });
      work.catch(() => {});
      while (!fs.existsSync(path.join(fake.state, 'works'))) await new Promise(resolve => sleep(resolve, 10));
      vi.advanceTimersByTime(minutes * 60_000);
      return { work };
    }
    const programs = ['codesign', 'codesign --verify'];

    it.each(programs)('%s: a very large app on a busy Mac gets 25 minutes', async (program) => {
      const { work } = await signWhile(program, 25);
      fs.rmSync(path.join(fake.state, 'work-long'));
      await (await work).cleanup();
    });

    it.each(programs)('%s: one that hangs is ended, and the message says what to do', async (program) => {
      const failure = await (await signWhile(program, 24 * 60)).work.catch((error: unknown) => error);
      expect(failure).toMatchObject({ code: 'SIGNING_TOOK_TOO_LONG' });
      expect(describeError(failure)).toBe('Your Mac was not done with this app after 30 minutes, so SideLink stopped. Quit what keeps your Mac busy, or restart it, and try again.');
      expect(getPublicRefreshFailure(describeError(failure)).code).toBe('refresh_timed_out');
      expect(fs.readdirSync(dir).filter(name => name.startsWith('sidelink-sign-'))).toEqual([]);
    });

    it('names the part of the app it happened with', async () => {
      const { work } = await signWhile('codesign', 24 * 60, { ipaPath: makeFullIpa(), extensionProfiles });
      await expect(work).rejects.toThrow(/^SideLink could not sign Kit\.framework, a part of this app\. Your Mac was not done with this app after 30 minutes, so SideLink stopped\. Quit what/);
    });
  });

  withTools('signs for two phones that start together', async () => {
    fake = installFakeMacSigning(300);
    const before = fake.list();
    const first = signOnMac(params(makeIpa('one')));
    await new Promise(resolve => setTimeout(resolve, 150));
    const second = signOnMac(params(makeIpa('two')));
    for (const result of await Promise.all([first, second])) {
      expect(fs.existsSync(result.signedIpaPath)).toBe(true);
      await result.cleanup();
    }
    expect(fake.list()).toEqual(before);
  });

  withTools('lets the next app sign after one fails', async () => {
    fake = installFakeMacSigning();
    fake.flag('fail-codesign');
    const failed = signOnMac(params(makeIpa('one')));
    await expect(failed).rejects.toThrow();
    fs.rmSync(path.join(fake.state, 'fail-codesign'));
    await (await signOnMac(params(makeIpa('two')))).cleanup();
  });

  withTools('signs what is inside before what holds it', async () => {
    fake = installFakeMacSigning();
    const native = await signOnMac({ ...params(makeFullIpa()), extensionProfiles });
    const signed = fake.calls().filter((call) => call.tool === 'codesign' && call.args[0] === '-f').map((call) => path.basename(call.args.at(-1)!));
    // What is inside comes before what holds it. A framework with only pictures has nothing to sign.
    expect(signed).toEqual(['Kit.framework', 'libOne.dylib', 'libTwo.dylib', 'A.appex', 'B.appex', 'Demo.app']);
    await native.cleanup();
  });

  // Whether Apple takes all this is what scripts/check-mac-signing.ts looks at, on a Mac.
  describe('what an iPhone finds in an app signed without codesign', () => {
    const strings = Buffer.from('"hello" = "Hello";');
    const oldSignature = Buffer.from('the list of files of the old signature');
    const expectSigned = async (file: Buffer, name: string) => {
      for (const { signature } of (await readPrograms(file))!.programs) expect(signature?.size, name).toBeGreaterThan(1000);
    };

    async function signAndUnpack(change: Record<string, Buffer | null> = {}, more: object = {}) {
      const result = await signWithTypeScript({ ...params(makeFullIpa({
        Demo: realProgram(true), 'Frameworks/Kit.framework/Kit': twoProcessors, 'Frameworks/libOne.dylib': realProgram(false),
        PkgInfo: Buffer.from('APPL????'), '.DS_Store': strings, 'en.lproj/Localizable.strings': strings, 'Base.lproj/Main.strings': strings, 'Sounds/Grüße.txt': strings,
        '_CodeSignature/CodeResources': oldSignature, 'PlugIns/A.appex/_CodeSignature/CodeResources': oldSignature, 'Frameworks/Kit.framework/_CodeSignature/CodeResources': oldSignature,
        'Frameworks/Kit.framework/en.lproj/Kit.strings': strings, ...change,
      })), extensionProfiles, ...more });
      const zip = new AdmZip(result.signedIpaPath);
      await result.cleanup();
      return { zip, read: (name: string) => zip.getEntry(`Payload/Demo.app/${name}`)!.getData() };
    }

    it('lists its files with / between the names, by the rules of codesign, and without the old signature', async () => {
      const { read } = await signAndUnpack();
      const list = parsePlistBuffer(read('_CodeSignature/CodeResources')) as Record<string, Record<string, any>>;
      const inside = ['PlugIns/A.appex/A', 'PlugIns/A.appex/Info.plist', 'PlugIns/A.appex/_CodeSignature/CodeResources', 'PlugIns/A.appex/embedded.mobileprovision', 'Frameworks/Kit.framework/Kit', 'Frameworks/Kit.framework/_CodeSignature/CodeResources', 'Frameworks/libOne.dylib'];
      expect(Object.keys(list.files2)).toEqual(expect.arrayContaining([...inside, 'embedded.mobileprovision', 'Sounds/Grüße.txt', 'en.lproj/Localizable.strings', 'Base.lproj/Main.strings', 'Frameworks/Kit.framework/en.lproj/Kit.strings']));
      for (const name of ['Demo', 'Info.plist', 'PkgInfo', '.DS_Store', '_CodeSignature/CodeResources']) expect(list.files2, name).not.toHaveProperty([name]);
      expect(Object.keys(list.files)).toEqual(expect.arrayContaining(['Info.plist', 'PkgInfo']));
      expect(JSON.stringify(Object.keys({ ...list.files, ...list.files2 }))).not.toContain('\\');
      expect(Object.entries(list.files2).filter(([, entry]) => entry.optional).map(([name]) => name).sort()).toEqual(['Frameworks/Kit.framework/en.lproj/Kit.strings', 'en.lproj/Localizable.strings']);
      for (const name of [...inside, 'en.lproj/Localizable.strings']) {
        expect(list.files2[name].hash2, name).toEqual(crypto.createHash('sha256').update(read(name)).digest());
      }
      for (const folder of ['', 'PlugIns/A.appex/', 'Frameworks/Kit.framework/']) expect(read(`${folder}_CodeSignature/CodeResources`).includes(oldSignature), folder).toBe(false);
    });

    it('has programs that may run, in a file that says so as on a Mac', async () => {
      const { zip } = await signAndUnpack();
      const rights = Object.fromEntries(zip.getEntries().map((entry) => [entry.entryName.replace('Payload/Demo.app/', ''), (entry.header.attr >>> 16) & 0o777]));
      for (const name of ['Demo', 'PlugIns/A.appex/A', 'PlugIns/B.appex/B', 'Frameworks/Kit.framework/Kit', 'Frameworks/libOne.dylib', 'PlugIns/A.appex/Frameworks/libTwo.dylib']) expect(rights[name], name).toBe(0o755);
      expect(rights['Info.plist']).toBe(0o644);
      expect(new Set(zip.getEntries().map((entry) => entry.header.made >> 8))).toEqual(new Set([3]));
    });

    it('has a signature in every program, also where there was none and for each processor, and is otherwise the same', async () => {
      const { read } = await signAndUnpack();
      for (const [name, before] of [['Demo', realProgram(true)], ['Frameworks/libOne.dylib', realProgram(false)], ['Frameworks/Kit.framework/Kit', twoProcessors]] as const) {
        const file = read(name);
        const { programs } = (await readPrograms(file))!;
        const old = (await readPrograms(before))!.programs;
        expect(programs.length).toBe(old.length);
        for (const [index, { offset, size, signature, last, head }] of programs.entries()) {
          expect(file.readUInt32BE(offset + signature!.offset), name).toBe(0xfade0cc0);
          expect([signature!.offset + signature!.size, last!.offset + last!.size]).toEqual([size, size]);
          // Where the last segment begins and what it may do stay as they were.
          expect(last!.offset).toBe(16384);
          expect(head.subarray(last!.at + 56, last!.at + 64)).toEqual(before.subarray(old[index].offset + 240, old[index].offset + 248));
          // And so does the code itself.
          expect(file.subarray(offset + 4096, offset + 16384 + 96).equals(before.subarray(old[index].offset + 4096, old[index].offset + 16384 + 96)), name).toBe(true);
        }
      }
    });

    it('says what the app may do in both forms, and names the team of the certificate', async () => {
      const own = certificate('Apple Development: Demo (TEAM)', middle, false, 'OWNTEAM');
      const { read } = await signAndUnpack({}, { certificatePem: own.certificatePem, privateKeyPem: own.privateKeyPem });
      for (const name of ['Demo', 'PlugIns/A.appex/A']) {
        const program = read(name);
        const signature = program.subarray((await readPrograms(program))!.programs[0].signature!.offset);
        const slots = Array.from({ length: signature.readUInt32BE(8) }, (_, index) => [signature.readUInt32BE(12 + index * 8), signature.readUInt32BE(16 + index * 8)]);
        expect(slots.map(([slot]) => slot), name).toEqual([0, 2, 5, 7, 0x10000]);
        const codeDirectory = signature.subarray(slots[0][1]);
        const team = codeDirectory.readUInt32BE(48);
        expect(codeDirectory.toString('latin1', team, codeDirectory.indexOf(0, team))).toBe('OWNTEAM');
      }
    });

    it('also has one where a tool took out an old signature and left the rest of its command', async () => {
      const stripped = realProgram(false);
      realProgram(true).copy(stripped, 256, 256, 272);
      const { read } = await signAndUnpack({ 'Frameworks/libOne.dylib': stripped });
      await expectSigned(read('Frameworks/libOne.dylib'), 'libOne.dylib');
      expect((await readPrograms(read('Frameworks/libOne.dylib')))!.programs[0].head.readUInt32LE(16)).toBe(3);
    });

    it('is not made when a program has no room for a signature, and the message says so', async () => {
      await expect(signAndUnpack({ 'Frameworks/libOne.dylib': realProgram(false, 32 + 152 + 72 + 8) }))
        .rejects.toThrow('SideLink could not sign libOne.dylib, a part of this app. It was never signed, and its program has no room for a signature. An iPhone would not start it.');
    });

    it.each([
      ['has no room', realProgram(false, 32 + 152 + 72 + 8), 'It was never signed, and its program has no room for a signature.'],
      ['is damaged', brokenProgram, ''], ['is missing', null, 'Its program is missing from the app file.'],
    ])('is not made when the program of the app itself %s, and the message says so', async (_what, own, why) => {
      await expect(signAndUnpack({ Demo: own })).rejects.toThrow(`SideLink could not sign this app. ${why}`);
    });

    it('has no watch app in it', async () => {
      const plist = (id: string, name: string) => Buffer.from(buildPlist({ CFBundleIdentifier: id, CFBundleExecutable: name }));
      const { zip, read } = await signAndUnpack({
        'Watch/W.app/Info.plist': plist('com.old.app.w', 'W'), 'Watch/W.app/W': realProgram(false),
        'Watch/W.app/PlugIns/E.appex/Info.plist': plist('com.old.app.w.e', 'E'), 'Watch/W.app/PlugIns/E.appex/E': realProgram(false),
      });
      expect(zip.getEntries().filter(({ entryName }) => entryName.includes('Watch'))).toEqual([]);
      await expectSigned(read('Demo'), 'Demo');
    });

    it('has signed libraries outside the usual folder too, and leaves alone what only looks like one', async () => {
      const java = Buffer.from('cafebabe00000034001d0a0006000f09', 'hex');
      const { read } = await signAndUnpack({ 'Data/empty': Buffer.alloc(0), 'Demo.debug.dylib': realProgram(false), 'PlugIns/A.appex/Tools/loose.dylib': realProgram(false), 'Data/Thing.class': java });
      for (const name of ['Demo.debug.dylib', 'PlugIns/A.appex/Tools/loose.dylib']) await expectSigned(read(name), name);
      expect(read('Data/Thing.class')).toEqual(java);
    });

    it('has a signature in every part, however deep it lies', async () => {
      const plist = (id: string, name: string) => Buffer.from(buildPlist({ CFBundleIdentifier: id, CFBundleExecutable: name }));
      const { read } = await signAndUnpack({
        'Frameworks/Kit.framework/Frameworks/Inner.framework/Info.plist': plist('org.inner', 'Inner'), 'Frameworks/Kit.framework/Frameworks/Inner.framework/Inner': realProgram(false),
        'PrivateFrameworks/Own.framework/Info.plist': plist('org.own', 'Own'), 'PrivateFrameworks/Own.framework/Own': realProgram(true),
        'Plugs/Extra.bundle/Info.plist': plist('org.extra', 'Extra'), 'Plugs/Extra.bundle/Extra': realProgram(false), 'Plugs/Extra.bundle/_CodeSignature/CodeResources': oldSignature,
        'Plugs/Pictures.bundle/Info.plist': Buffer.from(buildPlist({ CFBundleIdentifier: 'org.pictures' })), 'Plugs/Pictures.bundle/Pictures': strings,
      });
      const folders = ['Frameworks/Kit.framework/Frameworks/Inner.framework', 'PrivateFrameworks/Own.framework', 'Plugs/Extra.bundle'];
      for (const folder of folders) {
        await expectSigned(read(`${folder}/${path.basename(folder, path.extname(folder))}`), folder);
        expect(read(`${folder}/_CodeSignature/CodeResources`).includes(oldSignature), folder).toBe(false);
      }
      // The list of the outer part holds the inner one as it is after signing.
      for (const [outer, inner] of [['Frameworks/Kit.framework/', 'Frameworks/Inner.framework/Inner'], ['', 'PrivateFrameworks/Own.framework/Own'], ['', 'Plugs/Extra.bundle/_CodeSignature/CodeResources']]) {
        const list = parsePlistBuffer(read(`${outer}_CodeSignature/CodeResources`)) as Record<string, Record<string, any>>;
        expect(list.files2[inner].hash2, inner).toEqual(crypto.createHash('sha256').update(read(`${outer}${inner}`)).digest());
      }
    });

    it('lists a file by its name in the app, also where Windows needs another one on its disk', async () => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const { read } = await signAndUnpack({ 'key_1:0.deb': strings }).finally(() => vi.restoreAllMocks());
      const list = parsePlistBuffer(read('_CodeSignature/CodeResources')) as Record<string, Record<string, any>>;
      expect(list.files2['key_1:0.deb'].hash2).toEqual(crypto.createHash('sha256').update(read('key_1:0.deb')).digest());
      expect(Object.keys(list.files2).filter((name) => /[\uf000-\uf07f]/.test(name))).toEqual([]);
    });

    it('goes by the name its program has on the disk, and corrects the Info.plist', async () => {
      const { read } = await signAndUnpack({ Demo: null, DEMO: realProgram(true) });
      await expectSigned(read('DEMO'), 'DEMO');
      const list = parsePlistBuffer(read('_CodeSignature/CodeResources')) as Record<string, Record<string, any>>;
      expect(list.files2).not.toHaveProperty('DEMO');
      expect(parsePlistBuffer(read('Info.plist'))).toMatchObject({ CFBundleExecutable: 'DEMO' });
    });

    it('is a zip archive with a folder for each folder, and with names in every language', async () => {
      const { zip } = await signAndUnpack({ 'Sounds/Grüße, 你好.txt': strings });
      const names = zip.getEntries().map((entry) => entry.entryName);
      expect(names).toEqual(expect.arrayContaining(['Payload/', 'Payload/Demo.app/', 'Payload/Demo.app/Sounds/', 'Payload/Demo.app/Sounds/Grüße, 你好.txt']));
      expect(new Set(names).size).toBe(names.length);
    });

    it('has the profile of each extension', async () => {
      const { read } = await signAndUnpack();
      expect(read('PlugIns/B.appex/embedded.mobileprovision')).toEqual(extensionProfiles[1].profileData);
    });
  });

  withTools.each(['A.appex', 'B.appex', 'Kit.framework', 'libOne.dylib', 'libTwo.dylib'])('stops and names %s when codesign refuses it', async (part) => {
    fake = installFakeMacSigning();
    fake.flag('fail-codesign-on', part);
    const work = signOnMac({ ...params(makeFullIpa()), extensionProfiles });
    await expect(work).rejects.toMatchObject({ code: 'PART_NOT_SIGNED', message: expect.stringMatching(new RegExp(`${part.replace('.', '\\.')}.*made-up failure`, 's')) });
    expect(fake.calls().some((call) => call.args.at(-1)!.endsWith('Demo.app'))).toBe(false);
  });

  withTools('signs libraries outside the usual folder too, before what holds them', async () => {
    fake = installFakeMacSigning();
    const library = Buffer.from(program); library.writeUInt32LE(6, 12);
    const result = await signOnMac({ ...params(makeFullIpa({ 'Demo.debug.dylib': library, 'PlugIns/A.appex/Tools/loose.dylib': library })), extensionProfiles });
    const signed = fake.calls().filter((call) => call.tool === 'codesign' && call.args[0] === '-f').map((call) => path.basename(call.args.at(-1)!));
    expect(signed).toEqual(['Demo.debug.dylib', 'Kit.framework', 'libOne.dylib', 'libTwo.dylib', 'loose.dylib', 'A.appex', 'B.appex', 'Demo.app']);
    await result.cleanup();
  });

  it.each([['PlugIns/A.appex/A', 'A.appex'], ['Frameworks/Kit.framework/Kit', 'Kit.framework'], ['Frameworks/libOne.dylib', 'libOne.dylib'], ['PlugIns/A.appex/Frameworks/libTwo.dylib', 'libTwo.dylib']])('stops and names the part when %s is broken, without codesign', async (file, part) => {
    await expect(signWithTypeScript({ ...params(makeFullIpa({ [file]: brokenProgram })), extensionProfiles }))
      .rejects.toMatchObject({ code: 'PART_NOT_SIGNED', message: expect.stringContaining(part) });
  });

  describe('a part that is no program', () => {
    const garbage = Buffer.from('bad');
    const named = (plist: string) => ({ 'Frameworks/Kit.framework/Info.plist': Buffer.from(buildPlist({ CFBundleIdentifier: 'org.kit', CFBundleExecutable: plist })) });

    it.each(signers.flatMap(([how, sign]) => [
      ['Frameworks/libOne.dylib', 'libOne.dylib', {}], ['PlugIns/A.appex/Frameworks/libTwo.dylib', 'libTwo.dylib', {}],
      ['Frameworks/Kit.framework/Kit', 'Kit.framework', {}], ['Frameworks/Kit.framework/Actual', 'Kit.framework', named('Actual')], ['PlugIns/A.appex/A', 'A.appex', {}],
    ].map(([file, part, more]) => [how, file, part, more, sign] as const)))('stops %s, when it is %s, and is named', async (_how, file, part, more, sign) => {
      if (sign === signOnMac) fake = installFakeMacSigning();
      await expect(sign({ ...params(makeFullIpa({ ...more as object, [file as string]: garbage })), extensionProfiles }))
        .rejects.toMatchObject({ code: 'PART_NOT_SIGNED', message: expect.stringContaining(`${part}, a part of this app`) });
    });

    it.each(signers)('signs a framework whose program has another name, %s', async (_how, sign) => {
      if (sign === signOnMac) fake = installFakeMacSigning();
      const result = await sign({ ...params(makeFullIpa({ ...named('Actual'), 'Frameworks/Kit.framework/Kit': null, 'Frameworks/Kit.framework/Actual': program })), extensionProfiles });
      const actual = new AdmZip(result.signedIpaPath).getEntry('Payload/Demo.app/Frameworks/Kit.framework/Actual')!.getData();
      if (sign === signOnMac) expect(fake.calls().some(call => call.args[0] === '-f' && call.args.at(-1)!.endsWith('Kit.framework'))).toBe(true);
      else expect(actual.equals(program)).toBe(false);
      await result.cleanup();
    });

    it.each(signers)('is fine when it only holds pictures, a library that is already in the app, or notes, %s', async (_how, sign) => {
      if (sign === signOnMac) fake = installFakeMacSigning();
      const result = await sign({ ...params(makeFullIpa({
        'Frameworks/Static.framework/Info.plist': Buffer.from(buildPlist({ CFBundleExecutable: 'Static' })), 'Frameworks/Static.framework/Static': Buffer.from('!<arch>\n and more'),
        'Frameworks/notes.txt': garbage,
      })), extensionProfiles });
      await result.cleanup();
    });
  });

  it.each(signers.flatMap(([how, sign]) => [
    ['Demo.debug.dylib', 'Demo.debug.dylib'], ['Tools/helper', 'helper'], ['PrivateFrameworks/Own.framework/Own', 'Own.framework'],
    ['Frameworks/Kit.framework/Frameworks/Inner.framework/Inner', 'Inner.framework'], ['Data/notes.dylib', 'notes.dylib'],
  ].map(([file, part]) => [how, file, part, sign] as const)))('stops and names the part when %s finds a damaged %s, outside the usual folder', async (_how, file, part, sign) => {
    if (sign === signOnMac) fake = installFakeMacSigning();
    await expect(sign({ ...params(makeFullIpa({ [file]: brokenProgram })), extensionProfiles }))
      .rejects.toMatchObject({ code: 'PART_NOT_SIGNED', message: `SideLink could not sign ${part}, a part of this app. Its program is damaged. Download the app file again.` });
  });

  it.each(signers)('signs the same parts in the same order, %s', async (_how, sign) => {
    if (sign === signOnMac) fake = installFakeMacSigning();
    const library = Buffer.from(program); library.writeUInt32LE(6, 12);
    const plist = (id: string, name: string) => Buffer.from(buildPlist({ CFBundleIdentifier: id, CFBundleExecutable: name }));
    const steps: string[] = [];
    const result = await sign({ ...params(makeFullIpa({
      'Demo.debug.dylib': library, 'Extra.bundle/Info.plist': plist('org.extra', 'Extra'), 'Extra.bundle/Extra': library,
      'Frameworks/Kit.framework/Frameworks/Inner.framework/Inner': library, 'PrivateFrameworks/Own.framework/Own': library,
      'Watch/W.app/Info.plist': plist('com.old.app.w', 'W'), 'Watch/W.app/W': program, 'com.apple.WatchPlaceholder/P.app/Info.plist': plist('com.old.app.p', 'P'),
    })), extensionProfiles }, (entry) => { steps.push(entry.stdout); }, 'job');
    const expected = ['Demo.debug.dylib', 'Extra.bundle', 'Inner.framework', 'Kit.framework', 'libOne.dylib', 'libTwo.dylib', 'A.appex', 'B.appex', 'Own.framework', 'Demo.app'];
    if (sign === signOnMac) {
      expect(fake.calls().filter((call) => call.tool === 'codesign' && call.args[0] === '-f').map((call) => path.basename(call.args.at(-1)!))).toEqual(expected);
    } else {
      expect(steps).toContain(`Signed inside the app: ${expected.slice(0, -1).join(', ')}`);
    }
    await result.cleanup();
  });

  it.each(signers)('asks for a profile for an extension in any folder, and leaves every one out when they were not chosen, %s', async (_how, sign) => {
    if (sign === signOnMac) fake = installFakeMacSigning();
    const newer = { 'Extensions/N.appex/Info.plist': Buffer.from(buildPlist({ CFBundleIdentifier: 'com.old.app.n', CFBundleExecutable: 'N' })), 'Extensions/N.appex/N': program };
    await expect(sign({ ...params(makeFullIpa(newer)), extensionProfiles })).rejects.toThrow('SideLink could not sign N.appex, a part of this app. There is no profile for its identifier com.old.app.n. Install the app without extensions.');
    const result = await sign({ ...params(makeFullIpa(newer)), includeExtensions: false });
    expect(new AdmZip(result.signedIpaPath).getEntries().map((entry) => entry.entryName).filter((name) => name.includes('.appex'))).toEqual([]);
    await result.cleanup();
  });

  it.each(signers)('stops when an extension has no profile of its own, or no program, %s', async (_how, sign) => {
    if (sign === signOnMac) fake = installFakeMacSigning();
    await expect(sign({ ...params(makeFullIpa()), extensionProfiles: extensionProfiles.slice(0, 1) })).rejects.toThrow(/B\.appex.*com\.new\.app\.b/);
    await expect(sign({ ...params(makeFullIpa({ 'PlugIns/A.appex/A': null })), extensionProfiles })).rejects.toThrow(/A\.appex.*program is missing/);
  });

  withTools('leaves the extensions out when they were not chosen', async () => {
    fake = installFakeMacSigning();
    const result = await signOnMac({ ...params(makeFullIpa()), includeExtensions: false });
    expect(fake.calls().some((call) => /appex/.test(call.args.at(-1)!))).toBe(false);
    await result.cleanup();
  });

  describe('the certificate in the middle', () => {
    it('is the one Apple publishes', () => {
      const apple = new crypto.X509Certificate(APPLE_G3_PEM);
      expect(apple.fingerprint256.replace(/:/g, '')).toBe('DCF21878C77F4198E4B4614F03D696D89C66C66008D4244E1B99161AAC91601F');
      expect(apple.issuer).toContain('CN=Apple Root CA');
      // Time for a new one: https://www.apple.com/certificateauthority/
      expect(Date.parse(apple.validTo)).toBeGreaterThan(Date.now());
      const root = new crypto.X509Certificate(APPLE_ROOT_PEM);
      expect(root.fingerprint256.replace(/:/g, '')).toBe('B0B1730ECBC7FF4505142C49F1295E6EDA6BCAED7E2C68C5BE91B5A11001F024');
      expect(names(issuersOf(APPLE_G3_PEM, [APPLE_G3_PEM, APPLE_ROOT_PEM]))).toEqual(['Apple Root CA']);
    });

    it('is found by who signed what, and left out when it belongs to someone else', () => {
      expect(names(issuersOf(chained.certificatePem, [stranger.certificatePem, middle.certificatePem]))).toEqual(['Made-up middle']);
      expect(issuersOf(chained.certificatePem, [stranger.certificatePem])).toEqual([]);
      expect(issuersOf(chained.certificatePem)).toEqual([]);
      expect(issuersOf(root.certificatePem, [root.certificatePem])).toEqual([]);
    });

    withTools('goes into the temporary keychain', async () => {
      fake = installFakeMacSigning();
      const result = await signOnMac({ ...params(makeIpa('demo')), certificatePem: chained.certificatePem, privateKeyPem: chained.privateKeyPem, intermediatesPem: [middle.certificatePem] });
      await result.cleanup();
      const p12 = forge.pkcs12.pkcs12FromAsn1(forge.asn1.fromDer(fs.readFileSync(path.join(fake.state, 'identity.p12'), 'binary')), fs.readFileSync(path.join(fake.state, 'identity.password'), 'utf8'));
      const inside = p12.getBags({ bagType: forge.pki.oids.certBag })[forge.pki.oids.certBag]!.map((bag) => bag.cert!.subject.getField('CN').value);
      expect(inside).toEqual(['Apple Development: Demo (TEAM)', 'Made-up middle']);
    });

    withTools('is put back until macOS finds it, because codesign fails before that', async () => {
      fake = installFakeMacSigning();
      fake.flag('missing', '2');
      const result = await signOnMac({ ...params(makeIpa('demo')), certificatePem: chained.certificatePem, privateKeyPem: chained.privateKeyPem, intermediatesPem: [middle.certificatePem] });
      expect(fs.readdirSync(result.workDir).filter((name) => /pem|p12|keychain/.test(name))).toEqual([]);
      await result.cleanup();
      const sha1 = new crypto.X509Certificate(middle.certificatePem).fingerprint.replace(/:/g, '');
      expect(fake.calls().filter((call) => call.args[0] === 'delete-certificate').map((call) => call.args[2])).toEqual([sha1, sha1]);
    });

    it('goes into every signature of the other signer', async () => {
      const result = await signWithTypeScript({ ...params(makeFullIpa()), extensionProfiles, certificatePem: chained.certificatePem, privateKeyPem: chained.privateKeyPem, intermediatesPem: [middle.certificatePem] });
      const zip = new AdmZip(result.signedIpaPath);
      const inner = Buffer.from(forge.asn1.toDer(forge.pki.certificateToAsn1(middle.cert)).getBytes(), 'binary');
      for (const name of ['Demo', 'Frameworks/Kit.framework/Kit', 'Frameworks/libOne.dylib', 'PlugIns/A.appex/A', 'PlugIns/B.appex/B']) {
        expect(zip.getEntry(`Payload/Demo.app/${name}`)!.getData().includes(inner), name).toBe(true);
      }
      await result.cleanup();
    });
  });

  withTools('removes only folders SideLink made, in the temporary folder', async () => {
    fake = installFakeMacSigning();
    const gone = spawnSync(process.execPath, ['-e', '']).pid;
    const elsewhere = fs.mkdtempSync(path.join(os.homedir(), 'elsewhere-'));
    const keep = ['sidelink-sign-notes', 'sidelink-sign-', `sidelink-sign-${gone}-abcdefg`, `sidelink-sign-${gone}`, 'sidelink-sign-12-ab-cdef'].map((name) => path.join(dir, name));
    const ours = [`sidelink-sign-${gone}-abcdef`, `sidelink-sign-${crypto.randomUUID()}`, 'sidelink-sign-Ab3dEf'].map((name) => path.join(dir, name));
    const outside = path.join(elsewhere, `sidelink-sign-${gone}-uvwxyz`);
    for (const folder of [...keep, ...ours, outside]) {
      fs.mkdirSync(folder);
      fs.writeFileSync(path.join(folder, 'work.txt'), 'someone needs this');
    }
    const asFile = path.join(dir, 'sidelink-sign-abcdef');
    fs.writeFileSync(asFile, 'a file, not a folder');
    fake.setList([...fake.list(), path.join(outside, 'signing.keychain-db'), path.join(ours[0], 'signing.keychain-db')]);
    const list = fake.list();
    expect(await removeSigningLeftovers('darwin')).toBe(3);
    for (const folder of [...keep, outside]) expect(fs.readFileSync(path.join(folder, 'work.txt'), 'utf8'), folder).toBe('someone needs this');
    expect(fs.existsSync(asFile)).toBe(true);
    for (const folder of ours) expect(fs.existsSync(folder)).toBe(false);
    expect(fake.list()).toEqual(list.slice(0, -1));
    fs.rmSync(elsewhere, { recursive: true, force: true });
  });

  withTools('removes what a crashed run left, and leaves a running one alone', async () => {
    fake = installFakeMacSigning();
    const gone = spawnSync(process.execPath, ['-e', '']).pid;
    const crashed = path.join(dir, `sidelink-sign-${gone}-abcdef`);
    const older = path.join(dir, 'sidelink-sign-Ab3dEf');
    const running = path.join(dir, `sidelink-sign-${process.ppid}-abcdef`);
    for (const folder of [crashed, older, running]) {
      fs.mkdirSync(folder);
      fs.writeFileSync(path.join(folder, 'signing.keychain-db'), '');
    }
    const own = fake.list();
    fake.setList([path.join(crashed, 'signing.keychain-db'), ...own, path.join(running, 'signing.keychain-db'), path.join(older, 'signing.keychain-db')]);
    await removeSigningLeftovers('darwin');
    expect(fake.list()).toEqual([...own, path.join(running, 'signing.keychain-db')]);
    expect(fs.existsSync(crashed)).toBe(false);
    expect(fs.existsSync(older)).toBe(false);
    expect(fs.existsSync(running)).toBe(true);
  });

  const hostile = ['../../../victim', '..\\..\\victim', '/tmp/victim', 'C:victim', '..', 'a/b'];

  it.each(hostile)('refuses a program named %j', async name => {
    if (onMac) fake = installFakeMacSigning();
    const app = makeIpa('app', { CFBundleExecutable: name });
    const extension = makeIpa('extension', {}, { CFBundleExecutable: name });
    for (const file of [app, extension]) {
      for (const [how, sign] of signers) await expect(sign(params(file)), how).rejects.toThrow(/program name/i);
    }
  });
});
