"""What the third review found, as a person meets it: third.py <scene>. Every scene has a new home, so they run side by side."""
import person
from saved import save
from person import *

person.SIZE = (60, int(os.environ.get('WIDTH') or 80))
SCENES = ['typed', 'still', 'copied', 'silent', 'oldapp', 'missing', 'password', 'room']
name = sys.argv[1]
work = Path(tempfile.mkdtemp(prefix=f'{name} '))
port = 26000 + 25 * SCENES.index(name) + 300 * (person.SIZE[1] < 80)
home, data, env = new_home(work, port)
programs = data / 'programs'
server = Server()
starter = starter_for(server, work / 'package')
OUT = Path(os.environ['CHECK_PICTURES'])
OUT.mkdir(parents=True, exist_ok=True)
SYSTEM_NAME = {'darwin': 'mac', 'win32': 'windows', 'linux': 'linux'}[sys.platform]
count = 0


def flat(terminal): return re.sub(r'\s+', ' ', terminal.words)


def keep(what, words, terminal):
    global count
    count += 1
    terminal.show()
    command = ' '.join(['npx sidelink', *map(str, words)])
    (OUT / f'{SYSTEM_NAME}-{name}-{count}-{what}.json').write_text(json.dumps({'command': command, 'text': terminal.text, 'columns': person.SIZE[1]}), 'utf8')


def run(*words, settings=env, seconds=90):
    terminal = Terminal(npx(starter, *words), settings, cwd=work)
    terminal.end(seconds)
    return terminal


def begin(settings=env):
    terminal = Terminal(npx(starter, '--no-open'), settings, cwd=work)
    if terminal.until(r'Start at login\? \(y/N\)'): terminal.type('\r')
    check('it runs', terminal.until('Apps renew only'), terminal.words[-600:])
    return terminal


def finish(terminal, folder=None):
    terminal.ctrl_c()
    terminal.end()
    # On Windows npx gives the prompt back while SideLink still closes its files.
    until = time.time() + 20
    while ((folder or data) / 'running.json').exists() and time.time() < until: time.sleep(.2)


