#!/usr/bin/env node

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const REGISTRY_PREFIX = 'https://registry.npmjs.org/';
const INTEGRITY_PATTERN = /^sha(?:256|384|512)-[A-Za-z0-9+/]+={0,2}$/;
const PYTHON_LOCK_FRESHNESS_PATH = 'python-bundle/requirements-lock-freshness.json';
const PYTHON_LOCK_BINDINGS = [
  {
    lock: 'python-bundle/requirements-bootstrap.lock',
    inputs: ['python-bundle/requirements-bootstrap.in'],
  },
  {
    lock: 'python-bundle/requirements.lock',
    inputs: [
      'python-bundle/requirements.txt',
      'python-bundle/requirements-identity.txt',
      'python-bundle/requirements-python.txt',
    ],
  },
  {
    lock: 'python-bundle/requirements-build.lock',
    inputs: [
      'python-bundle/requirements-build.in',
      'python-bundle/requirements-python.txt',
    ],
  },
  {
    lock: 'python-bundle/requirements-identity-build.lock',
    inputs: [
      'python-bundle/requirements-identity-build.in',
      'python-bundle/requirements-identity.txt',
    ],
  },
];

function isValidIntegrity(value) {
  if (typeof value !== 'string' || !INTEGRITY_PATTERN.test(value)) return false;
  const [algorithm, encoded] = value.split('-', 2);
  const expectedBytes = { sha256: 32, sha384: 48, sha512: 64 }[algorithm];
  return Buffer.from(encoded, 'base64').length === expectedBytes;
}

function packageNameFromLockPath(packagePath) {
  return packagePath.match(/(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)$/)?.[1] ?? null;
}

function validateLockData(lock) {
  const errors = [];
  if (lock?.lockfileVersion !== 3 || lock?.packages === null || typeof lock?.packages !== 'object') {
    return ['package-lock.json must use lockfileVersion 3 and contain a packages map'];
  }

  for (const [packagePath, entry] of Object.entries(lock.packages)) {
    if (packagePath === '') continue;
    if (entry === null || typeof entry !== 'object') {
      errors.push(`${packagePath}: invalid lock entry`);
      continue;
    }
    if (entry.link === true) {
      errors.push(`${packagePath}: linked packages are not allowed in the release lock`);
      continue;
    }
    if (entry.inBundle === true) {
      const parentPath = packagePath.slice(0, packagePath.lastIndexOf('/node_modules/'));
      const parent = lock.packages[parentPath];
      if (
        !parentPath
        || parent === null
        || typeof parent !== 'object'
        || !isValidIntegrity(parent.integrity)
      ) {
        errors.push(`${packagePath}: bundled dependency is not covered by an integrity-bound parent`);
      }
      continue;
    }

    const packageName = packageNameFromLockPath(packagePath);
    if (!packageName) errors.push(`${packagePath}: cannot derive the registry package name`);
    if (typeof entry.version !== 'string' || entry.version.length === 0) {
      errors.push(`${packagePath}: missing exact version`);
    }
    if (typeof entry.resolved !== 'string' || !entry.resolved.startsWith(REGISTRY_PREFIX)) {
      errors.push(`${packagePath}: missing official npm registry tarball URL`);
    }
    if (!isValidIntegrity(entry.integrity)) {
      errors.push(`${packagePath}: missing valid Subresource Integrity digest`);
    }
  }
  return errors;
}

function readLock(lockPath) {
  return JSON.parse(fs.readFileSync(lockPath, 'utf8'));
}

