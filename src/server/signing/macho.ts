// ─── Programs ───────────────────────────────────────────────────────
// Reads what a signer has to know about a program or library for an iPhone (Mach-O),
// and says where a new signature goes.
//
// The file comes from a stranger. readPrograms is the only place that takes numbers
// out of it. It holds each one against the real length of the file, and hands on only
// what fits. Nobody else reads a number from a program.

import fs from 'node:fs/promises';
import { SigningError } from '../utils/errors';

// ─── Constants ──────────────────────────────────────────────────────

/** How a program for one kind of processor begins. An iPhone starts no other form. */
export const MH_MAGIC = 0xfeedface;       // 32-bit
export const MH_MAGIC_64 = 0xfeedfacf;    // 64-bit

/** How a file with programs for several kinds of processor begins. The files of Java do too. */
export const FAT_MAGIC = 0xcafebabe;
export const FAT_MAGIC_64 = 0xcafebabf;
const FIRST_JAVA_VERSION = 45;

/** What kind of file it is */
export const MH_EXECUTE = 0x2;
export const MH_DYLIB = 0x6;
export const MH_BUNDLE = 0x8;

/** Load command types */
export const LC_SEGMENT = 0x01;
export const LC_SEGMENT_64 = 0x19;
export const LC_CODE_SIGNATURE = 0x1d;
/** Both say which part of a program is locked for one App Store account. */
const LC_ENCRYPTION_INFO = 0x21;
const LC_ENCRYPTION_INFO_64 = 0x2c;
/** Says which system a program is for. Older programs have one of the four below instead. */
export const LC_BUILD_VERSION = 0x32;

/** The systems of Apple, as LC_BUILD_VERSION numbers them. An iPhone and the simulator of it are two. */
export const PLATFORM_IOS = 2;
const OLDER_VERSION_COMMANDS: Record<number, number> = { 0x24: 1, 0x25: PLATFORM_IOS, 0x2f: 3, 0x30: 4 };

/** CPU types */
export const CPU_TYPE_ARM64 = 0x0100000c;
const CPU_TYPE_ARM = 0x0000000c;

/** More kinds of processor than Apple ever put into one file. */
const MOST_PROGRAMS = 20;
/** The largest one Apple's own tools take: 2 to the power of 15. */
const LARGEST_ALIGNMENT = 15;
/** Real ones need some ten thousand bytes. They are the only part of a program that is held in memory. */
const LONGEST_COMMANDS = 1024 * 1024;

const STATIC_LIBRARY = '!<arch>\n';

// ─── Types ──────────────────────────────────────────────────────────

/** A program for one kind of processor. Every number in here fits the file. */
export interface Program {
  /** Where it is in the file. */
  offset: number;
  size: number;
  /** Its place in a file with several is a multiple of 2 to the power of this. */
  alignment: number;
  cpu: number;
  type: number;
  /** Which systems it says it is for. Many say nothing. */
  platforms: number[];
  /** Whether it only runs for the App Store account it was loaded with. */
  isLocked: boolean;
  is64: boolean;
  /** A copy of its beginning, with all load commands. All places below that start with `at` are in here. */
  head: Buffer;
  /** Where its old signature is, counted from its own beginning. */
  signature: { at: number; offset: number; size: number } | null;
  text: Segment | null;
  /** The last segment, which holds the signature. */
  last: Segment | null;
  /** Whether one more load command fits in, to name a first signature. */
  hasRoom: boolean;
}

export interface Segment { at: number; name: string; offset: number; size: number }

export interface ProgramFile {
  /** One for each kind of processor. None in a library that was built into the app: a phone never loads this copy. */
  programs: Program[];
  /** A copy of the table that says where each one is. Null in a file with a single program. */
  table: Buffer | null;
}

// ─── Reading ────────────────────────────────────────────────────────

export const damaged = () => new SigningError('PROGRAM_BROKEN', 'Its program is damaged. Download the app file again.');

function need(fits: boolean): asserts fits {
  if (!fits) throw damaged();
}

/** Reads some bytes of the file. There have to be that many. */
type Read = (offset: number, length: number) => Promise<Buffer>;

/** The programs in a file. Null when it is no program. One that is damaged is an error. */
export async function readPrograms(source: string | Buffer): Promise<ProgramFile | null> {
  if (Buffer.isBuffer(source)) {
    return readAll(source.length, async (offset, length) => {
      need(offset + length <= source.length);
      return Buffer.from(source.subarray(offset, offset + length));
    });
  }
  const file = await fs.open(source);
  try {
    const { size } = await file.stat();
    return await readAll(size, async (offset, length) => {
      need(offset + length <= size);
      const { bytesRead, buffer } = await file.read(Buffer.alloc(length), 0, length, offset);
      need(bytesRead === length);
      return buffer;
    });
  } finally {
    await file.close();
  }
}

