// ─── Apple Code Signature Structures ────────────────────────────────
// Pure TypeScript implementation of Apple's code signing blob formats.
// These are the binary structures embedded in Mach-O binaries for
// code signature validation.
//
// Reference: Apple's `Security/CSCommon.h` and `codesign` source code.
// The structures are big-endian (network byte order).

import crypto from 'node:crypto';
import forge from 'node-forge';
import { buildPlist } from '../utils/plist';
import { SigningError } from '../utils/errors';

// ─── Magic Numbers ──────────────────────────────────────────────────

export const CSMAGIC_REQUIREMENT = 0xfade0c00;
export const CSMAGIC_REQUIREMENTS = 0xfade0c01;
export const CSMAGIC_CODEDIRECTORY = 0xfade0c02;
export const CSMAGIC_EMBEDDED_SIGNATURE = 0xfade0cc0;
export const CSMAGIC_DETACHED_SIGNATURE = 0xfade0cc1;
export const CSMAGIC_BLOBWRAPPER = 0xfade0b01;
export const CSMAGIC_ENTITLEMENTS = 0xfade7171;
export const CSMAGIC_ENTITLEMENTS_DER = 0xfade7172;

// Slot types within the SuperBlob
export const CSSLOT_CODEDIRECTORY = 0;
export const CSSLOT_INFOSLOT = 1;
export const CSSLOT_REQUIREMENTS = 2;
export const CSSLOT_RESOURCEDIR = 3;  // _CodeSignature/CodeResources
export const CSSLOT_APPLICATION = 4;
export const CSSLOT_ENTITLEMENTS = 5;
export const CSSLOT_ENTITLEMENTS_DER = 7;
export const CSSLOT_ALTERNATE_CODEDIRECTORIES = 0x1000; // + index
export const CSSLOT_SIGNATURESLOT = 0x10000;

// Hash types
export const CS_HASHTYPE_SHA1 = 1;
export const CS_HASHTYPE_SHA256 = 2;
export const CS_HASHTYPE_SHA256_TRUNCATED = 3;
export const CS_HASHTYPE_SHA384 = 4;

// CodeDirectory version
export const CS_SUPPORTSSCATTER = 0x20100;
export const CS_SUPPORTSTEAMID = 0x20200;
export const CS_SUPPORTSCODELIMIT64 = 0x20300;
export const CS_SUPPORTSEXECSEG = 0x20400;
export const CS_SUPPORTSRUNTIME = 0x20500;
export const CS_SUPPORTSLINKAGE = 0x20600;

// Code signing flags
export const CS_ADHOC = 0x0002;
export const CS_GET_TASK_ALLOW = 0x0004;
export const CS_LINKER_SIGNED = 0x20000;

// Flags for the program segment
export const CS_EXECSEG_MAIN_BINARY = 0x1;
export const CS_EXECSEG_ALLOW_UNSIGNED = 0x10;

// How much of the program each checksum covers, the same as codesign
export const CS_PAGE_SIZE = 4096;

// ─── Types ──────────────────────────────────────────────────────────

export interface CodeDirectoryParams {
  /** Identifier string (usually the bundle ID) */
  identifier: string;
  /** Team ID, where the certificate names one */
  teamId?: string;
  /** SHA-1 or SHA-256 */
  hashType: number;
  /** Total size of the executable to hash (code limit) */
  codeLimit: number;
  /** Page size (usually 4096) */
  pageSize: number;
  /** Executable segment base offset */
  execSegBase?: number;
  /** Executable segment limit */
  execSegLimit?: number;
  /** Executable segment flags */
  execSegFlags?: number;
  /** Code hashes (one per page), one after the other */
  codeHashes: Buffer;
  /** Special slot hashes (info.plist, requirements, resources, entitlements, etc.) */
  specialHashes: Map<number, Buffer>;
  /** Code signing flags */
  flags?: number;
}

export interface BlobIndex {
  type: number;
  offset: number;
}

// ─── Blob Builders ──────────────────────────────────────────────────

/**
 * Build a CodeDirectory blob.
 * This is the core structure that contains page hashes and metadata.
 */
