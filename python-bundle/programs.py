"""
The two Python programs that come with the packaged app, and what goes into each.

There are two because of their licences. Unicorn, the engine that makes the
machine identity, is under GPL-2.0. That does not allow GPL-3.0 or Apache-2.0
parts in the same program, and pymobiledevice3 and requests are just that. So
each program holds only parts that go together, and SideLink passes text between
them. NOTICE says the same for people who read it there.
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
    # PyInstaller adds start-up hooks of its own, under Apache-2.0.
    keeps_startup_hooks: bool = True


PROGRAMS = {program.name: program for program in (
    Program(
        name='sidelink-identity',
        about='the program that makes the machine identity Apple asks for when you sign in',
        entry='scripts/anisette-helper.py',
        lock='requirements-identity-build.lock',
        check=('--check',),
        only=frozenset({
            'anisette', 'appdirs', 'certifi', 'fs', 'pyelftools', 'six',
            'truststore', 'typing-extensions', 'unicorn', 'urllib3',
        }),
        # Only its old Python 2 half asks for these, and readline can be GPL-3.0.
        excludes=('pkg_resources', 'setuptools', 'unicorn.unicorn_py2', 'readline'),
        hidden_imports=('anisette', 'truststore'),
        data_of=('anisette', 'unicorn'),
        libraries_of=('unicorn',),
        modules_of=('unicorn',),
        metadata_of=('anisette',),
        keeps_startup_hooks=False,
    ),
    Program(
        name='sidelink-python',
        about='the program for Apple sign-in and for talking to your phone',
        entry='python-bundle/entry.py',
        lock='requirements-build.lock',
        check=('--command', 'check'),
        never=frozenset({'anisette', 'unicorn'}),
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
