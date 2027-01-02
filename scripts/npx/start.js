'use strict';

// Starts the SideLink that npx sidelink brought to this computer. This file is
// at the top of the download, in <data folder>/programs/<version>/. Both
// `npx sidelink` and the start at login come in here.

const fs = require('node:fs');
const path = require('node:path');

const programs = path.dirname(__dirname);
// Kept here so that nothing of SideLink is anywhere else, even after a crash.
const temporary = path.join(programs, 'tmp');
// Not with the folders above it: a removal can have taken them away at this moment.
if (!fs.existsSync(temporary)) fs.mkdirSync(temporary, { mode: 0o700 });

Object.assign(process.env, {
  SIDELINK_DATA_DIR: path.dirname(programs),
  SIDELINK_APP_VERSION: require('./package.json').version,
  SIDELINK_STARTED_BY: 'npx',
  // A removal takes this file away first. See src/server/utils/only-one.ts.
  SIDELINK_STARTED_FROM: __filename,
  TMPDIR: temporary,
  TEMP: temporary,
  TMP: temporary,
});
// The server looks for the page, the Python programs and the phone app from here.
process.chdir(__dirname);
require('./dist/server/index.js');
