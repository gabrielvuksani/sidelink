"""The desktop app and npx sidelink on one computer: desktop.py old|new <the program of the app>"""
from person import *

which, app = sys.argv[1], sys.argv[2]
HOME = Path.home()
DATA = {'darwin': HOME / 'Library/Application Support/sidelink', 'win32': Path(os.environ.get('APPDATA', '')) / 'sidelink', 'linux': HOME / '.config/sidelink'}[sys.platform]
PICTURES = Path(os.environ['CHECK_PICTURES'])
env = {name: value for name, value in os.environ.items() if not name.startswith('SIDELINK_')}
env['SIDELINK_SKIP_AUTO_UPDATER'] = '1'
server = Server(port=8765)


def picture(name):
    target = PICTURES / f'{which}-{name}.png'
    if MAC: subprocess.run(['screencapture', '-x', str(target)])
    elif WINDOWS: subprocess.run(['powershell', '-NoProfile', '-Command', f"Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $s=[Windows.Forms.Screen]::PrimaryScreen.Bounds; $b=New-Object Drawing.Bitmap $s.Width,$s.Height; [Drawing.Graphics]::FromImage($b).CopyFromScreen(0,0,0,0,$b.Size); $b.Save('{target}')"])
    else: subprocess.run(['import', '-window', 'root', str(target)])


def sidelink(*words):
    return Terminal(npx(STARTER, *words), env, cwd=tempfile.gettempdir())


flat = lambda terminal: re.sub(r'\s+', ' ', terminal.words)


def open_app():
    log = open(PICTURES / f'{which}-app.txt', 'a')
    # By itself 0.8.6 takes any free port.
    return subprocess.Popen([app], env={**env, 'SIDELINK_PORT': '4010'} if which == 'old' else env, stdout=log, stderr=log)


def quit_app(process):
    if WINDOWS: subprocess.run(['taskkill', '/F', '/T', '/PID', str(process.pid)], stdout=subprocess.DEVNULL)
    else: process.terminate()
    try: process.wait(15)
    except subprocess.TimeoutExpired:
        print('     the app did not quit within 15 seconds, so it was ended')
        process.kill()
        process.wait(15)


def is_up(seconds=90):
    end = time.time() + seconds
    while time.time() < end:
        if answers(4010): return answers(4010)
        time.sleep(.3)


def is_down(seconds=20):
    end = time.time() + seconds
    while time.time() < end:
        if not answers(4010): return True
        time.sleep(.3)


if which == 'new' and MAC:
    # On the data of the app macOS asks for the key first, and nobody can answer here. So once the other way round.
    first = sidelink('--no-open')
    if first.until(r'Start at login\? \(y/N\)', 240): first.type('\r')
    check('npx starts on a clean Mac', first.until('Apps renew only', 90))
    # One of the part before can still be open. The app must not add another.
    pictures_of('SecurityAgent', 'new-0-key-question-before')
    opened = open_app()
    time.sleep(12)
    pictures_of('SideLink', 'new-0-message')
    pictures_of('SecurityAgent', 'new-0-key-question-after')
    count = lambda when: len(list(PICTURES.glob(f'new-0-key-question-{when}-*.png')))
    check('the app does not ask for the key', count('before') == count('after'), (count('before'), count('after')))
    picture('0-app-while-npx-runs')
    check('the app starts nothing beside npx', (answers(4010) or {}).get('node') == 'v22.24.0' and not answers(4011), answers(4010))
    quit_app(opened)
    first.ctrl_c()
    first.end()
    removal = sidelink('remove', '--with-data')
    removal.end(60)
    # The app was opened, so what its window makes is there. All else is gone, and the removal names each.
    left = sorted(one.name for one in DATA.iterdir()) if DATA.exists() else []
    check('all of SideLink gone before the next part, and the rest named', not {'sidelink.sqlite', 'sidelink.sqlite-wal', 'sidelink.sqlite-shm', 'sidelink.sqlite.deleted', '.master-key.fp', 'uploads', 'programs', 'corrupt-backups', 'running.lock', 'running.lock-journal', 'running.json', 'running.stop', 'apple-identity.json'} & set(left) and all(one in flat(removal) for one in left), (left, removal.words[-900:]))

