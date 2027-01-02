import path from 'node:path';
import { runCommand } from '../utils/command';
import { checkAnisetteHelper, machineIdentityPath } from './anisette';
import { keepAnswer, markOf } from '../utils/keep-answer';
import { findBundledProgram, getPythonBinaryPath, getScriptsPath, hasBundledPython, isPackaged } from '../utils/paths';

export interface AppleRuntimeDiagnostics {
  isPackaged: boolean;
  hasBundledPython: boolean;
  pythonBinaryPath: string;
  scriptsPath: string;
  ready: boolean;
  checks: {
    helperBinary: boolean;
    selfCheck: boolean;
    anisette: boolean;
    gsaDispatch: boolean;
  };
  error?: string;
}

function parseLastJsonLine(output: string): Record<string, unknown> {
  const jsonLine = output
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .reverse()
    .find((line) => line.startsWith('{') && line.endsWith('}'));

  if (!jsonLine) {
    throw new Error(`The answer cannot be read: ${output.trim().slice(0, 300)}`);
  }

  try {
    return JSON.parse(jsonLine) as Record<string, unknown>;
  } catch {
    throw new Error(`The answer cannot be read: ${output.trim().slice(0, 300)}`);
  }
}

function parseCommandOutput(output: string, label: string): Record<string, unknown> {
  const trimmed = output.trim();
  if (!trimmed) {
    throw new Error(`${label} gave no answer`);
  }

  try {
    return JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return parseLastJsonLine(output);
  }
}

async function runBundledVersionCheck(command: string): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  let lastResult = await runCommand(command, {
    args: ['--command', 'version'],
    timeoutMs: 30_000,
  });

  if (!lastResult.timedOut) {
    return lastResult;
  }

  lastResult = await runCommand(command, {
    args: ['--command', 'version'],
    timeoutMs: 30_000,
  });

  return lastResult;
}

/** The pages ask every 15 seconds. The programs are only started again when one of them has changed. */
export const diagnoseAppleRuntime = keepAnswer(
  startAppleRuntime,
  () => [
    getPythonBinaryPath(), findBundledProgram('sidelink-identity') ?? path.join(getScriptsPath(), 'anisette-helper.py'),
    path.join(getScriptsPath(), 'gsa-auth-helper.py'), machineIdentityPath(),
  ].map(markOf).join('\n'),
  (diagnostics) => diagnostics.ready,
);

async function startAppleRuntime(): Promise<AppleRuntimeDiagnostics> {
  const pythonBinaryPath = getPythonBinaryPath();
  const scriptsPath = getScriptsPath();
  const bundled = hasBundledPython();

  const diagnostics: AppleRuntimeDiagnostics = {
    isPackaged: isPackaged(),
    hasBundledPython: bundled,
    pythonBinaryPath,
    scriptsPath,
    ready: false,
    checks: {
      helperBinary: Boolean(pythonBinaryPath),
      selfCheck: false,
      anisette: false,
      gsaDispatch: false,
    },
  };

  try {
    if (bundled) {
      const selfCheck = await runBundledVersionCheck(pythonBinaryPath);
      const selfCheckParsed = parseCommandOutput(`${selfCheck.stdout}\n${selfCheck.stderr}`, 'The part of SideLink that signs in to Apple');
      if (
        selfCheck.exitCode !== 0
        || selfCheckParsed.bundled !== true
        || typeof selfCheckParsed.python !== 'string'
      ) {
        throw new Error(`The part of SideLink that signs in to Apple did not start: ${(selfCheck.stderr || selfCheck.stdout).trim().slice(0, 300)}`);
      }
    }
    diagnostics.checks.selfCheck = true;

    const anisette = await checkAnisetteHelper();
    if (anisette.exitCode !== 0 || parseLastJsonLine(anisette.stdout).ok !== true) {
      throw new Error(`SideLink could not make the identity Apple asks for: ${(anisette.stdout || anisette.stderr).trim().slice(0, 300)}`);
    }
    diagnostics.checks.anisette = true;

    const { stdout, stderr } = await runCommand(pythonBinaryPath, {
      args: bundled ? ['--command', 'gsa-auth'] : [path.join(scriptsPath, 'gsa-auth-helper.py')],
      input: JSON.stringify({ command: '__invalid_command__' }),
      timeoutMs: 30_000,
    });
    const gsaParsed = parseLastJsonLine(`${stdout}\n${stderr}`);
    if (Number(gsaParsed.error_code ?? 0) !== -101) {
      throw new Error(`The part of SideLink that signs in to Apple does not work: ${(stdout || stderr).trim().slice(0, 300)}`);
    }
    diagnostics.checks.gsaDispatch = true;

    diagnostics.ready = true;
    return diagnostics;
  } catch (error) {
    diagnostics.error = error instanceof Error ? error.message : String(error);
    diagnostics.ready = false;
    return diagnostics;
  }
}