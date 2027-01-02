"""The program that makes the machine identity: one question, one answer, no connection and no file but the library."""
import base64
import importlib.util
import io
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

SCRIPT = Path(__file__).resolve().parents[2] / 'scripts/identity-helper.py'
spec = importlib.util.spec_from_file_location('identity_helper', SCRIPT)
helper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(helper)

text = lambda contents: base64.b64encode(contents).decode()
# What SideLink writes is UTF-8. Windows opens it with another alphabet.
typed = lambda lines: io.TextIOWrapper(io.BytesIO(lines.encode('utf-8')), encoding='cp1252')


class FakeLibrary:
    made = []

    def __init__(self, library, host, identity=None):
        FakeLibrary.made.append((library, host, identity))

    def start(self, from_apple):
        return b'for apple after ' + from_apple

    def finish(self, token, trust_key):
        return b'identity of ' + token + trust_key

    def one_time_password(self):
        return b'password', b'machine'


class IdentityHelperTests(unittest.TestCase):
    def setUp(self):
        FakeLibrary.made = []
        self.library = tempfile.NamedTemporaryFile(delete=False)
        self.library.write(b'the library')
        self.library.close()
        self.addCleanup(Path(self.library.name).unlink)

    def run_with(self, *lines):
        output = io.StringIO()
        with mock.patch.dict(sys.modules, {'mac_library': SimpleNamespace(MacLibrary=FakeLibrary)}), \
                mock.patch.object(sys, 'argv', ['identity-helper']), mock.patch.object(sys, 'stdout', output), \
                mock.patch.object(sys, 'stdin', typed(''.join(json.dumps(line, ensure_ascii=False) + '\n' for line in lines))):
            code = helper.main()
        return code, [json.loads(line) for line in output.getvalue().splitlines()]

    def test_makes_a_password_with_the_saved_identity(self):
        self.assertEqual(self.run_with({'do': 'password', 'library': self.library.name, 'host': text(b'host'), 'identity': text(b'saved')}),
                         (0, [{'password': text(b'password'), 'machine': text(b'machine')}]))
        self.assertEqual(FakeLibrary.made, [(b'the library', b'host', b'saved')])

    def test_finds_the_library_of_somebody_with_an_accent_in_their_name(self):
        folder = tempfile.TemporaryDirectory(prefix='é 你 ')
        self.addCleanup(folder.cleanup)
        library = Path(folder.name) / 'library'
        library.write_bytes(b'another library')
        code, _ = self.run_with({'do': 'password', 'library': str(library), 'host': text(b'host'), 'identity': text(b'saved')})
        self.assertEqual((code, FakeLibrary.made[0][0]), (0, b'another library'))

    def test_makes_an_identity_in_two_steps(self):
        start = {'do': 'start', 'library': self.library.name, 'host': text(b'host'), 'from_apple': text(b'one')}
        self.assertEqual(self.run_with(start, {'token': text(b'two'), 'trust_key': text(b'three')}),
                         (0, [{'for_apple': text(b'for apple after one')}, {'identity': text(b'identity of twothree')}]))
        self.assertEqual(len(FakeLibrary.made), 1)

    def test_ends_when_sidelink_does_or_asks_for_something_else(self):
        start = {'do': 'start', 'library': self.library.name, 'host': text(b'host'), 'from_apple': text(b'one')}
        code, lines = self.run_with(start)
        self.assertEqual((code, lines[-1]), (1, {'error': 'EOFError: SideLink ended before it answered'}))
        code, lines = self.run_with({**start, 'do': 'dance'})
        self.assertEqual((code, lines), (1, [{'error': 'ValueError: nobody taught this program to dance'}]))

    def test_says_what_is_missing(self):
        code, lines = self.run_with({'do': 'password', 'library': '/nowhere', 'host': text(b'host')})
        self.assertEqual(code, 1)
        self.assertIn('nowhere', lines[0]['error'])


class RealProgramTests(unittest.TestCase):
    def test_every_part_is_here(self):
        result = subprocess.run([sys.executable, str(SCRIPT), '--check'], capture_output=True, text=True)
        self.assertEqual((result.returncode, json.loads(result.stdout)), (0, {'ok': True, 'modules': {'mac_library': True, 'unicorn': True}}))

    def test_loads_nothing_that_can_make_a_connection(self):
        code = f'import sys; sys.argv = ["x", "--check"]; sys.path.insert(0, {str(SCRIPT.parent)!r})\n' \
               f'import runpy\ntry: runpy.run_path({str(SCRIPT)!r}, run_name="__main__")\nexcept SystemExit: pass\n' \
               'print([name for name in ("socket", "ssl", "urllib3", "http.client", "urllib.request") if name in sys.modules])'
        result = subprocess.run([sys.executable, '-c', code], capture_output=True, text=True)
        self.assertEqual(result.stdout.splitlines()[-1], '[]')


if __name__ == '__main__':
    unittest.main()
