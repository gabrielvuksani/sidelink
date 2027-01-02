"""A folder made by the desktop app 0.8.6, used by the npx of now: as it is, moved, after a removal, and back from a backup. older.py <program of 0.8.6>"""
from person import *

app = sys.argv[1]
HOME = Path.home()
DATA = {'win32': Path(os.environ.get('APPDATA', '')) / 'sidelink', 'linux': HOME / '.config/sidelink'}[sys.platform]
env = {name: value for name, value in os.environ.items() if not name.startswith('SIDELINK_')}
env['SIDELINK_SKIP_AUTO_UPDATER'] = '1'
work = Path(tempfile.mkdtemp(prefix='older '))
parts = work / 'parts'; parts.mkdir()
with tarfile.open(ARCHIVE) as tar: tar.extractall(parts, filter='fully_trusted')
own = parts / ('node.exe' if WINDOWS else 'SideLink')
(parts / 'secret.cjs').write_text("""
const [what, file, mark] = process.argv.slice(2);
const crypto = require('crypto'), fs = require('fs'), keytar = require('keytar'), Db = require('better-sqlite3');
(async () => {
  if (what === 'list') return console.log(JSON.stringify((await keytar.findCredentials('com.sidelink.secrets')).map((one) => one.account).sort()));
  const number = fs.readFileSync(mark, 'utf8').trim().split(' ')[1];
  const account = number ? 'master-key-' + number : 'master-key';
  const key = Buffer.from(await keytar.getPassword('com.sidelink.secrets', account), 'hex');
  const db = new Db(file);
  if (what === 'save') {
    const iv = crypto.randomBytes(16), cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const text = Buffer.concat([cipher.update('only for this check', 'utf8'), cipher.final()]);
    db.prepare("INSERT INTO apple_accounts (id, apple_id, team_id, team_name, status, password_encrypted, cookies_json, created_at) VALUES ('check', 'nobody@example.invalid', 'T', 'T', 'unauthenticated', ?, '[]', '2026-01-01T00:00:00Z')").run(Buffer.concat([iv, cipher.getAuthTag(), text]).toString('base64'));
    console.log('saved with ' + (number ? 'a key of its own' : 'the shared key'));
  } else {
    const all = Buffer.from(db.prepare("SELECT password_encrypted FROM apple_accounts WHERE id = 'check'").pluck().get(), 'base64');
    const open = crypto.createDecipheriv('aes-256-gcm', key, all.subarray(0, 16)); open.setAuthTag(all.subarray(16, 32));
    console.log((open.update(all.subarray(32), undefined, 'utf8') + open.final('utf8') === 'only for this check' ? 'opens' : 'wrong') + ' with ' + (number ? 'a key of its own' : 'the shared key'));
  }
  db.close();
})().catch((error) => { console.log('FAILS: ' + error.message); process.exit(1); });
""")
server = Server()
starter = starter_for(server, work / 'package')
PORT = 4010


def secret(what, data=DATA):
    return subprocess.run([str(own), str(parts / 'secret.cjs'), what, str(data / 'sidelink.sqlite'), str(data / '.master-key.fp')], capture_output=True, text=True, cwd=parts, env=env).stdout.strip()


def up(seconds=90, port=PORT):
    end = time.time() + seconds
    while time.time() < end:
        if answers(port): return answers(port)
        time.sleep(.3)


def with_npx(what, data=DATA, wanted='opens with the shared key', has_login=True):
    terminal = Terminal(npx(starter, '--no-open'), {**env, 'SIDELINK_DATA_DIR': str(data)} if data != DATA else env, cwd=work)
    if terminal.until(r'Start at login\? \(y/N\)|Apps renew only'): terminal.type('\r')
    check(f'{what}: npx starts', terminal.until('Apps renew only', 60), terminal.words[-900:])
    found = (answers(PORT) or {}).get('setupComplete')
    check(f'{what}: the login from before is {"there" if has_login else "gone"}', found is has_login, found)
    terminal.ctrl_c(); terminal.end(40)
    seen = secret('open', data)
    check(f'{what}: the saved password {wanted}', seen == wanted, seen)
    return terminal


