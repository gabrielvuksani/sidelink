"""Shows whether a program asks Windows for Control Flow Guard, and makes a copy that does not, or that does."""
import sys, pefile
source, target = sys.argv[1:3]; on = len(sys.argv) > 3
data = bytearray(open(source, 'rb').read()); pe = pefile.PE(data=bytes(data), fast_load=True)
flags = pe.OPTIONAL_HEADER.DllCharacteristics; print('flags', hex(flags), 'control flow guard:', bool(flags & 0x4000))
at = pe.OPTIONAL_HEADER.get_field_absolute_offset('DllCharacteristics'); data[at:at + 2] = (flags | 0x4000 if on else flags & ~0x4000).to_bytes(2, 'little')
open(target, 'wb').write(data)
