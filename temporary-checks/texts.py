"""Every text of `npx sidelink`, as a terminal shows it. Saved raw, the pictures are made from these files."""
import person
from person import *


def wipe(folder):
    """Windows keeps a file while the program of the last step is still ending."""
    for tries in range(40):
        try: return shutil.rmtree(folder)
        except PermissionError:
            if tries == 39: raise
            time.sleep(.25)


from saved import NUMBER, OWN_KEY, SHARED_KEY, WINDOW, save

person.SIZE = (60, int(os.environ.get('WIDTH') or (120 if WINDOWS else 80)))
OUT = Path(os.environ['CHECK_PICTURES'])
OUT.mkdir(parents=True, exist_ok=True)
NAME = {'darwin': 'mac', 'win32': 'windows', 'linux': 'linux'}[sys.platform]
NODE = shutil.which('node')
work = Path(tempfile.mkdtemp(prefix='texts '))
home, data, env = new_home(work / 'a', 21900 + 100 * {'32': 1, '50': 2}.get(os.environ.get('WIDTH'), 0))
server, number = Server(), 0


def keep(what, command, text):
    global number
    number += 1
    (OUT / f'{NAME}-{number:02}-{what}.json').write_text(json.dumps({'command': command, 'text': text, 'columns': person.SIZE[1]}), 'utf8')
    print(f'kept {number:02} {what}', flush=True)


def starter(folder, *about):
    packed = starter_for(*about[:1], work / folder, *about[1:])
    with tarfile.open(packed) as tar: tar.extractall(work / folder)
    return work / folder / 'package/sidelink.js'


def run(program, *words, stub=None, env=env, before=()):
    options = []
    if stub:
        file = work / f'stub {abs(hash(stub))}.cjs'
        file.write_text(stub)
        options = ['--require', str(file)]
    return Terminal([*before, NODE, *options, str(program), *words], env, cwd=work)


def say(what, program, *words, seconds=60, **more):
    terminal = run(program, *words, **more)
    terminal.end(seconds)
    keep(what, ' '.join([*more.get('before', ()), 'npx sidelink', *words]), terminal.text)
    return terminal


def begin(program, answer='\r', **more):
    terminal = run(program, '--no-open', **more)
    if answer and terminal.until(r'Start at login\? \(y/N\)', 200): terminal.type(answer)
    return terminal


def remade(version, start=None, node=None):
    target = work / f'{version}.tar.gz'
    script = work / 'remake.cjs'
    script.write_text("""const fs=require('fs'),path=require('path');const [repo,archive,version,target,start,node]=process.argv.slice(2);
const {unpack}=require(repo+'/npx/lib/unpack.js'),{pack}=require(repo+'/scripts/npx/pack.cjs');const folder=target+' folder';fs.mkdirSync(folder);
unpack(archive,folder).then(()=>{const about=path.join(folder,'package.json');fs.writeFileSync(about,JSON.stringify({...JSON.parse(fs.readFileSync(about,'utf8')),version}));
if(start)fs.copyFileSync(start,path.join(folder,'start.js'));if(node)fs.copyFileSync(node,path.join(folder,'SideLink'));return pack(folder,target);}).then(()=>fs.rmSync(folder,{recursive:true}));""")
    subprocess.run([NODE, str(script), str(HERE.parent), str(ARCHIVE), version, str(target), str(start or ''), str(node or '')], check=True)
    return starter(version, Server(target), version, target)


now = starter('now', server)
# Nothing there yet.
say('help', now, 'help')
say('stop-nothing-runs', now, 'stop')
say('login-before-the-first-start', now, 'login', 'on')
say('password-before-the-first-start', now, 'password')
say('remove-nothing-there', now, 'remove')

# The first start, with yes.
first = begin(now, answer='y\r')
check('the first start', first.until(r'needs\s+this\s+code', 120), first.words[-500:])
time.sleep(1)
half = next(found.end() for found in re.finditer(r'(\d+) of (\d+) MB', first.text) if int(found[1]) * 2 >= int(found[2]))
keep('first-start-downloading', 'npx sidelink', first.text[:half])
keep('first-start-question', 'npx sidelink', first.text[:re.search(r'\(y/N\) ?', first.text).end()])
keep('first-start-yes', 'npx sidelink', first.text)
port = int(env['SIDELINK_PORT'])
urllib.request.urlopen(urllib.request.Request(f'http://127.0.0.1:{port}/api/auth/setup', data=b'{"username":"owner","password":"only for this check"}', headers={'Content-Type': 'application/json'})).read()
say('second-start', now)
newer = remade('0.9.1')
say('second-start-with-a-newer-version', newer)
say('password-while-it-runs', now, 'password')
say('login-is-on', now, 'login')
say('login-off', now, 'login', 'off')
say('login-is-off', now, 'login')
say('login-on', now, 'login', 'on')
say('stop', now, 'stop')
first.end()
keep('the-first-window-after-stop', 'npx sidelink', first.text)