export function buildCodeDirectory(params: CodeDirectoryParams): Buffer {
  const {
    identifier,
    teamId,
    hashType,
    codeLimit,
    pageSize,
    codeHashes,
    specialHashes,
    flags = 0,
    execSegBase = 0,
    execSegLimit = 0,
    execSegFlags = 0,
  } = params;

  const hashSize = hashType === CS_HASHTYPE_SHA1 ? 20 : 32;
  const pageShift = Math.log2(pageSize);
  const version = CS_SUPPORTSEXECSEG; // 0x20400 — supports exec segment

  // Special slots: negative indices (-1 = info, -2 = requirements, etc.)
  const maxSpecialSlot = specialHashes.size > 0
    ? Math.max(...Array.from(specialHashes.keys()))
    : 0;

  const nSpecialSlots = maxSpecialSlot;
  const nCodeSlots = codeHashes.length / hashSize;

  // Encode strings
  const identBytes = Buffer.from(identifier, 'utf8');
  const teamIdBytes = Buffer.from(teamId ? `${teamId}\0` : '', 'utf8');

  // Calculate offsets — per Apple CodeDirectory spec:
  //   [header][ident\0][special hash N]...[special hash 1][code hash 0]...[code hash N][teamId\0]
  //   hashOffset points to code hash 0 (i.e. AFTER all special slot hashes).
  //   Special slot N is stored at (hashOffset - N * hashSize).
  const headerSize = 88; // CodeDirectory v0x20400 fixed header
  const identOffset = headerSize;
  const specialHashesStart = identOffset + identBytes.length + 1; // +1 for null terminator
  const hashOffset = specialHashesStart + (nSpecialSlots * hashSize); // points to code hash 0
  const codeHashesStart = hashOffset;
  const teamIdOffset = codeHashesStart + (nCodeSlots * hashSize);
  const totalSize = teamIdOffset + teamIdBytes.length;

  const buf = Buffer.alloc(totalSize, 0);

  // Write header
  buf.writeUInt32BE(CSMAGIC_CODEDIRECTORY, 0);
  buf.writeUInt32BE(totalSize, 4);
  buf.writeUInt32BE(version, 8);
  buf.writeUInt32BE(flags, 12);
  buf.writeUInt32BE(hashOffset, 16);       // hashOffset (start of code hashes, after special)
  buf.writeUInt32BE(identOffset, 20);       // identOffset
  buf.writeUInt32BE(nSpecialSlots, 24);
  buf.writeUInt32BE(nCodeSlots, 28);
  buf.writeUInt32BE(codeLimit, 32);
  buf.writeUInt8(hashSize, 36);
  buf.writeUInt8(hashType, 37);
  buf.writeUInt8(0, 38);                    // platform
  buf.writeUInt8(pageShift, 39);
  buf.writeUInt32BE(0, 40);                 // spare2
  // scatter offset (0 = none)
  buf.writeUInt32BE(0, 44);
  // team ID offset
  buf.writeUInt32BE(teamId ? teamIdOffset : 0, 48);
  // spare3
  buf.writeUInt32BE(0, 52);
  // code limit 64
  buf.writeBigUInt64BE(BigInt(codeLimit), 56);
  // exec seg base
  buf.writeBigUInt64BE(BigInt(execSegBase), 64);
  // exec seg limit
  buf.writeBigUInt64BE(BigInt(execSegLimit), 72);
  // exec seg flags
  buf.writeBigUInt64BE(BigInt(execSegFlags), 80);

  // Write identifier string (null-terminated)
  identBytes.copy(buf, identOffset);
  buf.writeUInt8(0, identOffset + identBytes.length);

  // Write special slot hashes (negative indices mapped to positive positions)
  // Slot -N is stored at (hashOffset - N * hashSize)
  for (const [slot, hash] of specialHashes) {
    if (slot > 0 && slot <= nSpecialSlots) {
      // Special slots are stored before the hash offset
      const slotOffset = hashOffset - (slot * hashSize);
      hash.copy(buf, slotOffset, 0, hashSize);
    }
  }

  // Write code hashes
  codeHashes.copy(buf, codeHashesStart);

  // Write team ID (null-terminated)
  teamIdBytes.copy(buf, teamIdOffset);

  return buf;
}

/**
 * Build an entitlements blob (CSMAGIC_ENTITLEMENTS).
 */
export function buildEntitlementsBlob(entitlementsPlist: string): Buffer {
  const plistBytes = Buffer.from(entitlementsPlist, 'utf8');
  const totalSize = 8 + plistBytes.length;
  const buf = Buffer.alloc(totalSize);

  buf.writeUInt32BE(CSMAGIC_ENTITLEMENTS, 0);
  buf.writeUInt32BE(totalSize, 4);
  plistBytes.copy(buf, 8);

  return buf;
}

function der(tag: number, content: Buffer): Buffer {
  const { length } = content;
  if (length < 0x80) return Buffer.concat([Buffer.from([tag, length]), content]);
  // DER wants the shortest form, so no zero byte in front.
  const digits = length.toString(16);
  const size = Buffer.from(digits.length % 2 ? `0${digits}` : digits, 'hex');
  return Buffer.concat([Buffer.from([tag, 0x80 | size.length]), size, content]);
}

