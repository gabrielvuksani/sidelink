// ─── Cross-Platform IPA Signer ──────────────────────────────────────
// Pure TypeScript implementation that replaces the macOS-specific
// `codesign` + Keychain pipeline. Works on macOS, Windows, and Linux.
//
// Flow:
//   1. Take the app that parts.ts has unpacked and looked through
//   2. Rewrite bundle identifiers
//   3. Sign what is inside first, in the order parts.ts gives
//   4. For each part: its profile, what it may do, the list of its files
//      (_CodeSignature), then its program with the signature inside
//   5. Repack into signed IPA
//
// What it makes has to pass Apple's codesign and say the same as what codesign
// makes. scripts/check-mac-signing.ts holds the two next to each other.
//
// No external tools required: no codesign, no security, no openssl.

import path from 'node:path';
import fs from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { buildPlist } from '../utils/plist';
import { nameInApp, readPieces, writeAppFile } from '../utils/app-file';
import { SigningError } from '../utils/errors';
import type { SigningParams, SigningResult, CommandAuditWriter } from '../types';
import { MH_EXECUTE, codeSize, damaged, headFor, placePrograms, readPrograms, type Program } from './macho';
import {
  buildCodeDirectory, buildDEREntitlementsBlob, buildEntitlementsBlob, buildEmptyRequirements,
  buildSuperBlob, createCMSSignature, computeSpecialSlotHash, PageHashes,
  CSSLOT_CODEDIRECTORY, CSSLOT_INFOSLOT, CSSLOT_REQUIREMENTS, CSSLOT_RESOURCEDIR,
  CSSLOT_ENTITLEMENTS, CSSLOT_ENTITLEMENTS_DER, CSSLOT_SIGNATURESLOT,
  CS_EXECSEG_ALLOW_UNSIGNED, CS_EXECSEG_MAIN_BINARY, CS_HASHTYPE_SHA256, CS_PAGE_SIZE,
} from './codesign-structures';
import { addProfile, readIdentifier, renameApp, signApp, signPart, type AppPart } from './parts';
import { APPLE_G3_PEM, APPLE_ROOT_PEM, issuersOf } from './apple-intermediate';

// ─── Module Logger ──────────────────────────────────────────────────
interface SignerLogger { warn(msg: string): void; info(msg: string): void; }
let signerLog: SignerLogger = {
  warn: (msg) => console.warn(`[TS-SIGNER] ${msg}`),
  info: (msg) => console.log(`[TS-SIGNER] ${msg}`),
};
export function setSignerLogger(l: SignerLogger): void { signerLog = l; }

// Constants, entitlement building, bundle-ID rewriting, and Info.plist
// helpers are imported from ./signing-utils (shared with signer.ts).

// ─── Main Sign Function ─────────────────────────────────────────────

/**
 * Sign an IPA with Apple-provided credentials.
 * Pure TypeScript — no macOS tools required.
 */
export async function signIpa(
  params: SigningParams,
  audit?: CommandAuditWriter,
  jobId?: string,
): Promise<SigningResult> {
  const startTime = Date.now();
  const { app } = params;
  const { workDir, unpackDir } = app;

  const auditStep = (step: string, details: string, durationMs: number) => {
    if (audit && jobId) {
      audit({
        jobId,
        command: 'ts-signer',
        args: [step],
        cwd: workDir,
        exitCode: 0,
        stdout: details.slice(0, 10000),
        stderr: '',
        durationMs,
        notes: null,
      });
    }
  };

  // ── Step 1: Give it its new names ─────────────────────────────
  let stepStart = Date.now();
  await renameApp(app, params);
  auditStep('rename', `${app.originalBundleId} → ${params.targetBundleId}`, Date.now() - stepStart);

  // ── Step 2: Sign what is inside ───────────────────────────────
  stepStart = Date.now();
  const signer = new PartSigner(params, path.join(workDir, 'program'));
  for (const part of app.parts) {
    await signPart(part.path, async () => signer.sign(part, part.profile ? await addProfile(part.path, part.profile, params) : undefined));
  }
  auditStep('sign-nested', `Signed inside the app: ${app.parts.map((part) => path.basename(part.path)).join(', ') || 'nothing'}`, Date.now() - stepStart);

  // ── Step 3: Sign the app itself ───────────────────────────────
  stepStart = Date.now();
  await signApp(async () => signer.sign(app, await addProfile(app.path, 'app', params, params.entitlements)));
  auditStep('sign-app', `Signed ${params.targetBundleId}`, Date.now() - stepStart);

  // ── Step 4: Pack it again ─────────────────────────────────────
  stepStart = Date.now();
  const signedIpaPath = path.join(workDir, 'signed.ipa');
  await writeAppFile(unpackDir, params.isRehearsal ? null : signedIpaPath, new Set([app, ...app.parts].map((part) => part.program)));
  auditStep('repack', `Repacked to ${signedIpaPath}`, Date.now() - stepStart);

  const totalDuration = Date.now() - startTime;
  auditStep('complete', `Signing completed in ${totalDuration}ms`, totalDuration);

  return { signedIpaPath, effectiveBundleId: params.targetBundleId, effectiveTeamId: params.teamId };
}

