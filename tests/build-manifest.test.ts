import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(path.join(process.cwd(), 'tests', 'build-manifest.test.ts'));
const AdmZip = require('adm-zip') as typeof import('adm-zip');
const asar = require('@electron/asar') as typeof import('@electron/asar');
const {
  HELPER_SOURCE_INPUTS,
  SOURCE_INPUTS,
  canonicalizeSignedExecutable,
  computeBuildSourceHash,
  computeCompiledOutputHash,
  computeHelperSourceHash,
  computePackageResourceHash,
  computePackagedRuntimeDependencyHash,
  expectedPackagedDependencyContent,
  expectedPackagedPackageJson,
  hashNamedContents,
  hashOptionalTrees,
  verifyPackagedApplicationContents,
  writeBuildManifest,
} = require('../scripts/write-build-manifest.cjs') as {
  HELPER_SOURCE_INPUTS: string[];
  SOURCE_INPUTS: string[];
  canonicalizeSignedExecutable: (content: Buffer) => Buffer;
  computeBuildSourceHash: (rootDir: string) => string;
  computeCompiledOutputHash: (rootDir: string) => string;
  computeHelperSourceHash: (rootDir: string) => string;
  computePackageResourceHash: (rootDir: string, options: { platform: string; arch: string }) => string;
  computePackagedRuntimeDependencyHash: (rootDir: string, asarPath: string) => string;
  expectedPackagedDependencyContent: (entryName: string, content: Buffer) => Buffer;
  expectedPackagedPackageJson: (rootDir: string) => Record<string, unknown>;
  hashNamedContents: (entries: Array<{ name: string; content: Buffer }>) => string;
  hashOptionalTrees: (trees: Array<{
    absolutePath: string;
    prefix: string;
    include?: (entryName: string) => boolean;
  }>, options?: { platform?: string }) => string;
  verifyPackagedApplicationContents: (rootDir: string, asarPath: string) => boolean;
  writeBuildManifest: (
    rootDir: string,
    options: { expectedSourceHash?: string; platform?: string; arch?: string },
  ) => unknown;
};
const {
  renderUpdateConfig,
  resolvePackagedExecutablePath,
  writeUpdateConfig,
} = require('../scripts/afterPack.cjs') as {
  renderUpdateConfig: (buildConfig: Record<string, unknown>) => string | null;
  resolvePackagedExecutablePath: (context: {
    appOutDir: string;
    electronPlatformName: string;
    packager: {
      appInfo: { productFilename: string };
      executableName?: string;
    };
  }) => string;
  writeUpdateConfig: (resourcesDir: string, buildConfig: Record<string, unknown>) => string | null;
};
const {
  readHelperBundleMetadata,
  verifyHelperProvenance,
  writeHelperProvenance,
} = require('../scripts/write-helper-provenance.cjs') as {
  readHelperBundleMetadata: (ipaPath: string) => {
    bundleIdentifier: string;
    marketingVersion: string;
    buildVersion: string;
  };
  verifyHelperProvenance: (
    rootDir: string,
    ipaPath: string,
    provenance?: unknown,
    expectedSourceHash?: string,
    expectedSigning?: string,
  ) => boolean;
  writeHelperProvenance: (
    rootDir: string,
    ipaPath: string,
    signing: string,
    expectedSourceHash?: string,
  ) => unknown;
};
const {
  assertHelperReleaseAdvanced,
  finalizeHelperReleaseCandidate,
  parseHelperProjectVersions,
  promoteHelperReleasePair,
  readExistingHelperRelease,
  resolveHelperReleaseFloor,
} = require('../scripts/build-helper-artifact.cjs') as {
  assertHelperReleaseAdvanced: (
    previous: {
      artifactHash: string;
      sourceHash: string;
      marketingVersion: string;
      buildVersion: string;
    } | null,
    next: {
      artifactHash: string;
      sourceHash: string;
      marketingVersion: string;
      buildVersion: string;
    },
  ) => void;
  finalizeHelperReleaseCandidate: (
    rootDir: string,
    outputIpaPath: string,
    candidateIpaPath: string,
    sourceHash: string,
    previousRelease: {
      artifactHash: string;
      sourceHash: string;
      bundleIdentifier: string;
      marketingVersion: string;
      buildVersion: string;
    } | null,
    releaseFloor?: {
      artifactHash: string;
      sourceHash: string;
      bundleIdentifier: string;
      marketingVersion: string;
      buildVersion: string;
    } | null,
  ) => unknown;
  parseHelperProjectVersions: (projectContents: string) => {
    marketingVersion: string;
    buildVersion: string;
  };
  promoteHelperReleasePair: (
    outputIpaPath: string,
    candidateIpaPath: string,
    validatePromoted: () => void,
  ) => void;
  readExistingHelperRelease: (
    rootDir: string,
    ipaPath: string,
  ) => {
    artifactHash: string;
    sourceHash: string;
    bundleIdentifier: string;
    marketingVersion: string;
    buildVersion: string;
  } | null;
  resolveHelperReleaseFloor: (
    rootDir: string,
    ipaPath: string,
    previousRelease: {
      artifactHash: string;
      sourceHash: string;
      bundleIdentifier: string;
      marketingVersion: string;
      buildVersion: string;
    } | null,
  ) => {
    artifactHash: string;
    sourceHash: string;
    bundleIdentifier: string;
    marketingVersion: string;
    buildVersion: string;
  } | null;
};

const temporaryRoots: string[] = [];

async function makeRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sidelink-build-manifest-'));
  temporaryRoots.push(root);
  return root;
}

async function write(
  root: string,
  relativePath: string,
  content: string | Buffer = relativePath,
): Promise<void> {
  const absolutePath = path.join(root, relativePath);
  await fs.mkdir(path.dirname(absolutePath), { recursive: true });
  await fs.writeFile(absolutePath, content);
}

async function seedCompiledOutputs(root: string): Promise<void> {
  await Promise.all([
    write(root, 'dist/client/index.html'),
    write(root, 'dist/desktop/main.js'),
    write(root, 'dist/server/index.js'),
    write(root, 'dist/shared/index.js'),
  ]);
}

async function seedHelperSources(root: string): Promise<void> {
  for (const input of HELPER_SOURCE_INPUTS) {
    if (input.endsWith('/Sources/App')) {
      await write(root, `${input}/Fixture.swift`, 'struct Fixture {}');
    } else {
      await write(root, input, input);
    }
  }
}

function writeTestIpa(
  ipaPath: string,
  bundleIdentifier: string,
  marker: string,
  marketingVersion = '1.0.0',
  buildVersion = '1',
): void {
  const archive = new AdmZip();
  archive.addFile('Payload/SidelinkHelper.app/Info.plist', Buffer.from(
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
    `<plist version="1.0"><dict>` +
    `<key>CFBundleIdentifier</key><string>${bundleIdentifier}</string>` +
    `<key>CFBundleShortVersionString</key><string>${marketingVersion}</string>` +
    `<key>CFBundleVersion</key><string>${buildVersion}</string>` +
    '</dict></plist>',
  ));
  archive.addFile('Payload/SidelinkHelper.app/marker', Buffer.from(marker));
  archive.writeZip(ipaPath);
}

