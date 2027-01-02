#!/usr/bin/env node

// ─── System Dependency Preflight ─────────────────────────────────────
// Ensures all external (non-npm) tools are available.
// Runs automatically via npm postinstall.
//
// Cross-platform strategy:
//   1. macOS only: Check for Homebrew
//   2. Check for Python 3.11 to 3.14 (Homebrew on macOS, system on Linux/Windows)
//   3. Create project-local .venv with required Python packages
//      (anisette, pymobiledevice3, etc.)
//   4. Check for platform-specific USB stack:
//      - macOS:   libimobiledevice (via Homebrew)
//      - Linux:   usbmuxd service
//      - Windows: Apple Mobile Device Service (via iTunes)
//
// Note: Xcode CLI Tools are NOT required. Native modules (better-sqlite3)
// use bundled prebuilt binaries. The pure TS signer replaces codesign.

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const PLATFORM = os.platform(); // 'darwin' | 'linux' | 'win32'
const IS_WIN = PLATFORM === 'win32';
const IS_MAC = PLATFORM === 'darwin';
const IS_LINUX = PLATFORM === 'linux';

// ── Helpers ──────────────────────────────────────────────────────────

/**
 * Cross-platform which: find an executable on PATH.
 * Returns the full path or null.
 */
function which(cmd) {
  if (IS_WIN) {
    const r = spawnSync('where', [cmd], {
      encoding: 'utf8', timeout: 5000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return r.status === 0 ? r.stdout.trim().split(/\r?\n/)[0].trim() : null;
  }
  const r = spawnSync('which', [cmd], {
    encoding: 'utf8', timeout: 5000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return r.status === 0 ? r.stdout.trim() : null;
}

function run(cmd, args, opts = {}) {
  return spawnSync(cmd, args, {
    encoding: 'utf8',
    timeout: opts.timeout ?? 30000,
    stdio: opts.stdio ?? 'inherit',
    ...opts,
  });
}

const ok   = (msg) => console.log(`\x1b[32m✓\x1b[0m ${msg}`);
const warn = (msg) => console.log(`\x1b[33m⚠\x1b[0m ${msg}`);
const fail = (msg) => console.log(`\x1b[31m✗\x1b[0m ${msg}`);
const info = (msg) => console.log(`  ${msg}`);

// ── Python Discovery ─────────────────────────────────────────────────

// The locked packages install on these. Newest last.
const PYTHON_MINORS = [11, 12, 13, 14];
const PYTHON_RANGE = `Python 3.${PYTHON_MINORS[0]} to 3.${PYTHON_MINORS.at(-1)}`;

/** The minor version a Python says it has, or null when it does not run. */
function pythonMinor(cmd, args = []) {
  const r = spawnSync(cmd, [...args, '--version'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] });
  const m = `${r.stdout || ''}${r.stderr || ''}`.match(/Python 3\.(\d+)/);
  return m ? Number(m[1]) : null;
}

const isSupportedPython = (minor) => PYTHON_MINORS.includes(minor);

/**
 * Find the newest Python the locked packages work with.
 * Checks platform-specific locations, then falls back to PATH.
 */
function findPython3() {
  if (IS_MAC) {
    // Prefer Homebrew pythons (descending version)
    const brewPrefix = which('brew')
      ? spawnSync('brew', ['--prefix'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] }).stdout.trim()
      : '/opt/homebrew';

    for (const minor of PYTHON_MINORS.toReversed()) {
      const candidate = path.join(brewPrefix, 'bin', `python3.${minor}`);
      if (fs.existsSync(candidate)) return candidate;
    }
  }

  if (IS_WIN) {
    // Windows: check common Python install locations
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    for (const minor of PYTHON_MINORS.toReversed()) {
      const candidate = path.join(localAppData, 'Programs', 'Python', `Python3${minor}`, 'python.exe');
      if (fs.existsSync(candidate)) return candidate;
    }
  }

  // All platforms: try python3 (or python on Windows) on PATH
  const pythonCmd = IS_WIN ? 'python' : 'python3';
  const sys = which(pythonCmd);
  if (sys && isSupportedPython(pythonMinor(sys))) return sys;

  // Linux: python3 can be too new or too old while a fitting one sits beside it
  if (!IS_WIN) {
    for (const minor of PYTHON_MINORS.toReversed()) {
      const versioned = which(`python3.${minor}`);
      if (versioned) return versioned;
    }
  }

  // Windows: also try the py launcher
  if (IS_WIN) {
    const py = which('py');
    if (py && isSupportedPython(pythonMinor(py))) return py;
  }

  return null;
}

// ── Check: Homebrew (macOS only) ─────────────────────────────────────

function checkBrew() {
  if (!IS_MAC) return true; // N/A on other platforms

  if (which('brew')) {
    ok('Homebrew');
    return true;
  }

  warn('Homebrew not found.');
  info('Install manually: https://brew.sh');
  return false;
}

// ── Check: Python ────────────────────────────────────────────────────

function checkPython() {
  const py = findPython3();
  if (py) {
    const r = spawnSync(py, ['--version'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] });
    const ver = (r.stdout || r.stderr || '').trim();
    ok(`Python 3 (${ver} — ${py})`);
    return true;
  }

  const other = pythonMinor(IS_WIN ? 'python' : 'python3');
  fail(`${PYTHON_RANGE} not found.${other === null ? '' : ` Python 3.${other} is here, but some packages do not install on it.`}`);
  if (IS_MAC) {
    info('Install: brew install python@3.13');
  } else if (IS_LINUX) {
    info('Install: sudo apt install python3 python3-venv  (Debian/Ubuntu)');
    info('     or: sudo dnf install python3              (Fedora)');
  } else if (IS_WIN) {
    info('Install from: https://www.python.org/downloads/');
    info('Make sure to check "Add Python to PATH" during installation.');
  }
  return false;
}

// ── Check: Python venv with all packages ─────────────────────────────

function checkVenv() {
  const venvDir = path.join(process.cwd(), '.venv');
  const venvPython = IS_WIN
    ? path.join(venvDir, 'Scripts', 'python.exe')
    : path.join(venvDir, 'bin', 'python3');
  const runtimeLock = path.join(process.cwd(), 'python-bundle', 'requirements.lock');
  const bootstrapLock = path.join(process.cwd(), 'python-bundle', 'requirements-bootstrap.lock');

  const py = findPython3();
  if (!py) {
    warn(`Cannot set up Python venv — ${PYTHON_RANGE} not available.`);
    return false;
  }

  // Create venv if it doesn't exist or if it's stale (broken interpreter)
  let needsCreation = !fs.existsSync(venvPython);
  if (!needsCreation) {
    // Verify the venv interpreter actually works (catches moved/renamed projects)
    const probe = run(venvPython, ['-c', 'print("ok")'], {
      timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const broken = probe.status !== 0 || !(probe.stdout || '').includes('ok');
    if (broken || !isSupportedPython(pythonMinor(venvPython))) {
      warn(`Existing .venv is ${broken ? 'stale (broken interpreter)' : `not on ${PYTHON_RANGE}`}. Recreating...`);
      fs.rmSync(venvDir, { recursive: true, force: true });
      needsCreation = true;
    }
  }
  if (needsCreation) {
    info('Creating Python virtual environment (.venv)...');
    const r = run(py, ['-m', 'venv', venvDir], { timeout: 30000 });
    if (r.status !== 0) {
      warn('Failed to create .venv');
      info(`Run manually: ${py} -m venv .venv`);
      if (IS_LINUX) info('You may need: sudo apt install python3-venv');
      return false;
    }
  }

  if (!fs.existsSync(runtimeLock) || !fs.existsSync(bootstrapLock)) {
    warn('A required Python dependency lock is missing.');
    return false;
  }

  // Reconcile on every install. pip performs no download when the exact locked
  // environment is already present, but repairs stale or mismatched versions.
  info('Verifying Python packages against the hashed runtime lock...');
  const bootstrapArgs = [
    '-m', 'pip', 'install', '--require-hashes', '-r', bootstrapLock,
  ];
  const bootstrapR = run(venvPython, bootstrapArgs, { timeout: 300000 });
  if (bootstrapR.status !== 0) {
    warn('Failed to install the hashed Python build backend.');
    info(`Run manually: ${venvPython} ${bootstrapArgs.join(' ')}`);
    return false;
  }
  const installArgs = [
    '-m', 'pip', 'install', '--no-build-isolation', '--require-hashes', '-r', runtimeLock,
  ];
  const installR = run(venvPython, installArgs, { timeout: 300000 });
  if (installR.status !== 0) {
    warn('Failed to install Python packages from the hashed runtime lock.');
    info(`Run manually: ${venvPython} ${installArgs.join(' ')}`);
    return false;
  }

  const checkR = run(venvPython, ['-m', 'pip', 'check'], { timeout: 30000 });
  if (checkR.status !== 0) {
    warn('Python package dependency verification failed.');
    info(`Run manually: ${venvPython} -m pip check`);
    return false;
  }

  ok('Python venv matches hashed runtime lock');
  return true;
}

// ── Check: USB stack (platform-specific) ─────────────────────────────

function checkUsbStack() {
  if (IS_MAC) return checkUsbStackMac();
  if (IS_LINUX) return checkUsbStackLinux();
  if (IS_WIN) return checkUsbStackWindows();
  return false;
}

/** macOS: libimobiledevice via Homebrew.
 *
 * Runs via `npm install` postinstall, so it must not surprise users by
 * running `brew install` without consent. By default we only check + print
 * manual instructions; auto-install is opt-in via SIDELINK_AUTO_INSTALL=1
 * (used by CI and by our packaged-installer flow).
 */
function checkUsbStackMac() {
  if (which('idevice_id') || which('ideviceinfo')) {
    ok('libimobiledevice');
    return true;
  }

  if (!which('brew')) {
    warn('libimobiledevice not found and Homebrew is unavailable.');
    info('Install Homebrew (https://brew.sh) then: brew install libimobiledevice');
    return false;
  }

  const autoInstall = process.env.SIDELINK_AUTO_INSTALL === '1';
  if (!autoInstall) {
    warn('libimobiledevice is missing.');
    info('Run: brew install libimobiledevice');
    info('Or set SIDELINK_AUTO_INSTALL=1 to auto-install during this preflight.');
    return false;
  }

  info('SIDELINK_AUTO_INSTALL=1 set; installing libimobiledevice...');
  const r = run('brew', ['install', 'libimobiledevice'], { timeout: 300000 });
  if (r.status === 0) {
    ok('libimobiledevice installed');
    return true;
  }

  warn('Failed to install libimobiledevice.');
  info('Install manually: brew install libimobiledevice');
  return false;
}

/** Linux: usbmuxd daemon (talks to iOS devices over USB) */
function checkUsbStackLinux() {
  // usbmuxd may be running as a service even if the binary isn't on PATH
  if (which('usbmuxd') || fs.existsSync('/run/usbmuxd') || fs.existsSync('/var/run/usbmuxd')) {
    ok('usbmuxd');
    return true;
  }

  warn('usbmuxd not found.');
  info('Install: sudo apt install usbmuxd         (Debian/Ubuntu)');
  info('     or: sudo dnf install usbmuxd         (Fedora)');
  info('     or: sudo pacman -S usbmuxd           (Arch)');
  return false;
}

/** Windows: Apple Mobile Device Service (bundled with iTunes) */
function checkUsbStackWindows() {
  // Check if Apple Mobile Device Service is registered and running
  const r = spawnSync('sc', ['query', 'Apple Mobile Device Service'], {
    encoding: 'utf8', timeout: 5000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (r.status === 0 && (r.stdout || '').includes('RUNNING')) {
    ok('Apple Mobile Device Service (iTunes)');
    return true;
  }

  // Fallback: check for Apple Mobile Device Support directory
  const commonFiles = process.env['CommonProgramFiles'] || 'C:\\Program Files\\Common Files';
  const amdDir = path.join(commonFiles, 'Apple', 'Mobile Device Support');
  if (fs.existsSync(amdDir)) {
    ok('Apple Mobile Device Support');
    return true;
  }

  warn('Apple Mobile Device Service not found.');
  info('Install iTunes from https://www.apple.com/itunes/ or the Microsoft Store.');
  info('iTunes includes the USB drivers needed for iOS device communication.');
  return false;
}

// ── Main ─────────────────────────────────────────────────────────────

function main() {
  console.log('\n\x1b[1m[sidelink] Checking system dependencies...\x1b[0m\n');

  const brew   = checkBrew();
  const python = checkPython();
  const venv   = python ? checkVenv() : false;
  const usb    = checkUsbStack();

  console.log('');

  if (python && venv && usb) {
    console.log('\x1b[32m\x1b[1m[sidelink] All dependencies ready.\x1b[0m\n');
  } else {
    console.log('\x1b[33m\x1b[1m[sidelink] Some dependencies are missing \u2014 see above.\x1b[0m');
    console.log('The server will start but some features may not work until they are installed.\n');
  }
}

if (require.main === module) main();

module.exports = { findPython3, isSupportedPython };
