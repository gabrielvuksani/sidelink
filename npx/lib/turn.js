'use strict';

// Who may change something now. Everybody takes a turn first and looks after that, so
// what was seen is still true. Two windows must not install or remove at the same
// time, and nobody may delete what a SideLink that runs still needs. Both go by a
// file that somebody holds: the system lets go of it when that program ends, however
// it ends, and never while it only stands still. So no clock counts here, and no
// number of a process that can be another one by now.

const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');
const { LOCK, TICKET, cannotUse, checkFolder, deleteEmpty, entryOf, isOurs, isTicket, namesIn } = require('./folder');
const { ownEnv } = require('./system');
const { Problem } = require('./terminal');

/** The first Node.js that can take the lock of the folder without the programs of SideLink. */
const HOLDS_ALONE = '22.13';
/** How long one waits for the other when both came at the same moment. */
const SAME_MOMENT_MS = 3_000;
const { O_CREAT, O_EXCL, O_NONBLOCK, O_RDONLY, O_WRONLY } = fs.constants;
/** To hold a file alone, and to look whether somebody does: UV_FS_O_EXLOCK of libuv, and O_SHLOCK of macOS. Linux has neither. */
const [ALONE, LOOK] = { darwin: [0x20, 0x10 | O_NONBLOCK], win32: [0x10000000, 0] }[process.platform] ?? [0, 0];

const busy = () => new Problem('Another window is changing SideLink right now: it installs, removes or sets something. Finish there or close that window, then run this again.');

/**
 * Does something when nobody else changes anything. Throws when somebody does
 * already. A folder that is not SideLink's gets no ticket, also not for a moment:
 * only a first start `begins` in one, and only when it may.
 */
async function inTurn(data, act, { begins = false } = {}) {
  if (begins) {
    try {
      checkFolder(data);
    } catch (error) {
      // Another first start can have made only half of its folders yet.
      throw isAtWork(data) ? busy() : error;
    }
  }
  const end = begins || isOurs(data) ? await takeTurn(data) : () => {};
  try {
    return await act();
  } finally {
    end();
  }
}

/** Returns how to end it. */
async function takeTurn(data) {
  const name = `window-${process.pid}-${crypto.randomUUID()}`;
  const ticket = path.join(data, name);
  const isNew = !entryOf(data);
  let held;
  const end = () => {
    process.off('exit', end);
    if (held !== undefined) {
      fs.closeSync(held);
      fs.rmSync(ticket, { force: true });
    }
    if (isNew) deleteEmpty(data);
  };
  // Ctrl+C at a question.
  process.once('exit', end);
  try {
    fs.mkdirSync(data, { recursive: true, mode: 0o700 });
    held = fs.openSync(ticket, O_WRONLY | O_CREAT | O_EXCL | ALONE, 0o600);
    for (const last = performance.now() + SAME_MOMENT_MS; ; await wait(100)) {
      const others = ticketsIn(data).filter((other) => other !== name);
      const waiting = others.filter((other) => isHeld(data, other));
      if (waiting.length === 0) {
        // Only whoever works here deletes tickets, and this one was not held yet when that one looked.
        if (!entryOf(ticket)) throw busy();
        for (const left of others) fs.rmSync(path.join(data, left), { force: true });
        return end;
      }
      // Everybody works only when alone. When two come at once, the first name stays and the other one goes.
      if (waiting.some((other) => other < name) || performance.now() > last) throw busy();
    }
  } catch (error) {
    end();
    // A removal took the folder away at this moment.
    if (error.code === 'ENOENT') throw busy();
    if (['ENOSPC', 'EDQUOT'].includes(error.code)) throw new Problem('There is not enough room on this disk. Nothing was changed.\nMake some room, then run this again.');
    // It may not write there, or the drive knows no locks.
    throw error.syscall ? cannotUse(data, error) : error;
  }
}

const ticketsIn = (data) => namesIn(data).filter((name) => isTicket(data, name));

/** Whether another window works there. In a folder that may not be read, nobody can tell. */
function isAtWork(data) {
  try {
    return ticketsIn(data).some((name) => isHeld(data, name));
  } catch {
    return false;
  }
}

/** Whether the window of this ticket is still there. */
function isHeld(data, name) {
  const ticket = path.join(data, name);
  if (process.platform === 'linux') return hasOpen(Number(name.match(TICKET)[1]), ticket);
  try {
    fs.closeSync(fs.openSync(ticket, O_RDONLY | LOOK));
    return false;
  } catch (error) {
    return error.code !== 'ENOENT';
  }
}

/** Linux says which files a program has open. */
function hasOpen(pid, file) {
  const folder = `/proc/${pid}/fd`;
  const leadsTo = (link) => {
    try { return path.basename(fs.readlinkSync(link)); } catch { return null; }
  };
  try {
    return fs.readdirSync(folder).some((number) => leadsTo(path.join(folder, number)) === path.basename(file));
  } catch {
    // Not there any more, or of another person. Then it is only the one of the ticket when that person made it.
    const ownerOf = (place) => fs.statSync(place, { throwIfNoEntry: false })?.uid;
    return ownerOf(`/proc/${pid}`) !== undefined && ownerOf(`/proc/${pid}`) === ownerOf(file);
  }
}

/**
 * Takes the lock that every SideLink holds while it runs, in a program of its own:
 * with the Node that SideLink brought, or else with the one of the person. Returns
 * how to let go, or 'busy' when somebody has it for longer than `waitMs`, or null
 * when neither can.
 */
const holdData = (data, program, waitMs) => startHolder(data, program, String(waitMs));

/** Whether somebody has that lock: true, false, or null when nobody can tell. A lock in a folder of somebody else is not opened. */
async function isInUse(data, program) {
  if (!isOurs(data) || !entryOf(path.join(data, LOCK))) return false;
  const answer = await startHolder(data, program, 'look');
  return answer && answer === 'busy';
}

async function startHolder(data, program, how) {
  const lock = (program && await askHolder(program.node, [data, how, program.folder])) || await askHolder(process.execPath, [data, how]);
  if (lock?.reason) throw cannotUse(data, { message: lock.reason });
  return lock;
}

function askHolder(node, words) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(node, [path.join(__dirname, 'hold.js'), ...words], { env: ownEnv(), stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true });
    } catch {
      resolve(null);
      return;
    }
    const ended = new Promise((done) => child.once('close', done));
    child.once('error', () => resolve(null));
    child.once('close', () => resolve(null));
    child.once('message', (answer) => resolve(answer === 'holds' ? {
      /** The app files that the database knows, or null when it cannot be read. */
      appFiles() {
        child.send('say the app files');
        return new Promise((done) => child.once('message', ({ files }) => done(files)).once('close', () => done(null)));
      },
      /** Waits until it has ended, because Windows deletes no program that still runs. */
      async end(takesFile) {
        child.send(takesFile ? 'take the file' : 'leave the file');
        await ended;
      },
    } : answer));
  });
}

module.exports = { HOLDS_ALONE, holdData, inTurn, isInUse };
