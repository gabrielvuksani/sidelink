#!/usr/bin/env node
'use strict';

// `npx sidelink`. This package is only the starter. The first start brings
// SideLink itself into one folder on the computer: lib/install.js.

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { DATABASE, FolderError, chosenUploads, contentOf, entryOf, hasWindow } = require('./lib/folder');
const { DESKTOP_APP, hasSameNode, install, installedVersion, programOf, removeOthers, startLog } = require('./lib/install');
const login = require('./lib/login');
const { remove } = require('./lib/remove');
const { IN_USE, QUIT_APP, RENEWS, findRunning, isOldAppOpen, stop } = require('./lib/running');
const { checkPlaces } = require('./lib/saved');
const { dataFolder, fileForThisComputer, isOlder, ownEnv } = require('./lib/system');
const { Problem, askText, askYesNo, canAsk, endLine, inOnePiece, inWords, say, wrap } = require('./lib/terminal');
const { HOLDS_ALONE, inTurn } = require('./lib/turn');

const LONG_START_MS = 15_000;
/** First who asks and for what: another program can want the same key. */
const KEY_HINT = 'If macOS says that SideLink wants to use com.sidelink.secrets, enter the password of your Mac and choose Always Allow. If it names another program, choose Deny.';

const HELP = `Usage: npx sidelink [command]

  (no command)       Starts SideLink and opens its page
  login on           Starts SideLink by itself when you log in to this computer
  login off          Ends that
  stop               Stops SideLink
  password           Asks for your username and sets a new password for it
  remove             Takes SideLink off this computer
  help               Shows this

  --no-open          With the start: does not open the page
  --with-data        With remove: also deletes your data, without asking

To get the newest version: npx sidelink@latest
For another folder than the usual one, set SIDELINK_DATA_DIR to it first`;

/** In a narrow window, what a command does stands below it. */
function showHelp() {
  say(process.stdout.columns < 80 ? HELP.replace(/^( {2}\S.*?) {2,}(?=\S)/gm, '$1\n      ') : HELP);
}

async function start(options) {
  const data = dataFolder();
  const begun = await inTurn(data, async () => {
    checkPlaces(data);
    const apps = chosenUploads(data);
    if (await tellRunning(data, options)) return null;
    const version = await getVersion(data, apps);
    return { version, log: fs.openSync(startLog(data), 'w', 0o600) };
  }, { begins: true });
  if (begun) await run(data, begun, options);
}

/** Returns whether there is nothing to start. */
async function tellRunning(data, options) {
  const found = await findRunning(data);
  // The server asks the lock again. It can always tell.
  const running = found?.isUnknown ? null : found;
  if (!running) {
    if (await isOldAppOpen(data)) throw new Problem(`The SideLink desktop app is open, and only one of the two can run. Nothing was started.\n${QUIT_APP} If it is older than 0.9.0, update it before you open it again.`);
    return false;
  }
  if (running.startedBy === 'renewal') throw new Problem(RENEWS);
  if (!running.id) throw new Problem(IN_USE);
  if (running.isSilent) throw new Problem(`SideLink already runs on this computer, but it does not answer right now. Nothing was started. Its page: ${running.url}\nWait a moment. If that does not help, ${running.startedBy === 'desktop' ? 'quit the desktop app' : 'run npx sidelink stop'}.`);
  if (!running.url) {
    say(`SideLink is already starting on this computer.${process.platform === 'darwin' ? ` ${KEY_HINT}` : ''}`);
    return true;
  }
  const { version } = require('./downloads.json');
  say(`SideLink ${running.version} already runs on this computer${running.startedBy === 'desktop' ? ', as the desktop app' : ''}. Its page: ${running.url}`);
  if (isOlder(running.version, version)) {
    say(`To go on with ${version}, ${running.startedBy === 'npx' ? 'run npx sidelink stop' : 'quit that one'}, then run this again.`);
  }
  openPage(running.url, options);
  return true;
}

