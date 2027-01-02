"""Apple's library cannot be here, so a tiny one of our own goes the same way: loaded, bound and asked."""
import hashlib
import struct
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'scripts'))
import mac_library
from mac_library import FOLDER, IDENTITY_FILE, LibraryError, MacLibrary

# It asks macOS for memory and for the name of this Mac, and hands that name out as the machine and the
# first four bytes of it as the password. To everything else it only says "good".
CODE = bytes.fromhex(
    '53415457488b1e81ff6ab4e0cf0f8500000000bf1000000048c7c000200000ff104989c44889c748c7c108200000488b01482d34120000ffd0'
    '488b4b10480fc94c8921488b4b18480fc9c70110000000488b4b20480fc94c8921488b4b28480fc9c70104000000'
    'c703000000015f415c5bc3').replace(bytes.fromhex('0f8500000000'), bytes.fromhex('0f854e000000'))
ENTRANCE = 0x1000
HOST = bytes(range(16))


def made_up_library(code=CODE):
    """Two parts in memory. The second has places for the addresses of malloc and gethostuuid."""
    def import_of(name, offset, addend):
        # Which name, which place, and what to add to the address. The library takes that away again.
        return b'\x40' + name + b'\0' + b'\x60' + addend + b'\x71' + offset + b'\x90'
    imports = import_of(b'_malloc', b'\x00', b'\x00') + import_of(b'_gethostuuid', b'\x08', b'\xb4\xa4\x00') + b'\x00'

    def part(name, start, size, offset, stored):
        return struct.pack('<II16sQQQQIIII', 0x19, 72, name, start, size, offset, stored, 7, 7, 0, 0)
    commands = (part(b'__TEXT', 0, 0x2000, 0, 0x2000) + part(b'__DATA', 0x2000, 0x1000, 0x2000, 16)
                + struct.pack('<12I', 0x80000022, 48, 0, 0, 0x2100, len(imports), 0, 0, 0, 0, 0, 0))
    file = bytearray(struct.pack('<8I', 0xFEEDFACF, 0x01000007, 3, 6, 3, len(commands), 0, 0) + commands)
    file = file.ljust(ENTRANCE, b'\0') + code
    return bytes(file.ljust(0x2100, b'\0') + imports)


class WithMadeUpLibrary(unittest.TestCase):
    def begin(self, code=CODE, **given):
        library = made_up_library(code)
        for name, value in {'LIBRARY_SHA256': hashlib.sha256(library).hexdigest(), 'ENTRANCE': ENTRANCE}.items():
            patch = mock.patch.object(mac_library, name, value)
            patch.start()
            self.addCleanup(patch.stop)
        return MacLibrary(library, HOST, **given)


class MadeUpLibraryTests(WithMadeUpLibrary):
    def test_gets_what_it_asks_macos_for_and_its_answer_comes_back(self):
        self.assertEqual(self.begin().one_time_password(), (HOST[:4], HOST))

    def test_only_the_library_sidelink_knows_is_run(self):
        with self.assertRaisesRegex(LibraryError, 'not the library SideLink knows'):
            MacLibrary(made_up_library(), HOST)

    def test_says_the_number_the_library_gives(self):
        # mov rbx, [rsi]; mov dword [rbx], -45061 the other way round; ret
        with self.assertRaisesRegex(LibraryError, r'could not begin \(-45061\)'):
            self.begin(bytes.fromhex('488b1e' 'c703ffff4ffb' 'c3'))

    def test_a_library_that_runs_astray_ends_with_an_error(self):
        # jmp to an address where nothing is
        with self.assertRaisesRegex(LibraryError, 'the library stopped'):
            self.begin(bytes.fromhex('48c7c000000070' 'ffe0'))

    def test_a_wrong_wish_does_not_travel_through_the_engine(self):
        library = self.begin()
        with mock.patch.object(library, '_allocate', side_effect=[library._allocate(8)] * 6 + [MemoryError('no memory left')]):
            with self.assertRaisesRegex(LibraryError, 'malloc: MemoryError: no memory left'):
                library.one_time_password()


class FilesInMemoryTests(WithMadeUpLibrary):
    """The library keeps the identity in files. They are never on the disk."""

    def setUp(self):
        self.library = self.begin()

    def text(self, text):
        return self.library._copy(text.encode() + b'\0')

    def number(self):
        return struct.unpack('<I', self.library.engine.mem_read(self.library.errno, 4))[0]

    def test_a_file_is_made_written_read_and_gone(self):
        library, name = self.library, self.text(IDENTITY_FILE)
        self.assertEqual((library.do_open(name, 0), self.number()), (-1, 2))
        file = library.do_open(name, mac_library.O_CREAT | 1)
        self.assertEqual(library.do_write(file, library._copy(b'the identity'), 12), 12)
        self.assertEqual(library.files, {IDENTITY_FILE: bytearray(b'the identity')})
        again, place = library.do_open(name, 0), library._allocate(64)
        self.assertEqual([library.do_read(again, place, 64), library.do_read(again, place, 64)], [12, 0])
        self.assertEqual(bytes(library.engine.mem_read(place, 12)), b'the identity')
        self.assertEqual([library.do_unlink(name), library.do_unlink(name)], [0, -1])

    def test_a_file_can_be_cut_and_emptied(self):
        library, name = self.library, self.text(IDENTITY_FILE)
        file = library.do_open(name, mac_library.O_CREAT)
        library.do_write(file, library._copy(b'the identity'), 12)
        library.do_ftruncate(file, 3)
        self.assertEqual(library.files[IDENTITY_FILE], b'the')
        library.do_open(name, mac_library.O_TRUNC)
        self.assertEqual(library.files[IDENTITY_FILE], b'')

    def test_describes_files_and_folders(self):
        library, place = self.library, self.library._allocate(144)
        library.do_open(self.text(IDENTITY_FILE), mac_library.O_CREAT)
        library.files[IDENTITY_FILE] += bytes(600)
        for name, kind, size in ((IDENTITY_FILE, 0o100755, 600), (FOLDER, 0o040755, 0)):
            self.assertEqual(library.do_lstat(self.text(name), place), 0)
            about = bytes(library.engine.mem_read(place, 144))
            self.assertEqual((struct.unpack_from('<H', about, 4)[0], struct.unpack_from('<q', about, 96)[0]), (kind, size))
        self.assertEqual((library.do_lstat(self.text('/etc/hosts'), place), self.number()), (-1, 2))

    def test_begins_with_the_identity_it_is_given(self):
        library = self.begin(identity=b'saved')
        self.assertEqual(library.files, {IDENTITY_FILE: bytearray(b'saved')})


if __name__ == '__main__':
    unittest.main()
