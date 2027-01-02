// What is not SideLink's stays as it is, whatever somebody does with SideLink: the same
// name, the same content, the same rights, and nothing new beside it.
//
// The decoys come from SideLink's own list of what it deletes (npx/lib/saved.js), so a
// new line in there brings its decoys by itself.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import BetterSqlite3 from 'better-sqlite3';
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { resetData, resetWindow } from '../src/desktop/reset';
import { readMachineIdentity } from '../src/server/apple/machine-identity';
import { createAppContextAsync } from '../src/server/context';
import { recoverDashboardFile } from '../src/server/recover-dashboard';
import { readLockedValues } from '../src/server/state/locked-values';
import { holdDataFolder } from '../src/server/utils/only-one';
import { Database } from '../src/server/state/database';
import { canLink } from './support/can-link';
import { firstTables, openOnce, saveCrashed } from './support/saved-data';

const { makeStarter } = require('../scripts/npx/pack-starter.cjs');
const { databaseAt, isMade, isOurs, markFolder, usualDataFolder } = require('../npx/lib/folder.js');
const { NODE } = require('../npx/lib/install.js');
const login = require('../npx/lib/login.js');
const { remove } = require('../npx/lib/remove.js');
const { stop } = require('../npx/lib/running.js');
const { BROUGHT, DATA, LAST, checkDeletion, deleteData, formOf, hasSaved, isHalfDeleted, readAppFiles } = require('../npx/lib/saved.js');

const isWindows = process.platform === 'win32';
const VERSION: string = require('../package.json').version;
const SCRIPTS = path.resolve(__dirname, '../scripts');
const LETTER = 'a letter to my grandmother';

/** One example of each {word} in the list. A new one needs its example here, and without it no test runs. */
const EXAMPLES: Record<string, string> = {
  hex: '0a'.repeat(16), uuid: '01234567-89ab-4cde-8f01-23456789abcd', number: '946684800000', time: '2026-12-31T10-00-00-000Z', phone: '0b'.repeat(20), version: '0.0.1',
};
const fill = (name: string) => name.replace(/\{(\w+)\}/g, (_, word: string) => {
  if (!EXAMPLES[word]) throw new Error(`There is no example of {${word}} yet`);
  return EXAMPLES[word];
});
const { LIBRARY, REAL } = require('./support/made-up-library.cjs');
const plist = (key: string) => `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n\t<key>${key}</key>\n\t<string>a made-up one</string>\n</dict>\n</plist>\n`;
const MARK = 'SideLink made this folder.\n';
/** What SideLink really writes there: the first line that fits the name. A new name needs its line here, and without it no test runs. */
const CONTENTS: [RegExp, string][] = [
  [/^running\.json/, JSON.stringify({ id: EXAMPLES.uuid, lock: '1:1', url: 'http://localhost:1', version: '0.9.0', startedBy: 'npx' })],
  [/^running\.stop/, `stop SideLink ${EXAMPLES.uuid}`],
  [/^\.master-key\.fp/, `${'ab'.repeat(32)} ${EXAMPLES.uuid}`],
  [/^apple-identity\.json/, JSON.stringify({ host: 'AAAA', identity: 'AAAA', routing: '1', client: {}, madeAt: '2026-12-31', takenAt: null }, null, 2)],
  [/^apple-library/, LIBRARY],
  [/^sidelink\.sqlite.*-(wal|shm|journal)$/, 'what SQLite keeps beside a database'],
  [/^sidelink\.sqlite/, 'SQLite format 3\0 and then CREATE TABLE apple_accounts ('],
  [/^remote_.*\.plist$/, plist('private_key')],
  [/\.plist$/, plist('HostID')],
  [/^running\.lock/, ''],
  [/^made-by-sidelink\.txt$/, MARK],
  [/^window-state\.json$/, JSON.stringify({ x: 1, y: 1, width: 900, height: 700, isMaximized: false }, null, 2)],
];
/** In a folder that SideLink made, the name is enough. */
const OWN_FOLDERS = ['programs', path.join('uploads', 'unfinished')];
function contentOf(inside: string, name: string): string {
  const content = CONTENTS.find(([form]) => form.test(name))?.[1] ?? (OWN_FOLDERS.includes(inside) ? 'whatever npx brought' : undefined);
  if (content === undefined) throw new Error(`What SideLink writes into ${name} is not here yet`);
  return content;
}
interface Name { inside: string; name: string; isFolder: boolean; isTop: boolean; inOwnFolder: boolean; isNewEachTime: boolean; content: string }
const NAMES: Name[] = [...DATA, ...LAST, ...BROUGHT].flatMap(([inside, names, , kind]: [string, string[], unknown, string?]) => names.map((form) => [form, fill(form)] as const).map(([form, name]) => ({
  inside, name,
  isFolder: kind === 'isDirectory',
  isTop: inside === '',
  inOwnFolder: OWN_FOLDERS.includes(inside),
  isNewEachTime: /\{(uuid|number)\}/.test(form),
  // What would make it SideLink's in the right place.
  content: contentOf(inside, name),
})));
const OWN_FORMS = [...DATA, ...LAST, ...BROUGHT, [path.join('uploads'), ['unfinished']], ['', ['uploads', 'programs', 'corrupt-backups']]]
  .map(([inside, names]: [string, string[]]) => [inside, formOf([...names, 'made-by-sidelink.txt'])] as const);

let root: string;
let template: string;
const addApp = (ctx: Awaited<ReturnType<typeof createAppContextAsync>>) => ctx.db.prepare(`INSERT INTO ipas (id, filename, original_name, file_path, file_size, bundle_id, bundle_name, bundle_version, bundle_short_version, min_os_version, uploaded_at)
  VALUES ('app', 'known.ipa', 'app.ipa', '/old/known.ipa', 6, 'test.app', 'Test', '1', '1', '17', '2026-09-22')`).run();
