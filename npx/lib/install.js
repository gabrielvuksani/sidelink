'use strict';

const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { setTimeout: wait } = require('node:timers/promises');
const { FOLDER, FolderError, PROGRAMS, entryOf, giveUpFolder, isA, isMade, makeFolder, namesIn, writeWhole } = require('./folder');
const { deleteBrought, isHeldOn, patiently } = require('./saved');
const { isOlder, ownEnv } = require('./system');
const { Problem, inWords, megabytes, showProgress } = require('./terminal');
const { holdData, inTurn } = require('./turn');
const { unpack } = require('./unpack');

const TRIES = 4;
const NO_ANSWER_MS = 30_000;
/** macOS looks through a new program before its first start. */
const TRIAL_MS = 30_000;
const CHANGED_ON_THE_WAY = 'Run the same command again. If it happens again, something between you and GitHub changes the file, such as a virus scanner or a company network.';
const UNCHANGED = 'Nothing was changed.';
const DESKTOP_APP = 'https://github.com/gabrielvuksani/sidelink/releases/latest';

/** What npx sidelink brings. Everything else in the data folder is the person's own. */
const programsFolder = (data) => path.join(data, PROGRAMS);
/** What SideLink says while it starts, for when it does not. */
const startLog = (data) => path.join(programsFolder(data), 'last-start.log');
/** Nothing in there counts when SideLink did not make that folder, also not to start it. */
const versionsIn = (data) => (isMade(programsFolder(data)) ? namesIn(programsFolder(data)) : [])
  .filter((name) => /^\d+\.\d+\.\d+$/.test(name) && isA(FOLDER, path.join(programsFolder(data), name)));

/** From here on nothing can start from there, also not at login. */
function closePrograms(data) {
  for (const version of versionsIn(data)) fs.rmSync(programOf(data, version).start, { force: true });
}

/** The version that counts, or null. */
function installedVersion(data) {
  const current = path.join(programsFolder(data), 'current');
  const isWhole = ({ node, start }) => [current, node, start].every((file) => fs.existsSync(file));
  return versionsIn(data).find((version) => isWhole(programOf(data, version)) && fs.readFileSync(current, 'utf8').trim() === version) ?? null;
}

/** Node, under the name that macOS shows when it asks whether this program may do something. */
const NODE = process.platform === 'win32' ? 'node.exe' : 'SideLink';

function programOf(data, version) {
  const folder = path.join(programsFolder(data), version);
  return {
    folder,
    node: path.join(folder, NODE),
    start: path.join(folder, 'start.js'),
  };
}

/** Whichever version is there, also when a removal did not get to its end. Or undefined. */
const anyProgram = (data) => versionsIn(data).map((version) => programOf(data, version)).find(({ node }) => fs.existsSync(node));

/**
 * Brings a version into the data folder, next to an older one, and only then
 * switches. Whatever goes wrong before that changes nothing: all that came goes again,
 * but a download that can go on, and what was there before is there again. That can be
 * the one program that can still delete a key: remove.js. When another program holds on
 * to something for too long, it says what is left. Call it when it is your turn.
 */
async function install(data, version, file, { pauseMs = 1_000, holdMs, refusal = whyRefused } = {}) {
  const older = installedVersion(data);
  const programs = programsFolder(data);
  const download = path.join(programs, `${version}.download`);
  const unpacked = path.join(programs, `${version}.new`);
  const { folder } = programOf(data, version);
  const before = path.join(programs, `${version}.old`);
  /** Where the new one is now. */
  let brought = null;
  try {
    makeFolder(programs);
    // What a try that was cut off has left. Before the look at the room, because it can be large.
    await patiently(() => (entryOf(before) && !entryOf(folder) ? fs.renameSync(before, folder) : deleteFolder(before)), holdMs);
    await patiently(() => deleteFolder(unpacked), holdMs);
    checkRoom(programs, file, download);
    await fetchWhole(file, download, pauseMs);
    await checkSum(download, file.sha256);
    fs.mkdirSync(unpacked);
    brought = unpacked;
    await unpack(download, unpacked, showProgress('Unpacking', file.unpackedSize));
    const reason = await refusal(path.join(unpacked, NODE));
    if (reason) throw refused(reason, older);
    if (entryOf(folder)) await patiently(() => fs.renameSync(folder, before), holdMs);
    await patiently(() => fs.renameSync(unpacked, folder), holdMs);
    brought = folder;
    await switchTo(data, version, older);
  } catch (error) {
    const reason = isFull(error) ? noRoom(file) : isHeldOn(error) && error.path ? inUse(error) : error;
    let left = null;
    // One that does not go stops none of the others, and the first reason is the one to tell.
    const takeBack = async (act) => {
      try { await patiently(act, holdMs); } catch (one) { left ??= one; }
    };
    if (isMade(programs)) {
      // The new one too: nothing fails any more once SideLink has switched to it. What `current` says can be from before.
      // First only its name, because that goes whole or not at all. While it does not go, the one from before stays aside.
      if (brought === folder) await takeBack(() => fs.renameSync(folder, unpacked));
      if (entryOf(before) && !entryOf(folder)) await takeBack(() => fs.renameSync(before, folder));
      if (brought) await takeBack(() => deleteFolder(unpacked));
      // An empty one is none.
      if (!reason.goesOn || sizeOf(download) === 0) await takeBack(() => deleteFolder(download));
      // When nothing came, nothing stays.
      if (namesIn(programs).length === 1) giveUpFolder(programs);
    }
    throw left && (reason instanceof Problem || reason instanceof FolderError) ? withLeft(reason, left) : reason;
  }
  // If not now, then with the older versions.
  for (const place of [download, before]) await deleteFolder(place).catch(() => {});
}

