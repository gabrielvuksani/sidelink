#!/usr/bin/env node

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const {
  computeBuildSourceHash,
  writeBuildManifest,
} = require('./write-build-manifest.cjs');
const { verifyLockFile } = require('./verify-lock-integrity.cjs');

const rootDir = path.resolve(__dirname, '..');

function runNpmScript(scriptName) {
  const npmCli = process.env.npm_execpath;
  const command = npmCli ? process.execPath : (process.platform === 'win32' ? 'npm.cmd' : 'npm');
  const args = npmCli ? [npmCli, 'run', scriptName] : ['run', scriptName];
  const result = spawnSync(command, args, {
    cwd: rootDir,
    env: process.env,
    stdio: 'inherit',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`npm run ${scriptName} failed with exit code ${result.status ?? 'unknown'}`);
  }
}

function main() {
  verifyLockFile(path.join(rootDir, 'package-lock.json'));
  const sourceHash = computeBuildSourceHash(rootDir);
  for (const scriptName of ['clean', 'build:ts', 'build:client', 'build:assets']) {
    runNpmScript(scriptName);
  }
  // `npx sidelink` and the server go by the same files: what a removal or a reset deletes, which key is whose, and whether the desktop app is open.
  for (const name of ['folder.js', 'saved.js']) fs.copyFileSync(path.join(rootDir, 'npx', 'lib', name), path.join(rootDir, 'dist', 'shared', name));
  writeBuildManifest(rootDir, { expectedSourceHash: sourceHash });
}

main();
