"""
Runs Apple's own library for machine identities (CoreADI 4.19 for Mac) inside Unicorn.

The library is an Intel program for macOS. Unicorn is the processor here, and
this file stands in for the parts of macOS the library asks for: memory, the
clock, and a few files that exist only in memory. Nothing of this computer is
passed on. The library sees no real file, no network and no real machine.

How the library is loaded and what it needs from macOS follows os-findmy-e
(https://github.com/sacca97/os-findmy-e, commit 374d838), which was under this
license at that time:

  MIT License, Copyright (c) 2026 sacca

  Permission is hereby granted, free of charge, to any person obtaining a copy
  of this software and associated documentation files (the "Software"), to deal
  in the Software without restriction, including without limitation the rights
  to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
  copies of the Software, and to permit persons to whom the Software is
  furnished to do so, subject to the following conditions:

  The above copyright notice and this permission notice shall be included in
  all copies or substantial portions of the Software.

  THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
  IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
  FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
  AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
  LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
  OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
  SOFTWARE.
"""

import errno
import hashlib
import secrets
import struct
import time

from unicorn import UC_ARCH_X86, UC_HOOK_CODE, UC_MODE_64, Uc, UcError
from unicorn import x86_const as x86

LIBRARY_SHA256 = '2eafc3c79c7f41a8afbfbeaaf23ee5dab5ad5bda55ec8e54dbc0ddf1d20ce630'
# The library's one entrance. It is somewhere else in every other build.
ENTRANCE = 0x979A0

# Where things are in the emulated memory. The library itself begins at 0.
PAGE = 0x1000
RETURN = 0x40000000
HEAP, HEAP_SIZE = 0x41000000, 0x1000000
STACK, STACK_SIZE = 0x50000000, 0x200000
FUNCTIONS, VALUES = 0x60000000, 0x60020000
AREA_SIZE = 0x20000
SLOT = 16

# What macOS gives the library as a value. Everything else it imports is a function.
VALUE_NAMES = {
    '___stack_chk_guard', '_kCFAllocatorDefault', '_kCFBooleanFalse', '_kCFBooleanTrue', '_kCFErrorDomainOSStatus',
    '_kCFURLFileSecurityKey', '_kCFURLIsDirectoryKey', '_kCFURLIsHiddenKey', '_kCFURLTypeIdentifierKey', '_kUTTypePlainText',
}
ARGUMENTS = (x86.UC_X86_REG_RDI, x86.UC_X86_REG_RSI, x86.UC_X86_REG_RDX, x86.UC_X86_REG_RCX)

# The folder where the library keeps the identity, and the file that is the identity (0x1F5 is user 501).
FOLDER = '/Users/Shared/adi'
IDENTITY_FILE = f'{FOLDER}/adi-000001F5.pb'

# The library's name for "nobody is signed in".
NOBODY = -2
# What the library is asked to do.
INITIALIZE = 0x12DB31C5
START_IDENTITY = 0x716BD86C
FINISH_IDENTITY = 0x0B2B3196
ONE_TIME_PASSWORD = 0xCFE0B46A

O_CREAT, O_TRUNC = 0x200, 0x400
S_IFDIR, S_IFREG = 0o040000, 0o100000


class LibraryError(RuntimeError):
    """The library gave an error number of its own, or could not go on."""


def _uleb(data, at):
    value = shift = 0
    while True:
        byte = data[at]
        at += 1
        value |= (byte & 0x7F) << shift
        shift += 7
        if not byte & 0x80:
            return value, shift, byte, at


