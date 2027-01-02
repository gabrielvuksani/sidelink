// Shows how far Apple lets SideLink get today. No account and no password: it
// makes a throwaway identity, and starts a sign-in without an address or with
// one nobody has. It prints what Apple says, and nothing of the identity.
//
//   npx tsx scripts/check-apple-signin.ts make <new folder>
//   npx tsx scripts/check-apple-signin.ts request <the same folder>
//   npx tsx scripts/check-apple-signin.ts identity <the same folder>
//
// "request" sends no address. Apple misses only that (-80002) when it takes the
// request itself. "identity" sends an address nobody has, the way SideLink does
// before it uses a new identity. Apple says so (-20970) when it takes the
// identity. It says the same to a request it does not take, so "request" is first.
//
// Each is one try at Apple. Leave minutes between two, and never put this in a
// loop or in the automatic checks: Apple stops answering those who ask often.
import fs from 'node:fs';
import path from 'node:path';

const [what, folder] = process.argv.slice(2);
const place = path.resolve(folder ?? '.');
/** Only "make" writes it, so SideLink's own data folder with a real identity never has it. */
const throwaway = path.join(place, 'throwaway-identity');

async function main(): Promise<void> {
  if (!folder || !['make', 'request', 'identity'].includes(what)) {
    throw new Error('Say "make <new folder>", then "request <the same folder>" or "identity <the same folder>".');
  }
  // SideLink keeps the identity in its data folder. The import has to come after this.
  process.env.SIDELINK_DATA_DIR = place;
  const { askAboutIdentity, startSignInWithoutAddress } = await import('../src/server/apple/apple-auth');
  const { makeMachineIdentity } = await import('../src/server/apple/machine-identity');

  if (what === 'make') {
    fs.mkdirSync(place, { mode: 0o700 });
    await makeMachineIdentity();
    fs.writeFileSync(throwaway, '');
    console.log('Apple made an identity.');
    return;
  }
  if (!fs.existsSync(throwaway)) throw new Error('There is no throwaway identity in this folder. Make one first.');
  if (what === 'request') {
    const { code, message } = await startSignInWithoutAddress();
    console.log(`Apple said: ${message} (${code}). ${code === -80002 ? 'It takes the way SideLink asks.' : 'It does not take the way SideLink asks.'}`);
    return;
  }
  await askAboutIdentity();
  console.log('Apple takes the identity.');
}

main().catch(async (error: Error) => {
  const { describeError } = await import('../src/server/utils/errors');
  console.error(describeError(error));
  process.exitCode = 1;
});