let data: string;
beforeAll(async () => {
  // What a real SideLink leaves when it has run once.
  template = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-template-'));
  vi.stubEnv('SIDELINK_DISABLE_KEYCHAIN', '1');
  const ctx = await createAppContextAsync({ dataDir: template, allowPhysicalDeviceIO: false });
  await ctx.auth.setupAdmin('owner', 'Old owner password!');
  addApp(ctx);
  ctx.shutdown();
  return () => fs.rmSync(template, { recursive: true, force: true });
});
/** The same after a crash: the database itself, and `-wal` beside it with all that is in it. */
let pieces: Map<string, Buffer>;
beforeAll(async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-crash-'));
  const ctx = await createAppContextAsync({ dataDir: folder, allowPhysicalDeviceIO: false });
  await ctx.auth.setupAdmin('owner', 'Old owner password!');
  addApp(ctx);
  pieces = new Map(['', '-wal'].map((side) => [side, fs.readFileSync(path.join(folder, `sidelink.sqlite${side}`))]));
  ctx.shutdown();
  fs.rmSync(folder, { recursive: true, force: true });
  expect([pieces.get('')!, pieces.get('-wal')!].map((content) => content.includes('CREATE TABLE apple_accounts ('))).toEqual([false, true]);
});
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink decoys ')));
  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  for (const name of ['HOME', 'USERPROFILE']) vi.stubEnv(name, home);
  vi.stubEnv('APPDATA', path.join(home, 'AppData', 'Roaming'));
  vi.stubEnv('XDG_CONFIG_HOME', path.join(home, '.config'));
  vi.stubEnv('SIDELINK_DISABLE_KEYCHAIN', '1');
  vi.stubEnv('SIDELINK_ADMIN_PASSWORD', 'Old owner password!');
  for (const name of ['SIDELINK_UPLOAD_DIR', 'UPLOAD_DIR', 'DATA_DIR']) vi.stubEnv(name, undefined);
  for (const name of ['log', 'warn', 'error'] as const) vi.spyOn(console, name).mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
  // Many of these wait for programs without a pause. Vitest gives up on a file that says nothing for a minute.
  await new Promise(setImmediate);
});

const at = (...names: string[]) => path.join(data, ...names);
function put(file: string, content = LETTER) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (!fs.existsSync(file)) fs.writeFileSync(file, content, { mode: 0o644, encoding: 'latin1' });
}
/** Everything in a folder, and the folder itself: what it is, who may open it, and what is in it or where it leads. */
function everything(folder: string, name = '.'): Map<string, string> {
  const place = path.join(folder, name);
  const stat = fs.lstatSync(place);
  const inIt = stat.isSymbolicLink() ? fs.readlinkSync(place) : stat.isFile() ? crypto.createHash('sha256').update(fs.readFileSync(place)).digest('hex') : 'a folder';
  const all = new Map([[name, `${stat.mode.toString(8)} ${inIt}`]]);
  if (stat.isDirectory()) for (const entry of fs.readdirSync(place)) for (const [inner, what] of everything(folder, path.join(name, entry))) all.set(inner, what);
  return all;
}