async function readAll(fileSize: number, read: Read): Promise<ProgramFile | null> {
  const start = await read(0, Math.min(8, fileSize));
  if (start.toString('latin1') === STATIC_LIBRARY) return { programs: [], table: null };
  if (start.length < 4) return null;
  if ([MH_MAGIC, MH_MAGIC_64].includes(start.readUInt32LE(0))) return { programs: [await readProgram(0, fileSize, 0, read)], table: null };

  const kind = start.readUInt32BE(0);
  if (kind !== FAT_MAGIC && kind !== FAT_MAGIC_64) return null;
  need(start.length === 8);
  const count = start.readUInt32BE(4);
  if (kind === FAT_MAGIC && count >= FIRST_JAVA_VERSION) return null;
  need(count >= 1 && count <= MOST_PROGRAMS);

  const table = await read(0, 8 + count * tableEntry(kind));
  const places = Array.from({ length: count }, (_, index) => {
    const at = 8 + index * tableEntry(kind) + 8;
    return kind === FAT_MAGIC_64
      ? { offset: wide(table.readBigUInt64BE(at)), size: wide(table.readBigUInt64BE(at + 8)), alignment: table.readUInt32BE(at + 16) }
      : { offset: table.readUInt32BE(at), size: table.readUInt32BE(at + 4), alignment: table.readUInt32BE(at + 8) };
  });
  let end = table.length;
  for (const { offset, size, alignment } of [...places].sort((a, b) => a.offset - b.offset)) {
    need(alignment <= LARGEST_ALIGNMENT && offset % 2 ** alignment === 0);
    need(offset >= end && offset + size <= fileSize);
    end = offset + size;
  }

  const programs: Program[] = [];
  let builtIn = 0;
  for (const { offset, size, alignment } of places) {
    if ((await read(offset, Math.min(8, size))).toString('latin1') === STATIC_LIBRARY) builtIn++;
    else programs.push(await readProgram(offset, size, alignment, read));
  }
  need(builtIn === 0 || programs.length === 0);
  return { programs, table };
}

const tableEntry = (kind: number) => (kind === FAT_MAGIC_64 ? 32 : 20);

function wide(value: bigint): number {
  need(value <= BigInt(Number.MAX_SAFE_INTEGER));
  return Number(value);
}

async function readProgram(offset: number, size: number, alignment: number, read: Read): Promise<Program> {
  need(size >= 28);
  const start = await read(offset, 28);
  const is64 = start.readUInt32LE(0) === MH_MAGIC_64;
  need(is64 || start.readUInt32LE(0) === MH_MAGIC);
  const headerSize = is64 ? 32 : 28;
  const commands = start.readUInt32LE(16);
  const length = start.readUInt32LE(20);
  need(length <= LONGEST_COMMANDS && headerSize + length <= size);
  const head = await read(offset, headerSize + length);

  const segments: Segment[] = [];
  const platforms: number[] = [];
  let isLocked = false;
  let signature: Program['signature'] = null;
  let firstSection = size;
  let at = headerSize;
  for (let index = 0; index < commands; index++) {
    need(at + 8 <= head.length);
    const command = head.readUInt32LE(at);
    const commandSize = head.readUInt32LE(at + 4);
    need(commandSize >= 8 && at + commandSize <= head.length);
    if (command === LC_SEGMENT || command === LC_SEGMENT_64) {
      const isWide = command === LC_SEGMENT_64;
      const [fixed, each] = isWide ? [72, 80] : [56, 68];
      need(commandSize >= fixed);
      const sections = head.readUInt32LE(at + fixed - 8);
      need(fixed + sections * each <= commandSize);
      const segment = {
        at,
        name: head.toString('latin1', at + 8, at + 24).replace(/\0.*$/s, ''),
        offset: isWide ? wide(head.readBigUInt64LE(at + 40)) : head.readUInt32LE(at + 32),
        size: isWide ? wide(head.readBigUInt64LE(at + 48)) : head.readUInt32LE(at + 36),
      };
      need(segment.offset + segment.size <= size);
      segments.push(segment);
      for (let section = 0; section < sections; section++) {
        const place = head.readUInt32LE(at + fixed + section * each + (isWide ? 48 : 40));
        if (place > 0) firstSection = Math.min(firstSection, place);
      }
    } else if (command === LC_CODE_SIGNATURE) {
      need(commandSize >= 16 && !signature);
      signature = { at, offset: head.readUInt32LE(at + 8), size: head.readUInt32LE(at + 12) };
    } else if (command === LC_BUILD_VERSION) {
      need(commandSize >= 24);
      platforms.push(head.readUInt32LE(at + 8));
    } else if (command in OLDER_VERSION_COMMANDS) {
      platforms.push(OLDER_VERSION_COMMANDS[command]);
    } else if (command === LC_ENCRYPTION_INFO || command === LC_ENCRYPTION_INFO_64) {
      need(commandSize >= 20);
      isLocked ||= head.readUInt32LE(at + 16) !== 0;
    }
    at += commandSize;
  }

  const last = segments.find(({ name }) => name === '__LINKEDIT') ?? null;
  if (signature) {
    need(signature.offset >= head.length && signature.offset + signature.size <= size);
    // All that comes before it stays. So nothing else may lie in it or after it.
    const { offset: end } = signature;
    need(segments.every((segment) => (segment === last ? segment.offset <= end : segment.size === 0 || segment.offset + segment.size <= end)));
  }
  return {
    offset, size, alignment, is64, head, signature, last, platforms, isLocked,
    cpu: start.readUInt32LE(4),
    type: start.readUInt32LE(12),
    text: segments.find(({ name }) => name === '__TEXT') ?? null,
    // Nothing may use what lies between the commands and the first section. codesign takes it too,
    // also when a tool that took out an old signature left the rest of its command there.
    hasRoom: at === head.length && head.length + 16 <= firstSection,
  };
}