/** Another program has it open: a virus scanner, or one that has only just ended. */
const inUse = ({ path: place, code }) => goesOn(new Problem([
  `SideLink could not change ${inWords(place)} (${code}). ${UNCHANGED}`,
  'Close the program that uses it, or wait a moment. Then run the same command again.',
].join('\n')));

/** Nobody reads that nothing was changed when that is not true. */
function withLeft(reason, { path: place, code }) {
  const about = `Only this is not as it was yet: ${inWords(place)} (${code}). The next try puts that right.`;
  reason.message = reason.message.includes(UNCHANGED) ? reason.message.replace(UNCHANGED, () => about) : `${reason.message}\n${about}`;
  return reason;
}

/** The download is fine, and the next try can use what is here. */
const goesOn = (problem) => Object.assign(problem, { goesOn: true });

/** Not while a SideLink runs, which can have started during the download. */
async function switchTo(data, version, older) {
  const lock = await holdData(data, programOf(data, version), 0);
  if (!lock) throw refused('it cannot open its database', older);
  if (lock === 'busy') throw goesOn(new Problem(`SideLink was started meanwhile, so this did not switch to ${version}.\nStop that one, then run this again.`));
  let isDone = false;
  try {
    writeWhole(path.join(programsFolder(data), 'current'), `${version}\n`);
    isDone = true;
  } finally {
    await lock.end(!isDone);
  }
}

const deleteFolder = (folder) => fs.promises.rm(folder, { recursive: true, force: true });

/** Starts the new Node once, for nothing. Returns why the computer does not let it run, or null. */
function whyRefused(node) {
  return new Promise((resolve) => {
    let trial;
    try {
      trial = spawn(node, ['--version'], { env: ownEnv(), stdio: 'ignore', windowsHide: true });
    } catch (error) {
      // Windows says some refusals at once, and not as an event.
      resolve(error.code);
      return;
    }
    // One that only takes long is not refused.
    const enough = setTimeout(() => {
      resolve(null);
      trial.kill();
    }, TRIAL_MS);
    trial.once('error', (error) => resolve(error.code));
    trial.once('exit', (code, signal) => resolve(code === 0 ? null : signal ?? `code ${code}`));
    trial.once('close', () => clearTimeout(enough));
  });
}

const refused = (reason, older) => new Problem([
  `${process.platform === 'darwin' ? 'macOS' : 'This computer'} does not let SideLink run (${reason}). Nothing was changed.`,
  older === null
    ? `Use the desktop app instead: ${DESKTOP_APP}`
    : `To go on with the version you have: npx sidelink@${older}`,
].join('\n'));

function checkRoom(folder, file, download) {
  // Node 18.15 and later can tell.
  if (!fs.statfsSync) return;
  const { bavail, bsize } = fs.statfsSync(folder);
  const isHere = fs.statSync(download, { throwIfNoEntry: false })?.size ?? 0;
  if (bavail * bsize < file.size - isHere + file.unpackedSize) throw goesOn(noRoom(file));
}

const isFull = ({ code }) => code === 'ENOSPC' || code === 'EDQUOT';
const noRoom = (file) => new Problem([
  `There is not enough room on this disk. SideLink needs about ${megabytes(file.size + file.unpackedSize)} MB while it installs, and ${megabytes(file.unpackedSize)} MB after that.`,
  'Nothing was changed. Make some room and try again.',
].join('\n'));