function derValue(value: unknown): Buffer {
  if (typeof value === 'boolean') return der(0x01, Buffer.from([value ? 0xff : 0]));
  if (typeof value === 'string') return der(0x0c, Buffer.from(value));
  if (typeof value === 'number' && Number.isInteger(value)) {
    const integer = forge.asn1.integerToDer(value).getBytes();
    return der(0x02, Buffer.from(integer, 'binary'));
  }
  if (Array.isArray(value)) return der(0x30, Buffer.concat(value.map(derValue)));
  if (value && Object.getPrototypeOf(value) === Object.prototype) return derDictionary(value as Record<string, unknown>);
  throw new SigningError('ENTITLEMENT_NOT_KNOWN', 'The profile from Apple allows something in a form SideLink does not know.');
}

function derDictionary(values: Record<string, unknown>): Buffer {
  const keys = Object.keys(values).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  return der(0xb0, Buffer.concat(keys.map((key) => der(0x30, Buffer.concat([der(0x0c, Buffer.from(key)), derValue(values[key])])))));
}

/**
 * The same entitlements in DER, the form iOS 15 and later go by. Without it they
 * ignore the other one. codesign writes these bytes too.
 */
export function buildDEREntitlementsBlob(entitlements: Record<string, unknown>): Buffer {
  const content = der(0x70, Buffer.concat([der(0x02, Buffer.from([1])), derDictionary(entitlements)]));
  const head = Buffer.alloc(8);
  head.writeUInt32BE(CSMAGIC_ENTITLEMENTS_DER, 0);
  head.writeUInt32BE(8 + content.length, 4);
  return Buffer.concat([head, content]);
}

/**
 * Build an empty requirements blob.
 * Most sideloaded apps use empty requirements.
 */
export function buildEmptyRequirements(): Buffer {
  const buf = Buffer.alloc(12);
  buf.writeUInt32BE(CSMAGIC_REQUIREMENTS, 0);
  buf.writeUInt32BE(12, 4);  // total size
  buf.writeUInt32BE(0, 8);   // count = 0
  return buf;
}

/**
 * Build a BlobWrapper for CMS signature data.
 */
export function buildBlobWrapper(signatureData: Buffer): Buffer {
  const totalSize = 8 + signatureData.length;
  const buf = Buffer.alloc(totalSize);

  buf.writeUInt32BE(CSMAGIC_BLOBWRAPPER, 0);
  buf.writeUInt32BE(totalSize, 4);
  signatureData.copy(buf, 8);

  return buf;
}

/**
 * Build a SuperBlob (EmbeddedSignature) containing all the sub-blobs.
 * This is the top-level structure that contains CodeDirectory,
 * Requirements, Entitlements, and the CMS signature.
 */
export function buildSuperBlob(blobs: Map<number, Buffer>): Buffer {
  // Sort blobs by slot type
  const sortedSlots = Array.from(blobs.entries()).sort(([a], [b]) => a - b);
  const count = sortedSlots.length;

  // Header: magic(4) + length(4) + count(4)
  // Index: count * (type(4) + offset(4))
  const headerSize = 12 + (count * 8);

  // Calculate total size
  let totalSize = headerSize;
  for (const [, blob] of sortedSlots) {
    totalSize += blob.length;
  }

  const buf = Buffer.alloc(totalSize);

  // Write header
  buf.writeUInt32BE(CSMAGIC_EMBEDDED_SIGNATURE, 0);
  buf.writeUInt32BE(totalSize, 4);
  buf.writeUInt32BE(count, 8);

  // Write index and blobs
  let blobOffset = headerSize;
  let indexOffset = 12;

  for (const [slotType, blob] of sortedSlots) {
    // Write index entry
    buf.writeUInt32BE(slotType, indexOffset);
    buf.writeUInt32BE(blobOffset, indexOffset + 4);
    indexOffset += 8;

    // Write blob data
    blob.copy(buf, blobOffset);
    blobOffset += blob.length;
  }

  return buf;
}

// ─── CMS Signature ──────────────────────────────────────────────────

