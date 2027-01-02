'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  DATABASE, FolderError, KEY_MARK, LOCK, PROGRAMS, UPLOADS,
  backupsIn, deleteEmpty, entryOf, giveUpFolder, hasData, hasWindow, isDatabase, isLeftAlone, isMade, isOurs, isSame, namesIn, readMark, usualDataFolder,
} = require('./folder');
const { anyProgram, closePrograms, programsFolder } = require('./install');
const { aboutKey, canDelete, deleteEntry } = require('./key');
const login = require('./login');
const { IN_USE, QUIT_APP, RENEWS, findRunning, isOldAppOpen, stop } = require('./running');
const { checkDeletion, deleteBrought, deleteData, hasSaved, isHalfDeleted } = require('./saved');
const { dataFolder, isOlder } = require('./system');
const { Problem, askText, canAsk, inOnePiece, inWords, say } = require('./terminal');
const { HOLDS_ALONE, holdData, inTurn } = require('./turn');

/** How long something short can still have the folder, such as a new password. */
const ENDS_MS = 5_000;

async function remove({ withData }) {
  const data = dataFolder();
  // The turn begins before the question, so that what it says is still true after the answer.
  const taken = await inTurn(data, async () => (
    isOurs(data) || login.isOnOrUnknown(data) ? takeAway(data, await ask(data, withData)) : null
  )).catch((error) => {
    if (error instanceof Problem || error instanceof FolderError || !error.path) throw error;
    throw new Problem(`${inWords(error.path)} could not be deleted (${error.code}), so some of SideLink is still there.\nClose the program that uses it, then run this again.`);
  });
  if (!taken) {
    say(isSame(data, usualDataFolder()) ? 'SideLink is not on this computer.' : `SideLink is not in ${inWords(data)}.`);
    return;
  }
  deleteEmpty(data);
  tell(data, taken);
}

/** Whether the data itself is gone. It can be on another disk, behind a link. And a database that nobody can read still belongs to the key beside it. */
const isOnlyKey = (data) => !hasSaved(data) && !isDatabase(path.join(data, DATABASE)) && !(readMark(data).active && entryOf(path.join(data, DATABASE)));

/** Says what goes. Returns whether the data goes too. What speaks against that comes before the first word, and before anything is stopped. */
async function ask(data, withData) {
  const [isKey, isOwn] = [isOnlyKey(data), readMark(data).isUsed];
  // With no more than a note about a key, no copy of the data needs that note. And without even that, no data goes.
  const isNote = isKey && !isOwn;
  if (withData && isOurs(data) && !(isNote && !hasData(data))) checkDeletion(data);
  const atLogin = login.isOnOrUnknown(data);
  if (isMade(programsFolder(data)) || atLogin) {
    say('This takes SideLink off this computer:');
    if (isMade(programsFolder(data))) say(`  ${inWords(programsFolder(data))}`);
    if (atLogin) say(`  ${inWords(login.where())}  (starts it when you log in)`);
    say();
  }
  if (isHalfDeleted(data)) {
    say(`Your SideLink data was being deleted, and that was cut off. The rest goes now:\n  ${inWords(data)}`);
    say();
    return true;
  }
  if (isNote) return hasData(data);
  const [backup] = backupsIn(data);
  const isPutAside = !entryOf(path.join(data, DATABASE)) && backup;
  if (isPutAside) say('A damaged database of SideLink is here, which SideLink put aside:');
  else say(isKey ? 'The key to SideLink data that is not here any more is still here. A copy or a backup of that data needs it:' : 'Your SideLink login, Apple Accounts, apps and keys are here:');
  say(`  ${inWords(isPutAside ? backup : data)}`);
  const [are, stay, them] = isKey || isPutAside ? ['It is', 'It stays', 'it'] : ['They are', 'They stay', 'them'];
  if (hasWindow(data)) say(`The SideLink desktop app uses ${them} too.`);
  const copies = isOwn && !isLeftAlone() ? ' Copies and backups of this folder cannot be opened after that.' : '';
  let isYes = withData;
  if (withData) {
    say(`${are} deleted too, because you asked for it.${copies}`);
  } else if (canAsk()) {
    say(`${stay}, unless you want ${them} deleted. That cannot be undone.${copies}${isKey ? '' : ' The apps on your iPhone then work until their date, and nothing renews them.'}`);
    isYes = await askText(`Type delete to delete ${them} too, or press Enter to keep ${them}: `) === 'delete';
  } else {
    say(`${stay}. To delete ${them} too: npx sidelink remove --with-data`);
  }
  say();
  // The answer can have taken long.
  if (isYes) checkDeletion(data);
  return isYes;
}

