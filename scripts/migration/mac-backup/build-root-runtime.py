#!/usr/bin/env python3
"""Build the root runtime from reviewed source and an official Node archive."""
import hashlib
import io
import json
import posixpath
from pathlib import Path
import re
import tarfile
import sys

ROOT = Path(__file__).resolve().parents[3]
FILES = ('scripts/migration/mac-backup/server-capture.py',
         'scripts/migration/mac-backup/registry.mjs', 'scripts/migration/mac-backup/root-launch.py',
         'modules/domain/math.mjs', 'modules/domain/errors.mjs',
         'modules/domain/payroll/payroll-mac-receipt.mjs', 'modules/domain/payroll/payroll-backup-binding.mjs')
NODE_ARCHIVE = 'node-v24.19.0-linux-x64.tar.xz'
NODE_MEMBER = 'node-v24.19.0-linux-x64/bin/node'

def sha(data): return hashlib.sha256(data).hexdigest()

def build(archive, sums, output):
    entries = [line.split() for line in sums.read_text().splitlines() if line.split() and line.split()[-1] == NODE_ARCHIVE]
    if len(entries) != 1 or len(entries[0]) != 2 or not re.fullmatch(r'[0-9a-f]{64}', entries[0][0]):
        raise ValueError('NODE_CHECKSUM_MISSING')
    if sha(archive.read_bytes()) != entries[0][0]: raise ValueError('NODE_ARCHIVE_HASH_MISMATCH')
    with tarfile.open(archive, 'r:xz') as source:
        matches = [m for m in source if m.name == NODE_MEMBER]
        if len(matches) != 1 or not matches[0].isfile() or matches[0].size > 200_000_000: raise ValueError('NODE_BINARY_INVALID')
        node = source.extractfile(matches[0]).read()
    contents = {name: (ROOT / name).read_bytes() for name in FILES}
    # Reject external, missing or newly introduced imports until reviewed.
    for name, data in contents.items():
        if not name.endswith('.mjs'): continue
        text = data.decode('utf8')
        if re.search(r'\bimport\s*\(', text): raise ValueError('DYNAMIC_IMPORT_FORBIDDEN')
        for specifier in re.findall(r"(?:from\s*|import\s*)['\"]([^'\"]+)['\"]", text):
            if specifier.startswith('node:'): continue
            if not specifier.startswith(('./','../')): raise ValueError('EXTERNAL_IMPORT_FORBIDDEN')
            target = posixpath.normpath((Path(name).parent / specifier).as_posix())
            if target not in contents: raise ValueError('IMPORT_OUTSIDE_BUNDLE')
    contents['bin/node'] = node
    manifest = {'format':'epilaniya.mac-root-runtime.v1','nodeArchive':NODE_ARCHIVE,
                'nodeArchiveSha256':entries[0][0], 'nodeBinarySha256':sha(node),
                'files':{name:sha(data) for name,data in sorted(contents.items())}}
    raw = json.dumps(manifest,sort_keys=True,separators=(',',':')).encode()
    contents['manifest.json'] = raw
    with tarfile.open(output, 'w:gz') as dest:
        for name,data in sorted(contents.items()):
            info=tarfile.TarInfo(name);info.size=len(data);info.mode=0o555 if name=='bin/node' else 0o444
            info.mtime=0;info.uid=info.gid=0;info.uname=info.gname=''
            dest.addfile(info,io.BytesIO(data))
    print(json.dumps({'manifestSha256':sha(raw),'nodeArchiveSha256':entries[0][0], 'nodeBinarySha256':sha(node)}))

if __name__ == '__main__':
    if len(sys.argv)!=4: raise SystemExit('usage: build-root-runtime.py NODE_ARCHIVE SHASUMS256 OUTPUT.tar.gz')
    build(*(Path(x) for x in sys.argv[1:]))
