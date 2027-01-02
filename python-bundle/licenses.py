"""Collect the license text of every package that goes into one Python program.

The result ships beside the program, because most of these licenses ask for
their text to travel with the copy.
"""

import re
import sys
from importlib.metadata import distributions
from pathlib import Path

from programs import ROOT, plain_name
from sources import gnu_parts

KEPT_HERE = Path(__file__).resolve().parent / 'licenses'
LICENSE_FILE = re.compile(r'\.dist-info/(?:.*/)?(?:licen[cs]e|copying|notice)[^/]*$', re.IGNORECASE)
RULE = '=' * 72
GNU_LICENSE = re.compile(r'\bGNU\b|\bL?GPL|\bAGPL')
GNU_TEXT = re.compile(r'GNU (?:LESSER |LIBRARY |AFFERO )?GENERAL PUBLIC LICENSE')


def license_texts(package, left_out=()):
    """What the package says its terms are, without those of a part that programs.py keeps out."""
    name = plain_name(package.metadata['Name'])
    carried = [
        file for file in package.files or []
        if LICENSE_FILE.search(file.as_posix()) and not {*file.parts} & {*left_out}
    ]
    if carried:
        return [
            Path(package.locate_file(file)).read_text(encoding='utf-8', errors='replace').strip() for file in carried
        ]
    kept = KEPT_HERE / f'{name}.txt'
    if kept.exists():
        return [kept.read_text(encoding='utf-8').strip()]
    raise SystemExit(f'{name} carries no license text. Find its terms and add python-bundle/licenses/{name}.txt.')


def packages_of(parts, packages=None):
    """The parts inside, and PyInstaller, whose starter begins the program."""
    wanted = {*parts, 'pyinstaller'}
    return sorted(
        (package for package in packages or distributions() if plain_name(package.metadata['Name']) in wanted),
        key=lambda package: package.metadata['Name'].lower(),
    )


def is_gnu(package, left_out=()):
    """What a package says about itself and the texts it carries do not always agree. One of them is enough."""
    metadata = package.metadata
    said = [metadata.get('License-Expression'), (metadata.get('License') or '').split('\n')[0]]
    said += [name for name in metadata.get_all('Classifier') or [] if name.startswith('License')]
    return any(GNU_LICENSE.search(text or '') for text in said) or any(
        GNU_TEXT.search(text[:400]) for text in license_texts(package, left_out))


def check_notice(program, parts, packages=None, notice=None):
    """Stop the build when a part under a GNU license is not in NOTICE, because releases offer the sources NOTICE names."""
    notice = notice or (ROOT / 'NOTICE').read_text(encoding='utf-8')
    chapter = next((text for text in notice.split('\n\n\n') if text.startswith(f'{program.name} ')), '')
    named = gnu_parts(chapter)
    missing = [
        f"{plain_name(package.metadata['Name'])} {package.version}" for package in packages_of(parts, packages)
        if is_gnu(package, program.excludes) and named.get(plain_name(package.metadata['Name'])) != package.version
    ]
    if missing:
        raise SystemExit(f'NOTICE does not name {", ".join(missing)} under {program.name}, and that is under a GNU license.')


def write_license_file(output_path, program, parts, packages=None):
    found = packages_of(parts, packages)
    texts = [
        f'Licenses of the parts in {program.name}, {program.about}.\n'
        'SideLink starts it as a separate program and only passes text to and from it.\n\n'
        f'It also contains Python {sys.version.split()[0]} and the libraries that come with it,\n'
        f'{"such as" if program.has_openssl else "but not"} OpenSSL: https://docs.python.org/3/license.html',
    ]
    for name in program.taken_over:
        texts.append(f"{RULE}\n{name}, parts of it in SideLink's own scripts\n{RULE}\n\n{(KEPT_HERE / f'{name}.txt').read_text(encoding='utf-8').strip()}")
    for package in found:
        texts.append(f"{RULE}\n{package.metadata['Name']} {package.version}\n{RULE}\n\n" + '\n\n'.join(license_texts(package, program.excludes)))
    Path(output_path).write_text('\n\n\n'.join(texts) + '\n', encoding='utf-8')