log = (work / 'app.txt').open('w')
# By itself it takes any free port.
opened = subprocess.Popen([app], env={**env, 'SIDELINK_PORT': '4555'}, stdout=log, stderr=log)
is_up = up(port=4555)
check('0.8.6 runs', is_up and is_up['version'] == '0.8.6', is_up)
if not is_up: print((work / 'app.txt').read_text('utf8', 'replace')[-3000:]); print(opened.poll()); print_result()
urllib.request.urlopen(urllib.request.Request('http://127.0.0.1:4555/api/auth/setup', data=b'{"username":"owner","password":"only for this check"}', headers={'Content-Type': 'application/json'})).read()
time.sleep(2)
early = Terminal(npx(starter, '--no-open'), env, cwd=work); early.end(60); early.show()
flat = lambda terminal: re.sub(r'\s+', ' ', terminal.words)
check('npx does not start beside it, and says what to do', 'The SideLink desktop app is open, and only one of the two can run. Nothing was started.' in flat(early) and 'Quit the app, then run this again' in flat(early) and early.code == 1, early.words[-600:])
for words, says in ((['stop'], 'Quit it there'), (['remove', '--with-data'], 'Nothing was deleted')):
    seen = Terminal(npx(starter, *words), env, cwd=work); seen.end(60)
    check(f'nor does {words[0]} touch it', says in flat(seen) and answers(4555), seen.words[-400:])
if WINDOWS: subprocess.run(['taskkill', '/F', '/T', '/PID', str(opened.pid)], stdout=subprocess.DEVNULL)
else: opened.terminate()
try: opened.wait(15)
except subprocess.TimeoutExpired: opened.kill(); opened.wait(15)
time.sleep(2)
print('     made by 0.8.6:', sorted(entry.name for entry in DATA.iterdir()))
check('it has one key, the shared one', secret('list') == '["master-key"]', secret('list'))
print('    ', secret('save'))
backup = work / 'backup'
shutil.copytree(DATA, backup, ignore=shutil.ignore_patterns('Singleton*', 'lockfile', 'Cache', 'Code Cache', 'GPUCache'))

with_npx('as it is')
moved = work / 'moved é 你'
shutil.move(str(DATA), str(moved))
with_npx('moved', moved)
shutil.move(str(moved), str(DATA))

removal = Terminal(npx(starter, 'remove', '--with-data'), env, cwd=work); removal.end(90); removal.show()
check('the removal names the shared key and leaves it', 'All SideLink folders from before 0.9.0 share it, and so do their copies and backups, so it stays' in flat(removal) and secret('list') == '["master-key"]', (removal.words[-700:], secret('list')))
left = sorted(entry.name for entry in DATA.iterdir()) if DATA.exists() else []
print('     left for the desktop app:', left)
check('nothing that SideLink saved is there any more', not {'sidelink.sqlite', '.master-key.fp', 'uploads', 'programs', 'corrupt-backups', 'running.lock'} & set(left), left)
check('what is left is the window of the desktop app, and the removal names it', all(one in removal.words.replace('\n', ' ') for one in left[:3]) and ('They belong to the window of the desktop app' in flat(removal)) == ('window-state.json' in left), removal.words[-900:])
if left and 'window-state.json' not in left:
    asks = Terminal(npx(starter, '--no-open'), env, cwd=work); asks.end(60); asks.show()
    check('without the size of the window nobody can tell, and the person reads what to do', 'SideLink cannot tell whose files are in' in flat(asks) and 'If you have the SideLink desktop app, open it once and quit it' in flat(asks) and asks.code == 1, asks.words[-700:])
    shutil.rmtree(DATA)

terminal = Terminal(npx(starter, '--no-open'), env, cwd=work)
if terminal.until(r'Start at login\? \(y/N\)|Apps renew only'): terminal.type('\r')
terminal.until('Apps renew only'); terminal.ctrl_c(); terminal.end(40)
check('a new start has a key of its own', len(json.loads(secret('list') or '[]')) == 2, secret('list'))
print('    ', secret('save'))
with_npx('started new', wanted='opens with a key of its own', has_login=False)
for name in ('sidelink.sqlite-wal', 'sidelink.sqlite-shm'): (DATA / name).unlink(missing_ok=True)
later = (DATA / '.master-key.fp').read_text()
for entry in backup.glob('sidelink.sqlite*'): shutil.copy2(entry, DATA / entry.name)
with_npx('only the database back from a backup')
shutil.rmtree(DATA); shutil.copytree(backup, DATA)
with_npx('the whole folder back from a backup')

shutil.rmtree(DATA)
new = Terminal(npx(starter, '--no-open'), env, cwd=work)
if new.until(r'Start at login\? \(y/N\)|Apps renew only'): new.type('\r')
new.until('Apps renew only'); new.ctrl_c(); new.end(40)
before = set(json.loads(secret('list') or '[]'))
number = (DATA / '.master-key.fp').read_text().split()[1]
removal = Terminal(npx(starter, 'remove', '--with-data'), env, cwd=work); removal.end(90); removal.show()
check('a key of its own goes with the folder, and only that one', before - set(json.loads(secret('list') or '[]')) == {f'master-key-{number}'}, (before, secret('list')))
check('and the last words say so', 'and its folder is gone' in flat(removal), removal.words[-300:])
print_result()
