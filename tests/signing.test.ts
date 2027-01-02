// Signing Engine Unit Tests
import { describe, it, expect } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { brokenProgram, manyProcessors, realProgram, twoProcessors } from "./support/programs";

describe("Signing Strategy Selection", () => {
  it("auto selects native on macOS when codesign exists", async () => {
    const { resolveSigningStrategy } = await import("../src/server/signing");
    const result = await resolveSigningStrategy({
      strategy: "auto",
      platform: "darwin",
      hasCodesign: async () => true,
    });
    expect(result).toBe("native");
  });

  it("auto selects typescript when codesign is unavailable", async () => {
    const { resolveSigningStrategy } = await import("../src/server/signing");
    const result = await resolveSigningStrategy({
      strategy: "auto",
      platform: "darwin",
      hasCodesign: async () => false,
    });
    expect(result).toBe("typescript");
  });

  it("auto selects typescript on non-macOS", async () => {
    const { resolveSigningStrategy } = await import("../src/server/signing");
    const result = await resolveSigningStrategy({
      strategy: "auto",
      platform: "linux",
      hasCodesign: async () => true,
    });
    expect(result).toBe("typescript");
  });

  it("auto selects typescript on Windows", async () => {
    const { resolveSigningStrategy } = await import("../src/server/signing");
    const result = await resolveSigningStrategy({
      strategy: "auto",
      platform: "win32",
      hasCodesign: async () => true,
    });
    expect(result).toBe("typescript");
  });

  it("native strategy throws on non-macOS", async () => {
    const { resolveSigningStrategy } = await import("../src/server/signing");
    await expect(
      resolveSigningStrategy({
        strategy: "native",
        platform: "linux",
        hasCodesign: async () => true,
      }),
    ).rejects.toThrow(/works only on a Mac/);
  });
});

describe("Signing Constants and Utils", () => {
  it("STRIP_ENTITLEMENT arrays are non-empty", async () => {
    const { STRIP_ENTITLEMENT_PREFIXES, STRIP_ENTITLEMENT_KEYS } = await import("../src/server/signing/signing-utils");
    expect(STRIP_ENTITLEMENT_PREFIXES.length).toBeGreaterThan(0);
    expect(STRIP_ENTITLEMENT_KEYS.length).toBeGreaterThan(0);
  });

  it("buildSigningEntitlements filters dangerous keys", async () => {
    const { buildSigningEntitlements } = await import("../src/server/signing/signing-utils");
    const profile = {
      "com.apple.private.skip-library-validation": true,
      "com.apple.security.application-groups": ["group.x"],
      "beta-reports-active": true,
      "aps-environment": "development",
    };
    const result = buildSigningEntitlements(profile, "TEAM123", "com.test.app");
    expect(result["application-identifier"]).toBe("TEAM123.com.test.app");
    expect(result["com.apple.developer.team-identifier"]).toBe("TEAM123");
    expect(result["get-task-allow"]).toBe(true);
    expect(result).not.toHaveProperty("com.apple.private.skip-library-validation");
    expect(result).not.toHaveProperty("com.apple.security.application-groups");
    expect(result).not.toHaveProperty("beta-reports-active");
    expect(result["aps-environment"]).toBe("development");
  });

  it("buildSigningEntitlements applies overrides", async () => {
    const { buildSigningEntitlements } = await import("../src/server/signing/signing-utils");
    const result = buildSigningEntitlements({}, "T", "b", { custom: 42, "get-task-allow": false });
    expect(result.custom).toBe(42);
    expect(result["get-task-allow"]).toBe(false);
  });

  it("buildSigningEntitlements defaults keychain groups", async () => {
    const { buildSigningEntitlements } = await import("../src/server/signing/signing-utils");
    const result = buildSigningEntitlements({}, "T1", "com.x.y");
    expect(result["keychain-access-groups"]).toEqual(["T1.com.x.y"]);
  });
});