function makeCodeSigningSuperBlob(signature: string): Buffer {
  const codeDirectoryPayload = Buffer.from(signature);
  const codeDirectory = Buffer.alloc(8 + codeDirectoryPayload.length);
  codeDirectory.writeUInt32BE(0xfade0c02, 0);
  codeDirectory.writeUInt32BE(codeDirectory.length, 4);
  codeDirectoryPayload.copy(codeDirectory, 8);

  const superBlobLength = 20 + codeDirectory.length;
  const result = Buffer.alloc((superBlobLength + 15) & ~15);
  result.writeUInt32BE(0xfade0cc0, 0);
  result.writeUInt32BE(superBlobLength, 4);
  result.writeUInt32BE(1, 8);
  result.writeUInt32BE(0, 12);
  result.writeUInt32BE(20, 16);
  codeDirectory.copy(result, 20);
  return result;
}

function makeSignedMachO(payload: string, signature: string): Buffer {
  const payloadBuffer = Buffer.from(payload);
  const signatureBuffer = makeCodeSigningSuperBlob(signature);
  const headerSize = 32;
  const textSegmentCommandSize = 152;
  const segmentCommandSize = 72;
  const signatureCommandSize = 16;
  const payloadOffset = headerSize + textSegmentCommandSize + segmentCommandSize + signatureCommandSize;
  const signatureOffset = (payloadOffset + payloadBuffer.length + 15) & ~15;
  const result = Buffer.alloc(signatureOffset + signatureBuffer.length);
  result.writeUInt32LE(0xfeedfacf, 0);
  result.writeUInt32LE(3, 16);
  result.writeUInt32LE(textSegmentCommandSize + segmentCommandSize + signatureCommandSize, 20);

  result.writeUInt32LE(0x19, headerSize);
  result.writeUInt32LE(textSegmentCommandSize, headerSize + 4);
  result.write('__TEXT', headerSize + 8, 'ascii');
  result.writeBigUInt64LE(BigInt(signatureOffset), headerSize + 32);
  result.writeBigUInt64LE(0n, headerSize + 40);
  result.writeBigUInt64LE(BigInt(signatureOffset), headerSize + 48);
  result.writeUInt32LE(1, headerSize + 64);
  const sectionOffset = headerSize + 72;
  result.write('__text', sectionOffset, 'ascii');
  result.write('__TEXT', sectionOffset + 16, 'ascii');
  result.writeBigUInt64LE(BigInt(payloadBuffer.length), sectionOffset + 40);
  result.writeUInt32LE(payloadOffset, sectionOffset + 48);

  const linkeditCommandOffset = headerSize + textSegmentCommandSize;
  result.writeUInt32LE(0x19, linkeditCommandOffset);
  result.writeUInt32LE(segmentCommandSize, linkeditCommandOffset + 4);
  result.write('__LINKEDIT', linkeditCommandOffset + 8, 'ascii');
  result.writeBigUInt64LE(BigInt(signatureBuffer.length), linkeditCommandOffset + 32);
  result.writeBigUInt64LE(BigInt(signatureOffset), linkeditCommandOffset + 40);
  result.writeBigUInt64LE(BigInt(signatureBuffer.length), linkeditCommandOffset + 48);

  const signatureCommandOffset = linkeditCommandOffset + segmentCommandSize;
  result.writeUInt32LE(0x1d, signatureCommandOffset);
  result.writeUInt32LE(signatureCommandSize, signatureCommandOffset + 4);
  result.writeUInt32LE(signatureOffset, signatureCommandOffset + 8);
  result.writeUInt32LE(signatureBuffer.length, signatureCommandOffset + 12);
  payloadBuffer.copy(result, payloadOffset);
  signatureBuffer.copy(result, signatureOffset);
  return result;
}

/** A program as a compiler for Intel Macs leaves it: without any signature. */
function makeUnsignedMachO(payload: string): Buffer {
  const result = Buffer.alloc(0x200 + payload.length);
  result.writeUInt32LE(0xfeedfacf, 0);
  result.writeUInt32LE(1, 16);
  result.writeUInt32LE(72, 20);
  result.writeUInt32LE(0x19, 32);
  result.writeUInt32LE(72, 36);
  result.write('__LINKEDIT', 40, 'ascii');
  result.writeBigUInt64LE(0x4000n, 64);
  result.writeBigUInt64LE(0x200n, 72);
  result.writeBigUInt64LE(BigInt(payload.length), 80);
  result.write(payload, 0x200);
  return result;
}

/** What codesign does to it: fill up to 16 bytes, add the signature and one load command. */
function addFirstSignature(content: Buffer, signature: string): Buffer {
  const signatureOffset = (content.length + 15) & ~15;
  const blob = makeCodeSigningSuperBlob(signature);
  const result = Buffer.concat([content, Buffer.alloc(signatureOffset - content.length), blob]);
  result.writeUInt32LE(2, 16);
  result.writeUInt32LE(72 + 16, 20);
  result.writeBigUInt64LE(0x8000n, 64);
  result.writeBigUInt64LE(BigInt(result.length - 0x200), 80);
  result.writeUInt32LE(0x1d, 104);
  result.writeUInt32LE(16, 108);
  result.writeUInt32LE(signatureOffset, 112);
  result.writeUInt32LE(blob.length, 116);
  return result;
}

function machOSignatureOffset(content: Buffer): number {
  const signatureCommandOffset = 32 + 152 + 72;
  return content.readUInt32LE(signatureCommandOffset + 8);
}

function addOverlappingMachOLinkeditCommand(content: Buffer): Buffer {
  const commandInsertionOffset = 32 + content.readUInt32LE(20);
  const result = Buffer.concat([
    content.subarray(0, commandInsertionOffset),
    Buffer.alloc(16),
    content.subarray(commandInsertionOffset),
  ]);
  result.writeUInt32LE(content.readUInt32LE(16) + 1, 16);
  result.writeUInt32LE(content.readUInt32LE(20) + 16, 20);
  result.writeBigUInt64LE(content.readBigUInt64LE(32 + 48) + 16n, 32 + 48);
  result.writeUInt32LE(content.readUInt32LE(32 + 72 + 48) + 16, 32 + 72 + 48);
  result.writeBigUInt64LE(content.readBigUInt64LE(32 + 152 + 40) + 16n, 32 + 152 + 40);
  const signatureCommandOffset = 32 + 152 + 72;
  const shiftedSignatureOffset = content.readUInt32LE(signatureCommandOffset + 8) + 16;
  result.writeUInt32LE(shiftedSignatureOffset, signatureCommandOffset + 8);
  result.writeUInt32LE(0x26, commandInsertionOffset);
  result.writeUInt32LE(16, commandInsertionOffset + 4);
  result.writeUInt32LE(shiftedSignatureOffset, commandInsertionOffset + 8);
  result.writeUInt32LE(1, commandInsertionOffset + 12);
  return result;
}

