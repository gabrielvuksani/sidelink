"""From the first command to the removal, in the real home with the real key store, and what is different on the computer after each step."""
import hashlib
from person import *

HOME = Path.home()
DATA = {'darwin': HOME / 'Library/Application Support/sidelink', 'win32': Path(os.environ.get('APPDATA', '')) / 'sidelink', 'linux': HOME / '.config/sidelink'}[sys.platform]
LOGIN = {'darwin': HOME / 'Library/LaunchAgents/com.sidelink.login.plist', 'win32': None, 'linux': HOME / '.config/autostart/com.sidelink.login.desktop'}[sys.platform]
PORT = 4010
PICTURES = Path(os.environ['CHECK_PICTURES'])
env = {name: value for name, value in os.environ.items() if not name.startswith('SIDELINK_')}
server = Server(port=8765)
BEGAN = time.strftime('%Y-%m-%d %H:%M:%S', time.gmtime())

ROOTS = [HOME, Path(tempfile.gettempdir()), *map(Path, {
    'darwin': ['/tmp', '/private/var/tmp', '/usr/local', '/opt/homebrew', '/etc', '/Library', '/Applications', '/Users/Shared'],
    'win32': [r'C:\ProgramData', r'C:\Program Files', r'C:\Program Files (x86)', r'C:\Windows\Temp', r'C:\Windows\System32\Tasks', r'C:\Users\Public'],
    'linux': ['/tmp', '/var/tmp', '/usr/local', '/etc', '/opt', '/usr/lib/systemd', '/var/spool/cron', '/var/lib/systemd'],
}[sys.platform])]
# The runner itself, this check, the caches of npm, and a log that Windows writes by itself about setting up the computer.
AWAY = [Path(os.environ[name]) for name in ('GITHUB_WORKSPACE', 'RUNNER_TEMP', 'RUNNER_TOOL_CACHE')] + [Path(r'C:\ProgramData\Microsoft\DiagnosticLogCSP'), HOME / '.npm', HOME / 'AppData/Local/npm-cache', HOME / 'AppData/Local/Temp/node-compile-cache', HOME / 'work/_temp', HOME / 'actions-runner', Path('/opt/actions-runner'), PICTURES, Path(tempfile.gettempdir(), 'node-compile-cache')]  # The last one is from npm too, with Node 26.


# What macOS and Windows write by themselves all the time. The names are printed, so that nothing hides behind this.
SYSTEM_NOISE = re.compile({
    'darwin': r'(?<=/)(group\.)?com\.apple\.[A-Za-z0-9_.-]+|Library/(AppleMediaServices|Biome|Trial|Metadata|HTTPStorages|IdentityServices|Daemon Containers|Assistant|Suggestions|DuetExpertCenter|IntelligencePlatform|Weather|Photos|Calendars|Reminders|Accounts|Caches/(CloudKit|GeoServices|PassKit|FamilyCircle))',
    'win32': r'(?i)Microsoft\\(Windows|Edge|EdgeUpdate|Windows Defender|Search|Diagnosis|Network|Crypto|SmsRouter|DeviceSync|ClickToRun|OneDrive|GameDVR|Internet Explorer|Input|Speech_OneCore|VisualStudio|CLR_v4.0)|Packages\\Microsoft[A-Za-z0-9_.]+|USOShared|ConnectedDevicesPlatform|Local Settings|ActivityCache',
    'linux': r'(?<=/)systemd/[a-z-]+|/var/lib/systemd',
}[sys.platform])