/** The version to start. Brings it first when there is none, or only an older one. */
async function getVersion(data, apps) {
  const downloads = require('./downloads.json');
  const version = installedVersion(data);
  if (version !== null && !isOlder(version, downloads.version)) return version;
  const file = fileForThisComputer(downloads);
  if (version === null) introduce(data, downloads.version, apps);
  else say(`SideLink ${downloads.version} is new. You have ${version}.`);
  await install(data, downloads.version, file);
  if (version === null) {
    if (canAsk() && canStartAtLogin(data)) await offerLogin(data);
  } else if (process.platform === 'darwin' && !hasSameNode(data, version, downloads.version)) {
    say(`This version has a new part, so macOS asks once more about the key. ${KEY_HINT}`);
  }
  return downloads.version;
}

function introduce(data, version, apps) {
  say(`SideLink ${version}`);
  say();
  say('Everything goes into one folder on this computer:');
  say(`  ${inWords(data)}`);
  if (apps) {
    say('The files of your apps go into the folder that you chose:');
    say(`  ${inWords(apps)}`);
  }
  say('Only the key to your data goes somewhere else, when this computer has a key store for it.');
  say('To take it all away again: npx sidelink remove');
  say();
  if (!entryOf(path.join(data, DATABASE))) return;
  say('SideLink was used on this computer before, so your accounts and apps are here already.');
  // It takes no lock, so it would work on the same data at the same time.
  if (hasWindow(data)) say('If you have the desktop app, update it before you open it again. One older than 0.9.0 does not notice that SideLink runs already.');
  if (process.platform === 'darwin') {
    say(KEY_HINT);
  }
  say();
}

/** Not when another folder does, and not when nobody can tell. */
function canStartAtLogin(data) {
  try { return !login.isTaken(data); } catch { return false; }
}

async function offerLogin(data) {
  say();
  say(`Should SideLink also start by itself when you log in to ${process.platform === 'linux' ? 'the desktop of ' : ''}this computer?`);
  say('It then runs without a window and keeps your apps renewed.');
  if (await askYesNo('Start at login?')) startAtLogin(data);
  say();
}

function startAtLogin(data) {
  if (installedVersion(data) === null) throw new Problem('SideLink is not on this computer yet. Start it once first: npx sidelink');
  login.turnOn(data);
  say(`SideLink starts by itself from your next login ${process.platform === 'linux' ? 'to the desktop ' : ''}on. To turn that off: npx sidelink login off`);
  if (process.platform === 'darwin') {
    say('macOS then asks whether SideLink may find devices on your network. Allow it, so that SideLink and your iPhone find each other.');
  }
}

function run(data, { version, log }, options) {
  const program = programOf(data, version);
  say('Starting SideLink');
  let server;
  try {
    server = spawn(program.node, [program.start], { env: ownEnv(), stdio: ['ignore', log, log, 'ipc'] });
  } catch (error) {
    // Windows says some refusals at once, and not as an event.
    throw endedSilently(false, error.code);
  } finally {
    fs.closeSync(log);
  }
  let runs = false;
  let isAsked = false;

  // The terminal tells both of them about Ctrl+C. This one only waits, and lets
  // go of the other, which then stops by itself.
  const letGo = () => {
    isAsked = true;
    if (server.connected) server.disconnect();
  };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, letGo);

  const longStart = setTimeout(() => say(`SideLink is still starting.${process.platform === 'darwin' ? ` ${KEY_HINT}` : ''}`), LONG_START_MS);

  server.on('message', ({ page, takenPort, setupCode, stopping }) => {
    clearTimeout(longStart);
    if (stopping) isAsked = true;
    if (setupCode) say(`There is no login yet. You can create it on this computer. From another one it needs this code: ${setupCode}`);
    if (!page) return;
    runs = true;
    void removeOthers(data, version);
    say(`SideLink runs: ${page}`);
    if (takenPort) {
      say(`Another program uses SideLink's usual port ${takenPort}. Paired iPhones cannot connect until you quit that program and start SideLink again.`);
    }
    say('Apps renew only while SideLink runs. Leave this window open, or press Ctrl+C to stop.');
    openPage(page, options);
  });
  return new Promise((resolve, reject) => {
    server.once('error', (error) => {
      clearTimeout(longStart);
      reject(endedSilently(runs, error.code));
    });
    server.once('exit', (code, signal) => {
      clearTimeout(longStart);
      // A slow answer to a phone can end a stop with another code. It was asked for all the same.
      process.exitCode = isAsked ? 0 : code || 1;
      if (isAsked) {
        // Whoever asked can have taken the log away already.
        say('\nSideLink has stopped.');
        return resolve();
      }
      const said = contentOf(startLog(data))?.toString().trim();
      // The system can end a program before it says a word, and a removal can have taken the log away.
      if (!said) return reject(endedSilently(runs, signal ?? `code ${code}`));
      say(`SideLink ${runs ? 'ended by itself' : 'did not start'}. This is what it said:\n\n${said}\n`);
      say(runs ? 'To start it again: npx sidelink' : 'If these lines do not say what to do, get its files again: npx sidelink remove, then npx sidelink. Your accounts and apps stay.');
      resolve();
    });
  });
}

