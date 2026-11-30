#!/usr/bin/env python3
"""Build a small package. Transfer the printed manifest hash independently."""
import hashlib
import io
import json
from pathlib import Path
import sys
import tarfile

root = Path(__file__).resolve().parent
files = {name: (root / name).read_bytes() for name in ('worker.py', 'launcher.py')}
manifest = {'format': 'epilaniya.protected-backup-package.v1', 'files': {name: hashlib.sha256(data).hexdigest() for name, data in sorted(files.items())}}
raw = json.dumps(manifest, sort_keys=True, separators=(',', ':')).encode()
files['manifest.json'] = raw
with tarfile.open(sys.argv[1], 'x:gz') as tar:
    for name, data in sorted(files.items()):
        entry = tarfile.TarInfo(name)
        entry.mode, entry.size, entry.mtime, entry.uid, entry.gid = 0o444, len(data), 0, 0, 0
        tar.addfile(entry, io.BytesIO(data))
print(hashlib.sha256(raw).hexdigest())
