#!/usr/bin/env python3
"""Stream one fixed installation backup and persist its server-side capture facts."""
import datetime
import hashlib
import json
import os
import re
from pathlib import Path
import secrets
import stat
import struct
import subprocess
import sys
import tarfile

ROOT = Path('/srv/epilaniya')
REGISTRY = Path('/var/lib/epilaniya-mac-backup/captures')
CHUNK = 1024 * 1024
# Persistent paths observed in the application. Lock files are process state.
RUNTIME_PATHS = (
    'storage', 'snapshots', 'auth-assets', 'widget-session-secret',
    'yclients-capture/inbox', 'yclients-capture/callback-url.txt',
    'wazzup-link-sync/config.json', 'wazzup-link-sync/journal.json',
    'wazzup-link-sync/last-run.json', 'wazzup-link-sync/preview.json',
    'yclients-visit-link-ledger/ledger.json', 'yclients-visit-link-ledger-v2/ledger.json',
    *('yclients-visit-link-ledger-' + tenant + '/ledger.json' for tenant in ('641454', '705004', '1039752')),
    *('yclients-visit-link-ledger-short-name-v2-' + tenant + '/ledger.json' for tenant in ('641454', '705004', '1039752')),
    'widget-booking-20260928/staff-crosswalk.json',
    'yclients-client-source-proof-20260926',
    'yclients-client-phone-subset-20260927/stages',
    'yclients-client-phone-subset-20260927/ui',
    'yclients-client-phone-subset-20260927/packets',
    'yclients-client-phone-subset-20260927/wf34-ledgers',
    'yclients-client-phone-subset-20260927/wf34-plans',
    'yclients-client-phone-subset-20260927/manifest.json',
    'yclients-client-phone-subset-20260927/visit-link-plan.json',
    'yclients-client-phone-subset-20260927/proof.json',
    'yclients-client-phone-subset-20260927/run-ledger.json',
    'yclients-client-phone-subset-20260927/crm-snapshot.json',
    'yclients-client-phone-subset-20260927/crm-client-revisions.json',
    'yclients-client-phone-subset-20260927/visits-snapshot.json',
)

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


def utc():
    return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')


def protected_directory(path):
    current = Path('/')
    for component in path.parts[1:]:
        current /= component
        info = current.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise RuntimeError('UNPROTECTED_REGISTRY')


def frame(kind, data):
    sys.stdout.buffer.write(kind + struct.pack('>I', len(data)) + data)
    sys.stdout.buffer.flush()


def encode(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':')).encode()


# All traversal is relative to a pinned root. Never reopen a checked pathname.
DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK


def open_root():
    return os.open(ROOT, DIR_FLAGS)


def open_directory(parent, name, device):
    fd = os.open(name, DIR_FLAGS, dir_fd=parent)
    if os.fstat(fd).st_dev != device:
        os.close(fd)
        raise RuntimeError('CROSS_DEVICE_SOURCE')
    return fd


def stable(info):
    return (info.st_dev, info.st_ino, info.st_mode, info.st_nlink, info.st_size,
            info.st_mtime_ns, info.st_ctime_ns)


def open_regular(parent, name, device):
    fd = os.open(name, FILE_FLAGS, dir_fd=parent)
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or info.st_dev != device or info.st_nlink != 1:
        os.close(fd)
        raise RuntimeError('UNSAFE_SOURCE_FILE')
    return fd, info


def read_registry():
    root = open_root()
    try:
        device = os.fstat(root).st_dev
        config = open_directory(root, 'config', device)
        try:
            generated = open_directory(config, 'generated', device)
            try:
                fd, before = open_regular(generated, 'registry.json', device)
                with os.fdopen(fd, 'rb') as source:
                    data = source.read()
                    if len(data) != before.st_size or stable(before) != stable(os.fstat(source.fileno())):
                        raise RuntimeError('SOURCE_CHANGED')
                    return data
            finally:
                os.close(generated)
        finally:
            os.close(config)
    finally:
        os.close(root)