def _segments_and_imports(data):
    """What goes where in memory, and which places wait for the address of something in macOS."""
    segments, streams, at = [], [], 32
    for _ in range(struct.unpack_from('<I', data, 16)[0]):
        command, size = struct.unpack_from('<II', data, at)
        if command == 0x19:
            segments.append(struct.unpack_from('<QQQQ', data, at + 24))
        elif command & 0x7FFFFFFF == 0x22:
            # Imports that are needed at once, and those that are looked up on first use.
            streams = [struct.unpack_from('<II', data, at + 16), struct.unpack_from('<II', data, at + 32)]
        at += size

    imports = []
    for start, size in streams:
        at, end, name, addend, place = start, start + size, '', 0, 0
        while at < end:
            operation, low = data[at] & 0xF0, data[at] & 0x0F
            at += 1
            if operation == 0x20:
                _, _, _, at = _uleb(data, at)
            elif operation == 0x40:
                stop = data.index(0, at)
                name, at = data[at:stop].decode('ascii'), stop + 1
            elif operation == 0x60:
                value, bits, last, at = _uleb(data, at)
                addend = value - (1 << bits) if last & 0x40 else value
            elif operation == 0x70:
                offset, _, _, at = _uleb(data, at)
                place = segments[low][0] + offset
            elif operation == 0x80:
                offset, _, _, at = _uleb(data, at)
                place = (place + offset) % (1 << 64)
            elif operation in (0x90, 0xA0, 0xB0, 0xC0):
                count, step = 1, 8
                if operation == 0xA0:
                    offset, _, _, at = _uleb(data, at)
                    step += offset
                elif operation == 0xB0:
                    step += low * 8
                elif operation == 0xC0:
                    count, _, _, at = _uleb(data, at)
                    offset, _, _, at = _uleb(data, at)
                    step += offset
                for _ in range(count):
                    imports.append((place, name, addend))
                    place = (place + step) % (1 << 64)
    return segments, imports