describe("Mach-O Parser", () => {
  it("exports expected constants", async () => {
    const m = await import("../src/server/signing/macho");
    expect(m.MH_MAGIC).toBe(0xfeedface);
    expect(m.MH_MAGIC_64).toBe(0xfeedfacf);
    expect(m.FAT_MAGIC).toBe(0xcafebabe);
    expect(m.LC_CODE_SIGNATURE).toBe(0x1d);
    expect(m.CPU_TYPE_ARM64).toBe(0x0100000c);
  });

  it("takes nothing for a program that is none", async () => {
    const { readPrograms } = await import("../src/server/signing/macho");
    // The third begins like a file with several programs, and is one of Java.
    for (const file of [Buffer.alloc(0), Buffer.alloc(2), Buffer.alloc(4), Buffer.from("a note"), Buffer.from("cafebabe00000034001d0a0006000f09", "hex")]) {
      expect(await readPrograms(file)).toBeNull();
    }
  });

  it("knows a library that was built into the app, also for several processors", async () => {
    const { readPrograms } = await import("../src/server/signing/macho");
    const library = Buffer.from("!<arch>\n and more");
    expect((await readPrograms(library))!.programs).toEqual([]);
    expect((await readPrograms(manyProcessors([library, library])))!.programs).toEqual([]);
  });

  it("reads the shortest program there is", async () => {
    const { readPrograms, codeSize, MH_MAGIC_64 } = await import("../src/server/signing/macho");
    const buf = Buffer.alloc(512);
    [MH_MAGIC_64, 0x0100000c, 0, 2].forEach((word, index) => buf.writeUInt32LE(word, index * 4));
    const { programs, table } = (await readPrograms(buf))!;
    expect(table).toBeNull();
    expect(programs).toHaveLength(1);
    expect(programs[0]).toMatchObject({ is64: true, type: 2, size: 512, signature: null });
    expect(codeSize(programs[0])).toBe(512);
  });

  it("finds the same in a file as in memory, for each processor", async () => {
    const { readPrograms } = await import("../src/server/signing/macho");
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "sidelink-programs-"));
    fs.writeFileSync(path.join(folder, "two"), twoProcessors);
    const found = (await readPrograms(path.join(folder, "two")))!;
    fs.rmSync(folder, { recursive: true });
    expect(found).toEqual(await readPrograms(twoProcessors));
    expect(found.programs.map(({ offset, signature, last }) => [offset, signature?.offset, last?.offset])).toEqual([[0x4000, 16480, 16384], [0xc000, undefined, 16384]]);
  });

  // Every number in a program can be a lie. None may lead to more memory, or past the end of the file.
  const huge = 0xffffffff;
  const [signed, unsigned] = [realProgram(true), realProgram(false)];
  const twice = (() => { const buf = brokenProgram({ commands: 4, commandBytes: 152 + 72 + 32 }); signed.copy(buf, 272, 256, 272); return buf; })();
  it.each<[string, Buffer]>([
    ["is cut off after the first word", signed.subarray(0, 4)],
    ["is cut off in its beginning", signed.subarray(0, 40)],
    ["is cut off at its end", signed.subarray(0, 16400)],
    ["names far too many commands", brokenProgram({ commands: huge })],
    ["names more commands than it has", brokenProgram({ commands: 4 })],
    ["has commands longer than the file", brokenProgram({ commandBytes: huge })],
    ["has commands that end too early", brokenProgram({ commandBytes: 160 })],
    ["has a command without any length", brokenProgram({ firstCommandSize: 0 })],
    ["has a command longer than all of them", brokenProgram({ firstCommandSize: huge })],
    ["has a segment too short for what it holds", brokenProgram({ firstCommandSize: 64 })],
    ["names far too many sections", brokenProgram({ sections: huge })],
    ["has a segment past its end", brokenProgram({ lastSegmentSize: 1n << 32n })],
    ["has a segment that begins past its end", brokenProgram({ lastSegmentOffset: 1n << 32n })],
    ["has a segment with a number no computer counts to", brokenProgram({ lastSegmentSize: (1n << 64n) - 1n })],
    ["has a signature 64 MB away", brokenProgram({ signatureOffset: 64 << 20 })],
    ["has a signature 4 GB away", brokenProgram({ signatureOffset: huge })],
    ["has a signature longer than the file", brokenProgram({ signatureSize: huge })],
    ["has a signature in its own beginning", brokenProgram({ signatureOffset: 64 })],
    ["has a signature in the middle of its code", brokenProgram({ signatureOffset: 8192 })],
    ["names two signatures", twice],
    ["is for no processor at all", Buffer.from("cafebabe00000000", "hex")],
    ["is for more processors than there are", manyProcessors([signed, unsigned], [], 44)],
    ["is for one more processor than it holds", manyProcessors([signed.subarray(0, 0)], [], 1)],
    ["wants a place at a multiple of 64 MB", manyProcessors([signed], [{ alignment: 26 }])],
    ["wants a place at a multiple of 4 GB", manyProcessors([signed], [{ alignment: 32 }])],
    ["does not keep to its own multiple", manyProcessors([signed], [{ offset: 0x4004 }])],
    ["has a program inside its table", manyProcessors([signed], [{ offset: 0 }])],
    ["has a program past its end", manyProcessors([signed], [{ offset: 0xffffc000 }])],
    ["has a program longer than the file", manyProcessors([signed], [{ size: huge }])],
    ["has programs that lie in each other", manyProcessors([signed, unsigned], [{}, { offset: 0x4000 }])],
    ["has a program that reaches into the next one", manyProcessors([signed.subarray(0, 200), unsigned])],
    ["mixes a program and a built-in library", manyProcessors([signed, Buffer.from("!<arch>\n and more")])],
  ])("stops at a program that %s", async (_what, file) => {
    const { readPrograms } = await import("../src/server/signing/macho");
    const before = process.memoryUsage().arrayBuffers;
    await expect(readPrograms(file)).rejects.toMatchObject({ code: "PROGRAM_BROKEN", message: "Its program is damaged. Download the app file again." });
    expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(8 << 20);
  });
});

