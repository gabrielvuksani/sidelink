'use strict';

const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');

/** A message for the person. Everything else that goes wrong is a mistake in SideLink. */
class Problem extends Error {}

/** Whether the last line is progress that can still move on. */
let isLineOpen = false;

/** Call before writing in another way than with `say`. */
function endLine() {
  if (isLineOpen) console.log();
  isLineOpen = false;
}

/** For a command or a path: no line ends at one of its spaces. */
const inOnePiece = (text) => text.replaceAll(' ', '\0');

/** A path the way people write it. Only for `say`. */
function inWords(file) {
  const home = os.homedir();
  return inOnePiece(process.platform !== 'win32' && file.startsWith(home + path.sep) ? `~${file.slice(home.length)}` : file);
}

/**
 * Breaks long lines between words. A terminal breaks them anywhere, also in the
 * middle of a command that somebody wants to copy.
 */
function wrap(text) {
  const width = process.stdout.columns || Infinity;
  return text
    .replace(/npx sidelink( (login (on|off)|stop|password|help|remove( --with-data)?))?/g, inOnePiece)
    .split('\n')
    .map((line) => {
      if (line.length <= width) return line;
      const [indent] = line.match(/^ */);
      const room = width - indent.length;
      // A word that is too long alone stays in one piece.
      return line.trimStart().replace(new RegExp(`(\\S{${room},}|\\S.{0,${room - 1}})(?: +|$)`, 'g'), `${indent}$1\n`).trimEnd();
    })
    .join('\n')
    .replaceAll('\0', ' ');
}

function say(text = '') {
  endLine();
  console.log(wrap(text));
}

const canAsk = () => Boolean(process.stdin.isTTY && process.stdout.isTTY);

/** The answer is no unless the person types y or yes. */
async function askYesNo(question) {
  return /^y(es)?$/i.test(await askText(`${question} (y/N) `));
}

function askText(question) {
  const terminal = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    let answer = '';
    terminal.once('SIGINT', () => {
      say();
      process.exit(130);
    });
    terminal.once('close', () => resolve(answer.trim()));
    terminal.question(question, (typed) => {
      answer = typed;
      terminal.close();
    });
  });
}

const megabytes = (bytes) => Math.round(bytes / 1_000_000);

/**
 * One line that moves on, in twenty steps, because a screen reader reads each
 * one aloud. Without a terminal it is a new line for every quarter.
 */
function showProgress(label, total) {
  const isLive = process.stdout.isTTY;
  let last = null;
  return (done) => {
    const step = Math.floor((done / total) * (isLive ? 20 : 4));
    if (step !== last) {
      const amount = `${megabytes(done)} of ${megabytes(total)} MB`;
      const line = `${label}  ${amount}`;
      // A line that does not fit would leave a part of itself behind every time.
      const fits = !isLive || line.length < (process.stdout.columns || Infinity);
      if (!fits && last === null) say(label);
      process.stdout.write(isLive ? `\r${fits ? line : amount}\x1b[K` : `${line}\n`);
    }
    last = step;
    isLineOpen = Boolean(isLive);
    if (done === total) endLine();
  };
}

module.exports = { Problem, askText, askYesNo, canAsk, endLine, inOnePiece, inWords, megabytes, say, showProgress, wrap };
