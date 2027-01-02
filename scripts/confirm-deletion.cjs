// Only a person who types yes, or --force, deletes something. Nobody at the keyboard is not a yes.
const fs = require('node:fs');
const readline = require('node:readline');

/** One folder can be found under two names, where big and small letters are the same. */
function thatExist(targets) {
  const seen = new Set();
  return targets.filter((target) => {
    const found = fs.lstatSync(target, { throwIfNoEntry: false });
    if (!found) return false;
    const id = found.ino ? `${found.dev}:${found.ino}` : target;
    return !seen.has(id) && seen.add(id);
  });
}

/** Says what goes, asks, and gives back what may be deleted. Without a yes it ends here. */
async function confirmDeletion(tag, targets, note) {
  const found = thatExist(targets);
  if (found.length === 0) {
    console.log(`${tag} there is nothing to delete`);
    return [];
  }
  console.log('This deletes for good:');
  for (const target of found) console.log(`  ${target}`);
  console.log(note);
  if (process.argv.includes('--force')) return found;

  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error(`${tag} nobody is here to say yes, so nothing was deleted. Add --force to delete without a question.`);
    process.exit(1);
  }
  const lines = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise((resolve) => {
    lines.once('close', () => resolve(''));
    lines.question('Type yes to delete it: ', resolve);
  });
  lines.close();
  if (answer.trim().toLowerCase() === 'yes') return found;
  console.error(`${tag} nothing was deleted`);
  process.exit(1);
}

module.exports = { confirmDeletion };
