"""Plays a person who uses `npx sidelink`, in a real terminal, on one of GitHub's computers."""
import functools, http.server, io, json, os, re, select, shutil, signal, socket, subprocess, sys, tarfile, tempfile, threading, time, urllib.request
from pathlib import Path

WINDOWS, MAC = sys.platform == 'win32', sys.platform == 'darwin'
HERE = Path(__file__).resolve().parent
FILES = Path(os.environ['CHECK_FILES'])  # the .tgz of the starter and the file for this system
STARTER = next(FILES.glob('sidelink-[0-9]*.tgz'))
ARCHIVE = next(FILES.glob('sidelink-npx-*.tar.gz'))
SYSTEM = re.search(r'-([a-z0-9]+-[a-z0-9]+)\.tar\.gz$', ARCHIVE.name)[1]
failed = []
SIZE = (50, 200)
if WINDOWS:
    # GitHub starts everything with Ctrl+C switched off, and every child inherits that.
    import ctypes
    ctypes.windll.kernel32.SetConsoleCtrlHandler(None, False)


def check(what, is_true, seen=''):
    print(f"{'ok  ' if is_true else 'FAIL'} {what}" + (f'\n     saw: {seen}' if not is_true and seen != '' else ''), flush=True)
    if not is_true:
        failed.append(what)


class Terminal:
    """A program in a real terminal of its own."""
    def __init__(self, argv, env, cwd=None):
        self.text, self.code, self.is_closed = '', None, False
        print('\n$ ' + ' '.join(map(str, argv)), flush=True)
        if WINDOWS:
            import winpty
            self.pty = winpty.PtyProcess.spawn([str(word) for word in argv], env=env, cwd=cwd and str(cwd), dimensions=SIZE)
        else:
            import fcntl, pty, struct, termios
            self.pid, self.fd = pty.fork()
            if self.pid == 0:
                if cwd: os.chdir(cwd)
                os.execvpe(str(argv[0]), [str(word) for word in argv], env)
            fcntl.ioctl(self.fd, termios.TIOCSWINSZ, struct.pack('HHHH', *SIZE, 0, 0))
        self.reader = threading.Thread(target=self.read, daemon=True)
        self.reader.start()

    def read(self):
        while True:
            if not WINDOWS and not select.select([self.fd], [], [], .2)[0]:
                if self.is_closed: break
                continue
            try:
                part = self.pty.read(4096) if WINDOWS else os.read(self.fd, 4096).decode('utf8', 'replace')
            except (OSError, EOFError):
                part = ''
            if not part: break
            self.text += part
        if WINDOWS:
            self.code = self.pty.wait()
        elif self.is_closed:
            os.close(self.fd)
        else:
            status = os.waitpid(self.pid, 0)[1]
            self.code = os.waitstatus_to_exitcode(status)

    @property
    def words(self):
        return re.sub(r'\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07', '', self.text)

    def until(self, pattern, seconds=180):
        end = time.time() + seconds
        while time.time() < end:
            if re.search(pattern, self.words): return True
            if not self.reader.is_alive(): break
            time.sleep(.1)
        return bool(re.search(pattern, self.words))

    def type(self, text):
        self.pty.write(text) if WINDOWS else os.write(self.fd, text.encode())

    def ctrl_c(self):
        self.type('\x03')
        # Windows asks this about every npx, because npx is a batch file there.
        if WINDOWS and self.until('Terminate batch job', 45): self.type('Y\r')

    def end(self, seconds=30):
        self.reader.join(seconds)
        return self.code

    def show(self):
        lines = [line.split('\r')[-1] if '\r' in line.rstrip('\r') else line.rstrip('\r') for line in self.words.split('\n')]
        print('\n'.join('  | ' + line for line in lines), flush=True)


SWIFT = """
import CoreGraphics
let windows = CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as! [[String: Any]]
for window in windows where (window["kCGWindowOwnerName"] as? String) == CommandLine.arguments[1] {
  let place = window["kCGWindowBounds"] as! [String: Any]
  if (place["Width"] as! Double) > 100 && (place["Height"] as! Double) > 100 { print(window["kCGWindowNumber"]!) }
}
"""


