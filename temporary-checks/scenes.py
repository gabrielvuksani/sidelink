"""Scenes that need nothing of the real computer. Each has a new home, so they run side by side: scenes.py <name> [node folder]"""
import sys, sqlite3
from saved import save
from person import *
import urllib.error

name, *rest = sys.argv[1:]
work = Path(tempfile.mkdtemp(prefix=f'{name} '))
node = Path(rest[0]) if rest else None
# Far from the ports the system hands out, so that scenes side by side do not get in each other's way.
major = int(re.search(r'node[/\\](\d+)', str(node))[1]) if node else 0
port = 21000 + 25 * ['version', 'broken', 'taken', 'killed', 'update', 'full', 'page', 'login', 'refused', 'mixed', 'windows', 'gap', 'people', 'names', 'holds', 'held'].index(name) + 200 * major
home, data, env = new_home(work, port, node)
programs = data / 'programs'
server = Server()


def start(starter, *words, question=True):
    terminal = Terminal(npx(starter, '--no-open', *words, node=node), env, cwd=work)
    if question and terminal.until(r'Start at login\? \(y/N\)'): terminal.type('\r')
    return terminal


def stop_and_remove(starter, terminal):
    terminal.ctrl_c()
    terminal.end()
    check('Ctrl+C stops it', answers(port) is None and not terminal.reader.is_alive(), terminal.words[-400:])
    removal = Terminal(npx(starter, 'remove', node=node), env, cwd=work)
    check('remove asks about the data', removal.until('or press Enter to keep them', 60), removal.words[-500:])
    removal.type('delete\r')
    removal.end()
    removal.show()


def version():
    before = files_in(home)
    seen = subprocess.run([str(node / ('node.exe' if WINDOWS else 'node')), '--version'], capture_output=True, text=True).stdout.strip()
    print('Node of the person:', seen)
    starter = starter_for(server, work / 'package')
    terminal = start(starter)
    check(f'{seen}: starts', terminal.until('Apps renew only while SideLink runs'), terminal.words[-800:])
    check(f'{seen}: the page answers', (answers(port) or {}).get('node') == 'v22.24.0', answers(port))
    check(f'{seen}: no warnings of Node', not re.search('Warning|warn', terminal.words), terminal.words)
    terminal.show()
    if major < 22:
        # This one can take the lock only with the programs of SideLink.
        flat = lambda one: re.sub(r'\s+', ' ', one.words)
        terminal.ctrl_c(); terminal.end()
        kept = Terminal(npx(starter, 'remove', node=node), env, cwd=work)
        kept.until('or press Enter to keep them', 60); kept.type('\r'); kept.end(60)
        check(f'{seen}: says which Node.js deletes the data later', 'To delete them too, run this again with Node.js 22.13 or later' in flat(kept), kept.words[-300:])
        late = Terminal(npx(starter, 'remove', '--with-data', node=node), env, cwd=work); late.end(60)
        check(f'{seen}: deletes nothing then, and says why', 'Nothing was deleted. Run this again with Node.js 22.13 or later' in flat(late) and late.code == 1 and (data / 'sidelink.sqlite').exists(), (late.code, late.words[-300:]))
        terminal = start(starter); terminal.until('Apps renew only')
    stop_and_remove(starter, terminal)
    check(f'{seen}: exit code 0 after Ctrl+C', terminal.code in (0, -2, 130) or WINDOWS, terminal.code)
    check(f'{seen}: nothing is left in the home', files_in(home) == before, set(files_in(home)) ^ set(before))


def broken():
    starter = starter_for(server, work / 'package')
    server.way = 'wrong'
    terminal = start(starter, question=False)
    terminal.end(120)
    terminal.show()
    check('a wrong file is refused', 'not the file SideLink published' in terminal.words and terminal.code != 0)
    check('and leaves nothing', not data.exists(), files_in(data))
    server.way, server.asked = 'cut', []
    terminal = start(starter, question=False)
    terminal.end(120)
    terminal.show()
    check('a broken download says how to go on', 'it goes on from there' in terminal.words and terminal.code != 0)
    here = next(programs.glob('*.download')).stat().st_size
    server.way, server.asked = 'good', []
    terminal = start(starter)
    check('the next try goes on', terminal.until('Apps renew only') and server.asked == [f'bytes={here}-'], (server.asked, here))
    stop_and_remove(starter, terminal)


def taken():
    other = socket.create_server(('127.0.0.1', port))
    starter = starter_for(server, work / 'package')
    terminal = start(starter)
    check('uses the next port', terminal.until('Apps renew only') and answers(port + 1), terminal.words[-600:])
    check('and says so', f"Another program uses SideLink's usual port {port}" in terminal.words)
    second = start(starter, question=False)
    second.end()
    second.show()
    check('a second start finds it all the same', f'already runs on this computer. Its page: http://localhost:{port + 1}' in second.words, second.words)
    terminal.ctrl_c()
    terminal.end()
    terminal.show()
    other.close()


def killed():
    """The starter or its terminal is gone. SideLink must not stay behind without anybody knowing."""
    starter = starter_for(server, work / 'package')
    terminal = start(starter)
    terminal.until('Apps renew only')
    before = files_in(data)
    if WINDOWS:
        terminal.pty.terminate(force=True)
    else:
        terminal.is_closed = True
        terminal.reader.join(5)
    end = time.time() + 20
    while answers(port) and time.time() < end: time.sleep(.3)
    check('closing the terminal ends it', answers(port) is None)
    time.sleep(1)
    again = start(starter)
    check('it starts again after that', again.until('Apps renew only') and answers(port), again.words[-600:])
    again.ctrl_c()
    again.end()