describe("Code Signature Structures", () => {
  it("exports required constants", async () => {
    const cs = await import("../src/server/signing/codesign-structures");
    expect(cs.CSMAGIC_CODEDIRECTORY).toBe(0xfade0c02);
    expect(cs.CSMAGIC_EMBEDDED_SIGNATURE).toBe(0xfade0cc0);
    expect(cs.CSMAGIC_ENTITLEMENTS).toBe(0xfade7171);
    expect(cs.CS_HASHTYPE_SHA256).toBe(2);
    expect(cs.CS_PAGE_SIZE).toBe(4096);
  });

  it("buildEntitlementsBlob produces valid blob", async () => {
    const { buildEntitlementsBlob, CSMAGIC_ENTITLEMENTS } = await import("../src/server/signing/codesign-structures");
    const xml = "<plist><dict><key>get-task-allow</key><true/></dict></plist>";
    const blob = buildEntitlementsBlob(xml);
    expect(blob.readUInt32BE(0)).toBe(CSMAGIC_ENTITLEMENTS);
    expect(blob.readUInt32BE(4)).toBe(8 + Buffer.byteLength(xml, "utf8"));
    expect(blob.subarray(8).toString("utf8")).toBe(xml);
  });

  it("buildEmptyRequirements is valid", async () => {
    const { buildEmptyRequirements, CSMAGIC_REQUIREMENTS } = await import("../src/server/signing/codesign-structures");
    const blob = buildEmptyRequirements();
    expect(blob.readUInt32BE(0)).toBe(CSMAGIC_REQUIREMENTS);
    expect(blob.readUInt32BE(4)).toBe(12);
    expect(blob.readUInt32BE(8)).toBe(0);
  });

  it("buildSuperBlob wraps sub-blobs", async () => {
    const { buildSuperBlob, buildEmptyRequirements, buildEntitlementsBlob, CSMAGIC_EMBEDDED_SIGNATURE, CSSLOT_REQUIREMENTS, CSSLOT_ENTITLEMENTS } = await import("../src/server/signing/codesign-structures");
    const req = buildEmptyRequirements();
    const ent = buildEntitlementsBlob("<plist/>");
    const blobs = new Map();
    blobs.set(CSSLOT_REQUIREMENTS, req);
    blobs.set(CSSLOT_ENTITLEMENTS, ent);
    const superBlob = buildSuperBlob(blobs);
    expect(superBlob.readUInt32BE(0)).toBe(CSMAGIC_EMBEDDED_SIGNATURE);
    expect(superBlob.readUInt32BE(8)).toBe(2);
    expect(superBlob.length).toBe(12 + 16 + req.length + ent.length);
  });

  it("computeSpecialSlotHash produces correct hash", async () => {
    const { computeSpecialSlotHash, CS_HASHTYPE_SHA1, CS_HASHTYPE_SHA256 } = await import("../src/server/signing/codesign-structures");
    const data = Buffer.from("test data");
    const sha1 = computeSpecialSlotHash(data, CS_HASHTYPE_SHA1);
    expect(sha1.length).toBe(20);
    expect(sha1).toEqual(crypto.createHash("sha1").update(data).digest());
    const sha256 = computeSpecialSlotHash(data, CS_HASHTYPE_SHA256);
    expect(sha256.length).toBe(32);
  });

  it("PageHashes splits into pages, whatever pieces the bytes come in", async () => {
    const { PageHashes, CS_PAGE_SIZE } = await import("../src/server/signing/codesign-structures");
    const data = crypto.randomBytes(CS_PAGE_SIZE * 2 + 100);
    const expected = [0, 1, 2].map((page) => crypto.createHash("sha256").update(data.subarray(page * CS_PAGE_SIZE, (page + 1) * CS_PAGE_SIZE)).digest());
    for (const step of [1, 100, CS_PAGE_SIZE, CS_PAGE_SIZE + 1, data.length]) {
      const pages = new PageHashes(data.length);
      for (let start = 0; start < data.length; start += step) pages.add(data.subarray(start, start + step));
      expect(pages.end(), `in pieces of ${step}`).toEqual(Buffer.concat(expected));
    }
  });

  it("buildCodeDirectory produces valid blob", async () => {
    const { buildCodeDirectory, CSMAGIC_CODEDIRECTORY, CS_HASHTYPE_SHA256 } = await import("../src/server/signing/codesign-structures");
    const codeHashes = [
      crypto.createHash("sha256").update(Buffer.alloc(4096, 0)).digest(),
      crypto.createHash("sha256").update(Buffer.alloc(4096, 1)).digest(),
    ];
    const specialHashes = new Map();
    specialHashes.set(2, crypto.createHash("sha256").update(Buffer.from("req")).digest());
    const cd = buildCodeDirectory({
      identifier: "com.test.app",
      teamId: "TEAM",
      hashType: CS_HASHTYPE_SHA256,
      codeLimit: 8192,
      pageSize: 4096,
      codeHashes: Buffer.concat(codeHashes),
      specialHashes,
    });
    expect(cd.readUInt32BE(0)).toBe(CSMAGIC_CODEDIRECTORY);
    expect(cd.readUInt32BE(4)).toBe(cd.length);
  });

  it("hashToHex formats correctly", async () => {
    const { hashToHex } = await import("../src/server/signing/codesign-structures");
    expect(hashToHex(Buffer.from([0xde, 0xad, 0xbe, 0xef]))).toBe("deadbeef");
  });

  // C-01: Verify hashOffset points AFTER special slot hashes
  it("buildCodeDirectory hashOffset accounts for special slots (C-01)", async () => {
    const { buildCodeDirectory, CS_HASHTYPE_SHA256 } = await import("../src/server/signing/codesign-structures");
    const codeHashes = [
      crypto.createHash("sha256").update(Buffer.alloc(4096, 0)).digest(),
    ];
    const specialHashes = new Map<number, Buffer>();
    specialHashes.set(1, crypto.createHash("sha256").update(Buffer.from("info")).digest());
    specialHashes.set(2, crypto.createHash("sha256").update(Buffer.from("req")).digest());
    specialHashes.set(5, crypto.createHash("sha256").update(Buffer.from("ent")).digest());

    const cd = buildCodeDirectory({
      identifier: "com.test.app",
      teamId: "TEAM",
      hashType: CS_HASHTYPE_SHA256,
      codeLimit: 4096,
      pageSize: 4096,
      codeHashes: Buffer.concat(codeHashes),
      specialHashes,
    });

    // hashOffset is at byte offset 16 in the CodeDirectory
    const hashOffset = cd.readUInt32BE(16);
    // nSpecialSlots is at byte offset 24
    const nSpecialSlots = cd.readUInt32BE(24);
    // nCodeSlots is at byte offset 28
    const nCodeSlots = cd.readUInt32BE(28);
    const hashSize = 32; // SHA-256

    expect(nSpecialSlots).toBe(5); // max slot key
    expect(nCodeSlots).toBe(1);

    // hashOffset should point past special hashes to where code hashes start
    // Total hash area = (nSpecialSlots + nCodeSlots) * hashSize
    // Special hashes come BEFORE hashOffset, code hashes come AT hashOffset
    // Verify the hash area fits within the blob
    expect(hashOffset + nCodeSlots * hashSize).toBeLessThanOrEqual(cd.length);
    expect(hashOffset - nSpecialSlots * hashSize).toBeGreaterThan(0);
  });

  it("buildDEREntitlementsBlob writes the bytes codesign on macOS 26 made from the same entitlements", async () => {
    const { buildDEREntitlementsBlob } = await import("../src/server/signing/codesign-structures");
    const madeByCodesign = [
      "fade7172000000ff7081f4020101b081ee302c0c166170706c69636174696f6e2d6964656e7469666965720c125445414d2e636f6d2e6e65772e6368",
      "65636b301e0c0f6170732d656e7669726f6e6d656e740c0b646576656c6f706d656e74302b0c23636f6d2e6170706c652e646576656c6f7065722e74",
      "65616d2d6964656e7469666965720c045445414d30130c0e6765742d7461736b2d616c6c6f770101ff30220c166b6579636861696e2d616363657373",
      "2d67726f75707330080c065445414d2e2a30220c0c6d6164652d75702d6c6973743012b01030060c01610c017830060c016201010030140c0e6d6164",
      "652d75702d6e756d6265720202012c",
    ].join("");
    const blob = buildDEREntitlementsBlob({
      "get-task-allow": true, "application-identifier": "TEAM.com.new.check", "keychain-access-groups": ["TEAM.*"], "aps-environment": "development",
      "com.apple.developer.team-identifier": "TEAM", "made-up-number": 300, "made-up-list": [{ b: false, a: "x" }],
    });
    expect(blob.toString("hex")).toBe(madeByCodesign);
    expect(() => buildDEREntitlementsBlob({ strange: 1.5 })).toThrow(/a form SideLink does not know/);
  });

  it("buildDEREntitlementsBlob writes every length in its shortest form", async () => {
    const { buildDEREntitlementsBlob } = await import("../src/server/signing/codesign-structures");
    const forms = ([[0x7f, "0c7f"], [0x80, "0c8180"], [0xff, "0c81ff"], [0x100, "0c820100"], [0xffff, "0c82ffff"], [0x10000, "0c83010000"]] as const);
    for (const [length, form] of forms) {
      const blob = buildDEREntitlementsBlob({ a: "x".repeat(length) }).toString("hex");
      expect(blob, `${length} letters`).toContain(`0c0161${form}7878`);
    }
  });
});

