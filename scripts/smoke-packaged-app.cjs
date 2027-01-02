#!/usr/bin/env node

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const {
  computeBuildSourceHash,
  computeCompiledOutputHash,
  computePackagedCompiledOutputHash,
  computePackagedResourceHash,
  computePackagedRuntimeDependencyHash,
  computePackageResourceHash,
  computeRuntimeDependencySourceHash,
  verifyPackagedApplicationContents,
  verifyPackagedRuntimeIntegrityReceipt,
} = require('./write-build-manifest.cjs');
const { readPackedFile } = require('./build-manifest/packed-app.cjs');
const { renderRuntimeDependencyReceipt, renderUpdateConfig } = require('./afterPack.cjs');
const {
  confirmClosedWindowsProcessTree,
  createWindowsDescendantTracker,
  terminateWindowsProcessTree,
} = require('./windows-process-tree.cjs');

const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');
const TIMEOUT_MS = 210_000;

const childClosePromises = new WeakMap();

function getChildClosePromise(child) {
  let closePromise = childClosePromises.get(child);
  if (!closePromise) {
    closePromise = new Promise((resolve) => child.once('close', resolve));
    childClosePromises.set(child, closePromise);
  }
  return closePromise;
}

async function waitForChildClose(child, timeoutMs = 5_000) {
  let timeout;
  const closed = await Promise.race([
    getChildClosePromise(child).then(() => true),
    new Promise((resolve) => {
      timeout = setTimeout(() => resolve(false), timeoutMs);
    }),
  ]);
  clearTimeout(timeout);
  if (!closed) {
    throw new Error(`Process ${child.pid ?? 'unknown'} did not close within ${timeoutMs}ms`);
  }
}

function isProcessGroupAlive(pid) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}

async function waitForProcessGroupExit(pid, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (isProcessGroupAlive(pid) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (isProcessGroupAlive(pid)) {
    throw new Error(`Process group ${pid} did not stop within ${timeoutMs}ms`);
  }
}

async function terminateProcessTree(child, windowsTracker = null) {
  if (!child.pid) return;

  if (process.platform === 'win32') {
    void getChildClosePromise(child);
    await terminateWindowsProcessTree(child, windowsTracker, waitForChildClose);
    return;
  }

  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch (error) {
    if (error?.code !== 'ESRCH' && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
    }
  }

  await waitForChildClose(child);
  await waitForProcessGroupExit(child.pid);
}

async function confirmClosedProcessTree(child, windowsTracker = null) {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    await confirmClosedWindowsProcessTree(child, windowsTracker);
    return;
  }
  try {
    await waitForProcessGroupExit(child.pid);
  } catch (error) {
    try {
      await terminateProcessTree(child);
    } catch (cleanupError) {
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}; cleanup also failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
      );
    }
    const leakError = new Error(`Process group ${child.pid} remained alive after its leader exited and was terminated`);
    leakError.shutdownConfirmed = true;
    throw leakError;
  }
}

function resolveResourcesDir(executablePath) {
  if (process.platform === 'darwin') {
    return path.join(path.dirname(executablePath), '..', 'Resources');
  }

  return path.join(path.dirname(executablePath), 'resources');
}

function resolveBundledProgram(executablePath, program) {
  const resourcesDir = resolveResourcesDir(executablePath);
  const binaryName = process.platform === 'win32' ? `${program}.exe` : program;
  const directPath = path.join(resourcesDir, 'python', binaryName);
  if (fs.existsSync(directPath) && fs.statSync(directPath).isFile()) {
    return directPath;
  }

  return path.join(resourcesDir, 'python', program, binaryName);
}

function readBuildManifest(content, label) {
  const manifest = JSON.parse(content);
  if (
    manifest.schemaVersion !== 2
    || typeof manifest.platform !== 'string'
    || typeof manifest.arch !== 'string'
    || typeof manifest.sourceHash !== 'string'
    || typeof manifest.compiledHash !== 'string'
    || typeof manifest.resourceHash !== 'string'
    || typeof manifest.runtimeDependencyHash !== 'string'
  ) {
    throw new Error(`${label} has an unsupported or incomplete build manifest`);
  }
  return manifest;
}

