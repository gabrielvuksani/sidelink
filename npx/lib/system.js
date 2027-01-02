'use strict';

const os = require('node:os');
const path = require('node:path');
const { usualDataFolder } = require('./folder');
const { Problem } = require('./terminal');

function dataFolder() {
  const { SIDELINK_DATA_DIR: chosen } = process.env;
  if (chosen === undefined) return usualDataFolder();
  if (chosen.trim() === '') throw new Problem('SIDELINK_DATA_DIR is set, but it is empty. Nothing was changed.\nRemove that setting, or set it to a folder for SideLink.');
  return path.resolve(chosen);
}

/** Which of the four files this computer needs, for example "darwin-arm64". */
function systemName() {
  // The Node for Intel also runs on Apple silicon. SideLink should be the right one all the same.
  if (process.platform === 'darwin' && os.cpus()[0]?.model.startsWith('Apple')) return 'darwin-arm64';
  return `${process.platform}-${process.arch}`;
}

/** The file for this computer. Says so in words when SideLink cannot run here. */
function fileForThisComputer({ files }) {
  const file = files[systemName()];
  if (!file) {
    throw new Problem('SideLink runs on Macs, and on Windows and Linux computers with an Intel or AMD processor. This computer is another kind, so use SideLink on another one.');
  }
  // 22 is macOS 13.
  if (process.platform === 'darwin' && Number(os.release().split('.')[0]) < 22) {
    throw new Problem('SideLink needs macOS 13 or newer. This Mac has an older one.\nUpdate macOS, or use SideLink on another computer.');
  }
  if (file.glibc && isOlder(ownGlibc(), file.glibc)) {
    throw new Problem([
      'SideLink does not run on this Linux, because it is too old or of another kind.',
      'It runs on Ubuntu 24.04, Debian 13, Fedora 40 and everything newer.',
    ].join('\n'));
  }
  return file;
}

/** The version of the library every program on Linux needs. Some kinds of Linux have another one, and then this is 0. */
function ownGlibc() {
  process.report.excludeNetwork = true;
  return process.report.getReport().header.glibcVersionRuntime ?? '0';
}

/** The surroundings for the Node that SideLink brings. These two are meant for the person's own Node. */
function ownEnv() {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  delete env.NODE_PATH;
  return env;
}

/** Compares versions like 0.9.0 and 0.10.0. */
function isOlder(version, than) {
  const [left, right] = [version, than].map((text) => text.split('.').map(Number));
  for (let at = 0; at < Math.max(left.length, right.length); at += 1) {
    const difference = (left[at] ?? 0) - (right[at] ?? 0);
    if (difference !== 0) return difference < 0;
  }
  return false;
}

module.exports = { dataFolder, fileForThisComputer, isOlder, ownEnv, systemName };
