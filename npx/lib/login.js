'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { FOLDER, configFolder, isA, isSame, namesIn, realPlace, writeWhole } = require('./folder');
const { programsFolder } = require('./install');
const { Problem, inWords } = require('./terminal');

const NAME = 'com.sidelink.login';
const RUN_KEY = String.raw`HKCU\Software\Microsoft\Windows\CurrentVersion\Run`;
const RUN_NAME = 'SideLink';
/** What Windows writes down by itself about an entry, and would keep. */
const NOTES = [
  // That the person switched it off in the Task Manager.
  [String.raw`HKCU\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run`, RUN_NAME],
  // That Windows has told the person about it.
  [String.raw`HKCU\Software\Microsoft\Windows\CurrentVersion\RunNotification`, `StartupTNoti${RUN_NAME}`],
];

// Each system wants this in a place of its own, for this person only. All it
// says is: run the small script in the data folder. That one starts whichever
// version counts, so an update changes nothing here.
//
// There is only one entry for each person, and another data folder can have it.
// `leads` says whether it starts the script of this folder, also when it gets there
// through a link. Otherwise it is left alone.
const ways = {
  darwin: {
    where: () => path.join(os.homedir(), 'Library', 'LaunchAgents', `${NAME}.plist`),
    // macOS shows the name of this file under Login Items.
    script: { name: 'SideLink', text: shellScript() },
    line: (script) => `<string>${script.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</string>`,
    turnOn(script) {
      writeFile(this.where(), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${NAME}</string>
  <key>ProgramArguments</key>
  <array>
    ${this.line(script)}
  </array>
  <key>RunAtLoad</key>
  <true/>
</dict>
</plist>
`);
    },
    exists() { return fs.existsSync(this.where()); },
    leads(script) {
      const places = [...readText(this.where()).matchAll(/<string>(.*)<\/string>/g)].map(([, place]) => place.replace(/&lt;/g, '<').replace(/&amp;/g, '&'));
      return places.some((place) => path.isAbsolute(place) && isSame(place, script));
    },
    turnOff() { fs.rmSync(this.where(), { force: true }); },
    /** macOS keeps what it has read until the next login. This also ends one that it started. */
    forget(script) {
      const job = `gui/${process.getuid()}/${NAME}`;
      const { stdout } = system.run('launchctl', ['print', job], { encoding: 'utf8' });
      if (stdout && [script, realPlace(script)].some((place) => stdout.includes(place))) system.run('launchctl', ['bootout', job], { stdio: 'ignore' });
    },
  },
  win32: {
    // Windows shows that list in its settings and in the Task Manager.
    where: () => `${RUN_NAME} in the startup apps of Windows`,
    script: {
      name: 'SideLink.cmd',
      text: [
        '@echo off',
        'cd /d "%~dp0"',
        'set /p version=<current',
        String.raw`"%version%\node.exe" "%version%\start.js" > last-start.log 2>&1`,
        '',
      ].join('\r\n'),
    },
    // Without conhost, a black window would stay open for as long as SideLink runs.
    line: (script) => `conhost.exe --headless "${script}"`,
    turnOn(script) { registry('add', RUN_KEY, '/v', RUN_NAME, '/t', 'REG_SZ', '/d', this.line(script), '/f'); },
    exists: () => hasOurName(startupList()),
    // Windows compares the command, because it would print letters like é in another way. Another entry can have the same one.
    leads(script) { return [script, realPlace(script)].some((place) => hasOurName(startupList('/f', this.line(place), '/d', '/e'))); },
    turnOff() {
      registry('delete', RUN_KEY, '/v', RUN_NAME, '/f');
      for (const [key, name] of NOTES) system.run('reg', ['delete', key, '/v', name, '/f'], { stdio: 'ignore', windowsHide: true });
    },
    forget() {},
  },
  linux: {
    where: () => path.join(configFolder(), 'autostart', `${NAME}.desktop`),
    script: { name: 'SideLink', text: shellScript() },
    // Two rounds of escaping: one for the quotes, one for the file.
    line: (script) => `Exec="${script.replace(/["`$\\]/g, '\\$&')}"`.replace(/\\/g, '\\\\').replace(/%/g, '%%'),
    turnOn(script) {
      writeFile(this.where(), [
        '[Desktop Entry]',
        'Type=Application',
        'Name=SideLink',
        'Comment=Keeps the apps on your iPhone renewed',
        this.line(script),
        'Terminal=false',
        '',
      ].join('\n'));
    },
    exists() { return fs.existsSync(this.where()); },
    leads(script) {
      const [, place] = readText(this.where()).match(/^Exec="(.*)"$/m) ?? [];
      return place !== undefined && isSame(place.replace(/%%/g, '%').replace(/\\\\/g, '\\').replace(/\\(["`$\\])/g, '$1'), script);
    },
    turnOff() { fs.rmSync(this.where(), { force: true }); },
    forget() {},
  },
};
/** Tests put another one here, so they never touch what this computer really starts. */
const system = { run: spawnSync };
const way = () => ways[process.platform] ?? ways.linux;

function shellScript() {
  return [
    '#!/bin/sh',
    'cd "$(dirname "$0")" || exit 1',
    'read -r version < current',
    'exec "./$version/SideLink" "./$version/start.js" > last-start.log 2>&1',
    '',
  ].join('\n');
}

/** What cannot be read is not the same as what is not there. */
const cannotTell = (reason) => new Problem(`SideLink cannot see what starts at login on this computer: ${reason.trim()}\nNothing was changed.`);

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw cannotTell(error.message);
  }
}

/** The startup apps of Windows, or those that the words ask for. */
function startupList(...words) {
  const look = (...what) => system.run('reg', ['query', ...what], { encoding: 'utf8', windowsHide: true });
  const { error, status, stdout, stderr } = look(RUN_KEY, ...words);
  if (status === 0) return stdout;
  // It found none of them.
  if (!error && !stderr.trim()) return '';
  // A new person can have no such list yet.
  const around = look(path.win32.dirname(RUN_KEY));
  if (around.status === 0 && !/\\Run\r?$/m.test(around.stdout)) return '';
  throw cannotTell(error?.message ?? stderr);
}
const hasOurName = (list) => new RegExp(`^ {4}${RUN_NAME} {4}REG_`, 'im').test(list);

function writeFile(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeWhole(file, text, 0o644);
}

function registry(...words) {
  const { error, status, stderr } = system.run('reg', words, { encoding: 'utf8', windowsHide: true });
  if (status !== 0) throw new Problem(`Windows did not change what starts at login: ${(error?.message ?? stderr).trim()}`);
}

const scriptOf = (data) => path.join(programsFolder(data), way().script.name);

function turnOn(data) {
  if (isTaken(data)) throw new Problem(`Another SideLink folder on this computer starts at login already, and only one can. Nothing was changed.\nTurn that one off there first. If it is gone, delete this entry: ${inWords(where())}`);
  writeWhole(scriptOf(data), way().script.text, 0o755);
  way().turnOn(realPlace(scriptOf(data)));
}

function turnOff(data) {
  if (isOn(data)) way().turnOff();
}

/**
 * For the end: nothing of it may stay, also not in the memory of the system. Returns
 * the folder of that entry when it is empty now. SideLink can have made it, but
 * nothing shows that, so it stays.
 */
function forget(data) {
  if (!isOn(data)) return null;
  way().forget(scriptOf(data));
  turnOff(data);
  const folder = path.dirname(where());
  return process.platform !== 'win32' && isA(FOLDER, folder) && namesIn(folder).length === 0 ? folder : null;
}

const isOn = (data) => way().leads(scriptOf(data));
const isTaken = (data) => way().exists() && !isOn(data);
const where = () => way().where();

/** The same as isOn, for who goes on without it. Null when nobody can tell. */
function isOnOrUnknown(data) {
  try { return isOn(data); } catch { return null; }
}

module.exports = { forget, isOn, isOnOrUnknown, isTaken, system, turnOff, turnOn, where };
