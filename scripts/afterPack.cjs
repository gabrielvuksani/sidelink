const fs = require('node:fs');
const path = require('node:path');
const {
  computeBuildSourceHash,
  computeCompiledOutputHash,
  computePackageResourceHash,
  computePackagedCompiledOutputHash,
  computePackagedResourceHash,
  computePackagedRuntimeDependencyHash,
  computeRuntimeDependencySourceHash,
  verifyPackagedApplicationContents,
  writePackagedRuntimeIntegrityReceipt,
} = require('./write-build-manifest.cjs');
const { readPackedFile } = require('./build-manifest/packed-app.cjs');

function normalizePublishConfig(publish) {
  const candidate = typeof publish === 'string'
    ? { provider: publish }
    : Array.isArray(publish) ? publish[0] : publish;
  if (!candidate || typeof candidate !== 'object' || typeof candidate.provider !== 'string') {
    return null;
  }
  return candidate;
}

function yamlScalar(value) {
  const text = String(value);
  return /^[A-Za-z0-9._/-]+$/.test(text) ? text : JSON.stringify(text);
}

function renderUpdateConfig(buildConfig, cacheDirName = `${buildConfig.appId || 'sidelink'}-updater`) {
  const publish = normalizePublishConfig(buildConfig.publish);
  if (!publish) return null;

  const lines = [`provider: ${yamlScalar(publish.provider)}`];
  for (const key of ['owner', 'repo', 'url', 'channel']) {
    if (publish[key] !== undefined) lines.push(`${key}: ${yamlScalar(publish[key])}`);
  }
  lines.push(`updaterCacheDirName: ${yamlScalar(cacheDirName)}`);
  return `${lines.join('\n')}\n`;
}

function resolvePackagedResourcesDir(context) {
  const { appOutDir, packager } = context;
  if (context.electronPlatformName === 'darwin') {
    const appName = packager.appInfo.productFilename || packager.appInfo.productName || 'SideLink';
    return path.join(appOutDir, `${appName}.app`, 'Contents', 'Resources');
  }
  return path.join(appOutDir, 'resources');
}

function renderRuntimeDependencyReceipt(sourceHash, packagedHash) {
  return `${JSON.stringify({
    schemaVersion: 1,
    sourceHash,
    packagedHash,
  }, null, 2)}\n`;
}

function writeUpdateConfig(resourcesDir, buildConfig) {
  const yaml = renderUpdateConfig(buildConfig);
  if (yaml === null) return null;
  fs.mkdirSync(resourcesDir, { recursive: true });
  const ymlPath = path.join(resourcesDir, 'app-update.yml');
  fs.writeFileSync(ymlPath, yaml, 'utf8');
  return ymlPath;
}

function resolvePackagedExecutablePath(context) {
  const { appOutDir, electronPlatformName, packager } = context;
  const productFilename = packager.appInfo.productFilename;
  if (electronPlatformName === 'darwin') {
    return path.join(appOutDir, `${productFilename}.app`, 'Contents', 'MacOS', productFilename);
  }
  const executableName = typeof packager.executableName === 'string' && packager.executableName.length > 0
    ? packager.executableName
    : productFilename;
  return path.join(appOutDir, `${executableName}${electronPlatformName === 'win32' ? '.exe' : ''}`);
}

function disableWindowsExecutableBuildCache(context) {
  if (context.electronPlatformName !== 'win32') return false;
  process.env.ELECTRON_BUILDER_DISABLE_BUILD_CACHE = 'true';
  return true;
}