opened = open_app()
check('the app runs', is_up())
if not answers(4010)['setupComplete']:
    urllib.request.urlopen(urllib.request.Request('http://127.0.0.1:4010/api/auth/setup', data=b'{"username":"owner","password":"only for this check"}', headers={'Content-Type': 'application/json'})).read()
time.sleep(3)
picture('1-app')
print('The data folder of the app:', DATA, sorted(entry.name for entry in DATA.iterdir()) if DATA.exists() else 'NOT THERE')
second = sidelink('--no-open')
second.end(60)
second.show()
if which == 'new': check('npx starts nothing beside the app', 'already runs on this computer' in second.words and second.code == 0, second.code)
else: check('npx starts nothing beside the older app, and says what to do', 'The SideLink desktop app is open, and only one of the two can run' in flat(second) and second.code == 1, second.code)
if which == 'new': check('and names it', 'as the desktop app' in second.words)
stop = sidelink('stop')
stop.end(60)
stop.show()
check('npx does not stop the app', 'Quit it there' in flat(stop) and answers(4010))
removal = sidelink('remove', '--with-data')
removal.end(60)
removal.show()
check('npx deletes no data under a running app', 'Nothing was deleted' in removal.words and (DATA / 'sidelink.sqlite').exists())
quit_app(opened)
check('the app has ended', is_down())

first = sidelink('--no-open')
if first.until(r'Start at login\? \(y/N\)', 240): first.type('\r')
time.sleep(16 if MAC else 1)
picture('2-npx-on-the-data-of-the-app')
if MAC: pictures_of('SecurityAgent', f'{which}-2-key-question')
is_open = first.until('Apps renew only', 60)
first.show()
if MAC and not is_open:
    print('macOS asked for the key, and nobody answered. SideLink said the above.')
    check('SideLink says what macOS wants', 'If macOS says that SideLink wants to use com.sidelink.secrets' in flat(first))
    check('and waits for the answer, also after more than a minute', first.reader.is_alive(), first.words[-600:])
    another = sidelink('--no-open')
    another.end(60)
    another.show()
    check('a second start says that it is starting', 'is already starting' in another.words and another.code == 0, another.code)
    stop = sidelink('stop')
    stop.end(60)
    stop.show()
    first.end(20)
    first.show()
    check('stop ends it, although macOS still asks', 'SideLink has stopped' in stop.words and 'SideLink has stopped' in first.words and first.code == 0 and not still_there(), (first.code, still_there()))
    first = sidelink('--no-open')
    first.until('Starting SideLink', 60)
    time.sleep(4)
else:
    check('npx starts on the data of the app', is_open and is_up(), first.words[-600:])
    check('with the login made in the app', (answers(4010) or {}).get('setupComplete'), answers(4010))
if which == 'new' and is_open:
    opened = open_app()
    time.sleep(12)
    picture('3-app-while-npx-runs')
    if MAC: pictures_of('SideLink', f'{which}-3-message')
    check('the app starts nothing beside npx', (answers(4010) or {}).get('node') == 'v22.24.0' and not answers(4011), answers(4010))
    # What the message of the app says: stop the other one first.
    stop = sidelink('stop'); stop.end(60); stop.show()
    check('and that stop works while the message is open', 'SideLink has stopped' in stop.words and stop.code == 0 and is_down(), stop.code)
    quit_app(opened)
if is_open and first.reader.is_alive():
    first.ctrl_c()
    first.end()
removal = sidelink('remove')
removal.until('or press Enter to keep them', 60)
removal.type('\r')
removal.end()
removal.show()
check('remove says that the app uses the data too', 'The SideLink desktop app uses them too' in removal.words)
if MAC and not is_open: first.end(20)
check('remove leaves nothing running and no programs', not still_there() and not (DATA / 'programs').exists(), still_there())
if which == 'new':
    # The older one cannot read what the newer one saved, so people update it first. The docs say so.
    opened = open_app()
    check('the app works as before', is_up() and answers(4010)['setupComplete'])
    quit_app(opened)
    is_down()
