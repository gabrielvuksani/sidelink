#!/usr/bin/env python3
"""
Builds the two Python programs that come with the packaged app.
programs.py says what goes into each, and why there are two.

Usage:
  python build.py                          Each program as one file
  python build.py --onedir                 Each program as a folder, which starts faster
  python build.py --output-dir ./dist      Somewhere else than dist/<platform>-<arch>

Each program is made in a new environment of its own, from its own lock, so the
parts of one cannot get into the other. The output folder gets

  sidelink-identity[.exe]  or  sidelink-identity/sidelink-identity[.exe]
  sidelink-python[.exe]    or  sidelink-python/sidelink-python[.exe]
  <program>-LICENSES.txt   for each
"""

import argparse
import json
import os
import platform
import shutil
import subprocess
import sys
import venv
from pathlib import Path

from licenses import check_notice, write_license_file
from programs import PROGRAMS, ROOT, check_openssl

HERE = Path(__file__).resolve().parent


def get_platform_arch():
    """Get platform-arch identifier matching Node.js conventions."""
    arch = os.environ.get('SIDELINK_ARCH')
    if not arch:
        machine = platform.machine().lower()
        arch = {'x86_64': 'x64', 'amd64': 'x64', 'arm64': 'arm64', 'aarch64': 'arm64', 'i386': 'ia32', 'i686': 'ia32', 'x86': 'ia32'}.get(machine, machine)
    return f"{os.environ.get('SIDELINK_PLATFORM') or sys.platform}-{arch}"


def make_environment(program, folder):
    """A new environment with exactly what the program's lock names."""
    # A copy of some Pythons, like uv's, does not find its own library. Links are what "python -m venv" makes too.
    venv.create(folder, clear=True, with_pip=True, symlinks=sys.platform != 'win32')
    python = folder / ('Scripts/python.exe' if sys.platform == 'win32' else 'bin/python')
    pip = [str(python), '-m', 'pip']
    subprocess.check_call([*pip, 'install', '--require-hashes', '-r', str(HERE / 'requirements-bootstrap.lock')])
    subprocess.check_call([*pip, 'install', '--no-build-isolation', '--require-hashes', '-r', str(HERE / program.lock)])
    subprocess.check_call([*pip, 'check'])
    return python


def built_program(output_dir, name, as_folder):
    file_name = f'{name}.exe' if sys.platform == 'win32' else name
    return output_dir / name / file_name if as_folder else output_dir / file_name


def files_inside(built, as_folder):
    """The name and contents of every file in a finished program."""
    from PyInstaller.archive.readers import CArchiveReader
    yield built.name, built.read_bytes()
    archive = CArchiveReader(str(built))
    for name, (*_, kind) in archive.toc.items():
        if kind == 'z':
            yield from ((module, b'') for module in archive.open_embedded_archive(name).toc)
        else:
            yield name, archive.extract(name)
    if as_folder:
        yield from ((str(file.relative_to(built.parent)), file.read_bytes()) for file in built.parent.rglob('*') if file.is_file())


def drop_windows_guard(built):
    """
    The starter of PyInstaller asks Windows for Control Flow Guard, python.exe does not. With it, Windows ends the
    program without a word as soon as Unicorn works: https://github.com/unicorn-engine/unicorn/issues/2281
    """
    import pefile
    from PyInstaller.utils.win32.winutils import update_exe_pe_checksum
    guard = pefile.DLL_CHARACTERISTICS['IMAGE_DLLCHARACTERISTICS_GUARD_CF']
    with pefile.PE(str(built), fast_load=True) as headers:
        place = headers.OPTIONAL_HEADER.get_field_absolute_offset('DllCharacteristics')
        flags = headers.OPTIONAL_HEADER.DllCharacteristics & ~guard
    with open(built, 'r+b') as file:
        file.seek(place)
        file.write(flags.to_bytes(2, 'little'))
    update_exe_pe_checksum(str(built))


def build_here(program, output_dir, as_folder):
    """Runs inside the program's own environment."""
    work = HERE / 'build' / program.name
    parts = work / 'parts.json'
    subprocess.check_call([
        sys.executable, '-m', 'PyInstaller', '--clean', '--noconfirm',
        '--distpath', str(output_dir), '--workpath', str(work / 'work'), str(HERE / 'program.spec'),
    ], cwd=ROOT, env={
        **os.environ, 'SIDELINK_PROGRAM': program.name, 'SIDELINK_PROGRAM_PARTS': str(parts),
        'SIDELINK_PROGRAM_LAYOUT': 'folder' if as_folder else 'file',
    })
    built = built_program(output_dir, program.name, as_folder)
    if not built.is_file():
        raise SystemExit(f'PyInstaller did not make {built}')
    if program.writes_code and sys.platform == 'win32':
        drop_windows_guard(built)
    check_openssl(program, files_inside(built, as_folder))
    subprocess.check_call([str(built), *program.check])
    inside = json.loads(parts.read_text(encoding='utf-8'))
    check_notice(program, inside)
    write_license_file(output_dir / f'{program.name}-LICENSES.txt', program, inside)
    print(f'Built {built}')


def main():
    parser = argparse.ArgumentParser(description='Build the Python programs of the packaged app')
    parser.add_argument('--output-dir', type=Path, default=HERE / 'dist' / get_platform_arch())
    parser.add_argument('--onedir', action='store_true', help='Build each program as a folder')
    parser.add_argument('--in-environment-of', choices=PROGRAMS, help=argparse.SUPPRESS)
    args = parser.parse_args()
    output_dir = args.output_dir.resolve()

    if args.in_environment_of:
        build_here(PROGRAMS[args.in_environment_of], output_dir, args.onedir)
        return

    output_dir.mkdir(parents=True, exist_ok=True)
    # Everything in this folder is packaged, so an earlier build must not stay.
    for name in [name for program in PROGRAMS for name in (program, f'{program}.exe', f'{program}-LICENSES.txt')] + ['THIRD-PARTY-LICENSES.txt']:
        earlier = output_dir / name
        if earlier.is_dir():
            shutil.rmtree(earlier)
        else:
            earlier.unlink(missing_ok=True)

    for program in PROGRAMS.values():
        python = make_environment(program, HERE / 'build' / program.name / 'env')
        subprocess.check_call([
            str(python), str(HERE / 'build.py'), '--in-environment-of', program.name,
            '--output-dir', str(output_dir), *(['--onedir'] if args.onedir else []),
        ])


if __name__ == '__main__':
    main()