describe("Bundle ID Strategies", () => {
  it("deterministic strategy produces same ID for same inputs", async () => {
    const { AppIdManager } = await import("../src/server/services/app-id-manager");
    const mgr = new (AppIdManager as any)(null, null);
    const id1 = mgr.generateBundleId("com.example.app", "TEAM123");
    const id2 = mgr.generateBundleId("com.example.app", "TEAM123");
    expect(id1).toBe(id2);
    expect(id1).toMatch(/^com\.sidelink\.\w+\.\w{8}$/);
  });

  it("deterministic strategy produces different ID for different inputs", async () => {
    const { AppIdManager } = await import("../src/server/services/app-id-manager");
    const mgr = new (AppIdManager as any)(null, null);
    const id1 = mgr.generateBundleId("com.example.app1", "TEAM123");
    const id2 = mgr.generateBundleId("com.example.app2", "TEAM123");
    expect(id1).not.toBe(id2);
  });

  it("randomized strategy produces unique IDs each call", async () => {
    const { AppIdManager } = await import("../src/server/services/app-id-manager");
    const mgr = new (AppIdManager as any)(null, null);
    const id1 = mgr.generateRandomizedBundleId("TEAM123");
    const id2 = mgr.generateRandomizedBundleId("TEAM123");
    expect(id1).not.toBe(id2);
    expect(id1).toMatch(/^com\.\w+\.sl[0-9a-f]{10}$/);
  });

  it("resolveBundleId returns existing mapping when available", async () => {
    const { AppIdManager } = await import("../src/server/services/app-id-manager");
    const mgr = new (AppIdManager as any)(null, null);
    const result = mgr.resolveBundleId(
      "com.example.app",
      "TEAM123",
      "randomized",
      { effectiveBundleId: "com.existing.mapped" },
    );
    expect(result).toBe("com.existing.mapped");
  });

  it("resolveBundleId uses deterministic when strategy is deterministic and no mapping", async () => {
    const { AppIdManager } = await import("../src/server/services/app-id-manager");
    const mgr = new (AppIdManager as any)(null, null);
    const result = mgr.resolveBundleId("com.example.app", "TEAM123", "deterministic", null);
    expect(result).toMatch(/^com\.sidelink\.\w+\.\w{8}$/);
  });

  it("resolveBundleId uses randomized when strategy is randomized and no mapping", async () => {
    const { AppIdManager } = await import("../src/server/services/app-id-manager");
    const mgr = new (AppIdManager as any)(null, null);
    const result = mgr.resolveBundleId("com.example.app", "TEAM123", "randomized", null);
    expect(result).toMatch(/^com\.\w+\.sl[0-9a-f]{10}$/);
  });
});

describe('explicit installed App ID identity', () => {
  it('does not substitute a different saved App ID with the same original bundle', async () => {
    const { AppIdManager } = await import('../src/server/services/app-id-manager');
    const original = { id: 'old', bundleId: 'com.old.mapping', originalBundleId: 'com.demo', portalAppIdId: 'portal-old' };
    const exact = { id: 'wanted', bundleId: 'com.preserved.identity', originalBundleId: 'com.demo', portalAppIdId: 'portal-exact' };
    const client = { listAppIds: async () => [original, exact].map(app => ({ appIdId: app.portalAppIdId, identifier: app.bundleId })) } as any;
    const db = { saveAppId: (row: any) => [original, exact].find(app => app.bundleId === row.bundleId && app.portalAppIdId === row.portalAppIdId) } as any;
    const result = await new AppIdManager(db, {} as any).ensureAppId(client, 'account', 'TEAM', 'com.demo', 'Demo', exact.bundleId);
    expect(result).toBe(exact);
  });
});
