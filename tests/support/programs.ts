// Made-up programs for an iPhone, as small as they can be, for the tests of the signers.

/** Where the numbers of a program made by `realProgram` are, to break one of them. */
export const PLACES = {
  commands: 16, commandBytes: 20, firstCommandSize: 36, sections: 96,
  lastSegmentOffset: 224, lastSegmentSize: 232, signatureOffset: 264, signatureSize: 268,
};

/** A program with its first section at this place, and with or without a signature. */
export function realProgram(signed: boolean, firstSection = 4096): Buffer {
  const commands = signed ? 3 : 2;
  const buf = Buffer.alloc(16384 + 96 + (signed ? 32 : 0));
  const put = (at: number, ...words: number[]) => words.forEach((word, index) => buf.writeUInt32LE(word, at + index * 4));
  put(0, 0xfeedfacf, 0x0100000c, 0, 2, commands, 152 + 72 + (signed ? 16 : 0));
  put(32, 0x19, 152); buf.write('__TEXT', 40); buf.writeBigUInt64LE(16384n, 64); buf.writeBigUInt64LE(16384n, 80); put(88, 5, 5, 1);
  buf.write('__text', 104); put(152, firstSection);
  put(184, 0x19, 72); buf.write('__LINKEDIT', 192); buf.writeBigUInt64LE(16384n, 216); buf.writeBigUInt64LE(16384n, 224); buf.writeBigUInt64LE(BigInt(buf.length - 16384), 232); put(240, 1, 1);
  if (signed) put(256, 0x1d, 16, 16384 + 96, 32);
  return buf;
}

/** The same with one number changed. A bigint is written in 8 bytes. */
export function brokenProgram(change: Partial<Record<keyof typeof PLACES, number | bigint>>, base = realProgram(true)): Buffer {
  const buf = Buffer.from(base);
  for (const [name, value] of Object.entries(change)) {
    const at = PLACES[name as keyof typeof PLACES];
    if (typeof value === 'bigint') buf.writeBigUInt64LE(value, at); else buf.writeUInt32LE(value, at);
  }
  return buf;
}

/** The same for another processor, of another kind, or with more to say about itself: each of `says` is one more load command. */
export function programThat({ cpu = 0x0100000c, type = 2, says = [] as number[][] }, base = realProgram(true)): Buffer {
  const buf = Buffer.from(base);
  buf.writeUInt32LE(cpu, 4);
  buf.writeUInt32LE(type, 12);
  for (const [command, ...words] of says) {
    const at = 32 + buf.readUInt32LE(PLACES.commandBytes);
    [command, 8 + words.length * 4, ...words].forEach((word, index) => buf.writeUInt32LE(word, at + index * 4));
    buf.writeUInt32LE(buf.readUInt32LE(PLACES.commands) + 1, PLACES.commands);
    buf.writeUInt32LE(at - 32 + 8 + words.length * 4, PLACES.commandBytes);
  }
  return buf;
}

/** For a system of Apple, by its number: 1 is a Mac, 2 an iPhone, 4 a watch, 7 the simulator of an iPhone. */
export const forSystem = (platform: number, cpu?: number): Buffer => programThat({ cpu, says: [[0x32, platform, 0x110000, 0x110000, 0]] });
export const INTEL = 0x01000007;
export const WATCH = 0x0200000c;
/** As the App Store hands it out. */
export const lockedProgram = (): Buffer => programThat({ says: [[0x2c, 4096, 8192, 1, 0]] });

/** Several programs in one file. `places` says what the table claims instead of the truth. */
export function manyProcessors(programs: Buffer[], places: Array<{ offset?: number; size?: number; alignment?: number }> = [], count = programs.length): Buffer {
  const table = Buffer.alloc(8 + programs.length * 20);
  table.writeUInt32BE(0xcafebabe, 0);
  table.writeUInt32BE(count, 4);
  const parts: Buffer[] = [table];
  let end = table.length;
  programs.forEach((program, index) => {
    const offset = Math.ceil(end / 0x4000) * 0x4000;
    const { offset: named = offset, size = program.length, alignment = 14 } = places[index] ?? {};
    [0x0100000c, index * 2, named, size, alignment].forEach((word, field) => table.writeUInt32BE(word, 8 + index * 20 + field * 4));
    parts.push(Buffer.alloc(offset - end), program);
    end = offset + program.length;
  });
  return Buffer.concat(parts);
}

/** One file for two processors, the first with a signature and the second without. */
export const twoProcessors = manyProcessors([realProgram(true), realProgram(false)]);
