from email.message import Message
import importlib.util
from importlib.metadata import distributions
from pathlib import Path, PurePosixPath
import sys
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'python-bundle'))
from programs import PROGRAMS, check_openssl, check_parts, plain_name  # noqa: E402
spec = importlib.util.spec_from_file_location('bundle_licenses', ROOT / 'python-bundle/licenses.py')
licenses = importlib.util.module_from_spec(spec)
spec.loader.exec_module(licenses)


BUILD_TOOLS = {'altgraph', 'macholib', 'packaging', 'pefile', 'pyinstaller', 'pyinstaller-hooks-contrib', 'pywin32-ctypes', 'setuptools'}


class FakePackage:
    version = '1.0'

    def __init__(self, name, files):
        self.metadata = {'Name': name}
        self.contents = files
        # Python lists the files of a package with "/" on Windows too.
        self.files = [PurePosixPath(path) for path in files]

    def locate_file(self, path):
        located = self.root / path
        located.parent.mkdir(parents=True, exist_ok=True)
        located.write_text(self.contents[str(path)], encoding='utf-8')
        return located


class LicenseFileTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)

    def write(self, *packages):
        for package in packages:
            package.root = self.root / package.metadata['Name']
        output = self.root / 'licenses.txt'
        parts = {package.metadata['Name'].lower().replace('_', '-') for package in packages} - {'not-inside'}
        licenses.write_license_file(output, PROGRAMS['sidelink-python'], parts, packages)
        return output.read_text(encoding='utf-8')

    def test_prints_the_text_each_package_carries(self):
        text = self.write(
            FakePackage('zebra', {'zebra-1.0.dist-info/licenses/LICENSE': 'Zebra terms', 'zebra/license_check.py': 'code'}),
            FakePackage('Apple_Tool', {'apple_tool-1.0.dist-info/COPYING.txt': 'Apple terms'}),
        )
        self.assertLess(text.index('Apple_Tool 1.0'), text.index('zebra 1.0'))
        self.assertIn('Zebra terms', text)
        self.assertIn('Apple terms', text)
        self.assertNotIn('code', text)

    def test_says_which_program_has_openssl(self):
        for program, words in (('sidelink-identity', 'but not OpenSSL'), ('sidelink-python', 'such as OpenSSL')):
            output = self.root / program
            licenses.write_license_file(output, PROGRAMS[program], set(), [FakePackage('not-inside', {})])
            self.assertIn(words, output.read_text(encoding='utf-8'))

    def test_names_the_program_and_leaves_out_what_is_not_inside(self):
        text = self.write(
            FakePackage('zebra', {'zebra-1.0.dist-info/LICENSE': 'Zebra terms'}),
            FakePackage('not-inside', {'not_inside-1.0.dist-info/LICENSE': 'Other terms'}),
            FakePackage('pyinstaller', {'pyinstaller-1.0.dist-info/COPYING.txt': 'Starter terms'}),
        )
        self.assertIn('sidelink-python', text)
        self.assertIn('Starter terms', text)
        self.assertNotIn('Other terms', text)

    def test_leaves_out_the_terms_of_a_part_that_is_kept_out(self):
        text = self.write(FakePackage('pywin32', {
            'pywin32-312.dist-info/licenses/win32/License.txt': 'BSD terms',
            'pywin32-312.dist-info/licenses/adodbapi/license.txt': 'GNU LESSER GENERAL PUBLIC LICENSE',
        }))
        self.assertIn('BSD terms', text)
        self.assertNotIn('GNU LESSER', text)

    def test_uses_the_text_kept_here_for_a_package_that_carries_none(self):
        self.assertIn('GNU GENERAL PUBLIC LICENSE', self.write(FakePackage('unicorn', {})))

    def test_stops_the_build_for_a_package_with_no_known_terms(self):
        with self.assertRaisesRegex(SystemExit, 'mystery-package'):
            self.write(FakePackage('mystery-package', {}))


def locked_packages(program):
    """The installed packages that this program's lock names."""
    lock = (ROOT / 'python-bundle' / program.lock).read_text(encoding='utf-8')
    locked = {line.split('==')[0] for line in lock.splitlines() if '==' in line and not line.startswith((' ', '#'))}
    return [package for package in distributions() if plain_name(package.metadata['Name']) in locked - BUILD_TOOLS]


class NoticeTests(unittest.TestCase):
    """NOTICE names every part under a GNU license, and a release offers the sources of what NOTICE names."""

    def check(self, program, notice=None):
        packages = locked_packages(program)
        licenses.check_notice(program, {plain_name(package.metadata['Name']) for package in packages}, packages, notice)

    def test_names_every_part_under_a_gnu_license(self):
        for program in PROGRAMS.values():
            self.assertGreater(len(locked_packages(program)), 0, 'install python-bundle/requirements.lock first')
            self.check(program)

    def test_stops_the_build_when_one_is_missing_or_has_another_version(self):
        notice = (ROOT / 'NOTICE').read_text(encoding='utf-8')
        for program, line in (('sidelink-python', '- remotezip2 0.0.2'), ('sidelink-python', '- pylzss 0.3.4'),
                              ('sidelink-python', 'Its main part is pymobiledevice3 11.16.3'), ('sidelink-identity', 'Its main part is unicorn 2.1.4')):
            self.assertIn(line, notice)
            name, version = line.split()[-2:]
            for changed in (notice.replace(line, 'removed'), notice.replace(line, line.replace(version, '9.9.9'))):
                with self.subTest(part=name), self.assertRaisesRegex(SystemExit, f'{name} {version} under {program}'):
                    self.check(PROGRAMS[program], changed)

    def test_goes_by_what_a_package_says_or_by_the_text_it_carries(self):
        def package(license_name, text):
            made = FakePackage('zebra', {'zebra-1.0.dist-info/LICENSE': text})
            made.metadata = Message()
            for key, value in (('Name', 'zebra'), ('License', license_name)):
                made.metadata[key] = value
            directory = tempfile.TemporaryDirectory()
            self.addCleanup(directory.cleanup)
            made.root = Path(directory.name)
            return made

        self.assertTrue(licenses.is_gnu(package('GPL-3.0-or-later', 'MIT License')))
        self.assertTrue(licenses.is_gnu(package('MIT', 'GNU LESSER GENERAL PUBLIC LICENSE Version 3')))
        # An ISC text that only says it goes together with the GPL.
        self.assertFalse(licenses.is_gnu(package('ISC license', 'ISC LICENSE This license is GPL-compatible.')))


