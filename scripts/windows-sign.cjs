const fs = require('node:fs');
const path = require('node:path');
const { writePackagedRuntimeIntegrityReceipt } = require('./write-build-manifest.cjs');

function shouldRecordRuntimeBaseline(configuration, packager) {
  if (configuration.isNest) return false;
  const filePath = path.resolve(configuration.path);
  const primaryExecutable = path.resolve(
    path.dirname(filePath),
    `${packager.appInfo.productFilename}.exe`,
  );
  if (filePath === primaryExecutable) return true;
  return path.basename(filePath).toLowerCase() === 'elevate.exe'
    && path.basename(path.dirname(filePath)).toLowerCase() === 'resources';
}

function recordRuntimeBaseline(configuration, packager) {
  const rootDir = packager.projectDir;
  const manifest = JSON.parse(
    fs.readFileSync(path.join(rootDir, 'dist', 'build-manifest.json'), 'utf8'),
  );
  const executablePath = path.join(
    path.dirname(configuration.path),
    path.basename(configuration.path).toLowerCase() === 'elevate.exe'
      ? '..'
      : '.',
    `${packager.appInfo.productFilename}.exe`,
  );
  const receipt = writePackagedRuntimeIntegrityReceipt(
    rootDir,
    path.resolve(executablePath),
    manifest,
    { platform: 'win32' },
  );
  console.log(
    `[windows-sign] Recorded canonical pre-sign packaged runtime ` +
    `(${receipt.packagedRuntimeHash.slice(0, 12)})`,
  );
}

async function signWindows(configuration, packager) {
  if (shouldRecordRuntimeBaseline(configuration, packager)) {
    recordRuntimeBaseline(configuration, packager);
  }
  if (configuration.cscInfo == null) return;

  const signingManager = await packager.signingManager.value;
  if (typeof signingManager.doSign !== 'function') {
    throw new Error('The configured electron-builder Windows signer cannot be delegated safely');
  }
  await signingManager.doSign(configuration, packager);
}

module.exports = signWindows;
module.exports.recordRuntimeBaseline = recordRuntimeBaseline;
module.exports.shouldRecordRuntimeBaseline = shouldRecordRuntimeBaseline;
