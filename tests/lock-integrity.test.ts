import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const require = createRequire(path.join(process.cwd(), 'tests', 'lock-integrity.test.ts'));
const {
  validateLockData,
  verifyLockFile,
  verifyPythonLockFreshness,
  writePythonLockFreshnessManifest,
} = require('../scripts/verify-lock-integrity.cjs') as {
  validateLockData: (lock: unknown) => string[];
  verifyLockFile: (lockPath: string) => boolean;
  verifyPythonLockFreshness: (rootDir: string) => boolean;
  writePythonLockFreshnessManifest: (rootDir: string) => string;
};

const temporaryRoots: string[] = [];
const pythonLockFiles = [
  'requirements-bootstrap.in',
  'requirements-bootstrap.lock',
  'requirements-build.in',
  'requirements-build.lock',
  'requirements-identity-build.in',
  'requirements-identity-build.lock',
  'requirements-identity.txt',
  'requirements-python.txt',
  'requirements.txt',
  'requirements.lock',
];

function makePythonLockFixture(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-lock-integrity-'));
  temporaryRoots.push(root);
  fs.mkdirSync(path.join(root, 'python-bundle'));
  for (const file of pythonLockFiles) {
    fs.copyFileSync(
      path.join(process.cwd(), 'python-bundle', file),
      path.join(root, 'python-bundle', file),
    );
  }
  writePythonLockFreshnessManifest(root);
  return root;
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('dependency lock integrity', () => {
  it('accepts the checked-in npm lock only when every registry package is integrity-bound', () => {
    expect(verifyLockFile(path.join(process.cwd(), 'package-lock.json'))).toBe(true);
  });

  it('rejects registry packages without an integrity digest', () => {
    expect(validateLockData({
      lockfileVersion: 3,
      packages: {
        '': {},
        'node_modules/example': {
          version: '1.0.0',
          resolved: 'https://registry.npmjs.org/example/-/example-1.0.0.tgz',
        },
      },
    })).toContain('node_modules/example: missing valid Subresource Integrity digest');
  });

  it('rejects tarballs from an unreviewed registry', () => {
    expect(validateLockData({
      lockfileVersion: 3,
      packages: {
        '': {},
        'node_modules/example': {
          version: '1.0.0',
          resolved: 'https://packages.example.test/example-1.0.0.tgz',
          integrity: 'sha512-YWJj',
        },
      },
    })).toContain('node_modules/example: missing official npm registry tarball URL');
  });

  it('binds every Python lock to its exact reviewed input and lock bytes', () => {
    expect(verifyPythonLockFreshness(process.cwd())).toBe(true);
    const root = makePythonLockFixture();
    fs.appendFileSync(path.join(root, 'python-bundle/requirements.txt'), '\nchanged-input==1.0.0\n');
    expect(() => verifyPythonLockFreshness(root)).toThrow(/inputs or lock bytes changed/);
  });

  it('rejects a Python lock changed without a refreshed byte receipt', () => {
    const root = makePythonLockFixture();
    fs.appendFileSync(path.join(root, 'python-bundle/requirements.lock'), '\n# stale change\n');
    expect(() => verifyPythonLockFreshness(root)).toThrow(/inputs or lock bytes changed/);
  });
});
