#!/usr/bin/python3
"""Run reviewed installer through python -I stdin, never from app-owned checkout."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys
import tarfile
import tempfile

PREFIX = Path('/usr/local/libexec/epilaniya-protected-backup')
FILES = {'launcher.py', 'worker.py'}


def protected(path, directory=False):
    for p in (*reversed(path.parents), path):
        s = p.lstat()
        if s.st_uid != 0 or s.st_mode & 0o022 or stat.S_ISLNK(s.st_mode):
            raise ValueError('unprotected path')
        if p != path or directory:
            if not stat.S_ISDIR(s.st_mode):
                raise ValueError('directory required')
        elif not stat.S_ISREG(s.st_mode) or s.st_nlink != 1:
            raise ValueError('regular file required')


def sha(data):
    return hashlib.sha256(data).hexdigest()


def main():
    if os.geteuid() != 0 or len(sys.argv) != 3 or not re.fullmatch('[0-9a-f]{64}', sys.argv[2]):
        raise ValueError('invalid invocation')
    archive = Path(sys.argv[1])
    if not archive.is_absolute() or '..' in archive.parts:
        raise ValueError('invalid archive path')
    protected(archive)
    fd = os.open(archive, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, 'rb') as f, tarfile.open(fileobj=f, mode='r:gz') as tar:
        entries = tar.getmembers()
        if len(entries) != 3 or {e.name for e in entries} != FILES | {'manifest.json'} or any(not e.isfile() or e.size > 1000000 for e in entries):
            raise ValueError('invalid package')
        content = {e.name: tar.extractfile(e).read() for e in entries}
    raw = content.pop('manifest.json')
    manifest = json.loads(raw)
    if sha(raw) != sys.argv[2] or set(manifest) != {'format', 'files'} or manifest['format'] != 'epilaniya.protected-backup-package.v1' or set(manifest['files']) != FILES or any(sha(content[n]) != manifest['files'][n] for n in FILES):
        raise ValueError('package mismatch')
    protected(PREFIX.parent, True)
    PREFIX.mkdir(mode=0o755, exist_ok=True)
    protected(PREFIX, True)
    lock_fd = os.open(PREFIX / '.install.lock', os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    lock_info = os.fstat(lock_fd)
    if not stat.S_ISREG(lock_info.st_mode) or lock_info.st_uid != 0 or lock_info.st_mode & 0o077 or lock_info.st_nlink != 1:
        raise ValueError('invalid install lock')
    fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    releases = PREFIX / 'releases'
    releases.mkdir(mode=0o755, exist_ok=True)
    protected(releases, True)
    launcher = PREFIX / 'launcher.py'
    if launcher.exists() or launcher.is_symlink():
        protected(launcher)
        with launcher.open('rb') as f:
            if sha(f.read()) != manifest['files']['launcher.py']:
                raise ValueError('launcher change requires separate maintenance')
    elif (PREFIX / 'active').exists() or (PREFIX / 'active').is_symlink():
        raise ValueError('active release without launcher')
    target = releases / sys.argv[2]
    if target.exists() or target.is_symlink():
        protected(target, True)
        if {p.name for p in target.iterdir()} != FILES | {'manifest.json'}:
            raise ValueError('existing release mismatch')
        for name, data in {**content, 'manifest.json': raw}.items():
            protected(target / name)
            with (target / name).open('rb') as f:
                if f.read() != data:
                    raise ValueError('existing release mismatch')
    else:
        stage = Path(tempfile.mkdtemp(prefix='.stage-', dir=releases))
        for name, data in {**content, 'manifest.json': raw}.items():
            with (stage / name).open('xb') as f:
                f.write(data)
                f.flush()
                os.fchmod(f.fileno(), 0o444)
                os.fsync(f.fileno())
        os.chmod(stage, 0o555)
        fd = os.open(stage, os.O_RDONLY | os.O_DIRECTORY)
        os.fsync(fd)
        os.close(fd)
        os.rename(stage, target)
        fd = os.open(releases, os.O_RDONLY | os.O_DIRECTORY)
        os.fsync(fd)
        os.close(fd)
    if not launcher.exists():
        fd, temporary = tempfile.mkstemp(prefix='.launcher-', dir=PREFIX)
        with os.fdopen(fd, 'wb') as f:
            f.write(content['launcher.py'])
            f.flush()
            os.fchmod(f.fileno(), 0o444)
            os.fsync(f.fileno())
        os.rename(temporary, launcher)
        fd = os.open(PREFIX, os.O_RDONLY | os.O_DIRECTORY)
        os.fsync(fd)
        os.close(fd)
    fd, temporary = tempfile.mkstemp(prefix='.active-', dir=PREFIX)
    with os.fdopen(fd, 'wb') as f:
        f.write((sys.argv[2] + '\n').encode())
        f.flush()
        os.fchmod(f.fileno(), 0o444)
        os.fsync(f.fileno())
    os.replace(temporary, PREFIX / 'active')
    fd = os.open(PREFIX, os.O_RDONLY | os.O_DIRECTORY)
    os.fsync(fd)
    os.close(fd)
    os.close(lock_fd)
    print('installed', sys.argv[2])


if __name__ == '__main__':
    main()
