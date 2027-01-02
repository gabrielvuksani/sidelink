#!/usr/bin/env node

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const rootDir = path.resolve(__dirname, '..');
const setupOnly = process.argv.includes('--setup-only');

// The same folder as the server.
const dataDir = process.env.SIDELINK_DATA_DIR || process.env.DATA_DIR || path.join(rootDir, 'tmp', 'desktop');
const dbPath = path.resolve(rootDir, dataDir, 'sidelink.sqlite');

const run = (args) => {
  const result = spawnSync('npm', args, {
    cwd: rootDir,
    // On Windows npm is a script, and Node starts those only through the shell.
    shell: process.platform === 'win32',
    stdio: 'inherit'
  });

  if (result.error) {
    throw result.error;
  }

  if ((result.status ?? 1) !== 0) {
    throw new Error(`npm ${args.join(' ')} failed with exit code ${result.status ?? 'unknown'}`);
  }
};

const looksLikeSqliteCorruption = (value) => /SQLITE_CORRUPT|database disk image is malformed|file is not a database|malformed/i.test(String(value || ''));

const stopForCorruptDb = (targetDbPath) => {
  throw new Error(`The SQLite database at ${targetDbPath} is corrupt. Its files have been preserved. Restore a known-good backup before launching SideLink; automatic replacement is disabled.`);
};

const ensureHealthyDb = (targetDbPath) => {
  if (!targetDbPath || targetDbPath === ':memory:' || !fs.existsSync(targetDbPath)) {
    return;
  }

  const result = spawnSync('sqlite3', ['-readonly', targetDbPath, 'PRAGMA integrity_check;'], {
    cwd: rootDir,
    encoding: 'utf8'
  });

  if (result.error) {
    if (result.error.code === 'ENOENT') {
      // eslint-disable-next-line no-console
      console.warn('[desktop:easy] sqlite3 CLI not found; skipping preflight integrity check.');
      return;
    }

    throw result.error;
  }

  const output = `${result.stdout || ''}\n${result.stderr || ''}`.trim();

  if (looksLikeSqliteCorruption(output)) {
    stopForCorruptDb(targetDbPath);
  }

  if ((result.status ?? 0) !== 0) {
    throw new Error(`sqlite3 integrity check failed: ${output || `exit ${result.status ?? 'unknown'}`}`);
  }

  const lines = output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const isHealthy = lines.length === 1 && lines[0].toLowerCase() === 'ok';

  if (!isHealthy) {
    stopForCorruptDb(targetDbPath);
  }
};

// eslint-disable-next-line no-console
console.log(`[desktop:easy] Using DB: ${dbPath}`);

ensureHealthyDb(dbPath);

run(['run', 'db:migrate']);
ensureHealthyDb(dbPath);

if (setupOnly) {
  // eslint-disable-next-line no-console
  console.log('[desktop:easy] Database ready (setup-only mode). Launch the app and create an admin account on first run.');
  process.exit(0);
}

run(['run', 'desktop:dev']);
