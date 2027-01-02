'use strict';

// What SideLink keeps in its data folder, and the one place that deletes it: for
// `npx sidelink remove`, after an update, for "Reset SideLink" in the desktop app
// (src/shared/saved.js) and for the two reset scripts.
//
// Something goes only when its name has the form SideLink gives it, when it is a
// plain file, and when all of it is as SideLink writes it. Nothing goes through a link.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');
const {
  BACKUPS, DATABASE, DELETED, FILE, FOLDER, FolderError, KEY_MARK, LOCK_FILES, NOTE, PHONES, PROGRAMS, SIDE, SIDES, STOP, UNFINISHED, UPLOADS,
  backupsIn, checkDatabase, checkFolder, contentOf, databaseAt, entryOf, fieldsOf, forgetOldKeys, giveUpFolder, hasTables, isA, isDatabase, isDeleted, isLockFile, isMade, isMark, isNote, isOurs, isStop, isTaken, namesIn, noteOldKey, readMark, realPlace, textOf,
} = require('./folder');

/** In a folder that SideLink made, the name is enough. */
const inOwnFolder = (file) => isMade(path.dirname(file));
const isBackup = (file) => backupsIn(path.dirname(path.dirname(file))).includes(file.replace(SIDE, ''));
const isPhone = (file) => /^<\?xml[^]*<key>(HostID|private_key)<\/key>[^]*<\/plist>\s*$/.test(textOf(file));
const isIdentity = (file) => fieldsOf(file, 'host', 'identity', 'routing', 'client', 'madeAt', 'takenAt') !== null;
/** The only one that src/server/apple/mac-library.ts ever saves. */
const LIBRARY = '2eafc3c79c7f41a8afbfbeaaf23ee5dab5ad5bda55ec8e54dbc0ddf1d20ce630';
const isLibrary = (file) => crypto.createHash('sha256').update(contentOf(file) ?? '').digest('hex') === LIBRARY;

/** SideLink gave it this name itself when it was damaged or refused, so nothing in there can show that any more. */
const isPutAside = (file) => isOurs(path.dirname(file));

const isOwnDatabase = (file) => (path.basename(file) === DELETED ? isDeleted(file) : isDatabase(file) || databaseAt(file) === 'begun');
/** SQLite gives these names itself, and reads and deletes them without asking. Each belongs to the database with its name, also when a deletion has just changed that one. */
const isOfDatabase = (file) => isOwnDatabase(file.replace(SIDE, '')) || (path.basename(file).replace(SIDE, '') === DATABASE && isHalfDeleted(path.dirname(file)));
const sideFiles = (name) => SIDES.map((side) => `${name}${side}`);
const HALF_UPLOADS = ['{hex}', 'import-{uuid}.ipa', 'import-local-{uuid}.ipa', 'helper-{uuid}.ipa', 'helper-import-{uuid}.ipa'];

/**
 * In which folder, the names there, and what shows that one is SideLink's. Whoever
 * writes a new one adds it here. {words}: FORMS. Without the database the rest would
 * not be known any more, so it goes last.
 */
