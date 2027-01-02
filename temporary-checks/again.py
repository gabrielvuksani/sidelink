"""SideLink runs since the login, and somebody types `npx sidelink` again: again.py"""
from person import *

HOME = Path.home()
DATA = {'darwin': HOME / 'Library/Application Support/sidelink', 'win32': Path(os.environ.get('APPDATA', '')) / 'sidelink', 'linux': HOME / '.config/sidelink'}[sys.platform]
LOGIN = {'darwin': HOME / 'Library/LaunchAgents/com.sidelink.login.plist', 'win32': None, 'linux': HOME / '.config/autostart/com.sidelink.login.desktop'}[sys.platform]
work = Path(tempfile.mkdtemp(prefix='again '))
env = {name: value for name, value in os.environ.items() if not name.startswith('SIDELINK_')}
opened = work / 'opened.txt'
if not WINDOWS:
    # Stands in for the program that opens a page, and notes what it was asked for.
    (work / 'bin').mkdir()
    tool = work / 'bin' / ('open' if MAC else 'xdg-open')
    tool.write_text(f'#!/bin/sh\necho "$@" >> "{opened}"\n'); tool.chmod(0o755)
    env.update(PATH=f'{work / "bin"}:{env["PATH"]}', DISPLAY=env.get('DISPLAY', ':0'))
    env.pop('SSH_CONNECTION', None)
starter = starter_for(Server(), work / 'package')
sidelink = lambda *words: Terminal(npx(starter, *words), env, cwd=work)


def was_opened(page):
    """On Windows the real browser opens, so this looks at what it was started with."""
    end = time.time() + 30
    while time.time() < end:
        if WINDOWS:
            seen = subprocess.run(['powershell', '-NoProfile', '-Command', "(Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'edge|chrome|firefox|iexplore' }).CommandLine"], capture_output=True, text=True, errors='replace').stdout
        else: seen = opened.read_text() if opened.exists() else ''
        if page in seen: return seen.count(page)
        time.sleep(1)
    return 0


def forget_browser():
    if WINDOWS: subprocess.run(['taskkill', '/F', '/IM', 'msedge.exe'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    else: opened.unlink(missing_ok=True)


def is_up(seconds=60):
    end = time.time() + seconds
    while time.time() < end:
        if answers(4010): return answers(4010)
        time.sleep(.3)


first = sidelink()
if first.until(r'Start at login\? \(y/N\)', 240): first.type('y\r')
check('the first start works', first.until('Apps renew only', 90))
check('and opens its page', was_opened('http://localhost:4010') > 0)
first.ctrl_c(); first.end(); forget_browser()
log_in(LOGIN, env)
check('it runs since the login', is_up())
time.sleep(2)
print('     the note in the data folder:', (DATA / 'running.json').read_text())
second = sidelink()
second.end(60)
second.show()
check('the second one says where it runs, without an error', f'already runs on this computer. Its page: http://localhost:4010' in second.words and second.code == 0, second.code)
check('and opens that page', was_opened('http://localhost:4010') > 0)
check('only one runs', answers(4010) and not answers(4011))
removal = sidelink('remove', '--with-data'); removal.end(120)
check('all gone', not DATA.exists() and not still_there(), still_there())
print_result()