def update():
    starter = starter_for(server, work / 'package')
    now = json.loads(tarfile.open(STARTER).extractfile('package/package.json').read())['version']
    terminal = start(starter)
    terminal.until('Apps renew only')
    opener = urllib.request.build_opener()
    opener.open(urllib.request.Request(f'http://127.0.0.1:{port}/api/auth/setup', data=b'{"username":"owner","password":"only for this check"}', headers={'Content-Type': 'application/json'})).read()
    newer = '.'.join([*now.split('.')[:2], str(int(now.split('.')[2]) + 1)])
    subprocess.run(['node', str(HERE / 'next.cjs'), str(ARCHIVE), newer, str(work / 'newer.tar.gz')], check=True)
    next_server = Server(work / 'newer.tar.gz')
    next_starter = starter_for(next_server, work / 'next package', newer, work / 'newer.tar.gz')
    early = start(next_starter, question=False)
    early.end()
    early.show()
    check('says how to go on while the old one runs', f'To go on with {newer}, run npx sidelink stop' in early.words)
    ended = Terminal(npx(next_starter, 'stop', node=node), env, cwd=work)
    ended.end()
    terminal.end()
    check('stop ends the old one', ended.code == 0 and terminal.code == 0 and answers(port) is None, (ended.words, terminal.code))
    after = start(next_starter, question=False)
    check('the new one starts, without the question', after.until('Apps renew only') and 'Start at login' not in after.words, after.words[-600:])
    after.show()
    check('it is the new one, with the login from before', (answers(port) or {}).get('version') == newer and answers(port)['setupComplete'], answers(port))
    # That goes on beside SideLink for a moment.
    end = time.time() + 60
    while ((programs / now).exists() or list(programs.glob('window-*'))) and time.time() < end: time.sleep(.3)
    left = [entry for entry in files_in(programs) if os.sep not in entry]
    check('the old one is gone', left == sorted([newer, 'current', 'last-start.log', 'made-by-sidelink.txt', 'tmp']), left)
    after.ctrl_c()
    after.end()
    older = start(starter, question=False)
    check('an old starter starts the new one', older.until('Apps renew only') and answers(port)['version'] == newer, answers(port))
    older.ctrl_c()
    older.end()