function endedSilently(runs, reason) {
  if (runs) return new Problem(`SideLink ended by itself (${reason}). To start it again: npx sidelink`);
  return new Problem([
    `SideLink did not start (${reason}).`,
    'To get its files again: npx sidelink remove, then npx sidelink. Your accounts and apps stay.',
    `If that does not help, use the desktop app: ${DESKTOP_APP}`,
  ].join('\n'));
}

/** Only where somebody can see it. */
function openPage(page, { open }) {
  const hasScreen = process.platform !== 'linux' || process.env.DISPLAY || process.env.WAYLAND_DISPLAY;
  if (!open || !process.stdout.isTTY || !hasScreen || process.env.SSH_CONNECTION) return;
  const [program, ...words] = {
    darwin: ['open', page],
    win32: ['rundll32', 'url.dll,FileProtocolHandler', page],
    linux: ['xdg-open', page],
  }[process.platform];
  // The address is on the screen, so it does not matter when this fails.
  spawn(program, words, { detached: true, stdio: 'ignore', windowsHide: true }).once('error', () => {}).unref();
}

const OTHER_LOGIN = 'Another SideLink folder on this computer starts at login, not this one. It was left alone.\nTo change it, set SIDELINK_DATA_DIR to that folder and run this again.';

async function changeLogin(word) {
  const data = dataFolder();
  if (word === 'on') {
    await inTurn(data, () => {
      checkPlaces(data);
      startAtLogin(data);
    });
  } else if (word === 'off') {
    await inTurn(data, () => {
      if (login.isTaken(data)) throw new Problem(OTHER_LOGIN);
      login.turnOff(data);
    });
    say('SideLink does not start by itself. One that runs now goes on until you log out or run npx sidelink stop.');
  } else {
    const isOn = login.isOn(data);
    say(login.isTaken(data) ? OTHER_LOGIN : `SideLink ${isOn ? 'starts' : 'does not start'} by itself when you log in. To change that: npx sidelink login ${isOn ? 'off' : 'on'}`);
  }
}

async function stopRunning() {
  const data = dataFolder();
  const running = await findRunning(data);
  if (running?.startedBy === 'renewal') throw new Problem('SideLink renews an app right now, and then it ends by itself.');
  if (running?.startedBy === 'desktop' || (!running && await isOldAppOpen(data))) throw new Problem('The SideLink that runs is the desktop app. Quit it there.');
  if (!running) {
    say('SideLink does not run.');
    return;
  }
  const tooOld = (said) => new Problem(`${said}, and this Node.js is too old to see whether one still runs.\nRun this again with Node.js ${HOLDS_ALONE} or later.`);
  if (running.isUnknown) throw tooOld('No SideLink answers');
  if (!running.id) throw new Problem(IN_USE);
  const lock = await stop(data, running);
  if (!lock) throw tooOld('SideLink was asked to stop');
  if (lock === 'busy') throw new Problem('SideLink was asked to stop, but it still runs. Close the window it runs in, or restart your computer.');
  await lock.end(false);
  say('SideLink has stopped. Apps renew only while it runs.');
}

