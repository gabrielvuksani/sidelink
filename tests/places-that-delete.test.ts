// Every place in SideLink that deletes something, moves it, writes over it or changes who may open it, and why it may.
// A new one fails here until it has its rule. The rules for the data folder are in npx/lib/folder.js and npx/lib/saved.js.
import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';

const ROOT = path.resolve(__dirname, '..');
const DOES = new RegExp([
  /\b(rm|rmSync|rmdir|rmdirSync|unlink|unlinkSync|rename|renameSync|chmod|chmodSync|truncate|truncateSync|symlink|symlinkSync)\(/,
  /\b(writeFile|writeFileSync|appendFile|appendFileSync|copyFile|copyFileSync|cp|cpSync|createWriteStream)\(/,
  /openSync\(.*(?:'(?:w|a|wx|r\+)'|O_CREAT)/,
  /(?<!function )\b(writeWhole|writePrivateFile|deletePassword|setPassword)\([^:]*\)/, /clearStorageData\(|clearCache\(/,
  /'(bootout|delete-generic-password)'|registry\('|'reg', \['delete'|cmdkey'|secret-tool'/,
].map(({ source }) => source).join('|'));

const OWN_TEMPORARY = 'a folder that it made itself for this one job, with a name nobody can guess';
const PLACES: Record<string, [count: number, why: string]> = {
  'npx/lib/folder.js': [13, 'its own marks, notes and lock, an empty folder, and the file that is written right now'],
  'npx/lib/install.js': [9, 'only in `programs` that SideLink made, when it is its turn'],
  'npx/lib/key.js': [5, 'the entry with the number that the key mark of this folder names'],
  'npx/lib/login.js': [11, 'the entry that leads to this folder, when it is its turn'],
  'npx/lib/running.js': [1, 'the request to stop, in the folder of the one that runs'],
  'npx/lib/saved.js': [7, 'what the list there names, when all of it is as SideLink writes it'],
  'npx/lib/turn.js': [3, 'its own ticket, and empty ones that nobody holds any more'],
  'npx/lib/unpack.js': [2, 'new files only, in the new folder of a version'],
  'npx/sidelink.js': [1, 'what the last start said, in `programs` that SideLink made'],
  // SideLink runs these two when somebody builds the iPhone app in it.
  'scripts/build-helper-artifact.cjs': [13, 'the iPhone app and its receipt in `tmp/helper` of the source folder, which come back when the new ones are not right, and what this build made'],
  'scripts/write-helper-provenance.cjs': [2, 'the receipt of the file that was built right now'],
  'src/desktop/reset.ts': [1, 'the login in the window'],
  'src/desktop/window-state.ts': [1, 'the size of the window, in the folder that Electron gives this app'],
  'src/server/apple/mac-library.ts': [2, 'the library of Apple. What does not fit under its name only gets another one'],
  'src/server/apple/machine-identity.ts': [2, 'its own identity, which is written whole or gets another name. The start has looked that it is its own'],
  'src/server/routes/helper.ts': [2, 'the upload of this request, in `unfinished` that SideLink made'],
  'src/server/routes/ipas.ts': [4, 'the upload of this request, in `unfinished` that SideLink made'],
  'src/server/services/helper-build-service.ts': [3, 'the folder that it made for this one build, and a copy of the iPhone app in `unfinished` that SideLink made'],
  'src/server/services/ipa-service.ts': [3, 'the app file that the database names'],
  'src/server/signing/leftovers.ts': [1, 'folders for signing that a cut-off job of this person left in the temporary folder'],
  'src/server/signing/parts.ts': [6, OWN_TEMPORARY],
  'src/server/signing/signing-keychain.ts': [4, OWN_TEMPORARY],
  'src/server/signing/ts-signer.ts': [4, OWN_TEMPORARY],
  'src/server/state/database.ts': [2, 'its own database, which only moves into `corrupt-backups` when it is damaged'],
  'src/server/utils/app-file.ts': [2, 'new files only, in a folder that its caller has just made'],
  'src/server/utils/fetch.ts': [2, 'the download that it is making, in `unfinished` that SideLink made'],
  'src/server/utils/keychain.ts': [3, 'new entries with a new number, and the entries that the key mark of this folder names as old'],
  'src/server/utils/only-one.ts': [1, 'the note about the one that runs, with the lock in hand'],
  'src/server/utils/multipart-storage.ts': [3, 'the upload of this request, in `unfinished` that SideLink made'],
  'src/server/utils/paths.ts': [2, 'who may open a folder or a file of SideLink, and a file of its own that is written whole. The start has looked that they are its own'],
  'src/server/utils/plist.ts': [1, OWN_TEMPORARY],
};

it('is every place that deletes, moves, writes over something or changes who may open it', () => {
  const files = ['npx', 'src/server', 'src/desktop', 'src/shared'].flatMap((folder) => (fs.readdirSync(path.join(ROOT, folder), { recursive: true }) as string[]).map((name) => path.posix.join(folder, name.replaceAll(path.sep, '/'))));
  const found: Record<string, number> = {};
  for (const file of [...files, 'scripts/npx/start.js', 'scripts/build-helper-artifact.cjs', 'scripts/write-helper-provenance.cjs', 'scripts/reset.cjs', 'scripts/db-bootstrap-admin.ts', 'scripts/renew-installed-app.ts']) {
    if (!/(?<!\.d)\.(c?js|ts)$/.test(file)) continue;
    const lines = fs.readFileSync(path.join(ROOT, file), 'utf8').split('\n').filter((line) => DOES.test(line.replace(/^\s*(\/\/|\/?\*).*/, '')));
    if (lines.length > 0) found[file] = lines.length;
  }
  expect(found).toEqual(Object.fromEntries(Object.entries(PLACES).map(([file, [count]]) => [file, count])));
});
