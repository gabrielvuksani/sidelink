'use strict';

const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { SERVICE, SHARED, isLeftAlone } = require('./folder');
const { inOnePiece, say } = require('./terminal');

/** Deletes an entry. SideLink runs it, and a person can type it. */
const commandFor = (account) => ({
  darwin: ['security', 'delete-generic-password', '-s', SERVICE, '-a', account],
  win32: ['cmdkey', `/delete:${SERVICE}/${account}`],
}[process.platform] ?? ['secret-tool', 'clear', 'service', SERVICE, 'account', account]);
const byHand = (account) => inOnePiece(`  ${commandFor(account).join(' ')}`);

/** What the person has to know about the key after the data is gone, or null. `left` are the entries that could not go. */
function aboutKey(kind, left, program, hasPrograms) {
  if (left.length > 0) return [
    `The key to the deleted data is still in your computer's key store${isLeftAlone() ? ', because a setting tells SideLink to leave the key store alone' : ''}. It can still open copies and backups of the folder.`,
    `SideLink has noted it in the folder${hasPrograms ? ', and its programs stay there until the key is gone' : ''}. ${whatHelps(left, program)}`,
  ].join('\n');
  if (kind !== 'shared' || isLeftAlone()) return null;
  return `One key can still be in your computer's key store. All SideLink folders from before 0.9.0 share it, and so do their copies and backups, so it stays. Once you need none of them, delete it with:\n${byHand(SHARED)}`;
}

/** Few people on Linux have secret-tool. Without it, only the programs of SideLink can ask the key store there. */
function whatHelps(left, program) {
  const isMissing = !program && !['darwin', 'win32'].includes(process.platform) && !process.env.PATH?.split(path.delimiter).some((folder) => fs.existsSync(path.join(folder, 'secret-tool')));
  return `${isMissing ? 'To delete it, SideLink now needs secret-tool, which is not on this computer. It comes with the package libsecret-tools, or with libsecret on Fedora and Arch. Install that first. ' : ''}`
    + `Run this again ${isLeftAlone() ? 'without that setting' : 'to try once more'}, or delete it with:\n${left.map(byHand).join('\n')}`;
}

/** Resolves with the exit code, or with null when it took too long or could not run. Nothing waits for it meanwhile. */
const runQuietly = (name, words, options) => new Promise((resolve) => {
  try {
    execFile(name, words, { windowsHide: true, ...options }, (error, said) => resolve({ status: !error ? 0 : typeof error.code === 'number' ? error.code : null, said }));
  } catch {
    // Windows says at once that a program is damaged.
    resolve({ status: null });
  }
});

const ASKS = "require('keytar')";
/** What a program says when it runs and has no part any more that asks the key store. */
const CANNOT_ASK = 90;
/** Whether only this program may be able to delete a key later. A Mac has its own for that. And a virus scanner can have damaged this one, and then it helps nobody. */
const canDelete = async (program) => process.platform !== 'darwin' && program !== undefined && (await runQuietly(program.node, ['-e', ASKS], { cwd: program.folder, timeout: 30_000 })).status === 0;

/** Returns whether the key store has no such entry any more. */
async function deleteEntry(account, program, run = runQuietly) {
  // Where SideLink's own programs are still there, they do it, unless they cannot run any more.
  if (process.platform !== 'darwin' && program) {
    const line = `let store; try { store = ${ASKS}; } catch { process.exit(${CANNOT_ASK}); } store.deletePassword('${SERVICE}', '${account}')`;
    const { status } = await run(program.node, ['-e', line], { cwd: program.folder, timeout: 30_000 });
    if (status !== null && status !== CANNOT_ASK) return status === 0;
  }
  const [name, ...words] = commandFor(account);
  const take = async (timeout) => (await run(name, words, { timeout })).status;
  let status = await take(5_000);
  if (status === null && process.platform === 'darwin') {
    // It can wait while a question about the key is open, also one of a SideLink that has ended.
    say('If macOS still asks about a key, choose Deny. Then SideLink can delete it.');
    status = await take(120_000);
  }
  // Windows fails when it has no such entry too. Its list tells: without one, the name is only in the title, in whatever language.
  if (status > 0 && process.platform === 'win32') {
    const list = await run(name, [`/list:${SERVICE}/${account}`], { timeout: 5_000 });
    return list.status === 0 && list.said.split(account).length === 2;
  }
  // 44: macOS has no such entry.
  return status === 0 || status === 44;
}

module.exports = { aboutKey, canDelete, deleteEntry };
