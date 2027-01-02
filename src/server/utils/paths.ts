// ─── Cross-Platform Path Utilities ──────────────────────────────────
// Platform-aware path resolution for data directories, temp files,
// Python binary, and other resources. Eliminates hardcoded Unix paths.

import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { chosenUploads, readSetting, usualDataFolder, writeWhole } from '../../shared/folder';

/**
 * The two Python programs that come with the packaged app. What goes into
 * each, and why there are two: python-bundle/programs.py
 */
export type BundledProgram = 'sidelink-python' | 'sidelink-identity';

function resolveBundledProgram(baseDir: string, program: BundledProgram): string | null {
  const binaryName = `${program}${getExeExtension()}`;
  const directPath = path.join(baseDir, binaryName);
  if (fs.existsSync(directPath) && fs.statSync(directPath).isFile()) {
    return directPath;
  }

  const bundledDirPath = path.join(baseDir, program, binaryName);
  if (fs.existsSync(bundledDirPath) && fs.statSync(bundledDirPath).isFile()) {
    return bundledDirPath;
  }

  return null;
}

/** Where a bundled program is, or null when SideLink runs from source without one. */
export function findBundledProgram(program: BundledProgram): string | null {
  const place = resolveBundledProgram(path.join(getResourcesPath(), 'python'), program)
    ?? resolveBundledProgram(path.join(process.cwd(), 'python-bundle', 'dist', getPlatformArch()), program);
  // Without it, everything that follows would look for a Python of this computer.
  if (!place && isFromNpx()) throw new MissingPartsError([program]);
  return place;
}

/** `npx sidelink` brings all that SideLink needs, and nothing else may take the place of a part. */
const isFromNpx = () => process.env.SIDELINK_STARTED_BY === 'npx';

export class MissingPartsError extends Error {
  constructor(parts: string[]) {
    super([
      `Some of SideLink is missing on this computer: ${parts.join(', ')}. A virus scanner can have taken it away.`,
      'To get it again, run npx sidelink remove, then npx sidelink. Your accounts and apps stay.',
      `If it goes missing once more, allow this folder in your virus scanner: ${getResourcesPath()}`,
    ].join('\n'));
    this.name = 'MissingPartsError';
  }
}

/** Before anything starts, also at login, where nobody sees what goes wrong later. */
export function throwWhenPartsAreMissing(): void {
  if (!isFromNpx()) return;
  const isMissing = (program: BundledProgram) => {
    try { return !findBundledProgram(program); } catch { return true; }
  };
  const missing: string[] = (['sidelink-python', 'sidelink-identity'] as const).filter(isMissing);
  if (!fs.existsSync(getHelperIpaPath())) missing.push('SidelinkHelper.ipa');
  if (missing.length > 0) throw new MissingPartsError(missing);
}

/**
 * Detect if the app is running as a packaged Electron app.
 * When packaged, resources live inside the .asar or extraResources.
 */
export function isPackaged(): boolean {
  // Electron sets this on the app module and also on process
  return (
    !!(process as any).resourcesPath ||
    (typeof process.mainModule?.filename === 'string' && process.mainModule.filename.includes('app.asar'))
  );
}

/**
 * Get the Electron resources path (for extraResources like bundled Python binary).
 * Falls back to a development path if not packaged.
 */
export function getResourcesPath(): string {
  if ((process as any).resourcesPath) {
    return (process as any).resourcesPath;
  }
  // Development fallback: project root
  return process.cwd();
}

/**
 * Get the platform-appropriate default data directory.
 *
 * - macOS:  ~/Library/Application Support/Sidelink
 * - Windows: %APPDATA%/Sidelink
 * - Linux:  ~/.config/sidelink
 * - Dev:    <cwd>/tmp/desktop (when SIDELINK_DEV=1 or not packaged)
 */
export function getDefaultDataDir(): string {
  // Explicit override
  const envDir = readSetting(['SIDELINK_DATA_DIR', 'DATA_DIR']);
  if (envDir) return path.resolve(envDir);

  // In development, use local tmp
  if (!isPackaged()) {
    return path.join(process.cwd(), 'tmp', 'desktop');
  }

  return usualDataFolder();
}

