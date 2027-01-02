'use strict';

// What a folder is, and whose. The starter, the server, the desktop app and the
// scripts all ask here before they touch anything (src/shared/folder.js).
//
// A name proves nothing, and neither does the usual place: another program can be
// called sidelink too. Only what is in a plain file does, and all of it: an empty one
// and half of one fit everywhere. What is only left over from a start or a write that
// was cut off may go, but it never shows whose a folder is or that somebody said yes.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const [FILE, FOLDER, LINK] = ['isFile', 'isDirectory', 'isSymbolicLink'];
const DATABASE = 'sidelink.sqlite';
/** SQLite keeps these beside a database, under its name. */
const SIDES = ['-wal', '-shm', '-journal'];
const SIDE = new RegExp(`(${SIDES.join('|')})$`);
/** Its name while the data is being deleted: saved.js. So no start takes what is left for whole, whatever cut that off. */
const DELETED = `${DATABASE}.deleted`;
/** Says which entry in the key store has the key of this folder. */
const KEY_MARK = '.master-key.fp';
/** Everybody who works with the data holds this one. It stays when SideLink ends, and only a removal deletes it. */
const LOCK = 'running.lock';
/** SQLite makes the second one for as long as somebody has the lock. After a crash it stays until the next one. */
const LOCK_FILES = [LOCK, `${LOCK}-journal`];
/** Who has the lock, and where its page is. Like STOP it belongs to whoever has the lock. */
const NOTE = 'running.json';
/** Asks the one with the number in it to stop. */
const STOP = 'running.stop';
const stopRequest = (id) => `stop SideLink ${id}`;
/** Lies in every folder that SideLink made for itself alone. */
const MADE = 'made-by-sidelink.txt';
const MADE_WORDS = 'SideLink made this folder.\n';
/** One file for each window that changes something, never the same name twice: turn.js */
const TICKET = /^window-(\d+)-[\da-f-]{36}$/;
const [BACKUPS, PROGRAMS, UPLOADS, UNFINISHED] = ['corrupt-backups', 'programs', 'uploads', path.join('uploads', 'unfinished')];
/** pymobiledevice3 names it, with the dot everywhere but on Linux. */
const PHONES = ['.pymobiledevice3', 'pymobiledevice3'];

/** The person has to change something about a folder first. The message says what, and `place` is in it. */
class FolderError extends Error {
  constructor(message, place) {
    super(message);
    this.name = 'FolderError';
    this.place = place;
  }
}

const cannotUse = (folder, { code, message }) => new FolderError(`SideLink cannot use ${folder} for its data: ${code ?? message}. Nothing was changed.\nIt needs a folder on this computer that it may write to. To choose another one, set SIDELINK_DATA_DIR to it.`, folder);
/** Something else has a name that SideLink needs. */
function isTaken(place) {
  const beside = path.basename(place) === DATABASE ? SIDES.map((side) => `${DATABASE}${side}`).filter((name) => entryOf(path.join(path.dirname(place), name))) : [];
  return new FolderError([
    `${place} is not from SideLink, or it is too damaged to tell. SideLink needs that name, so it did nothing.`,
    // Some of a database, and sometimes all of it, is in the files beside it. They only work under its name.
    `Rename it${beside.length > 0 ? `, and ${beside.join(' and ')} in the same way` : ''}, then try again.${path.basename(place) === DATABASE ? ` SideLink then starts empty. ${beside.length > 0 ? 'Your files stay as they are.' : 'Your file stays as it is.'}` : ''}`,
  ].join('\n'), place);
}

// ── What is there ───────────────────────────────────────────────────

/** The entry itself, also when it is a link. */
function entryOf(file) {
  try {
    return fs.lstatSync(file);
  } catch {
    return null;
  }
}
const isA = (kind, file) => Boolean(entryOf(file)?.[kind]());
const namesIn = (folder) => (fs.existsSync(folder) ? fs.readdirSync(folder) : []);

/** Where it really is: behind every link, and written as the disk has it. The last parts need not be there yet. */
function realPlace(file) {
  try {
    return fs.realpathSync.native(file);
  } catch {
    const parent = path.dirname(file);
    return parent === file ? file : path.join(realPlace(parent), path.basename(file));
  }
}

