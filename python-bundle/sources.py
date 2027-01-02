#!/usr/bin/env python3
"""
Collects the source packages of the parts under a GNU licence, so a release can
offer them next to the programs. NOTICE names the parts, the locks name the
versions and checksums.

Usage:
  python sources.py sources.zip
"""

import hashlib
import json
import re
import sys
import urllib.request
import zipfile
from pathlib import Path

from programs import PROGRAMS, ROOT

HERE = Path(__file__).resolve().parent
PART = re.compile(r'^(?:- |Its main part is )([a-z0-9-]+) ([\w.]+)[:,] (.*(?:GPL).*)$', re.MULTILINE)


def gnu_parts(notice):
    return {name: version for name, version, _licence in PART.findall(notice)}


def locked_checksums(lock, name, version):
    entry = re.search(rf'^{re.escape(name)}=={re.escape(version)}(?=[ ;\\]).*?(?=^\S|\Z)', lock, re.MULTILINE | re.DOTALL)
    return set(re.findall(r'sha256:([0-9a-f]{64})', entry.group())) if entry else set()


def fetch(url):
    with urllib.request.urlopen(url, timeout=60) as response:
        return response.read()


def main(output):
    parts = gnu_parts((ROOT / 'NOTICE').read_text(encoding='utf-8'))
    locks = [(HERE / program.lock).read_text(encoding='utf-8') for program in PROGRAMS.values()]
    with zipfile.ZipFile(output, 'w') as archive:
        for name, version in sorted(parts.items()):
            files = json.loads(fetch(f'https://pypi.org/pypi/{name}/{version}/json'))['urls']
            source = next((file for file in files if file['packagetype'] == 'sdist'), None)
            if source is None:
                raise SystemExit(f'{name} {version} has no source package on PyPI. Add its source another way.')
            contents = fetch(source['url'])
            if not any(hashlib.sha256(contents).hexdigest() in locked_checksums(lock, name, version) for lock in locks):
                raise SystemExit(f'The source package of {name} {version} is not the one the lock names.')
            archive.writestr(source['filename'], contents)
            print(f'{name} {version}: {source["filename"]}, {len(contents) / 1_000_000:.1f} MB')
        archive.write(ROOT / 'NOTICE', 'NOTICE')


if __name__ == '__main__':
    main(sys.argv[1])
