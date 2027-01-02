// The Node that npx sidelink brings to a Mac has a signature of SideLink's own.
// macOS asks everybody for the key again when that changes, so the last line of
// the first test may only change on purpose.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { buildBlobWrapper, buildEntitlementsBlob, buildSuperBlob } from '../src/server/signing/codesign-structures';

const { signNode } = require('../scripts/npx/sign-node.cjs');
const sha256 = (content: Buffer) => crypto.createHash('sha256').update(content).digest();
const CODE = Buffer.alloc(10_000, 'the program');
const SPACE = 6_000;

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-sign-node-')); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

/** As the Node project signs: named node, with a team, a certificate and a requirement. */
function officialNode(version = 0x20500) {
  const program = Buffer.from(CODE);
  program.writeUInt32LE(0xfeedfacf, 0);
  program.writeUInt32LE(2, 16);
  program.writeUInt32LE(0x32, 32); // some other command first
  program.writeUInt32LE(24, 36);
  program.writeUInt32LE(0x1d, 56);
  program.writeUInt32LE(16, 60);
  program.writeUInt32LE(program.length, 64);
  program.writeUInt32LE(SPACE, 68);

  const entitlements = buildEntitlementsBlob('<plist><dict><key>com.apple.security.cs.allow-jit</key><true/></dict></plist>');
  const requirements = Buffer.from('fade0c010000000c00000001', 'hex');
  const pages = [0, 4096, 8192].map((start) => sha256(program.subarray(start, start + 4096)));
  const special = [Buffer.alloc(32), Buffer.alloc(32), sha256(entitlements), Buffer.alloc(32), Buffer.alloc(32), sha256(requirements), Buffer.alloc(32)];
  const names = Buffer.from('node\0HX7739G8FX\0');
  const head = Buffer.alloc(96);
  const hashesAt = head.length + names.length + special.length * 32;
  [0xfade0c02, hashesAt + pages.length * 32, version, 0x10000, hashesAt, head.length, special.length, pages.length, program.length]
    .forEach((value, number) => head.writeUInt32BE(value, number * 4));
  head.set([32, 2, 0, 12], 36);
  head.writeUInt32BE(head.length + 5, 48);
  head.writeUInt32BE(0xf0000, 88);
  const signature = buildSuperBlob(new Map([
    [0, Buffer.concat([head, names, ...special, ...pages])], [2, requirements], [5, entitlements], [0x10000, buildBlobWrapper(Buffer.alloc(2_000, 'certificate'))],
  ]));
  const file = path.join(root, 'node');
  fs.writeFileSync(file, Buffer.concat([program, signature, Buffer.alloc(SPACE - signature.length)]));
  return { file, program, pages, entitlements };
}

it('says that it is SideLink, and changes nothing else', () => {
  const { file, program, pages, entitlements } = officialNode();
  signNode(file);
  const signed = fs.readFileSync(file);
  expect(signed.length).toBe(program.length + SPACE);
  expect(signed.subarray(0, program.length).equals(program)).toBe(true);

  const signature = signed.subarray(program.length);
  const at = (slot: number) => {
    const number = [0, 1, 2, 3].find((each) => signature.readUInt32BE(12 + each * 8) === slot)!;
    const start = signature.readUInt32BE(16 + number * 8);
    return signature.subarray(start, start + signature.readUInt32BE(start + 4));
  };
  const directory = at(0);
  const hashesAt = directory.readUInt32BE(16);
  expect(directory.readUInt32BE(12)).toBe(0x10002); // ad hoc, with the same protection as before
  expect(directory.toString('latin1', 96, 114)).toBe('com.sidelink.node\0');
  expect(directory.readUInt32BE(48)).toBe(0); // no team
  expect(directory.subarray(hashesAt).equals(Buffer.concat(pages))).toBe(true);
  expect(directory.subarray(hashesAt - 2 * 32, hashesAt - 32).equals(sha256(at(2)))).toBe(true);
  expect(directory.subarray(hashesAt - 5 * 32, hashesAt - 4 * 32).equals(sha256(entitlements))).toBe(true);
  expect(at(5).equals(entitlements)).toBe(true);
  expect(signature.includes('certificate')).toBe(false);
  expect(signature.includes('HX7739G8FX')).toBe(false);
  expect(sha256(directory).toString('hex').slice(0, 40)).toBe('b209db54bd896bb885f85b5ae69f538a803aa2b9');
});

it('stops at a Node that is signed in a way it does not know', () => {
  const { file } = officialNode(0x20600);
  expect(() => signNode(file)).toThrow('signed in another way');
});
