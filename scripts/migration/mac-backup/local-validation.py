#!/usr/bin/env python3
"""Primitives for verifying a private backup before an attestation is issued."""
import gzip
import hashlib
import os
from pathlib import Path, PurePosixPath
import shutil
import stat
import subprocess
import tarfile
import tempfile
import time

PG_BIN = Path('/opt/homebrew/opt/postgresql@16/bin')
START_FREE = 6 * 1024**3
DURING_FREE = 4 * 1024**3

# This profile is specific to the inventoried production installation.
REQUIRED_FILES = frozenset((
    'environment.json', 'widget-session-secret', 'yclients-capture/callback-url.txt',
    'wazzup-link-sync/config.json', 'wazzup-link-sync/journal.json',
    'yclients-visit-link-ledger/ledger.json', 'yclients-visit-link-ledger-v2/ledger.json',
    *('yclients-visit-link-ledger-' + tenant + '/ledger.json' for tenant in ('641454', '705004', '1039752')),
    *('yclients-visit-link-ledger-short-name-v2-' + tenant + '/ledger.json' for tenant in ('641454', '705004', '1039752')),
    'widget-booking-20260928/staff-crosswalk.json',
    *('yclients-client-phone-subset-20260927/' + name for name in
      ('proof.json', 'run-ledger.json', 'crm-client-revisions.json', 'crm-snapshot.json',
       'manifest.json', 'visit-link-plan.json', 'visits-snapshot.json')),
))
REQUIRED_DIRS = frozenset((
    'storage', 'snapshots', 'auth-assets', 'yclients-capture/inbox',
    'yclients-client-source-proof-20260926',
    *('yclients-client-phone-subset-20260927/' + name for name in
      ('stages', 'ui', 'packets', 'wf34-ledgers', 'wf34-plans')),
))



