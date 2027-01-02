// ─── Command Runner ─────────────────────────────────────────────────
// Unified shell command execution with timeout, audit logging, and
// structured result capture. Used by all adapters.

import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { which } from './which';
import type { CommandResult, CommandOptions } from '../types';

const DEFAULT_TIMEOUT = 120_000; // 2 minutes

/**
 * Execute a shell command and capture its full output.
 * Returns a structured result with exit code, stdout, stderr, timing.
 */
export async function runCommand(
  command: string,
  options: CommandOptions = {},
): Promise<CommandResult> {
  const { args = [], cwd, timeoutMs = DEFAULT_TIMEOUT, env, input, answer } = options;
  const startedAt = Date.now();

  return new Promise<CommandResult>((resolve) => {
    const child = spawn(command, args, {
      cwd: cwd ?? undefined,
      env: env ? { ...process.env, ...env } : process.env,
      stdio: [input === undefined && !answer ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    // A program that exits early closes its input. Its exit code tells the story.
    child.stdin?.on('error', () => {});
    if (input !== undefined) child.stdin?.write(input);
    // A program that asks reads its input until it ends.
    if (!answer) child.stdin?.end();

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let timedOut = false;

    if (answer && child.stdout) {
      createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (line) => {
        const answered = answer(line);
        if (!answered) stdoutChunks.push(Buffer.from(`${line}\n`));
        else answered.then((text) => child.stdin?.write(`${text}\n`), () => child.stdin?.end());
      });
    } else {
      child.stdout?.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    }
    child.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk));

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);

    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        exitCode: code ?? -1,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        durationMs: Date.now() - startedAt,
        timedOut,
      });
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({
        exitCode: -1,
        stdout: '',
        stderr: err.message,
        durationMs: Date.now() - startedAt,
        timedOut: false,
      });
    });
  });
}

/** The program was still running when its time was over, so it was ended. */
export class CommandTimeoutError extends Error {}

/**
 * Run a command and throw if it exits non-zero.
 */
export async function runCommandStrict(
  command: string,
  options: CommandOptions = {},
): Promise<CommandResult> {
  const result = await runCommand(command, options);
  if (result.timedOut) {
    throw new CommandTimeoutError(`${command} timed out after ${Math.round((options.timeoutMs ?? DEFAULT_TIMEOUT) / 1000)} seconds`);
  }
  if (result.exitCode !== 0) {
    const msg = result.stderr.trim() || result.stdout.trim() || `exit code ${result.exitCode}`;
    throw new Error(`${command} failed (${result.exitCode}): ${msg}`);
  }
  return result;
}

/**
 * Check if a command exists on the system.
 */
export async function commandExists(command: string): Promise<boolean> {
  return which(command);
}