function makeWinCertificate(payload: string): Buffer {
  const payloadBuffer = Buffer.from(payload);
  const certificateLength = 8 + payloadBuffer.length;
  const result = Buffer.alloc((certificateLength + 7) & ~7);
  result.writeUInt32LE(certificateLength, 0);
  result.writeUInt16LE(0x0200, 4);
  result.writeUInt16LE(0x0002, 6);
  payloadBuffer.copy(result, 8);
  return result;
}

function makePortableExecutable(
  payload: string,
  signature: string | null,
  sectionCount = 1,
): Buffer {
  const peOffset = 0x80;
  const optionalSize = 240;
  const optionalOffset = peOffset + 24;
  const sectionTableOffset = optionalOffset + optionalSize;
  const headersSize = Math.ceil((sectionTableOffset + sectionCount * 40) / 0x200) * 0x200;
  const sectionOffset = headersSize;
  const sectionSize = 0x200;
  const payloadOffset = sectionOffset + 32;
  const baseLength = sectionOffset + sectionSize;
  const signatureBuffer = signature === null ? Buffer.alloc(0) : makeWinCertificate(signature);
  const result = Buffer.alloc(baseLength + signatureBuffer.length);
  result.write('MZ', 0, 'ascii');
  result.writeUInt32LE(peOffset, 0x3c);
  result.write('PE\0\0', peOffset, 'ascii');
  result.writeUInt16LE(sectionCount, peOffset + 6);
  result.writeUInt16LE(optionalSize, peOffset + 20);
  result.writeUInt16LE(0x20b, optionalOffset);
  result.writeUInt32LE(headersSize, optionalOffset + 60);
  result.writeUInt32LE(0xdeadbeef, optionalOffset + 64);
  result.writeUInt32LE(16, optionalOffset + 108);
  result.write('.text', sectionTableOffset, 'ascii');
  result.writeUInt32LE(sectionSize, sectionTableOffset + 8);
  result.writeUInt32LE(0x1000, sectionTableOffset + 12);
  result.writeUInt32LE(sectionSize, sectionTableOffset + 16);
  result.writeUInt32LE(sectionOffset, sectionTableOffset + 20);
  Buffer.from(payload).copy(result, payloadOffset);
  if (signatureBuffer.length > 0) {
    const certificateEntryOffset = optionalOffset + 112 + 32;
    result.writeUInt32LE(baseLength, certificateEntryOffset);
    result.writeUInt32LE(signatureBuffer.length, certificateEntryOffset + 4);
    signatureBuffer.copy(result, baseLength);
  }
  return result;
}

function addInteriorCertificateTable(content: Buffer): Buffer {
  const certificateOffset = 0x220;
  const certificate = makeWinCertificate('forged-certificate');
  const result = Buffer.concat([
    content.subarray(0, certificateOffset),
    certificate,
    content.subarray(certificateOffset),
  ]);
  const certificateEntryOffset = 0x80 + 24 + 112 + 32;
  result.writeUInt32LE(certificateOffset, certificateEntryOffset);
  result.writeUInt32LE(certificate.length, certificateEntryOffset + 4);
  return result;
}

