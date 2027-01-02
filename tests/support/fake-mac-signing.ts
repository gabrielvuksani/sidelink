// Stand-ins for `security`, `codesign` and `openssl`, so signing tests never
// touch a real keychain or the person's keychain list. `zip` and `unzip` are the
// real ones, and can be told to take long.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PROGRAM = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const state = process.env.FAKE_SIGNING_STATE;
const tool = path.basename(process.argv[1]);
const args = process.argv.slice(2);
const file = name => path.join(state, name);
const has = name => fs.existsSync(file(name));
const log = entry => fs.appendFileSync(file('calls.jsonl'), JSON.stringify(entry) + '\n');
const list = () => fs.readFileSync(file('list'), 'utf8').split('\n').filter(Boolean);
const setList = entries => fs.writeFileSync(file('list'), entries.map(e => e + '\n').join(''));
const fail = message => { process.stderr.write(message + '\n'); process.exit(1); };
const missing = () => has('missing') ? Number(fs.readFileSync(file('missing'), 'utf8')) : 0;
const after = flag => args[args.indexOf(flag) + 1];

function security(argv) {
  const [command, ...rest] = argv;
  const value = flag => rest[rest.indexOf(flag) + 1];
  const last = rest[rest.length - 1];
  const needKeychain = target => { if (!fs.existsSync(target)) fail('security: The specified keychain could not be found.'); };
  if (command === 'create-keychain') return fs.writeFileSync(last, '');
  if (command === 'delete-keychain') {
    setList(list().filter(entry => entry !== last));
    needKeychain(last);
    return fs.rmSync(last);
  }
  if (command === 'list-keychains') {
    const at = rest.indexOf('-s');
    if (at >= 0) return setList(rest.slice(at + 1));
    if (has('fail-list')) fail('security: could not read the list');
    return process.stdout.write(list().map(entry => '    "' + entry + '"\n').join(''));
  }
  if (command === 'import') {
    needKeychain(value('-k'));
    if (rest[0].endsWith('.pem')) {
      if (has('missing')) fs.writeFileSync(file('missing'), String(Math.max(0, missing() - 1)));
      return;
    }
    fs.copyFileSync(rest[0], file('identity.p12'));
    return fs.writeFileSync(file('identity.password'), value('-P'));
  }
  if (command === 'find-identity') {
    needKeychain(last);
    return process.stdout.write('  1) 0123456789ABCDEF0123456789ABCDEF01234567 "Apple Development: Demo (TEAM)"' + (missing() ? ' (CSSMERR_TP_NOT_TRUSTED)' : '') + '\n     1 valid identities found\n');
  }
  if (['set-keychain-settings', 'unlock-keychain', 'set-key-partition-list', 'delete-certificate'].includes(command)) return needKeychain(last);
  fail('security: unknown command ' + command);
}

// Goes on working until the test takes the flag away.
const job = tool === 'codesign' && args[0] === '--verify' ? 'codesign --verify' : tool;
if (has('work-long') && fs.readFileSync(file('work-long'), 'utf8') === job) {
  fs.writeFileSync(file('works'), '');
  while (has('work-long')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
}

if (tool === 'zip' || tool === 'unzip') {
  process.exit(require('node:child_process').spawnSync('/usr/bin/' + tool, args, { stdio: 'inherit' }).status ?? 1);
} else if (tool === 'security') {
  let argv = args;
  if (args[0] === '-i') {
    const input = fs.readFileSync(0, 'utf8').trim();
    log({ tool, args, input });
    argv = (input.match(/"(?:\\.|[^"\\])*"|\S+/g) ?? []).map(word => word.startsWith('"') ? word.slice(1, -1).replace(/\\(.)/g, '$1') : word);
  } else {
    log({ tool, args });
  }
  security(argv);
} else if (tool === 'codesign') {
  log({ tool, args });
  if (args[0] !== '--verify') {
    if (has('person-adds')) setList([...list(), fs.readFileSync(file('person-adds'), 'utf8')]);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.FAKE_CODESIGN_MS ?? 0));
    const keychain = after('--keychain');
    // The dash is a signature of nobody, and needs no keychain.
    const isNobody = after('-s') === '-';
    if (!isNobody && (!fs.existsSync(keychain) || !list().includes(keychain))) fail('codesign: The specified item could not be found in the keychain.');
    if (!isNobody && missing()) fail(args[args.length - 1] + ': errSecInternalComponent');
    if (has('fail-codesign')) fail('codesign: made-up failure');
    if (has('fail-codesign-on') && args[args.length - 1].endsWith(fs.readFileSync(file('fail-codesign-on'), 'utf8'))) fail('codesign: made-up failure');
  }
} else {
  log({ tool, args });
  fail("unknown option '-legacy'");
}
`;

export interface FakeMacSigning {
  state: string;
  list(): string[];
  setList(entries: string[]): void;
  /** `missing`: macOS does not find Apple's certificate until it was put back this many times. */
  flag(name: 'missing' | 'fail-codesign' | 'fail-codesign-on' | 'fail-list' | 'person-adds' | 'work-long', content?: string): void;
  calls(): Array<{ tool: string; args: string[]; input?: string }>;
  restore(): void;
}

/** Puts the stand-ins first, followed by the PATH an app opened from Finder gets. */
export function installFakeMacSigning(codesignMs = 0): FakeMacSigning {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-fake-signing-'));
  const bin = path.join(root, 'bin');
  const state = path.join(root, 'state');
  fs.mkdirSync(bin);
  fs.mkdirSync(state);
  for (const tool of ['security', 'codesign', 'openssl', 'zip', 'unzip']) {
    fs.writeFileSync(path.join(bin, tool), `#!${process.execPath}\n${PROGRAM}`, { mode: 0o755 });
  }
  const saved = { PATH: process.env.PATH, FAKE_SIGNING_STATE: process.env.FAKE_SIGNING_STATE, FAKE_CODESIGN_MS: process.env.FAKE_CODESIGN_MS };
  Object.assign(process.env, { PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`, FAKE_SIGNING_STATE: state, FAKE_CODESIGN_MS: String(codesignMs) });
  const setList = (entries: string[]) => fs.writeFileSync(path.join(state, 'list'), entries.map(entry => `${entry}\n`).join(''));
  setList(['/Users/someone/Library/Keychains/login.keychain-db', '/Users/someone/Library/Keychains/work.keychain-db']);
  return {
    state,
    list: () => fs.readFileSync(path.join(state, 'list'), 'utf8').split('\n').filter(Boolean),
    setList,
    flag: (name, content = '') => fs.writeFileSync(path.join(state, name), content),
    calls: () => {
      const file = path.join(state, 'calls.jsonl');
      return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
    },
    restore: () => {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}