/** Whether an iPhone or iPad can start it: no library, and not for a simulator or a Mac. */
export function isForPhone({ type, cpu, platforms }: Program): boolean {
  return type === MH_EXECUTE && (cpu === CPU_TYPE_ARM64 || cpu === CPU_TYPE_ARM)
    && (platforms.length === 0 || platforms.includes(PLATFORM_IOS));
}

// ─── A Place for the Signature ──────────────────────────────────────

const roundUp = (value: number, step: number) => Math.ceil(value / step) * step;

/** How much of a program stays: all but its old signature, filled up to where the new one begins. */
export function codeSize(program: Program): number {
  return roundUp(program.signature?.offset ?? program.size, 16);
}

/**
 * Many programs were never signed. Those get one more load command, and need room for it.
 * Without room Apple's codesign writes over the code and calls the result valid.
 */
export function needRoomForSignature({ signature, hasRoom }: Program): void {
  if (!signature && !hasRoom) {
    throw new SigningError('NO_ROOM_FOR_SIGNATURE', 'It was never signed, and its program has no room for a signature. An iPhone would not start it. Ask the people who made the app for a signed file.');
  }
}

/**
 * The beginning of the program with the place and size of its new signature in it. The
 * last segment then reaches to the end of that.
 */
export function headFor(program: Program, signatureSize: number): Buffer {
  needRoomForSignature(program);
  const offset = codeSize(program);
  const end = offset + signatureSize;
  need(end <= 0xffffffff);
  const head = program.signature ? Buffer.from(program.head) : Buffer.concat([program.head, Buffer.alloc(16)]);
  const at = program.signature?.at ?? program.head.length;
  if (!program.signature) {
    head.writeUInt32LE(LC_CODE_SIGNATURE, at);
    head.writeUInt32LE(16, at + 4);
    head.writeUInt32LE(head.readUInt32LE(16) + 1, 16);
    head.writeUInt32LE(head.readUInt32LE(20) + 16, 20);
  }
  head.writeUInt32LE(offset, at + 8);
  head.writeUInt32LE(signatureSize, at + 12);
  if (program.last) {
    const { at: place, offset: from } = program.last;
    if (head.readUInt32LE(place) === LC_SEGMENT_64) {
      head.writeBigUInt64LE(BigInt(roundUp(end - from, 0x4000)), place + 32);
      head.writeBigUInt64LE(BigInt(end - from), place + 48);
    } else {
      head.writeUInt32LE(roundUp(end - from, 0x1000), place + 28);
      head.writeUInt32LE(end - from, place + 36);
    }
  }
  return head;
}

/** Where each program goes in the new file, and the table that says so. They are longer or shorter than before. */
export function placePrograms(file: ProgramFile, sizes: number[]): { table: Buffer; offsets: number[] } {
  if (!file.table) return { table: Buffer.alloc(0), offsets: [0] };
  const table = Buffer.from(file.table);
  const kind = table.readUInt32BE(0);
  let end = table.length;
  const offsets = file.programs.map(({ alignment }, index) => {
    const offset = roundUp(end, 2 ** alignment);
    end = offset + sizes[index];
    const at = 8 + index * tableEntry(kind) + 8;
    if (kind === FAT_MAGIC_64) {
      table.writeBigUInt64BE(BigInt(offset), at);
      table.writeBigUInt64BE(BigInt(sizes[index]), at + 8);
    } else {
      need(end <= 0xffffffff);
      table.writeUInt32BE(offset, at);
      table.writeUInt32BE(sizes[index], at + 4);
    }
    return offset;
  });
  return { table, offsets };
}