// ─── Programs ───────────────────────────────────────────────────────

/** What the signature of a program says about the part it belongs to. */
interface Seal {
  identifier: string;
  infoPlist?: Buffer;
  fileList?: Buffer;
  entitlements?: Record<string, unknown>;
}

/** codesign takes the team from the certificate too. A phone refuses a program that names another one. */
function teamOf(certificatePem: string): string | undefined {
  return new crypto.X509Certificate(certificatePem).subject.match(/^OU=(.+)$/m)?.[1];
}

class PartSigner {
  private readonly issuers: string[];

  /** `scratch` is where a program is put together before it takes the place of the old one. */
  constructor(private readonly params: SigningParams, private readonly scratch: string) {
    this.issuers = issuersOf(params.certificatePem, params.intermediatesPem ?? [APPLE_G3_PEM, APPLE_ROOT_PEM]);
  }

  async sign({ path: place, program }: Pick<AppPart, 'path' | 'program'>, entitlements?: Record<string, unknown>): Promise<void> {
    const name = path.basename(place, path.extname(place));
    if (program === place) return this.signProgram(program, { identifier: name });
    await this.signProgram(program, {
      identifier: await readIdentifier(place) ?? name,
      infoPlist: await fs.readFile(path.join(place, 'Info.plist')).catch(() => undefined),
      fileList: await sealFiles(place, program),
      entitlements,
    });
  }

  /** Signs a program or library for each kind of processor in it. It goes through in pieces, however large it is. */
  private async signProgram(file: string, seal: Seal): Promise<void> {
    const found = await readPrograms(file);
    if (!found) throw damaged();
    const signatures = found.programs.map((program) => this.planSignature(program, seal));
    const { table, offsets } = placePrograms(found, signatures.map(({ room }, index) => codeSize(found.programs[index]) + room));
    await pipeline(async function* () {
      yield table;
      let written = table.length;
      for (const [index, program] of found.programs.entries()) {
        yield Buffer.alloc(offsets[index] - written);
        const { head, room, sign } = signatures[index];
        const size = codeSize(program);
        const pages = new PageHashes(size);
        for await (const piece of codeOf(file, program, head)) {
          pages.add(piece);
          yield piece;
        }
        const signature = sign(pages.end());
        if (signature.length > room) throw new SigningError('SIGNATURE_SIZE_CHANGED', 'Its signature came out longer than planned. Try again.');
        yield Buffer.concat([signature, Buffer.alloc(room - signature.length)]);
        written = offsets[index] + size + room;
      }
    }, createWriteStream(this.scratch));
    // Copied, because Windows often does not let a new file take the place of one it still looks at.
    await fs.copyFile(this.scratch, file);
  }

  private planSignature(program: Program, seal: Seal): { head: Buffer; room: number; sign: (codeHashes: Buffer) => Buffer } {
    const { params, issuers } = this;
    const blobs = new Map<number, Buffer>([[CSSLOT_REQUIREMENTS, buildEmptyRequirements()]]);
    if (seal.entitlements) {
      blobs.set(CSSLOT_ENTITLEMENTS, buildEntitlementsBlob(buildPlist(seal.entitlements)));
      blobs.set(CSSLOT_ENTITLEMENTS_DER, buildDEREntitlementsBlob(seal.entitlements));
    }
    const sealed = new Map(blobs);
    if (seal.infoPlist) sealed.set(CSSLOT_INFOSLOT, seal.infoPlist);
    if (seal.fileList) sealed.set(CSSLOT_RESOURCEDIR, seal.fileList);
    const specialHashes = new Map([...sealed].map(([slot, data]) => [slot, computeSpecialSlotHash(data, CS_HASHTYPE_SHA256)]));
    const isMain = program.type === MH_EXECUTE;

    const sign = (codeHashes: Buffer) => {
      const codeDirectory = buildCodeDirectory({
        identifier: seal.identifier,
        teamId: teamOf(params.certificatePem),
        hashType: CS_HASHTYPE_SHA256,
        codeLimit: codeSize(program),
        pageSize: CS_PAGE_SIZE,
        codeHashes,
        specialHashes,
        execSegBase: program.text?.offset,
        execSegLimit: program.text?.size,
        execSegFlags: isMain ? CS_EXECSEG_MAIN_BINARY | (seal.entitlements?.['get-task-allow'] ? CS_EXECSEG_ALLOW_UNSIGNED : 0) : 0,
      });
      return buildSuperBlob(new Map<number, Buffer>([
        ...blobs,
        [CSSLOT_CODEDIRECTORY, codeDirectory],
        [CSSLOT_SIGNATURESLOT, createCMSSignature(codeDirectory, params.certificatePem, params.privateKeyPem, issuers)],
      ]));
    };

    // The program names the size of its signature, and that is signed too. So the first one only measures.
    const room = Math.ceil(sign(new PageHashes(codeSize(program)).end()).length / 16) * 16;
    return { head: headFor(program, room), room, sign };
  }
}