def open_private(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077 or info.st_nlink != 1:
        os.close(fd)
        raise ValueError('BACKUP_FILE_NOT_PRIVATE')
    return fd


def hash_fd(fd):
    before = os.fstat(fd)
    os.lseek(fd, 0, os.SEEK_SET)
    digest, size = hashlib.sha256(), 0
    while chunk := os.read(fd, 1024 * 1024):
        digest.update(chunk)
        size += len(chunk)
    after = os.fstat(fd)
    if (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns, before.st_ctime_ns) != (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns, after.st_ctime_ns) or not size:
        raise ValueError('BACKUP_CHANGED')
    os.lseek(fd, 0, os.SEEK_SET)
    return {'sha256': digest.hexdigest(), 'size': size}


def check_tar(fd, expected_registry_hash=None):
    os.lseek(fd, 0, os.SEEK_SET)
    names = set()
    types = {}
    registry_regular = False
    registry_digest = None
    with os.fdopen(os.dup(fd), 'rb') as stream, tarfile.open(fileobj=stream, mode='r:gz') as archive:
        for member in archive:
            path = PurePosixPath(member.name)
            if (not member.name or path.is_absolute() or member.name != str(path) or '..' in path.parts or
                member.name in names or not (member.isfile() or member.isdir())):
                raise ValueError('RUNTIME_ARCHIVE_UNSAFE')
            names.add(member.name)
            types[member.name] = 'file' if member.isfile() else 'directory'
            if member.name == 'config/generated/registry.json':
                registry_regular = member.isfile()
            if member.isfile():
                source = archive.extractfile(member)
                digest = hashlib.sha256()
                while chunk := source.read(1024 * 1024):
                    digest.update(chunk)
                if member.name == 'config/generated/registry.json':
                    registry_digest = digest.hexdigest()
    os.lseek(fd, 0, os.SEEK_SET)
    with os.fdopen(os.dup(fd), 'rb') as raw, gzip.GzipFile(fileobj=raw) as compressed:
        while compressed.read(1024 * 1024):
            pass
    if (any(types.get(name) != 'file' for name in REQUIRED_FILES) or
            any(types.get(name) != 'directory' for name in REQUIRED_DIRS)):
        raise ValueError('RUNTIME_REQUIRED_SOURCE_MISSING')
    if not registry_regular:
        raise ValueError('RUNTIME_REGISTRY_MISSING')
    if expected_registry_hash is not None and registry_digest != expected_registry_hash:
        raise ValueError('RUNTIME_REGISTRY_MISMATCH')
    os.lseek(fd, 0, os.SEEK_SET)


def restore_runtime(fd, private_directory):
    # check_tar has rejected links, special entries, duplicate and unsafe names.
    # The private directory is freshly created, and archive permissions are not applied.
    if shutil.disk_usage(private_directory).free < START_FREE:
        raise ValueError('DISK_START_GUARD')
    workspace = Path(tempfile.mkdtemp(prefix='.runtime-restore-', dir=private_directory))
    try:
        os.lseek(fd, 0, os.SEEK_SET)
        names = set()
        with os.fdopen(os.dup(fd), 'rb') as stream, tarfile.open(fileobj=stream, mode='r:gz') as archive:
            for member in archive:
                path = PurePosixPath(member.name)
                if (not member.name or path.is_absolute() or member.name != str(path) or
                        '..' in path.parts or member.name in names or
                        not (member.isfile() or member.isdir())):
                    raise ValueError('RUNTIME_ARCHIVE_UNSAFE')
                names.add(member.name)
                target = workspace.joinpath(*path.parts)
                if member.isdir():
                    target.mkdir(mode=0o700, parents=True, exist_ok=True)
                    continue
                target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                source = archive.extractfile(member)
                digest = hashlib.sha256()
                with target.open('xb') as output:
                    os.chmod(target, 0o600)
                    while chunk := source.read(1024 * 1024):
                        if shutil.disk_usage(workspace).free < DURING_FREE:
                            raise ValueError('DISK_ONGOING_GUARD')
                        digest.update(chunk)
                        output.write(chunk)
                with target.open('rb') as restored:
                    readback = hashlib.sha256()
                    while chunk := restored.read(1024 * 1024):
                        readback.update(chunk)
                if digest.digest() != readback.digest() or target.stat().st_size != member.size:
                    raise ValueError('RUNTIME_RESTORE_MISMATCH')
    finally:
        shutil.rmtree(workspace)
        os.lseek(fd, 0, os.SEEK_SET)


def restore_dump(fd, private_directory):
    directory = Path(private_directory)
    if shutil.disk_usage(directory).free < START_FREE:
        raise ValueError('DISK_START_GUARD')
    info = directory.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError('PRIVATE_DIRECTORY_REQUIRED')
    workspace = Path(tempfile.mkdtemp(prefix='.r-', dir=directory))
    cluster = workspace / 'c'
    socket = Path(tempfile.mkdtemp(prefix='epb-', dir='/private/tmp'))
    env = {key: os.environ[key] for key in ('HOME', 'USER', 'LOGNAME', 'TMPDIR') if key in os.environ}
    env.update(PATH='/usr/bin:/bin', LC_ALL='C', PGHOST=str(socket), PGPORT='65432')
    started = False
    try:
        subprocess.run([str(PG_BIN / 'initdb'), '-D', str(cluster), '--no-locale', '--encoding=UTF8', '--auth=trust'], env=env, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=120)
        opts = "-c listen_addresses='' -c unix_socket_directories='" + str(socket).replace("'", "''") + "' -c port=65432"
        subprocess.run([str(PG_BIN / 'pg_ctl'), '-D', str(cluster), '-l', str(workspace / 'postgres.log'), '-o', opts, '-w', 'start'], env=env, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=120)
        started = True
        subprocess.run([str(PG_BIN / 'createdb'), 'backup_restore_check'], env=env, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=120)
        if shutil.disk_usage(directory).free < DURING_FREE:
            raise ValueError('DISK_ONGOING_GUARD')
        os.lseek(fd, 0, os.SEEK_SET)
        process = subprocess.Popen([str(PG_BIN / 'pg_restore'), '--format=custom', '--exit-on-error', '--no-owner', '--no-acl', '--dbname=backup_restore_check', '/dev/fd/' + str(fd)], pass_fds=(fd,), env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        deadline = time.monotonic() + 1800
        try:
            while process.poll() is None:
                if shutil.disk_usage(directory).free < DURING_FREE or time.monotonic() > deadline:
                    raise ValueError('RESTORE_GUARD')
                time.sleep(1)
            if process.returncode:
                raise ValueError('RESTORE_FAILED')
        finally:
            if process.poll() is None:
                process.kill()
                process.wait()
        if shutil.disk_usage(directory).free < DURING_FREE:
            raise ValueError('DISK_ONGOING_GUARD')
    finally:
        if started:
            stopped = subprocess.run([str(PG_BIN / 'pg_ctl'), '-D', str(cluster), '-m', 'immediate', '-w', 'stop'], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=120)
            if stopped.returncode:
                raise RuntimeError('RESTORE_CLUSTER_STOP_FAILED')
        shutil.rmtree(workspace)
        shutil.rmtree(socket)


def validate_capture(directory, restore):
    import json
    root = Path(directory)
    info = root.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError('PRIVATE_DIRECTORY_REQUIRED')
    capture_fd = open_private(root / 'capture.json')
    try:
        with os.fdopen(os.dup(capture_fd), 'rb') as source:
            facts = json.load(source)
    finally:
        os.close(capture_fd)
    database, runtime = open_private(root / 'database.dump'), None
    try:
        runtime = open_private(root / 'runtime-private.tar.gz')
        before = {'database.dump': hash_fd(database), 'runtime-private.tar.gz': hash_fd(runtime)}
        if before != facts.get('files'):
            raise ValueError('CAPTURE_HASH_MISMATCH')
        check_tar(runtime, facts.get('installationId'))
        if restore:
            restore_runtime(runtime, root)
            restore_dump(database, root)
        after = {'database.dump': hash_fd(database), 'runtime-private.tar.gz': hash_fd(runtime)}
        if after != before:
            raise ValueError('CAPTURE_CHANGED_DURING_VALIDATION')
        return facts
    finally:
        os.close(database)
        if runtime is not None:
            os.close(runtime)


if __name__ == '__main__':
    import json
    import sys
    if len(sys.argv) != 3 or sys.argv[1] not in ('restore', 'rehash'):
        raise ValueError('INVALID_COMMAND')
    print(json.dumps(validate_capture(sys.argv[2], sys.argv[1] == 'restore'), sort_keys=True, separators=(',', ':')))