/** Only Linux tells Programs from programs. */
const flat = (file) => (process.platform === 'linux' ? realPlace(file) : realPlace(file).toLowerCase());
const isSame = (one, other) => flat(one) === flat(other);
function isWithin(inner, outer) {
  const way = path.relative(flat(outer), flat(inner));
  // On another drive of Windows the way is the whole path.
  return !path.isAbsolute(way) && way.split(path.sep)[0] !== '..';
}

/** Nothing for what is no plain file, also not through a link, and for what is too large to be SideLink's. */
function contentOf(file) {
  try {
    return isA(FILE, file) ? fs.readFileSync(file) : null;
  } catch {
    return null;
  }
}
const textOf = (file) => contentOf(file)?.toString('latin1') ?? null;

/** What is in there when it is JSON with all of these fields. Newer versions can have more. */
function fieldsOf(file, ...names) {
  try {
    const all = JSON.parse(contentOf(file));
    return names.every((name) => Object.hasOwn(all, name)) ? all : null;
  } catch {
    return null;
  }
}

/** What the Finder leaves in every folder that somebody opened counts as nothing. */
function deleteEmpty(folder) {
  try {
    if (!isA(FOLDER, folder)) return;
    if (namesIn(folder).every((name) => name === '.DS_Store')) fs.rmSync(path.join(folder, '.DS_Store'), { force: true });
    fs.rmdirSync(folder);
  } catch {
    // Something else is in it, or it is gone.
  }
}

/** For something that gets another name with the time in it. The clock can have been set back, so that one can be there already, also as a link that leads nowhere. */
function freeName(nameAt, sides = []) {
  let at = Date.now();
  while (['', ...sides].some((side) => entryOf(`${nameAt(at)}${side}`))) at += 1;
  return nameAt(at);
}

/** All of it or nothing. Whoever calls it knows that the old one is SideLink's. */
function writeWhole(file, text, mode = 0o600) {
  const unfinished = `${file}.${crypto.randomUUID()}.new`;
  try {
    fs.writeFileSync(unfinished, text, { mode, flag: 'wx', flush: true });
    fs.renameSync(unfinished, file);
  } catch (error) {
    fs.rmSync(unfinished, { force: true });
    throw error;
  }
}

// ── A folder that SideLink made ─────────────────────────────────────

const isMade = (folder) => isA(FOLDER, folder) && textOf(path.join(folder, MADE)) === MADE_WORDS;

/** SideLink may fill and empty it. One of somebody else under that name is left alone. */
function makeFolder(folder) {
  if (isMade(folder)) return;
  if (entryOf(folder) && (!isA(FOLDER, folder) || namesIn(folder).some((name) => name !== '.DS_Store'))) throw isTaken(folder);
  markFolder(folder);
}

function markFolder(folder) {
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  try {
    if (!entryOf(path.join(folder, MADE))) writeWhole(path.join(folder, MADE), MADE_WORDS);
  } catch (error) {
    deleteEmpty(folder);
    throw error;
  }
}

/** Without the mark, what is left there is somebody else's. */
function giveUpFolder(folder) {
  if (isMade(folder)) fs.rmSync(path.join(folder, MADE));
  deleteEmpty(folder);
}

// ── Whose the data folder is ────────────────────────────────────────

/**
 * SideLink's own database, also a damaged one. It is read as a file, because the
 * Node.js of the person may know no SQLite. What was saved last can still be in
 * the file beside it.
 */
const isDatabase = (file) => [realPlace(file), lastSaved(file)].some(hasTables);
/** Behind a link SQLite keeps this one beside the real database, and only on Windows beside the link. */
const lastSaved = (file) => `${process.platform === 'win32' ? file : realPlace(file)}-wal`;
const hasTables = (file) => Boolean(contentOf(file)?.includes('CREATE TABLE apple_accounts ('));

/** What a first start writes before there is a table that shows whose it is: src/server/state/database.ts. */
const FIRST_TABLES = /CREATE TABLE (settings \(\s+key TEXT PRIMARY KEY,\s+value TEXT NOT NULL\s+\)|schema_version \(version INTEGER PRIMARY KEY\))/g;
/**
 * With nothing in it, or with no other tables than these. SQLite writes each one as CREATE
 * and its name, into the database or still into a file beside it. The first page says how
 * many there are. When there are some and none of these can be seen, somebody else has
 * locked what is in it. In real first starts that were ended by force, the largest of
 * these files had 12 KB.
 */