def look():
    """Every path, and what is in the small settings files."""
    seen = {}
    away = {str(path) for path in AWAY}
    began = time.time()
    for root in ROOTS:
        for folder, folders, files in os.walk(root, onerror=lambda _: None):
            # Of the folders of the system and of other tools only the upper levels, because there are millions of files below.
            deep = len(Path(folder).relative_to(root).parts)
            limit = 99 if root in (HOME, Path(tempfile.gettempdir())) else 3
            if root == HOME and re.search(r'[/\\\\](Android|Developer|\.rustup|\.cargo|\.nuget|\.dotnet|\.m2|\.gradle|\.vcpkg|vcpkg|\.ghcup|\.cabal|\.stack|\.linuxbrew)([/\\\\]|$)', folder): limit = 3
            folders[:] = [] if deep >= limit else [name for name in folders if os.path.join(folder, name) not in away and not os.path.isjunction(os.path.join(folder, name))]
            for name in folders: seen[os.path.join(folder, name)] = 'folder'
            for name in files:
                path = os.path.join(folder, name)
                seen[path] = 'file'
                is_setting = Path(folder) == HOME or f'{os.sep}etc' in folder or f'{os.sep}.config' in folder
                try:
                    if is_setting and os.path.getsize(path) < 200_000: seen[path] = hashlib.sha256(Path(path).read_bytes()).hexdigest()
                except OSError: pass
    if WINDOWS:
        for key in (r'HKCU\Software', r'HKCU\Environment'):
            out = PICTURES / 'keys.reg'
            subprocess.run(['reg', 'export', key, str(out), '/y'], stdout=subprocess.DEVNULL)
            current = key
            for line in out.read_text('utf-16').splitlines():
                if line.startswith('['): current = line
                elif line: seen[f'{current} {line[:200]}'] = 'setting'
            out.unlink()
    print(f'     looked at {len(seen)} files, folders and settings in {time.time() - began:.0f} seconds', flush=True)
    return seen


def differences(before, after):
    new = sorted(path for path in after if path not in before)
    gone = sorted(path for path in before if path not in after)
    changed = sorted(path for path in after if path in before and after[path] != before[path])
    return new, gone, changed


def ours(path):
    if WINDOWS and 'Microsoft\\Credentials\\' in path and key_store(): return True  # The key store itself.
    return path.startswith(str(DATA)) or (LOGIN and Path(path) == LOGIN) or 'CurrentVersion\\Run] "SideLink"' in path or '"StartupTNotiSideLink"' in path


def compare(what, before, after, may_have):
    new, gone, changed = differences(before, after)
    outside = [path for path in new if not ours(path)]
    inside = [path for path in new if ours(path)]
    print(f'\n{what}: {len(inside)} new in the places of SideLink, {len(outside)} new elsewhere, {len(gone)} gone, {len(changed)} changed')
    # Whatever has our name in it is never excused.
    of_the_system = lambda path: None if 'sidelink' in path.lower() else SYSTEM_NOISE.search(path)
    print(f'  of these, {len([path for path in outside if of_the_system(path)])} are in folders where only the system itself writes: ' + ', '.join(sorted({of_the_system(path)[0] for path in outside if of_the_system(path)})[:40]))
    for path in [path for path in outside if of_the_system(path)][:150]: print(f'  from the system: {path[:240]}')
    for title, paths in (('elsewhere', [path for path in outside if not of_the_system(path)]), ('gone', [path for path in gone if not of_the_system(path)]), ('changed', changed)):
        for path in paths[:60]: print(f'  {title}: {path[:260]}')
        if len(paths) > 60: print(f'  ... and {len(paths) - 60} more')
    unwanted = [path for path in inside if not may_have(path)]
    check(f'{what}: only what may be there', not unwanted, unwanted[:20])
    # The folder of the entry for the login is there as long as the entry is.
    others = [path for path in [*outside, *changed] if not of_the_system(path) and not (LOGIN and LOGIN.exists() and Path(path) == LOGIN.parent)]
    for path in list(others):
        if 'DiagnosticReports' in path:
            # Such a report is named after its program.
            if not re.match('node|sidelink|python', Path(path).name, re.I):
                print(f'  {path}: about a program of macOS')
                others.remove(path)
                continue
            text = subprocess.run(['sudo', 'cat', path], capture_output=True, text=True, errors='replace').stdout
            since = re.search(r'Date/Time: +(\S+ \S+)', text)
            if since and since[1] < BEGAN:
                print(f'  {path}: about a program that ran before this check began ({since[1]}, the check began {BEGAN})')
                others.remove(path)
                continue
            print(f'  {path} begins with:\n' + '\n'.join('    ' + line[:160] for line in text.splitlines()[:24]))
    for path in list(others):
        maker = who_made(path)
        print(f'  {path[:200]}: made by {maker or "nobody the log knows"}')
        if maker and re.match('/(System|usr/libexec|usr/sbin|Library/Apple)/', maker): others.remove(path)
    # The folder of the system for the start at login. SideLink makes it when it is not there, and cannot show later that it did.
    for path in list(others):
        if path.endswith(('/.config/autostart', '/Library/LaunchAgents')) and Path(path).is_dir() and not any(Path(path).iterdir()): others.remove(path); print(f'  {path}: empty, and of the system')
    check(f'{what}: nothing anywhere else', not others, others[:20])


