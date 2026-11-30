#!/usr/bin/python3
"""Verify the fixed root-owned release before invoking the backup worker."""
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys

PREFIX = Path('/usr/local/libexec/epilaniya-protected-backup')
FILES = {'launcher.py', 'worker.py'}


def protected(path, directory=False):
    for item in (*reversed(path.parents), path):
        s = item.lstat()
        if s.st_uid != 0 or s.st_mode & 0o022 or stat.S_ISLNK(s.st_mode):
            raise ValueError('unprotected path')
        if item != path or directory:
            if not stat.S_ISDIR(s.st_mode):
                raise ValueError('directory required')
        elif not stat.S_ISREG(s.st_mode) or s.st_nlink != 1:
            raise ValueError('regular file required')


def read(path):
    protected(path)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, 'rb') as f:
        return f.read()


def main():
    if os.geteuid() != 0 or sys.argv[1:] not in (['capture'], ['check']):
        raise ValueError('invalid invocation')
    protected(PREFIX, True)
    release = read(PREFIX / 'active').decode('ascii').strip()
    if not re.fullmatch('[0-9a-f]{64}', release):
        raise ValueError('invalid release')
    root = PREFIX / 'releases' / release
    raw = read(root / 'manifest.json')
    if hashlib.sha256(raw).hexdigest() != release:
        raise ValueError('invalid manifest')
    manifest = json.loads(raw)
    if set(manifest) != {'format', 'files'} or manifest['format'] != 'epilaniya.protected-backup-package.v1' or set(manifest['files']) != FILES:
        raise ValueError('invalid manifest')
    for name, expected in manifest['files'].items():
        if not isinstance(expected, str) or not re.fullmatch('[0-9a-f]{64}', expected) or hashlib.sha256(read(root / name)).hexdigest() != expected:
            raise ValueError('invalid release content')
    if hashlib.sha256(read(PREFIX / 'launcher.py')).hexdigest() != manifest['files']['launcher.py']:
        raise ValueError('invalid launcher')
    os.chdir('/')
    os.execve('/usr/bin/python3', ['/usr/bin/python3', '-I', str(root / 'worker.py'), sys.argv[1]], {'PATH': '/usr/bin:/bin', 'LANG': 'C', 'HOME': '/root'})


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, TypeError, KeyError, json.JSONDecodeError):
        print('protected backup launcher failed', file=sys.stderr)
        sys.exit(1)