if which == 'new' and not MAC:
    # "Reset SideLink" takes the data and its key, and leaves the programs of npx with their start at login.
    again = sidelink('--no-open')
    if again.until(r'Start at login\? \(y/N\)', 240): again.type('y\r')
    again.until('Apps renew only', 90); again.ctrl_c(); again.end()
    is_down()
    mark = (DATA / '.master-key.fp').read_text()
    # Files of somebody else in the folders of the window. Electron empties some of them by itself, and those nobody may choose.
    theirs = [DATA / name / 'mine.txt' for name in ('Cache', 'Code Cache', 'Local Storage', 'Session Storage', 'Network', 'Dictionaries')]
    for one in theirs: one.parent.mkdir(exist_ok=True); one.write_text('a letter')
    opened = subprocess.Popen([app, '--sidelink-reset-fresh'], env=env)
    check('after the reset SideLink starts as new', is_up() and answers(4010)['setupComplete'] is False, answers(4010))
    check('with another key', (DATA / '.master-key.fp').read_text() != mark and account_of(DATA).startswith('master-key-'), account_of(DATA))
    check('files of somebody else in the folders of the window are still there', all(one.read_text() == 'a letter' for one in theirs if one.exists()) and all(one.exists() for one in theirs), [str(one) for one in theirs if not one.exists()])
    check('the programs of npx are still there', list((DATA / 'programs').glob('*/start.js')) and (DATA / 'programs/current').exists())
    status = sidelink('login'); status.end(60)
    check('and so is their start at login', 'starts by itself' in status.words, status.words)
    quit_app(opened)
    is_down()
    # A reset that cannot delete everything: a folder nobody may read, or a file that another program has open.
    urge = DATA / '.pymobiledevice3'; urge.mkdir(exist_ok=True); stays = urge / ('0a' * 20 + '.plist'); stays.write_text('<?xml version="1.0"?>\n<plist version="1.0">\n<dict>\n\t<key>HostID</key>\n\t<string>made up</string>\n</dict>\n</plist>\n')
    (DATA / 'sidelink.sqlite').exists() or check('there is a database before the second reset', False)
    mark = (DATA / '.master-key.fp').read_text()
    if WINDOWS:
        import ctypes
        ctypes.windll.kernel32.CreateFileW.restype = ctypes.c_void_p
        held = ctypes.windll.kernel32.CreateFileW(str(stays), 0x80000000, 1, None, 3, 0, None)
    else: urge.chmod(0o500)
    log = open(PICTURES / f'{which}-reset.txt', 'w')
    opened = subprocess.Popen([app, '--sidelink-reset-fresh'], env=env, stdout=log, stderr=log)
    time.sleep(15)
    picture('4-reset-that-left-something')
    check('it waits with what it has to say', opened.poll() is None and not answers(4010), (opened.poll(), answers(4010)))
    if WINDOWS: ctypes.windll.kernel32.CloseHandle(ctypes.c_void_p(held))
    else: urge.chmod(0o700)
    for _ in range(3):
        if WINDOWS: subprocess.run(['powershell', '-NoProfile', '-Command', "$s = New-Object -ComObject WScript.Shell; $null = $s.AppActivate('SideLink did not delete everything'); Start-Sleep -Milliseconds 400; $s.SendKeys('{ENTER}')"])
        else: subprocess.run('for w in $(xdotool search --onlyvisible --name "" 2>/dev/null); do xdotool windowfocus $w key --window $w Return 2>/dev/null; done; xdotool key Return', shell=True)
        if is_up(12): break
    check('and then it starts all the same', is_up() and answers(4010)['setupComplete'] is False, (opened.poll(), (PICTURES / f'{which}-reset.txt').read_text('utf8', 'replace')[-500:]))
    check('with the key from before', (DATA / '.master-key.fp').read_text() == mark)
    check('what it could not delete is still there', stays.exists())
    quit_app(opened)
    is_down()
    # A file that the database does not know stays, and the person hears of it.
    mine = DATA / 'uploads/family.jpg'; mine.parent.mkdir(exist_ok=True); mine.write_text('a photo')
    opened = subprocess.Popen([app, '--sidelink-reset-fresh'], env=env, stdout=log, stderr=log)
    time.sleep(15)
    picture('5-reset-that-left-a-photo')
    for _ in range(3):
        if WINDOWS: subprocess.run(['powershell', '-NoProfile', '-Command', "$s = New-Object -ComObject WScript.Shell; $null = $s.AppActivate('SideLink did not delete everything'); Start-Sleep -Milliseconds 400; $s.SendKeys('{ENTER}')"])
        else: subprocess.run('for w in $(xdotool search --onlyvisible --name "" 2>/dev/null); do xdotool windowfocus $w key --window $w Return 2>/dev/null; done; xdotool key Return', shell=True)
        if is_up(12): break
    check('a photo among the app files stays, and SideLink starts as new with another key', is_up() and mine.read_text() == 'a photo' and not stays.exists() and (DATA / '.master-key.fp').read_text() != mark, (stays.exists(), (PICTURES / f'{which}-reset.txt').read_text('utf8', 'replace')[-500:]))
    mine.unlink()
    # Somebody keeps the database on another disk. Then the reset deletes nothing and says why.
    quit_app(opened); is_down()
    mark = (DATA / '.master-key.fp').read_text()
    linked, real = DATA / 'sidelink.sqlite', DATA.parent / 'on another disk.sqlite'; linked.rename(real); linked.symlink_to(real)
    opened = subprocess.Popen([app, '--sidelink-reset-fresh'], env=env, stdout=log, stderr=log)
    time.sleep(15)
    picture('7-reset-that-deletes-nothing')
    check('a reset that cannot delete the database waits with what it has to say', opened.poll() is None and not answers(4010), (opened.poll(), answers(4010)))
    for _ in range(3):
        if WINDOWS: subprocess.run(['powershell', '-NoProfile', '-Command', "$s = New-Object -ComObject WScript.Shell; $null = $s.AppActivate('SideLink deleted nothing'); Start-Sleep -Milliseconds 400; $s.SendKeys('{ENTER}')"])
        else: subprocess.run('for w in $(xdotool search --onlyvisible --name "" 2>/dev/null); do xdotool windowfocus $w key --window $w Return 2>/dev/null; done; xdotool key Return', shell=True)
        if is_up(12): break
    check('and then it goes on with the same data and the same key', is_up() and linked.is_symlink() and real.exists() and (DATA / '.master-key.fp').read_text() == mark, sorted(one.name for one in DATA.iterdir()))
    quit_app(opened); is_down(); linked.unlink(); real.rename(linked)
    opened = open_app(); is_up()
    # The system ends the app in the middle of a reset. What is there then is the database under its other name.
    urllib.request.urlopen(urllib.request.Request('http://127.0.0.1:4010/api/auth/setup', data=b'{"username":"owner","password":"only for this check"}', headers={'Content-Type': 'application/json'})).read()
    quit_app(opened)
    is_down()
    for how in ('the app', 'npx'):
        mark = (DATA / '.master-key.fp').read_text()
        (DATA / 'sidelink.sqlite').rename(DATA / 'sidelink.sqlite.deleted')
        if how == 'the app': opened = open_app()
        else:
            again = sidelink('--no-open')
            if again.until(r'Start at login\? \(y/N\)|Apps renew only', 240): again.type('\r')
        check(f'a reset that was cut off is finished by {how}, which starts as new', is_up() and answers(4010)['setupComplete'] is False and not (DATA / 'sidelink.sqlite.deleted').exists() and (DATA / '.master-key.fp').read_text() != mark, (answers(4010), sorted(one.name for one in DATA.iterdir())))
        if how == 'the app': quit_app(opened)
        else: again.ctrl_c(); again.end()
        is_down()
