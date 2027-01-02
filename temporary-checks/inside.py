"""Shows what is inside the finished programs, and that the check finds OpenSSL where it is."""
import sys
from pathlib import Path
sys.path.insert(0, 'python-bundle')
from build import built_program, files_inside
from programs import PROGRAMS, OPENSSL_FILE, OPENSSL_TEXT, check_openssl
from dataclasses import replace
output, as_folder = Path(sys.argv[1]), len(sys.argv) > 2
identity = PROGRAMS['sidelink-identity']
names = [name for name, _ in files_inside(built_program(output, identity.name, as_folder), as_folder)]
libraries = [name for name in names if '.so' in name or name.endswith(('.dylib', '.dll', '.pyd'))]
print(len(names), 'files in sidelink-identity; the libraries:'); print(*sorted(libraries), sep='\n')
print('packages:', sorted({name.split('.')[0] for name in names if '/' not in name and '\\' not in name}))
if not as_folder:
    other = PROGRAMS['sidelink-python']
    found = [(name, bool(OPENSSL_FILE.search(name)), bool(OPENSSL_TEXT.search(data))) for name, data in files_inside(built_program(output, other.name, False), False) if OPENSSL_FILE.search(name) or OPENSSL_TEXT.search(data)]
    print('sidelink-python has OpenSSL in (name, by its name, by its text):', *found, sep='\n'); assert found
    try:
        check_openssl(replace(other, has_openssl=False), files_inside(built_program(output, other.name, False), False))
    except SystemExit as error:
        print('the check would stop:', str(error)[:200])
    else:
        raise SystemExit('the check missed it')