def programs_with(words):
    """The numbers of the programs whose command has all of these words."""
    if WINDOWS:
        seen = subprocess.run(['powershell', '-NoProfile', '-Command', 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.CommandLine)" }'], capture_output=True).stdout.decode('utf8', 'replace')
    else: seen = subprocess.run(['ps', '-axww', '-o', 'pid=,command='], capture_output=True).stdout.decode('utf8', 'replace')
    return [int(line.split()[0]) for line in seen.splitlines() if line.strip() and all(word in line for word in words) and 'powershell' not in line]


def stand_still(number, is_still):
    """Ctrl+Z, or a computer that is far too busy. The whole program stands still."""
    if not WINDOWS: return os.kill(number, signal.SIGSTOP if is_still else signal.SIGCONT)
    import ctypes
    handle = ctypes.windll.kernel32.OpenProcess(0x0800, False, number)
    getattr(ctypes.windll.ntdll, 'NtSuspendProcess' if is_still else 'NtResumeProcess')(handle)
    ctypes.windll.kernel32.CloseHandle(handle)


def server_of(folder):
    """The SideLink of this folder. Windows writes é in another way, so look for the end of its path."""
    found = programs_with(['programs', 'start.js', work.name.split(' ')[-1]])
    check('its server was found', len(found) == 1, found)
    return found[0]


def saved(folder):
    save(folder, {'0a' * 16: 'an app'})


def typed():
    """N3-08: a folder behind the command, and options with a mistake in them."""
    usual, other = data, work / 'the old one'
    saved(usual); saved(other)
    before = files_in(usual), files_in(other)
    for what, words in {'a-folder-behind-remove': ['remove', str(other), '--with-data'], 'a-misspelled-option': ['remove', '--with-dta'], 'a-folder-behind-stop': ['stop', str(other)], 'a-word-nobody-knows': ['uninstall']}.items():
        seen = run(*words); keep(what, words, seen)
        check(f'{what}: says it does not know that, and ends with an error', 'does not know "' in flat(seen) and 'Nothing was changed.' in flat(seen) and seen.code == 1, (seen.code, seen.words))
        check(f'{what}: both folders are as they were', (files_in(usual), files_in(other)) == before)
    keep('help', ['help'], run('help'))
    removal = run('remove', '--with-data', settings={**env, 'SIDELINK_DATA_DIR': str(other)})
    check('with the setting it is the right folder', not other.exists() and files_in(usual) == before[0], removal.words[-400:])


def still():
    """N3-04: a removal stands still at its question, and somebody installs meanwhile."""
    saved(data)
    asks = Terminal(npx(starter, 'remove'), env, cwd=work)
    check('the removal asks', asks.until('or press Enter to keep them', 60), asks.words[-400:])
    ticket = next(data.glob('window-*'))
    number = int(ticket.name.split('-')[1])
    stand_still(number, True)
    time.sleep(7)
    other = run('--no-open'); keep('another-window-stands-still', [], other)
    check('the other window waits for it, however long it stands still', 'Another window is changing SideLink right now: it installs, removes or sets something. Finish there or close that window' in flat(other) and other.code == 1, (other.code, other.words))
    check('and brings nothing', server.asked == [] and not list(programs.glob('[0-9]*')), (server.asked, files_in(programs)))
    stand_still(number, False)
    asks.type('\r'); asks.end()
    check('the removal goes on as if nothing was', asks.code == 0 and (data / 'sidelink.sqlite').exists() and not programs.exists(), (asks.code, asks.words[-400:], files_in(data)))
    (data / 'sidelink.sqlite').unlink()
    finish(begin())


def copied():
    """N3-12: a copy of the folder, made while SideLink runs."""
    first = begin()
    copy = work / 'a copy'
    shutil.copytree(data, copy, symlinks=True, ignore=lambda _folder, names: [one for one in names if WINDOWS and one == 'running.lock'])
    there = {**env, 'SIDELINK_DATA_DIR': str(copy)}
    stopped = run('stop', settings=there); keep('stop-in-a-copy', ['stop'], stopped)
    check('a stop in the copy finds nothing that runs there', 'SideLink does not run' in flat(stopped) and answers(port) and first.reader.is_alive(), (stopped.words, answers(port)))
    shutil.copy2(data / 'running.json', copy / 'running.json')
    second = Terminal(npx(starter, '--no-open'), there, cwd=work)
    check('the copy starts a SideLink of its own', second.until('Apps renew only', 90) and f'http://localhost:{port + 1}' in flat(second), second.words[-500:])
    finish(second)
    check('and the first one still runs', answers(port) and first.reader.is_alive())
    run('remove', '--with-data', settings=there)
    check('a removal of the copy leaves the first one alone', not copy.exists() and answers(port), files_in(copy)[:8] if copy.exists() else '')
    finish(first)


def silent():
    """N3-13: one that runs and does not answer."""
    first = begin()
    number = server_of(data)
    stand_still(number, True)
    again = run('--no-open'); keep('start-while-it-does-not-answer', [], again)
    check('a second start says that one runs and does not answer', 'already runs on this computer, but it does not answer right now. Nothing was started.' in flat(again) and again.code == 1, (again.code, again.words))
    stopped = run('stop'); keep('stop-while-it-does-not-answer', ['stop'], stopped)
    check('a stop does not say that nothing runs', 'SideLink was asked to stop, but it still runs' in flat(stopped) and stopped.code == 1, (stopped.code, stopped.words))
    removal = run('remove', '--with-data'); keep('remove-while-it-does-not-answer', ['remove', '--with-data'], removal)
    check('a removal deletes nothing', 'Nothing was deleted.' in flat(removal) and (data / 'sidelink.sqlite').exists() and (programs / 'current').exists() and removal.code == 1, (removal.code, removal.words))
    stand_still(number, False)
    first.end(30)
    check('once it goes on, it stops as it was asked', first.code == 0 and not answers(port) and 'SideLink has stopped' in first.words, (first.code, first.words[-300:]))
    check('and now nothing runs', 'SideLink does not run' in flat(run('stop')))


def oldapp():
    """N3-01: a desktop app from before 0.9.0 is open, and its data can be in any folder."""
    mine = work / 'of my own'
    there = {**env, 'SIDELINK_DATA_DIR': str(mine)}
    finish(begin(there), mine)
    data.mkdir(parents=True, exist_ok=True)
    if WINDOWS:
        import ctypes
        ctypes.windll.kernel32.CreateFileW.restype = ctypes.c_void_p
        mark = ctypes.windll.kernel32.CreateFileW(str(data / 'lockfile'), 0x40000000, 0, None, 1, 0x04000000, None)
    else: os.symlink(f'my-computer-{os.getpid()}', data / 'SingletonLock')
    before = files_in(mine)
    for what, words, says in (('start', ['--no-open'], 'Nothing was started.'), ('stop', ['stop'], 'is the desktop app. Quit it there.'), ('password', ['password'], 'Nothing was changed.'), ('remove', ['remove', '--with-data'], 'Nothing was deleted.')):
        seen = run(*words, settings=there); keep(f'{what}-beside-an-old-desktop-app', [] if what == 'start' else words, seen)
        check(f'{what}: waits for the old app to be quit', says in flat(seen) and seen.code == 1, (seen.code, seen.words))
        check(f'{what}: changes nothing', [one for one in files_in(mine) if 'last-start' not in one] == [one for one in before if 'last-start' not in one], set(files_in(mine)) ^ set(before))
    # What starts at login asks nobody, and comes in here.
    version = next((mine / 'programs').glob('[0-9]*.[0-9]*.[0-9]*'))
    own = subprocess.run([str(version / ('node.exe' if WINDOWS else 'SideLink')), str(version / 'start.js')], env=there, capture_output=True, timeout=60)
    check('at login too', own.returncode == 1 and b'The SideLink desktop app is open, and only one of the two can run.' in own.stdout + own.stderr, (own.returncode, own.stdout[-300:], own.stderr[-300:]))
    if WINDOWS: ctypes.windll.kernel32.CloseHandle(ctypes.c_void_p(mark))
    else: (data / 'SingletonLock').unlink(); os.symlink(f'my-computer-{subprocess.Popen(["true"]).pid}', data / 'SingletonLock'); time.sleep(1); subprocess.run(['true'])
    if not WINDOWS:
        try: os.waitpid(-1, os.WNOHANG)
        except ChildProcessError: pass
    removal = run('remove', '--with-data', settings=there)
    check('after a crash or a quit, all of it goes on', not mine.exists(), removal.words[-400:])


def missing():
    """N3-10: a virus scanner took a part away."""
    finish(begin())
    version = next(programs.glob('[0-9]*.[0-9]*.[0-9]*'))
    for number, part in enumerate(('sidelink-identity', 'sidelink-python', 'SidelinkHelper.ipa')):
        places = [one for one in version.rglob('*') if one.name.removesuffix('.exe') == part and one.is_file()]
        check(f'{part} is in the download', len(places) == 1, places)
        places[0].rename(work / 'taken')
        seen = Terminal(npx(starter, '--no-open'), env, cwd=work); seen.end(60)
        if number == 0: keep('a-part-is-missing', [], seen)
        check(f'without {part} it does not start, and says so', f'Some of SideLink is missing on this computer: {part}' in flat(seen) and seen.code == 1 and not answers(port), (seen.code, seen.words[-600:]))
        (work / 'taken').rename(places[0])
    places[0].unlink()
    removal = Terminal(npx(starter, 'remove'), env, cwd=work)
    removal.until('or press Enter to keep them', 60); removal.type('\r'); removal.end(60)
    finish(begin())
    check('after the two commands it named, all of it is there again', places[0].is_file(), removal.words[-300:])


def password():
    """N3-11: SideLink starts while somebody types a new password."""
    first = begin()
    urllib.request.build_opener().open(urllib.request.Request(f'http://127.0.0.1:{port}/api/auth/setup', data=b'{"username":"owner","password":"only for this check"}', headers={'Content-Type': 'application/json'})).read()
    finish(first)
    def sign_in(secret):
        try: return urllib.request.urlopen(urllib.request.Request(f'http://127.0.0.1:{port}/api/auth/login', data=json.dumps({'username': 'owner', 'password': secret}).encode(), headers={'Content-Type': 'application/json'})).status
        except urllib.error.HTTPError as error: return error.code
    types = Terminal(npx(starter, 'password', 'owner'), env, cwd=work)
    check('it asks for the password', types.until('New SideLink password:', 60), types.words[-300:])
    refused = run('--no-open'); keep('start-while-somebody-types-a-password', [], refused)
    check('another window waits for it', 'Another window is changing SideLink right now' in flat(refused) and refused.code == 1, refused.words)
    # What starts at login asks nobody.
    version = next(programs.glob('[0-9]*.[0-9]*.[0-9]*'))
    second = Terminal([str(version / ('node.exe' if WINDOWS else 'SideLink')), str(version / 'start.js')], env, cwd=work)
    check('SideLink starts at login meanwhile', second.until('Its data is in', 60), second.words[-400:])
    types.type('another one for this check\r'); types.until('Confirm new password:', 20); types.type('another one for this check\r'); types.end()
    keep('password-while-sidelink-started', ['password', 'owner'], types)
    check('the new password waits for SideLink to stop', 'The password was not changed' in flat(types) and types.code == 1, (types.code, types.words))
    check('and the old one still works', (sign_in('another one for this check'), sign_in('only for this check')) == (401, 200))
    second.ctrl_c(); second.end()
    types = Terminal(npx(starter, 'password', 'owner'), env, cwd=work)
    types.until('New SideLink password:', 60); types.type('another one for this check\r'); types.until('Confirm new password:', 20); types.type('another one for this check\r'); types.end()
    check('and then it works', types.code == 0, types.words)


def room():
    """N3-14: a disk that is full at the very first step."""
    disk, size = work / 'disk', 20
    if MAC:
        subprocess.run(['hdiutil', 'create', '-size', f'{size}m', '-fs', 'APFS', '-volname', 'small', str(work / 'small.dmg')], check=True, stdout=subprocess.DEVNULL)
        disk.mkdir(); subprocess.run(['hdiutil', 'attach', str(work / 'small.dmg'), '-mountpoint', str(disk), '-nobrowse'], check=True, stdout=subprocess.DEVNULL)
    else:
        disk.mkdir(); subprocess.run(['sudo', 'mount', '-t', 'tmpfs', '-o', f'size={size}m,mode=777', 'tmpfs', str(disk)], check=True)
    there = {**env, 'SIDELINK_DATA_DIR': str(disk / 'data')}
    (disk / 'data').mkdir()
    piece = 1_000_000
    with (disk / 'filler').open('wb', buffering=0) as filler:
        while piece:
            try: filler.write(os.urandom(piece))
            except OSError: piece //= 2
    first = run('--no-open', settings=there); keep('no-room-for-the-first-step', [], first)
    check('says that there is no room', 'There is not enough room on this disk' in flat(first) and first.code == 1, (first.code, first.words))
    (disk / 'filler').unlink()
    again = run('--no-open', settings=there)
    check('and with more room the same folder is still right', 'There is not enough room on this disk' in flat(again) and 'other things in it' not in flat(again), again.words)
    check('nothing is left in it', files_in(disk / 'data') == [], files_in(disk / 'data'))
    subprocess.run(['hdiutil', 'detach', str(disk)] if MAC else ['sudo', 'umount', str(disk)], check=False)


import urllib.error
globals()[name]()
print_result()
