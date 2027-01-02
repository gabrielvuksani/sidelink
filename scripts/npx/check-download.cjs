#!/usr/bin/env node

// Does with a finished download what a person does with `npx sidelink`: gets it,
// starts it, opens the page, and removes it again. Everything happens in a new
// folder that is deleted at the end.
//
//   node scripts/npx/check-download.cjs dist/npx/sidelink-npx-<version>-<system>.tar.gz

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { describe, makeStarter } = require('./pack-starter.cjs');

const START_TAKES_MS = 180_000;
let work;
let data;

async function main(archive) {
  work = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink npx é 你 '));
  data = path.join(work, 'data');
  const files = http.createServer((_request, response) => fs.createReadStream(archive).pipe(response));
  await new Promise((resolve) => files.listen(0, '127.0.0.1', resolve));
  const system = path.basename(archive).match(/-([a-z0-9]+-[a-z0-9]+)\.tar\.gz$/)[1];
  makeStarter(path.join(work, 'starter'), { [system]: describe(archive, system, `http://127.0.0.1:${files.address().port}`) });

  const port = await freePort();
  const starter = run(['--no-open'], port);
  try {
    const page = `http://127.0.0.1:${port}`;
    await until(() => fetch(`${page}/api/health`).then(({ ok }) => ok, () => false), starter);
    await checkPage(page);
    await checkParts(page);
    const second = await run([], port).ended;
    assert.match(second.output, /already runs/);
    assert.equal((await run(['stop'], port).ended).code, 0);
    assert.equal((await starter.ended).code, 0);
    const removal = await run(['remove', '--with-data'], port).ended;
    assert.equal(removal.code, 0);
    assert.equal(fs.existsSync(data), false, 'the data folder is still there');
  } finally {
    starter.child.kill();
    files.close();
  }
  console.log('\nThe download starts, shows its page and can be removed.');
}

/** What programs need of this computer. Not the rest: a SideLink of the person who runs this can have its folders set there. */
const OF_THIS_COMPUTER = ['PATH', 'LANG', 'TMPDIR', 'TEMP', 'TMP', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'PATHEXT', 'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'COMMONPROGRAMFILES', 'COMMONPROGRAMFILES(X86)', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS'];

/** Every folder that SideLink looks for is in `folder` then, also the ones for app files and for phones. */
function settingsFor(folder, port) {
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => OF_THIS_COMPUTER.includes(name.toUpperCase()))),
    HOME: folder, USERPROFILE: folder, APPDATA: folder, LOCALAPPDATA: folder, XDG_CONFIG_HOME: folder, XDG_DATA_HOME: folder,
    SIDELINK_DATA_DIR: path.join(folder, 'data'), SIDELINK_PORT: String(port), SIDELINK_HOST: '127.0.0.1', SIDELINK_DISABLE_KEYCHAIN: '1',
  };
}

function run(words, port) {
  console.log(`\n$ npx sidelink ${words.join(' ')}`);
  const child = spawn(process.execPath, [path.join(work, 'starter', 'sidelink.js'), ...words], {
    env: settingsFor(work, port),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (part) => {
      output += part;
      process.stdout.write(part);
    });
  }
  return { child, ended: new Promise((resolve) => child.once('close', (code) => resolve({ code, output }))) };
}

async function until(isTrue, { child }) {
  const end = Date.now() + START_TAKES_MS;
  while (!await isTrue()) {
    if (child.exitCode !== null) throw new Error('SideLink ended by itself');
    if (Date.now() > end) throw new Error('SideLink does not answer');
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

async function checkPage(page) {
  const text = await (await fetch(page)).text();
  const script = text.match(/src="([^"]+\.js)"/)?.[1];
  assert.ok(script, 'the page has no script');
  const answer = await fetch(new URL(script, page));
  assert.equal(answer.status, 200);
  assert.ok((await answer.text()).length > 100_000, 'the script of the page is too short');
}

/** The Python programs and the phone app have to come from the download, not from this computer. */
async function checkParts(page) {
  const cookies = new Map();
  const send = async (method, place, body) => {
    const answer = await fetch(page + place, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Cookie: [...cookies].map((pair) => pair.join('=')).join('; '),
        'X-CSRF-Token': cookies.get('_csrf') ?? '',
      },
      body: body && JSON.stringify(body),
    });
    for (const cookie of answer.headers.getSetCookie()) cookies.set(...cookie.split(';')[0].split(/=(.*)/s, 2));
    return answer.json();
  };
  const ask = async (method, place, body) => {
    const { ok, data: content, error } = await send(method, place, body);
    assert.ok(ok, `${place}: ${error}`);
    return content;
  };
  await ask('POST', '/api/auth/setup', { username: 'owner', password: 'only for this check' });
  const parts = await ask('GET', '/api/system/helper/doctor');
  assert.equal(parts.appleAuthError, null);
  assert.equal(parts.appleAuthReady, true);
  const programs = fs.realpathSync(path.join(data, 'programs'));
  assert.ok(fs.realpathSync(parts.appleRuntime.pythonBinaryPath).startsWith(programs), parts.appleRuntime.pythonBinaryPath);
  assert.ok(fs.realpathSync(parts.helperIpaPath).startsWith(programs), parts.helperIpaPath);
  const { error, problem = error } = await send('POST', '/api/devices/refresh', {});
  // A build computer with Windows has no iTunes. The program has looked all the same.
  const isWithoutItunes = process.platform === 'win32' && /needs iTunes/.test(problem);
  assert.ok(!problem || isWithoutItunes, problem);
  const { importedIpa } = await ask('POST', '/api/system/helper/ensure', {});
  assert.equal(importedIpa.bundleId, 'com.sidelink.ioshelper');
  console.log(`\nPython programs: ${JSON.stringify(parts.appleRuntime.checks)}. Phone app: ${importedIpa.bundleShortVersion}. Looking for phones: ${problem ?? 'works'}`);
}

function freePort() {
  return new Promise((resolve) => {
    const server = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

if (require.main === module) {
  main(path.resolve(process.argv[2])).then(() => {
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  }, (error) => {
    console.error(error);
    console.error(`What was made for this check is still in ${work}`);
    process.exit(1);
  });
}

module.exports = { settingsFor };