if which == 'new' and sys.platform == 'linux':
    # A computer without any key store. Nothing is locked with an entry from one, so a reset has nothing to say about it.
    sidelink('remove', '--with-data').end(60)
    bus, env['DBUS_SESSION_BUS_ADDRESS'] = env.get('DBUS_SESSION_BUS_ADDRESS'), 'unix:path=/tmp/nobody-is-here'
    opened = open_app()
    check('without a key store the app runs', is_up(), answers(4010))
    for turn in (1, 2, 3):
        quit_app(opened); is_down()
        mark = (DATA / '.master-key.fp').read_text()
        check(f'its note says so before reset {turn}', re.fullmatch(r'[0-9a-f]{64} none [0-9a-f-]{36}', mark) is not None, mark)
        with open(PICTURES / 'new-without-key-store.txt', 'a') as told: opened = subprocess.Popen([app, '--sidelink-reset-fresh'], env=env, stdout=told, stderr=told)
        check(f'without a key store, reset {turn} has nothing to tell and SideLink starts as new', is_up(60) and answers(4010)['setupComplete'] is False, (opened.poll(), (PICTURES / 'new-without-key-store.txt').read_text('utf8', 'replace')[-500:]))
        if turn == 1: picture('6-reset-without-a-key-store')
    quit_app(opened); is_down()
    last = sidelink('remove', '--with-data'); last.end(60); last.show()
    check('nor has the removal', last.code == 0 and 'key store' not in flat(last) and not (DATA / '.master-key.fp').exists(), last.words[-500:])
    if bus is None: del env['DBUS_SESSION_BUS_ADDRESS']
    else: env['DBUS_SESSION_BUS_ADDRESS'] = bus
    opened = open_app(); check('the app starts once more', is_up()); quit_app(opened); is_down()
