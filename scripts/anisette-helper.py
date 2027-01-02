#!/usr/bin/env python3
"""
Anisette header generator for SideLink.

Generates Apple anisette (machine provisioning) data required for
Apple GSA authentication. Uses the `anisette` Python package which
emulates Apple's ADI (Apple Device Identity) protocol.

Usage:
  SIDELINK_ANISETTE_STATE_PATH=/private/anisette.provisioning python3 scripts/anisette-helper.py
  python3 scripts/anisette-helper.py --check     (proves the parts are here, asks Apple nothing)

The state file holds this computer's machine identity. Apple asks for a new
code whenever it sees a machine it does not know, so the file is reused.

Outputs:
  JSON object with anisette headers to stdout.

Apple's library (~3 MB) comes from a small server run by the anisette package's
author. It is fetched once and kept beside the state file, so that server being
down does not stop anyone who has signed in before.

In the packaged app this script is the whole program sidelink-identity.
"""

import hashlib
import io
import json
import os
import sys
import tarfile
import tempfile
import time
from contextlib import contextmanager
from importlib.metadata import version
from pathlib import Path

# Use the OS trust store so Apple Root CA is trusted on macOS
try:
    import truststore
    truststore.inject_into_ssl()
except ImportError:
    pass


def _try_lock(handle):
    if os.name == 'nt':
        import msvcrt
        handle.seek(0)
        msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
    else:
        import fcntl
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)


@contextmanager
def state_lock(lock_path, wait_seconds=25):
    """Hold a lock the system drops with this process, even if it is killed."""
    with open(lock_path, 'a+b') as handle:
        deadline = time.monotonic() + wait_seconds
        while True:
            try:
                _try_lock(handle)
                break
            except OSError as error:
                if time.monotonic() >= deadline:
                    raise RuntimeError('Another SideLink sign-in is still using the Apple machine identity') from error
                time.sleep(0.1)
        yield


def _is_damaged(saved):
    """True when the saved bytes no longer hold a machine identity."""
    try:
        with tarfile.open(fileobj=io.BytesIO(saved), mode='r:bz2') as archive:
            device = json.load(archive.extractfile('fs.json'))['device']
            json.load(archive.extractfile(f'{device}/device.json'))
        return False
    except (tarfile.TarError, EOFError, OSError, KeyError, TypeError, ValueError):
        return True


def _replace_file(path, contents, before_replacing=lambda: None):
    """Write the whole file or leave the old one as it was."""
    # mkstemp makes the file private to this user.
    fd, temporary_path = tempfile.mkstemp(prefix='.anisette-', dir=path.parent)
    try:
        with os.fdopen(fd, 'wb') as output:
            output.write(contents)
            output.flush()
            os.fsync(output.fileno())
        before_replacing()
        os.replace(temporary_path, path)
    finally:
        if os.path.exists(temporary_path):
            os.unlink(temporary_path)


def _contents(save):
    output = io.BytesIO()
    save(output)
    return output.getvalue()


def _read_library(path):
    """Apple's library from an earlier run, or None when it has to be fetched."""
    try:
        saved = path.read_bytes()
    except FileNotFoundError:
        return None
    checksum, library = saved[:32], saved[32:]
    return io.BytesIO(library) if hashlib.sha256(library).digest() == checksum else None


def _keep_library(path, machine):
    """Keep a library that just worked. A new package version may need another one."""
    try:
        library = _contents(machine.save_libs)
        _replace_file(path, hashlib.sha256(library).digest() + library)
        for older in path.parent.glob('anisette-library-*'):
            if older != path:
                older.unlink()
    except OSError as error:
        # The sign-in itself worked, and the next one fetches the library again.
        print(f'[sidelink] Could not keep a copy of Apple\'s library: {error}', file=sys.stderr)


def get_anisette_data(state_path):
    """Return fresh headers for this computer's one saved machine identity."""
    from anisette import Anisette

    state_path = Path(state_path)
    state_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    library_path = state_path.with_name(f"anisette-library-{version('anisette')}")
    with state_lock(state_path.with_suffix('.lock')):
        # Reading comes first: a file we may not open is a problem to report,
        # not a damaged identity to replace.
        damaged = state_path.exists() and _is_damaged(state_path.read_bytes())
        reuse = state_path.exists() and not damaged
        library = _read_library(library_path)
        # What is not here, the package fetches. It only reads a kept library
        # through load(), which without a state file starts a new identity.
        saved = ([state_path] if reuse else []) + ([library] if library else [])
        machine = Anisette.load(*saved) if saved else Anisette.init()
        data = machine.get_data()

        def keep_damaged():
            if not damaged:
                return
            copy = state_path.with_name(f'{state_path.name}.damaged-{time.time_ns()}')
            os.replace(state_path, copy)
            print(f'[sidelink] The saved Apple machine identity was damaged. It was kept as {copy.name} '
                  'and replaced, so Apple will ask for a code once.', file=sys.stderr)

        _replace_file(state_path, _contents(machine.save_provisioning), keep_damaged)
        if not library:
            _keep_library(library_path, machine)
        return data


def check():
    """Prove that every part is here, without asking Apple for anything."""
    parts = {}
    for name, use in {
        'anisette': lambda: version('anisette'),
        # Starting the engine needs its own library, not only the Python part.
        'unicorn': lambda: __import__('unicorn').Uc(2, 0),
        'truststore': lambda: __import__('truststore'),
    }.items():
        try:
            __import__(name)
            use()
            parts[name] = True
        except Exception as error:
            parts[name] = f'{type(error).__name__}: {error}'
    whole = all(part is True for part in parts.values())
    print(json.dumps({'ok': whole, 'modules': parts}))
    sys.exit(0 if whole else 1)


def main():
    if sys.argv[1:] == ['--check']:
        check()

    try:
        from anisette import Anisette  # noqa: F401
    except ImportError:
        print(
            json.dumps({
                "error": "Python 'anisette' package not installed. "
                         "Run: npm install (or .venv/bin/pip install anisette)"
            }),
            file=sys.stdout,
        )
        sys.exit(1)

    try:
        state_path = os.environ.get('SIDELINK_ANISETTE_STATE_PATH')
        if not state_path:
            raise RuntimeError('SIDELINK_ANISETTE_STATE_PATH is required to keep one Apple machine identity')
        print(json.dumps(get_anisette_data(state_path)))
    except Exception as e:
        print(json.dumps({"error": f'{type(e).__name__}: {e}'}), file=sys.stdout)
        sys.exit(1)


if __name__ == "__main__":
    main()