def add_entry(output, parent, name, arcname, device, expected=None):
    # lstat is only a type hint; open and fstat enforce the type on the pinned FD.
    info = os.stat(name, dir_fd=parent, follow_symlinks=False)
    if expected == 'file' and not stat.S_ISREG(info.st_mode):
        raise RuntimeError('REQUIRED_SOURCE_TYPE')
    if expected == 'directory' and not stat.S_ISDIR(info.st_mode):
        raise RuntimeError('REQUIRED_SOURCE_TYPE')
    if stat.S_ISDIR(info.st_mode):
        fd = open_directory(parent, name, device)
        try:
            before = os.fstat(fd)
            if not os.path.samestat(info, before):
                raise RuntimeError('SOURCE_CHANGED')
            entry = tarfile.TarInfo(arcname)
            entry.type = tarfile.DIRTYPE
            entry.mode = stat.S_IMODE(before.st_mode)
            entry.uid, entry.gid, entry.mtime = before.st_uid, before.st_gid, before.st_mtime
            output.addfile(entry)
            for child in sorted(os.listdir(fd)):
                add_entry(output, fd, child, arcname + '/' + child, device)
            if stable(before) != stable(os.fstat(fd)):
                raise RuntimeError('SOURCE_CHANGED')
        finally:
            os.close(fd)
    elif stat.S_ISREG(info.st_mode):
        fd, before = open_regular(parent, name, device)
        with os.fdopen(fd, 'rb') as source:
            if not os.path.samestat(info, before):
                raise RuntimeError('SOURCE_CHANGED')
            entry = tarfile.TarInfo(arcname)
            entry.size = before.st_size
            entry.mode = stat.S_IMODE(before.st_mode)
            entry.uid, entry.gid, entry.mtime = before.st_uid, before.st_gid, before.st_mtime
            output.addfile(entry, source)
            if stable(before) != stable(os.fstat(source.fileno())):
                raise RuntimeError('SOURCE_CHANGED')
    else:
        raise RuntimeError('UNSAFE_SOURCE_FILE')


def add_optional_path(output, runtime, path, device, expected=None):
    expected = expected or ('file' if path in REQUIRED_FILES else 'directory' if path in REQUIRED_DIRS else None)
    components = path.split('/')
    parent = os.dup(runtime)
    try:
        for component in components[:-1]:
            try:
                child = open_directory(parent, component, device)
            except FileNotFoundError:
                if expected:
                    raise RuntimeError('REQUIRED_SOURCE_MISSING') from None
                return
            os.close(parent)
            parent = child
        try:
            os.stat(components[-1], dir_fd=parent, follow_symlinks=False)
        except FileNotFoundError:
            if expected:
                raise RuntimeError('REQUIRED_SOURCE_MISSING') from None
            return
        add_entry(output, parent, components[-1], path, device, expected)
    finally:
        os.close(parent)


def archive():
    root = open_root()
    try:
        device = os.fstat(root).st_dev
        runtime = open_directory(root, '.runtime', device)
        try:
            with tarfile.open(fileobj=sys.stdout.buffer, mode='w|gz') as output:
                names = sorted(os.listdir(runtime))
                for pattern in ('.json', '.env'):
                    for name in names:
                        if name.endswith(pattern):
                            add_entry(output, runtime, name, name, device, 'file' if name in REQUIRED_FILES else None)
                if 'environment.json' not in names:
                    raise RuntimeError('REQUIRED_SOURCE_MISSING')
                for path in RUNTIME_PATHS:
                    add_optional_path(output, runtime, path, device)
                # The migration tool derives ledger directories from tenant IDs.
                # Include new numeric tenants without following attacker-supplied paths.
                for name in names:
                    if re.fullmatch(r'yclients-visit-link-ledger(?:-short-name-v2)?-[0-9]+', name):
                        path = name + '/ledger.json'
                        if path not in RUNTIME_PATHS:
                            add_optional_path(output, runtime, path, device, 'file')
                config = open_directory(root, 'config', device)
                try:
                    generated = open_directory(config, 'generated', device)
                    try:
                        add_entry(output, generated, 'registry.json', 'config/generated/registry.json', device)
                    finally:
                        os.close(generated)
                finally:
                    os.close(config)
        finally:
            os.close(runtime)
    finally:
        os.close(root)