function isBegun(file) {
  const parts = ['', '-wal', '-journal'].map((side) => `${file}${side}`);
  if (parts.some((part) => entryOf(part)?.size > 100_000)) return false;
  const content = contentOf(file);
  if (!content) return false;
  const isNew = content.length === 0;
  // No page is smaller than 512, and 13 is one with a whole list in it.
  if (!isNew && !(content.length >= 512 && content.toString('latin1', 0, 16) === 'SQLite format 3\0' && content[100] === 13)) return false;
  if (!isNew && content.readUInt16BE(103) > 0 && content.toString('latin1').search(FIRST_TABLES) < 0) return false;
  return parts.every((part) => !textOf(part)?.replace(FIRST_TABLES, '').includes('CREATE '));
}

/**
 * The one answer to what lies at the name of the database, together with what is beside it:
 * `nothing`, `own`, `linked` (SideLink's, and somebody keeps it on another disk), `begun`
 * (by a first start that was cut off, so nobody misses it) or `other` (somebody else's, or
 * too damaged to tell).
 */
function databaseAt(file) {
  const entry = entryOf(file);
  if (!entry) return 'nothing';
  if (entry.isFile()) return isDatabase(file) ? 'own' : isBegun(file) ? 'begun' : 'other';
  // A link that leads nowhere is nobody's database, whatever is beside it.
  return entry.isSymbolicLink() && isA(FILE, realPlace(file)) && isDatabase(file) ? 'linked' : 'other';
}

/** Before anybody opens it, because SQLite goes through every link, and makes what is not there. Returns what is there. */
function checkDatabase(file) {
  const kind = databaseAt(file);
  const taken = kind === 'other' ? file : SIDES.map((side) => `${file}${side}`).find((one) => entryOf(one) && !isA(FILE, one));
  if (taken) throw isTaken(taken);
  return kind;
}

/** The one that is being deleted. After a crash, what was saved last, and sometimes all of it, still has the name from before. */
function isDeleted(file) {
  const before = path.join(path.dirname(file), DATABASE);
  return [file, `${file}-wal`].some(hasTables) || (isA(FILE, file) && !entryOf(before) && hasTables(`${before}-wal`));
}

const BACKUP = /^sidelink\.sqlite\.([+-]\d\d)?\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z$/;
/** Damaged databases that SideLink put aside: src/server/state/database.ts. The folder can have other files in it, so each one has to tell itself. */
function backupsIn(data) {
  const folder = path.join(data, BACKUPS);
  if (!isA(FOLDER, folder)) return [];
  return namesIn(folder).filter((name) => BACKUP.test(name)).map((name) => path.join(folder, name))
    .filter((file) => isA(FILE, file) && isDatabase(file));
}

const hasData = (data) => readMark(data).isThere || isDatabase(path.join(data, DATABASE)) || isDeleted(path.join(data, DELETED)) || backupsIn(data).length > 0;

/** The one question before anything is touched. */
const isOurs = (data) => isMade(path.join(data, PROGRAMS)) || readNote(data) !== null || hasData(data);

/** The size and place of its window. The desktop app keeps it beside what the window itself keeps. */
function hasWindow(folder) {
  return Object.keys(fieldsOf(path.join(folder, 'window-state.json')) ?? {}).join() === 'x,y,width,height,isMaximized';
}

/** Before SideLink begins in a folder. One that it uses already is always right. */
function checkFolder(data) {
  let others;
  try {
    if (isOurs(data)) return;
    others = namesIn(data).filter((name) => !isNothing(data, name));
  } catch (error) {
    throw cannotUse(data, error);
  }
  if (isEmptied(data)) throw new FolderError(`SideLink does not use ${data}, because the window of the desktop app empties that place. Nothing was changed.\nSet SIDELINK_DATA_DIR to another folder.`, data);
  if (others.length === 0) return;
  if (!isSame(data, usualDataFolder())) throw new FolderError(`SideLink does not use ${data}, because it has other things in it. Nothing was changed.\nSet SIDELINK_DATA_DIR to a new or an empty folder.`, data);
  // What the window keeps there is not of somebody else.
  if (hasWindow(data)) return;
  // Another folder would be a second SideLink, and on a free account the two end each other's certificates. So that comes last.
  const some = others.length > 4 ? `${others.slice(0, 3).join(', ')} and ${others.length - 3} more` : others.join(', ');
  throw new FolderError([
    `SideLink cannot tell whose files are in ${data}: ${some}. Nothing was changed.`,
    'If you have the SideLink desktop app, open it once and quit it, then run this again.',
    'If you do not have it any more, rename that folder, then run this again.',
    'If another program needs that folder, set SIDELINK_DATA_DIR to a new one.',
  ].join('\n'), data);
}