async function afterPack(context) {
  disableWindowsExecutableBuildCache(context);
  const yaml = renderUpdateConfig(context.packager.config);
  const resourcesDir = resolvePackagedResourcesDir(context);
  fs.mkdirSync(resourcesDir, { recursive: true });
  const rootDir = context.packager.projectDir;
  if (typeof rootDir !== 'string' || rootDir.length === 0) {
    throw new Error('[afterPack] Missing project directory for runtime dependency verification');
  }
  const workspaceManifestPath = path.join(rootDir, 'dist', 'build-manifest.json');
  const asarPath = path.join(resourcesDir, 'app.asar');
  const workspaceManifest = JSON.parse(fs.readFileSync(workspaceManifestPath, 'utf8'));
  verifyPackagedApplicationContents(rootDir, asarPath);
  const packagedManifest = JSON.parse(readPackedFile(asarPath, 'dist/build-manifest.json').toString('utf8'));
  if (JSON.stringify(packagedManifest) !== JSON.stringify(workspaceManifest)) {
    throw new Error('[afterPack] Packaged build manifest does not match the current workspace manifest');
  }
  if (workspaceManifest.sourceHash !== computeBuildSourceHash(rootDir)) {
    throw new Error('[afterPack] Source files changed during desktop packaging');
  }
  if (workspaceManifest.compiledHash !== computeCompiledOutputHash(rootDir)) {
    throw new Error('[afterPack] Compiled files changed during desktop packaging');
  }
  const resourceHash = computePackageResourceHash(rootDir, {
    platform: context.electronPlatformName,
    arch: workspaceManifest.arch,
  });
  if (workspaceManifest.resourceHash !== resourceHash) {
    throw new Error('[afterPack] Resource inputs changed during desktop packaging');
  }
  if (workspaceManifest.compiledHash !== computePackagedCompiledOutputHash(asarPath, resourcesDir)) {
    throw new Error('[afterPack] Packaged compiled files do not match the build manifest');
  }
  if (workspaceManifest.resourceHash !== computePackagedResourceHash(resourcesDir, {
    platform: context.electronPlatformName,
  })) {
    throw new Error('[afterPack] Packaged resources do not match the build manifest');
  }
  const sourceHash = computeRuntimeDependencySourceHash(rootDir, {
    platform: context.electronPlatformName,
  });
  if (workspaceManifest.runtimeDependencyHash !== sourceHash) {
    throw new Error('[afterPack] Runtime dependencies changed after beforePack; restart desktop packaging');
  }
  const packagedHash = computePackagedRuntimeDependencyHash(rootDir, asarPath, {
    platform: context.electronPlatformName,
  });
  if (yaml === null) {
    console.log('[afterPack] No publish config; skipping app-update.yml generation');
  } else {
    const ymlPath = writeUpdateConfig(resourcesDir, context.packager.config);
    console.log(`[afterPack] Wrote deterministic ${ymlPath}`);
  }
  const receiptPath = path.join(resourcesDir, 'runtime-dependencies.json');
  fs.writeFileSync(receiptPath, renderRuntimeDependencyReceipt(sourceHash, packagedHash), 'utf8');
  console.log(`[afterPack] Verified and recorded runtime dependencies (${packagedHash.slice(0, 12)})`);
  if (context.electronPlatformName === 'win32') {
    console.log(
      '[afterPack] Disabled the Windows executable cache and deferred the runtime baseline until after editing',
    );
  } else {
    const runtimeIntegrity = writePackagedRuntimeIntegrityReceipt(
      rootDir,
      resolvePackagedExecutablePath(context),
      workspaceManifest,
      { platform: context.electronPlatformName },
    );
    console.log(
      `[afterPack] Recorded complete pre-sign packaged runtime ` +
      `(${runtimeIntegrity.packagedRuntimeHash.slice(0, 12)})`,
    );
  }
}

exports.default = afterPack;
exports.normalizePublishConfig = normalizePublishConfig;
exports.renderUpdateConfig = renderUpdateConfig;
exports.renderRuntimeDependencyReceipt = renderRuntimeDependencyReceipt;
exports.disableWindowsExecutableBuildCache = disableWindowsExecutableBuildCache;
exports.resolvePackagedResourcesDir = resolvePackagedResourcesDir;
exports.resolvePackagedExecutablePath = resolvePackagedExecutablePath;
exports.writeUpdateConfig = writeUpdateConfig;
