'use strict';

const http = require('node:http');
const path = require('node:path');
const { STOP, entryOf, isAppOpen, isStop, isTaken, readNote, stopRequest, usualDataFolder, writeWhole } = require('./folder');
const { anyProgram } = require('./install');
const { holdData, isInUse } = require('./turn');

const STOP_TAKES_MS = 15_000;
/** scripts/renew-installed-app.ts holds the folder too, for one renewal. It listens to nobody. */
const RENEWS = 'SideLink renews an app right now, so nothing was changed.\nWait until that is done, then run this again.';
const IN_USE = "Something else uses SideLink's data right now, such as a new password in another window. Nothing was changed.\nWait for that one, then run this again. If there is none, restart your computer.";
const QUIT_APP = 'Quit the app, then run this again. If you do not see it, open it once and quit it.';

/**
 * Who uses this data folder, or null. Only the lock of the folder tells that
 * nobody does. The note says who it is, and has no `url` while it is still
 * starting. One that should answer and does not is `isSilent`. Without an `id`,
 * it is something short that leaves no note, or nobody can tell (`isUnknown`).
 */
async function findRunning(data) {
  const note = readNote(data);
  if (await answers(note)) return note;
  const isUsed = await isInUse(data, anyProgram(data));
  if (isUsed === null) return { startedBy: null, url: null, isUnknown: true };
  return isUsed ? { startedBy: null, url: null, ...note, isSilent: Boolean(note?.url) } : null;
}

/**
 * The desktop app from before 0.9.0 takes no lock, and nobody else knows in which
 * folder its data is. So only a newer one that runs in the usual folder and says so
 * itself counts as another.
 */
async function isOldAppOpen(data) {
  if (!isAppOpen()) return false;
  const usual = usualDataFolder();
  const note = readNote(usual);
  return !(note?.startedBy === 'desktop' && (await answers(note) || await isInUse(usual, anyProgram(usual) ?? anyProgram(data))));
}

/** After a crash, another SideLink can be at that address. */
const answers = async (note) => Boolean(note?.url) && (await askHealth(note.url))?.runningId === note.id;

/** Null when nothing answers there, or something other than SideLink, or when that is no address. */
function askHealth(page) {
  let address;
  try {
    // Node 18 would look for "localhost" only where SideLink does not listen.
    address = new URL('/api/health', page.replace('//localhost:', '//127.0.0.1:'));
  } catch {
    return null;
  }
  return new Promise((resolve) => {
    const request = http.get(address, (answer) => {
      let text = '';
      answer.setEncoding('utf8');
      answer.on('data', (part) => {
        text += part;
        if (text.length > 10_000) request.destroy();
      });
      answer.on('end', () => {
        try {
          const { data } = JSON.parse(text);
          resolve(typeof data.version === 'string' && typeof data.setupComplete === 'boolean' ? data : null);
        } catch {
          resolve(null);
        }
      });
    });
    request.setTimeout(3_000, () => request.destroy());
    request.once('error', () => resolve(null));
    request.once('close', () => resolve(null));
  });
}

/**
 * Asks it to stop, and waits until it lets go of the folder. Returns what
 * holdData() does. When that is 'busy', the request stays: it is only for this
 * one, which stops as soon as it goes on.
 */
function stop(data, { id }) {
  const request = path.join(data, STOP);
  if (entryOf(request) && !isStop(request)) throw isTaken(request);
  writeWhole(request, stopRequest(id));
  return holdData(data, anyProgram(data), STOP_TAKES_MS);
}

module.exports = { IN_USE, QUIT_APP, RENEWS, findRunning, isOldAppOpen, stop };
