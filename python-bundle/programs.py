"""
The two Python programs that come with the packaged app, and what goes into each.

There are two because of their licences. Unicorn, the engine that makes the
machine identity, is under GPL-2.0. That does not allow GPL-3.0 or Apache-2.0
parts in the same program, and pymobiledevice3 and requests are just that. So
each program holds only parts that go together, and SideLink passes text between
them. NOTICE says the same for people who read it there.

OpenSSL, which comes with Python, is under Apache-2.0 too. So sidelink-identity
has none, and nothing else to make a connection with. It gets bytes from
SideLink and gives bytes back.
"""

from dataclasses import dataclass
from importlib.metadata import distributions
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[1]

# Libraries of the system under a GNU licence, which NOTICE does not name.
NEVER_LIBRARIES = ('libreadline', 'libgdbm', 'libusb', 'libudev')


@dataclass(frozen=True)
class Program:
    name: str
    about: str
    entry: str
    lock: str
    # Asks the built program whether everything it needs is inside.
    check: tuple
    # When set, nothing else may be inside.
    only: frozenset = frozenset()
    never: frozenset = frozenset()
    excludes: tuple = ()
    # Helper scripts the program loads while it runs: (script, folder inside).
    scripts: tuple = ()
    hidden_imports: tuple = ()
    data_of: tuple = ()
    libraries_of: tuple = ()
    modules_of: tuple = ()
    metadata_of: tuple = ()
    # Code from somebody else that is part of our own scripts. Its license text is in licenses/<name>.txt.
    taken_over: tuple = ()
    # PyInstaller adds start-up hooks of its own, under Apache-2.0.
    keeps_startup_hooks: bool = True
    # When not, the build looks into the finished program and stops if it finds any.
    has_openssl: bool = True
    # Unicorn writes code while it runs. Windows ends a program with Control Flow Guard for that.
    writes_code: bool = False


PROGRAMS = {program.name: program for program in (
    Program(
        name='sidelink-identity',
        about='the program that makes the machine identity Apple asks for when you sign in',
        entry='scripts/identity-helper.py',
        lock='requirements-identity-build.lock',
        check=('--check',),
        only=frozenset({'unicorn'}),
        excludes=(
            # Only its old Python 2 half asks for these, and readline can be GPL-3.0.
            'pkg_resources', 'setuptools', 'unicorn.unicorn_py2', 'readline',
            # SideLink makes the connections, so the program needs nothing for them.
            'ssl', '_ssl', '_hashlib', 'socket', '_socket',
        ),
        hidden_imports=('mac_library',),
        data_of=('unicorn',),
        libraries_of=('unicorn',),
        modules_of=('unicorn',),
        taken_over=('os-findmy-e',),
        keeps_startup_hooks=False,
        has_openssl=False,
        writes_code=True,
    ),
    Program(
        name='sidelink-python',
        about='the program for Apple sign-in and for talking to your phone',
        entry='python-bundle/entry.py',
        lock='requirements-build.lock',
        check=('--command', 'check'),
        never=frozenset({'unicorn'}),
        scripts=(('scripts/gsa-auth-helper.py', 'gsa_helper_assets'),),
        # The sign-in helper is loaded while the program runs, so PyInstaller
        # does not see what it imports.
        hidden_imports=(
            'srp', 'srp._pysrp', 'pbkdf2', 'requests', 'charset_normalizer', 'truststore',
            'cryptography', 'cryptography.hazmat.primitives.padding', 'wcwidth',
        ),
        modules_of=('pymobiledevice3',),
        # Only its screen mirroring uses av, which brings FFmpeg, x264 and x265. Two others are only there to build
        # packages, and setuptools has a part under LGPL-3.0. adodbapi is the one part of pywin32 under a GNU licence.
        # readline and usb bring libraries of Linux under GNU licences. SideLink uses neither, and opens no windows with tkinter.
        excludes=('av', 'pkg_resources', 'setuptools', 'adodbapi', 'readline', 'usb', 'tkinter'),
        metadata_of=('pymobiledevice3', 'wcwidth', 'click', 'typer', 'typer_injector', 'coloredlogs'),
    ),
)}


def plain_name(name):
    return re.sub(r'[-_.]+', '-', name).lower()


def packages_inside(files, installed=None):
    """Which installed packages these files belong to, and which of their folders they are in."""
    owner = {}
    for package in installed or distributions():
        for file in package.files or []:
            owner[str(Path(package.locate_file(file)).resolve())] = (plain_name(package.metadata['Name']), file.parts[0])
    found = [owner[path] for path in (str(Path(file).resolve()) for file in files if file) if path in owner]
    return {name for name, _folder in found}, {folder for _name, folder in found}


def check_parts(program, files, startup_scripts=(), installed=None):
    """Stop the build when a part landed in the wrong program."""
    inside, folders = packages_inside(files, installed)
    inside -= {'pyinstaller'}
    wrong = (inside | folders) & {*program.never, *program.excludes}
    wrong |= {library for library in NEVER_LIBRARIES for file in files if Path(file).name.startswith(library)}
    if program.only:
        wrong |= inside - program.only
    if not program.keeps_startup_hooks:
        wrong |= {name for name in startup_scripts if name.startswith('pyi_rth_')}
    if wrong:
        raise SystemExit(
            f'{program.name} must not contain {", ".join(sorted(wrong))}. '
            'python-bundle/programs.py says what goes where, and why.'
        )
    return inside


OPENSSL_FILE = re.compile(r'(^|[/\\])(_?ssl|_hashlib|libssl|libcrypto)([.-]|$)', re.IGNORECASE)
# Some Pythons have OpenSSL built in, and then no file is named after it.
OPENSSL_TEXT = re.compile(rb'OpenSSL \d+\.\d+\.\d+|crypto[/\\]evp[/\\]')


CONNECTION_FILE = re.compile(r'(^|[/\\])_?socket([.-]|$)', re.IGNORECASE)


def check_openssl(program, files):
    """Stop the build when the finished program has OpenSSL and may not, or anything to make a connection with. Takes (name, contents) of each file in it."""
    if program.has_openssl:
        return
    files = list(files)
    connections = sorted({name for name, _ in files if CONNECTION_FILE.search(name)})
    if connections:
        raise SystemExit(f'{program.name} must not be able to make a connection, and {", ".join(connections)} is in it.')
    found = sorted({name for name, contents in files if OPENSSL_FILE.search(name) or OPENSSL_TEXT.search(contents)})
    if found:
        raise SystemExit(
            f'{program.name} must not contain OpenSSL, and it is in {", ".join(found)}. '
            'Build it with the Python from python.org. The one from uv has OpenSSL built in.'
        )