/** All of a program that the signature covers, with the new beginning in place of the old one. */
async function* codeOf(file: string, program: Program, head: Buffer): AsyncGenerator<Buffer> {
  yield head;
  const end = program.signature?.offset ?? program.size;
  if (head.length < end) {
    for await (const piece of readPieces(file, { start: program.offset + head.length, end: program.offset + end - 1 })) yield piece as Buffer;
  }
  yield Buffer.alloc(codeSize(program) - Math.max(end, head.length));
}

// ─── The list of files ──────────────────────────────────────────────

type Rules = Record<string, true | { omit?: true; optional?: true; weight: number }>;

// The rules codesign goes by for an iPhone app. They are part of the signature.
const RULES: Rules = {
  '^.*': true,
  '^.*\\.lproj/': { optional: true, weight: 1000 },
  '^.*\\.lproj/locversion.plist$': { omit: true, weight: 1100 },
  '^Base\\.lproj/': { weight: 1010 },
  '^version.plist$': true,
};
const RULES2: Rules = {
  '.*\\.dSYM($|/)': { weight: 11 },
  '^(.*/)?\\.DS_Store$': { omit: true, weight: 2000 },
  '^.*': true,
  '^.*\\.lproj/': { optional: true, weight: 1000 },
  '^.*\\.lproj/locversion.plist$': { omit: true, weight: 1100 },
  '^Base\\.lproj/': { weight: 1010 },
  '^Info\\.plist$': { omit: true, weight: 20 },
  '^PkgInfo$': { omit: true, weight: 20 },
  '^embedded\\.provisionprofile$': { weight: 20 },
  '^version\\.plist$': { weight: 20 },
};

/** Of the rules that fit a file, the heaviest counts. */
function ruleFinder(rules: Rules): (file: string) => { omit?: true; optional?: true } {
  const byWeight = Object.entries(rules)
    .map(([pattern, rule]) => ({ pattern: new RegExp(pattern), rule: rule === true ? { weight: 1 } : rule }))
    .sort((a, b) => b.rule.weight - a.rule.weight);
  return (file) => byWeight.find(({ pattern }) => pattern.test(file))!.rule;
}
const ruleFor = ruleFinder(RULES);
const rule2For = ruleFinder(RULES2);

/**
 * Lists every file of an app, an extension or a framework with its checksum, and
 * puts that list where the old signature was. The program is not in it, because
 * its own signature covers it.
 */
async function sealFiles(folder: string, program: string): Promise<Buffer> {
  await fs.rm(path.join(folder, '_CodeSignature'), { recursive: true, force: true });
  const files: Record<string, unknown> = {};
  const files2: Record<string, unknown> = {};
  for (const [file, place] of await walkDir(folder)) {
    if (place === program || file === 'CodeResources') continue;
    const [sha1, sha256] = [crypto.createHash('sha1'), crypto.createHash('sha256')];
    for await (const piece of readPieces(place)) {
      sha1.update(piece as Buffer);
      sha256.update(piece as Buffer);
    }
    const [hash, hash2] = [sha1.digest(), sha256.digest()];
    const rule = ruleFor(file);
    if (!rule.omit) files[file] = rule.optional ? { hash, optional: true } : hash;
    const rule2 = rule2For(file);
    if (!rule2.omit) files2[file] = rule2.optional ? { hash2, optional: true } : { hash2 };
  }
  const list = Buffer.from(buildPlist({ files, files2, rules: RULES, rules2: RULES2 }));
  await fs.mkdir(path.join(folder, '_CodeSignature'));
  await fs.writeFile(path.join(folder, '_CodeSignature', 'CodeResources'), list);
  return list;
}

/** Every file in a folder: its name as an iPhone reads it, with / on Windows too, and where it is on this disk. */
async function walkDir(dir: string, prefix = ''): Promise<Array<[name: string, place: string]>> {
  const results: Array<[string, string]> = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const name = `${prefix}${nameInApp(entry.name)}`;
    const place = path.join(dir, entry.name);
    if (entry.isDirectory()) results.push(...await walkDir(place, `${name}/`));
    else if (entry.isFile()) results.push([name, place]);
  }
  return results;
}
