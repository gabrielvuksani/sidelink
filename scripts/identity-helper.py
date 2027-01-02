#!/usr/bin/env python3
"""
Makes the machine identity Apple asks for when you sign in, and its passwords.

SideLink starts this program anew for each of the two. It writes one line of
JSON to it and reads one line back. Bytes are base64.

  {"do": "password", "library": "<path>", "host": "...", "identity": "..."}
  -> {"password": "...", "machine": "..."}

  {"do": "start", "library": "<path>", "host": "...", "from_apple": "..."}
  -> {"for_apple": "..."}
  then, with Apple's answer to that: {"token": "...", "trust_key": "..."}
  -> {"identity": "..."}

When something goes wrong the line is {"error": "..."}. The program makes no
connection and opens no file but Apple's library. SideLink fetches that, asks
Apple, and keeps the identity.

To see whether every part is here, without Apple's library:
  python3 scripts/identity-helper.py --check

In the packaged app this script is the whole program sidelink-identity.
"""

import base64
import json
import sys
from pathlib import Path


def read_line():
    # As bytes, because Windows would read the text in its own old alphabet.
    line = sys.stdin.buffer.readline()
    if not line:
        raise EOFError('SideLink ended before it answered')
    return json.loads(line)


def write_line(**fields):
    print(json.dumps({name: base64.b64encode(value).decode('ascii') for name, value in fields.items()}), flush=True)


def run():
    from mac_library import MacLibrary
    ask = read_line()
    if ask['do'] not in ('password', 'start'):
        raise ValueError(f'nobody taught this program to {ask["do"]}')
    given = {name: base64.b64decode(ask[name]) for name in ('host', 'identity', 'from_apple') if name in ask}
    library = MacLibrary(Path(ask['library']).read_bytes(), given['host'], given.get('identity'))
    if ask['do'] == 'password':
        password, machine = library.one_time_password()
        write_line(password=password, machine=machine)
        return
    write_line(for_apple=library.start(given['from_apple']))
    answer = read_line()
    write_line(identity=library.finish(base64.b64decode(answer['token']), base64.b64decode(answer['trust_key'])))


def run_engine():
    """Run two instructions. The second goes nowhere, and coming back from that is what a system can forbid."""
    from unicorn import UC_ARCH_X86, UC_ERR_FETCH_UNMAPPED, UC_MODE_64, Uc, UcError
    from unicorn.x86_const import UC_X86_REG_RAX
    engine = Uc(UC_ARCH_X86, UC_MODE_64)
    engine.mem_map(0x1000, 0x1000)
    engine.mem_write(0x1000, bytes.fromhex('b807000000' 'ffe1'))  # mov eax, 7; jmp rcx
    try:
        engine.emu_start(0x1000, 0x2000)
    except UcError as error:
        if error.errno == UC_ERR_FETCH_UNMAPPED and engine.reg_read(UC_X86_REG_RAX) == 7:
            return
        raise
    raise RuntimeError('the engine ran past the end')


def check():
    parts = {}
    for name, use in {'mac_library': lambda: __import__('mac_library'), 'unicorn': run_engine}.items():
        try:
            use()
            parts[name] = True
        except Exception as error:
            parts[name] = f'{type(error).__name__}: {error}'
    whole = all(part is True for part in parts.values())
    print(json.dumps({'ok': whole, 'modules': parts}))
    return 0 if whole else 1


def main():
    if sys.argv[1:] == ['--check']:
        return check()
    try:
        run()
        return 0
    except Exception as error:
        print(json.dumps({'error': f'{type(error).__name__}: {error}'}), flush=True)
        return 1


if __name__ == '__main__':
    sys.exit(main())
