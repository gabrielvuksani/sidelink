'use strict';

// Holds the lock of a data folder for lib/turn.js until that is done with it, or only
// looks whether somebody has it. It is the lock of src/server/utils/only-one.ts, so
// nothing can start on the folder meanwhile, and nothing that runs there can lose
// its files. Only SQLite can take it, so this is a program of its own.

const path = require('node:path');
const { clearNotes, isBusy, isHeld, letGo, takeLock, takenLock } = require('./folder');
const { readAppFiles } = require('./saved');

const [data, waitMs, program] = process.argv.slice(2);
const Sqlite = program ? require(path.join(program, 'node_modules', 'better-sqlite3')) : require('node:sqlite').DatabaseSync;
const last = performance.now() + Number(waitMs);
const sayLast = (answer) => process.send(answer, () => process.exit());

function take() {
  const taken = takenLock(data);
  if (taken) {
    sayLast({ reason: `${path.basename(taken)} there is not from SideLink` });
    return;
  }
  let lock;
  try {
    lock = takeLock(Sqlite, data, 0);
  } catch (error) {
    if (performance.now() < last) setTimeout(take, 100);
    // A drive without locks is not the same as a lock that somebody has.
    else sayLast(isBusy(error) ? 'busy' : { reason: error.message });
    return;
  }
  clearNotes(data);
  process.on('message', (word) => {
    if (word === 'say the app files') {
      process.send({ files: readAppFiles(Sqlite, data) });
      return;
    }
    letGo(lock, data, word === 'take the file');
    process.exit();
  });
  process.once('disconnect', () => process.exit());
  process.send('holds');
}

if (waitMs === 'look') sayLast(isHeld(Sqlite, data) ? 'busy' : 'free');
else take();