class MacLibrary:
    """One start of the library. Use a new one for each identity and each password."""

    def __init__(self, library, host, identity=None):
        """`host` is the 16 bytes the library takes for this Mac. `identity` is what `finish` gave back."""
        if hashlib.sha256(library).hexdigest() != LIBRARY_SHA256:
            raise LibraryError('this is not the library SideLink knows')
        self.host = host
        self.files = {IDENTITY_FILE: bytearray(identity)} if identity else {}
        self.folders = {'/', '/Users', '/Users/Shared', FOLDER}
        self.opened = {}
        self.urls = {}
        self.failure = None
        self.heap = HEAP
        self.engine = Uc(UC_ARCH_X86, UC_MODE_64)
        self._load(library)
        self.errno = self._allocate(8)
        # The library says 1 when it is ready.
        self._ask(INITIALIZE)

    # ── What SideLink asks for ──────────────────────────────────────

    def start(self, from_apple):
        """The first half of a new identity: takes Apple's first answer and gives what Apple wants next."""
        given, size, session = (self._allocate(8) for _ in range(3))
        self._ask(START_IDENTITY, struct.pack(
            '>qQIQQQ', NOBODY, self._copy(from_apple), len(from_apple), given, size, session), 'start an identity')
        self.session = self._u32(session)
        return self._bytes_at(given, size)

    def finish(self, token, trust_key):
        """The second half. Gives back the finished identity."""
        self._ask(FINISH_IDENTITY, struct.pack(
            '>IQIQI', self.session, self._copy(token), len(token), self._copy(trust_key), len(trust_key)), 'finish the identity')
        return bytes(self.files[IDENTITY_FILE])

    def one_time_password(self):
        """The password of these 30 seconds, and the name of the machine."""
        machine, machine_size, password, password_size = (self._allocate(8) for _ in range(4))
        self._ask(ONE_TIME_PASSWORD, struct.pack(
            '>qQQQQ', NOBODY, machine, machine_size, password, password_size), 'make a one-time password')
        return self._bytes_at(password, password_size), self._bytes_at(machine, machine_size)

    def _ask(self, what, message=b'', about=None):
        """A message has a head of two numbers, and the library writes its own number over the first."""
        letter = self._copy((struct.pack('>II', 1, 1) + message).ljust(0x800, b'\0'))
        envelope = self._copy(struct.pack('<QIIQQ', letter, 8 + len(message), 4, 0, 0))
        self.engine.reg_write(x86.UC_X86_REG_RDI, what)
        self.engine.reg_write(x86.UC_X86_REG_RSI, envelope)
        top = STACK + STACK_SIZE - PAGE
        self._write_u64(top, RETURN)
        self.engine.reg_write(x86.UC_X86_REG_RSP, top)
        self.engine.reg_write(x86.UC_X86_REG_RBP, 0)
        try:
            self.engine.emu_start(ENTRANCE, RETURN)
        except UcError as error:
            raise LibraryError(f'the library stopped: {self.failure or error}') from error
        if self.failure:
            raise LibraryError(f'the library stopped: {self.failure}')
        number = struct.unpack('>i', self.engine.mem_read(letter, 4))[0]
        if number < 0:
            raise LibraryError(f'the library could not {about or "begin"} ({number})')

    # ── Loading ─────────────────────────────────────────────────────

    def _load(self, library):
        engine = self.engine
        for start, size in ((RETURN, PAGE), (HEAP, HEAP_SIZE), (STACK, STACK_SIZE), (FUNCTIONS, AREA_SIZE), (VALUES, AREA_SIZE)):
            engine.mem_map(start, size)
        segments, imports = _segments_and_imports(library)
        for start, size, offset, stored in segments:
            engine.mem_map(start, -(-size // PAGE) * PAGE)
            engine.mem_write(start, library[offset:offset + stored])

        # Each function is one "return" instruction. The engine tells us when it gets there, and we do the work.
        engine.mem_write(FUNCTIONS, b'\xc3' * AREA_SIZE)
        self.functions, self.values, addresses = {}, {}, {}
        for number, name in enumerate(dict.fromkeys(name for _, name, _ in imports)):
            if name in VALUE_NAMES:
                addresses[name] = VALUES + number * SLOT
                # A value is a pointer to something. The library only compares these pointers.
                self.values[name] = VALUES + AREA_SIZE // 2 + number * SLOT
                self._write_u64(addresses[name], self.values[name])
            else:
                addresses[name] = FUNCTIONS + number * SLOT
                self.functions[addresses[name]] = name.lstrip('_').partition('$')[0]
        for place, name, addend in imports:
            self._write_u64(place, addresses[name] + addend)
        engine.hook_add(UC_HOOK_CODE, self._call, None, FUNCTIONS, FUNCTIONS + AREA_SIZE - 1)

    def _call(self, engine, address, _size, _data):
        name = self.functions.get(address)
        if name is None:
            return
        try:
            result = getattr(self, f'do_{name}', self._nothing)(*(engine.reg_read(register) for register in ARGUMENTS))
        except Exception as error:
            # An error may not travel through the engine.
            self.failure = f'{name}: {type(error).__name__}: {error}'
            engine.emu_stop()
            return
        engine.reg_write(x86.UC_X86_REG_RAX, (result or 0) % (1 << 64))

    # ── Memory ──────────────────────────────────────────────────────

    def _allocate(self, size):
        place = self.heap
        self.heap += -(-max(size, 32) // 16) * 16
        if self.heap > HEAP + HEAP_SIZE:
            raise MemoryError('no memory left')
        return place

    def _copy(self, contents):
        place = self._allocate(len(contents))
        self.engine.mem_write(place, contents)
        return place

    def _write_u64(self, place, value):
        self.engine.mem_write(place, struct.pack('<Q', value % (1 << 64)))

    def _u32(self, place):
        return struct.unpack('<I', self.engine.mem_read(place, 4))[0]

    def _bytes_at(self, pointer, size):
        place = struct.unpack('<Q', self.engine.mem_read(pointer, 8))[0]
        return bytes(self.engine.mem_read(place, self._u32(size)))

    def _text(self, place):
        text = bytearray()
        while (byte := self.engine.mem_read(place + len(text), 1)) != b'\0':
            text += byte
        return text.decode('utf-8', 'replace')

    # ── What the library asks macOS for ─────────────────────────────

    def _nothing(self, *_):
        """Locks, notices and file attributes. Nothing else is here that they could be about."""

    def do_stack_chk_fail(self, *_):
        raise MemoryError('the stack is damaged')

    def do_malloc(self, size, *_):
        return self._allocate(size)

    def do_error(self, *_):
        return self.errno

    def _fail(self, number):
        self.engine.mem_write(self.errno, struct.pack('<I', number))
        return -1

    def do_arc4random(self, *_):
        return secrets.randbits(32)

    def do_gettimeofday(self, place, *_):
        now = time.time()
        self._write_u64(place, int(now))
        self._write_u64(place + 8, int(now % 1 * 1_000_000))

    def do_gethostuuid(self, place, *_):
        self.engine.mem_write(place, self.host)

    def do_getuid(self, *_):
        return 501

    def do_umask(self, *_):
        return 0o022

    def do_getenv(self, name, *_):
        value = {'HOME': '/Users/sidelink', 'USER': 'sidelink', 'TMPDIR': '/tmp/'}.get(self._text(name))
        return self._copy(value.encode() + b'\0') if value else 0

    # Files, in memory only

    def do_open(self, name, flags, *_):
        path = self._text(name)
        if path in self.folders:
            return self._fail(errno.EISDIR)
        if path not in self.files and not flags & O_CREAT:
            return self._fail(errno.ENOENT)
        if path not in self.files or flags & O_TRUNC:
            self.files[path] = bytearray()
        number = 3 + len(self.opened)
        self.opened[number] = [path, 0]
        return number

    def do_read(self, number, place, size, *_):
        path, at = self.opened[number]
        contents = bytes(self.files[path][at:at + size])
        self.engine.mem_write(place, contents)
        self.opened[number][1] += len(contents)
        return len(contents)

    def do_write(self, number, place, size, *_):
        path, at = self.opened[number]
        self.files[path][at:at + size] = self.engine.mem_read(place, size)
        self.opened[number][1] += size
        return size

    def do_ftruncate(self, number, size, *_):
        contents = self.files[self.opened[number][0]]
        del contents[size:]
        contents.extend(bytes(size - len(contents)))

    def do_unlink(self, name, *_):
        return 0 if self.files.pop(self._text(name), None) is not None else self._fail(errno.ENOENT)

    def do_mkdir(self, name, *_):
        path = self._text(name)
        if path in self.folders:
            return self._fail(errno.EEXIST)
        self.folders.add(path)
        return 0

    def do_lstat(self, name, place, *_):
        path = self._text(name)
        if path not in self.files and path not in self.folders:
            return self._fail(errno.ENOENT)
        return self._describe(path, place)

    def do_fstat(self, number, place, *_):
        return self._describe(self.opened[number][0], place)

    def _describe(self, path, place):
        size = len(self.files.get(path, b''))
        kind = S_IFREG if path in self.files else S_IFDIR
        # The library tells files apart by this number, so each path has its own.
        node = int.from_bytes(hashlib.sha256(path.encode()).digest()[:4], 'little') | 1
        self.engine.mem_write(place, struct.pack(
            '<IHHQIII4x64xqqi28x', 0x1000003, kind | 0o755, 1 if path in self.files else 2, node, 501, 20, 0,
            size, -(-size // 512), 4096))
        return 0

    def do_statfs(self, _name, place, *_):
        self.engine.mem_write(place, bytes(2168))

    # Files again, the way of CoreFoundation

    def do_CFURLCreateFromFileSystemRepresentation(self, _allocator, place, size, *_):
        url = self._allocate(16)
        self.urls[url] = bytes(self.engine.mem_read(place, size)).decode('utf-8', 'replace')
        return url

    def do_CFURLCopyResourcePropertyForKey(self, url, key, place, *_):
        if key == self.values['_kCFURLIsDirectoryKey']:
            value = self.values['_kCFBooleanTrue' if self.urls.get(url) in self.folders else '_kCFBooleanFalse']
        elif key == self.values['_kCFURLIsHiddenKey']:
            value = self.values['_kCFBooleanFalse']
        else:
            value = self.values['_kCFAllocatorDefault']
        self._write_u64(place, value)
        return 1

    def do_CFURLSetResourcePropertyForKey(self, *_):
        return 1

    do_CFFileSecuritySetMode = do_CSBackupSetItemExcluded = do_CFURLSetResourcePropertyForKey

    def do_NSVersionOfRunTimeLibrary(self, *_):
        return 1 << 32

    def do_objc_msgSend(self, _object, name, *_):
        return {'processInfo': VALUES, 'operatingSystem': 13, 'isOperatingSystemAtLeastVersion:': 1}.get(self._text(name), 0)