def refused():
    """A Node that the system does not let run: damaged after it was signed, as a Mac sees it."""
    import person
    person.SIZE = (60, int(os.environ.get('WIDTH') or (120 if WINDOWS else 80)))
    system, flat = {'darwin': 'mac', 'win32': 'windows', 'linux': 'linux'}[sys.platform], lambda terminal: re.sub(r'\s+', ' ', terminal.words)
    def keep(what, command, terminal):
        terminal.show()
        (Path(os.environ['CHECK_PICTURES']) / f'{system}-{what}.json').write_text(json.dumps({'command': command, 'text': terminal.text, 'columns': person.SIZE[1]}), 'utf8')
    now = json.loads(tarfile.open(STARTER).extractfile('package/package.json').read())['version']
    own = 'node.exe' if WINDOWS else 'SideLink'
    with tarfile.open(ARCHIVE) as tar: content = bytearray(next(tar.extractfile(one).read() for one in tar if one.name.removeprefix('./') == own))
    if MAC:
        # GitHub's Macs let every signature pass. A normal Mac does not, so switch that on.
        subprocess.run(['sudo', 'sysctl', '-w', 'vm.cs_force_kill=1', 'vm.cs_force_hard=1'], check=True)
        for at in range(len(content) // 10, len(content) * 6 // 10, 4096): content[at] ^= 0xFF
    bad = work / ('bad.exe' if WINDOWS else 'bad')
    bad.write_bytes(os.urandom(1_000_000) if WINDOWS else content if MAC else content[:len(content) // 2])
    bad.chmod(0o755)
    try: seen = subprocess.run([str(bad), '--version'], capture_output=True, timeout=30).returncode
    except OSError as error: seen = repr(error)
    print('     the damaged Node alone:', seen)
    check('the system does not let it run', seen != 0, seen)
    if MAC: check('macOS kills it at once', seen == -9, seen)

    def starter_with_bad(version):
        archive = work / f'bad {version}.tar.gz'
        subprocess.run(['node', str(HERE / 'next.cjs'), str(ARCHIVE), version, str(archive), str(bad)], check=True)
        return starter_for(Server(archive), work / f'bad package {version}', version, archive)

    first = start(starter_with_bad(now), question=False)
    first.end(180)
    keep('52-the-computer-refuses-it', 'npx sidelink', first)
    check('the first start says what happened and what to do', 'does not let SideLink run (' in flat(first) and 'Use the desktop app instead: https://github.com/gabrielvuksani/sidelink/releases/latest' in flat(first) and first.code == 1, (first.code, first.words[-600:]))
    check('it does not ask about the start at login', 'Start at login' not in first.words)
    check('nothing of it stays', not data.exists(), files_in(data)[:20] if data.exists() else '')

    starter = starter_for(server, work / 'package')
    good = start(starter)
    check('the good one starts after that', good.until('Apps renew only'), good.words[-600:])
    good.ctrl_c(); good.end()
    before = files_in(programs)
    newer = '.'.join([*now.split('.')[:2], str(int(now.split('.')[2]) + 1)])
    update = start(starter_with_bad(newer), question=False)
    update.end(180)
    keep('53-the-computer-refuses-an-update', 'npx sidelink@latest', update)
    check('a refused update names the version that works', f'Nothing was changed. To go on with the version you have: npx sidelink@{now}' in flat(update) and update.code == 1, (update.code, update.words[-600:]))
    check('and leaves the old one as it was', files_in(programs) == before, set(files_in(programs)) ^ set(before))
    again = start(starter, question=False)
    check('which still starts', again.until('Apps renew only'), again.words[-600:])
    again.ctrl_c(); again.end()

    program = programs / now / own
    # Windows can hold on to a program for a while after it has ended, most of all under load. SideLink itself waits for that too.
    shutil.copy2(bad, work / 'copy'); began = time.time()
    while True:
        try: os.replace(work / 'copy', program); break
        except PermissionError:
            if time.time() - began > 60: raise
            time.sleep(.5)
    print(f'     Windows let go of it after {time.time() - began:.1f} seconds' if WINDOWS else '     replaced', flush=True)
    silent = start(starter, question=False)
    silent.end(90)
    keep('54-refused-later', 'npx sidelink', silent)
    if MAC: check('one that is refused later says so too', 'SideLink did not start (SIG' in flat(silent) and 'If that does not help, use the desktop app:' in flat(silent) and 'This is what it said' not in flat(silent) and silent.code == 1, (silent.code, silent.words[-600:]))
    else: check('one that is refused later says so too', 'SideLink did not start' in flat(silent) and silent.code == 1, (silent.code, silent.words[-600:]))
    gone = Terminal(npx(starter, 'remove', '--with-data', node=node), env, cwd=work)
    gone.end(60)
    check('and the removal still works', not data.exists(), gone.words[-600:])


def holds():
    """Only on Windows: for how long after Ctrl+C nobody can replace SideLink's Node, and whether it still runs then."""
    import ctypes, ctypes.wintypes as w
    k = ctypes.windll.kernel32; k.OpenProcess.restype = w.HANDLE; k.OpenProcess.argtypes = [w.DWORD, w.BOOL, w.DWORD]; k.CloseHandle.argtypes = [w.HANDLE]
    k.QueryFullProcessImageNameW.argtypes = [w.HANDLE, w.DWORD, w.LPWSTR, ctypes.POINTER(w.DWORD)]; k.WaitForSingleObject.argtypes = [w.HANDLE, w.DWORD]
    def running(program):
        ids = (w.DWORD * 8192)(); got = w.DWORD(); ctypes.windll.psapi.EnumProcesses(ids, ctypes.sizeof(ids), ctypes.byref(got)); found = []
        for one in ids[:got.value // 4]:
            h = k.OpenProcess(0x1000 | 0x100000, False, one)
            if not h: continue
            text, size = ctypes.create_unicode_buffer(1024), w.DWORD(1024)
            if k.QueryFullProcessImageNameW(h, 0, text, ctypes.byref(size)) and text.value.lower().endswith(str(program).lower()[-40:]): found.append((one, 'ended' if k.WaitForSingleObject(h, 0) == 0 else 'runs'))
            k.CloseHandle(h)
        return found
    starter = starter_for(server, work / 'package'); now = json.loads(tarfile.open(STARTER).extractfile('package/package.json').read())['version']
    program = programs / now / 'node.exe'; longest = 0; bad = work / 'bad.exe'; bad.write_bytes(os.urandom(1_000_000))
    r = ctypes.windll.rstrtmgr
    class Info(ctypes.Structure): _fields_ = [('pid', w.DWORD), ('began', w.FILETIME), ('name', w.WCHAR * 256), ('short', w.WCHAR * 64), ('kind', ctypes.c_int), ('status', w.ULONG), ('session', w.DWORD), ('again', w.BOOL)]
    def who(file):
        """Whom Windows names as the ones that use this file."""
        session, key = w.DWORD(), ctypes.create_unicode_buffer(64); r.RmStartSession(ctypes.byref(session), 0, key)
        names = (w.LPCWSTR * 1)(str(file)); r.RmRegisterResources(session, 1, names, 0, None, 0, None)
        need, got, why, all_ = w.UINT(), w.UINT(16), w.DWORD(), (Info * 16)(); code = r.RmGetList(session, ctypes.byref(need), ctypes.byref(got), all_, ctypes.byref(why)); r.RmEndSession(session)
        return [f'{one.name} ({one.pid})' for one in all_[:got.value]] if code == 0 else [f'error {code}']
    k.CreateFileW.restype = w.HANDLE; k.CreateFileW.argtypes = [w.LPCWSTR, w.DWORD, w.DWORD, ctypes.c_void_p, w.DWORD, w.DWORD, w.HANDLE]
    def may_go(file):
        """Whether this one alone could be deleted now: 0, or the number of the error."""
        ctypes.set_last_error(0); h = k.CreateFileW(str(file), 0x10000, 7, None, 3, 0, None)
        if h in (None, w.HANDLE(-1).value): return k.GetLastError()
        k.CloseHandle(h); return 0
    def put(source):
        """For how long the system refuses it, with which number, and who has the two files meanwhile."""
        shutil.copy2(source, work / 'copy'); refused, seen, numbers = time.time(), [], []
        while True:
            try: os.replace(work / 'copy', program); return time.time() - refused, seen, numbers
            except PermissionError as error:
                numbers.append(error.winerror); now_ = f"process {running(program)}, node.exe: may go {may_go(program)}, used by {who(program)}; the new file: may go {may_go(work / 'copy')}, used by {who(work / 'copy')}"
                if not seen or seen[-1][1] != now_: seen.append((round(time.time() - refused, 2), now_))
                if time.time() - refused > 40: return 40, seen, numbers
                time.sleep(.02)
    good = None
    busy = [subprocess.Popen([sys.executable, '-c', 'while True: pass']) for _ in range(6)]
    for n in range(40):
        one = start(starter, question=n == 0)
        is_up = one.until('Apps renew only')
        good = good or Path(shutil.copy2(program, work / 'good.exe'))
        if n < 2: print(f"     while it runs: process {running(program)}, may go {may_go(program)}, used by {who(program)}", flush=True)
        one.ctrl_c(); began = time.time(); one.end(); took = time.time() - began
        left = running(program); first = put(bad); second = put(good); longest = max(longest, first[0], second[0])
        print(f"     round {n}: up {is_up}, the terminal ended after {took:.2f} s, its process then: {left}. " + '. '.join(f"{what}: {held:.2f} s, refused {len(numbers)} times {sorted(set(numbers))}" + ''.join(f"\n          at {at} s: {text}" for at, text in seen) for what, (held, seen, numbers) in (('the damaged one', first), ('the good one again', second))), flush=True)
    for one in busy: one.kill()
    check('Node of SideLink is free within ten seconds of Ctrl+C', longest < 10, longest)


def snapshot(folder):
    return {str(entry.relative_to(folder)): (entry.lstat().st_mode, entry.read_bytes() if entry.is_file() else None) for entry in sorted(folder.rglob('*'))}


def fill(folder):
    """What people keep, under names that SideLink uses too."""
    for name in ('letter.txt', 'programs/holiday/itinerary', 'programs/0.9.0/notes', 'uploads/family.jpg', 'uploads/app.ipa', 'anisette recipes.txt', 'running.jsonl', 'corrupt-backups/disk.img', 'Cache/mine', 'é 你/tmp/x'):
        (folder / name).parent.mkdir(parents=True, exist_ok=True)
        (folder / name).write_text('my ' + name, 'utf8')


def mixed():
    """A folder full of a person's own files: before and after."""
    starter = starter_for(server, work / 'package')
    mine = work / 'Documents é 你'
    fill(mine)
    if not WINDOWS: mine.chmod(0o755)
    before = snapshot(mine), mine.stat().st_mode
    env['SIDELINK_DATA_DIR'] = str(mine)
    for words in (['remove'], ['remove', '--with-data'], []):
        seen = Terminal(npx(starter, *words), env, cwd=work); seen.end(90); seen.show()
        check(f'npx sidelink {" ".join(words)}: every file is as it was', (snapshot(mine), mine.stat().st_mode) == before)
    check('the start says why', 'has other things in it. Nothing was changed.' in re.sub(r'\s+', ' ', seen.words) and seen.code == 1 and server.asked == [], (seen.code, server.asked))

    # One that SideLink made, and then somebody put other things into it.
    ours = work / 'SideLink é 你'
    env['SIDELINK_DATA_DIR'], env['SIDELINK_UPLOAD_DIR'] = str(ours), str(ours / 'archives')
    first = start(starter)
    check('it starts in a new folder', first.until('Apps renew only'), first.words[-600:])
    first.ctrl_c(); first.end()
    fill(ours)
    (ours / 'archives' / ('0a' * 16)).write_text('an app file of SideLink')
    (ours / 'uploads' / ('0b' * 16)).write_text('an app file of SideLink')
    (ours / 'programs/0.9.0/notes').unlink(); (ours / 'programs/0.9.0').rmdir()
    removal = Terminal(npx(starter, 'remove', '--with-data'), env, cwd=work); removal.end(90); removal.show()
    only_mine = work / 'only mine'; fill(only_mine); (only_mine / 'programs/0.9.0/notes').unlink(); (only_mine / 'programs/0.9.0').rmdir()
    # A folder that somebody chose for app files stays as it is.
    (only_mine / 'archives').mkdir(); (only_mine / 'archives' / ('0a' * 16)).write_text('an app file of SideLink')
    # The database knows nothing of this one, so it is the person's.
    (only_mine / 'uploads' / ('0b' * 16)).write_text('an app file of SideLink')
    left, wanted = snapshot(ours), snapshot(only_mine)
    names = lambda some: {name: content for name, (_, content) in some.items()}
    check('only what SideLink wrote is gone', names(left) == names(wanted), set(left) ^ set(wanted))
    said = re.sub(r'\s+', ' ', removal.words)
    check('and the rest is named', 'These are still in' in said and 'They are not from SideLink, or it cannot tell.' in said and all(name in said for name in ('letter.txt', 'programs', 'archives', 'anisette recipes.txt')), said[-500:])


def names():
    """Names that only look like SideLink's, app files where SideLink deletes, a start while a removal asks, and `programs` of somebody else."""
    starter = starter_for(server, work / 'package')
    flat = lambda terminal: re.sub(r'\s+', ' ', terminal.words)
    first = start(starter); check('it starts', first.until('Apps renew only'), first.words[-600:]); first.ctrl_c(); first.end()

    link = work / 'link'
    os.symlink(programs, link, target_is_directory=True)
    places = [str(data / 'programs/apps'), str(link / 'apps'), str(data / 'blob_storage'), str(data), str(data.parent), *([str(data / 'PROGRAMS/apps')] if sys.platform != 'linux' else [])]
    for place in places:
        refused = Terminal(npx(starter, '--no-open'), {**env, 'SIDELINK_UPLOAD_DIR': place}, cwd=work); refused.end(60)
        if place == places[0]: refused.show()
        check(f'app files are not kept in {place}', 'other files have their place there' in flat(refused) and refused.code == 1 and not answers(port), refused.words[-500:])

    (work / 'archives').mkdir(exist_ok=True)
    for place, says in (('archives', 'Is it this one? ' + (str(work / 'archives') if WINDOWS else str((work / 'archives').resolve()))), ('nowhere', 'Older versions looked for it in the folder where SideLink was started.')):
        refused = Terminal(npx(starter, '--no-open'), {**env, 'SIDELINK_UPLOAD_DIR': place}, cwd=work); refused.end(60); refused.show()
        check(f'a path that is not complete is not guessed: {place}', f'needs the complete path of a folder, and "{place}" is not one. Nothing was changed.' in flat(refused) and re.sub(r'\s+', ' ', says) in flat(refused) and refused.code == 1, refused.words[-500:])

    before = files_in(data)
    asks = Terminal(npx(starter, 'remove'), env, cwd=work)
    check('the removal asks', asks.until('or press Enter to keep them', 60), asks.words[-500:])
    other = Terminal(npx(starter, '--no-open'), env, cwd=work); other.end(60)
    check('no start begins while it asks', 'Another window is changing SideLink right now' in flat(other) and other.code == 1, other.words[-400:])
    asks.ctrl_c(); asks.end(30)
    time.sleep(1)
    check('Ctrl+C at the question changes nothing', files_in(data) == before, set(files_in(data)) ^ set(before))

    fakes = ['apple-library-notes.txt', 'apple-library-photos.jpg/one.jpg', 'anisette-library-2.pdf', 'pymobiledevice3/notes.txt', 'GPUCache', 'Preferences/mine', 'uploads/' + '0b' * 16 + '/mine', 'uploads/' + '0c' * 16, 'corrupt-backups/sidelink.sqlite.old',
             # The window of the desktop app keeps these itself.
             'Local State', 'Cache/Cache_Data/index', '.com.gabriel.sidelink.a1B2c3']
    ours = {'apple-library-itunes-12.8.3': b'\xcf\xfa\xed\xfe of Apple', 'pymobiledevice3/' + '0a' * 20 + '.plist': b'<?xml version="1.0"?>\n<plist version="1.0">\n<dict>\n\t<key>HostID</key>\n\t<string>made up</string>\n</dict>\n</plist>\n',
            'apple-identity.json': json.dumps({'host': 'made up', 'identity': '', 'routing': '', 'client': {}, 'madeAt': '', 'takenAt': None}).encode()}
    for one in fakes: (data / one).parent.mkdir(parents=True, exist_ok=True); (data / one).write_text(one, 'utf8')
    for one, content in ours.items(): (data / one).parent.mkdir(parents=True, exist_ok=True); (data / one).write_bytes(content)
    save(data, {'0a' * 16: 'an app'})
    removal = Terminal(npx(starter, 'remove', '--with-data'), env, cwd=work); removal.end(90); removal.show()
    left = {str(entry.relative_to(data).as_posix()) for entry in data.rglob('*') if entry.is_file()}
    # No other library than the one from Apple is SideLink's.
    stays = {*fakes, 'apple-library-itunes-12.8.3'}
    check('only what SideLink wrote is gone', left == stays, left ^ stays)

    shutil.rmtree(data); data.mkdir(parents=True)
    mine = ['programs/0.9.0/start.js', 'programs/0.9.0/' + ('node.exe' if WINDOWS else 'SideLink'), 'programs/current', 'programs/tmp/notes']
    for one in mine: (data / one).parent.mkdir(parents=True, exist_ok=True); (data / one).write_text('0.9.0', 'utf8')
    started = Terminal(npx(starter, '--no-open'), env, cwd=work); started.end(60); started.show()
    check('the folder of another program called sidelink is left alone', 'SideLink cannot tell whose files are in' in flat(started) and started.code == 1 and set(files_in(data)) >= {'programs'}, started.words[-500:])
    save(data)
    started = Terminal(npx(starter, '--no-open'), env, cwd=work); started.end(60); started.show()
    check('nothing is installed over a folder "programs" of somebody else', 'programs is not from SideLink' in flat(started) and server.asked == server.asked[:1], started.words[-400:])
    removal = Terminal(npx(starter, 'remove', '--with-data'), env, cwd=work); removal.end(60); removal.show()
    left = {str(entry.relative_to(data).as_posix()) for entry in data.rglob('*') if entry.is_file()}
    check('and a removal leaves it whole, and names it', left == set(mine) and re.search(r'These are still in .*: programs', flat(removal)), (left, removal.words[-300:]))
    shutil.rmtree(data)
    if not WINDOWS: return
    # Windows deletes no file that another program has open.
    first = start(starter); first.until('Apps renew only'); first.ctrl_c(); first.end()
    save(data, {'0a' * 16: 'an app', '0b' * 16: 'an app'})
    version = next(programs.glob('[0-9]*.[0-9]*.[0-9]*'))
    for what in (data / 'uploads' / ('0a' * 16), version / 'package.json'):
        with what.open('rb'):
            began = time.time(); held = Terminal(npx(starter, 'remove', '--with-data'), env, cwd=work); held.end(150); took = time.time() - began
        held.show(); print(f'     it took {took:.0f} seconds')
        check(f'a file in use is named, in time: {what.name}', what.name in flat(held).replace(' ', '') and 'could not be deleted' in flat(held) and took < 60, (took, held.words[-500:]))
    last = Terminal(npx(starter, 'remove', '--with-data'), env, cwd=work); last.end(60)
    check('and the next removal gets to the end', not data.exists(), last.words[-400:])


def windows():
    """Two real first starts at the same moment, a download that stands still, and a removal meanwhile."""
    starter = starter_for(server, work / 'package')
    server.way = 'slow'
    # Each with its own cache of npm, because npm itself breaks when two fill the same one.
    two = [Terminal(npx(starter, '--no-open'), {**env, 'npm_config_cache': str(work / f'npm cache {number}')}, cwd=work) for number in range(2)]
    end = time.time() + 120
    while all(one.reader.is_alive() for one in two) and time.time() < end: time.sleep(.2)
    lost = next((one for one in two if not one.reader.is_alive()), None)
    check('one of two first starts steps back', lost is not None and 'Another window is changing SideLink right now' in re.sub(r'\s+', ' ', lost.words), [one.words[-300:] for one in two])
    removal = Terminal(npx(starter, 'remove', '--with-data'), env, cwd=work); removal.end(60)
    check('a removal leaves the download alone', 'Another window' in removal.words and list(programs.glob('*.download')), removal.words[-400:])
    lost and lost.show(); removal.show()
    time.sleep(8)  # Longer than a ticket may be old. Nothing of the download comes meanwhile.
    third = Terminal(npx(starter, '--no-open'), env, cwd=work); third.end(60)
    check('also after it has stood still for long', 'Another window' in third.words, third.words[-400:])
    server.way = 'good'
    won = next(one for one in two if one is not lost)
    if won.until(r'Start at login\? \(y/N\)', 240): won.type('\r')
    check('the other one goes on and runs', won.until('Apps renew only'), won.words[-600:])
    check('without a ticket left', not list(programs.glob('window-*')), list(programs.glob('window-*')))
    stop_and_remove(starter, won)
    check('all gone', not data.exists(), files_in(data)[:10] if data.exists() else '')


def gap():
    """Starts at every moment of a removal. Each time either all of it is there and one runs, or nothing is there and none runs."""
    starter = starter_for(server, work / 'package')
    flat = lambda terminal: re.sub(r'\s+', ' ', terminal.words)
    ends = {'removed': 0, 'refused': 0, 'interrupted': 0}
    # A fast computer is done in less than .4 seconds. There only the first moments are a race, and who wins one is chance.
    usual = (0, 1, 2) if MAC and os.uname().machine == 'x86_64' else (0, .4, .6, .7, .8, .9, 1, 1.1, 1.2, 1.3, 1.6, 2)
    def race(delay, is_held=False):
        first = start(starter)
        first.until('Apps renew only'); first.ctrl_c(); first.end()
        version = next(programs.glob('[0-9]*.[0-9]*.[0-9]*'))
        own = [str(version / ('node.exe' if WINDOWS else 'SideLink')), str(version / 'start.js')]
        before, begun = len(files_in(programs)), []
        if is_held:
            # Somebody has the folder and cannot be asked to stop, like a start in its first moment.
            held = sqlite3.connect(data / 'running.lock', isolation_level=None)
            held.execute('BEGIN EXCLUSIVE')
        began = time.time(); removal = Terminal(npx(starter, 'remove', '--with-data'), env, cwd=work)
        time.sleep(delay)
        until = time.time() + 60
        while removal.reader.is_alive() and time.time() < until and len(begun) < 150 and not is_held:
            try: begun.append(subprocess.Popen(own, env=env, cwd=work, stdout=subprocess.PIPE, stderr=subprocess.STDOUT))
            except OSError: pass
            time.sleep(.05)
        removal.end(60); still = removal.reader.is_alive()
        if still:
            print(f'     it still waits after {time.time() - began:.0f} seconds', flush=True)
            os.environ.get('GAP_DELAYS') and subprocess.run('ps -axo pid,ppid,etime,command | grep -i sidelink | grep -v grep | cut -c1-200 | tail -30', shell=True)
            removal.end(200)
        print(f'     the removal took {time.time() - began:.0f} seconds and ended with {removal.code}', flush=True)
        if is_held:
            held.close()
            begun.append(subprocess.Popen(own, env=env, cwd=work, stdout=subprocess.PIPE, stderr=subprocess.STDOUT))
            until = time.time() + 60
            while not answers(port) and time.time() < until: time.sleep(.2)
        # Windows deletes no program that somebody starts again and again. Then the person reads it, and the next removal gets to the end.
        what = 'removed' if removal.code == 0 else 'interrupted' if 'could not be deleted' in flat(removal) else 'refused'
        # Many of them are still loading. When nothing was removed, one stays, and the others see that.
        settled = time.time() + (240 if MAC else 40)
        while sum(one.poll() is None for one in begun) > (what == 'refused') and time.time() < settled: time.sleep(.3)
        time.sleep(1)
        alive = [one for one in begun if one.poll() is None]
        ends[what] += 1
        if what == 'removed': is_right = not alive and not data.exists() and 'its folder is gone' in flat(removal)
        elif what == 'interrupted':
            again = Terminal(npx(starter, 'remove', '--with-data'), env, cwd=work); again.end(60)
            is_right = WINDOWS and not alive and 'Close the program that uses it, then run this again' in flat(removal) and not data.exists()
        else: is_right = len(alive) == 1 and (programs / 'current').exists() and (data / 'sidelink.sqlite').exists() and len(files_in(programs)) >= before and re.search('Nothing was (deleted|changed)', flat(removal)) is not None
        if is_held: is_right = is_right and what == 'refused' and bool(answers(port))
        for one in alive: one.kill()
        said = [(one.communicate()[0].decode('utf8', 'replace').strip().splitlines() or [''])[-1][:80] for one in begun]
        check(f'{len(begun)} starts from {delay} seconds on{", after somebody had the folder" if is_held else ""}: {what}, and all or nothing', is_right, (removal.words[-300:], len(alive), files_in(data)[:8] if data.exists() else 'nothing', {text: said.count(text) for text in set(said)}))
    for delay in [float(one) for one in os.environ['GAP_DELAYS'].split()] if 'GAP_DELAYS' in os.environ else usual: race(delay)
    # Who wins a race is chance. An order that did not come by itself is made on purpose, once.
    if not ends['refused']: race(0, is_held=True)
    print('     ', ends)
    check('both ways were met', ends['removed'] and ends['refused'], ends)
    if data.exists():
        last = Terminal(npx(starter, 'remove', '--with-data'), env, cwd=work); last.end(60)
        check('one that crashed is in nobody\'s way', not data.exists(), last.words[-300:])


def people():
    """Two folders, as of two people on one computer. Each one has its own SideLink."""
    starter = starter_for(server, work / 'package')
    other = {**env, 'SIDELINK_DATA_DIR': str(work / 'of another é')}
    def begin(settings):
        terminal = Terminal(npx(starter, '--no-open'), settings, cwd=work)
        if terminal.until(r'Start at login\? \(y/N\)'): terminal.type('\r')
        check('it runs', terminal.until('Apps renew only'), terminal.words[-600:])
        return terminal
    def run(settings, *words):
        terminal = Terminal(npx(starter, *words), settings, cwd=work); terminal.end(90); terminal.show(); return terminal
    theirs = begin(other)
    stopped = run(env, 'stop')
    end = time.time() + 20
    while not answers(port) and time.time() < end and theirs.reader.is_alive(): time.sleep(.5)
    check('a stop from here does not end that of the other', 'SideLink does not run' in stopped.words and answers(port) and theirs.reader.is_alive(), (stopped.words[-300:], answers(port), theirs.words[-300:]))
    mine = begin(env)
    check('this one has an address of its own', f'http://localhost:{port + 1}' in mine.words and answers(port + 1), mine.words[-500:])
    check('a second start finds the right one', f'http://localhost:{port + 1}' in run(env).words)
    run(other, 'login', 'on')
    check('the start at login of the other is named, not changed', 'Another SideLink folder on this computer' in run(env, 'login').words and 'Another SideLink folder on this computer' in run(env, 'login', 'on').words and 'Another SideLink folder' in run(env, 'login', 'off').words)
    run(env, 'remove', '--with-data')
    mine.end()
    check('this one is gone', not data.exists() and not answers(port + 1))
    check('that of the other still runs, and still starts at login', answers(port) and 'starts by itself' in run(other, 'login').words)
    run(other, 'remove', '--with-data')
    theirs.end()
    check('and then it is gone too, with its entry', not Path(other['SIDELINK_DATA_DIR']).exists() and not (WINDOWS and subprocess.run(['reg', 'query', RUN, '/v', 'SideLink'], capture_output=True).returncode == 0) and not (home / 'Library/LaunchAgents/com.sidelink.login.plist').exists() and not (home / '.config/autostart/com.sidelink.login.desktop').exists())


def login():
    """The start at login from a folder with a space, an accent and Chinese in its name."""
    starter = starter_for(server, work / 'package')
    terminal = start(starter)
    terminal.until('Apps renew only')
    terminal.ctrl_c()
    terminal.end()
    check('nothing runs before the login', not answers(port) and not answers(4010))
    turned_on = Terminal(npx(starter, 'login', 'on', node=node), env, cwd=work)
    turned_on.end()
    turned_on.show()
    log_in({'darwin': home / 'Library/LaunchAgents/com.sidelink.login.plist', 'win32': None, 'linux': home / '.config/autostart/com.sidelink.login.desktop'}[sys.platform], env)
    end = time.time() + 60
    while not (answers(port) or answers(4010)) and time.time() < end: time.sleep(.3)
    log = programs / 'last-start.log'
    check('starts from there', answers(port) or answers(4010), log.read_text('utf8', 'replace') if log.exists() else 'no log')
    for words in (['stop'], ['login'], ['remove', '--with-data']):
        done = Terminal(npx(starter, *words, node=node), env, cwd=work)
        done.end(60)
        done.show()
    check('all gone', not data.exists() and not answers(port) and not answers(4010), files_in(data)[:10] if data.exists() else '')
    if WINDOWS: check('and the entry too', subprocess.run(['reg', 'query', RUN, '/v', 'SideLink'], capture_output=True).returncode != 0)
    if MAC: check('and launchd has forgotten it', subprocess.run(['launchctl', 'print', f'gui/{os.getuid()}/com.sidelink.login'], capture_output=True).returncode != 0)


def full():
    """A disk that is too small, and one that somebody fills while SideLink unpacks."""
    disk = work / 'disk'
    size = 260
    if MAC:
        subprocess.run(['hdiutil', 'create', '-size', f'{size}m', '-fs', 'APFS', '-volname', 'small', str(work / 'small.dmg')], check=True, stdout=subprocess.DEVNULL)
        disk.mkdir()
        subprocess.run(['hdiutil', 'attach', str(work / 'small.dmg'), '-mountpoint', str(disk), '-nobrowse'], check=True, stdout=subprocess.DEVNULL)
    else:
        disk.mkdir()
        subprocess.run(['sudo', 'mount', '-t', 'tmpfs', '-o', f'size={size}m,mode=777', 'tmpfs', str(disk)], check=True)
    env['SIDELINK_DATA_DIR'] = str(disk / 'data')
    starter = starter_for(server, work / 'package')
    terminal = start(starter, question=False)
    terminal.end(120)
    terminal.show()
    check('says that there is no room, before it downloads', 'not enough room' in terminal.words and server.asked == [], server.asked)
    # An older Node cannot ask how much room there is, so the disk is full in the middle.
    env['NODE_OPTIONS'] = f'--require={(HERE / "blind.cjs").as_posix()}'
    terminal = start(starter, question=False)
    terminal.end(120)
    terminal.show()
    check('says the same when the disk gets full in the middle', 'not enough room' in terminal.words and len(server.asked) > 0, server.asked)
    check('and leaves nothing', not (disk / 'data').exists(), files_in(disk / 'data')[:20])
    subprocess.run(['hdiutil', 'detach', str(disk)] if MAC else ['sudo', 'umount', str(disk)], check=False)


def page():
    """The page in a real browser, on a wide and a narrow window."""
    from selenium import webdriver
    from selenium.webdriver.common.by import By
    starter = starter_for(server, work / 'package')
    terminal = start(starter)
    terminal.until('Apps renew only')
    options = webdriver.ChromeOptions()
    for word in ('--headless=new', '--window-size=1280,1000', '--hide-scrollbars'): options.add_argument(word)
    browser = webdriver.Chrome(options=options)
    pictures = Path(os.environ['CHECK_PICTURES'])
    browser.get(f'http://localhost:{port}')
    time.sleep(3)
    browser.save_screenshot(str(pictures / 'page-1-first.png'))
    urllib.request.urlopen(urllib.request.Request(f'http://127.0.0.1:{port}/api/auth/setup', data=b'{"username":"owner","password":"only for this check"}', headers={'Content-Type': 'application/json'})).read()
    browser.get(f'http://localhost:{port}')
    time.sleep(2)
    browser.find_element(By.XPATH, "//button[contains(., 'Forgot your password')]").click()
    time.sleep(1)
    browser.save_screenshot(str(pictures / 'page-2-forgot.png'))
    check('the login page names the command', 'npx sidelink password' in browser.find_element(By.ID, 'dashboard-recovery').text)
    browser.set_window_size(400, 900)
    time.sleep(1)
    browser.save_screenshot(str(pictures / 'page-3-forgot-narrow.png'))
    browser.quit()
    terminal.ctrl_c()
    terminal.end()
    terminal.show()
    secret = Terminal(npx(starter, 'password', node=node), env, cwd=work)
    secret.until('Your SideLink username:')
    secret.type('owner\r')
    secret.until('New SideLink password:')
    secret.type('another one for this check\r')
    secret.until('Confirm new password:')
    secret.type('another one for this check\r')
    secret.end()
    secret.show()
    check('the password is changed', 'The password is changed' in secret.words and 'another one' not in secret.words, secret.words)
    again = start(starter, question=False)
    again.until('Apps renew only')
    def sign_in(password):
        try: return urllib.request.urlopen(urllib.request.Request(f'http://127.0.0.1:{port}/api/auth/login', data=json.dumps({'username': 'owner', 'password': password}).encode(), headers={'Content-Type': 'application/json'})).status
        except urllib.error.HTTPError as error: return error.code
    check('only the new one works', (sign_in('another one for this check'), sign_in('only for this check')) == (200, 401), (sign_in('another one for this check'), sign_in('only for this check')))
    again.ctrl_c()
    again.end()


def held():
    """Another program has something of a version open for longer than SideLink waits. On a Mac only a locked folder is refused like that."""
    import person, ctypes
    person.SIZE = (60, int(os.environ.get('WIDTH') or (120 if WINDOWS else 80)))
    flat = lambda terminal: re.sub(r'\s+', ' ', terminal.words)
    def keep(what, command, terminal):
        terminal.show()
        (Path(os.environ['CHECK_PICTURES']) / f"{'windows' if WINDOWS else 'mac'}-{what}.json").write_text(json.dumps({'command': command, 'text': terminal.text, 'columns': person.SIZE[1]}), 'utf8')
    now = json.loads(tarfile.open(STARTER).extractfile('package/package.json').read())['version']
    starter = starter_for(server, work / 'package'); folder = programs / now
    first = start(starter); check('it starts', first.until('Apps renew only'), first.words[-600:]); first.ctrl_c(); first.end()
    # As a removal leaves it that waits for a key. So the next start brings the version again, and this folder has to go aside.
    time.sleep(2); (folder / 'start.js').unlink(); before = files_in(programs)
    if WINDOWS:
        kernel = ctypes.windll.kernel32; kernel.CreateFileW.restype = ctypes.c_void_p
        # It lets others read, and nothing else, as a virus scanner can.
        one = kernel.CreateFileW(str(folder / 'node.exe'), 0x80000000, 1, None, 3, 0, None); assert one not in (None, ctypes.c_void_p(-1).value)
        let_go = lambda: kernel.CloseHandle(ctypes.c_void_p(one))
    else:
        subprocess.run(['chflags', 'uchg', str(folder)], check=True); let_go = lambda: subprocess.run(['chflags', 'nouchg', str(folder)], check=True)
    try:
        began = time.time(); refused = start(starter, question=False); refused.end(240); took = time.time() - began
        keep('55-something-holds-on', 'npx sidelink', refused)
        print(f'     it ended after {took:.0f} seconds', flush=True)
        check('it says what it could not change, and what helps', re.search(r'SideLink could not change \S.*' + re.escape(now) + r' \((EPERM|EBUSY)\)\. Nothing was changed\. Close the program that uses it, or wait a moment\. Then run the same command again\.', flat(refused)) is not None and refused.code == 1, (refused.code, refused.words[-700:]))
        check('and not that this is a mistake in SideLink', 'mistake' not in flat(refused), refused.words[-700:])
        check('and nothing was changed, but the download is here', set(files_in(programs)) ^ set(before) == {f'{now}.download'}, set(files_in(programs)) ^ set(before))
    finally: let_go()
    server.asked = []
    again = start(starter)
    check('then the same command works', again.until('Apps renew only'), again.words[-600:])
    check('and the download did not come again', server.asked == [], server.asked)
    check('and nothing is left of the try before', not [name for name in files_in(programs) if re.search(r'\.(old|new|download)$', name)], files_in(programs)[:20])
    again.ctrl_c(); again.end()


globals()[name]()
print_result()
