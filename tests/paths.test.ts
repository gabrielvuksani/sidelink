// ─── Paths Utility Tests ──────────────────────────────────────────────

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { usualDataFolder } from '../src/shared/folder';

// We test the pure functions from paths.ts
// Some need process.platform mocking which we handle carefully

describe('paths utility', () => {
  let pathsMod: typeof import('../src/server/utils/paths');

  beforeEach(async () => {
    // Fresh import each time
    vi.resetModules();
    pathsMod = await import('../src/server/utils/paths');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('isPackaged', () => {
    it('returns false in test environment (no resources path)', () => {
      expect(pathsMod.isPackaged()).toBe(false);
    });
  });

  describe('hasBundledPython', () => {
    it('returns false when python binary does not exist', () => {
      const existsSpy = vi.spyOn(fs, 'existsSync').mockReturnValue(false);
      expect(pathsMod.hasBundledPython()).toBe(false);
      existsSpy.mockRestore();
    });

    it('returns true when a local bundled helper exists under python-bundle/dist', () => {
      const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue('/workspace');
      const expectedPath = path.join(
        '/workspace',
        'python-bundle',
        'dist',
        `${process.platform}-${process.arch}`,
        'sidelink-python',
        process.platform === 'win32' ? 'sidelink-python.exe' : 'sidelink-python',
      );

      const existsSpy = vi.spyOn(fs, 'existsSync').mockImplementation((candidate) => candidate === expectedPath);
      const statSpy = vi.spyOn(fs, 'statSync').mockImplementation((candidate) => {
        if (candidate === expectedPath) {
          return { isFile: () => true } as fs.Stats;
        }
        throw new Error(`Unexpected statSync for ${String(candidate)}`);
      });

      expect(pathsMod.hasBundledPython()).toBe(true);

      cwdSpy.mockRestore();
      existsSpy.mockRestore();
      statSpy.mockRestore();
    });
  });

  describe('findBundledProgram', () => {
    it.each(['sidelink-python', 'sidelink-identity'] as const)('finds %s as one file and inside its own folder, and not the other one', (program) => {
      const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue('/workspace');
      const file = process.platform === 'win32' ? `${program}.exe` : program;
      const dist = path.join('/workspace', 'python-bundle', 'dist', `${process.platform}-${process.arch}`);
      const other = program === 'sidelink-python' ? 'sidelink-identity' : 'sidelink-python';
      for (const place of [path.join(dist, file), path.join(dist, program, file)]) {
        const existsSpy = vi.spyOn(fs, 'existsSync').mockImplementation((candidate) => candidate === place);
        const statSpy = vi.spyOn(fs, 'statSync').mockImplementation(() => ({ isFile: () => true }) as fs.Stats);
        expect(pathsMod.findBundledProgram(program)).toBe(place);
        expect(pathsMod.findBundledProgram(other)).toBeNull();
        existsSpy.mockRestore();
        statSpy.mockRestore();
      }
      cwdSpy.mockRestore();
    });
  });

  describe('getPythonBinaryPath', () => {
    it('prefers a local bundled helper under python-bundle/dist over the venv fallback', () => {
      const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue('/workspace');
      const bundledPath = path.join(
        '/workspace',
        'python-bundle',
        'dist',
        `${process.platform}-${process.arch}`,
        'sidelink-python',
        process.platform === 'win32' ? 'sidelink-python.exe' : 'sidelink-python',
      );

      const existsSpy = vi.spyOn(fs, 'existsSync').mockImplementation((candidate) => candidate === bundledPath);
      const statSpy = vi.spyOn(fs, 'statSync').mockImplementation((candidate) => {
        if (candidate === bundledPath) {
          return { isFile: () => true } as fs.Stats;
        }
        throw new Error(`Unexpected statSync for ${String(candidate)}`);
      });

      expect(pathsMod.getPythonBinaryPath()).toBe(bundledPath);

      cwdSpy.mockRestore();
      existsSpy.mockRestore();
      statSpy.mockRestore();
    });
  });

  describe('getDefaultUploadDir', () => {
    const data = path.resolve('/home/owner/sidelink');
    afterEach(() => { vi.unstubAllEnvs(); });

    it('needs the complete path of a folder, because another beginning would be another folder', () => {
      vi.stubEnv('UPLOAD_DIR', undefined);
      vi.stubEnv('SIDELINK_UPLOAD_DIR', undefined);
      expect(pathsMod.getDefaultUploadDir(data)).toBe(path.join(data, 'uploads'));
      for (const name of ['SIDELINK_UPLOAD_DIR', 'UPLOAD_DIR']) {
        vi.stubEnv(name, path.resolve('/apps'));
        expect(pathsMod.getDefaultUploadDir(data)).toBe(path.resolve('/apps'));
        for (const setting of ['archive', './archive', '../archive', '.', ...(process.platform === 'win32' ? ['C:archive', '\\archive'] : [])]) {
          vi.stubEnv(name, setting);
          expect(() => pathsMod.getDefaultUploadDir(data), setting).toThrow(`${name} needs the complete path of a folder, and "${setting}" is not one. Nothing was changed.`);
        }
        // Older versions began where SideLink was started. When it is there, the person can copy its path.
        vi.stubEnv(name, 'tests');
        expect(() => pathsMod.getDefaultUploadDir(data)).toThrow(`Is it this one? ${path.resolve('tests')}`);
        vi.stubEnv(name, undefined);
      }
    });

    it('is never where other files of SideLink are, or where Chromium empties a folder', () => {
      const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-place-')));
      try {
        for (const name of ['HOME', 'USERPROFILE', 'APPDATA', 'XDG_CONFIG_HOME']) vi.stubEnv(name, root);
        const usual = usualDataFolder();
        const real = path.join(root, 'data');
        const [link, outside] = [path.join(root, 'link'), path.join(root, 'outside')];
        fs.mkdirSync(path.join(real, 'programs', '0.9.0'), { recursive: true });
        fs.mkdirSync(outside);
        fs.symlinkSync(path.join(real, 'programs', '0.9.0'), link, 'junction');
        fs.symlinkSync(outside, path.join(real, 'archive'), 'junction');
        const capitals = process.platform !== 'linux';
        for (const [setting, isRefused] of [
          // The data folder itself, one around it, and another way to write it.
          [real, true], [root, true], [path.join(real, 'uploads', '..'), true],
          [path.join(link, 'apps'), true], [path.join(real, 'Programs', '0.9.0', 'archive'), capitals], [path.join(real, 'programs of mine'), false],
          [path.join(real, 'corrupt-backups'), true], [path.join(real, '.pymobiledevice3'), true], [path.join(real, 'uploads', 'unfinished'), true],
          [path.join(real, 'archive'), false], [path.join(real, 'uploads'), false], [outside, false],
          // In the folder of the desktop app's window, whichever folder has the data.
          [path.join(usual, 'archive'), false], [path.join(usual, 'Cache', 'apps'), false],
          [path.join(usual, 'blob_storage', 'apps'), true], [path.join(usual, 'Cache', 'Cache_Data'), true], [path.join(usual, 'GPUPersistentCache', 'x', 'y'), true], [path.join(usual, 'gpucache'), capitals],
        ] as const) {
          vi.stubEnv('SIDELINK_UPLOAD_DIR', setting);
          if (isRefused) expect(() => pathsMod.getDefaultUploadDir(real), setting).toThrow('other files have their place there');
          else expect(pathsMod.getDefaultUploadDir(real)).toBe(setting);
        }
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  });

  describe('getPlatformDisplayName', () => {
    it('returns a non-empty string', () => {
      const name = pathsMod.getPlatformDisplayName();
      expect(name).toBeTruthy();
      expect(typeof name).toBe('string');
    });

    it('contains platform info', () => {
      const name = pathsMod.getPlatformDisplayName();
      // Should contain one of the known platform names
      expect(name).toMatch(/macOS|Windows|Linux|darwin|win32|linux/i);
    });
  });

  describe('getDefaultDataDir', () => {
    it('returns a non-empty absolute path', () => {
      const dir = pathsMod.getDefaultDataDir();
      expect(dir).toBeTruthy();
      expect(path.isAbsolute(dir)).toBe(true);
    });

    it('takes an empty setting for none, and goes on with the next one', () => {
      vi.stubEnv('SIDELINK_DATA_DIR', undefined);
      vi.stubEnv('DATA_DIR', undefined);
      const usual = pathsMod.getDefaultDataDir();
      for (const empty of ['', '   ']) {
        vi.stubEnv('SIDELINK_DATA_DIR', empty);
        vi.stubEnv('DATA_DIR', undefined);
        expect(pathsMod.getDefaultDataDir()).toBe(usual);
        vi.stubEnv('DATA_DIR', path.resolve('/tmp/the-older-name'));
        expect(pathsMod.getDefaultDataDir()).toBe(path.resolve('/tmp/the-older-name'));
      }
      vi.unstubAllEnvs();
    });

    it('respects SIDELINK_DATA_DIR environment variable', () => {
      const original = process.env.SIDELINK_DATA_DIR;
      process.env.SIDELINK_DATA_DIR = '/tmp/test-sidelink';
      try {
        // Re-import to pick up env var
        // Note: since getDefaultDataDir reads env at call time, this should work
        const dir = pathsMod.getDefaultDataDir();
        expect(dir).toBe(path.resolve('/tmp/test-sidelink'));
      } finally {
        if (original !== undefined) process.env.SIDELINK_DATA_DIR = original;
        else delete process.env.SIDELINK_DATA_DIR;
      }
    });
  });

  describe('ensurePrivateDir', () => {
    it('creates and returns the directory path', async () => {
      const fs = await import('node:fs');
      const os = await import('node:os');
      const tmpDir = path.join(os.tmpdir(), `sidelink-test-${Date.now()}`);

      try {
        pathsMod.ensurePrivateDir(tmpDir);
        expect(fs.existsSync(tmpDir)).toBe(true);
      } finally {
        // Cleanup
        try { fs.rmdirSync(tmpDir); } catch { /* ignore */ }
      }
    });

    it('is idempotent (calling twice is fine)', () => {
      const fs = require('node:fs') as typeof import('node:fs');
      const os = require('node:os') as typeof import('node:os');
      const tmpDir = path.join(os.tmpdir(), `sidelink-test2-${Date.now()}`);

      try {
        pathsMod.ensurePrivateDir(tmpDir);
        pathsMod.ensurePrivateDir(tmpDir); // Should not throw
        expect(fs.existsSync(tmpDir)).toBe(true);
      } finally {
        try { fs.rmdirSync(tmpDir); } catch { /* ignore */ }
      }
    });
  });

  describe('phoneRecordsEnv', () => {
    const [setting, name, usual] = process.platform === 'linux'
      ? ['XDG_DATA_HOME', 'pymobiledevice3', ['.local', 'share']]
      : [process.platform === 'win32' ? 'USERPROFILE' : 'HOME', '.pymobiledevice3', []];
    let root: string;
    let data: string;
    beforeEach(() => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-phone-records-'));
      data = path.join(root, 'data');
      vi.stubEnv('HOME', root);
      vi.stubEnv('USERPROFILE', root);
      vi.stubEnv('XDG_DATA_HOME', undefined);
      vi.stubEnv('SIDELINK_DATA_DIR', data);
    });
    afterEach(() => {
      vi.unstubAllEnvs();
      fs.rmSync(root, { recursive: true, force: true });
    });

    it('keeps them in the data folder, so nothing is left in the home', () => {
      expect(pathsMod.phoneRecordsEnv()).toEqual({ [setting]: data });
    });

    it('goes on with the folder that is there already, until SideLink has its own', () => {
      fs.mkdirSync(path.join(root, ...usual, name), { recursive: true });
      expect(pathsMod.phoneRecordsEnv()).toEqual({});
      fs.mkdirSync(path.join(data, name), { recursive: true });
      expect(pathsMod.phoneRecordsEnv()).toEqual({ [setting]: data });
    });
  });
});