const DATA = [
  [UNFINISHED, HALF_UPLOADS, inOwnFolder],
  [BACKUPS, ['sidelink.sqlite.{time}', ...sideFiles('sidelink.sqlite.{time}')], isBackup],
  ...PHONES.map((folder) => [folder, ['{phone}.plist', 'remote_{phone}.plist'], isPhone]),
  ['', [NOTE, `${NOTE}.{uuid}.new`], isNote],
  ['', [STOP, `${STOP}.{uuid}.new`], isStop],
  ['', [`${KEY_MARK}.{uuid}.new`], (file) => readMark(path.dirname(file), path.basename(file)).isThere],
  ['', ['apple-identity.json', 'apple-identity.json.{uuid}.new'], isIdentity],
  ['', ['apple-library-itunes-{version}', 'apple-library-itunes-{version}.{uuid}.new'], isLibrary],
  ['', ['apple-identity.json.damaged-{number}', 'apple-identity.json.refused-{number}', 'apple-library-itunes-{version}.damaged-{number}'], isPutAside],
  ['', [...sideFiles(DATABASE), ...sideFiles(DELETED)], isOfDatabase],
  ['', [DATABASE, DELETED], isOwnDatabase],
];
/** Whoever needs one of these puts aside what does not fit, so a damaged file never stops a start: machine-identity.ts and mac-library.ts. */
const PUT_ASIDE = /^apple-(identity\.json|library-itunes-[\d.]+)$/;
/** These go after all others, each in its own way: folder.js and hold.js. */
const LAST = [
  ['', [KEY_MARK], isMark],
  ['', LOCK_FILES, isLockFile],
];
/** What npx brings. Only these go with all that is in them. */
const BROUGHT = [
  [PROGRAMS, ['{version}', '{version}.new', '{version}.old', 'tmp'], inOwnFolder, FOLDER],
  [PROGRAMS, ['{version}.download', 'current', 'current.{uuid}.new', 'last-start.log', 'SideLink', 'SideLink.{uuid}.new', 'SideLink.cmd', 'SideLink.cmd.{uuid}.new'], inOwnFolder],
];
const FORMS = {
  hex: '[\\da-f]{32}',
  uuid: '[\\da-f]{8}(-[\\da-f]{4}){3}-[\\da-f]{12}',
  // Also of a computer whose clock is wrong.
  number: '-?\\d+',
  time: '([+-]\\d\\d)?\\d{4}-\\d\\d-\\d\\dT\\d\\d-\\d\\d-\\d\\d-\\d{3}Z',
  phone: '([\\dA-Fa-f]{40}|[\\dA-Fa-f]{8}-[\\dA-Fa-f]{16})',
  version: '\\d+(\\.\\d+)+',
};
const formOf = (names) => new RegExp(`^(${names.map((name) => name.replace(/[.]/g, '\\.').replace(/\{(\w+)\}/g, (_, form) => FORMS[form])).join('|')})$`);

/** What has one of the names, in two lists: what is SideLink's, and what only is called so. */
function look(home, rows) {
  const [own, others] = [[], []];
  for (const [inside, names, proof, kind = FILE] of rows) {
    const folder = path.join(home, inside);
    if (inside && !isA(FOLDER, folder)) continue;
    const form = formOf(names);
    for (const name of namesIn(folder).filter((entry) => form.test(entry))) {
      const file = path.join(folder, name);
      (isA(kind, file) && proof(file) ? own : others).push(file);
    }
  }
  return { own, others };
}

/**
 * Before SideLink writes anything. Throws when the folder is somebody else's, or when
 * something of somebody else has a name there that SideLink needs. A name with a new
 * number in it is never needed twice. What the window of the desktop app has in its own
 * folder is not somebody else's.
 */
function checkPlaces(data, isOfWindow = false) {
  if (!isOfWindow) checkFolder(data);
  // Before what is beside it: with only that one renamed, the database of another program can look like an empty one.
  checkDatabase(path.join(data, DATABASE));
  const needed = [...DATA, ...LAST].filter(([inside]) => inside === '').concat(isMade(path.join(data, PROGRAMS)) ? BROUGHT : [])
    .map(([inside, names, ...more]) => [inside, names.filter((name) => !/\{(uuid|number)\}/.test(name)), ...more]);
  // A link to the database is how somebody keeps it on another disk.
  const mayStay = (file, name) => (name === DATABASE && databaseAt(file) === 'linked') || (isA(FILE, file) && PUT_ASIDE.test(name));
  const taken = look(data, needed).others.find((file) => !mayStay(file, path.basename(file)));
  if (taken) throw isTaken(taken);
}

/**
 * Windows lets go of a file a moment after its program has ended, and virus
 * scanners hold on to new ones. So it tries for ten seconds. Node's own tries
 * would multiply in a folder.
 */