function hashResourceTree(root: string, treeName: string): string {
  return hashOptionalTrees([{
    absolutePath: path.join(root, treeName),
    prefix: treeName,
  }]);
}

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe('desktop build manifest', () => {
  it('uses unambiguous framing for file names and contents', () => {
    const twoFiles = hashNamedContents([
      { name: 'A', content: Buffer.from('X') },
      { name: 'B', content: Buffer.from('Y') },
    ]);
    const mergedFile = hashNamedContents([
      { name: 'A', content: Buffer.from('X\0B\0Y') },
    ]);
    expect(mergedFile).not.toBe(twoFiles);
  });

  it('ignores only platform signing envelopes when comparing native dependency bytes', () => {
    expect(canonicalizeSignedExecutable(makeSignedMachO('native-code', 'signature-a')))
      .toEqual(canonicalizeSignedExecutable(makeSignedMachO('native-code', 'a-longer-signature-b')));
    expect(canonicalizeSignedExecutable(makeSignedMachO('changed-code', 'signature-a')))
      .not.toEqual(canonicalizeSignedExecutable(makeSignedMachO('native-code', 'signature-a')));

    expect(canonicalizeSignedExecutable(makePortableExecutable('native-code', null)))
      .toEqual(canonicalizeSignedExecutable(makePortableExecutable('native-code', 'authenticode')));
    expect(canonicalizeSignedExecutable(makePortableExecutable('changed-code', null)))
      .not.toEqual(canonicalizeSignedExecutable(makePortableExecutable('native-code', 'authenticode')));
  });

  it('compares a Mac program equal before and after its first signature', () => {
    const unsigned = makeUnsignedMachO('native-code');
    const signed = addFirstSignature(unsigned, 'signature');

    expect(canonicalizeSignedExecutable(signed)).toEqual(canonicalizeSignedExecutable(unsigned));
    expect(canonicalizeSignedExecutable(addFirstSignature(makeUnsignedMachO('changed-code'), 'signature')))
      .not.toEqual(canonicalizeSignedExecutable(unsigned));
  });

  it('hashes raw Mach-O bytes when the signature blob is malformed', () => {
    const malformed = makeSignedMachO('native-code', 'signature');
    malformed.writeUInt32BE(0xfeedface, machOSignatureOffset(malformed));

    expect(canonicalizeSignedExecutable(malformed)).toEqual(malformed);
  });

  it('hashes raw Mach-O bytes when a file-backed section overlaps the signature', () => {
    const overlapping = makeSignedMachO('native-code', 'signature');
    const sectionOffset = 32 + 72;
    const payloadOffset = overlapping.readUInt32LE(sectionOffset + 48);
    overlapping.writeBigUInt64LE(
      BigInt(machOSignatureOffset(overlapping) - payloadOffset + 1),
      sectionOffset + 40,
    );

    expect(canonicalizeSignedExecutable(overlapping)).toEqual(overlapping);
  });

  it('hashes raw Mach-O bytes when another link-edit command overlaps the signature', () => {
    const overlapping = addOverlappingMachOLinkeditCommand(
      makeSignedMachO('native-code', 'signature'),
    );

    expect(canonicalizeSignedExecutable(overlapping)).toEqual(overlapping);
  });

  it('hashes raw Mach-O bytes when the signature is outside the link-edit segment', () => {
    const outsideLinkedit = makeSignedMachO('native-code', 'signature');
    const linkeditCommandOffset = 32 + 152;
    outsideLinkedit.writeBigUInt64LE(8n, linkeditCommandOffset + 48);

    expect(canonicalizeSignedExecutable(outsideLinkedit)).toEqual(outsideLinkedit);
  });

  it('hashes raw PE bytes when a forged certificate table overlaps executable data', () => {
    const executable = makePortableExecutable('native-code', null);
    const forged = addInteriorCertificateTable(executable);

    expect(canonicalizeSignedExecutable(forged)).toEqual(forged);
    expect(canonicalizeSignedExecutable(forged))
      .not.toEqual(canonicalizeSignedExecutable(executable));
  });

  it('hashes raw PE bytes for mapped, unaligned, or nonterminal certificate tables', () => {
    const mapped = makePortableExecutable('native-code', 'authenticode');
    mapped.writeUInt32LE(mapped.length - 0x200, 0x80 + 24 + 240 + 16);

    const signed = makePortableExecutable('native-code', 'authenticode');
    const unaligned = Buffer.concat([
      signed.subarray(0, 0x400),
      Buffer.alloc(1),
      signed.subarray(0x400),
    ]);
    unaligned.writeUInt32LE(0x401, 0x80 + 24 + 112 + 32);

    const nonterminal = Buffer.concat([signed, Buffer.alloc(1)]);

    expect(canonicalizeSignedExecutable(mapped)).toEqual(mapped);
    expect(canonicalizeSignedExecutable(unaligned)).toEqual(unaligned);
    expect(canonicalizeSignedExecutable(nonterminal)).toEqual(nonterminal);
  });

  it('hashes raw PE bytes when the certificate table is not a WIN_CERTIFICATE sequence', () => {
    const malformed = makePortableExecutable('native-code', 'authenticode');
    malformed.writeUInt32LE(7, 0x400);

    expect(canonicalizeSignedExecutable(malformed)).toEqual(malformed);
  });

  it('hashes raw PE bytes for non-Authenticode certificate revisions and types', () => {
    const unsupportedRevision = makePortableExecutable('native-code', 'certificate');
    unsupportedRevision.writeUInt16LE(0x0100, 0x404);
    const unsupportedType = makePortableExecutable('native-code', 'certificate');
    unsupportedType.writeUInt16LE(0x0001, 0x406);

    expect(canonicalizeSignedExecutable(unsupportedRevision)).toEqual(unsupportedRevision);
    expect(canonicalizeSignedExecutable(unsupportedType)).toEqual(unsupportedType);
  });

  it('hashes raw PE bytes when the image exceeds the Windows section limit', () => {
    const excessiveSections = makePortableExecutable('native-code', 'authenticode', 97);

    expect(canonicalizeSignedExecutable(excessiveSections)).toEqual(excessiveSections);
  });

  it('verifies every packaged production dependency against the lock inventory and current install', async () => {
    const root = await makeRoot();
    const packageSource = path.join(root, 'package-source');
    const dependencyPackage = Buffer.from(JSON.stringify({
      name: 'fixture',
      version: '1.0.0',
      scripts: { test: 'fixture-test' },
      keywords: ['fixture'],
      bugs: { url: 'https://example.test/issues' },
    }));
    await Promise.all([
      write(root, 'package.json', JSON.stringify({ dependencies: { fixture: '1.0.0' } })),
      write(root, 'package-lock.json', JSON.stringify({
        lockfileVersion: 3,
        packages: {
          '': { dependencies: { fixture: '1.0.0' } },
          'node_modules/fixture': { version: '1.0.0' },
        },
      })),
      write(root, 'node_modules/fixture/package.json', dependencyPackage.toString()),
      write(root, 'node_modules/fixture/index.js', 'module.exports = 1;'),
      write(
        packageSource,
        'node_modules/fixture/package.json',
        expectedPackagedDependencyContent('node_modules/fixture/package.json', dependencyPackage).toString(),
      ),
      write(packageSource, 'node_modules/fixture/index.js', 'module.exports = 1;'),
    ]);
    const asarPath = path.join(root, 'app.asar');
    await asar.createPackage(packageSource, asarPath);

    expect(computePackagedRuntimeDependencyHash(root, asarPath)).toMatch(/^[a-f0-9]{64}$/);

    const incompleteSource = path.join(root, 'incomplete-package-source');
    await write(
      incompleteSource,
      'node_modules/fixture/package.json',
      expectedPackagedDependencyContent('node_modules/fixture/package.json', dependencyPackage).toString(),
    );
    const incompleteAsarPath = path.join(root, 'incomplete.asar');
    await asar.createPackage(incompleteSource, incompleteAsarPath);
    expect(() => computePackagedRuntimeDependencyHash(root, incompleteAsarPath))
      .toThrow(/file is missing from the packaged app.*index\.js/);

    await write(root, 'node_modules/fixture/index.js', 'module.exports = 2;');
    expect(() => computePackagedRuntimeDependencyHash(root, asarPath))
      .toThrow(/bytes do not match the current install/);
  });

  it('verifies exact dependency identities and bytes after production versions are re-hoisted', async () => {
    const root = await makeRoot();
    const packageSource = path.join(root, 'rehoisted-package-source');
    const modernParent = { name: 'modern-parent', version: '1.0.0', dependencies: { shared: '^4.0.0' } };
    const legacyParent = { name: 'legacy-parent', version: '1.0.0', dependencies: { shared: '^2.0.0' } };
    const sharedFour = { name: 'shared', version: '4.0.0' };
    const sharedTwo = { name: 'shared', version: '2.0.0' };
    await Promise.all([
      write(root, 'package.json', JSON.stringify({
        dependencies: { 'modern-parent': '1.0.0', 'legacy-parent': '1.0.0' },
      })),
      write(root, 'package-lock.json', JSON.stringify({
        lockfileVersion: 3,
        packages: {
          '': { dependencies: { 'modern-parent': '1.0.0', 'legacy-parent': '1.0.0' } },
          'node_modules/modern-parent': { version: '1.0.0', dependencies: { shared: '^4.0.0' } },
          'node_modules/legacy-parent': { version: '1.0.0', dependencies: { shared: '^2.0.0' } },
          'node_modules/shared': { version: '4.0.0' },
          'node_modules/legacy-parent/node_modules/shared': { version: '2.0.0' },
        },
      })),
      write(root, 'node_modules/modern-parent/package.json', JSON.stringify(modernParent)),
      write(root, 'node_modules/modern-parent/index.js', 'modern-parent'),
      write(root, 'node_modules/legacy-parent/package.json', JSON.stringify(legacyParent)),
      write(root, 'node_modules/legacy-parent/index.js', 'legacy-parent'),
      write(root, 'node_modules/shared/package.json', JSON.stringify(sharedFour)),
      write(root, 'node_modules/shared/index.js', 'shared-four'),
      write(root, 'node_modules/legacy-parent/node_modules/shared/package.json', JSON.stringify(sharedTwo)),
      write(root, 'node_modules/legacy-parent/node_modules/shared/index.js', 'shared-two'),
      write(packageSource, 'node_modules/modern-parent/package.json', JSON.stringify(modernParent)),
      write(packageSource, 'node_modules/modern-parent/index.js', 'modern-parent'),
      write(packageSource, 'node_modules/legacy-parent/package.json', JSON.stringify(legacyParent)),
      write(packageSource, 'node_modules/legacy-parent/index.js', 'legacy-parent'),
      write(packageSource, 'node_modules/shared/package.json', JSON.stringify(sharedTwo)),
      write(packageSource, 'node_modules/shared/index.js', 'shared-two'),
      write(packageSource, 'node_modules/modern-parent/node_modules/shared/package.json', JSON.stringify(sharedFour)),
      write(packageSource, 'node_modules/modern-parent/node_modules/shared/index.js', 'shared-four'),
    ]);
    const asarPath = path.join(root, 'rehoisted.asar');
    await asar.createPackage(packageSource, asarPath);

    expect(computePackagedRuntimeDependencyHash(root, asarPath)).toMatch(/^[a-f0-9]{64}$/);
  });

  it('allows only the expected runtime metadata and application files in app.asar', async () => {
    const root = await makeRoot();
    const packageJson = {
      name: 'sidelink-fixture',
      version: '1.0.0',
      private: true,
      packageManager: 'npm@11.17.0',
      main: 'dist/desktop/main.js',
      keywords: ['fixture'],
      scripts: { start: 'node dist/desktop/main.js' },
      dependencies: {},
      devDependencies: { fixture: '1.0.0' },
      build: { files: ['dist/**/*'] },
    };
    await write(root, 'package.json', JSON.stringify(packageJson));

    const validSource = path.join(root, 'valid-package-source');
    await Promise.all([
      write(validSource, 'package.json', JSON.stringify({
        ...expectedPackagedPackageJson(root),
        packageManager: packageJson.packageManager,
      })),
      write(validSource, 'dist/build-manifest.json', '{}'),
      write(validSource, 'dist/desktop/main.js', 'main'),
    ]);
    const validAsarPath = path.join(root, 'valid.asar');
    await asar.createPackage(validSource, validAsarPath);
    expect(verifyPackagedApplicationContents(root, validAsarPath)).toBe(true);

    const unexpectedSource = path.join(root, 'unexpected-package-source');
    await fs.cp(validSource, unexpectedSource, { recursive: true });
    await write(unexpectedSource, 'dist/mac-arm64/Electron.app/Contents/MacOS/Electron', 'nested runtime');
    const unexpectedAsarPath = path.join(root, 'unexpected.asar');
    await asar.createPackage(unexpectedSource, unexpectedAsarPath);
    expect(() => verifyPackagedApplicationContents(root, unexpectedAsarPath))
      .toThrow(/Unexpected packaged application file.*dist\/mac-arm64/);

    await write(validSource, 'package.json', JSON.stringify({
      ...expectedPackagedPackageJson(root),
      main: 'dist/unverified-main.js',
    }));
    const tamperedAsarPath = path.join(root, 'tampered.asar');
    await asar.createPackage(validSource, tamperedAsarPath);
    expect(() => verifyPackagedApplicationContents(root, tamperedAsarPath))
      .toThrow(/package\.json does not match/);
  });

  it('writes deterministic updater settings even when a stale file already exists', async () => {
    const root = await makeRoot();
    const buildConfig = {
      appId: 'com.gabriel.sidelink',
      publish: { provider: 'github', owner: 'gabrielvuksani', repo: 'sidelink' },
    };
    const updatePath = path.join(root, 'SideLink.app', 'Contents', 'Resources', 'app-update.yml');
    const resourcesPath = path.join(root, 'SideLink.app', 'Contents', 'Resources');
    await write(root, 'SideLink.app/Contents/Resources/app-update.yml', 'provider: attacker\n');
    writeUpdateConfig(resourcesPath, buildConfig);

    expect(await fs.readFile(updatePath, 'utf8')).toBe(
      'provider: github\nowner: gabrielvuksani\nrepo: sidelink\nupdaterCacheDirName: com.gabriel.sidelink-updater\n',
    );
    expect(await fs.readFile(updatePath, 'utf8')).toBe(renderUpdateConfig(buildConfig));
  });

  it('resolves the executable that each Electron packager will sign and launch', () => {
    const baseContext = {
      appOutDir: path.join('/tmp', 'package-output'),
      packager: {
        appInfo: { productFilename: 'SideLink' },
        executableName: 'sidelink',
      },
    };
    expect(resolvePackagedExecutablePath({
      ...baseContext,
      electronPlatformName: 'darwin',
    })).toBe(path.join(
      baseContext.appOutDir,
      'SideLink.app',
      'Contents',
      'MacOS',
      'SideLink',
    ));
    expect(resolvePackagedExecutablePath({
      ...baseContext,
      electronPlatformName: 'win32',
    })).toBe(path.join(baseContext.appOutDir, 'sidelink.exe'));
    expect(resolvePackagedExecutablePath({
      ...baseContext,
      electronPlatformName: 'linux',
    })).toBe(path.join(baseContext.appOutDir, 'sidelink'));
  });

  it('binds all build-owned outputs and ignores electron-builder output directories', async () => {
    const root = await makeRoot();
    await seedCompiledOutputs(root);
    const initialHash = computeCompiledOutputHash(root);

    await write(root, 'dist/mac-arm64/SideLink.app/Contents/Resources/app.asar', 'packaged-output');
    expect(computeCompiledOutputHash(root)).toBe(initialHash);

    await write(root, 'dist/client/index.html', 'externally-served-client');
    expect(computeCompiledOutputHash(root)).not.toBe(initialHash);

    await write(root, 'dist/server/index.js', 'changed-server-output');
    expect(computeCompiledOutputHash(root)).not.toBe(initialHash);
  });

  it('binds every runtime extra-resource tree, including the externally served client', async () => {
    const root = await makeRoot();
    const packagedResources = path.join(root, 'packaged-resources');
    await Promise.all([
      write(root, 'python-bundle/dist/darwin-arm64/helper', 'python'),
      write(root, 'python-bundle/dist/darwin-arm64/native.so', makeSignedMachO('native-code', 'adhoc-signature')),
      write(root, 'resources/helper/SideLink.ipa', 'helper'),
      write(root, 'build/icons/icon.icns', 'icon'),
      write(root, 'dist/client/index.html', 'client'),
      write(root, 'scripts/runtime.py', 'script'),
      write(root, 'scripts/not-packaged.cjs', 'ignored'),
      write(packagedResources, 'python/helper', 'python'),
      write(packagedResources, 'python/native.so', makeSignedMachO('native-code', 'developer-signature')),
      write(
        packagedResources,
        'python/_CodeSignature/CodeResources',
        '<?xml version="1.0"?><plist version="1.0"><dict>' +
          '<key>files</key><dict/><key>rules</key><dict/>' +
          '</dict></plist>',
      ),
      write(packagedResources, 'helper/SideLink.ipa', 'helper'),
      write(packagedResources, 'icons/icon.icns', 'icon'),
      write(packagedResources, 'client/index.html', 'client'),
      write(packagedResources, 'scripts/runtime.py', 'script'),
    ]);
    await Promise.all([
      fs.symlink('helper', path.join(root, 'python-bundle/dist/darwin-arm64/helper-link')),
      fs.symlink('helper', path.join(packagedResources, 'python/helper-link')),
    ]);

    const workspaceHash = computePackageResourceHash(root, { platform: 'darwin', arch: 'arm64' });
    const packagedTrees = ['python', 'helper', 'icons', 'client', 'scripts'].map((prefix) => ({
      absolutePath: path.join(packagedResources, prefix),
      prefix,
    }));
    const packagedHash = hashOptionalTrees(packagedTrees, { platform: 'darwin' });
    expect(packagedHash).toBe(workspaceHash);

    await write(packagedResources, 'python/native.so', makeSignedMachO('changed-native-code', 'developer-signature'));
    expect(hashOptionalTrees(packagedTrees, { platform: 'darwin' })).not.toBe(workspaceHash);
    await write(packagedResources, 'python/native.so', makeSignedMachO('native-code', 'developer-signature'));

    await write(packagedResources, 'client/index.html', 'stale-client');
    expect(hashOptionalTrees(packagedTrees, { platform: 'darwin' })).not.toBe(workspaceHash);
  });

  it('binds resource node type instead of following symlink bytes', async () => {
    const root = await makeRoot();
    await Promise.all([
      write(root, 'resources-type/target', 'target'),
      write(root, 'resources-type/entry', 'target'),
    ]);
    await fs.chmod(path.join(root, 'resources-type/entry'), 0o777);
    const regularFileHash = hashResourceTree(root, 'resources-type');

    await fs.rm(path.join(root, 'resources-type/entry'));
    await fs.symlink('target', path.join(root, 'resources-type/entry'));

    expect(hashResourceTree(root, 'resources-type')).not.toBe(regularFileHash);
  });

  it('binds a resource symlink lexical target even when target bytes match', async () => {
    const root = await makeRoot();
    await Promise.all([
      write(root, 'resources-target/target-a', 'same-bytes'),
      write(root, 'resources-target/target-b', 'same-bytes'),
    ]);
    const linkPath = path.join(root, 'resources-target/entry');
    await fs.symlink('target-a', linkPath);
    const firstTargetHash = hashResourceTree(root, 'resources-target');

    await fs.rm(linkPath);
    await fs.symlink('target-b', linkPath);

    expect(hashResourceTree(root, 'resources-target')).not.toBe(firstTargetHash);
  });

  it('binds resource permission mode', async () => {
    const root = await makeRoot();
    const resourcePath = path.join(root, 'resources-mode/tool');
    await write(root, 'resources-mode/tool', 'same-bytes');
    await fs.chmod(resourcePath, 0o600);
    const writableHash = hashResourceTree(root, 'resources-mode');

    await fs.chmod(resourcePath, 0o400);
    const readOnlyHash = hashResourceTree(root, 'resources-mode');
    await fs.chmod(resourcePath, 0o600);

    expect(readOnlyHash).not.toBe(writableHash);
  });

  it('rejects resource symlinks that escape, break, or form a cycle', async () => {
    const root = await makeRoot();
    await Promise.all([
      write(root, 'outside', 'outside'),
      write(root, 'resources-escape/inside', 'inside'),
      write(root, 'resources-broken/inside', 'inside'),
      write(root, 'resources-cycle/inside', 'inside'),
    ]);
    await Promise.all([
      fs.symlink('../outside', path.join(root, 'resources-escape/link')),
      fs.symlink('missing', path.join(root, 'resources-broken/link')),
      fs.symlink('link-b', path.join(root, 'resources-cycle/link-a')),
      fs.symlink('link-a', path.join(root, 'resources-cycle/link-b')),
    ]);

    expect(() => hashResourceTree(root, 'resources-escape')).toThrow(/escapes the resource tree/i);
    expect(() => hashResourceTree(root, 'resources-broken')).toThrow(/broken resource symlink/i);
    expect(() => hashResourceTree(root, 'resources-cycle')).toThrow(/cyclic resource symlink/i);
  });

  it('rejects absolute resource symlink targets', async () => {
    const root = await makeRoot();
    const targetPath = path.join(root, 'resources-absolute/target');
    await write(root, 'resources-absolute/target', 'target');
    await fs.symlink(targetPath, path.join(root, 'resources-absolute/link'));

    expect(() => hashResourceTree(root, 'resources-absolute'))
      .toThrow(/must use a relative target/i);
  });

  it('rejects a source change made after the build snapshot', async () => {
    const root = await makeRoot();
    for (const input of SOURCE_INPUTS) {
      if (input === 'package.json') {
        await write(root, input, JSON.stringify({ dependencies: {} }));
      } else if (input === 'package-lock.json') {
        await write(root, input, JSON.stringify({ lockfileVersion: 3, packages: { '': {} } }));
      } else if (input === 'src' || input === 'build/icons') {
        await write(root, `${input}/fixture`, input);
      } else {
        await write(root, input, input);
      }
    }
    await seedCompiledOutputs(root);
    await write(root, 'python-bundle/dist/darwin-arm64/helper', 'python');
    await write(root, 'resources/helper/SideLink.ipa', 'helper');

    const sourceHash = computeBuildSourceHash(root);
    await write(root, 'src/changed-after-snapshot.ts', 'changed');

    expect(() => writeBuildManifest(root, {
      platform: 'darwin',
      arch: 'arm64',
      expectedSourceHash: sourceHash,
    })).toThrow(/Source files changed/);
  });
});