/** Where app files are kept. Throws when somebody chose a folder that cannot be it. */
export const getDefaultUploadDir = (dataDir: string = getDefaultDataDir()): string => chosenUploads(dataDir) ?? path.join(dataDir, 'uploads');

/**
 * Get the platform/arch identifier for binary resolution.
 * Returns strings like: 'darwin-arm64', 'win32-x64', 'linux-x64'
 */
export function getPlatformArch(): string {
  return `${process.platform}-${process.arch}`;
}

/**
 * Get the executable file extension for the current platform.
 */
export function getExeExtension(): string {
  return process.platform === 'win32' ? '.exe' : '';
}

/**
 * Resolve the path to the bundled Python binary.
 *
 * In production (packaged): <resources>/python/sidelink-python[.exe]
 * In development: falls back to venv or system python3
 */
export function getPythonBinaryPath(): string {
  const bundledPath = findBundledProgram('sidelink-python');
  if (bundledPath) {
    return bundledPath;
  }

  // Development fallback: venv python
  if (process.platform !== 'win32') {
    const venvPython = path.join(process.cwd(), '.venv', 'bin', 'python3');
    if (fs.existsSync(venvPython)) return venvPython;
  } else {
    const venvPython = path.join(process.cwd(), '.venv', 'Scripts', 'python.exe');
    if (fs.existsSync(venvPython)) return venvPython;
  }

  // Packaged app fallback: find system python3 matching bundled packages
  if (process.platform !== 'win32') {
    // Prefer versioned python matching bundled site-packages (cpython-313)
    const candidates = [
      '/opt/homebrew/bin/python3.13',
      '/usr/local/bin/python3.13',
      '/opt/homebrew/bin/python3',
      '/usr/local/bin/python3',
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) return candidate;
    }
  }

  // Last resort: system python
  return process.platform === 'win32' ? 'python' : 'python3';
}

/**
 * Check if we have a bundled Python binary (vs. falling back to system Python).
 */
export function hasBundledPython(): boolean {
  return findBundledProgram('sidelink-python') !== null;
}

/**
 * Locate the pymobiledevice3 CLI executable.
 *
 * Search order:
 *   1. Project venv (installed by system-deps-preflight)
 *   2. Platform-specific user/system pip install locations
 *   3. null (caller should fall back to `python3 -m pymobiledevice3`)
 *
 * The result is cached for the process lifetime.
 */
let _pmd3ExePath: string | null | undefined; // undefined = not yet resolved

export function findPmd3Executable(): string | null {
  if (_pmd3ExePath !== undefined) return _pmd3ExePath;

  const isWin = process.platform === 'win32';
  const exeName = isWin ? 'pymobiledevice3.exe' : 'pymobiledevice3';

  // 1. Project venv (preferred — managed by system-deps-preflight)
  const venvBin = isWin
    ? path.join(process.cwd(), '.venv', 'Scripts', exeName)
    : path.join(process.cwd(), '.venv', 'bin', exeName);
  if (fs.existsSync(venvBin)) {
    _pmd3ExePath = venvBin;
    return venvBin;
  }

  // 2. Platform-specific user/system install locations
  const home = os.homedir();
  const candidates: string[] = [];

  if (process.platform === 'darwin') {
    // macOS: user pip installs per Python version, then Homebrew / system-wide
    for (const ver of ['3.13', '3.12', '3.11', '3.10', '3.9']) {
      candidates.push(path.join(home, 'Library', 'Python', ver, 'bin', 'pymobiledevice3'));
    }
    candidates.push('/opt/homebrew/bin/pymobiledevice3', '/usr/local/bin/pymobiledevice3');
  } else if (process.platform === 'linux') {
    // Linux: user pip (~/.local/bin), then system-wide
    candidates.push(
      path.join(home, '.local', 'bin', 'pymobiledevice3'),
      '/usr/local/bin/pymobiledevice3',
      '/usr/bin/pymobiledevice3',
    );
  } else if (isWin) {
    // Windows: user pip installs per Python version
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    for (const ver of ['313', '312', '311', '310']) {
      candidates.push(path.join(appData, 'Python', `Python${ver}`, 'Scripts', exeName));
      candidates.push(path.join(localAppData, 'Programs', 'Python', `Python${ver}`, 'Scripts', exeName));
    }
  }

  for (const p of candidates) {
    if (fs.existsSync(p)) {
      _pmd3ExePath = p;
      return p;
    }
  }

  _pmd3ExePath = null;
  return null;
}

