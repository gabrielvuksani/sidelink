"""The desktop app and the web server while macOS waits for an answer about the key: hangs.py <the program of the app> <the unpacked download>"""
from person import *

app, parts = sys.argv[1], Path(sys.argv[2])
DATA, PICTURES = Path.home() / 'Library/Application Support/sidelink', Path(os.environ['CHECK_PICTURES'])
env = {name: value for name, value in os.environ.items() if not name.startswith('SIDELINK_')}
env['SIDELINK_SKIP_AUTO_UPDATER'] = '1'
server = Server(port=8765)
sidelink = lambda *words: Terminal(npx(STARTER, *words), env, cwd=tempfile.gettempdir())
web = lambda out: subprocess.Popen([shutil.which('node'), 'dist/server/index.js'], cwd=parts, env={**env, 'SIDELINK_DATA_DIR': str(DATA)}, stdout=out.open('w'), stderr=subprocess.STDOUT)


def open_app(): return subprocess.Popen([app], env=env, stdout=(PICTURES / 'hangs-app.txt').open('a'), stderr=subprocess.STDOUT)
def is_up(seconds=60):
    end = time.time() + seconds
    while time.time() < end:
        if answers(4010): return True
        time.sleep(.3)
    return False
def ends(process, seconds=10):
    began = time.time()
    try: process.wait(seconds)
    except subprocess.TimeoutExpired:
        process.kill(); process.wait()
        return False
    print(f'     ended after {time.time() - began:.1f} seconds with {process.returncode}', flush=True)
    return True
def keys():
    """The names of SideLink's keys in the key store, without the keys."""
    every = subprocess.run(['security', 'dump-keychain'], capture_output=True, text=True, errors='replace', timeout=30).stdout.split('keychain: ')
    return sorted(re.search(r'"acct"<blob>="?([^"\n]*)', one)[1] for one in every if '"com.sidelink.secrets"' in one)
def count(pattern): return len(list(PICTURES.glob(pattern)))


print(subprocess.run(['codesign', '-dv', str(Path(app).parents[2])], capture_output=True, text=True).stderr)
before = keys(); print('     keys from before:', before)
check('only the shared key of the older app can be there', before in ([], ['master-key']), before)
first = sidelink('--no-open')
if first.until(r'Start at login\? \(y/N\)', 240): first.type('\r')
check('npx makes the key', first.until('Apps renew only', 90)); first.ctrl_c(); first.end()
print('     keys now:', keys())
check('it is a key of its own', len(keys()) == len(before) + 1 and any(re.fullmatch(r'master-key-[0-9a-f-]{36}', one) for one in keys()), keys())

opened = open_app(); time.sleep(20)
pictures_of('SecurityAgent', 'hangs-key-question'); subprocess.run(['screencapture', '-x', str(PICTURES / 'hangs-1-hint.png')])
check('the app waits while macOS asks', opened.poll() is None and not answers(4010) and count('hangs-key-question-*.png') > 0)
opened.terminate()
check('and can be quit meanwhile', ends(opened))
check('it leaves no note that it runs', not (DATA / 'running.json').exists())

opened = open_app(); time.sleep(45)
pictures_of('SideLink', 'hangs-window')
check('the app still waits after 45 seconds, and shows no error', opened.poll() is None and count('hangs-window-*.png') == 0, count('hangs-window-*.png'))
if answer_macos('Deny'):
    time.sleep(3); pictures_of('SideLink', 'hangs-denied')
    pressed = subprocess.run(['osascript', '-e', f'tell application "System Events" to tell (first process whose unix id is {opened.pid}) to click button 1 of window 1'], capture_output=True, text=True)
    print('     the button of its message:', (pressed.stdout or pressed.stderr).strip())
    check('after Deny it says so and ends', ends(opened))
else:
    opened.terminate(); check('and can be quit then too', ends(opened))

removal = sidelink('remove', '--with-data'); began = time.time(); close_the_question_if_asked(removal); removal.end(180); removal.show(); print(f'     the removal took {time.time() - began:.0f} seconds')
check('the key is gone, and only that one', keys() == before, keys())
opened = open_app(); check('the app makes a key of its own', is_up()); time.sleep(3); opened.terminate(); check('and quits when all is well', ends(opened, 20))
try: print('     the app run as Node by another program:', subprocess.run([app, '-e', READ_KEY, str(Path(app).parents[1] / 'Resources/app.asar/node_modules/keytar')], env={**env, 'ELECTRON_RUN_AS_NODE': '1'}, capture_output=True, text=True, timeout=15).stdout.strip())
except subprocess.TimeoutExpired: print('     the app run as Node by another program: macOS asks')

out = PICTURES / 'hangs-web.txt'
serving = web(out); time.sleep(45)
check('the web server waits, and says what to do', serving.poll() is None and 'Always Allow' in out.read_text(), out.read_text())
serving.send_signal(signal.SIGINT)
check('and Ctrl+C ends it', ends(serving))
print(out.read_text())
removal = sidelink('remove', '--with-data'); close_the_question_if_asked(removal); removal.end(180); removal.show()
left = sorted(os.listdir(DATA)) if DATA.exists() else []
said = ' '.join(removal.words.split())
# The app was open here, so what its window makes stays, and the removal names each.
check('all of SideLink gone, but the shared key, and the window of the app is named', not {'sidelink.sqlite', 'sidelink.sqlite-wal', 'sidelink.sqlite-shm', 'sidelink.sqlite.deleted', '.master-key.fp', 'uploads', 'programs', 'corrupt-backups', 'running.lock', 'running.lock-journal', 'running.json', 'running.stop', 'apple-identity.json'} & set(left) and all(one in said for one in left) and 'They belong to the window of the desktop app' in said and keys() == before, (left, keys(), said[-900:]))
print_result()
