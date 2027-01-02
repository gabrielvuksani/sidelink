import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import types
import unittest
from contextlib import redirect_stderr
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[2]


def load_module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


helper = load_module('anisette_helper', ROOT / 'scripts/anisette-helper.py')


def saved_identity(name):
    """The same layout the anisette package writes: a bz2 tar with an index."""
    output = io.BytesIO()
    with tarfile.open(fileobj=output, mode='w:bz2') as archive:
        for path, value in (('./device/device.json', {'UUID': name}), ('fs.json', {'device': './device'})):
            data = json.dumps(value).encode()
            member = tarfile.TarInfo(path)
            member.size = len(data)
            archive.addfile(member, io.BytesIO(data))
    return output.getvalue()


class FakeAnisette:
    initialized = 0
    fetched = 0
    server_is_up = True

    @classmethod
    def init(cls):
        cls.initialized += 1
        return cls(f'machine-{cls.initialized}', None)

    @classmethod
    def load(cls, *files):
        """The real one takes the saved identity, the library, or both."""
        library = next((file for file in files if isinstance(file, io.BytesIO)), None)
        state = next((file for file in files if isinstance(file, Path)), None)
        if state is None:
            cls.initialized += 1
            return cls(f'machine-{cls.initialized}', library)
        with tarfile.open(state) as archive:
            return cls(json.load(archive.extractfile('./device/device.json'))['UUID'], library)

    def __init__(self, identity, library):
        self.identity = identity
        if library is None:
            if not FakeAnisette.server_is_up:
                raise OSError('the library server is down')
            FakeAnisette.fetched += 1
        self.library = library.read() if library else b'the library'

    def save_libs(self, output):
        output.write(self.library)

    def get_data(self):
        return {'machine': self.identity}

    def save_provisioning(self, output):
        output.write(saved_identity(self.identity))