def pictures_of(owner, name):
    """Every window of one program on a Mac, each alone."""
    # Swift leaves folders among the temporary files, and those must not look like SideLink's.
    away = Path(os.environ['RUNNER_TEMP']) / 'swift'
    away.mkdir(exist_ok=True)
    source = away / 'windows.swift'
    source.write_text(SWIFT)
    for number, window in enumerate(subprocess.run(['swift', str(source), owner], capture_output=True, text=True, env={**os.environ, 'TMPDIR': f'{away}/'}).stdout.split()):
        subprocess.run(['screencapture', '-x', '-o', f'-l{window}', f"{os.environ['CHECK_PICTURES']}/{name}-{number}.png"])


ANSWER = """on run {target, secret}
  set seen to ""
  tell application "System Events"
    repeat with agent in (processes whose name is "SecurityAgent")
      repeat with one in windows of agent
        set pressed to missing value
        repeat with part in (entire contents of one)
          try
            set seen to seen & (role of part) & ":" & (name of part) & " "
            if role of part is "AXTextField" and secret is not "" then set value of part to secret
            if role of part is "AXButton" and name of part is target then set pressed to part
          end try
        end repeat
        if pressed is not missing value then
          click pressed
          return "pressed " & target
        end if
      end repeat
    end repeat
  end tell
  return "no such button. " & seen
end run"""


def answer_macos(button, secret=''):
    """Presses a button in macOS's question about the key, when macOS lets a program do that."""
    done = subprocess.run(['osascript', '-e', ANSWER, button, secret], capture_output=True, text=True)
    print(f'     answering macOS with {button}: {(done.stdout or done.stderr).strip()[:600]}', flush=True)
    return done.stdout.startswith('pressed')


READ_KEY = "require(process.argv[1]).getPassword('com.sidelink.secrets',process.argv[2]).then(v=>console.log(v?'reads it without a question':'finds nothing'),e=>console.log('is refused: '+e.message))"
def account_of(data):
    number = (data / '.master-key.fp').read_text().split()[1:]
    return 'master-key' + ''.join('-' + one for one in number)