/** A data folder that SideLink uses, with the version that npx brought. */
function makeOwn() {
  for (const [name] of everything(template)) {
    const from = path.join(template, name);
    if (fs.statSync(from).isDirectory()) fs.mkdirSync(at(name), { recursive: true, mode: 0o700 });
    else fs.copyFileSync(from, at(name));
  }
  // A normal stop takes this one away. It is there while SideLink runs, and after a crash.
  markFolder(at('uploads', 'unfinished'));
}
function bringProgram(version = VERSION) {
  markFolder(at('programs'));
  fs.mkdirSync(at('programs', version));
  // Runs for a moment, like a SideLink that is stopped again at once.
  fs.writeFileSync(at('programs', version, 'start.js'), "process.send({ page: 'http://localhost:1' }, () => setTimeout(() => process.exit(0), 300));");
  if (isWindows) fs.linkSync(process.execPath, at('programs', version, NODE));
  else fs.writeFileSync(at('programs', version, NODE), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(at('programs', 'current'), `${version}\n`);
}

/** What is not SideLink's although it has the name, and a little of the content. */
const KINDS = {
  empty: () => '',
  'a part of it': (content: string) => content.slice(0, content.length / 2),
  'something else with the right beginning': (content: string) => content.slice(0, content.length / 2) + LETTER,
};

/** Each makes what somebody else has under SideLink's names, in a folder that SideLink uses. */
const DECOYS: Record<string, () => void> = {
  'the same name with other content': () => {
    for (const { inside, name, isTop, inOwnFolder } of NAMES) if (!isTop && !inOwnFolder) put(at(inside, name));
    // One name that SideLink could have given, and one that its database knows with another size.
    for (const name of [EXAMPLES.hex!, 'known.ipa', `import-${EXAMPLES.uuid}.ipa`]) put(at('uploads', name));
  },
  ...Object.fromEntries((['empty', 'a part of it', 'something else with the right beginning'] as const).map((kind) => [`the same name, ${kind}`, () => {
    for (const { inside, name, isTop, inOwnFolder, content } of NAMES) if (!isTop && !inOwnFolder && !/-(wal|shm|journal)$/.test(name)) put(at(inside, name), KINDS[kind](content));
  }])),
  'the same name with other content where SideLink writes': () => {
    // Beside its own database, SQLite gives the first of these names, and SideLink the others.
    for (const { name, isTop } of NAMES) if (isTop && !/^sidelink\.sqlite(-\w+)?$|\.(damaged|refused)-\d+$/.test(name)) { fs.rmSync(at(name), { force: true }); put(at(name)); }
  },
  'a folder of somebody else for programs': () => {
    fs.rmSync(at('programs'), { recursive: true });
    for (const { inside, name, isFolder } of NAMES) if (inside === 'programs') put(at(inside, name, ...(isFolder ? ['mine.txt'] : [])));
  },
  'a folder of somebody else for unfinished uploads': () => {
    fs.rmSync(at('uploads', 'unfinished'), { recursive: true });
    for (const { inside, name } of NAMES) if (inside.endsWith('unfinished')) put(at(inside, name));
  },
  'a folder instead of a file, and the other way round': () => {
    for (const { inside, name, isFolder, isTop } of NAMES) if (!isTop && !fs.existsSync(at(inside, name))) put(at(inside, name, ...(isFolder ? [] : ['mine.txt'])));
  },
  'a folder instead of a file where SideLink writes': () => {
    for (const { name, isTop } of NAMES) if (isTop && !fs.existsSync(at(name))) put(at(name, 'mine.txt'));
  },
  'in another folder': () => {
    for (const { inside, name, isFolder, isTop, content } of NAMES) {
      put(at('mine', inside, name, ...(isFolder ? ['mine.txt'] : [])), content);
      if (!isTop) put(at(name, ...(isFolder ? ['mine.txt'] : [])), content);
    }
  },
  'one letter off': () => {
    for (const { inside, name, isFolder, content } of NAMES) for (const near of [`${name}x`, `x${name}`, `${name}.old`, name.slice(0, -1)]) if (!isOwnName(path.join(inside, near))) put(at(inside, near, ...(isFolder ? ['mine.txt'] : [])), content);
  },
  ...(!canLink ? {} : {
    'a link': () => {
      for (const { inside, name, isFolder, isTop, content } of NAMES) {
        const real = path.join(root, 'elsewhere', inside, name);
        put(path.join(real, ...(isFolder ? ['mine.txt'] : [])), content);
        if (isTop || fs.existsSync(at(inside, name))) continue;
        fs.mkdirSync(at(inside), { recursive: true });
        fs.symlinkSync(real, at(inside, name));
      }
    },
  }),
};

/** Without the keys and the start at login of this computer. */
function run(words: string[], cwd = root) {
  const home = process.env.HOME!;
  if (!home.startsWith(root) || process.env.SIDELINK_DISABLE_KEYCHAIN !== '1') throw new Error('Not in a home of its own');
  const { status, stdout, stderr } = spawnSync(process.execPath, [...['no-system', 'made-up-library'].flatMap((name) => ['--require', path.resolve(__dirname, `support/${name}.cjs`)]), ...words], { cwd, encoding: 'utf8', timeout: 60_000 });
  return { status, said: stdout + stderr };
}
function npx(...words: string[]) {
  const starter = path.join(root, 'starter');
  if (!fs.existsSync(starter)) makeStarter(starter, {});
  return run([path.join(starter, 'sidelink.js'), ...words]);
}
const npm = { version: VERSION, startedBy: 'web' } as const;
/** Everything that somebody can do with a data folder. What says no is as good as what works: here only the decoys count. */
const COMMANDS: Record<string, () => unknown> = {
  'npx sidelink': () => npx('--no-open'),
  'npx sidelink with an older version beside it': () => {
    if (isMade(at('programs'))) {
      bringProgram('0.0.2');
      fs.writeFileSync(at('programs', 'current'), `${VERSION}\n`);
    }
    return npx('--no-open');
  },
  'npx sidelink login on, then off': () => [npx('login', 'on'), npx('login'), npx('login', 'off')],
  'npx sidelink stop': () => npx('stop'),
  'npx sidelink password': () => npx('password'),
  'npx sidelink remove': () => npx('remove'),
  'npx sidelink remove --with-data': () => npx('remove', '--with-data'),
  'the start of the server': async () => (await createAppContextAsync({ dataDir: data, allowPhysicalDeviceIO: false, starter: npm })).shutdown(),
  'npm run db:bootstrap': () => run(['--import', 'tsx', path.join(SCRIPTS, 'db-bootstrap-admin.ts')], path.resolve(__dirname, '..')),
  'npm run auth:recover': () => recoverDashboardFile(at('sidelink.sqlite'), 'owner', 'New owner passphrase!'),
  'a reset in the desktop app': async () => {
    const hold = holdDataFolder(data, { ...npm, startedBy: 'desktop' });
    try {
      await resetData(data);
      await resetWindow({ clearStorageData: async () => {} } as never);
    } finally {
      hold.release();
    }
  },
  'npm run reset': () => run([path.join(SCRIPTS, 'reset.cjs'), '--force'], path.resolve(data, '..', '..')),
  'npm run reset:fresh': () => run([path.join(SCRIPTS, 'reset.cjs'), '--force', '--fresh'], path.resolve(data, '..', '..')),
};
const isOwnName = (name: string) => OWN_FORMS.some(([inside, form]) => path.dirname(name) === (inside || '.') && form.test(path.basename(name)));
/** What belongs to a whole that npx brought or brings. */
const isInProgram = (name: string) => /^programs[\\/](\d+\.\d+\.\d+|tmp)([\\/]|$)/.test(name) && isMade(at('programs'));

describe.each(Object.keys(DECOYS))('in a folder of SideLink, %s', (kind) => {
  it.each(Object.keys(COMMANDS))('stays as it is after: %s', async (command) => {
    // Both reset scripts find it here too.
    data = path.join(root, 'source', 'tmp', 'desktop');
    vi.stubEnv('SIDELINK_DATA_DIR', data);
    makeOwn();
    bringProgram();
    const before = everything(data);
    DECOYS[kind]!();
    const decoys = new Map([...everything(data)].filter(([name, what]) => before.get(name) !== what));
    const elsewhere = fs.existsSync(path.join(root, 'elsewhere')) ? everything(path.join(root, 'elsewhere')) : null;
    expect(decoys.size).toBeGreaterThan(3);
    await Promise.resolve().then(COMMANDS[command]).catch(() => {});
    const after = everything(data);
    // The rights of SideLink's own folders are its own.
    for (const name of ['.', 'uploads', 'corrupt-backups', 'programs']) decoys.delete(name);
    expect([...decoys].filter(([name, what]) => after.get(name) !== what).map(([name, what]) => [name, what, after.get(name)])).toEqual([]);
    expect([...after.keys()].filter((name) => name !== '.' && !before.has(name) && !decoys.has(name) && !isOwnName(name) && !isInProgram(name))).toEqual([]);
    if (elsewhere) expect(everything(path.join(root, 'elsewhere'))).toEqual(elsewhere);
  });
});

describe.each([['the usual place', () => usualDataFolder()], ['another place', () => path.join(root, 'source', 'tmp', 'desktop')]])('the folder of another program called sidelink, in %s,', (_, place) => {
  it.each(Object.keys(COMMANDS).filter((name) => !name.includes('older version')))('stays as it is after: %s', async (command) => {
    data = place();
    vi.stubEnv('SIDELINK_DATA_DIR', data);
    // Nobody has written into it, as in a lock of SideLink.
    if (data !== usualDataFolder()) for (const name of ['running.lock', 'running.lock-journal']) put(at(name), '');
    for (const { inside, name, isFolder } of NAMES) put(at(inside, name, ...(isFolder ? ['mine.txt'] : [])));
    for (const name of ['Preferences', 'Local State', 'Cache/mine.txt', 'Network/mine.txt', 'window-state.json', 'uploads/family.jpg']) put(at(name));
    fs.chmodSync(data, 0o755);
    fs.mkdirSync(path.join(root, 'source'), { recursive: true });
    const before = everything(root);
    await Promise.resolve().then(COMMANDS[command]).catch(() => {});
    fs.rmSync(path.join(root, 'starter'), { recursive: true, force: true });
    expect([...everything(root)].filter(([name, what]) => before.get(name) !== what)).toEqual([]);
    expect([...before.keys()].filter((name) => !fs.existsSync(path.join(root, name)))).toEqual([]);
  });
});

it.each(['npx sidelink remove --with-data', 'a reset in the desktop app', 'npm run reset', 'npm run reset:fresh'])('everything of SideLink goes after: %s', async (command) => {
  data = path.join(root, 'source', 'tmp', 'desktop');
  vi.stubEnv('SIDELINK_DATA_DIR', data);
  makeOwn();
  bringProgram();
  for (const { inside, name, isFolder, isTop, content } of NAMES) {
    // What SQLite has beside an open database, and what goes in another way.
    if (isTop && (name.startsWith('sidelink.sqlite') || LAST.flatMap(([, names]: [string, string[]]) => names).includes(name))) continue;
    put(at(inside, name, ...(isFolder ? ['any.txt'] : [])), content);
  }
  fs.writeFileSync(at('uploads', 'known.ipa'), 'an app');
  await COMMANDS[command]!();
  const left = fs.existsSync(data) ? fs.readdirSync(data).filter((name) => name !== 'running.lock') : [];
  // What npx brought goes only with npx. And the app goes on in the same folder, so there is the number of its next key.
  expect(left).toEqual(command.startsWith('npx') ? [] : command.startsWith('a reset') ? ['.master-key.fp', 'programs'] : ['programs']);
  if (command.startsWith('a reset')) expect(fs.readFileSync(at('.master-key.fp'), 'utf8')).toMatch(/^new [\da-f-]{36}$/);
});

// The same for one name after the other, also where SideLink keeps its own file under that name.
//
// These are meant to be different. Somebody who is no stranger leaves them, so SideLink may write over them
// and delete them. Still they show nothing: neither that a folder is SideLink's, nor that somebody said yes.
const LEFT_BY: [form: RegExp, kinds: string[], who: string][] = [
  [/^running\.lock(-journal)?$/, ['empty'], 'SideLink, which never writes anything into its lock'],
  [/^sidelink\.sqlite$/, ['empty'], 'a first start that was cut off, also of 0.8.6: SQLite begins with an empty file'],
  [/^\.master-key\.fp$/, ['empty', 'a part of it'], 'version 0.8.6 on a full disk, because it wrote the mark without a second file'],
  // Only plain files. SQLite never makes a link there.
  [/^sidelink\.sqlite-(wal|shm|journal)$/, ['empty', 'a part of it', 'something else with the right beginning'], 'SQLite, which takes whatever lies beside an open database for its own'],
  [/^sidelink\.sqlite$/, ['a link'], 'a person who keeps the database on another disk'],
  // Here the name is enough: what is in there was damaged, so it can show nothing, and nobody else gives a file this name.
  [/^apple-.*\.(damaged|refused)-\d+$/, ['empty', 'a part of it', 'something else with the right beginning'], 'SideLink, which gave it this name when it put it aside'],
];
/** A plain file under these never stops a start. Whoever needs the name gives what does not fit another one. */
const PUT_ASIDE = /^apple-(identity\.json|library-itunes-[\d.]+)$/;
describe.each([
  ...NAMES.filter(({ isTop }) => isTop),
  // What shows that a folder is SideLink's.
  ...['programs', path.join('uploads', 'unfinished')].map((inside) => ({ inside, name: 'made-by-sidelink.txt', isNewEachTime: false, content: MARK })),
  { inside: '', name: 'window-state.json', isNewEachTime: false, content: contentOf('', 'window-state.json') },
])('$inside $name of somebody else', ({ inside, name, isNewEachTime, content }) => {
  const isLeft = (kind: string) => LEFT_BY.some(([form, kinds]) => form.test(name) && kinds.includes(kind));
  const place = () => at(inside, name);
  const real = () => path.join(root, 'elsewhere', name);
  const MAKE: Record<string, () => void> = {
    ...Object.fromEntries(Object.entries(KINDS).map(([kind, make]) => [kind, () => put(place(), make(content))])),
    'a folder': () => put(path.join(place(), 'mine.txt')),
    'a link': () => {
      put(real(), content);
      fs.mkdirSync(path.dirname(place()), { recursive: true });
      fs.symlinkSync(real(), place());
    },
  };
  const kinds = Object.keys(MAKE).filter((kind) => (kind === 'a link' ? canLink : content || ['empty', 'a folder'].includes(kind)));
  const seen = () => JSON.stringify([...everything(root)].map(([file, what]) => [PUT_ASIDE.test(name) ? file.replace(/\.damaged-\d+$/, '') : file, what])
    .filter(([file]) => file === path.relative(root, place()) || file!.startsWith('elsewhere')));
  // The first two start programs, so they are only for the names that they are about.
  const ACTS = ([
    ['stop', async () => (await stop(data, { id: EXAMPLES.uuid }))?.end?.(false), /^running\./],
    ['remove', () => remove({ withData: false }), /^(running\.|made-by)/],
    ['start', COMMANDS['the start of the server']!],
    ['reset', COMMANDS['a reset in the desktop app']!],
    ['remove with data', () => remove({ withData: true })],
  ] as [string, () => unknown, RegExp?][]).filter(([, , names]) => names?.test(name) ?? true);
  beforeEach(() => {
    data = path.join(root, 'source', 'tmp', 'desktop');
    vi.stubEnv('SIDELINK_DATA_DIR', data);
    vi.spyOn(login.system, 'run').mockReturnValue({ status: 1, stdout: '', stderr: '' });
  });

  it.each(kinds)('shows nothing when it is all that is there: %s', async (kind) => {
    data = usualDataFolder();
    vi.stubEnv('SIDELINK_DATA_DIR', data);
    MAKE[kind]!();
    const before = seen();
    if (!(isLeft(kind) && kind === 'a link')) expect([isOurs(data), isHalfDeleted(data)]).toEqual([false, false]);
    for (const [act, go] of ACTS.filter(([one]) => one.startsWith('remove'))) {
      await Promise.resolve().then(go).catch(() => {});
      expect([act, seen()]).toEqual([act, before]);
    }
  });

  it.each(kinds)('stays as it is where SideLink has its own: %s', async (kind) => {
    makeOwn();
    bringProgram();
    fs.rmSync(place(), { recursive: true, force: true });
    MAKE[kind]!();
    const before = seen();
    for (const [act, go] of ACTS) {
      // A start has given it the other name, and with that one it goes with the data.
      const wasPutAside = PUT_ASIDE.test(name) && !fs.existsSync(place());
      const problem = await Promise.resolve().then(go).then(() => null, (error) => error);
      if (!isLeft(kind) && !wasPutAside) expect([act, seen()]).toEqual([act, before]);
      // What is only left over stands in nobody's way, and neither does a name that SideLink never needs again.
      if (act === 'start' && (isLeft(kind) || PUT_ASIDE.test(name) || isNewEachTime) && Object.hasOwn(KINDS, kind)) expect(problem).toBeNull();
    }
  });
});

// SQLite keeps what is new beside the database, and the database itself can look like an empty one.
describe('the name of the database', () => {
  const file = () => at('sidelink.sqlite');
  const outside = () => path.join(root, 'elsewhere', 'mine.sqlite');
  const DIARY = ['CREATE TABLE diary (notes TEXT)', "INSERT INTO diary VALUES ('dear diary')"];
  const seen = () => JSON.stringify([...everything(root)].filter(([name]) => name.includes('.sqlite')));
  beforeEach(() => {
    data = path.join(root, 'source', 'tmp', 'desktop');
    vi.stubEnv('SIDELINK_DATA_DIR', data);
    vi.spyOn(login.system, 'run').mockReturnValue({ status: 1, stdout: '', stderr: '' });
    fs.mkdirSync(path.dirname(outside()), { recursive: true });
    fs.mkdirSync(data, { recursive: true });
    bringProgram();
  });

  const OTHERS: [what: string, make: () => void, isLink?: boolean][] = [
    ['another program, and its tables are still beside it', () => saveCrashed(file(), DIARY)],
    ['another program with a table that has the name of one of SideLink', () => saveCrashed(file(), ['CREATE TABLE settings (name TEXT)'])],
    ['another program, and its one table is in it', () => { saveCrashed(file(), DIARY); openOnce(file()); }],
    ['another program that has a table like one of SideLink, word for word, and one more', () => { saveCrashed(file(), [firstTables()[0]!, ...DIARY]); openOnce(file()); }],
    ['another program that locks what is in it', () => {
      saveCrashed(file(), DIARY);
      openOnce(file());
      fs.writeFileSync(file(), fs.readFileSync(file(), 'latin1').replaceAll('CREATE TABLE diary', '????????????????'.padEnd(18, '?')), 'latin1');
    }],
    ['another program that has many tables', () => { saveCrashed(file(), Array.from({ length: 80 }, (_, n) => `CREATE TABLE diary_of_${n} (notes TEXT, more TEXT, and_more TEXT)`)); openOnce(file()); }],
    ['another program that was cut off while it changed it', () => saveCrashed(file(), DIARY, '-journal')],
    ['a person who made a link to an empty file', () => { put(outside(), ''); fs.symlinkSync(outside(), file()); }, true],
    ['a person who made a link that leads nowhere', () => fs.symlinkSync(outside(), file()), true],
    ['a person who made a link that leads nowhere, beside what SideLink saved last', () => {
      fs.symlinkSync(outside(), file());
      fs.writeFileSync(`${file()}-wal`, contentOf('', 'sidelink.sqlite'));
    }, true],
  ];
  const PROGRAMS = ['npx sidelink', 'npx sidelink remove', 'npx sidelink remove --with-data', 'npm run reset'];
  const ACTS: Record<string, () => unknown> = {
    ...Object.fromEntries([...PROGRAMS, 'the start of the server', 'npm run auth:recover', 'a reset in the desktop app'].map((name) => [name, COMMANDS[name]!])),
    // Nobody has looked at the folder before these.
    'the database alone': () => new Database(file(), { encrypt: (value: string) => value, decrypt: (value: string) => value } as never),
    'the secrets in it': () => readLockedValues(file()),
    'the app files in it': () => expect(readAppFiles(BetterSqlite3, data)).toEqual([]),
  };
  describe.each(OTHERS.filter(([, , isLink]) => canLink || !isLink))('belongs to %s', (what, make, isLink) => {
    // These start programs of their own, and they all ask the same one place. So one file and the links are enough for them.
    it.each(Object.keys(ACTS).filter((act) => !PROGRAMS.includes(act) || what === OTHERS[0]![0] || isLink).flatMap((act) => [[act, 'with'], [act, 'without']] as const))('and stays as it is after: %s, %s the mark of a key', async (act, mark) => {
      make();
      if (mark === 'with') put(at('.master-key.fp'), contentOf('', '.master-key.fp'));
      expect(databaseAt(file())).toBe('other');
      const before = seen();
      const problem = await Promise.resolve().then(ACTS[act]).then(() => null, (error) => error);
      expect(seen()).toBe(before);
      if (act === 'the app files in it') expect(problem).toBeNull();
      if (['the start of the server', 'the database alone', 'the secrets in it'].includes(act)) expect(problem.message).toContain(`${file()} is not from SideLink`);
    });
  });

  it.each(['', '-wal', '-journal'])('takes nothing large for a begun one, however empty it looks: sidelink.sqlite%s', (side) => {
    put(file(), '');
    if (side) put(`${file()}${side}`, '');
    fs.truncateSync(`${file()}${side}`, 200_000);
    expect(databaseAt(file())).toBe('other');
  });

  it('says to rename all of them when something is beside it, because it only works under its name', () => {
    saveCrashed(file(), DIARY);
    expect(() => readLockedValues(file())).toThrow(/\nRename it, and sidelink\.sqlite-wal in the same way, then try again\. SideLink then starts empty\. Your files stay as they are\.$/);
  });

  // All of these are from real first starts that were ended at some moment.
  const head = (length: number, side: '-wal' | '-journal') => {
    saveCrashed(file(), ['CREATE TABLE one (two TEXT)'], side);
    const beginning = fs.readFileSync(file() + side).subarray(0, length);
    // The first page of a new one, in which nothing was ever deleted.
    saveCrashed(file(), ['CREATE TABLE one (two TEXT)']);
    fs.rmSync(`${file()}-wal`);
    fs.writeFileSync(file() + side, beginning);
  };
  const BEGUN: [what: string, make: () => void][] = [
    ['an empty file', () => put(file(), '')],
    ['an empty file, and an empty journal', () => { put(file(), ''); put(`${file()}-journal`, ''); }],
    ['an empty file, and the head of a journal', () => { head(512, '-journal'); fs.truncateSync(file()); }],
    ['a first page', () => { head(0, '-wal'); fs.rmSync(`${file()}-wal`); }],
    ['a first page, and the head of a journal', () => head(512, '-journal')],
    ['a first page, and an empty file beside it', () => head(0, '-wal')],
    ['a first page, and the head of the file beside it', () => head(32, '-wal')],
    ...firstTables().map((_, index, all): [string, () => void] => [`${index + 1} of the first tables, beside it`, () => saveCrashed(file(), all.slice(0, index + 1))]),
    // Whoever opens it and closes it again moves them there.
    ...firstTables().map((_, index, all): [string, () => void] => [`${index + 1} of the first tables, in it`, () => {
      saveCrashed(file(), all.slice(0, index + 1));
      openOnce(file());
    }]),
  ];
  describe.each(BEGUN)('is from a first start that was cut off, and there is %s', (_what, make) => {
    beforeEach(() => {
      make();
      fs.copyFileSync(path.join(template, '.master-key.fp'), at('.master-key.fp'));
      expect(databaseAt(file())).toBe('begun');
      expect(readAppFiles(BetterSqlite3, data)).toEqual([]);
    });
    it('so a start goes on with it', async () => {
      const ctx = await createAppContextAsync({ dataDir: data, allowPhysicalDeviceIO: false, starter: npm });
      expect(ctx.auth.isSetupComplete()).toBe(false);
      ctx.shutdown();
      expect(databaseAt(file())).toBe('own');
    });
    it.each(['a reset in the desktop app', 'npx sidelink remove --with-data'])('and nothing of it stays after: %s', async (act) => {
      await ACTS[act]!();
      expect(fs.existsSync(data) ? fs.readdirSync(data).filter((name) => name.startsWith('sidelink.sqlite')) : []).toEqual([]);
    });
  });

  it.skipIf(!canLink)('leads to another disk, and SideLink looks for what was saved last where SQLite keeps it on each system', async () => {
    const platform = vi.spyOn(process, 'platform', 'get');
    const on = (name: NodeJS.Platform) => { platform.mockReturnValue(name); return databaseAt(file()); };
    fs.writeFileSync(outside(), pieces.get('')!);
    fs.symlinkSync(outside(), file());
    fs.writeFileSync(`${file()}-wal`, pieces.get('-wal')!);
    expect([on('win32'), on('darwin'), on('linux')]).toEqual(['linked', 'other', 'other']);
    fs.renameSync(`${file()}-wal`, `${outside()}-wal`);
    expect([on('win32'), on('darwin'), on('linux')]).toEqual(['other', 'linked', 'linked']);
    platform.mockRestore();
    // The real SQLite of this system finds the login there.
    if (isWindows) fs.renameSync(`${outside()}-wal`, `${file()}-wal`);
    fs.copyFileSync(path.join(template, '.master-key.fp'), at('.master-key.fp'));
    const ctx = await createAppContextAsync({ dataDir: data, allowPhysicalDeviceIO: false, starter: npm });
    expect(ctx.auth.isSetupComplete()).toBe(true);
    ctx.shutdown();
  });

  it.skipIf(!canLink)('leads to a database of SideLink on another disk: a removal without the data keeps it, also when the folder has no mark of a key, and says where', async () => {
    makeOwn();
    fs.renameSync(file(), outside());
    fs.symlinkSync(outside(), file());
    fs.rmSync(at('.master-key.fp'), { force: true });
    expect(databaseAt(file())).toBe('linked');
    const before = seen();
    await remove({ withData: false });
    expect(seen()).toBe(before);
    expect([fs.existsSync(at('programs')), vi.mocked(console.log).mock.calls.join('\n')]).toEqual([false, expect.stringContaining('Your accounts and apps are still in')]);
  });

  // With only the link gone, the file would stay on the other disk, and nobody could open it any more.
  describe.skipIf(!canLink)('leads to a database of SideLink on another disk, and somebody wants to delete the data', () => {
    const says = (more = '') => `${file()} is only a link. Your SideLink data is in the file it leads to: ${fs.realpathSync.native(outside())}\nSideLink deletes nothing behind a link, so nothing was deleted.\nIf you do not need that data any more, put that file in the place of the link: quit SideLink, delete the link, move the file there and name it sidelink.sqlite.${more}\nThen try again, and SideLink deletes all of it.`;
    const said = () => vi.mocked(console.log).mock.calls.join('\n');
    const refused = async (act: () => unknown) => (await Promise.resolve().then(act).then(() => ({ message: 'nothing' }), (error: Error) => error)).message;
    beforeEach(() => {
      makeOwn();
      put(at('uploads', 'known.ipa'), 'an app');
      fs.renameSync(file(), outside());
      fs.symlinkSync(outside(), file());
      // On Windows nothing real is asked for that.
      if (!isWindows) login.turnOn(data);
    });

    it('reads that it is a link, where it leads and what to delete, before anything is announced or stopped', async () => {
      const before = everything(root);
      expect(await refused(() => remove({ withData: true }))).toBe(says());
      expect(said()).toBe('');
      expect(everything(root)).toEqual(before);
      expect(await refused(() => resetData(data))).toBe(says());
      expect(everything(root)).toEqual(before);
    });

    it('reads it right after the answer too, and then nothing is stopped', async () => {
      const ends = [process.stdin, process.stdout].map((end) => [end, Object.getOwnPropertyDescriptor(end, 'isTTY')] as const);
      for (const [end] of ends) Object.defineProperty(end, 'isTTY', { value: true, configurable: true });
      onTestFinished(() => { for (const [end, was] of ends) was ? Object.defineProperty(end, 'isTTY', was) : Reflect.deleteProperty(end, 'isTTY'); });
      const terminal = Object.assign(new EventEmitter(), { question: (_: string, typed: (word: string) => void) => typed('delete'), close: () => terminal.emit('close') });
      vi.spyOn(readline, 'createInterface').mockReturnValue(terminal as never);
      const hold = holdDataFolder(data, { ...npm, startedBy: 'npx' });
      const onStop = vi.fn();
      hold.onStopRequest(onStop);
      const message = await refused(() => remove({ withData: false }));
      hold.release();
      expect(message).toBe(says());
      // An empty line stands between what somebody typed and this.
      expect(vi.mocked(console.log).mock.calls.at(-1)).toEqual(['']);
      expect([fs.existsSync(at('running.stop')), onStop.mock.calls]).toEqual([false, []]);
    });

    it('reads it also when the link comes while SideLink is being stopped, and then it still starts at login', async () => {
      fs.rmSync(file());
      fs.renameSync(outside(), file());
      const hold = holdDataFolder(data, { ...npm, startedBy: 'npx' });
      hold.onStopRequest(() => {
        fs.renameSync(file(), outside());
        fs.symlinkSync(outside(), file());
        hold.release();
      });
      expect(await refused(() => remove({ withData: true }))).toBe(says());
      expect([isWindows || login.isOn(data), fs.existsSync(at('programs', VERSION, 'start.js')), fs.existsSync(outside())]).toEqual([true, true, true]);
    });

    // After a crash all of it can be in the one beside it. Left there, nobody would see it any more, and nobody would know whose the app files are.
    it.each([['-wal'], ['-wal', '-shm']])('can do what it says after a crash too, and then all of it goes, also from the other disk: %s %s', async (...sides) => {
      fs.writeFileSync(outside(), pieces.get('')!);
      for (const side of sides) fs.writeFileSync(`${isWindows ? file() : outside()}${side}`, side === '-wal' ? pieces.get(side)! : 'what SQLite keeps beside a database');
      const [theirs, ours] = ['mine.sqlite', 'sidelink.sqlite'].map((name) => sides.map((side) => `${name}${side}`).join(' and '));
      const [are, them] = sides.length > 1 ? ['they are', 'them'] : ['it is', 'it'];
      // On Windows SQLite keeps it beside the link. There it has the right name already, and goes with the rest.
      expect(await refused(() => remove({ withData: true }))).toBe(says(isWindows ? '' : `\nWhat was saved last is beside that file, in ${theirs}. If ${are} still there after that, move ${them} too and name ${them} ${ours}.`));
      fs.rmSync(file());
      fs.renameSync(outside(), file());
      if (!isWindows) for (const side of sides) fs.renameSync(`${outside()}${side}`, `${file()}${side}`);
      await remove({ withData: true });
      expect([fs.existsSync(data), fs.readdirSync(path.dirname(outside()))]).toEqual([false, []]);
    });

    it('names what is beside that file only where SQLite of each system keeps it', () => {
      fs.writeFileSync(`${outside()}-wal`, 'what was saved last');
      const platform = vi.spyOn(process, 'platform', 'get');
      const on = (name: NodeJS.Platform) => {
        platform.mockReturnValue(name);
        try { return checkDeletion(data); } catch (error) { return (error as Error).message.includes('mine.sqlite-wal'); }
      };
      expect([on('win32'), on('darwin'), on('linux')]).toEqual([false, true, true]);
    });

    it.each(['all at once', 'and tries again too early'])('can do what it says, and then all of it goes, also the app files: %s', async (how) => {
      fs.rmSync(file());
      if (how !== 'all at once') {
        await remove({ withData: true });
        // Only the database knows which app files are SideLink's. They stay until it is back.
        expect(said()).toMatch(/These are still in .*: uploads$/m);
        expect(fs.readdirSync(data, { recursive: true }).map(String).sort()).toEqual(['uploads', path.join('uploads', 'known.ipa')]);
      }
      fs.renameSync(outside(), file());
      await remove({ withData: true });
      expect([fs.existsSync(data), fs.readdirSync(path.dirname(outside()))]).toEqual([false, []]);
    });
  });
});

describe('a deletion that was cut off', () => {
  const file = (name = '') => at(`sidelink.sqlite${name}`);
  const FORMS: [form: string, make: () => void][] = [
    ['all in the database itself', () => {}],
    ['all still beside it, as after a crash', () => { for (const [side, content] of pieces) fs.writeFileSync(file(side), content); }],
    ['nothing in it yet', () => { fs.writeFileSync(file(), ''); }],
  ];
  const MEANT: Record<string, (isEmpty: boolean) => unknown> = {
    'the next start': async () => {
      const ctx = await createAppContextAsync({ dataDir: data, allowPhysicalDeviceIO: false, starter: npm });
      expect([ctx.auth.isSetupComplete(), ctx.db.prepare('SELECT count(*) AS apps FROM ipas').get()]).toEqual([false, { apps: 0 }]);
      ctx.shutdown();
    },
    // Nothing shows whether somebody had agreed to delete an empty one, and nobody misses anything in it. So that takes the word once more.
    'a removal': (isEmpty) => remove({ withData: isEmpty }),
    'a reset': () => resetData(data),
  };
  /** Ends before this step, like a program that somebody ends by force: nothing after it happens, also not what puts things right. Returns whether it got to its end. */
  async function cutOff(step: number) {
    let left = step;
    const spies = ([[fs.promises, ['rm', 'rename']], [fs, ['rmSync', 'renameSync', 'rmdirSync', 'writeFileSync']]] as unknown as [Record<string, (...words: unknown[]) => unknown>, string[]][]).flatMap(([on, names]) => names.map((name) => {
      const act = on[name]!;
      return vi.spyOn(on, name).mockImplementation((...words) => {
        left -= 1;
        if (left <= 0) throw Object.assign(new Error('ended by force'), { code: 'ENDED' });
        return act.apply(on, words);
      });
    }));
    const isDone = await deleteData(data, readAppFiles(BetterSqlite3, data), async () => true, true).then(() => true, () => false);
    for (const spy of spies) spy.mockRestore();
    return isDone && left > 0;
  }
  beforeEach(() => {
    data = path.join(root, 'source', 'tmp', 'desktop');
    vi.stubEnv('SIDELINK_DATA_DIR', data);
    vi.spyOn(login.system, 'run').mockReturnValue({ status: 1, stdout: '', stderr: '' });
  });

  describe.each(FORMS)('with %s', (form, make) => {
    it.each(Object.keys(MEANT).flatMap((who) => [[who, 'once'], ...(form.startsWith('nothing') ? [] : [[who, 'twice']])] as [string, string][]))('is finished at whatever step that was by: %s, when it was cut off %s', async (who, times) => {
      let step = 1;
      for (let isDone = false; !isDone; step += 1) {
        fs.rmSync(data, { recursive: true, force: true });
        makeOwn();
        make();
        put(at('apple-identity.json'), contentOf('', 'apple-identity.json'));
        const isEmpty = form.startsWith('nothing');
        if (!isEmpty) fs.writeFileSync(at('uploads', 'known.ipa'), 'an app');
        // One that was damaged and put aside, with what was beside it.
        for (const [side, content] of [['', fs.readFileSync(path.join(template, 'sidelink.sqlite'))], ['-shm', ''], ['-wal', 'what was saved last']] as const) {
          fs.mkdirSync(at('corrupt-backups'), { recursive: true });
          fs.writeFileSync(at('corrupt-backups', `sidelink.sqlite.${EXAMPLES.time}${side}`), content);
        }
        const before = everything(data);
        // The one that wanted to finish it was cut off too.
        if (times === 'twice') await cutOff(4);
        isDone = await cutOff(step);
        if (fs.existsSync(file()) && !isEmpty) {
          // Nobody can know yet that it was agreed, so all of it is as it was.
          const now = everything(data);
          expect([...before].filter(([name, what]) => name !== '.' && now.get(name) !== what), `step ${step}`).toEqual([]);
          continue;
        }
        await MEANT[who]!(isEmpty);
        // A start is in nobody's way when a note about the key was half written. And it goes on with an empty database, so nothing else has to go then.
        const mayStay = who === 'the next start' ? [/^\.master-key\.fp\.[\da-f-]{36}\.new$/, ...(isEmpty ? [/^apple-identity\.json/, /^corrupt-backups$/] : [])] : [];
        const own = fs.existsSync(data) ? fs.readdirSync(data).filter((name) => name !== 'running.lock' && !mayStay.some((form) => form.test(name))) : [];
        expect(own, `step ${step}`).toEqual(who === 'the next start' ? ['.master-key.fp', 'sidelink.sqlite', 'uploads'] : who === 'a reset' ? ['.master-key.fp'] : []);
        if (who === 'the next start') expect(fs.readdirSync(at('uploads')).filter((name) => name !== 'unfinished')).toEqual([]);
      }
      expect(step).toBeGreaterThan(5);
    }, 120_000);

    it('puts both files back when something does not go, and the database comes last', async () => {
      makeOwn();
      make();
      put(at('apple-identity.json'), contentOf('', 'apple-identity.json'));
      const before = everything(data);
      const { rm } = fs.promises;
      vi.spyOn(fs.promises, 'rm').mockImplementation(async (place, options) => {
        if (String(place).endsWith('apple-identity.json')) throw Object.assign(new Error('EACCES'), { code: 'EACCES', path: place });
        await rm(place, options);
      });
      const rename = vi.spyOn(fs, 'renameSync');
      await expect(deleteData(data, [], async () => true, true)).rejects.toThrow('EACCES');
      const now = everything(data);
      expect(['sidelink.sqlite', 'sidelink.sqlite-wal', 'apple-identity.json'].filter((name) => before.get(name) !== now.get(name))).toEqual([]);
      if (!form.startsWith('nothing')) expect(path.basename(String(rename.mock.calls.at(-1)![1]))).toBe('sidelink.sqlite');
    });
  });

  it('never mixes what an older deletion left with the database of today', async () => {
    makeOwn();
    fs.writeFileSync(file('.deleted'), pieces.get('')!);
    fs.writeFileSync(file('.deleted-wal'), pieces.get('-wal')!);
    const before = everything(data);
    vi.spyOn(fs.promises, 'rm').mockImplementation(async (place, options) => {
      if (String(place).endsWith('known.ipa')) throw Object.assign(new Error('EACCES'), { code: 'EACCES', path: place });
      fs.rmSync(place, options);
    });
    fs.writeFileSync(at('uploads', 'known.ipa'), 'an app');
    await expect(deleteData(data, [{ name: 'known.ipa', size: 6 }], async () => true, true)).rejects.toThrow('EACCES');
    expect(everything(data).get('sidelink.sqlite')).toBe(before.get('sidelink.sqlite'));
    expect(fs.readdirSync(data).filter((name) => name.includes('deleted') || name.endsWith('-wal'))).toEqual([]);
  });
});

describe('an empty file with the name that a database has while it is deleted', () => {
  const backup = () => at('corrupt-backups', `sidelink.sqlite.${EXAMPLES.time}`);
  beforeEach(() => {
    data = path.join(root, 'source', 'tmp', 'desktop');
    vi.stubEnv('SIDELINK_DATA_DIR', data);
    vi.spyOn(login.system, 'run').mockReturnValue({ status: 1, stdout: '', stderr: '' });
    put(backup(), contentOf('', 'sidelink.sqlite'));
    put(at('sidelink.sqlite.deleted'), '');
  });

  it('is no yes: a removal that nobody answers keeps the backup', async () => {
    await remove({ withData: false });
    expect([fs.existsSync(backup()), fs.existsSync(at('sidelink.sqlite.deleted'))]).toEqual([true, true]);
  });

  it.each([true, false])('is in nobody\'s way where there is no data: the programs go, and the file is named (with data: %s)', async (withData) => {
    fs.rmSync(at('corrupt-backups'), { recursive: true });
    bringProgram();
    expect([isOurs(data), hasSaved(data)]).toEqual([true, false]);
    await remove({ withData });
    expect(fs.readdirSync(data)).toEqual(['sidelink.sqlite.deleted']);
  });

  it('stops a start and a removal of the data before anything goes, and both say why', async () => {
    const before = everything(data);
    await expect(remove({ withData: true })).rejects.toThrow(/sidelink\.sqlite\.deleted is not from SideLink, or it is too damaged to tell/);
    await expect(createAppContextAsync({ dataDir: data, allowPhysicalDeviceIO: false, starter: npm })).rejects.toThrow(/sidelink\.sqlite\.deleted is not from SideLink/);
    expect([...everything(data)].filter(([name]) => name !== '.' && !name.startsWith('running.lock'))).toEqual([...before].filter(([name]) => name !== '.'));
  });
});

it('a damaged identity of this computer stops no start, gets another name once it is needed, and goes with the data, so the folder can be used again', async () => {
  data = path.join(root, 'data');
  vi.stubEnv('SIDELINK_DATA_DIR', data);
  makeOwn();
  const damaged = contentOf('', 'apple-identity.json').slice(0, 40);
  put(at('apple-identity.json'), damaged);
  await (await createAppContextAsync({ dataDir: data, allowPhysicalDeviceIO: false, starter: npm })).shutdown();
  expect(readMachineIdentity()).toBeNull();
  const [kept, ...more] = fs.readdirSync(data).filter((name) => name.startsWith('apple-identity'));
  expect([kept, more]).toEqual([expect.stringMatching(/^apple-identity\.json\.damaged-\d+$/), []]);
  expect(fs.readFileSync(at(kept!), 'utf8')).toBe(damaged);
  // The others that SideLink puts aside, and what only is called nearly so.
  for (const name of ['apple-identity.json.refused-946684800000', 'apple-library-itunes-12.8.3.damaged-946684800000']) put(at(name), 'damaged');
  const mine = ['apple-identity.json.damaged-by-me', 'my apple-identity.json.damaged-1'];
  for (const name of mine) put(at(name));
  await remove({ withData: true });
  expect(fs.readdirSync(data).sort()).toEqual(mine);
  for (const name of mine) fs.rmSync(at(name));
  await (await createAppContextAsync({ dataDir: data, allowPhysicalDeviceIO: false, starter: npm })).shutdown();
});

it('a damaged identity that no start has put aside yet stays after a removal, also when it begins like a real one', async () => {
  data = path.join(root, 'data');
  vi.stubEnv('SIDELINK_DATA_DIR', data);
  makeOwn();
  const damaged = contentOf('', 'apple-identity.json').slice(0, 40);
  put(at('apple-identity.json'), damaged);
  await remove({ withData: true });
  expect([fs.readdirSync(data), fs.readFileSync(at('apple-identity.json'), 'utf8')]).toEqual([['apple-identity.json'], damaged]);
});

it('what SideLink put aside says nothing of a folder by itself', () => {
  data = path.join(root, 'data');
  const name = 'apple-identity.json.damaged-946684800000';
  put(at(name));
  expect([isOurs(data), hasSaved(data)]).toEqual([false, false]);
  put(at('sidelink.sqlite'), contentOf('', 'sidelink.sqlite'));
  expect([isOurs(data), hasSaved(data)]).toEqual([true, true]);
});

it('knows the library that SideLink saves from Apple', () => {
  for (const file of ['npx/lib/saved.js', 'src/server/apple/mac-library.ts']) expect(fs.readFileSync(path.join(__dirname, '..', file), 'utf8')).toMatch(new RegExp(`LIBRARY(_SHA256)? = '${REAL}'`));
});

it.skipIf(!canLink)('a reset looks at everything before it opens the database, so a link under a name of SQLite stays', async () => {
  data = path.join(root, 'data');
  put(at('sidelink.sqlite.deleted'), contentOf('', 'sidelink.sqlite'));
  put(at('sidelink.sqlite-wal'), 'what was saved last');
  put(path.join(root, 'letter.txt'));
  fs.symlinkSync(path.join(root, 'letter.txt'), at('sidelink.sqlite.deleted-wal'));
  const before = everything(root);
  await expect(resetData(data)).rejects.toThrow('sidelink.sqlite.deleted-wal is not from SideLink');
  expect(readAppFiles(BetterSqlite3, data)).toBeNull();
  expect(everything(root)).toEqual(before);

  // To open its own one leaves files beside it, so not even that happens before.
  fs.rmSync(data, { recursive: true });
  makeOwn();
  fs.symlinkSync(path.join(root, 'letter.txt'), at('sidelink.sqlite.deleted'));
  const whole = everything(root);
  await expect(resetData(data)).rejects.toThrow('sidelink.sqlite.deleted is not from SideLink');
  expect(everything(root)).toEqual(whole);
});

it.skipIf(!canLink)('a link under the name of SQLite is not moved along when the database is being deleted', () => {
  data = path.join(root, 'data');
  put(at('sidelink.sqlite.deleted'), contentOf('', 'sidelink.sqlite'));
  put(path.join(root, 'letter.txt'));
  fs.symlinkSync(path.join(root, 'letter.txt'), at('sidelink.sqlite-wal'));
  readAppFiles(BetterSqlite3, data);
  expect(fs.readdirSync(data).sort()).toEqual(['sidelink.sqlite-wal', 'sidelink.sqlite.deleted']);
});