const isEmptyFile = (file) => isA(FILE, file) && entryOf(file).size === 0;
/** Nobody ever writes into the lock, so SQLite has only the beginning of a journal beside it. */
const isLockFile = (file) => isEmptyFile(file) || (file.endsWith('-journal') && isA(FILE, file) && entryOf(file).size === 512 && textOf(file)?.startsWith('\0'.repeat(12)));
const isTicket = (data, name) => TICKET.test(name) && isEmptyFile(path.join(data, name));

/** What is left of a first start that did not get far. */
function isNothing(data, name) {
  const file = path.join(data, name);
  return name === '.DS_Store' || isTicket(data, name) || (LOCK_FILES.includes(name) && isLockFile(file))
    || ([PROGRAMS, UPLOADS].includes(name) && isA(FOLDER, file) && namesIn(file).every((entry) => entry === '.DS_Store'));
}

// ── The key ─────────────────────────────────────────────────────────

const SERVICE = 'com.sidelink.secrets';
/** All folders from before 0.9.0 have this one entry. */
const SHARED = 'master-key';
const NUMBER = '[\\da-f]{8}(?:-[\\da-f]{4}){3}-[\\da-f]{12}';
const ACTIVE = new RegExp(`^(?:new (${NUMBER})|([\\da-f]{64})( none)?(?: (${NUMBER}))?( used)?)$`);
const OLD = new RegExp(`^old (${NUMBER})$`);
const isLeftAlone = (env = process.env) => env.SIDELINK_DISABLE_KEYCHAIN === '1' || env.SIDELINK_SMOKE_TEST === '1' || env.SIDELINK_UI_TEST === '1' || Boolean(env.VITEST);

/**
 * What is in the mark. The first line is about the key that counts:
 *   <fingerprint>                  it is the shared entry
 *   <fingerprint> <number>         it is an entry that only this folder has
 *   new <number>                   the same, while it is being made
 *   <fingerprint> none             it is not in the key store
 *   <fingerprint> none <number>    nor did it get there, unless the answer came late
 *   <fingerprint> none <number> used    it was the key until somebody set another one
 * and each other line about an entry that the key store can still have, and nothing needs:
 *   old <number>
 */
function readMark(data, name = KEY_MARK) {
  const lines = textOf(path.join(data, name))?.split('\n').filter(Boolean) ?? [];
  const isThere = lines.length > 0 && lines.every((line, at) => OLD.test(line) || (at === 0 && ACTIVE.test(line)));
  const active = isThere && ACTIVE.test(lines[0]) ? lines[0] : null;
  const [, fresh, fingerprint, none, number, used] = active?.match(ACTIVE) ?? [];
  const own = fresh ?? number;
  return {
    isThere, active,
    fingerprint: fingerprint ?? null,
    kind: none || !active ? 'none' : own ? 'own' : 'shared',
    own: own ? `${SHARED}-${own}` : null,
    isUsed: Boolean(number && (!none || used)),
    old: isThere ? lines.filter((line) => OLD.test(line)).map((line) => line.replace('old ', `${SHARED}-`)) : [],
  };
}

/** Older versions wrote the mark without a second file, so a full disk could leave a part of it, or nothing in it. */
const isMark = (file) => readMark(path.dirname(file), path.basename(file)).isThere || /^[\da-f]{0,63}$/.test(textOf(file) ?? '-');

/** Changes the first line, and keeps the others unless they are given too. Without any line the mark goes. */
function writeMark(data, active, old = readMark(data).old) {
  const lines = [active, ...old.map((entry) => entry.replace(`${SHARED}-`, 'old '))].filter(Boolean);
  if (lines.length > 0) writeWhole(path.join(data, KEY_MARK), lines.join('\n'));
  else if (isMark(path.join(data, KEY_MARK))) fs.rmSync(path.join(data, KEY_MARK));
}

/**
 * Call it before the last of the data goes. A key that locked something becomes an old
 * one before anybody asks the key store, so new data never gets it, however late an
 * answer comes. A number that nothing was locked with serves for the next key when the
 * folder `goesOn`. If not, it is returned.
 */
function noteOldKey(data, goesOn) {
  const { own, isUsed, old } = readMark(data);
  const next = own && !isUsed ? own.slice(SHARED.length + 1) : crypto.randomUUID();
  writeMark(data, goesOn ? `new ${next}` : null, isUsed ? [...new Set([...old, own])] : old);
  return goesOn || isUsed ? null : own;
}

