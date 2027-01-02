// Asks the real pymobiledevice3 where it would keep its records of phones.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const isLinux = process.platform === 'linux';
const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'phones é ')));
delete process.env.XDG_DATA_HOME;
let failed = false;
const usual = isLinux ? ['.local', 'share', 'pymobiledevice3'] : ['.pymobiledevice3'];
for (const [name, before] of [['fresh', []], ['older', [usual]], ['oldest', [['.pymobiledevice3']]]]) {
  const home = path.join(work, name); const data = path.join(home, 'the data');
  fs.mkdirSync(data, { recursive: true });
  for (const parts of before) fs.mkdirSync(path.join(home, ...parts), { recursive: true });
  Object.assign(process.env, { HOME: home, USERPROFILE: home, SIDELINK_DATA_DIR: data });
  const { phoneRecordsEnv } = require('../dist/server/utils/paths.js');
  const said = execFileSync('python', ['-c', 'from pymobiledevice3.common import get_home_folder; print(ascii(str(get_home_folder())))'], { env: { ...process.env, ...phoneRecordsEnv() }, encoding: 'utf8' }).trim();
  const place = path.relative(home, fs.realpathSync(JSON.parse(`"${said.slice(1, -1).replace(/\\x(..)/g, '\\u00$1')}"`)));
  const wanted = name === 'fresh' ? path.join('the data', isLinux ? 'pymobiledevice3' : '.pymobiledevice3') : path.join(...before[0]);
  const ok = place === wanted; failed ||= !ok;
  console.log(ok ? 'ok  ' : 'FAIL', name, place, ok ? '' : `instead of ${wanted}`);
}
process.exit(failed ? 1 : 0);
