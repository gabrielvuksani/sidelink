# The PyInstaller recipe for both programs. build.py says which one to make.
import json
import os
import sys

sys.path.insert(0, SPECPATH)
from PyInstaller.utils.hooks import collect_data_files, collect_dynamic_libs, collect_submodules, copy_metadata
from programs import PROGRAMS, ROOT, check_parts

program = PROGRAMS[os.environ['SIDELINK_PROGRAM']]
as_folder = os.environ['SIDELINK_PROGRAM_LAYOUT'] == 'folder'

hidden_imports = list(program.hidden_imports)
for package in program.modules_of:
    hidden_imports += collect_submodules(package)
datas = [(str(ROOT / script), folder) for script, folder in program.scripts]
for package in program.data_of:
    datas += collect_data_files(package)
for package in program.metadata_of:
    datas += copy_metadata(package)

analysis = Analysis(
    [str(ROOT / program.entry)],
    binaries=[library for package in program.libraries_of for library in collect_dynamic_libs(package)],
    datas=datas,
    hiddenimports=hidden_imports,
    excludes=list(program.excludes),
)
scripts = analysis.scripts
if not program.keeps_startup_hooks:
    scripts = [entry for entry in scripts if not entry[0].startswith('pyi_rth_')]

binaries = analysis.binaries
if sys.platform == 'darwin':
    from oldest_macos import check_macos

    # PyInstaller also takes what it finds here by name. Homebrew made that for this Mac's own macOS, and nothing needs it.
    binaries = [entry for entry in binaries if not entry[1].startswith(('/usr/local/lib/', '/opt/homebrew/lib/'))]
    check_macos(program, [entry[1] for entry in binaries])

parts = check_parts(
    program,
    [entry[1] for entry in (*analysis.pure, *binaries, *analysis.datas)],
    [entry[0] for entry in scripts],
)
with open(os.environ['SIDELINK_PROGRAM_PARTS'], 'w', encoding='utf-8') as output:
    json.dump(sorted(parts), output)

options = {'name': program.name, 'strip': not as_folder and sys.platform != 'win32', 'console': True}
modules = PYZ(analysis.pure)
if as_folder:
    COLLECT(EXE(modules, scripts, exclude_binaries=True, **options), binaries, analysis.datas, name=program.name)
else:
    EXE(modules, scripts, binaries, analysis.datas, **options)
