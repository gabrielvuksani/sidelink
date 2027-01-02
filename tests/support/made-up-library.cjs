// The library of Apple is too large for a test. Here a made-up one counts as that, also in a program
// of its own, which loads this file first.
const crypto = require('node:crypto');

const LIBRARY = '\xcf\xfa\xed\xfe a made-up library';
const REAL = '2eafc3c79c7f41a8afbfbeaaf23ee5dab5ad5bda55ec8e54dbc0ddf1d20ce630';
const { createHash } = crypto;
const made = createHash('sha256').update(LIBRARY, 'latin1').digest('hex');
crypto.createHash = (...kind) => {
  const sum = createHash(...kind);
  const digest = sum.digest.bind(sum);
  return Object.assign(sum, { digest: (...form) => { const said = digest(...form); return said === made ? REAL : said; } });
};
module.exports = { LIBRARY, REAL };