secret = run(now, 'password')
for question, answer in (('SideLink username:', 'owner'), ('New SideLink password:', 'another one for this check'), ('Confirm new password:', 'another one for this check')):
    secret.until(question); secret.type(answer + '\r')
secret.end()
keep('password', 'npx sidelink password', secret.text)
secret = run(now, 'password', 'owner')
for question, answer in (('New SideLink password:', 'one for this check'), ('Confirm new password:', 'not the same one')):
    secret.until(question); secret.type(answer + '\r')
secret.end()
keep('password-not-the-same', 'npx sidelink password owner', secret.text)

taken = socket.socket(); taken.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1); taken.bind(('0.0.0.0', port)); taken.listen()
again = Terminal(npx(work / 'now/starter.tgz', '--no-open'), env, cwd=work)
again.until(r'Apps\s+renew\s+only', 90); time.sleep(1); again.ctrl_c(); again.end()
keep('port-taken-and-ctrl-c', 'npx sidelink', again.text)
taken.close()

after = begin(newer, answer=None)
after.until(r'Apps\s+renew\s+only', 120); time.sleep(1); after.ctrl_c(); after.end()
keep('update', 'npx sidelink@latest', after.text)
say('does-not-start', newer, env={**env, 'SIDELINK_ENCRYPTION_KEY': 'short'})
refused = say('app-files-among-the-programs', newer, env={**env, 'SIDELINK_UPLOAD_DIR': str(data / 'programs/apps')})
check('app files among the programs are refused', re.search(r'other\s+files\s+have\s+their\s+place', refused.words), refused.words[-500:])
(work / 'archive').mkdir()
say('app-files-path-not-complete-and-here', newer, env={**env, 'SIDELINK_UPLOAD_DIR': 'archive'})
say('app-files-path-not-complete', newer, env={**env, 'SIDELINK_UPLOAD_DIR': 'my apps'})

# A SideLink that takes long to start, and one that ends by itself.
odd = work / 'odd.js'
odd.write_text("""const fs=require('fs'),path=require('path');const data=path.dirname(path.dirname(__dirname));const note=path.join(data,'running.json'),stop=path.join(data,'running.stop'),file=path.join(data,'running.lock');
fs.closeSync(fs.openSync(file,'a'));const lock=new (require('./node_modules/better-sqlite3'))(file);lock.exec('BEGIN EXCLUSIVE');const {dev,ino}=fs.statSync(file,{bigint:true});
if(process.env.SCENE==='ends'){process.send({page:'http://localhost:4010',takenPort:null});setTimeout(()=>{console.error('Fatal error: Error: disk I/O error');process.exit(1);},1500);}
else{fs.writeFileSync(note,JSON.stringify({id:'01234567-89ab-4cde-8f01-23456789abcd',lock:`${dev}:${ino}`,url:null,version:'0.9.2',startedBy:'npx'}));setInterval(()=>{if(!lock.open)throw new Error('the lock is gone');if(fs.existsSync(stop)&&fs.readFileSync(stop,'utf8')==='stop SideLink 01234567-89ab-4cde-8f01-23456789abcd'){fs.rmSync(note);process.send({stopping:true},()=>process.exit(0));}},400);}""")
slow = remade('0.9.2', odd)
waits = begin(slow, answer=None)
waits.until(r'is\s+still\s+starting', 120)
say('second-start-while-the-first-is-starting', slow)
stops = say('stop-while-it-is-starting', slow, 'stop')
check('a start that takes long can be stopped', 'SideLink has stopped' in re.sub(r'\s+', ' ', stops.words), stops.words[-400:])
waits.end()
keep('long-start-then-stopped', 'npx sidelink', waits.text)
ends = begin(slow, answer=None, env={**env, 'SCENE': 'ends'}); ends.end(60)
keep('ends-by-itself', 'npx sidelink', ends.text)