class PartsTests(unittest.TestCase):
    """GPL-2.0 parts must not meet GPL-3.0 or Apache-2.0 parts in one program."""

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)

    def check(self, program, names, startup_scripts=()):
        packages = [FakePackage(name, {f'{name}/code.py': 'code'}) for name in names]
        for package in packages:
            package.root = self.root
        files = [str(package.locate_file(f"{package.metadata['Name']}/code.py")) for package in packages]
        return check_parts(PROGRAMS[program], [*files, '/usr/lib/python3.11/json/__init__.py', ''], startup_scripts, packages)

    def test_lets_the_right_parts_in(self):
        self.assertEqual(self.check('sidelink-identity', ['unicorn']), {'unicorn'})
        self.assertEqual(self.check('sidelink-python', ['pymobiledevice3', 'requests', 'srp', 'pyinstaller']),
                         {'pymobiledevice3', 'requests', 'srp'})

    def test_stops_when_a_part_lands_in_the_wrong_program(self):
        for program, part in (('sidelink-identity', 'requests'), ('sidelink-identity', 'pymobiledevice3'), ('sidelink-identity', 'urllib3'),
                              ('sidelink-identity', 'some_new_part'), ('sidelink-python', 'unicorn'), ('sidelink-python', 'av')):
            with self.subTest(program=program, part=part):
                with self.assertRaisesRegex(SystemExit, f"{program} must not contain {part.replace('_', '-')}"):
                    self.check(program, [part])

    def test_stops_when_a_part_of_a_package_gets_in_that_has_to_stay_out(self):
        package = FakePackage('pywin32', {'win32/win32security.pyd': 'code', 'adodbapi/adodbapi.py': 'code'})
        package.root = self.root
        def check(*names):
            return check_parts(PROGRAMS['sidelink-python'], [str(package.locate_file(name)) for name in names], (), [package])
        self.assertEqual(check('win32/win32security.pyd'), {'pywin32'})
        with self.assertRaisesRegex(SystemExit, 'sidelink-python must not contain adodbapi'):
            check('win32/win32security.pyd', 'adodbapi/adodbapi.py')

    def test_stops_when_a_library_of_the_system_under_a_gnu_license_gets_in(self):
        for library in ('libreadline.so.8', 'libusb-1.0.so.0'):
            with self.subTest(library=library), self.assertRaisesRegex(SystemExit, 'must not contain lib(readline|usb)'):
                check_parts(PROGRAMS['sidelink-python'], [f'/lib/x86_64-linux-gnu/{library}'], (), [])
        self.assertEqual(check_parts(PROGRAMS['sidelink-python'], ['/lib/x86_64-linux-gnu/libssl.so.3'], (), []), set())

    def test_keeps_the_start_up_hooks_of_pyinstaller_out_of_the_identity_program(self):
        with self.assertRaisesRegex(SystemExit, 'pyi_rth_inspect'):
            self.check('sidelink-identity', ['unicorn'], ['pyiboot01_bootstrap', 'pyi_rth_inspect', 'identity-helper'])
        self.check('sidelink-python', ['srp'], ['pyi_rth_inspect'])

    def test_every_lock_holds_only_what_its_program_may_have(self):
        for program in PROGRAMS.values():
            lock = (ROOT / 'python-bundle' / program.lock).read_text(encoding='utf-8')
            locked = {line.split('==')[0] for line in lock.splitlines() if '==' in line and not line.startswith((' ', '#'))}
            self.assertFalse(locked & program.never)
            if program.only:
                self.assertLessEqual(locked - BUILD_TOOLS - set(program.excludes), program.only)

    def test_stops_when_the_finished_identity_program_has_openssl(self):
        identity, other = PROGRAMS['sidelink-identity'], PROGRAMS['sidelink-python']
        for name, contents in (
            ('lib-dynload/_ssl.cpython-311-darwin.so', b''), ('_hashlib.pyd', b''), ('ssl', b''), ('libssl.3.dylib', b''),
            ('libcrypto-3.dll', b''), ('_internal/libcrypto.so.3', b''),
            # Built into Python itself.
            ('libpython3.11.so.1.0', b'\0OpenSSL 3.5.5 27 Jan 2026\0'), ('python311.dll', b'\0crypto\\evp\\digest.c\0'),
        ):
            with self.subTest(name=name), self.assertRaisesRegex(SystemExit, 'must not contain OpenSSL'):
                check_openssl(identity, [('sidelink-identity', b''), (name, contents)])
            check_openssl(other, [(name, contents)])
        check_openssl(identity, [('hashlib', b''), ('_sha256.pyd', b'crypto'), ('libunicorn.so.2', b'aes'), ('mac_library', b'')])
        for name in ('_socket.pyd', 'lib-dynload/_socket.cpython-311-darwin.so', 'socket'):
            with self.assertRaisesRegex(SystemExit, 'must not be able to make a connection'):
                check_openssl(identity, [('hashlib', b''), (name, b'')])


if __name__ == '__main__':
    unittest.main()