async function patiently(act, holdMs = 500) {
  for (let tries = 1; ; tries += 1) {
    try {
      return await act();
    } catch (error) {
      if (tries >= 20 || !isHeldOn(error)) throw error;
      await wait(holdMs);
    }
  }
}
const isHeldOn = ({ code }) => ['EPERM', 'EBUSY', 'ENOTEMPTY'].includes(code);

const deleteFile = (file) => patiently(() => fs.promises.rm(file, { force: true }));

/** All of them, or those that `isWanted` agrees to. Call it when it is your turn. */
async function deleteBrought(data, isWanted = () => true) {
  for (const place of look(data, BROUGHT).own.filter((file) => isWanted(path.basename(file)))) await patiently(() => fs.promises.rm(place, { recursive: true, force: true }));
}

/** Somebody has agreed to delete the data, and that was cut off. Whoever comes next finishes it. */
const isHalfDeleted = (data) => !entryOf(path.join(data, DATABASE)) && isDeleted(path.join(data, DELETED));

/**
 * What was saved last gets the new name too, and after a crash that can be all of it. So
 * whichever of the two goes first, the other one still shows that somebody has agreed.
 */
function moveLast(data) {
  const [from, to] = [DATABASE, DELETED].map((name) => path.join(data, `${name}-wal`));
  if (isHalfDeleted(data) && isA(FILE, from) && (!entryOf(to) || (isA(FILE, to) && hasTables(from)))) fs.renameSync(from, to);
}

/** The app files that SideLink's database knows, or null when nobody can read it. */
function readAppFiles(Sqlite, data) {
  const isHalf = isHalfDeleted(data);
  const file = path.join(data, isHalf ? DELETED : DATABASE);
  if (isHalf ? !entryOf(file) : !['own', 'linked'].includes(databaseAt(file))) return [];
  let database;
  try {
    // SQLite goes through a link there.
    if ([file, ...sideFiles(file)].some((one) => entryOf(one) && !isA(FILE, one))) return null;
    moveLast(data);
    // Each of the two refuses how the other one writes it.
    database = new Sqlite(file, Sqlite.name === 'DatabaseSync' ? { readOnly: true } : { readonly: true });
    return database.prepare('SELECT filename AS name, file_size AS size FROM ipas').all();
  } catch {
    return null;
  } finally {
    database?.close();
  }
}

/** Whether there is anything that a person could miss. */
const hasSaved = (data) => look(data, DATA).own.length > 0;

/**
 * Nothing goes through a link. With only the link gone, the data would stay on the other
 * disk, and its key would be gone. Back in its own place all of it goes, also the app
 * files, because only the database knows which ones are SideLink's.
 */
function isLinked(database) {
  const real = realPlace(database);
  // On Windows SQLite keeps these beside the link, so they are in the right place already. A SideLink that runs has them too, and takes them away when it ends.
  const beside = process.platform === 'win32' ? [] : SIDES.filter((side) => entryOf(`${real}${side}`));
  const [theirs, ours] = [path.basename(real), DATABASE].map((name) => beside.map((side) => `${name}${side}`).join(' and '));
  const [are, them] = beside.length > 1 ? ['they are', 'them'] : ['it is', 'it'];
  return new FolderError([
    `${database} is only a link. Your SideLink data is in the file it leads to: ${real}`,
    'SideLink deletes nothing behind a link, so nothing was deleted.',
    `If you do not need that data any more, put that file in the place of the link: quit SideLink, delete the link, move the file there and name it ${DATABASE}.`,
    ...(beside.length > 0 ? [`What was saved last is beside that file, in ${theirs}. If ${are} still there after that, move ${them} too and name ${them} ${ours}.`] : []),
    'Then try again, and SideLink deletes all of it.',
  ].join('\n'), [database, real]);
}