if MAC:
    version, arch = '22.23.1', {'arm64': 'arm64', 'x86_64': 'x64'}[os.uname().machine]
    with urllib.request.urlopen(f'https://nodejs.org/dist/v{version}/node-v{version}-darwin-{arch}.tar.gz') as answer, tarfile.open(fileobj=io.BytesIO(answer.read())) as tar:
        (work / 'node').write_bytes(tar.extractfile(f'node-v{version}-darwin-{arch}/bin/node').read())
    (work / 'node').chmod(0o755)
    subprocess.run([NODE, '-e', "require('./scripts/npx/sign-node.cjs').signNode(process.argv[1])", str(work / 'node')], check=True, cwd=HERE.parent)
    other = remade('0.9.3', node=work / 'node')
    asks = begin(other, answer=None)
    asks.until(r'Apps\s+renew\s+only', 120); time.sleep(1); asks.ctrl_c(); asks.end()
    keep('update-with-a-new-node', 'npx sidelink@latest', asks.text)
    slow = other

# Taking it away, first with the data kept.
def remove(what, answer, program=slow, **more):
    removal = run(program, 'remove', **more)
    if removal.until(r'or\s+press\s+Enter\s+to\s+keep\s+(them|it)', 60): time.sleep(.5); removal.type(answer)
    removal.end(90)
    keep(what, 'npx sidelink remove', removal.text)
remove('remove-and-keep-the-data', '\r')
(data / 'window-state.json').write_text(WINDOW)  # As the desktop app leaves it.
used = begin(now); runs = used.until(r'Apps\s+renew\s+only', 120); print('it runs' if runs else 'IT DOES NOT RUN: ' + used.words[-1500:], flush=True); time.sleep(1); used.ctrl_c(); used.end()
keep('first-start-with-data-from-before', 'npx sidelink', used.text)
remove('remove-and-delete-the-data', 'delete\r')


HOLDS = work / 'holds.cjs'
HOLDS.write_text("""const fs=require('fs'),path=require('path');const [data,note]=process.argv.slice(2),file=path.join(data,'running.lock');
if(note){const {DatabaseSync}=require('node:sqlite');fs.closeSync(fs.openSync(file,'a'));const lock=new DatabaseSync(file);lock.exec('BEGIN EXCLUSIVE');const {dev,ino}=fs.statSync(file,{bigint:true});
fs.writeFileSync(path.join(data,'running.json'),JSON.stringify({...JSON.parse(note),lock:`${dev}:${ino}`}));console.log('holds');setInterval(()=>lock.isOpen,1000);}
else require(%s).inTurn(data,()=>new Promise(()=>{console.log('holds');setInterval(()=>{},1000);}),{begins:true});""" % json.dumps(str(HERE.parent / 'npx/lib/turn.js')))
def holding(folder, note=None):
    """A program that really has the lock of the folder, as SideLink does, or the turn to change its files."""
    child = subprocess.Popen([NODE, str(HOLDS), str(folder), *([json.dumps(note)] if note else [])], env=env, stdout=subprocess.PIPE)
    child.stdout.readline()
    return child
def let_go(child): child.kill(); child.wait()


def made_up(folder, mark=None):
    save(folder)
    (folder / 'programs/0.9.0').mkdir(parents=True, exist_ok=True)
    (folder / 'programs/made-by-sidelink.txt').write_bytes(b'SideLink made this folder.\n')  # Python writes another line ending on Windows.
    if mark: (folder / '.master-key.fp').write_text(mark)