function verifyLockFile(lockPath) {
  const errors = validateLockData(readLock(lockPath));
  if (errors.length > 0) {
    throw new Error(`Dependency lock integrity verification failed:\n- ${errors.join('\n- ')}`);
  }
  return true;
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function createPythonLockFreshnessManifest(rootDir) {
  return {
    schemaVersion: 1,
    purpose: 'Binds each checked-in Python lock to the exact input and lock bytes used during review; it is not a dependency-resolution proof.',
    bindings: PYTHON_LOCK_BINDINGS.map(({ lock, inputs }) => ({
      lock,
      lockSha256: sha256File(path.join(rootDir, lock)),
      inputs: inputs.map((inputPath) => ({
        path: inputPath,
        sha256: sha256File(path.join(rootDir, inputPath)),
      })),
    })),
  };
}

function verifyPythonLockFreshness(rootDir, manifestPath = path.join(rootDir, PYTHON_LOCK_FRESHNESS_PATH)) {
  let recorded;
  try {
    recorded = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    throw new Error(
      `Python lock freshness receipt could not be read: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const current = createPythonLockFreshnessManifest(rootDir);
  if (JSON.stringify(recorded) !== JSON.stringify(current)) {
    throw new Error(
      'Python lock inputs or lock bytes changed without refreshing their receipt. ' +
      'Regenerate all affected hashed locks, then run ' +
      '`node scripts/verify-lock-integrity.cjs --record-python-lock-inputs`.',
    );
  }
  return true;
}

function writePythonLockFreshnessManifest(rootDir, manifestPath = path.join(rootDir, PYTHON_LOCK_FRESHNESS_PATH)) {
  const manifest = createPythonLockFreshnessManifest(rootDir);
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return manifestPath;
}

async function fetchRegistryDistribution(packageName, version) {
  const packagePath = packageName.startsWith('@')
    ? `@${encodeURIComponent(packageName.slice(1))}`
    : encodeURIComponent(packageName);
  const response = await fetch(`${REGISTRY_PREFIX}${packagePath}/${encodeURIComponent(version)}`, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    throw new Error(`Registry metadata request failed for ${packageName}@${version}: HTTP ${response.status}`);
  }
  const metadata = await response.json();
  const { integrity, tarball } = metadata?.dist ?? {};
  if (typeof tarball !== 'string' || !tarball.startsWith(REGISTRY_PREFIX)) {
    throw new Error(`Registry returned an unexpected tarball URL for ${packageName}@${version}`);
  }
  if (!isValidIntegrity(integrity)) {
    throw new Error(`Registry returned no valid integrity digest for ${packageName}@${version}`);
  }
  return { integrity, resolved: tarball };
}

async function repairLockFile(lockPath) {
  const lock = readLock(lockPath);
  const missing = Object.entries(lock.packages).filter(([packagePath, entry]) => (
    packagePath !== ''
    && entry?.link !== true
    && entry?.inBundle !== true
    && (!entry?.resolved || !entry?.integrity)
  ));
  const concurrency = 16;
  let cursor = 0;
  async function worker() {
    while (cursor < missing.length) {
      const current = cursor;
      cursor += 1;
      const [packagePath, entry] = missing[current];
      const packageName = packageNameFromLockPath(packagePath);
      if (!packageName || typeof entry.version !== 'string') {
        throw new Error(`Cannot repair non-registry lock entry: ${packagePath}`);
      }
      Object.assign(entry, await fetchRegistryDistribution(packageName, entry.version));
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, missing.length) }, worker));
  const errors = validateLockData(lock);
  if (errors.length > 0) {
    throw new Error(`Repaired lock did not pass validation:\n- ${errors.join('\n- ')}`);
  }
  fs.writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
  return missing.length;
}

async function main() {
  const rootDir = path.resolve(__dirname, '..');
  const lockPath = path.join(rootDir, 'package-lock.json');
  if (process.argv.includes('--repair')) {
    const count = await repairLockFile(lockPath);
    console.log(`[lock] Added registry integrity metadata to ${count} package entr${count === 1 ? 'y' : 'ies'}.`);
  }
  verifyLockFile(lockPath);
  console.log('[lock] package-lock.json registry metadata is complete.');
  if (process.argv.includes('--record-python-lock-inputs')) {
    const receiptPath = writePythonLockFreshnessManifest(rootDir);
    console.log(`[lock] Recorded Python lock and input bytes in ${path.relative(rootDir, receiptPath)}.`);
  }
  verifyPythonLockFreshness(rootDir);
  console.log('[lock] Python lock inputs match their reviewed byte receipt.');
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}

module.exports = {
  packageNameFromLockPath,
  createPythonLockFreshnessManifest,
  isValidIntegrity,
  repairLockFile,
  validateLockData,
  verifyLockFile,
  verifyPythonLockFreshness,
  writePythonLockFreshnessManifest,
};