/** Everything that speaks against deleteData(), before anything else goes. Returns what would. */
function checkDeletion(data) {
  const { own, others } = look(data, DATA);
  const [database, deleted] = [DATABASE, DELETED].map((name) => path.join(data, name));
  if (databaseAt(database) === 'linked') throw isLinked(database);
  // Its key goes with the data, so nobody could open this one later.
  if (others.includes(database) && (readMark(data).isThere || isDatabase(database))) {
    throw new FolderError(`${database} is not a plain file, or SideLink cannot tell whose it is. So nothing was deleted.\nIf you do not need that file any more, delete it yourself, then try again.`, database);
  }
  // SQLite goes through a link there, and takes whatever has such a name for its own.
  const taken = others.find((file) => [deleted, own.includes(database) && database].includes(file.replace(SIDE, '')));
  if (taken) throw isTaken(taken);
  return { own, database, deleted };
}

/**
 * All that SideLink saved, and then its key: folder.js says what `deleteEntry` and
 * `goesOn` are. Call it with the lock in hand. It stops at the first thing that does not go and
 * throws that error. Then the database has its name again, so what is left can still
 * be used. Returns how many app files of the database are not in SideLink's own
 * folder, and the keys that stay.
 */
async function deleteData(data, appFiles, deleteEntry, goesOn = false) {
  const { own, database, deleted } = checkDeletion(data);
  const uploads = path.join(data, UPLOADS);
  const there = isA(FOLDER, uploads) ? namesIn(uploads) : [];
  let elsewhere = 0;
  let unused;
  // One without any table has nothing that a start could take for whole.
  const begins = own.includes(database) && isDatabase(database);
  const last = [deleted, `${deleted}-wal`];
  if (begins) {
    // What an older deletion left there is no part of this database.
    for (const file of own.filter((one) => one.replace(SIDE, '') === deleted)) await deleteFile(file);
    await patiently(() => fs.promises.rename(database, deleted));
  }
  try {
    await patiently(() => moveLast(data));
    for (const { name, size } of appFiles ?? []) {
      const file = path.join(uploads, name);
      const entry = there.includes(name) ? fs.lstatSync(file) : null;
      if (entry?.isFile() && entry.size === size) await deleteFile(file);
      else elsewhere += 1;
    }
    // What is beside a database goes before it. Without that one, nobody would know it any more.
    for (const file of own.sort((one, other) => SIDE.test(other) - SIDE.test(one))) if (!(begins && file === database) && !last.includes(file)) await deleteFile(file);
    for (const folder of [UNFINISHED, BACKUPS, UPLOADS, ...PHONES]) giveUpFolder(path.join(data, folder));
    unused = noteOldKey(data, goesOn);
  } catch (error) {
    if (begins) try {
      // The database comes last, because with only that one back a start would take half of it for whole. When not even this works, whoever comes next finishes it.
      if (entryOf(`${deleted}-wal`)) fs.renameSync(`${deleted}-wal`, `${database}-wal`);
      fs.renameSync(deleted, database);
    } catch { /* The first reason is the one to tell. */ }
    throw error;
  }
  // What shows that these are SideLink's goes at the very end. After a crash, that can be the second file alone.
  for (const file of last.filter(entryOf).sort((one, other) => hasTables(one) - hasTables(other))) await deleteFile(file);
  // Nothing was ever locked with this one. So it gets one try, and nobody has to hear how that went.
  if (unused) await deleteEntry?.(unused);
  return { elsewhere, keysLeft: await forgetOldKeys(data, deleteEntry) };
}

/** What a start that was cut off left of an upload. `uploads` can be a folder that somebody chose. At once, because later the folder can be somebody else's turn. */
function deleteUnfinished(unfinished) {
  for (const file of look(unfinished, [['', HALF_UPLOADS, inOwnFolder]]).own) {
    try { fs.rmSync(file); } catch { /* The next start tries again. */ }
  }
}

module.exports = { BROUGHT, DATA, LAST, checkDeletion, checkPlaces, deleteBrought, deleteData, deleteUnfinished, formOf, hasSaved, isHalfDeleted, isHeldOn, patiently, readAppFiles };