/** Goes on where the last try stopped, also the one from yesterday. */
async function fetchWhole(file, download, pauseMs) {
  const show = showProgress('Downloading SideLink', file.size);
  for (let tries = 1; ; tries += 1) {
    const before = sizeOf(download);
    if (before === file.size) return;
    try {
      await fetchRest(file, download, show);
      if (sizeOf(download) >= file.size) return;
      throw new Error('The connection ended early');
    } catch (error) {
      if (isFull(error) || error instanceof Problem) throw error;
      if (tries >= TRIES) {
        throw goesOn(new Problem(whyStopped(new URL(file.url).hostname, error, sizeOf(download), file.size)));
      }
      await wait(tries * pauseMs);
    }
  }
}

function whyStopped(server, { code, message, status }, isHere, size) {
  const kept = isHere > 0 ? `${megabytes(isHere)} of ${megabytes(size)} MB are here, and it goes on from there.` : 'Nothing was changed.';
  if (status >= 500 || status === 429) return `${server} is busy or has a fault right now (${status}). Your connection is fine. ${kept}\nRun the same command again in a few minutes.`;
  if (status) return `${server} does not give out this file (${status}). ${kept}\nGet the newest version instead: npx sidelink@latest`;
  return `The download from ${server} stopped (${code ?? message}). ${kept}\nCheck your connection and run the same command again.`;
}

const sizeOf = (file) => fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;

async function fetchRest(file, download, onDone) {
  let have = sizeOf(download);
  if (have > file.size) have = 0;
  const answer = await get(file.url, have > 0 ? { Range: `bytes=${have}-` } : {});
  const goesOn = answer.statusCode === 206 && answer.headers['content-range']?.startsWith(`bytes ${have}-`);
  if (!goesOn && answer.statusCode !== 200) {
    answer.resume();
    // The part that is here does not fit the file there.
    if (answer.statusCode === 416) fs.rmSync(download, { force: true });
    throw Object.assign(new Error(`the server answered ${answer.statusCode}`), { status: answer.statusCode });
  }
  let done = goesOn ? have : 0;
  const target = fs.openSync(download, goesOn ? 'a' : 'w');
  try {
    // Written by hand, because pipeline() hides why it failed behind "aborted".
    for await (const part of answer) {
      done += part.length;
      if (done > file.size) throw new Problem(`The download is larger than it should be, so it was thrown away. Nothing was changed.\n${CHANGED_ON_THE_WAY}`);
      for (let at = 0; at < part.length;) at += fs.writeSync(target, part, at);
      onDone(done);
    }
  } finally {
    fs.closeSync(target);
  }
}

function get(address, headers, moves = 5) {
  const url = new URL(address);
  const { get: ask } = url.protocol === 'https:' ? require('node:https') : require('node:http');
  return new Promise((resolve, reject) => {
    const request = ask(url, { headers: { 'User-Agent': 'sidelink', ...headers } }, (answer) => {
      const { location } = answer.headers;
      if (answer.statusCode < 300 || answer.statusCode >= 400 || !location) return resolve(answer);
      answer.resume();
      const next = new URL(location, url);
      if (moves === 0) return reject(new Error('the address moves again and again'));
      if (url.protocol === 'https:' && next.protocol !== 'https:') return reject(new Error('the address leads to an unsafe one'));
      return get(next, headers, moves - 1).then(resolve, reject);
    });
    request.setTimeout(NO_ANSWER_MS, () => request.destroy(new Error('no answer from the server')));
    request.once('error', reject);
  });
}

/** Nothing is unpacked before this has passed. */
async function checkSum(download, expected) {
  const sum = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(download), sum);
  if (sum.digest('hex') === expected) return;
  throw new Problem([
    'The download is not the file SideLink published, so it was thrown away. Nothing was changed.',
    CHANGED_ON_THE_WAY,
  ].join('\n'));
}

/** Call once the version that counts has started. What cannot go now, goes next time. */
async function removeOthers(data, version) {
  const isLeft = (name) => /^\d/.test(name) && name !== version && !isOlder(version, name.match(/^[\d.]+\d/)[0]);
  await inTurn(data, () => deleteBrought(data, isLeft)).catch(() => {});
}

/**
 * macOS knows a program that may read the key by its content. So it asks again
 * after an update, but only when that brought another Node.
 */
function hasSameNode(data, one, other) {
  const [left, right] = [one, other].map((version) => fs.readFileSync(programOf(data, version).node));
  return left.equals(right);
}

module.exports = { DESKTOP_APP, NODE, anyProgram, closePrograms, hasSameNode, install, installedVersion, programOf, programsFolder, removeOthers, startLog };