async function changePassword(name) {
  const data = dataFolder();
  await inTurn(data, async () => {
    const version = installedVersion(data);
    if (version === null) throw new Problem('SideLink is not on this computer yet. Start it once first: npx sidelink');
    const running = await findRunning(data);
    if (running && !running.id) throw new Problem(IN_USE);
    if (running) throw new Problem('SideLink runs. Stop it first: npx sidelink stop\nThen run this again, and start it with: npx sidelink');
    if (await isOldAppOpen(data)) throw new Problem(`The SideLink desktop app is open and can use this data. Nothing was changed.\n${QUIT_APP}`);
    if (!entryOf(path.join(data, DATABASE))) throw new Problem('There is no SideLink login yet. Start SideLink once, then you can create one: npx sidelink');
    if (!canAsk()) throw new Problem('Run this in a terminal, so you can type the password.');
    const username = name ?? await askText('Your SideLink username: ');
    const { folder, node } = programOf(data, version);
    // One word, because a username can begin with a hyphen.
    const words = [path.join(folder, 'dist', 'server', 'recover-dashboard.js'), `--db=${path.join(data, DATABASE)}`, `--username=${username}`];
    await new Promise((resolve, reject) => {
      spawn(node, words, { env: ownEnv(), stdio: 'inherit' }).once('error', reject).once('exit', (code) => {
        process.exitCode = code ?? 1;
        resolve();
      });
    });
  });
}

/** What each command takes: its options, and the words that can stand after it. */
const COMMANDS = {
  start: { options: ['--no-open'], run: (_, options) => start({ open: !options.includes('--no-open') }) },
  login: { takes: (word) => ['on', 'off'].includes(word), run: changeLogin },
  stop: { run: stopRunning },
  password: { takes: () => true, run: changePassword },
  remove: { options: ['--with-data'], run: (_, options) => remove({ withData: options.includes('--with-data') }) },
};

function main(words) {
  const isOption = (word) => word.startsWith('-');
  const [command = 'start', value, ...more] = words.filter((word) => !isOption(word));
  const options = words.filter(isOption);
  if (command === 'help' || options.includes('--help') || options.includes('-h')) return showHelp();
  if (options.includes('--version') || options.includes('-v')) return say(require('./package.json').version);
  const known = Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : null;
  const isWrongValue = value !== undefined && !known?.takes?.(value);
  const wrong = known ? options.find((option) => !known.options?.includes(option)) ?? (isWrongValue ? value : more[0]) : command;
  if (wrong !== undefined) throw new Problem(whyNot(wrong, known && command));
  // Its files would belong to the administrator, and the person could not use them any more.
  if (process.getuid?.() === 0 && process.env.SUDO_USER) throw new Problem('Run SideLink without sudo. It is only for you and needs no administrator.');
  return known.run(value, options);
}

/** Somebody who adds a folder to a removal means that folder, and not the usual one. */
function whyNot(word, command) {
  const first = `${command ? inOnePiece(`npx sidelink${command === 'start' ? '' : ` ${command}`}`) : 'SideLink'} does not know "${inOnePiece(word)}". Nothing was changed.`;
  const isPlace = !word.startsWith('-') && (command || /[\\/]/.test(word));
  return [
    first,
    ...(isPlace ? [`This would be about ${inWords(dataFolder())}. For another folder, set SIDELINK_DATA_DIR to it first.`] : []),
    'What you can type: npx sidelink help',
  ].join('\n');
}

Promise.resolve().then(() => main(process.argv.slice(2))).catch((error) => {
  endLine();
  if (error instanceof Problem || error instanceof FolderError) {
    console.error(wrap([error.place ?? []].flat().reduce((text, place) => text.replace(place, inWords(place)), error.message)));
  } else {
    console.error(error);
    console.error(wrap('\nThat is a mistake in SideLink. Please report it with these lines: https://github.com/gabrielvuksani/sidelink/issues'));
  }
  process.exitCode = 1;
});
