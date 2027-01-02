"""Checks that the programs still start on the oldest macOS the README promises."""

from macholib.mach_o import LC_BUILD_VERSION, LC_VERSION_MIN_MACOSX
from macholib.MachO import MachO

OLDEST = (12, 0)


def needed_macos(file):
    needed = (0, 0)
    for header in MachO(str(file)).headers:
        for load_command, command, _data in header.commands:
            if load_command.cmd in (LC_BUILD_VERSION, LC_VERSION_MIN_MACOSX):
                version = command.minos if load_command.cmd == LC_BUILD_VERSION else command.version
                needed = max(needed, (version >> 16, version >> 8 & 0xff))
    return needed


def check_macos(program, libraries):
    """Stop the build when a library was made for a newer macOS only."""
    newer = {file: needed for file in libraries if (needed := needed_macos(file)) > OLDEST}
    if newer:
        raise SystemExit(f'{program.name} must start on macOS {OLDEST[0]}, but these parts need a newer one: ' + ', '.join(
            f'{file} ({major}.{minor})' for file, (major, minor) in sorted(newer.items())))