/** Returns what the person has to know afterwards. `started` is one that came after the first look. */
async function takeAway(data, deletesData, started) {
  const program = anyProgram(data);
  const running = started ?? await findRunning(data);
  if (running?.startedBy === 'renewal') throw new Problem(RENEWS);
  // The desktop app needs nothing from `programs`, so they can go while it runs.
  const isDesktop = running?.startedBy === 'desktop';
  if (deletesData && (isDesktop || await isOldAppOpen(data))) throw new Problem(`The SideLink desktop app is open and can use this data. Nothing was deleted.\n${QUIT_APP}`);

  const lock = isDesktop || !isOurs(data) ? null : running?.id ? await stop(data, running) : await holdData(data, program, ENDS_MS);
  if (lock === 'busy' && !running?.id) {
    // One that has started since the look is asked to stop too. It has a number, so this happens once.
    const next = await findRunning(data);
    if (next?.id) return takeAway(data, deletesData, next);
  }
  if (lock === 'busy') throw new Problem(running?.id ? 'SideLink was asked to stop, but it still runs. Nothing was deleted.\nClose the window it runs in, or restart your computer. Then run this again.' : IN_USE);
  if (!lock && deletesData) throw new Problem(`This Node.js is too old to see whether something still uses your data. Nothing was deleted.\nRun this again with Node.js ${HOLDS_ALONE} or later.`);

  let taken = { deletesData };
  let isLast = false;
  try {
    if (deletesData) checkDeletion(data);
    // First what could start it again. Then the data.
    if (login.isOnOrUnknown(data) === null) taken.isLoginUnknown = true;
    else taken.emptyFolder = login.forget(data);
    closePrograms(data);
    if (deletesData) taken = { ...taken, ...await takeData(data, lock, program, true) };
    isLast = deletesData || !hasData(data);
  } finally {
    await lock?.end(isLast);
  }
  // The programs at the end, because the lock was held with one of them. On some computers only they can delete a key that still waits.
  if (taken.keepsPrograms) return taken;
  await deleteBrought(data);
  giveUpFolder(programsFolder(data));
  return taken;
}

/**
 * All that SideLink saved, and its key last. Call it with the lock in hand. `staysForKey`:
 * the programs go later, but not before the key when they can delete it. Returns what
 * tellRest() needs.
 */
async function takeData(data, lock, program, staysForKey = false) {
  const { kind } = readMark(data);
  const appFiles = await lock.appFiles();
  const { elsewhere, keysLeft } = await deleteData(data, appFiles, isLeftAlone() ? null : (entry) => deleteEntry(entry, program));
  const helper = keysLeft.length > 0 && await canDelete(program) ? program : undefined;
  const keepsPrograms = staysForKey && helper !== undefined;
  return { knowsAppFiles: appFiles !== null, hasOtherPlace: elsewhere > 0, keepsPrograms, keyLeft: aboutKey(kind, keysLeft, helper, keepsPrograms) };
}

function tell(data, taken) {
  if (taken.isLoginUnknown) say(`SideLink could not see whether it starts at login. If it does, take this away: ${inWords(login.where())}`);
  if (!taken.deletesData && hasData(data)) {
    say(`SideLink is off this computer. ${isOnlyKey(data) ? 'The key to your data is' : 'Your accounts and apps are'} still in ${inWords(data)}. To delete ${isOnlyKey(data) ? 'it' : 'them'} too, run this again${isOlder(process.versions.node, HOLDS_ALONE) ? ` with Node.js ${HOLDS_ALONE} or later` : ''}.`);
  } else if (fs.existsSync(path.join(data, LOCK)) || (isMade(programsFolder(data)) && !taken.keepsPrograms)) {
    say('SideLink was started again meanwhile, so some of it is still there. Quit it, then run this again.');
  } else {
    say(`SideLink is off this computer${fs.existsSync(data) ? '' : ', and its folder is gone'}.`);
    tellRest(data, taken);
  }
  if (taken.emptyFolder) say(`The folder for what starts at login is empty now: ${inWords(taken.emptyFolder)}\nIt belongs to your system, so it stays.`);
}

/** For all that stays the reason. */
function tellRest(data, { knowsAppFiles, hasOtherPlace, keyLeft }) {
  const left = namesIn(data).filter((name) => (name !== KEY_MARK || !keyLeft) && (name !== PROGRAMS || !isMade(programsFolder(data))));
  if (left.length > 0) {
    say(`These are still in ${inWords(data)}: ${left.map(inOnePiece).join(', ')}`);
    say(hasWindow(data) ? 'They belong to the window of the desktop app, or are not from SideLink. If you do not have that app any more, you can delete the folder yourself.' : 'They are not from SideLink, or it cannot tell.');
    if (left.includes(UPLOADS) && !knowsAppFiles) say(`SideLink could not read which app files are its own, so all in ${UPLOADS} stay.`);
  }
  if (keyLeft) say(keyLeft);
  if (hasOtherPlace) say('If you chose another folder for your app files with SIDELINK_UPLOAD_DIR, that one stays too.');
}

module.exports = { ask, remove, takeData, tellRest };
