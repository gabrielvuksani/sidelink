import { afterEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(path.join(process.cwd(), 'tests', 'packaged-runtime-integrity.test.ts'));
const { isBuildCacheEnabled } = require('app-builder-lib/out/util/flags.js') as {
  isBuildCacheEnabled: () => boolean;
};
const { disableWindowsExecutableBuildCache } = require('../scripts/afterPack.cjs') as {
  disableWindowsExecutableBuildCache: (context: { electronPlatformName: string }) => boolean;
};
const { resolveWindowsExecutablePaths } = require('../scripts/smoke-packaged-app.cjs') as {
  resolveWindowsExecutablePaths: (searchDir: string, expectedNames: string[]) => string[];
};
const windowsSign = require('../scripts/windows-sign.cjs') as {
  (
    configuration: { path: string; isNest: boolean; cscInfo: unknown },
    packager: {
      projectDir: string;
      appInfo: { productFilename: string };
      signingManager: { value: Promise<{ doSign: (...args: unknown[]) => Promise<void> }> };
    },
  ): Promise<void>;
  recordRuntimeBaseline: (
    configuration: { path: string },
    packager: { projectDir: string; appInfo: { productFilename: string } },
  ) => void;
};
const { recordRuntimeBaseline } = windowsSign;
const {
  computePackagedRuntimeHash,
  verifyPackagedRuntimeIntegrityReceipt,
  writePackagedRuntimeIntegrityReceipt,
} = require('../scripts/write-build-manifest.cjs') as {
  computePackagedRuntimeHash: (packageRoot: string, options: { platform: string }) => string;
  verifyPackagedRuntimeIntegrityReceipt: (
    rootDir: string,
    executablePath: string,
    expectedManifest: Record<string, unknown>,
    options: { platform: string },
  ) => boolean;
  writePackagedRuntimeIntegrityReceipt: (
    rootDir: string,
    executablePath: string,
    expectedManifest: Record<string, unknown>,
    options: { platform: string },
  ) => unknown;
};
const {
  analyzeDescendants,
  cleanupWindowsDescendants,
  cleanupWindowsLeader,
  createWindowsDescendantTracker,
  terminateWindowsProcessTree,
} = require('../scripts/windows-process-tree.cjs') as {
  analyzeDescendants: (
    processes: ProcessEntry[],
    leaderProcessId: number,
    leaderCreationDate: string | null,
    trackedIdentities: ProcessIdentity[],
  ) => ProcessAnalysis;
  cleanupWindowsDescendants: (
    leaderProcessId: number,
    options: {
      leaderCreationDate?: string | null;
      queryProcesses: () => Promise<ProcessEntry[]>;
      killProcess: (identity: ProcessIdentity) => Promise<number>;
      maxPasses?: number;
      initialTrackedIdentities?: ProcessIdentity[];
    },
  ) => Promise<ProcessCleanup>;
  cleanupWindowsLeader: (
    leaderProcessId: number,
    leaderCreationDate: string | null,
    options: {
      queryProcesses: () => Promise<ProcessEntry[]>;
      killProcess: (identity: ProcessIdentity) => Promise<number>;
      maxPasses?: number;
    },
  ) => Promise<{
    found: boolean;
    remaining: boolean;
    identityUnavailable: boolean;
    identityChanged: boolean;
    taskkillExitCodes: number[];
  }>;
  createWindowsDescendantTracker: (
    leaderProcessId: number,
    options: {
      queryProcesses: () => Promise<ProcessEntry[]>;
      intervalMs?: number;
    },
  ) => {
    stopAndSnapshot: () => Promise<{
      identities: ProcessIdentity[];
      leaderCreationDate: string | null;
      leaderIdentityChanged: boolean;
      queryError: unknown;
    }>;
  };
  terminateWindowsProcessTree: (
    child: {
      pid: number;
      exitCode: number | null;
      signalCode: string | null;
      kill: (signal: string) => void;
    },
    tracker: { stopAndSnapshot: () => Promise<{
      identities: ProcessIdentity[];
      leaderCreationDate: string | null;
      leaderIdentityChanged: boolean;
      queryError: unknown;
    }> },
    waitForChildClose: () => Promise<void>,
    options: {
      cleanupDescendants: (
        leaderProcessId: number,
        cleanupOptions: {
          leaderCreationDate: string | null;
          initialTrackedIdentities: ProcessIdentity[];
        },
      ) => Promise<ProcessCleanup>;
      cleanupLeader: (
        leaderProcessId: number,
        leaderCreationDate: string | null,
      ) => Promise<{
        found: boolean;
        remaining: boolean;
        identityUnavailable: boolean;
        identityChanged: boolean;
        taskkillExitCodes: number[];
      }>;
    },
  ) => Promise<void>;
};

type ProcessIdentity = { pid: number; creationDate: string };
type ProcessEntry = { ProcessId: number; ParentProcessId: number; CreationDate?: string };
type ProcessAnalysis = { identities: ProcessIdentity[]; liveIdentities: ProcessIdentity[];
  identityErrors: Error[]; reusedProcessIds: number[]; unsafeLiveProcessIds: number[] };
type ProcessCleanup = { foundProcessIds: number[]; remainingProcessIds: number[];
  reusedProcessIds: number[]; identityErrors: Error[]; taskkillExitCodes: Map<number, number> };
const temporaryRoots: string[] = [];

async function makeRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sidelink-packaged-runtime-'));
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

function makeFatMachO(slice: Buffer, gapByte = 0, trailer = Buffer.alloc(0)): Buffer {
  const tableEnd = 28;
  const sliceOffset = 32;
  const result = Buffer.alloc(sliceOffset + slice.length + trailer.length, gapByte);
  result.writeUInt32BE(0xcafebabe, 0);
  result.writeUInt32BE(1, 4);
  result.writeUInt32BE(0x01000007, 8);
  result.writeUInt32BE(3, 12);
  result.writeUInt32BE(sliceOffset, 16);
  result.writeUInt32BE(slice.length, 20);
  result.writeUInt32BE(4, 24);
  result.fill(gapByte, tableEnd, sliceOffset);
  slice.copy(result, sliceOffset);
  trailer.copy(result, sliceOffset + slice.length);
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

function makePortableExecutable(payload: string, signature: string | null): Buffer {
  const peOffset = 0x80;
  const optionalSize = 240;
  const optionalOffset = peOffset + 24;
  const sectionTableOffset = optionalOffset + optionalSize;
  const headersSize = 0x200;
  const sectionOffset = headersSize;
  const sectionSize = 0x200;
  const baseLength = sectionOffset + sectionSize;
  const signatureBuffer = signature === null ? Buffer.alloc(0) : makeWinCertificate(signature);
  const result = Buffer.alloc(baseLength + signatureBuffer.length);
  result.write('MZ', 0, 'ascii');
  result.writeUInt32LE(peOffset, 0x3c);
  result.write('PE\0\0', peOffset, 'ascii');
  result.writeUInt16LE(1, peOffset + 6);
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
  Buffer.from(payload).copy(result, sectionOffset + 32);
  if (signatureBuffer.length > 0) {
    const certificateEntryOffset = optionalOffset + 112 + 32;
    result.writeUInt32LE(baseLength, certificateEntryOffset);
    result.writeUInt32LE(signatureBuffer.length, certificateEntryOffset + 4);
    signatureBuffer.copy(result, baseLength);
  }
  return result;
}

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe('packaged runtime integrity', () => {
  it('disables the Windows executable cache before resource editing and signing', () => {
    const original = process.env.ELECTRON_BUILDER_DISABLE_BUILD_CACHE;
    delete process.env.ELECTRON_BUILDER_DISABLE_BUILD_CACHE;
    try {
      expect(isBuildCacheEnabled()).toBe(true);
      expect(disableWindowsExecutableBuildCache({ electronPlatformName: 'darwin' })).toBe(false);
      expect(process.env.ELECTRON_BUILDER_DISABLE_BUILD_CACHE).toBeUndefined();
      expect(disableWindowsExecutableBuildCache({ electronPlatformName: 'win32' })).toBe(true);
      expect(process.env.ELECTRON_BUILDER_DISABLE_BUILD_CACHE).toBe('true');
      expect(isBuildCacheEnabled()).toBe(false);
    } finally {
      if (original === undefined) delete process.env.ELECTRON_BUILDER_DISABLE_BUILD_CACHE;
      else process.env.ELECTRON_BUILDER_DISABLE_BUILD_CACHE = original;
    }
  });

  it('delegates configured Windows signing after the integrity seam', async () => {
    const delegated: unknown[][] = [];
    const configuration = { path: '/tmp/installer.exe', isNest: false, cscInfo: {} };
    const packager = {
      projectDir: '/tmp',
      appInfo: { productFilename: 'SideLink' },
      signingManager: {
        value: Promise.resolve({
          doSign: async (...args: unknown[]) => { delegated.push(args); },
        }),
      },
    };

    await windowsSign(configuration, packager);
    expect(delegated).toEqual([[configuration, packager]]);
  });

  it('selects the top-level Windows app instead of a nested or support executable', async () => {
    const root = await makeRoot();
    await Promise.all([
      write(root, 'win-unpacked/SideLink.exe', 'desktop'),
      write(root, 'win-unpacked/chrome_crashpad_handler.exe', 'support'),
      write(root, 'win-unpacked/resources/python/sidelink-python.exe', 'nested-helper'),
    ]);

    expect(resolveWindowsExecutablePaths(root, ['SideLink'])).toEqual([
      path.join(root, 'win-unpacked', 'SideLink.exe'),
    ]);
  });

  it('rejects ambiguous top-level Windows executables', async () => {
    const root = await makeRoot();
    await Promise.all([
      write(root, 'win-unpacked/first.exe', 'first'),
      write(root, 'win-unpacked/second.exe', 'second'),
    ]);

    expect(() => resolveWindowsExecutablePaths(root, ['SideLink']))
      .toThrow(/Could not identify the packaged Windows application executable/);
  });

  it('requires exact present and chronologically valid Windows lineage', () => {
    const analysis = analyzeDescendants([
      { ProcessId: 10, ParentProcessId: 1, CreationDate: '100' },
      { ProcessId: 20, ParentProcessId: 10, CreationDate: '200' },
      { ProcessId: 30, ParentProcessId: 20, CreationDate: '300' },
      { ProcessId: 99, ParentProcessId: 1, CreationDate: '150' },
    ], 10, '100', []);
    expect(analysis.identities).toEqual([{ pid: 20, creationDate: '200' }, { pid: 30, creationDate: '300' }]);
    expect(analysis.identityErrors).toEqual([]);
    const earlierChild = analyzeDescendants([
      { ProcessId: 10, ParentProcessId: 1, CreationDate: '100' },
      { ProcessId: 40, ParentProcessId: 10, CreationDate: '50' },
    ], 10, '100', []);
    expect(earlierChild.identities).toEqual([]);
    expect(earlierChild.identityErrors[0].message).toMatch(/not newer than its reported parent/);
    const absentParent = analyzeDescendants(
      [{ ProcessId: 40, ParentProcessId: 20, CreationDate: '300' }],
      10, '100', [{ pid: 20, creationDate: '200' }],
    );
    expect(absentParent.identities).toEqual([{ pid: 20, creationDate: '200' }]);
    expect(absentParent.liveIdentities).toEqual([]);
  });

  it('cleans already tracked descendants after their leader and parent exit', async () => {
    const alive = [{ ProcessId: 30, ParentProcessId: 1, CreationDate: '300' }];
    const processSnapshots = [alive, alive, []];
    const killedIdentities: ProcessIdentity[] = [];
    const cleanup = await cleanupWindowsDescendants(10, {
      leaderCreationDate: '100',
      initialTrackedIdentities: [
        { pid: 20, creationDate: '200' }, { pid: 30, creationDate: '300' },
      ],
      queryProcesses: async () => processSnapshots.shift() ?? [],
      killProcess: async (identity) => { killedIdentities.push(identity); return 0; },
    });
    expect(killedIdentities).toEqual([{ pid: 30, creationDate: '300' }]);
    expect(cleanup.foundProcessIds).toEqual([30]);
    expect(cleanup.remainingProcessIds).toEqual([]);
  });

  it('never kills a reused or identity-less Windows descendant PID', async () => {
    const killedIdentities: ProcessIdentity[] = [];
    const cleanup = await cleanupWindowsDescendants(10, {
      leaderCreationDate: '100',
      initialTrackedIdentities: [{ pid: 20, creationDate: '200' }],
      queryProcesses: async () => [
        { ProcessId: 10, ParentProcessId: 1, CreationDate: '100' },
        { ProcessId: 20, ParentProcessId: 1, CreationDate: '400' },
        { ProcessId: 30, ParentProcessId: 10 },
      ],
      killProcess: async (identity) => { killedIdentities.push(identity); return 0; },
    });
    expect(killedIdentities).toEqual([]);
    expect(cleanup.reusedProcessIds).toEqual([20]);
    expect(cleanup.remainingProcessIds).toEqual([30]);
    expect(cleanup.identityErrors.map((error) => error.message))
      .toContain('Windows descendant 30 has no creation identity');
    const recheckSnapshots = [
      [{ ProcessId: 10, ParentProcessId: 1, CreationDate: '100' }, { ProcessId: 20, ParentProcessId: 10, CreationDate: '200' }],
      [{ ProcessId: 20, ParentProcessId: 10, CreationDate: '400' }],
      [],
    ];
    const replacedDuringCleanup = await cleanupWindowsDescendants(10, {
      leaderCreationDate: '100',
      queryProcesses: async () => recheckSnapshots.shift() ?? [],
      killProcess: async (identity) => { killedIdentities.push(identity); return 0; },
    });
    expect(replacedDuringCleanup.reusedProcessIds).toEqual([20]);
    expect(killedIdentities).toEqual([]);
  });

  it('rechecks a Windows leader by creation identity without killing a reused PID', async () => {
    const killedIdentities: ProcessIdentity[] = [];
    const reused = await cleanupWindowsLeader(10, '100', {
      queryProcesses: async () => [
        { ProcessId: 10, ParentProcessId: 1, CreationDate: '500' },
      ],
      killProcess: async (identity) => { killedIdentities.push(identity); return 0; },
    });
    expect(reused).toMatchObject({ remaining: false, identityChanged: true });
    expect(killedIdentities).toEqual([]);
    const missingIdentity = await cleanupWindowsLeader(10, '100', {
      queryProcesses: async () => [{ ProcessId: 10, ParentProcessId: 1 }],
      killProcess: async (identity) => { killedIdentities.push(identity); return 0; },
    });
    expect(missingIdentity).toMatchObject({ remaining: true, identityUnavailable: true });
    expect(killedIdentities).toEqual([]);
    const snapshots = [[{ ProcessId: 10, ParentProcessId: 1, CreationDate: '100' }], []];
    const stopped = await cleanupWindowsLeader(10, '100', {
      queryProcesses: async () => snapshots.shift() ?? [],
      killProcess: async (identity) => { killedIdentities.push(identity); return 0; },
    });
    expect(stopped).toMatchObject({ found: true, remaining: false });
    expect(killedIdentities).toEqual([{ pid: 10, creationDate: '100' }]);

    let identityQueryCount = 0;
    const missingFinalIdentity = await cleanupWindowsLeader(10, '100', {
      queryProcesses: async () => {
        identityQueryCount += 1;
        return identityQueryCount === 1
          ? [{ ProcessId: 10, ParentProcessId: 1, CreationDate: '100' }]
          : [{ ProcessId: 10, ParentProcessId: 1 }];
      },
      killProcess: async (identity) => { killedIdentities.push(identity); return 0; },
      maxPasses: 1,
    });
    expect(missingFinalIdentity).toMatchObject({ remaining: true, identityUnavailable: true });
  });

  it('tracks descendants before they are reparented', async () => {
    const processSnapshots = [
      [
        { ProcessId: 10, ParentProcessId: 1, CreationDate: '100' },
        { ProcessId: 20, ParentProcessId: 10, CreationDate: '200' },
      ],
      [
        { ProcessId: 20, ParentProcessId: 1, CreationDate: '200' },
        { ProcessId: 30, ParentProcessId: 20, CreationDate: '300' },
      ],
    ];
    const tracker = createWindowsDescendantTracker(10, {
      queryProcesses: async () => processSnapshots.shift() ?? [],
      intervalMs: 60_000,
    });
    await expect(tracker.stopAndSnapshot()).resolves.toEqual({
      identities: [{ pid: 20, creationDate: '200' }, { pid: 30, creationDate: '300' }],
      leaderCreationDate: '100',
      leaderIdentityChanged: false,
      queryError: null,
    });
  });

  it('does not kill a reused Windows leader PID after its creation identity changes', async () => {
    const snapshots = [
      [{ ProcessId: 10, ParentProcessId: 1, CreationDate: '100' }],
      [{ ProcessId: 10, ParentProcessId: 1, CreationDate: '500' }],
    ];
    const tracker = createWindowsDescendantTracker(10, {
      queryProcesses: async () => snapshots.shift() ?? [],
      intervalMs: 60_000,
    });
    const childKillSignals: string[] = [];
    let descendantCleanupRan = false;

    await expect(terminateWindowsProcessTree(
      { pid: 10, exitCode: null, signalCode: null, kill: (signal) => { childKillSignals.push(signal); } },
      tracker,
      async () => {},
      {
        cleanupDescendants: async () => {
          descendantCleanupRan = true;
          return {
            foundProcessIds: [], remainingProcessIds: [], reusedProcessIds: [],
            identityErrors: [], taskkillExitCodes: new Map(),
          };
        },
        cleanupLeader: async () => ({
          found: false, remaining: false, identityUnavailable: false,
          identityChanged: true, taskkillExitCodes: [],
        }),
      },
    )).rejects.toThrow(/was replaced while its tree was tracked/);
    expect(childKillSignals).toEqual([]);
    expect(descendantCleanupRan).toBe(true);
  });

  it('retains a Windows lineage sampling failure and fails closed at snapshot', async () => {
    let queryCount = 0;
    const tracker = createWindowsDescendantTracker(10, {
      queryProcesses: async () => {
        queryCount += 1;
        if (queryCount === 1) throw new Error('CIM unavailable');
        return [];
      },
      intervalMs: 60_000,
    });
    const snapshot = await tracker.stopAndSnapshot();
    expect(snapshot.identities).toEqual([]);
    expect(snapshot.queryError).toBeInstanceOf(Error);
    expect((snapshot.queryError as Error).message).toMatch(/CIM unavailable/);

    const missingIdentityTracker = createWindowsDescendantTracker(10, {
      queryProcesses: async () => [{ ProcessId: 10, ParentProcessId: 1 }],
      intervalMs: 60_000,
    });
    const missingIdentitySnapshot = await missingIdentityTracker.stopAndSnapshot();
    expect(missingIdentitySnapshot.queryError).toBeInstanceOf(Error);
    expect((missingIdentitySnapshot.queryError as Error).message)
      .toMatch(/has no creation identity/);

    const absentTracker = createWindowsDescendantTracker(10, {
      queryProcesses: async () => [], intervalMs: 60_000,
    });
    const absentSnapshot = await absentTracker.stopAndSnapshot();
    expect(absentSnapshot.leaderCreationDate).toBeNull();
    expect((absentSnapshot.queryError as Error).message)
      .toMatch(/exited before its creation identity was captured/);
  });

  it('post-scans Windows descendants even when the leader does not report closed', async () => {
    const cleanupCalls: Array<{
      leaderProcessId: number;
      leaderCreationDate: string | null;
      initialTrackedIdentities: ProcessIdentity[];
    }> = [];
    await expect(terminateWindowsProcessTree(
      {
        pid: 10,
        exitCode: null,
        signalCode: null,
        kill: () => {},
      },
      {
        stopAndSnapshot: async () => ({
          identities: [{ pid: 20, creationDate: '200' }],
          leaderCreationDate: '100',
          leaderIdentityChanged: false,
          queryError: null,
        }),
      },
      async () => { throw new Error('leader close timeout'); },
      {
        cleanupDescendants: async (leaderProcessId, options) => {
          cleanupCalls.push({ leaderProcessId, ...options });
          return {
            foundProcessIds: [20],
            remainingProcessIds: [],
            reusedProcessIds: [],
            identityErrors: [new Error('descendant diagnostic')],
            taskkillExitCodes: new Map(),
          };
        },
        cleanupLeader: async (leaderProcessId, leaderCreationDate) => {
          expect({ leaderProcessId, leaderCreationDate }).toEqual({
            leaderProcessId: 10,
            leaderCreationDate: '100',
          });
          return {
            found: true, remaining: false, identityUnavailable: false,
            identityChanged: false, taskkillExitCodes: [0],
          };
        },
      },
    )).rejects.toThrow(/leader close timeout.*descendant diagnostic|descendant diagnostic.*leader close timeout/);
    expect(cleanupCalls).toEqual([{
      leaderProcessId: 10,
      leaderCreationDate: '100',
      initialTrackedIdentities: [{ pid: 20, creationDate: '200' }],
    }]);
  });

  it('normalizes only the signing format for the packaged platform', async () => {
    const root = await makeRoot();
    await write(root, 'runtime/executable', makeSignedMachO('native-code', 'signature-a'));
    const darwinHash = computePackagedRuntimeHash(path.join(root, 'runtime'), {
      platform: 'darwin',
    });
    const windowsHash = computePackagedRuntimeHash(path.join(root, 'runtime'), {
      platform: 'win32',
    });

    await write(root, 'runtime/executable', makeSignedMachO('native-code', 'signature-b'));
    expect(computePackagedRuntimeHash(path.join(root, 'runtime'), { platform: 'darwin' }))
      .toBe(darwinHash);
    expect(computePackagedRuntimeHash(path.join(root, 'runtime'), { platform: 'win32' }))
      .not.toBe(windowsHash);
  });

  it('binds fat Mach-O table gaps and trailing bytes outside slice signatures', async () => {
    const root = await makeRoot();
    const packageRoot = path.join(root, 'runtime');
    const signedSlice = makeSignedMachO('native-code', 'signature-a');
    await write(root, 'runtime/executable', makeFatMachO(signedSlice, 0, Buffer.from('trailer-a')));
    const initialHash = computePackagedRuntimeHash(packageRoot, { platform: 'darwin' });

    await write(root, 'runtime/executable', makeFatMachO(signedSlice, 1, Buffer.from('trailer-a')));
    expect(computePackagedRuntimeHash(packageRoot, { platform: 'darwin' })).not.toBe(initialHash);

    await write(root, 'runtime/executable', makeFatMachO(signedSlice, 0, Buffer.from('trailer-b')));
    expect(computePackagedRuntimeHash(packageRoot, { platform: 'darwin' })).not.toBe(initialHash);

    await write(
      root,
      'runtime/executable',
      makeFatMachO(makeSignedMachO('native-code', 'signature-b'), 0, Buffer.from('trailer-a')),
    );
    expect(computePackagedRuntimeHash(packageRoot, { platform: 'darwin' })).toBe(initialHash);
  });

  it('leaves out only the files that electron-builder writes for each Linux package', async () => {
    const root = await makeRoot();
    const packageRoot = path.join(root, 'runtime');
    const hash = (platform: string) => computePackagedRuntimeHash(packageRoot, { platform });
    await write(root, 'runtime/resources/app-update.yml', 'provider: github\n');
    const before = { linux: hash('linux'), darwin: hash('darwin') };

    await write(root, 'runtime/resources/app-update.yml', 'provider: github\nupdaterCacheDirName: sidelink-updater\n');
    await write(root, 'runtime/resources/package-type', 'deb');
    await write(root, 'runtime/resources/apparmor-profile', 'profile');
    expect(hash('linux')).toBe(before.linux);
    expect(hash('darwin')).not.toBe(before.darwin);

    await write(root, 'runtime/resources/something-else', 'deb');
    expect(hash('linux')).not.toBe(before.linux);
  });

  it('records Windows deterministic edits before normalizing final Authenticode signatures', async () => {
    const root = await makeRoot();
    const executablePath = path.join(root, 'dist/win-unpacked/SideLink.exe');
    const elevatePath = path.join(root, 'dist/win-unpacked/resources/elevate.exe');
    const manifest = {
      schemaVersion: 2,
      platform: 'win32',
      arch: 'x64',
      sourceHash: 'a'.repeat(64),
      compiledHash: 'b'.repeat(64),
      resourceHash: 'c'.repeat(64),
      runtimeDependencyHash: 'd'.repeat(64),
    };
    const packager = { projectDir: root, appInfo: { productFilename: 'SideLink' } };
    await Promise.all([
      write(root, 'dist/build-manifest.json', `${JSON.stringify(manifest, null, 2)}\n`),
      write(root, 'dist/win-unpacked/SideLink.exe', makePortableExecutable('before-rcedit', null)),
    ]);
    recordRuntimeBaseline({ path: executablePath }, packager);

    await Promise.all([
      fs.writeFile(executablePath, makePortableExecutable('after-rcedit', null)),
      write(root, 'dist/win-unpacked/resources/elevate.exe', makePortableExecutable('elevate', null)),
    ]);
    recordRuntimeBaseline({ path: elevatePath }, packager);

    await Promise.all([
      fs.writeFile(executablePath, makePortableExecutable('after-rcedit', 'authenticode-main')),
      fs.writeFile(elevatePath, makePortableExecutable('elevate', 'authenticode-elevate')),
    ]);
    expect(verifyPackagedRuntimeIntegrityReceipt(
      root,
      executablePath,
      manifest,
      { platform: 'win32' },
    )).toBe(true);

    await fs.writeFile(executablePath, makePortableExecutable('changed-after-baseline', 'authenticode-main'));
    expect(() => verifyPackagedRuntimeIntegrityReceipt(
      root,
      executablePath,
      manifest,
      { platform: 'win32' },
    )).toThrow(/outer runtime tree changed after packaging/i);
  });

  it('binds the complete outer runtime tree and only normalizes valid signing envelopes', async () => {
    const root = await makeRoot();
    const packageRoot = path.join(root, 'SideLink.app');
    const executablePath = path.join(packageRoot, 'Contents/MacOS/SideLink');
    const frameworkPath = path.join(
      packageRoot,
      'Contents/Frameworks/Runtime.framework/Versions/A/Runtime',
    );
    const validCodeResources = Buffer.from(
      '<?xml version="1.0"?><plist version="1.0"><dict>' +
      '<key>files</key><dict/><key>rules</key><dict/>' +
      '</dict></plist>',
    );
    await Promise.all([
      write(root, 'SideLink.app/Contents/MacOS/SideLink', makeSignedMachO('main-code', 'adhoc')),
      write(
        root,
        'SideLink.app/Contents/Frameworks/Runtime.framework/Versions/A/Runtime',
        makeSignedMachO('framework-code', 'adhoc'),
      ),
      write(root, 'SideLink.app/Contents/Resources/app.asar', 'application'),
      write(root, 'SideLink.app/Contents/Info.plist', 'metadata'),
    ]);

    const unsignedHash = computePackagedRuntimeHash(packageRoot, { platform: 'darwin' });
    await Promise.all([
      fs.writeFile(executablePath, makeSignedMachO('main-code', 'developer-signature')),
      fs.writeFile(frameworkPath, makeSignedMachO('framework-code', 'developer-signature')),
      write(root, 'SideLink.app/Contents/_CodeSignature/CodeResources', validCodeResources),
      write(
        root,
        'SideLink.app/Contents/Frameworks/Runtime.framework/Versions/A/_CodeSignature/CodeResources',
        validCodeResources,
      ),
    ]);
    expect(computePackagedRuntimeHash(packageRoot, { platform: 'darwin' })).toBe(unsignedHash);

    await fs.writeFile(frameworkPath, makeSignedMachO('changed-framework-code', 'developer-signature'));
    expect(computePackagedRuntimeHash(packageRoot, { platform: 'darwin' })).not.toBe(unsignedHash);
    await fs.writeFile(frameworkPath, makeSignedMachO('framework-code', 'developer-signature'));

    await write(root, 'SideLink.app/Contents/Frameworks/injected.dylib', 'injected');
    expect(computePackagedRuntimeHash(packageRoot, { platform: 'darwin' })).not.toBe(unsignedHash);
    await fs.rm(path.join(packageRoot, 'Contents/Frameworks/injected.dylib'));

    await write(root, 'SideLink.app/Contents/_CodeSignature/unexpected-runtime', 'injected');
    expect(computePackagedRuntimeHash(packageRoot, { platform: 'darwin' })).not.toBe(unsignedHash);
    await fs.rm(path.join(packageRoot, 'Contents/_CodeSignature/unexpected-runtime'));

    await fs.writeFile(
      path.join(packageRoot, 'Contents/_CodeSignature/CodeResources'),
      'not a code resources property list',
    );
    expect(computePackagedRuntimeHash(packageRoot, { platform: 'darwin' })).not.toBe(unsignedHash);
  });

  it('records the pre-sign runtime tree and verifies the final signed tree against it', async () => {
    const root = await makeRoot();
    const executablePath = path.join(root, 'dist/mac-arm64/SideLink.app/Contents/MacOS/SideLink');
    const manifest = {
      schemaVersion: 2,
      platform: 'darwin',
      arch: 'arm64',
      sourceHash: 'a'.repeat(64),
      compiledHash: 'b'.repeat(64),
      resourceHash: 'c'.repeat(64),
      runtimeDependencyHash: 'd'.repeat(64),
    };
    await Promise.all([
      write(root, 'dist/build-manifest.json', `${JSON.stringify(manifest, null, 2)}\n`),
      write(
        root,
        'dist/mac-arm64/SideLink.app/Contents/MacOS/SideLink',
        makeSignedMachO('main-code', 'adhoc'),
      ),
      write(root, 'dist/mac-arm64/SideLink.app/Contents/Resources/app.asar', 'application'),
    ]);

    const receipt = writePackagedRuntimeIntegrityReceipt(
      root,
      executablePath,
      manifest,
      { platform: 'darwin' },
    ) as { receiptPath: string };
    expect(path.relative(
      path.join(root, 'dist/mac-arm64/SideLink.app'),
      receipt.receiptPath,
    ).startsWith(`..${path.sep}`)).toBe(true);

    await Promise.all([
      fs.writeFile(executablePath, makeSignedMachO('main-code', 'developer-signature')),
      write(
        root,
        'dist/mac-arm64/SideLink.app/Contents/_CodeSignature/CodeResources',
        '<?xml version="1.0"?><plist version="1.0"><dict>' +
          '<key>files2</key><dict/><key>rules2</key><dict/>' +
          '</dict></plist>',
      ),
    ]);
    expect(verifyPackagedRuntimeIntegrityReceipt(
      root,
      executablePath,
      manifest,
      { platform: 'darwin' },
    )).toBe(true);

    await write(root, 'dist/mac-arm64/SideLink.app/Contents/Frameworks/injected.dylib', 'injected');
    expect(() => verifyPackagedRuntimeIntegrityReceipt(
      root,
      executablePath,
      manifest,
      { platform: 'darwin' },
    )).toThrow(/outer runtime tree changed after packaging/i);
  });
});