made_up(data)
say('remove-with-data', now, 'remove', '--with-data')
made_up(data)
quiet = subprocess.run([NODE, str(now), 'remove'], env=env, stdin=subprocess.DEVNULL, capture_output=True, text=True, encoding='utf8')
keep('remove-without-a-terminal', 'npx sidelink remove', quiet.stdout + quiet.stderr)
mine = work / 'my folder'
made_up(mine); (mine / 'holiday.txt').write_text('')
own = {name: value for name, value in env.items() if name != 'SIDELINK_DISABLE_KEYCHAIN'}
say('remove-from-a-folder-with-more-in-it', now, 'remove', '--with-data', env={**env, 'SIDELINK_DATA_DIR': str(mine)})
say('remove-nothing-in-that-folder', now, 'remove', '--with-data', env={**env, 'SIDELINK_DATA_DIR': str(mine)})
say('start-in-a-folder-with-other-things', now, env={**env, 'SIDELINK_DATA_DIR': str(mine)})
say('start-with-an-empty-setting', now, env={**env, 'SIDELINK_DATA_DIR': ''})
wipe(data)
made_up(data, SHARED_KEY)
say('remove-and-the-shared-key-stays', now, 'remove', '--with-data', env=own)
made_up(data, OWN_KEY); wipe(data / 'uploads')
KEY_STORE = "const c = require('child_process'), real = c.execFile; c.execFile = (name, ...rest) => (['security', 'cmdkey', 'secret-tool'].includes(name) ? setTimeout(() => rest.at(-1)({ code: %s }), 200) : real(name, ...rest));"
stays = say('remove-and-the-key-does-not-go', now, 'remove', '--with-data', env=own, stub=KEY_STORE % '1')
check('a key that does not go is named', re.search(r'The\s+key\s+to\s+the\s+deleted\s+data\s+is\s+still', stays.words), stays.words[-500:])
say('remove-tries-that-key-again', now, 'remove', env=own, stub=KEY_STORE % '1')
wipe(data); made_up(data, OWN_KEY)
# Its own program is there and runs, but the key store says no to it too.
SAYS_NO = "const c = require('child_process'); c.execFile = (_name, words, ...rest) => setTimeout(() => rest.at(-1)(words.at(-1) === \"require('keytar')\" ? null : { code: 1 }), 100);"
(data / 'programs/0.9.0' / ('node.exe' if WINDOWS else 'SideLink')).write_bytes(b'')
waits = say('remove-and-the-programs-stay-for-the-key', now, 'remove', '--with-data', env=own, stub=SAYS_NO)
# A Mac has its own program for that.
IS_MAC = sys.platform == 'darwin'
check('no programs stay on a Mac, and nothing is promised' if IS_MAC else 'the programs stay and it says so', ('its programs stay there' in re.sub(r'\s+', ' ', waits.words)) == (data / 'programs').exists() == (not IS_MAC), waits.words[-500:])
# The same with a program that is damaged. Then it goes, and nothing is promised.
wipe(data); made_up(data, OWN_KEY)
(data / 'programs/0.9.0' / ('node.exe' if WINDOWS else 'SideLink')).write_bytes(b'')
waits = say('remove-and-a-damaged-program-does-not-stay', now, 'remove', '--with-data', env=own, stub=KEY_STORE % '1')
check('a damaged program does not stay, and nothing is promised', 'programs stay' not in re.sub(r'\s+', ' ', waits.words) and not (data / 'programs').exists() and 'has noted it in the folder.' in re.sub(r'\s+', ' ', waits.words), waits.words[-500:])
wipe(data); made_up(data, OWN_KEY)
say('remove-while-a-setting-leaves-the-key-store-alone', now, 'remove', '--with-data')
wipe(data)

# The question, when the key goes with the data. Enter keeps both, so nothing real is asked.
made_up(data, OWN_KEY)
remove('remove-asks-and-copies-are-lost', '\r', program=now, env=own)
wipe(data)

# What is there is not SideLink's, or nobody can tell.
def put(folder, *names):
    for one in names: (folder / one).parent.mkdir(parents=True, exist_ok=True); (folder / one).write_text('a letter')
put(data, 'Cache/one', 'Code Cache/one', 'Local State', 'Preferences', 'Network/one', 'blob_storage/one')
say('start-where-another-program-called-sidelink-is', now)
(data / 'window-state.json').write_text(WINDOW); save(data)
say('remove-leaves-the-window-of-the-desktop-app', now, 'remove', '--with-data')
wipe(data)
made_up(data, SHARED_KEY); put(data, 'running.json')
say('start-where-a-name-is-taken', now)
(data / 'running.json').unlink(); put(data, 'uploads/family.jpg')
say('remove-leaves-a-photo-among-the-app-files', now, 'remove', '--with-data')
wipe(data)
(data / 'corrupt-backups').mkdir(parents=True); save(work / 'damaged'); shutil.move(str(work / 'damaged/sidelink.sqlite'), str(data / 'corrupt-backups/sidelink.sqlite.2026-12-31T10-00-00-000Z'))
step = begin(now); step.end(120); keep('start-with-only-a-damaged-database', 'npx sidelink', step.text)
remove('remove-only-a-damaged-database', 'delete\r', program=now)
if data.exists(): wipe(data)
made_up(data, OWN_KEY); (data / 'sidelink.sqlite').write_text('zeros'); wipe(data / 'programs')
say('remove-with-a-database-that-nobody-can-read', now, 'remove', '--with-data')
wipe(data)
made_up(data, OWN_KEY); save(data); (data / 'sidelink.sqlite').rename(data / 'sidelink.sqlite.deleted')
say('remove-goes-on-where-it-was-cut-off', now, 'remove')
if data.exists(): wipe(data)
(data / '.master-key.fp').parent.mkdir(parents=True); (data / '.master-key.fp').write_text(OWN_KEY)
remove('remove-when-only-the-key-is-left', '\r', program=now)
wipe(data)