/**
 * `deleteEntry` says whether the key store has let go, and is null when nobody may
 * ask it. Returns the entries that stay. The next start and the next removal try those
 * again. An answer can come late, and by then the folder can be held by somebody else.
 * So nothing is written unless it `isHeld`.
 */
async function forgetOldKeys(data, deleteEntry, isHeld = () => true) {
  for (const entry of deleteEntry ? readMark(data).old : []) {
    if (!isHeld()) break;
    if (!await deleteEntry(entry) || !isHeld()) continue;
    const { active, old } = readMark(data);
    writeMark(data, active, old.filter((one) => one !== entry));
  }
  return readMark(data).old;
}

// ── Who uses it ─────────────────────────────────────────────────────

/** Another file has another one, also under the same name. A folder that was only moved keeps it. */
function numberOf(file) {
  const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
  return stat ? `${stat.dev}:${stat.ino}` : null;
}

const isNote = (file) => new RegExp(`^${NUMBER}$`).test(fieldsOf(file, 'id', 'lock', 'url', 'version', 'startedBy')?.id);
const isStop = (file) => new RegExp(`^${stopRequest(NUMBER)}$`).test(textOf(file));

/** Null when there is none, or when it came along with a copy of another folder. */
function readNote(data) {
  const file = path.join(data, NOTE);
  const note = isNote(file) ? fieldsOf(file) : null;
  return note?.lock && note.lock === numberOf(path.join(data, LOCK)) ? note : null;
}

const isBusy = ({ code, errcode }) => String(code).startsWith('SQLITE_BUSY') || (errcode & 0xff) === 5;

/**
 * Before SQLite opens the lock: it reads and deletes what is beside it without asking. It
 * looks once more, because whoever has the lock can take the file away in between.
 */
const takenLock = (data) => LOCK_FILES.map((name) => path.join(data, name)).find((file) => entryOf(file) && !isLockFile(file) && entryOf(file));

/** Throws when somebody has it: isBusy. `Sqlite` is better-sqlite3 or the one of Node.js. */
function takeLock(Sqlite, data, waitMs) {
  const file = path.join(data, LOCK);
  for (let tries = 1; ; tries += 1) {
    // Only a new one: to close a file by hand takes away every lock that this same program has on it.
    if (!entryOf(file)) fs.closeSync(fs.openSync(file, 'a', 0o600));
    const opened = numberOf(file);
    const isThere = () => numberOf(file) === opened;
    let lock;
    try {
      lock = new Sqlite(file);
      lock.exec(`PRAGMA busy_timeout = ${waitMs}`);
      lock.exec('BEGIN EXCLUSIVE');
      if (isThere()) return lock;
    } catch (error) {
      lock?.close();
      if (isThere()) throw error;
    }
    // A removal deleted it at the same moment. Nobody else would notice a lock on that file.
    lock?.close();
    if (tries === 20) throw new Error('its lock file is another one every time');
  }
}

/** The lock file goes too when nobody needs it any more. */
function letGo(lock, data, takesFile) {
  const take = () => takesFile && LOCK_FILES.forEach((name) => fs.rmSync(path.join(data, name), { force: true }));
  // It goes while it is held, and whoever has opened it meanwhile notices that. Windows deletes only what nobody has open.
  if (process.platform !== 'win32') take();
  lock.close();
  if (process.platform !== 'win32') return;
  try { take(); } catch { /* Somebody has started already. */ }
}

/** Whether somebody holds the lock. To look takes it for a moment, and leaves nothing. */
function isHeld(Sqlite, data) {
  // Something of somebody else under that name holds nobody up.
  if (!entryOf(path.join(data, LOCK)) || takenLock(data)) return false;
  try {
    takeLock(Sqlite, data, 500).close();
    return false;
  } catch (error) {
    if (isBusy(error)) return true;
    throw error;
  }
}

/** Call it with the lock in hand: these are from one that crashed. */
function clearNotes(data) {
  for (const [name, isIts] of [[NOTE, isNote], [STOP, isStop]]) if (isIts(path.join(data, name))) fs.rmSync(path.join(data, name), { force: true });
}

// ── Places ──────────────────────────────────────────────────────────

/** The first of these settings that somebody has set. An empty one is none. */
const readSetting = (names, env = process.env) => names.map((name) => env[name]).find((value) => value?.trim());