if which == 'new' and MAC:
    # Nobody can answer the question about the key here. So these resets are without the key store.
    sidelink('remove', '--with-data').end(150)
    env['SIDELINK_DISABLE_KEYCHAIN'] = '1'
    opened = open_app()
    check('the app runs without the key store', is_up(), answers(4010))
    theirs = DATA / 'Cache/mine.txt'; theirs.parent.mkdir(exist_ok=True); theirs.write_text('a letter')
    for how in ('asked for', 'cut off'):
        urllib.request.urlopen(urllib.request.Request('http://127.0.0.1:4010/api/auth/setup', data=b'{"username":"owner","password":"only for this check"}', headers={'Content-Type': 'application/json'})).read()
        quit_app(opened); is_down()
        if how == 'asked for': opened = subprocess.Popen([app, '--sidelink-reset-fresh'], env=env)
        else:
            (DATA / 'sidelink.sqlite').rename(DATA / 'sidelink.sqlite.deleted')
            opened = open_app()
        check(f'after a reset that was {how} SideLink starts as new', is_up(60) and answers(4010)['setupComplete'] is False and not (DATA / 'sidelink.sqlite.deleted').exists() and theirs.read_text() == 'a letter', sorted(one.name for one in DATA.iterdir()))
    quit_app(opened); is_down()
removal = sidelink('remove', '--with-data')
removal.end(60)
removal.show()
left = sorted(entry.name for entry in DATA.iterdir()) if DATA.exists() else []
print('     left for the desktop app:', left)
check('all that SideLink saved is gone', not {'sidelink.sqlite', '.master-key.fp', 'uploads', 'programs', 'corrupt-backups', 'running.lock'} & set(left), left)
check('the window of the app stays, and is named', 'window-state.json' in left and 'They belong to the window of the desktop app' in flat(removal), (left, removal.words[-600:]))
again = sidelink('--no-open')
if again.until(r'Start at login\? \(y/N\)|Apps renew only', 240): again.type('\r')
check('and npx starts again in that folder', again.until('Apps renew only', 90), again.words[-600:]); again.ctrl_c(); again.end()
sidelink('remove', '--with-data').end(60)
check('and goes again, with the window as it was', sorted(entry.name for entry in DATA.iterdir()) == left, sorted(entry.name for entry in DATA.iterdir()))
print_result()
