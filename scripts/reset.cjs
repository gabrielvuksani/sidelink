#!/usr/bin/env node
// npm run reset: the saved data of this source folder. With --fresh, npm run reset:fresh,
// also that of the installed app. What goes, and whose it is, is the same as for
// `npx sidelink remove`.
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { deleteEmpty, isLeftAlone, isOurs, isSame, readMark, usualDataFolder } = require('../npx/lib/folder.js');
const { takeData, tellRest } = require('../npx/lib/remove.js');
const { isOldAppOpen } = require('../npx/lib/running.js');
const { checkDeletion } = require('../npx/lib/saved.js');
const { holdData, inTurn } = require('../npx/lib/turn.js');

const isFresh = process.argv.includes('--fresh');
const TAG = isFresh ? '[reset:fresh]' : '[reset]';

const FOLDERS = [path.resolve('tmp', 'desktop'), ...(isFresh ? [usualDataFolder()] : [])].filter((folder) => fs.existsSync(folder));

/** Only a person who types yes, or --force, deletes something. Nobody at the keyboard is not a yes. */
async function isAgreed() {
  if (process.argv.includes('--force')) return true;
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error(`${TAG} nobody is here to say yes, so nothing was deleted. Add --force to delete without a question.`);
    return false;
  }
  const lines = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise((resolve) => {
    lines.once('close', () => resolve(''));
    lines.question('Type yes to delete it: ', resolve);
  });
  lines.close();
  if (answer.trim().toLowerCase() === 'yes') return true;
  console.error(`${TAG} nothing was deleted`);
  return false;
}

/** Returns what is left. It looks again, because the answer can have taken long. */
async function reset(folder) {
  if (!isOurs(folder)) throw new Error(`left ${folder} alone, because nothing in there shows any more that it is from SideLink`);
  const lock = await holdData(folder, null, 0);
  if (!lock || lock === 'busy') throw new Error(`left ${folder} alone, because ${lock ? 'SideLink runs there. Quit it first' : 'this Node.js cannot see whether SideLink runs there'}`);
  let taken;
  try {
    if (isSame(folder, usualDataFolder()) && await isOldAppOpen(folder)) throw new Error(`left ${folder} alone, because the SideLink desktop app is open. Quit it first`);
    checkDeletion(folder);
    taken = await takeData(folder, lock, { node: process.execPath, folder: path.resolve(__dirname, '..') });
  } finally {
    await lock.end(Boolean(taken));
  }
  return taken;
}

function tell(folder, taken) {
  deleteEmpty(folder);
  console.log(`${TAG} deleted the saved data in ${folder}`);
  tellRest(folder, taken);
  if (readMark(folder).old.length > 0 && !isLeftAlone()) process.exitCode = 1;
}

/** Everybody else who changes something in one of them waits until this is done: npx/lib/turn.js. */
const inTurns = (folders, act) => (folders.length === 0 ? act() : inTurn(folders[0], () => inTurns(folders.slice(1), act)));

async function resetAll() {
  const done = [];
  const targets = FOLDERS.filter(isOurs);
  for (const folder of FOLDERS) if (!targets.includes(folder)) console.log(`${TAG} nothing in ${folder} shows that it is from SideLink, so it stays`);
  if (targets.length === 0) {
    console.log(`${TAG} there is nothing to delete`);
    return done;
  }
  console.log('This deletes for good:');
  for (const target of targets) console.log(`  ${target}`);
  console.log(`That is the saved data of SideLink, with its accounts, apps, app files and sign-ins, and the key that only such a folder has. Files in there that are not from SideLink stay.${isFresh ? '' : ' The installed app keeps its own.'}`);
  if (!await isAgreed()) {
    process.exitCode = 1;
    return done;
  }
  for (const target of targets) {
    await reset(target).then((taken) => done.push([target, taken]), (error) => {
      console.error(`${TAG} ${error.message || `could not delete ${error.path}: ${error.code}`}`);
      process.exitCode = 1;
    });
  }
  return done;
}

inTurns(FOLDERS, resetAll).then((done) => done.forEach(([folder, taken]) => tell(folder, taken))).catch((error) => {
  console.error(`${TAG} failed:`, error instanceof Error ? error.message : String(error));
  process.exit(1);
});