function validatePackagedUpdateConfig(executablePath) {
  const packageJson = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  // On Linux electron-builder writes this file again for each kind of package, in another order and with its own cache name.
  const cacheDirName = process.platform === 'linux' ? `${packageJson.name}-updater` : undefined;
  const expectedConfig = renderUpdateConfig(packageJson.build ?? {}, cacheDirName);
  if (expectedConfig === null) return;
  const updateConfigPath = path.join(resolveResourcesDir(executablePath), 'app-update.yml');
  if (!fs.existsSync(updateConfigPath)) {
    throw new Error(`Missing packaged updater configuration: ${updateConfigPath}`);
  }
  const packagedConfig = fs.readFileSync(updateConfigPath, 'utf8');
  const inOrder = (config) => config.trim().split('\n').sort().join('\n');
  if (inOrder(packagedConfig) !== inOrder(expectedConfig)) {
    throw new Error('The packaged updater configuration does not match the current provider, repository, and cache settings.');
  }
}

function validatePackagedBuild(executablePath, expectedManifest = null) {
  const workspaceManifestPath = path.join(distDir, 'build-manifest.json');
  if (!fs.existsSync(workspaceManifestPath)) {
    throw new Error('Missing dist/build-manifest.json. Rebuild the desktop package before smoke testing.');
  }

  const workspaceManifest = readBuildManifest(
    fs.readFileSync(workspaceManifestPath, 'utf8'),
    'The compiled workspace',
  );
  const currentSourceHash = computeBuildSourceHash(rootDir);
  const currentCompiledHash = computeCompiledOutputHash(rootDir);
  const currentResourceHash = computePackageResourceHash(rootDir, {
    platform: workspaceManifest.platform,
    arch: workspaceManifest.arch,
  });
  const currentRuntimeDependencyHash = computeRuntimeDependencySourceHash(rootDir, {
    platform: workspaceManifest.platform,
  });
  if (workspaceManifest.sourceHash !== currentSourceHash) {
    throw new Error('The compiled workspace is stale. Rebuild the desktop package before smoke testing.');
  }
  if (workspaceManifest.compiledHash !== currentCompiledHash) {
    throw new Error('The compiled workspace output changed after its manifest was written. Rebuild before smoke testing.');
  }
  if (workspaceManifest.resourceHash !== currentResourceHash) {
    throw new Error('The packaged resource inputs changed after the build manifest was written. Rebuild before smoke testing.');
  }
  if (workspaceManifest.runtimeDependencyHash !== currentRuntimeDependencyHash) {
    throw new Error('The installed runtime dependencies changed after the build manifest was written. Rebuild before smoke testing.');
  }
  if (expectedManifest && JSON.stringify(workspaceManifest) !== JSON.stringify(expectedManifest)) {
    throw new Error('The build manifest changed while the packaged smoke check was running.');
  }

  const asarPath = path.join(resolveResourcesDir(executablePath), 'app.asar');
  if (!fs.existsSync(asarPath)) {
    throw new Error(`Missing packaged app archive: ${asarPath}`);
  }
  verifyPackagedApplicationContents(rootDir, asarPath);
  const packagedManifest = readBuildManifest(
    readPackedFile(asarPath, 'dist/build-manifest.json').toString('utf8'),
    'The packaged app',
  );
  if (JSON.stringify(packagedManifest) !== JSON.stringify(workspaceManifest)) {
    throw new Error('The packaged desktop artifact does not match the current source tree. Rebuild it before smoke testing.');
  }
  const packagedCompiledHash = computePackagedCompiledOutputHash(
    asarPath,
    resolveResourcesDir(executablePath),
  );
  if (packagedCompiledHash !== workspaceManifest.compiledHash) {
    throw new Error('The packaged desktop code does not match the compiled workspace. Rebuild it before smoke testing.');
  }
  const packagedResourceHash = computePackagedResourceHash(resolveResourcesDir(executablePath), {
    platform: workspaceManifest.platform,
  });
  if (packagedResourceHash !== workspaceManifest.resourceHash) {
    throw new Error('The packaged desktop resources do not match the current build inputs. Rebuild before smoke testing.');
  }
  const packagedRuntimeDependencyHash = computePackagedRuntimeDependencyHash(rootDir, asarPath, {
    platform: workspaceManifest.platform,
  });
  const runtimeReceiptPath = path.join(resolveResourcesDir(executablePath), 'runtime-dependencies.json');
  if (!fs.existsSync(runtimeReceiptPath)) {
    throw new Error(`Missing packaged runtime dependency receipt: ${runtimeReceiptPath}`);
  }
  const expectedRuntimeReceipt = renderRuntimeDependencyReceipt(
    workspaceManifest.runtimeDependencyHash,
    packagedRuntimeDependencyHash,
  );
  if (fs.readFileSync(runtimeReceiptPath, 'utf8') !== expectedRuntimeReceipt) {
    throw new Error('The packaged runtime dependency receipt does not match the current build and package bytes.');
  }
  validatePackagedUpdateConfig(executablePath);
  verifyPackagedRuntimeIntegrityReceipt(rootDir, executablePath, workspaceManifest, {
    platform: workspaceManifest.platform,
  });

  return workspaceManifest;
}