/** The folder of the desktop app, so both have the same accounts and apps. */
function usualDataFolder() {
  const home = os.homedir();
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'sidelink');
  if (process.platform === 'win32') return path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'sidelink');
  return path.join(configFolder(), 'sidelink');
}

const configFolder = () => process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');

/**
 * What Chromium empties by itself, at a start or when its storage is cleared. Tried
 * with files of somebody else in every folder of a window, with Electron 39.8.10
 * and 45.8.3 on a Mac, Windows and Linux. Nothing is ever deleted by this list.
 */
const EMPTIED = ['blob_storage', 'DawnGraphiteCache', 'DawnWebGPUCache', 'GPUCache', 'GPUPersistentCache', 'IndexedDB', path.join('Cache', 'Cache_Data')];
const isEmptied = (folder) => EMPTIED.some((name) => isWithin(folder, path.join(usualDataFolder(), name)));

/** On Windows, \folder begins on whichever drive is the current one. */
const isComplete = (folder) => path.isAbsolute(folder) && (process.platform !== 'win32' || path.parse(folder).root.length > 1);

/** The folder for app files when somebody chose another one than SideLink's own, or null. Throws when they cannot be there. */
function chosenUploads(data) {
  const usual = path.join(data, UPLOADS);
  const name = readSetting(['SIDELINK_UPLOAD_DIR']) ? 'SIDELINK_UPLOAD_DIR' : 'UPLOAD_DIR';
  const chosen = readSetting([name]);
  // A link counts as a choice.
  if (!chosen) return isA(LINK, usual) ? usual : null;
  if (!isComplete(chosen)) {
    const here = path.resolve(chosen);
    const about = fs.existsSync(here) ? `Is it this one? ${here}` : 'Older versions looked for it in the folder where SideLink was started.';
    throw new FolderError(`${name} needs the complete path of a folder, and "${chosen}" is not one. Nothing was changed.\n${about}`, here);
  }
  if (isWithin(data, chosen) || [PROGRAMS, BACKUPS, ...PHONES, UNFINISHED].some((place) => isWithin(chosen, path.join(data, place))) || isEmptied(chosen)) {
    throw new FolderError(`SideLink cannot keep app files in ${chosen}, because other files have their place there, and some of them go by themselves. Nothing was changed.\nSet ${name} to another folder, or remove that setting.`, chosen);
  }
  return isSame(chosen, usual) && !isA(LINK, usual) ? null : path.resolve(chosen);
}

/**
 * Electron marks the usual folder for as long as the desktop app is open, whichever
 * folder it has its data in. After a crash the mark stays, and its number can be
 * the one of another program by now. Then it goes when the app is opened and quit.
 */
function isAppOpen() {
  const folder = usualDataFolder();
  try {
    if (process.platform !== 'win32') return isProcess(Number(fs.readlinkSync(path.join(folder, 'SingletonLock')).split('-').at(-1)));
    // Nobody else may write to this one while the app has it.
    fs.closeSync(fs.openSync(path.join(folder, 'lockfile'), 'r+'));
    return false;
  } catch (error) {
    return process.platform === 'win32' && error.code !== 'ENOENT';
  }
}

function isProcess(pid) {
  try {
    // 0 and less are whole groups of them.
    return Number.isInteger(pid) && pid > 0 && process.kill(pid, 0);
  } catch (error) {
    return error.code === 'EPERM';
  }
}

module.exports = {
  BACKUPS, DATABASE, DELETED, FILE, FOLDER, FolderError, KEY_MARK, LOCK, LOCK_FILES, MADE, NOTE, PHONES, PROGRAMS, SERVICE, SHARED, SIDE, SIDES, STOP, TICKET, UNFINISHED, UPLOADS,
  backupsIn, cannotUse, checkDatabase, checkFolder, chosenUploads, clearNotes, configFolder, contentOf, databaseAt, deleteEmpty, entryOf, fieldsOf, forgetOldKeys, freeName, giveUpFolder, hasData, hasTables, hasWindow, isA, isAppOpen, isBusy,
  isDatabase, isDeleted, isHeld, isLeftAlone, isLockFile, isMade, isMark, isNote, isOurs, isSame, isStop, isTaken, isTicket, letGo, makeFolder, markFolder, namesIn, noteOldKey, numberOf,
  readMark, readNote, readSetting, realPlace, stopRequest, takeLock, takenLock, textOf, usualDataFolder, writeMark, writeWhole,
};