def reads_key(node, keytar, account):
    """What macOS does when this program reads the key. Never says the key."""
    asked = subprocess.Popen([str(node), '-e', READ_KEY, str(keytar), account], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    try: return asked.communicate(timeout=10)[0].strip()
    except subprocess.TimeoutExpired:
        asked.kill()
        return 'makes macOS ask'


def key_is_gone():
    """The key store of an Intel Mac can answer nobody while a question is open."""
    try: return subprocess.run(['security', 'find-generic-password', '-s', 'com.sidelink.secrets'], capture_output=True, timeout=20).returncode == 44
    except subprocess.TimeoutExpired: return False


def close_the_question_if_asked(removal):
    """Nobody can press Deny here. Ending the program that shows the question closes it too."""
    if not removal.until('choose Deny', 25): return
    time.sleep(1)
    subprocess.run(['sudo', 'pkill', '-x', 'SecurityAgent'])
    print('     the removal asked for Deny, and the question was closed', flush=True)


def still_there():
    if WINDOWS: return ''
    return subprocess.run(['pgrep', '-fl', 'sidelink/programs/'], capture_output=True, text=True).stdout.strip()


class Server:
    """Has the download. `way` decides how badly it behaves."""
    def __init__(self, archive=ARCHIVE, port=0):
        self.way, self.asked, outer = 'good', [], self
        content = archive.read_bytes()

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_): pass
            def do_GET(self):
                asked = self.headers.get('Range')
                outer.asked.append(asked or 'all')
                if outer.way == 'gone': return self.connection.close()
                if outer.way == 'busy': self.send_response(503); self.send_header('Content-Length', '0'); return self.end_headers()
                start = int(re.search(r'(\d+)', asked)[1]) if asked else 0
                body = content[start:]
                if outer.way == 'large':
                    self.send_response(200); self.end_headers(); self.close_connection = True
                    try: self.wfile.write(body + bytes(3_000_000))
                    except OSError: pass
                    return
                if outer.way == 'wrong': body = body[:-9] + bytes([body[-9] ^ 1]) + body[-8:]
                self.send_response(206 if asked else 200)
                if asked: self.send_header('Content-Range', f'bytes {start}-{len(content) - 1}/{len(content)}')
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                if outer.way == 'cut': body, outer.way = body[:len(body) // 3], 'gone'
                try:
                    if outer.way == 'slow':
                        self.wfile.write(body[:len(body) // 3]); body = body[len(body) // 3:]
                        while outer.way == 'slow': time.sleep(.2)
                    self.wfile.write(body)
                except OSError: pass
                self.close_connection = True
        self.http = http.server.ThreadingHTTPServer(('127.0.0.1', port), Handler)
        self.address = f'http://127.0.0.1:{self.http.server_address[1]}'
        threading.Thread(target=self.http.serve_forever, daemon=True).start()


def starter_for(server, folder, version=None, archive=None):
    """The same package, only with another address in it, and another version when asked."""
    import hashlib
    folder.mkdir(parents=True)
    out = folder / 'starter.tgz'
    with tarfile.open(STARTER) as source, tarfile.open(out, 'w:gz') as target:
        for member in source:
            content = source.extractfile(member).read()
            if member.name.endswith('downloads.json'):
                downloads = json.loads(content)
                file = downloads['files'][SYSTEM]
                file['url'] = f'{server.address}/file.tar.gz'
                if version:
                    downloads['version'] = version
                    packed = archive.read_bytes()
                    file.update(size=len(packed), sha256=hashlib.sha256(packed).hexdigest(), unpackedSize=int.from_bytes(packed[-4:], 'little'))
                content = json.dumps(downloads).encode()
            if version and member.name == 'package/package.json':
                content = json.dumps({**json.loads(content), 'version': version}).encode()
            member.size = len(content)
            target.addfile(member, io.BytesIO(content))
    return out


def npx(starter, *words, node=None):
    name = shutil.which('npx.cmd' if WINDOWS else 'npx', path=str(node) if node else None)
    return [name, '--yes', f'--package={starter}', '--', 'sidelink', *words]


def free_port():
    with socket.socket() as probe:
        probe.bind(('127.0.0.1', 0))
        return probe.getsockname()[1]


def ask(url, body=None, headers=None, method=None, seconds=120):
    request = urllib.request.Request(url, data=None if body is None else json.dumps(body).encode(), headers={'Content-Type': 'application/json', **(headers or {})}, method=method)
    with urllib.request.urlopen(request, timeout=seconds) as answer:
        return answer


def answers(port):
    try:
        with urllib.request.urlopen(f'http://127.0.0.1:{port}/api/health', timeout=3) as answer:
            return json.load(answer)['data']
    except Exception:
        return None


def new_home(folder, port, node=None):
    """A person who has nothing yet, but the folders every computer has."""
    home = folder / 'é 你 home'
    for name in {'darwin': ['Library/Application Support', 'Library/LaunchAgents'], 'win32': ['AppData/Roaming', 'AppData/Local/Temp'], 'linux': ['.config']}[sys.platform]:
        (home / name).mkdir(parents=True)
    env = {name: value for name, value in os.environ.items() if not name.startswith(('npm_', 'SIDELINK_', 'XDG_'))}
    env.update(HOME=str(home), SIDELINK_PORT=str(port), SIDELINK_DISABLE_KEYCHAIN='1', npm_config_cache=str(folder / 'npm cache'), npm_config_update_notifier='false', npm_config_registry='http://127.0.0.1:9/')
    if WINDOWS: env.update(USERPROFILE=str(home), APPDATA=str(home / 'AppData/Roaming'), LOCALAPPDATA=str(home / 'AppData/Local'))
    if node: env['PATH'] = f'{node}{os.pathsep}{env["PATH"]}'
    data = {'darwin': home / 'Library/Application Support/sidelink', 'win32': home / 'AppData/Roaming/sidelink', 'linux': home / '.config/sidelink'}[sys.platform]
    return home, data, env


def files_in(folder):
    return sorted(str(file.relative_to(folder)) for file in Path(folder).rglob('*'))


RUN = r'HKCU\Software\Microsoft\Windows\CurrentVersion\Run'


def log_in(entry, env):
    """Does with the entry what the system does at a login."""
    if MAC: return subprocess.run(['launchctl', 'bootstrap', f'gui/{os.getuid()}', str(entry)], check=True)
    if WINDOWS:
        import winreg
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN.split('\\', 1)[1]) as key: line = winreg.QueryValueEx(key, 'SideLink')[0]
        print('the entry:', line, f'({len(line)} letters)')
        return subprocess.Popen(line, creationflags=subprocess.CREATE_NEW_CONSOLE, cwd=r'C:\Windows\System32', env=env)
    subprocess.run(['desktop-file-validate', str(entry)], check=True)
    subprocess.run(['gio', 'launch', str(entry)], check=True, env=env)


def print_result():
    print('\n' + (f'{len(failed)} FAILED:\n' + '\n'.join(failed) if failed else 'All of it is as it should be.'), flush=True)
    os._exit(1 if failed else 0)
