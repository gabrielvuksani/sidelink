'use strict';
// node tickets.js <repository> : who holds a ticket, with the real turn.js and real windows
const { spawn, spawnSync } = require('node:child_process');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');
const turn = path.join(path.resolve(process.argv[2]), 'npx', 'lib', 'turn.js');
const { takeTurn, throwWhenBusy } = require(turn);
const isWindows = process.platform === 'win32';
const windowText = `require(${JSON.stringify(turn)}).takeTurn(process.argv[1]).then((turn) => { console.log('works'); process.stdin.on('data', (word) => { if (String(word).includes('sleep')) { console.log('sleeps'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 9000); console.log('awake'); } else { turn.end(); process.exit(); } }); setInterval(() => {}, 1000); }, (error) => { console.log(error.constructor.name + ': ' + error.message); process.exit(); });`;
const all = [];
function open(data) {
  const child = spawn(process.execPath, ['-e', windowText, data], { stdio: ['pipe', 'pipe', 'inherit'] });
  all.push(child);
  const it = { child, text: '', ended: new Promise((done) => child.once('close', done)) };
  child.stdout.on('data', (part) => { it.text += part; });
  it.says = async (word) => { for (let i = 0; i < 200 && !it.text.includes(word); i += 1) await wait(100); assert(it.text.includes(word), `waited for ${word}, got ${it.text}`); };
  return it;
}
/** The whole program stands still, as with Ctrl+Z. */
function still(pid, isStill) {
  if (!isWindows) return process.kill(pid, isStill ? 'SIGSTOP' : 'SIGCONT');
  const call = isStill ? 'NtSuspendProcess' : 'NtResumeProcess';
  const { status, stderr } = spawnSync('powershell', ['-NoProfile', '-Command', `$t = Add-Type -Name N -PassThru -MemberDefinition '[DllImport("ntdll.dll")] public static extern int ${call}(System.IntPtr h);'; $r = $t::${call}((Get-Process -Id ${pid}).Handle); if ($r -ne 0) { throw $r }`], { encoding: 'utf8' });
  assert.equal(status, 0, stderr);
}
const isBusy = async (act) => { try { await act(); return false; } catch (error) { assert.equal(error.constructor.name, 'Problem', error.stack); return /Another window/.test(error.message); } };
(async () => {
  const data = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tickets é 你 ')), 'data');
  const programs = path.join(data, 'programs');
  const tickets = () => (fs.existsSync(programs) ? fs.readdirSync(programs) : []).filter((name) => name.startsWith('window-'));
  const ok = (text) => console.log(`ok  ${process.version} ${process.platform}  ${text}`);

  const first = open(data); await first.says('works');
  assert(await isBusy(() => throwWhenBusy(data))); assert(await isBusy(() => takeTurn(data)));
  ok('one that works keeps the others away');
  const long = new Date(Date.now() - 86_400_000);
  try { fs.utimesSync(path.join(programs, tickets()[0]), long, long); } catch (error) { ok(`its ticket cannot even be touched (${error.code})`); }
  still(first.child.pid, true); await wait(7_000);
  assert(await isBusy(() => throwWhenBusy(data))); assert(await isBusy(() => takeTurn(data))); assert.equal(tickets().length, 1);
  still(first.child.pid, false);
  ok('one that stood still for seven seconds keeps its turn');
  first.child.stdin.write('end'); await first.ended; assert(!fs.existsSync(data));
  ok('nothing is left when it is done');

  const killed = open(data); await killed.says('works'); killed.child.kill('SIGKILL'); await killed.ended;
  assert.equal(tickets().length, 1);
  for (const pid of [process.pid, process.ppid, 1, 4]) fs.writeFileSync(path.join(programs, `window-${pid}-${crypto.randomUUID()}`), '');
  const at = performance.now(); assert(!await isBusy(() => throwWhenBusy(data)));
  const turnNow = await takeTurn(data); const took = Math.round(performance.now() - at);
  assert.equal(tickets().length, 1); turnNow.end(); assert(!fs.existsSync(programs));
  ok(`a killed one and four tickets with the numbers of other programs are in nobody's way (${took} ms)`);

  const stuck = open(data); await stuck.says('works'); still(stuck.child.pid, true); stuck.child.kill('SIGKILL'); await stuck.ended;
  assert(!await isBusy(() => throwWhenBusy(data)));
  ok('one that was killed while it stood still too');

  for (let round = 0; round < 12; round += 1) {
    const many = Array.from({ length: 6 }, () => open(data)); await Promise.all(many.map((one) => one.says('\n')));
    const winners = many.filter((one) => one.text.startsWith('works'));
    assert(winners.length <= 1, many.map((one) => one.text).join('|'));
    assert(many.every((one) => /^works|^Problem: Another window/.test(one.text)), many.map((one) => one.text).join('|'));
    for (const one of winners) one.child.stdin.write('end');
    await Promise.all(many.map((one) => one.ended)); assert.deepEqual(tickets(), []);
    if (winners.length === 0) console.log('    nobody won this round');
  }
  ok('never two of six at once, in twelve rounds');
  fs.rmSync(path.dirname(data), { recursive: true, force: true });
})().catch((error) => { console.error(error); for (const child of all) child.kill('SIGKILL'); process.exitCode = 1; });