# The start at login belongs to another folder.
other = work / 'another folder'
made_up(other); (other / 'programs/current').write_text('0.9.0'); (other / 'programs/0.9.0/start.js').write_text(''); (other / 'programs/0.9.0' / ('node.exe' if WINDOWS else 'SideLink')).write_text('')
made_up(data); shutil.copytree(other / 'programs', data / 'programs', dirs_exist_ok=True)
Terminal([NODE, str(now), 'login', 'on'], {**env, 'SIDELINK_DATA_DIR': str(other)}, cwd=work).end(30)
say('login-of-another-folder', now, 'login')
say('login-on-while-another-folder-has-it', now, 'login', 'on')
Terminal([NODE, str(now), 'login', 'off'], {**env, 'SIDELINK_DATA_DIR': str(other)}, cwd=work).end(30)
wipe(data)

# A renewal from a terminal holds the folder.
made_up(data)
renewal = holding(data, {'id': '11111111-89ab-4cde-8f01-23456789abcd', 'url': None, 'version': '0.9.0', 'startedBy': 'renewal'})
say('start-while-an-app-is-renewed', now)
say('stop-while-an-app-is-renewed', now, 'stop')
say('remove-while-an-app-is-renewed', now, 'remove', '--with-data')
let_go(renewal)
wipe(data)

# The desktop app runs. A stand-in answers at its address, and the note says what the app writes there.
class App(http.server.BaseHTTPRequestHandler):
    version, number = '0.8.9', '22222222-89ab-4cde-8f01-23456789abcd'
    def log_message(self, *_): pass
    def do_GET(self):
        body = json.dumps({'ok': True, 'data': {'version': self.version, 'setupComplete': True, **({'runningId': self.number} if self.number else {})}}).encode()
        self.send_response(200); self.send_header('Content-Length', str(len(body))); self.end_headers(); self.wfile.write(body)
app = http.server.ThreadingHTTPServer(('127.0.0.1', port), App)
threading.Thread(target=app.serve_forever, daemon=True).start()
made_up(data)
desktop = holding(data, {'id': App.number, 'url': f'http://127.0.0.1:{port}', 'version': '0.8.9', 'startedBy': 'desktop'})
say('the-desktop-app-runs', now)
say('the-desktop-app-runs-and-this-is-newer', newer)
say('stop-while-the-desktop-app-runs', now, 'stop')
say('remove-with-data-while-the-desktop-app-runs', now, 'remove', '--with-data')
let_go(desktop)
if WINDOWS:
    import ctypes
    kept = ctypes.windll.kernel32.CreateFileW(str(data / 'lockfile'), 0x40000000, 1, None, 2, 0x04000000, None)  # As Electron does it.
else: (data / 'SingletonLock').symlink_to(f'computer-{os.getpid()}')
say('an-older-desktop-app-runs', now)
say('stop-while-an-older-desktop-app-runs', now, 'stop')
say('remove-with-data-while-an-older-desktop-app-runs', now, 'remove', '--with-data')
if WINDOWS: ctypes.windll.kernel32.CloseHandle(kept)
app.shutdown(); app.server_close()
shutil.rmtree(data, ignore_errors=True)
if MAC:
    # The key store does not answer. Nothing real is asked here.
    made_up(data, OWN_KEY)
    waits = say('remove-while-the-key-store-waits', now, 'remove', '--with-data', env=own, stub=KEY_STORE % "'ETIMEDOUT'")
    check('a key store that waits is explained', 'choose Deny' in waits.words, waits.words[-500:])
    shutil.rmtree(data, ignore_errors=True)

# What can go wrong. Each leaves nothing.
def fails(what, way='good', **more):
    server.way = way
    say(what, now, seconds=90, **more)
    server.way = 'good'
    if data.exists() and what != 'broken-download': wipe(data)
fails('wrong-file', 'wrong')
fails('no-connection', 'gone')
fails('server-is-busy', 'busy')
fails('file-too-large', 'large')
fails('broken-download', 'cut')
shutil.rmtree(data, ignore_errors=True)
fails('no-room', stub="require('fs').statfsSync = () => ({ bavail: 20000, bsize: 4096 });")
window = holding(data)
say('another-window-installs', now)
let_go(window)
wipe(data)
fails('a-mistake-in-sidelink', stub="require('os').homedir = () => { throw new TypeError('made up for this picture'); };")
if not MAC: fails('another-kind-of-computer', stub="Object.defineProperty(process, 'arch', { value: 'riscv64' });")
if MAC: fails('older-macos', stub="require('os').release = () => '20.6.0';")
if NAME == 'linux': fails('older-linux', stub="Object.defineProperty(process, 'report', { value: { getReport: () => ({ header: { glibcVersionRuntime: '2.35' } }) } });")
if not WINDOWS: say('sudo', now, before=('sudo',))
print_result()