async function validateBundledPython(executablePath, anisetteStatePath) {
  const helperPath = resolveBundledProgram(executablePath, 'sidelink-python');
  const identityPath = resolveBundledProgram(executablePath, 'sidelink-identity');
  for (const program of [helperPath, identityPath]) {
    if (!fs.existsSync(program)) throw new Error(`Missing bundled Python program: ${program}`);
  }

  const runHelper = ({ program = helperPath, args, input = null, timeoutMs = 30_000, expectExitCode = 0, label }) =>
    new Promise((resolve, reject) => {
      const child = spawn(program, args, {
        cwd: rootDir,
        detached: process.platform !== 'win32',
        env: { ...process.env, SIDELINK_ANISETTE_STATE_PATH: anisetteStatePath },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      void getChildClosePromise(child);
      const windowsTracker = process.platform === 'win32' && child.pid
        ? createWindowsDescendantTracker(child.pid)
        : null;

      let output = '';
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const timeoutError = new Error(`${label} timed out\n${output.trim()}`.trim());
        void terminateProcessTree(child, windowsTracker).then(
          () => reject(timeoutError),
          (cleanupError) => reject(new Error(
            `${timeoutError.message}\nFailed to stop the bundled Python process tree: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
          )),
        );
      }, timeoutMs);

      child.stdout.on('data', (chunk) => {
        output += chunk.toString();
      });

      child.stderr.on('data', (chunk) => {
        output += chunk.toString();
      });

      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!child.pid) {
          reject(err);
          return;
        }
        void terminateProcessTree(child, windowsTracker).then(
          () => reject(err),
          (cleanupError) => reject(new Error(
            `${err.message}\nFailed to stop the bundled Python process tree: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
          )),
        );
      });

      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        void confirmClosedProcessTree(child, windowsTracker).then(
          () => {
            if ((code ?? -1) !== expectExitCode) {
              reject(new Error(`${label} failed with exit code ${code ?? 'unknown'}\n${output.trim()}`.trim()));
              return;
            }
            resolve(output);
          },
          (cleanupError) => reject(new Error(
            `${label} left a process tree running: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
          )),
        );
      });

      if (input !== null) {
        child.stdin.write(input);
      }
      child.stdin.end();
    });

  const runBundledVersionCheck = async () => {
    try {
      return await runHelper({
        args: ['--command', 'version'],
        timeoutMs: 30_000,
        label: 'Bundled Python boot check',
      });
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes('timed out')) {
        throw error;
      }

      return runHelper({
        args: ['--command', 'version'],
        timeoutMs: 30_000,
        label: 'Bundled Python boot check',
      });
    }
  };

  const parseLastJsonLine = (output, label) => {
    const jsonLine = output
      .trim()
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .reverse()
      .find((line) => line.startsWith('{') && line.endsWith('}'));

    if (!jsonLine) {
      throw new Error(`${label} returned invalid JSON\n${output.trim()}`.trim());
    }

    try {
      return JSON.parse(jsonLine);
    } catch {
      throw new Error(`${label} returned invalid JSON\n${output.trim()}`.trim());
    }
  };

  const parseCommandOutput = (output, label) => {
    const trimmed = output.trim();
    if (!trimmed) {
      throw new Error(`${label} returned no output`);
    }

    try {
      return JSON.parse(trimmed);
    } catch {
      return parseLastJsonLine(output, label);
    }
  };

  const checkOutput = await runBundledVersionCheck();

  const checkParsed = parseCommandOutput(checkOutput, 'Bundled Python boot check');
  if (!checkParsed.bundled || !checkParsed.python) {
    throw new Error(`Bundled Python boot check failed\n${checkOutput.trim()}`.trim());
  }

  // Without --check the program would register a new machine at Apple.
  const identityOutput = await runHelper({
    program: identityPath,
    args: ['--check'],
    timeoutMs: 60_000,
    label: 'Bundled identity check',
  });

  if (parseLastJsonLine(identityOutput, 'Bundled identity check').ok !== true) {
    throw new Error(`Bundled identity check failed\n${identityOutput.trim()}`.trim());
  }

  const pmd3Output = await runHelper({
    args: ['--command', 'pmd3', 'version'],
    timeoutMs: 30_000,
    label: 'Bundled Python pmd3 CLI check',
  });
  const pinnedPmd3Version = fs.readFileSync(
    path.join(rootDir, 'python-bundle', 'requirements-python.txt'),
    'utf8',
  ).match(/^pymobiledevice3==([^\s#]+)$/m)?.[1];
  if (!pinnedPmd3Version || pmd3Output.trim() !== pinnedPmd3Version) {
    throw new Error(
      `Bundled Python pmd3 CLI version mismatch: expected ${pinnedPmd3Version ?? 'a pinned version'}, got ${pmd3Output.trim() || 'no output'}`,
    );
  }

  const gsaOutput = await runHelper({
    args: ['--command', 'gsa-auth'],
    input: JSON.stringify({ command: '__invalid_command__' }),
    label: 'Bundled Python gsa-auth check',
  });

  const gsaParsed = parseLastJsonLine(gsaOutput, 'Bundled Python gsa-auth check');
  if (gsaParsed.error_code !== -101) {
    throw new Error(`Bundled Python gsa-auth dispatch is broken\n${gsaOutput.trim()}`.trim());
  }
}

function walk(dirPath, matcher, results = []) {
  if (!fs.existsSync(dirPath)) return results;

  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const fullPath = path.join(dirPath, entry.name);
    if (matcher(fullPath, entry)) {
      results.push(fullPath);
    }
    if (entry.isDirectory()) {
      walk(fullPath, matcher, results);
    }
  }

  return results;
}

function resolveWindowsExecutablePaths(searchDir = distDir, expectedNames = null) {
  if (!fs.existsSync(searchDir)) return [];
  const names = expectedNames ?? (() => {
    const packageJson = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
    return [
      packageJson.build?.executableName,
      packageJson.build?.productName,
      packageJson.productName,
      packageJson.name,
    ];
  })();
  const expectedBasenames = new Set(
    names
      .filter((name) => typeof name === 'string' && name.length > 0)
      .map((name) => name.toLowerCase().endsWith('.exe') ? name.toLowerCase() : `${name}.exe`.toLowerCase()),
  );
  const candidates = [];
  for (const entry of fs.readdirSync(searchDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^win(?:-[a-z0-9]+)?-unpacked$/i.test(entry.name)) continue;
    const unpackedDir = path.join(searchDir, entry.name);
    for (const child of fs.readdirSync(unpackedDir, { withFileTypes: true })) {
      if (child.isFile() && child.name.toLowerCase().endsWith('.exe')) {
        candidates.push(path.join(unpackedDir, child.name));
      }
    }
  }
  const preferred = candidates.find(
    (candidate) => expectedBasenames.has(path.basename(candidate).toLowerCase()),
  );
  if (preferred) return [preferred];
  if (candidates.length <= 1) return candidates;
  throw new Error(
    `Could not identify the packaged Windows application executable among: ${candidates.join(', ')}`,
  );
}

function resolveExecutablePaths() {
  const argPath = process.argv[2];
  if (argPath) {
    return [path.resolve(rootDir, argPath)];
  }

  if (process.platform === 'darwin') {
    const apps = walk(distDir, (fullPath, entry) => entry.isDirectory() && fullPath.endsWith('.app'));
    const preferredSegment = process.arch === 'x64' ? 'mac-x64' : 'mac-arm64';
    const sortedApps = apps.sort((left, right) => {
      const normalize = (value) => value.replace(/\\/g, '/');
      const leftPath = normalize(left);
      const rightPath = normalize(right);
      const score = (value) => {
        if (value.includes(preferredSegment)) return 0;
        if (value.includes('/dist/mac/')) return 1;
        return 2;
      };
      const leftPreferred = score(leftPath);
      const rightPreferred = score(rightPath);
      if (leftPreferred !== rightPreferred) return leftPreferred - rightPreferred;
      return left.localeCompare(right);
    });
    return sortedApps
      .map((appPath) => path.join(appPath, 'Contents', 'MacOS', path.basename(appPath, '.app')))
      .filter((candidate) => fs.existsSync(candidate));
  }

  if (process.platform === 'win32') {
    return resolveWindowsExecutablePaths();
  }

  const linuxCandidates = walk(distDir, (fullPath, entry) => entry.isFile() && /\/linux-unpacked\//.test(fullPath.replace(/\\/g, '/')));
  const preferredLinux = linuxCandidates.find((value) => path.basename(value) === 'SideLink' || path.basename(value) === 'sidelink');
  return [preferredLinux || linuxCandidates[0]].filter(Boolean);
}

async function launchExecutable(executablePath, expectedManifest) {
  validatePackagedBuild(executablePath, expectedManifest);
  console.log(`[desktop:smoke] Launching ${path.relative(rootDir, executablePath)}`);
  const smokeDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-desktop-smoke-'));
  const smokeChallenge = crypto.randomBytes(16).toString('hex');
  const successMarker = `[desktop:smoke] packaged startup check passed ${smokeChallenge}`;
  let safeToCleanup = false;

  try {
    await new Promise((resolve, reject) => {
      const child = spawn(executablePath, [], {
        cwd: rootDir,
        detached: process.platform !== 'win32',
        env: {
          ...process.env,
          SIDELINK_SMOKE_TEST: '1',
          SIDELINK_DISABLE_KEYCHAIN: '1',
          SIDELINK_SKIP_AUTO_UPDATER: '1',
          SIDELINK_DATA_DIR: smokeDataDir,
          SIDELINK_UPLOAD_DIR: path.join(smokeDataDir, 'uploads'),
          SIDELINK_HOST: '127.0.0.1',
          SIDELINK_PORT: '0',
          SIDELINK_SMOKE_CHALLENGE: smokeChallenge,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      void getChildClosePromise(child);
      const windowsTracker = process.platform === 'win32' && child.pid
        ? createWindowsDescendantTracker(child.pid)
        : null;

      let output = '';
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const timeoutError = new Error(`Timed out after ${TIMEOUT_MS}ms\n${output.trim()}`.trim());
        void terminateProcessTree(child, windowsTracker).then(
          () => {
            safeToCleanup = true;
            reject(timeoutError);
          },
          (cleanupError) => reject(new Error(
            `${timeoutError.message}\nFailed to stop the packaged process tree: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
          )),
        );
      }, TIMEOUT_MS);

      child.stdout.on('data', (chunk) => {
        const text = chunk.toString();
        output += text;
        process.stdout.write(text);
      });

      child.stderr.on('data', (chunk) => {
        const text = chunk.toString();
        output += text;
        process.stderr.write(text);
      });

      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!child.pid) {
          safeToCleanup = true;
          reject(err);
          return;
        }
        void terminateProcessTree(child, windowsTracker).then(
          () => {
            safeToCleanup = true;
            reject(err);
          },
          (cleanupError) => reject(new Error(
            `${err.message}\nFailed to stop the packaged process tree: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
          )),
        );
      });

      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (code === 0 && output.includes(successMarker)) {
          void confirmClosedProcessTree(child, windowsTracker).then(
            () => {
              safeToCleanup = true;
              resolve();
            },
            (cleanupError) => {
              safeToCleanup = cleanupError?.shutdownConfirmed === true;
              reject(new Error(
                `Packaged app left a process tree running: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
              ));
            },
          );
          return;
        }

        const exitError = code === 0
          ? new Error(`Packaged app exited without its startup success marker\n${output.trim()}`.trim())
          : new Error(`Packaged app exited with code ${code ?? 'unknown'}\n${output.trim()}`.trim());
        void terminateProcessTree(child, windowsTracker).then(
          () => {
            safeToCleanup = true;
            reject(exitError);
          },
          (cleanupError) => reject(new Error(
            `${exitError.message}\nFailed to stop the packaged process tree: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
          )),
        );
      });
    });
  } finally {
    if (safeToCleanup) {
      fs.rmSync(smokeDataDir, { recursive: true, force: true });
    } else {
      console.warn(`[desktop:smoke] Preserving ${smokeDataDir} because process shutdown was not confirmed`);
    }
  }
}

// Without a whole signature macOS calls a downloaded app damaged, and shows none of its notifications.
function verifyMacSignature(executablePath) {
  const checked = spawnSync('codesign', ['--verify', '--deep', '--strict', path.resolve(executablePath, '../../..')], { encoding: 'utf8' });
  if (checked.status !== 0) throw new Error(`The signature of the packaged app does not fit: ${checked.stderr || checked.error?.message}`);
}

async function main() {
  const executablePaths = resolveExecutablePaths();

  if (executablePaths.length === 0) {
    throw new Error('Could not find a packaged desktop executable in dist/.');
  }

  let lastError = null;

  for (const executablePath of executablePaths) {
    try {
      const manifest = validatePackagedBuild(executablePath);
      if (process.platform === 'darwin') verifyMacSignature(executablePath);
      const identityDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-smoke-identity-'));
      try {
        await validateBundledPython(executablePath, path.join(identityDir, 'anisette.provisioning'));
      } finally {
        fs.rmSync(identityDir, { recursive: true, force: true });
      }
      await launchExecutable(executablePath, manifest);
      return;
    } catch (error) {
      lastError = error;
      const message = error instanceof Error ? error.message : String(error);
      if (process.platform === 'darwin' && /Unknown system error -86|bad CPU type/i.test(message)) {
        console.warn(`[desktop:smoke] Skipping incompatible macOS build ${path.relative(rootDir, executablePath)} (${message})`);
        continue;
      }

      throw error;
    }
  }

  throw lastError ?? new Error('Could not launch any packaged desktop executable in dist/.');
}

if (require.main === module) {
  main().catch((error) => {
    console.error('[desktop:smoke] failed:', error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}

module.exports = {
  confirmClosedProcessTree,
  resolveResourcesDir,
  resolveWindowsExecutablePaths,
  terminateProcessTree,
  validatePackagedBuild,
  validatePackagedUpdateConfig,
};
