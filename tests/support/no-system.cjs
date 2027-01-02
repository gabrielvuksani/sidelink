// Loaded before a command of `npx sidelink` or a script in a test. What this computer
// starts at login and its key store are not asked and not changed.
const Module = require('node:module');
const childProcess = require('node:child_process');

const { spawnSync } = childProcess;
childProcess.spawnSync = (program, words, ...rest) => {
  if (!['launchctl', 'reg'].includes(program)) return spawnSync(program, words, ...rest);
  // There is nothing, and everything works.
  return { status: ['query', 'print'].includes(words[0]) ? 1 : 0, stdout: '', stderr: '' };
};
const load = Module._load;
Module._load = function (name, ...rest) {
  if (name === 'keytar') throw new Error('The key store must not be asked in a test.');
  return load.call(this, name, ...rest);
};