def who_made(path):
    """The program that made this file or folder, from the log of macOS."""
    if not MAC: return None
    time.sleep(1)
    for line in MADE.read_text('utf8', 'replace').splitlines():
        if Path(path).name not in line: continue
        try: event = json.loads(line)
        except ValueError: continue
        if Path(path).name in json.dumps(event['event']): return event['process']['executable']['path']
    return None


def key_store():
    if MAC: found = subprocess.run(['security', 'find-generic-password', '-s', 'com.sidelink.secrets'], capture_output=True, text=True)
    elif WINDOWS: return 'com.sidelink.secrets' in subprocess.run(['cmdkey', '/list'], capture_output=True, text=True).stdout
    else: found = subprocess.run(['secret-tool', 'search', 'service', 'com.sidelink.secrets'], capture_output=True, text=True); return 'attribute.account' in found.stdout + found.stderr
    return found.returncode == 0


def picture(name):
    target = PICTURES / f'{name}.png'
    if MAC: subprocess.run(['screencapture', '-x', str(target)])
    if WINDOWS: subprocess.run(['powershell', '-NoProfile', '-Command', f"Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $s=[Windows.Forms.Screen]::PrimaryScreen.Bounds; $b=New-Object Drawing.Bitmap $s.Width,$s.Height; [Drawing.Graphics]::FromImage($b).CopyFromScreen(0,0,0,0,$b.Size); $b.Save('{target}')"])


def windows_shown():
    """The titles of every window a person could see now."""
    import ctypes
    titles, user = [], ctypes.windll.user32
    kind = ctypes.WINFUNCTYPE(ctypes.c_bool, ctypes.c_void_p, ctypes.c_void_p)
    def one(window, _):
        if user.IsWindowVisible(ctypes.c_void_p(window)):
            text = ctypes.create_unicode_buffer(300)
            user.GetWindowTextW(ctypes.c_void_p(window), text, 300)
            if text.value: titles.append(text.value)
        return True
    user.EnumWindows(kind(one), None)
    return titles


def is_up(seconds=90):
    end = time.time() + seconds
    while time.time() < end:
        if answers(PORT): return answers(PORT)
        time.sleep(.3)


def sidelink(*words):
    return Terminal(npx(STARTER, *words), env, cwd=tempfile.gettempdir())


def who_may_read_the_key():
    program = next((DATA / 'programs').glob('[0-9]*.[0-9]*.[0-9]*'))
    keytar = program / 'node_modules/keytar'
    account = account_of(DATA)
    check('this new folder has a key of its own', account.startswith('master-key-'), account)
    ours, official = reads_key(program / 'SideLink', keytar, account), reads_key(shutil.which('node'), keytar, account)
    pictures_of('SecurityAgent', 'key-question')
    check('the Node of SideLink reads the key without a question', ours == 'reads it without a question', ours)
    check('macOS asks when another Node from nodejs.org wants it', official == 'makes macOS ask', official)


