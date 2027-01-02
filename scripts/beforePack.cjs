const fs = require('node:fs');
const path = require('node:path');
const { computeHelperSourceHash, writeBuildManifest } = require('./write-build-manifest.cjs');
const {
  readHelperProvenance,
  verifyHelperProvenance,
} = require('./write-helper-provenance.cjs');

const ARCH_NAMES = {
  0: 'ia32',
  1: 'x64',
  2: 'armv7l',
  3: 'arm64',
  4: 'universal',
};

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

/** Both come from "npm run python:bundle". What is in each: python-bundle/programs.py */
const PYTHON_PROGRAMS = ['sidelink-identity', 'sidelink-python'];

function resolveBundledProgram(bundleDir, program) {
  const exeName = process.platform === 'win32' ? `${program}.exe` : program;
  const directPath = path.join(bundleDir, exeName);
  if (fs.existsSync(directPath) && fs.statSync(directPath).isFile()) {
    return directPath;
  }

  const nestedPath = path.join(bundleDir, program, exeName);
  if (fs.existsSync(nestedPath) && fs.statSync(nestedPath).isFile()) {
    return nestedPath;
  }

  return null;
}

exports.default = async function beforePack(context) {
  const rootDir = context.packager.projectDir;
  const platformName = context.electronPlatformName;
  const archName = ARCH_NAMES[context.arch] || process.arch;

  const pythonBundleDir = path.join(rootDir, 'python-bundle', 'dist', `${platformName}-${archName}`);
  ensureDir(pythonBundleDir);

  const bundledPrograms = PYTHON_PROGRAMS.map((program) => {
    const programPath = resolveBundledProgram(pythonBundleDir, program);
    if (!programPath) {
      throw new Error(
        `[beforePack] ${program} is missing under ${pythonBundleDir}. ` +
        'Run `npm run python:bundle` before packaging so Apple auth and device discovery are available in the desktop build.'
      );
    }
    if (!fs.existsSync(path.join(pythonBundleDir, `${program}-LICENSES.txt`))) {
      throw new Error(`[beforePack] The licenses of ${program} are missing under ${pythonBundleDir}. Run \`npm run python:bundle\` again.`);
    }
    if (process.platform !== 'win32') fs.chmodSync(programPath, 0o755);
    return programPath;
  });

  const helperResourcesDir = path.join(rootDir, 'resources', 'helper');
  ensureDir(helperResourcesDir);

  const helperSource = path.join(rootDir, 'tmp', 'helper', 'SidelinkHelper.ipa');
  const fallbackHelperSource = path.join(rootDir, 'helper', 'SidelinkHelper.ipa');
  const helperTarget = path.join(helperResourcesDir, 'SidelinkHelper.ipa');

  const helperSourceHash = computeHelperSourceHash(rootDir);
  let currentHelperSource = null;
  for (const candidate of [helperSource, fallbackHelperSource]) {
    if (!fs.existsSync(candidate)) continue;
    const provenance = readHelperProvenance(candidate);
    if (!provenance || provenance.sourceHash !== helperSourceHash) continue;
    fs.copyFileSync(candidate, helperTarget);
    if (verifyHelperProvenance(rootDir, helperTarget, provenance, helperSourceHash)) {
      currentHelperSource = candidate;
      break;
    }
    fs.rmSync(helperTarget, { force: true });
  }
  if (!currentHelperSource || computeHelperSourceHash(rootDir) !== helperSourceHash) {
    fs.rmSync(helperTarget, { force: true });
    throw new Error(
      '[beforePack] No source-current helper IPA with valid provenance was found. ' +
      'Run `npm run helper:artifact` on macOS, or provide a freshly exported IPA and provenance sidecar.'
    );
  }
  console.log(`[beforePack] Bundled source-current helper IPA from ${currentHelperSource}`);

  const manifestPath = path.join(rootDir, 'dist', 'build-manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error('[beforePack] Missing build manifest. Run `npm run build` before packaging.');
  }
  const existingManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (
    existingManifest.schemaVersion !== 2
    || typeof existingManifest.sourceHash !== 'string'
    || typeof existingManifest.compiledHash !== 'string'
  ) {
    throw new Error('[beforePack] Invalid build manifest. Run `npm run build` before packaging.');
  }
  writeBuildManifest(rootDir, {
    platform: platformName,
    arch: archName,
    expectedSourceHash: existingManifest.sourceHash,
    expectedCompiledHash: existingManifest.compiledHash,
  });
  console.log(`[beforePack] Using bundled Python programs: ${bundledPrograms.join(', ')}`);
};