/**
 * pymobiledevice3 keeps its records of phones in a folder in the person's home.
 * SideLink uses that one when it is there already, and otherwise makes one in
 * its data folder, so nothing is left behind when SideLink is removed.
 */
export function phoneRecordsEnv(): Record<string, string> {
  const dataDir = getDefaultDataDir();
  const home = os.homedir();
  const [setting, name, usual] = process.platform === 'linux'
    ? ['XDG_DATA_HOME', 'pymobiledevice3', process.env.XDG_DATA_HOME || path.join(home, '.local', 'share')]
    : [process.platform === 'win32' ? 'USERPROFILE' : 'HOME', '.pymobiledevice3', home];
  const useUsual = !fs.existsSync(path.join(dataDir, name)) && fs.existsSync(path.join(usual, name));
  return useUsual ? {} : { [setting]: dataDir };
}

/**
 * Resolve the scripts directory.
 * Packaged: <resources>/scripts/
 * Development: <cwd>/scripts/
 */
export function getScriptsPath(): string {
  if (isPackaged()) {
    const resourcesDir = getResourcesPath();
    const bundled = path.join(resourcesDir, 'scripts');
    if (fs.existsSync(bundled)) return bundled;
  }
  return path.join(process.cwd(), 'scripts');
}

/**
 * Resolve the bundled Python packages directory (site-packages).
 * Returns null in development (venv handles it) or if not bundled.
 */
export function getPythonPackagesPath(): string | null {
  if (isPackaged()) {
    const resourcesDir = getResourcesPath();
    const bundled = path.join(resourcesDir, 'python-packages');
    if (fs.existsSync(bundled)) return bundled;
  }
  return null;
}

/** Where SideLink puts an iPhone app it built itself. */
export function getBuiltHelperIpaPath(): string {
  return path.join(process.cwd(), 'tmp', 'helper', 'SidelinkHelper.ipa');
}

/**
 * Resolve the path to the bundled helper IPA.
 */
export function getHelperIpaPath(): string {
  // Somebody's own file. SideLink only reads it.
  const envPath = process.env.SIDELINK_HELPER_IPA_PATH;
  if (envPath) return path.resolve(envPath);

  // Bundled in resources
  const resourcesDir = getResourcesPath();
  const bundledPath = path.join(resourcesDir, 'helper', 'SidelinkHelper.ipa');
  if (fs.existsSync(bundledPath)) return bundledPath;

  // Development fallback
  return getBuiltHelperIpaPath();
}

/** Creates a folder only this user can open, and closes one an older version left open. */
export function ensurePrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  makePrivate(dir, 0o700);
}

/** Windows keeps files private through the user folder, so this changes nothing there. */
export function makePrivate(target: string, mode: 0o600 | 0o700): void {
  try {
    fs.chmodSync(target, mode);
  } catch (error) {
    console.warn(`[storage] Could not make ${target} private: ${(error as Error).message}`);
  }
}

/** Only a clear "no such file" counts. A disk that cannot be read right now says nothing about the file. */
export function isFileGone(file: string): boolean {
  try {
    return fs.statSync(file, { throwIfNoEntry: false }) === undefined;
  } catch {
    return false;
  }
}

/** Tells whether a file is still the same one without reading it. The system sets this time with every change, and no program can set it back. Null when it is gone. */
export function stampOf(file: string): { size: number; changedAtMs: number } | null {
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  return stat ? { size: stat.size, changedAtMs: stat.ctimeMs } : null;
}

/** Writes the whole file, or leaves the old one as it was. Only this user can read it. */
export function writePrivateFile(target: string, contents: string | Buffer): void {
  ensurePrivateDir(path.dirname(target));
  writeWhole(target, contents);
}

/**
 * Get platform display name for UI.
 */
export function getPlatformDisplayName(): string {
  switch (process.platform) {
    case 'darwin': return 'macOS';
    case 'win32': return 'Windows';
    case 'linux': return 'Linux';
    default: return process.platform;
  }
}
