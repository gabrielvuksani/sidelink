const path = require('node:path');
const asar = require('@electron/asar');

// The names in here always have "/". The archive tool gives and wants "\" on Windows,
// and does not find a file under any other name.
function listPackedNames(asarPath) {
  return asar.listPackage(asarPath).map((entry) => entry.replace(/\\/g, '/').replace(/^\/+/, ''));
}

function statPackedFile(asarPath, name) {
  return asar.statFile(asarPath, path.normalize(name));
}

function readPackedFile(asarPath, name) {
  return asar.extractFile(asarPath, path.normalize(name));
}

module.exports = { listPackedNames, readPackedFile, statPackedFile };
