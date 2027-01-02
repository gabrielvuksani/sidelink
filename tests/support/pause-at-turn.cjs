// Loaded before a command of `npx sidelink`. Right before it takes its turn it says so with a
// file, and waits for another file. So a test can change something between look and turn.
const fs = require('node:fs');
const path = require('node:path');

const folder = process.env.SIDELINK_TEST_PAUSE;
const { openSync } = fs;
fs.openSync = (file, flags, ...rest) => {
  if (typeof flags === 'number' && flags & fs.constants.O_CREAT && /window-\d+-/.test(String(file)) && !fs.existsSync(path.join(folder, 'waits'))) {
    fs.writeFileSync(path.join(folder, 'waits'), '');
    while (!fs.existsSync(path.join(folder, 'goes on'))) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  return openSync(file, flags, ...rest);
};