const { asn1, pki: { oids } } = forge;
const { UNIVERSAL, CONTEXT_SPECIFIC } = asn1.Class;
const list = (...items: forge.asn1.Asn1[]) => asn1.create(UNIVERSAL, asn1.Type.SEQUENCE, true, items);
const set = (...items: forge.asn1.Asn1[]) => asn1.create(UNIVERSAL, asn1.Type.SET, true, items);
const numbered = (...items: forge.asn1.Asn1[]) => asn1.create(CONTEXT_SPECIFIC, 0, true, items);
const oid = (id: string) => asn1.create(UNIVERSAL, asn1.Type.OID, false, asn1.oidToDer(id).getBytes());
const bytes = (data: Buffer) => asn1.create(UNIVERSAL, asn1.Type.OCTETSTRING, false, data.toString('binary'));
const version = () => asn1.create(UNIVERSAL, asn1.Type.INTEGER, false, asn1.integerToDer(1).getBytes());
const algorithm = (id: string) => list(oid(id), asn1.create(UNIVERSAL, asn1.Type.NULL, false, ''));
const toBuffer = (value: forge.asn1.Asn1) => Buffer.from(asn1.toDer(value).getBytes(), 'binary');

/**
 * Create a CMS (PKCS#7) signature over the CodeDirectory. It says the same as the
 * one codesign makes, with the two statements about the checksum that only Apple
 * knows. node-forge cannot write those, so this puts the parts together itself.
 */
export function createCMSSignature(
  codeDirectoryData: Buffer,
  certPem: string,
  privateKeyPem: string,
  issuersPem: string[] = [],
): Buffer {
  const hash = crypto.createHash('sha256').update(codeDirectoryData).digest();
  // The phone needs all of them to follow the signature up to Apple's root.
  const certificates = [certPem, ...issuersPem].map((pem) => asn1.fromDer(new crypto.X509Certificate(pem).raw.toString('binary')));
  const [, serial, , issuer] = (certificates[0].value as forge.asn1.Asn1[])[0].value as forge.asn1.Asn1[];

  const says = (id: string, value: forge.asn1.Asn1) => list(oid(id), set(value));
  // DER wants the shortest first.
  const statements = [
    says(oids.contentType, oid(oids.data)),
    says(oids.signingTime, asn1.create(UNIVERSAL, asn1.Type.UTCTIME, false, asn1.dateToUtcTime(new Date()))),
    says(oids.messageDigest, bytes(hash)),
    says('1.2.840.113635.100.9.2', list(oid(oids.sha256), bytes(hash))),
    says('1.2.840.113635.100.9.1', bytes(Buffer.from(buildPlist({ cdhashes: [hash.subarray(0, 20)] })))),
  ];
  const signature = crypto.sign('sha256', toBuffer(set(...statements)), privateKeyPem);

  return buildBlobWrapper(toBuffer(list(oid(oids.signedData), numbered(list(
    version(),
    set(algorithm(oids.sha256)),
    list(oid(oids.data)),
    numbered(...certificates),
    set(list(version(), list(issuer, serial), algorithm(oids.sha256), numbered(...statements), algorithm(oids.rsaEncryption), bytes(signature))),
  )))));
}

/**
 * Create an ad-hoc signature (no CMS, just CodeDirectory hash).
 * Used when no signing identity is available.
 */
export function createAdHocSignature(): Buffer {
  // Ad-hoc: empty CMS wrapper
  return buildBlobWrapper(Buffer.alloc(0));
}

// ─── Hash Utilities ─────────────────────────────────────────────────

/**
 * Compute a hash for a special slot (Info.plist, CodeResources, etc.).
 */
export function computeSpecialSlotHash(data: Buffer, hashType: number): Buffer {
  const algorithm = hashType === CS_HASHTYPE_SHA1 ? 'sha1' : 'sha256';
  return crypto.createHash(algorithm).update(data).digest();
}

/** The SHA-256 of each page of a program, taken while its bytes go by in pieces of any size. */
export class PageHashes {
  private readonly hashes: Buffer;
  private done = 0;
  private page = crypto.createHash('sha256');
  private filled = 0;

  constructor(codeSize: number) {
    this.hashes = Buffer.alloc(Math.ceil(codeSize / CS_PAGE_SIZE) * 32);
  }

  add(piece: Buffer): void {
    for (let start = 0; start < piece.length;) {
      const part = piece.subarray(start, start + CS_PAGE_SIZE - this.filled);
      this.page.update(part);
      this.filled += part.length;
      start += part.length;
      if (this.filled === CS_PAGE_SIZE) this.finishPage();
    }
  }

  /** All of them, one after the other. */
  end(): Buffer {
    if (this.filled > 0) this.finishPage();
    return this.hashes;
  }

  private finishPage(): void {
    this.page.digest().copy(this.hashes, this.done);
    this.done += 32;
    this.page = crypto.createHash('sha256');
    this.filled = 0;
  }
}

/**
 * Format a hash as a hex string (for display/debugging).
 */
export function hashToHex(hash: Buffer): string {
  return hash.toString('hex');
}