class AnisetteStateTests(unittest.TestCase):
    def setUp(self):
        FakeAnisette.initialized = 0
        FakeAnisette.fetched = 0
        FakeAnisette.server_is_up = True
        self.package_version = '1.2.4'
        version_patch = patch.object(helper, 'version', lambda _name: self.package_version)
        version_patch.start()
        self.addCleanup(version_patch.stop)
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.state = Path(self.directory.name) / 'anisette.provisioning'
        self.lock = self.state.with_suffix('.lock')
        module_patch = patch.dict('sys.modules', anisette=types.SimpleNamespace(Anisette=FakeAnisette))
        module_patch.start()
        self.addCleanup(module_patch.stop)

    def files(self):
        return sorted(path.name for path in self.state.parent.iterdir())

    def test_reuses_identity_and_keeps_state_private(self):
        first = helper.get_anisette_data(self.state)
        self.assertEqual(helper.get_anisette_data(self.state), first)
        self.assertEqual(FakeAnisette.initialized, 1)
        if os.name != 'nt':
            self.assertEqual(self.state.stat().st_mode & 0o777, 0o600)

    def test_damaged_state_is_kept_aside_and_replaced_once(self):
        whole = saved_identity('original')
        for damaged in (b'', b'not an archive', whole[:len(whole) // 2]):
            with self.subTest(size=len(damaged)):
                self.state.write_bytes(damaged)
                warning = io.StringIO()
                with redirect_stderr(warning):
                    replaced = helper.get_anisette_data(self.state)
                self.assertIn('damaged', warning.getvalue())
                copies = list(self.state.parent.glob('*.damaged-*'))
                self.assertEqual([copy.read_bytes() for copy in copies], [damaged])
                self.assertEqual(helper.get_anisette_data(self.state), replaced)
                copies[0].unlink()
        self.assertEqual(FakeAnisette.initialized, 3)

    def test_damaged_state_stays_put_when_no_new_identity_can_be_made(self):
        self.state.write_bytes(b'not an archive')
        with patch.object(FakeAnisette, 'get_data', side_effect=OSError('offline')):
            with self.assertRaisesRegex(OSError, 'offline'):
                helper.get_anisette_data(self.state)
        self.assertEqual(self.state.read_bytes(), b'not an archive')
        self.assertEqual(self.files(), [self.lock.name, self.state.name])

    def test_a_failure_to_load_a_whole_file_never_replaces_the_identity(self):
        self.state.write_bytes(saved_identity('original'))
        with patch.object(FakeAnisette, 'load', side_effect=OSError('offline')):
            with self.assertRaisesRegex(OSError, 'offline'):
                helper.get_anisette_data(self.state)
        self.assertEqual(FakeAnisette.initialized, 0)
        self.assertEqual(self.state.read_bytes(), saved_identity('original'))

    def test_failed_save_preserves_previous_identity(self):
        self.state.write_bytes(saved_identity('original'))
        with patch.object(FakeAnisette, 'save_provisioning', side_effect=OSError('disk full')):
            with self.assertRaisesRegex(OSError, 'disk full'):
                helper.get_anisette_data(self.state)
        self.assertEqual(self.state.read_bytes(), saved_identity('original'))
        self.assertEqual(self.files(), [self.lock.name, self.state.name])

    def test_waits_for_another_helper_and_recovers_when_it_is_killed(self):
        holder = subprocess.Popen(
            [sys.executable, '-c', (
                'import importlib.util, sys, time\n'
                'spec = importlib.util.spec_from_file_location("helper", sys.argv[1])\n'
                'helper = importlib.util.module_from_spec(spec); spec.loader.exec_module(helper)\n'
                'with helper.state_lock(sys.argv[2]):\n'
                '    print("locked", flush=True); time.sleep(60)\n'
            ), str(ROOT / 'scripts/anisette-helper.py'), str(self.lock)],
            stdout=subprocess.PIPE, text=True)
        self.addCleanup(holder.stdout.close)
        self.addCleanup(holder.wait)
        self.addCleanup(holder.kill)
        self.assertEqual(holder.stdout.readline().strip(), 'locked')
        with self.assertRaisesRegex(RuntimeError, 'still using'):
            with helper.state_lock(self.lock, wait_seconds=0.3):
                pass
        holder.kill()
        holder.wait()
        self.assertEqual(helper.get_anisette_data(self.state), {'machine': 'machine-1'})

    def test_library_is_fetched_once_and_a_server_that_is_down_stops_nobody(self):
        helper.get_anisette_data(self.state)
        FakeAnisette.server_is_up = False
        self.assertEqual(helper.get_anisette_data(self.state), {'machine': 'machine-1'})
        self.assertEqual(FakeAnisette.fetched, 1)
        # Also when the identity itself has to be made again.
        self.state.unlink()
        self.assertEqual(helper.get_anisette_data(self.state), {'machine': 'machine-2'})
        if os.name != 'nt':
            self.assertEqual((self.state.parent / 'anisette-library-1.2.4').stat().st_mode & 0o777, 0o600)

    def test_library_is_fetched_again_for_another_package_version_or_a_damaged_copy(self):
        helper.get_anisette_data(self.state)
        kept = self.state.parent / 'anisette-library-1.2.4'
        kept.write_bytes(kept.read_bytes()[:-1] + b'?')
        helper.get_anisette_data(self.state)
        self.assertEqual(FakeAnisette.fetched, 2)
        helper.get_anisette_data(self.state)
        self.assertEqual(FakeAnisette.fetched, 2)
        self.package_version = '1.3.0'
        helper.get_anisette_data(self.state)
        self.assertEqual(FakeAnisette.fetched, 3)
        self.assertEqual(self.files(), ['anisette-library-1.3.0', self.lock.name, self.state.name])

    def test_library_that_did_not_work_is_not_kept(self):
        with patch.object(FakeAnisette, 'get_data', side_effect=ValueError('not a library')):
            with self.assertRaises(ValueError):
                helper.get_anisette_data(self.state)
        self.assertEqual(self.files(), [self.lock.name])

    def test_sign_in_works_when_the_library_cannot_be_kept(self):
        warning = io.StringIO()
        with patch.object(FakeAnisette, 'save_libs', side_effect=OSError('disk full')), redirect_stderr(warning):
            self.assertEqual(helper.get_anisette_data(self.state), {'machine': 'machine-1'})
        self.assertIn('[sidelink] Could not keep', warning.getvalue())
        self.assertTrue(self.state.exists())


if __name__ == '__main__':
    unittest.main()