def capture_environment():
    # Read through a directory descriptor so neither component can be a symlink.
    directory = fd = None
    try:
        root = open_root()
        try:
            directory = open_directory(root, '.runtime', os.fstat(root).st_dev)
        finally:
            os.close(root)
        directory_info = os.fstat(directory)
        if directory_info.st_mode & 0o022:
            raise ValueError()
        fd = os.open('environment.json', os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_uid not in (0, directory_info.st_uid)
                or info.st_mode & 0o077 or not info.st_mode & stat.S_IRUSR):
            raise ValueError()
        if info.st_nlink != 1 or info.st_dev != directory_info.st_dev:
            raise ValueError()
        with os.fdopen(fd, 'r', encoding='utf-8') as source:
            fd = None
            cfg = json.load(source)
            if stable(info) != stable(os.fstat(source.fileno())):
                raise ValueError()
        strings = ('database', 'database_user', 'database_password', 'auth_secret', 'cookie_secret', 'csrf_secret')
        ports = ('postgres_port', 'corteza_port', 'domain_port')
        if (not isinstance(cfg, dict) or cfg.get('project_root') != str(ROOT)
                or any(not isinstance(cfg.get(k), str) or not cfg[k] for k in strings)
                or any(type(cfg.get(k)) is not int or not 1 <= cfg[k] <= 65535 for k in ports)):
            raise ValueError()
    except (OSError, ValueError, UnicodeError, TypeError):
        raise RuntimeError('RUNTIME_CONFIG_INVALID') from None
    finally:
        if fd is not None:
            os.close(fd)
        if directory is not None:
            os.close(directory)
    env = {'PATH': '/usr/bin:/bin', 'LANG': 'C', 'HOME': '/root'}
    env.update({'PGHOST': '127.0.0.1', 'PGPORT': str(cfg['postgres_port']),
                'PGUSER': cfg['database_user'], 'PGDATABASE': cfg['database'],
                'PGPASSWORD': cfg['database_password']})
    return env


def capture():
    if os.geteuid() != 0:
        raise RuntimeError('ROOT_REQUIRED')
    protected_directory(REGISTRY)
    env = capture_environment()
    # Debian PostgreSQL wrappers and their installed versions are OS packages.
    # Never load Python or other code from the service-owned data tree.
    pg_bin = Path('/usr/bin')
    env['PGOPTIONS'] = '-c default_transaction_read_only=on -c statement_timeout=600000 -c lock_timeout=2000'
    identity = subprocess.run([str(pg_bin / 'psql'), '-XAt', '-v', 'ON_ERROR_STOP=1', '-c',
        "SELECT system_identifier::text || ':' || (SELECT oid::text FROM pg_database WHERE datname=current_database()) FROM pg_control_system()"],
        env=env, check=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=30).stdout.strip()
    if not identity:
        raise RuntimeError('DATABASE_IDENTITY_UNAVAILABLE')
    registry_hash = hashlib.sha256(read_registry()).hexdigest()
    capture_id, nonce = secrets.token_hex(16), secrets.token_hex(16)
    start = utc()
    frame(b'H', encode({'captureId': capture_id, 'nonce': nonce}))
    files = {}
    commands = [
        ('database.dump', [str(pg_bin / 'pg_dump'), '-Fc', '--lock-wait-timeout=2s']),
        ('runtime-private.tar.gz', [sys.executable, '-I', str(Path(__file__).resolve()), '--archive-child']),
    ]
    for name, command in commands:
        digest, size = hashlib.sha256(), 0
        process = subprocess.Popen(command, cwd=str(ROOT), env=env, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        try:
            while chunk := process.stdout.read(CHUNK):
                digest.update(chunk)
                size += len(chunk)
                frame(b'D', chunk)
            if process.wait() != 0 or not size:
                raise RuntimeError('CAPTURE_STREAM_FAILED')
        except BaseException:
            process.kill()
            process.wait()
            raise
        files[name] = {'sha256': digest.hexdigest(), 'size': size}
        frame(b'E', name.encode())
    if hashlib.sha256(read_registry()).hexdigest() != registry_hash:
        raise RuntimeError('REGISTRY_CHANGED')
    facts = {'format': 'epilaniya.mac-capture.v1', 'captureId': capture_id, 'nonce': nonce,
             'installationId': registry_hash,
             'databaseId': hashlib.sha256(identity).hexdigest(), 'startedAt': start,
             'endedAt': utc(), 'sourcesAtomic': False, 'files': files}
    target = REGISTRY / (capture_id + '.json')
    temporary = REGISTRY / ('.' + capture_id + '.tmp')
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644)
    try:
        os.fchmod(fd, 0o640)
        with os.fdopen(fd, 'wb') as output:
            output.write(encode(facts)); output.flush(); os.fsync(output.fileno())
        os.link(temporary, target, follow_symlinks=False)
    finally:
        temporary.unlink(missing_ok=True)
    directory = os.open(REGISTRY, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)
    frame(b'F', encode(facts))


if __name__ == '__main__':
    if sys.argv[1:] == ['--archive-child']:
        if os.geteuid() != 0:
            raise RuntimeError('ROOT_REQUIRED')
        archive()
    elif not sys.argv[1:]:
        capture()
    else:
        raise RuntimeError('INVALID_COMMAND')