describe('helper artifact provenance', () => {
  it('rejects changed helper sources and bytes under an unchanged update identity', () => {
    const previous = {
      artifactHash: 'artifact-v1',
      sourceHash: 'source-v1',
      marketingVersion: '1.0.0',
      buildVersion: '1',
    };

    expect(() => assertHelperReleaseAdvanced(previous, {
      ...previous,
      artifactHash: 'artifact-v2',
      sourceHash: 'source-v2',
    })).toThrow(/advancing both MARKETING_VERSION and CURRENT_PROJECT_VERSION/);

    expect(() => assertHelperReleaseAdvanced(previous, {
      artifactHash: 'artifact-v2',
      sourceHash: 'source-v2',
      marketingVersion: '1.1.0',
      buildVersion: '2',
    })).not.toThrow();
  });

  it('uses committed versions as the floor for repeated uncommitted helper builds', async () => {
    const root = await makeRoot();
    const ipaPath = path.join(root, 'helper', 'SidelinkHelper.ipa');
    await Promise.all([
      write(
        root,
        'ios-helper/SidelinkHelper/project.yml',
        'settings:\n  CURRENT_PROJECT_VERSION: 1\n  MARKETING_VERSION: 1.0.0\n',
      ),
      write(root, 'helper/SidelinkHelper.ipa', 'committed-ipa'),
      write(root, 'helper/SidelinkHelper.provenance.json', 'committed-receipt'),
    ]);
    const runGit = (args: string[]) => spawnSync('git', args, {
      cwd: root,
      encoding: 'utf8',
    });
    expect(runGit(['init', '-q']).status).toBe(0);
    expect(runGit(['add', '.']).status).toBe(0);
    expect(runGit([
      '-c', 'user.name=SideLink Tests',
      '-c', 'user.email=tests@sidelink.local',
      'commit', '-qm', 'fixture',
    ]).status).toBe(0);

    const previousRelease = {
      artifactHash: 'working-artifact',
      sourceHash: 'working-source',
      bundleIdentifier: 'com.sidelink.ioshelper',
      marketingVersion: '1.1.0',
      buildVersion: '2',
    };
    expect(resolveHelperReleaseFloor(root, ipaPath, previousRelease)).toEqual(previousRelease);

    await Promise.all([
      fs.writeFile(ipaPath, 'working-ipa'),
      fs.writeFile(
        path.join(root, 'helper', 'SidelinkHelper.provenance.json'),
        'working-receipt',
      ),
    ]);
    const releaseFloor = resolveHelperReleaseFloor(root, ipaPath, previousRelease);
    expect(releaseFloor).toEqual({
      ...previousRelease,
      marketingVersion: '1.0.0',
      buildVersion: '1',
    });
    expect(() => assertHelperReleaseAdvanced(releaseFloor, {
      ...previousRelease,
      artifactHash: 'next-artifact',
      sourceHash: 'next-source',
    })).not.toThrow();
    expect(() => assertHelperReleaseAdvanced(releaseFloor, {
      ...previousRelease,
      artifactHash: 'next-artifact',
      sourceHash: 'next-source',
      marketingVersion: '1.0.0',
      buildVersion: '1',
    })).toThrow(/advancing both MARKETING_VERSION and CURRENT_PROJECT_VERSION/);
  });

  it('requires unambiguous numeric helper project versions', () => {
    expect(parseHelperProjectVersions(
      'CURRENT_PROJECT_VERSION: 2\nMARKETING_VERSION: 1.1.0\n',
    )).toEqual({ marketingVersion: '1.1.0', buildVersion: '2' });
    expect(() => parseHelperProjectVersions(
      'CURRENT_PROJECT_VERSION: two\nMARKETING_VERSION: 1.1.0\n',
    )).toThrow(/non-negative dot-separated integers/);
    expect(() => parseHelperProjectVersions(
      'MARKETING_VERSION: 1.0.0\nMARKETING_VERSION: 1.1.0\nCURRENT_PROJECT_VERSION: 2\n',
    )).toThrow(/one MARKETING_VERSION value/);
  });

  it('publishes helper feed metadata that matches the bundled IPA', async () => {
    const root = process.cwd();
    const ipaPath = path.join(root, 'helper', 'SidelinkHelper.ipa');
    const metadata = readHelperBundleMetadata(ipaPath);
    const source = JSON.parse(await fs.readFile(path.join(root, 'docs', 'source.json'), 'utf8')) as {
      apps: Array<{
        bundleIdentifier: string;
        versions: Array<{ version: string; size: number }>;
      }>;
    };
    const helper = source.apps.find((app) => app.bundleIdentifier === metadata.bundleIdentifier);

    expect(helper?.versions[0]?.version).toBe(metadata.marketingVersion);
    expect(helper?.versions[0]?.size).toBe((await fs.stat(ipaPath)).size);
  });

  it('fails closed when an existing helper receipt is missing or does not bind its IPA', async () => {
    const root = await makeRoot();
    await seedHelperSources(root);
    const ipaPath = path.join(root, 'helper', 'SidelinkHelper.ipa');
    const provenancePath = path.join(root, 'helper', 'SidelinkHelper.provenance.json');
    await fs.mkdir(path.dirname(ipaPath), { recursive: true });
    writeTestIpa(ipaPath, 'com.sidelink.ioshelper', 'known-good');
    writeHelperProvenance(root, ipaPath, 'unsigned-resignable');
    const originalIpa = await fs.readFile(ipaPath);
    const originalProvenance = await fs.readFile(provenancePath);

    await fs.rm(provenancePath);
    expect(() => readExistingHelperRelease(root, ipaPath)).toThrow(/both be present/);
    expect(await fs.readFile(ipaPath)).toEqual(originalIpa);

    await fs.writeFile(provenancePath, '{malformed');
    const malformedProvenance = await fs.readFile(provenancePath);
    expect(() => readExistingHelperRelease(root, ipaPath)).toThrow(/malformed or does not match/);
    expect(await fs.readFile(ipaPath)).toEqual(originalIpa);
    expect(await fs.readFile(provenancePath)).toEqual(malformedProvenance);

    const receipt = JSON.parse(originalProvenance.toString()) as Record<string, unknown>;
    await fs.writeFile(provenancePath, JSON.stringify({
      ...receipt,
      artifactHash: '0'.repeat(64),
    }));
    const hashMismatchedProvenance = await fs.readFile(provenancePath);
    expect(() => readExistingHelperRelease(root, ipaPath)).toThrow(/malformed or does not match/);
    expect(await fs.readFile(ipaPath)).toEqual(originalIpa);
    expect(await fs.readFile(provenancePath)).toEqual(hashMismatchedProvenance);

    await fs.writeFile(provenancePath, JSON.stringify({
      ...receipt,
      marketingVersion: '9.9.9',
    }));
    const metadataMismatchedProvenance = await fs.readFile(provenancePath);
    expect(() => readExistingHelperRelease(root, ipaPath)).toThrow(/malformed or does not match/);
    expect(await fs.readFile(ipaPath)).toEqual(originalIpa);
    expect(await fs.readFile(provenancePath)).toEqual(metadataMismatchedProvenance);
  });

  it('replaces the app of 0.8.6, which has no receipt, and only with a newer one', async () => {
    const root = await makeRoot();
    await seedHelperSources(root);
    const ipaPath = path.join(root, 'helper', 'SidelinkHelper.ipa');
    const candidatePath = path.join(root, 'tmp', 'SidelinkHelper.candidate.ipa');
    const committed = path.join(process.cwd(), 'helper', 'SidelinkHelper.ipa');
    // Once the repository holds a newer one with its receipt, this case and its constant can go.
    expect(readExistingHelperRelease(process.cwd(), committed)).toMatchObject({ marketingVersion: '1.0', sourceHash: null });
    await fs.mkdir(path.dirname(ipaPath), { recursive: true });
    await fs.mkdir(path.dirname(candidatePath), { recursive: true });
    await fs.copyFile(committed, ipaPath);
    const released = readExistingHelperRelease(root, ipaPath);
    const replaceWith = (version: string, build: string) => {
      writeTestIpa(candidatePath, 'com.sidelink.ioshelper', `built-${version}`, version, build);
      return finalizeHelperReleaseCandidate(root, ipaPath, candidatePath, computeHelperSourceHash(root), released);
    };

    expect(() => replaceWith('1.0', '1')).toThrow(/without advancing both/);
    expect((await fs.readFile(ipaPath)).equals(await fs.readFile(committed))).toBe(true);
    expect(replaceWith('1.1.2', '4')).toMatchObject({ marketingVersion: '1.1.2' });
    expect(readExistingHelperRelease(root, ipaPath)).toMatchObject({ marketingVersion: '1.1.2', buildVersion: '4' });
  });

  it('preserves the previous helper pair when candidate provenance cannot be written', async () => {
    const root = await makeRoot();
    await seedHelperSources(root);
    const ipaPath = path.join(root, 'helper', 'SidelinkHelper.ipa');
    const provenancePath = path.join(root, 'helper', 'SidelinkHelper.provenance.json');
    const candidatePath = path.join(root, 'tmp', 'SidelinkHelper.candidate.ipa');
    await fs.mkdir(path.dirname(ipaPath), { recursive: true });
    await fs.mkdir(path.dirname(candidatePath), { recursive: true });
    writeTestIpa(ipaPath, 'com.sidelink.ioshelper', 'known-good');
    writeHelperProvenance(root, ipaPath, 'unsigned-resignable');
    await fs.copyFile(ipaPath, candidatePath);
    const previousRelease = readExistingHelperRelease(root, ipaPath);
    const originalIpa = await fs.readFile(ipaPath);
    const originalProvenance = await fs.readFile(provenancePath);

    expect(() => finalizeHelperReleaseCandidate(
      root,
      ipaPath,
      candidatePath,
      '0'.repeat(64),
      previousRelease,
    )).toThrow(/source changed while the IPA was being built/);
    expect(await fs.readFile(ipaPath)).toEqual(originalIpa);
    expect(await fs.readFile(provenancePath)).toEqual(originalProvenance);
  });

  it('rolls back both helper files when post-promotion validation fails', async () => {
    const root = await makeRoot();
    const ipaPath = path.join(root, 'helper', 'SidelinkHelper.ipa');
    const provenancePath = path.join(root, 'helper', 'SidelinkHelper.provenance.json');
    const candidatePath = path.join(root, 'tmp', 'SidelinkHelper.candidate.ipa');
    const candidateProvenancePath = path.join(root, 'tmp', 'SidelinkHelper.candidate.provenance.json');
    await Promise.all([
      write(root, 'helper/SidelinkHelper.ipa', 'known-good-ipa'),
      write(root, 'helper/SidelinkHelper.provenance.json', 'known-good-receipt'),
      write(root, 'tmp/SidelinkHelper.candidate.ipa', 'candidate-ipa'),
    ]);

    expect(() => promoteHelperReleasePair(ipaPath, candidatePath, () => {}))
      .toThrow(/candidate helper artifact and provenance must both be present/i);
    expect((await fs.readFile(ipaPath, 'utf8'))).toBe('known-good-ipa');
    expect((await fs.readFile(provenancePath, 'utf8'))).toBe('known-good-receipt');

    await write(root, 'tmp/SidelinkHelper.candidate.provenance.json', 'candidate-receipt');
    expect(() => promoteHelperReleasePair(ipaPath, candidatePath, () => {
      throw new Error('post-promotion validation failed');
    })).toThrow(/post-promotion validation failed/);
    expect((await fs.readFile(ipaPath, 'utf8'))).toBe('known-good-ipa');
    expect((await fs.readFile(provenancePath, 'utf8'))).toBe('known-good-receipt');
    await expect(fs.access(candidatePath)).rejects.toThrow();
    await expect(fs.access(candidateProvenancePath)).rejects.toThrow();
  });

  it('binds the artifact to the exact helper sources that produced it', async () => {
    const root = await makeRoot();
    await seedHelperSources(root);
    const ipaPath = path.join(root, 'helper', 'SidelinkHelper.ipa');
    await fs.mkdir(path.dirname(ipaPath), { recursive: true });
    writeTestIpa(ipaPath, 'com.sidelink.ioshelper', 'artifact-v1');
    const helperSourceHash = computeHelperSourceHash(root);

    writeHelperProvenance(root, ipaPath, 'unsigned-resignable', helperSourceHash);
    expect(verifyHelperProvenance(root, ipaPath)).toBe(true);
    expect(verifyHelperProvenance(
      root,
      ipaPath,
      undefined,
      undefined,
      'unsigned-resignable',
    )).toBe(true);
    expect(verifyHelperProvenance(
      root,
      ipaPath,
      undefined,
      undefined,
      'development-signed',
    )).toBe(false);

    writeTestIpa(ipaPath, 'com.sidelink.ioshelper', 'artifact-v2');
    expect(verifyHelperProvenance(root, ipaPath)).toBe(false);
  });

  it('uses the canonical signed receipt verifier at both release boundaries', async () => {
    const workflow = await fs.readFile(
      path.join(process.cwd(), '.github', 'workflows', 'release.yml'),
      'utf8',
    );

    expect(workflow).toContain(
      'node scripts/write-helper-provenance.cjs --verify helper/SidelinkHelper.ipa unsigned-resignable',
    );
    expect(workflow).toContain(
      'artifacts/sidelink-helper/SidelinkHelper.ipa unsigned-resignable',
    );
    expect(workflow).not.toContain('receipt.schemaVersion');
  });

  it('rejects a helper source change made after the artifact build snapshot', async () => {
    const root = await makeRoot();
    await seedHelperSources(root);
    const ipaPath = path.join(root, 'helper', 'SidelinkHelper.ipa');
    await fs.mkdir(path.dirname(ipaPath), { recursive: true });
    writeTestIpa(ipaPath, 'com.sidelink.ioshelper', 'artifact');
    const helperSourceHash = computeHelperSourceHash(root);
    await write(root, 'ios-helper/SidelinkHelper/Sources/App/Changed.swift', 'struct Changed {}');

    expect(() => writeHelperProvenance(
      root,
      ipaPath,
      'unsigned-resignable',
      helperSourceHash,
    )).toThrow(/source changed while the IPA was being built/);
  });
});
