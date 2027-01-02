'use strict';
// node old-node.js <repository> : what SideLink says with a Node that cannot take the lock, when npx brought no programs yet
const { spawnSync } = require('node:child_process');
const assert = require('node:assert'); const fs = require('node:fs'); const http = require('node:http'); const os = require('node:os'); const path = require('node:path');
const { spawn } = require('node:child_process');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'old é ')); const data = path.join(root, 'data');
const env = { ...process.env, HOME: root, USERPROFILE: root, APPDATA: root, XDG_CONFIG_HOME: root, SIDELINK_DATA_DIR: data, SIDELINK_DISABLE_KEYCHAIN: '1' };
const run = (...words) => new Promise((done) => { const child = spawn(process.execPath, [path.join(path.resolve(process.argv[2]), 'npx', 'sidelink.js'), ...words], { env }); let text = ''; for (const s of [child.stdout, child.stderr]) s.on('data', (part) => { text += part; }); child.once('close', (code) => { console.log(`\n$ npx sidelink ${words.join(' ')}   (${process.version}, ends with ${code})\n${text.trim()}`); done({ code, text }); }); });
(async () => {
  fs.mkdirSync(data);
  for (const name of ['running.lock', 'sidelink.sqlite']) fs.writeFileSync(path.join(data, name), '');
  const canTell = Number(process.versions.node.split('.')[0]) >= 24;
  const idle = await run('stop');
  assert(canTell ? idle.text.includes('SideLink does not run') : idle.text.includes('No SideLink answers, and this Node.js is too old'), idle.text); assert.equal(idle.code, canTell ? 0 : 1);
  const removal = await run('remove', '--with-data');
  assert(canTell ? !fs.existsSync(data) : removal.text.includes('This Node.js is too old') && fs.existsSync(path.join(data, 'sidelink.sqlite')), removal.text);
  if (!canTell) {
    const server = http.createServer((_q, a) => a.end(JSON.stringify({ ok: true, data: { version: '0.9.0', setupComplete: true, runningId: 'web' } }))); await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const { dev, ino } = fs.statSync(path.join(data, 'running.lock'), { bigint: true });
    fs.writeFileSync(path.join(data, 'running.json'), JSON.stringify({ id: 'web', lock: `${dev}:${ino}`, url: `http://localhost:${server.address().port}`, version: '0.9.0', startedBy: 'web' }));
    const asked = await run('stop'); server.closeAllConnections?.(); server.close();
    assert(asked.text.includes('SideLink was asked to stop, and this Node.js is too old'), asked.text); assert.equal(fs.readFileSync(path.join(data, 'running.stop'), 'utf8'), 'web');
  }
  fs.rmSync(root, { recursive: true, force: true }); console.log('\nAll right.');
})().catch((error) => { console.error(error); process.exitCode = 1; });
