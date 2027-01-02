import fs from 'node:fs'; import http from 'node:http'; import os from 'node:os'; import path from 'node:path';
import { holdDataFolder } from '../src/server/utils/only-one';
const { findRunning } = require('../npx/lib/running.js');
const say = (text: string) => fs.writeSync(1, `${text}\n`);
process.on('exit', (code) => say(`exit ${code}`));
(async () => {
  const data = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lock é ')), 'data');
  const hold = holdDataFolder(data, { version: '0.9.0', startedBy: 'npx' }); say('holds');
  say(JSON.stringify(await findRunning(data))); say('looked while it holds');
  const id = JSON.parse(fs.readFileSync(path.join(data, 'running.json'), 'utf8')).id;
  const other = http.createServer((_q, a) => a.end(JSON.stringify({ ok: true, data: { version: '0.9.0', setupComplete: true, runningId: id } })));
  await new Promise<void>((r) => other.listen(0, '127.0.0.1', r)); hold.announce(`http://localhost:${(other.address() as any).port}`);
  say(JSON.stringify(await findRunning(data))); say('found the page');
  other.closeAllConnections(); await new Promise((r) => other.close(r)); say('closed the page');
  hold.release(); say('let go');
  say(JSON.stringify(await findRunning(data))); say('looked when free');
  const again = holdDataFolder(data, { version: '0.9.0', startedBy: 'npx' }); again.release(); say('again');
})();
