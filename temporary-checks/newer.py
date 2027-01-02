"""The key in the next versions of SideLink: one with the same Node, one with another. In a key store with a password this check knows."""
from person import *

DATA = Path.home() / 'Library/Application Support/sidelink'
env = {name: value for name, value in os.environ.items() if not name.startswith('SIDELINK_')}
work = Path(tempfile.mkdtemp(prefix='newer ', dir=os.environ['RUNNER_TEMP']))
store = str(work / 'check.keychain-db')
usual = subprocess.run(['security', 'default-keychain'], capture_output=True, text=True).stdout.strip().strip('"')
for words in (['create-keychain', '-p', 'pw', store], ['set-keychain-settings', store], ['unlock-keychain', '-p', 'pw', store], ['list-keychains', '-d', 'user', '-s', store, usual], ['default-keychain', '-s', store]):
    subprocess.run(['security', *words], check=True)


def version_of(archive_version, node=None):
    archive = work / f'{archive_version}.tar.gz'
    subprocess.run(['node', str(HERE / 'next.cjs'), str(ARCHIVE), archive_version, str(archive), *([str(node)] if node else [])], check=True)
    return starter_for(Server(archive), work / archive_version, archive_version, archive)


def other_node():
    version, arch = '22.23.1', {'arm64': 'arm64', 'x86_64': 'x64'}[os.uname().machine]
    with urllib.request.urlopen(f'https://nodejs.org/dist/v{version}/node-v{version}-darwin-{arch}.tar.gz') as answer, tarfile.open(fileobj=io.BytesIO(answer.read())) as tar:
        (work / 'node').write_bytes(tar.extractfile(f'node-v{version}-darwin-{arch}/bin/node').read())
    (work / 'node').chmod(0o755)
    subprocess.run(['node', '-e', "require('./scripts/npx/sign-node.cjs').signNode(process.argv[1])", str(work / 'node')], check=True)
    return work / 'node'


def start(starter, question=False):
    terminal = Terminal(npx(starter, '--no-open'), env, cwd=work)
    if question and terminal.until(r'Start at login\? \(y/N\)', 240): terminal.type('\r')
    return terminal


def identity():
    program = next(folder for folder in (DATA / 'programs').glob('[0-9]*.[0-9]*.[0-9]*')) / 'SideLink'
    return re.search(r'^CDHash=(.*)$', subprocess.run(['codesign', '-d', '--verbose=4', str(program)], capture_output=True, text=True).stderr, re.M)[1]


slow = os.uname().machine == 'x86_64'  # GitHub's Intel Mac
mark = lambda what: print(f'     {time.strftime("%H:%M:%S")} {what}', flush=True)
first = start(starter_for(Server(), work / 'first'), question=True)
check('the first version makes the key', first.until('Apps renew only', 240), first.words[-500:])
seen = identity(); print('     its Node is', seen)
first.ctrl_c(); first.end()

mark('packs the next version'); starter = version_of('9.0.1'); mark('starts it')
second = start(starter)
check('the next version reads it without a question', second.until('Apps renew only', 240 if slow else 60), second.words[-500:])
mark('it runs')
check('and says nothing about one', 'asks once more' not in second.words, second.words[-500:])
print('     the Node of 9.0.1 is', identity()); check('because its Node is the same', identity() == seen)
second.show(); second.ctrl_c(); second.end()

mark('packs the one with another Node'); starter = version_of('9.0.2', other_node()); mark('starts it')
third = start(starter)
check('a version with another Node says that macOS asks once more', third.until('asks once more', 240), third.words[-500:])
third.until('is still starting', 60)
time.sleep(3)
pictures_of('SecurityAgent', 'newer-key-question')
check('macOS asks, and SideLink waits', 'Apps renew only' not in third.words and third.reader.is_alive(), third.words[-500:])
answered = answer_macos('Always Allow', 'pw')
if answered:
    check('after Always Allow it runs', third.until('Apps renew only', 30), third.words[-500:])
    third.show(); third.ctrl_c(); third.end()
    again = start(starter)
    check('and is not asked again', again.until('Apps renew only', 30), again.words[-500:])
    again.ctrl_c(); again.end()
else:
    third.show()

removal = Terminal(npx(starter, 'remove', '--with-data'), env, cwd=work)
began = time.time()
close_the_question_if_asked(removal)
removal.end(180)
removal.show()
print(f'     the removal took {time.time() - began:.0f} seconds')
left = sorted(entry.name for entry in DATA.iterdir()) if DATA.exists() else []
# When the key does not go, its mark stays, so that the next removal tries again.
check('all gone, without a program left', left == (['.master-key.fp'] if "is still in your computer's key store" in removal.words else []) and not still_there(), (left, still_there()))
gone = key_is_gone()
print('     the key is', 'gone' if gone else 'still there, because questions that were cut off block the key store of this Mac')
check('the key is gone, or the removal says that it stayed', gone or "is still in your computer's key store" in removal.words)
for words in (['default-keychain', '-s', usual], ['list-keychains', '-d', 'user', '-s', usual], ['delete-keychain', store]):
    try: subprocess.run(['security', *words], timeout=20)
    except subprocess.TimeoutExpired: print('     the key store does not answer:', words[0])
print_result()
