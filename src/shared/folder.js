// The server and the desktop app use this one of `npx sidelink`, and scripts/build.cjs
// puts a copy in its place: dist has nothing of npx/ in it.
module.exports = require('../../npx/lib/folder.js');