work = Path(tempfile.mkdtemp(prefix='whole-', dir=os.environ['RUNNER_TEMP']))
subprocess.run([shutil.which('npx.cmd' if WINDOWS else 'npx'), '--version'], check=True)
if MAC:
    # Says for each new file which program made it.
    MADE = Path(os.environ['RUNNER_TEMP']) / 'made.json'
    subprocess.Popen(['sudo', 'eslogger', 'create', 'rename'], stdout=MADE.open('w'), stderr=subprocess.STDOUT)
    time.sleep(3)
    (work / 'made by this check').write_text('')
    time.sleep(2)
    print('     the log of macOS works:', who_made(work / 'made by this check') or MADE.read_text('utf8', 'replace')[:300], flush=True)
before = look()
check('no key before', not key_store())

if MAC: pictures_of('UserNotificationCenter', '0-network-question-before-sidelink')
first = sidelink('--no-open')
if first.until(r'Start at login\? \(y/N\)', 240): first.type('y\r')
check('the first start works', first.until('Apps renew only while SideLink runs') and is_up(), first.words[-900:])
picture('1-first-start')
time.sleep(8)  # It looks for phones by now.
first.show()
check('the key is in the key store', key_store())
login_on = LOGIN.exists() if LOGIN else subprocess.run(['reg', 'query', RUN, '/v', 'SideLink'], capture_output=True).returncode == 0
check('it is set to start at login', login_on)
if MAC:
    subprocess.run(f'security dump-keychain -a 2>/dev/null | grep -B22 -A45 com.sidelink.secrets | grep -vE "timedate|blob" | head -70', shell=True)
if MAC: who_may_read_the_key()
second = sidelink('--no-open')
second.end()
second.show()
check('a second start only says where it is', 'already runs on this computer. Its page: http://localhost:4010' in second.words)
compare('after the first start', before, look(), lambda path: True)
first.ctrl_c()
first.end()
first.show()
print('last-start.log after the stop:\n' + (DATA / 'programs/last-start.log').read_text('utf8', 'replace'))
check('Ctrl+C stops it', answers(PORT) is None and (first.code in (0, -2, 130) or WINDOWS), first.code)

check('nothing runs before the login', answers(PORT) is None)
log_in(LOGIN, env)
check('the start at login works', is_up(), (DATA / 'programs/last-start.log').read_text('utf8', 'replace') if (DATA / 'programs/last-start.log').exists() else 'no log')
time.sleep(25 if MAC else 4)  # Long enough for every question of macOS, also one about the Python programs.
picture('2-started-at-login')
if MAC: pictures_of('UserNotificationCenter', '2-network-question')
print('last-start.log:\n' + (DATA / 'programs/last-start.log').read_text('utf8', 'replace'))
if WINDOWS: check('and shows no window', not [title for title in windows_shown() if re.search('sidelink|node|cmd|conhost', title, re.I)], windows_shown())
if MAC: subprocess.run('sudo sfltool dumpbtm | grep -iE -B12 -A6 "sidelink" | head -60', shell=True)
removal = sidelink('remove')
check('remove asks', removal.until('or press Enter to keep them', 60), removal.words)
removal.type('\r')
removal.end()
removal.show()
check('remove stopped it', answers(PORT) is None and removal.code == 0, removal.code)
check('the key stays with the data', key_store())
compare('after remove', before, look(), lambda path: path == str(DATA) or 'Credentials' in path or (path.startswith(str(DATA)) and not path.startswith(str(DATA / 'programs'))))
if MAC: check('launchd has forgotten it', subprocess.run(['launchctl', 'print', f'gui/{os.getuid()}/com.sidelink.login'], capture_output=True).returncode != 0)

removal = sidelink('remove')
removal.until('or press Enter to keep them', 60)
removal.type('delete\r')
removal.end()
removal.show()
check('the key is gone', not key_store())
compare('after remove with the data', before, look(), lambda path: False)
check('and the last words are true', 'and its folder is gone' in re.sub(r'\s+', ' ', removal.words), removal.words[-400:])
nothing = sidelink('remove')
nothing.end()
check('a third time there is nothing', 'SideLink is not on this computer' in nothing.words, nothing.words)
if MAC: subprocess.run(['sudo', 'pkill', '-x', 'eslogger'])
print_result()
