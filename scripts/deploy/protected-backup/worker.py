#!/usr/bin/python3
"""Root-only capture and verification. Paths and commands are fixed."""
import ctypes
import datetime as dt
import fcntl
import hashlib
import io
import json
import os
from pathlib import Path
import re
import secrets
import signal
import shutil
import stat
import subprocess
import sys
import tarfile

SOURCE = Path('/srv/epilaniya')
STATE = Path('/var/lib/epilaniya-protected-backup')
CONFIG = Path('/etc/epilaniya/protected-backup/config.json')
PG = Path('/usr/lib/postgresql/16/bin')
CHUNK = 1024 * 1024
MAX_REGISTRY_BYTES = 16 * 1024 * 1024
DIR = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
FILE = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
NAME = re.compile(r'capture-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{32}\Z')
HASH = re.compile(r'[0-9a-f]{64}\Z')


def protected(path, directory=False):
    path = Path(path)
    if not path.is_absolute() or '..' in path.parts:
        raise ValueError('invalid protected path')
    for item in (*reversed(path.parents), path):
        info = item.lstat()
        if info.st_uid != 0 or info.st_mode & 0o022 or stat.S_ISLNK(info.st_mode):
            raise ValueError('unprotected path')
        if item != path or directory:
            if not stat.S_ISDIR(info.st_mode):
                raise ValueError('directory required')
        elif not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError('regular file required')


def stable(s):
    return (s.st_dev, s.st_ino, s.st_mode, s.st_nlink, s.st_size, s.st_mtime_ns, s.st_ctime_ns)


def open_dir(fd, name, device):
    out = os.open(name, DIR, dir_fd=fd)
    if os.fstat(out).st_dev != device:
        os.close(out)
        raise ValueError('cross-device source')
    return out


def open_file(fd, name, device):
    out = os.open(name, FILE, dir_fd=fd)
    info = os.fstat(out)
    if not stat.S_ISREG(info.st_mode) or info.st_dev != device or info.st_nlink != 1:
        os.close(out)
        raise ValueError('unsafe source file')
    return out, info


def source_registry(root, device):
    config = open_dir(root, 'config', device)
    try:
        generated = open_dir(config, 'generated', device)
        try:
            fd, before = open_file(generated, 'registry.json', device)
            with os.fdopen(fd, 'rb') as f:
                if before.st_size > MAX_REGISTRY_BYTES:
                    raise ValueError('registry too large')
                data = f.read(MAX_REGISTRY_BYTES + 1)
                if len(data) != before.st_size or len(data) > MAX_REGISTRY_BYTES or stable(before) != stable(os.fstat(f.fileno())):
                    raise ValueError('registry changed')
                return data
        finally:
            os.close(generated)
    finally:
        os.close(config)


def add_entry(tar, parent, name, arcname, device):
    hint = os.stat(name, dir_fd=parent, follow_symlinks=False)
    if stat.S_ISDIR(hint.st_mode):
        fd = open_dir(parent, name, device)
        try:
            before = os.fstat(fd)
            if not os.path.samestat(hint, before):
                raise ValueError('source changed')
            entry = tarfile.TarInfo(arcname)
            entry.type = tarfile.DIRTYPE
            entry.mode = stat.S_IMODE(before.st_mode)
            entry.uid, entry.gid, entry.mtime = before.st_uid, before.st_gid, before.st_mtime
            tar.addfile(entry)
            for child in sorted(os.listdir(fd)):
                add_entry(tar, fd, child, arcname + '/' + child, device)
            if stable(before) != stable(os.fstat(fd)):
                raise ValueError('source directory changed')
        finally:
            os.close(fd)
    elif stat.S_ISREG(hint.st_mode):
        fd, before = open_file(parent, name, device)
        with os.fdopen(fd, 'rb') as f:
            if not os.path.samestat(hint, before):
                raise ValueError('source changed')
            entry = tarfile.TarInfo(arcname)
            entry.size = before.st_size
            entry.mode = stat.S_IMODE(before.st_mode)
            entry.uid, entry.gid, entry.mtime = before.st_uid, before.st_gid, before.st_mtime
            tar.addfile(entry, f)
            if stable(before) != stable(os.fstat(f.fileno())):
                raise ValueError('source file changed')
    else:
        raise ValueError('unsafe source entry')


def archive(path, expected_registry):
    root = os.open(SOURCE, DIR)
    try:
        device = os.fstat(root).st_dev
        runtime = open_dir(root, '.runtime', device)
        try:
            before = os.fstat(runtime)
            names = sorted(os.listdir(runtime))
            registry = source_registry(root, device)
            if hashlib.sha256(registry).hexdigest() != expected_registry:
                raise ValueError('installation identity mismatch')
            with path.open('xb') as out:
                os.fchmod(out.fileno(), 0o600)
                with tarfile.open(fileobj=out, mode='w|gz') as tar:
                    for name in names:
                        if name.endswith(('.json', '.env')) or name in ('storage', 'snapshots', 'auth-assets'):
                            add_entry(tar, runtime, name, name, device)
                    entry = tarfile.TarInfo('config/generated/registry.json')
                    entry.size = len(registry)
                    entry.mode = 0o600
                    tar.addfile(entry, io.BytesIO(registry))
                out.flush()
                os.fsync(out.fileno())
            if stable(before) != stable(os.fstat(runtime)) or names != sorted(os.listdir(runtime)):
                raise ValueError('runtime changed')
            if hashlib.sha256(source_registry(root, device)).hexdigest() != expected_registry:
                raise ValueError('installation identity changed')
        finally:
            os.close(runtime)
    finally:
        os.close(root)


def config():
    protected(CONFIG)
    fd = os.open(CONFIG, FILE)
    with os.fdopen(fd, 'rb') as f:
        info = os.fstat(f.fileno())
        if info.st_uid != 0 or info.st_mode & 0o077 or info.st_nlink != 1:
            raise ValueError('private configuration required')
        cfg = json.load(f)
    keys = {'installationSha256', 'databaseSha256', 'database', 'user', 'password', 'port', 'requiredFreeBytes', 'maxAgeSeconds', 'captureTimeoutSeconds'}
    if not isinstance(cfg, dict) or set(cfg) != keys:
        raise ValueError('invalid configuration')
    if any(not isinstance(cfg[k], str) or not HASH.fullmatch(cfg[k]) for k in ('installationSha256', 'databaseSha256')):
        raise ValueError('invalid identity')
    if any(not isinstance(cfg[k], str) or not cfg[k] or '\x00' in cfg[k] for k in ('database', 'user', 'password')):
        raise ValueError('invalid database config')
    if any(type(cfg[k]) is not int or cfg[k] <= 0 for k in ('port', 'requiredFreeBytes', 'maxAgeSeconds', 'captureTimeoutSeconds')) or cfg['port'] > 65535 or cfg['captureTimeoutSeconds'] > 14400:
        raise ValueError('invalid numeric config')
    return cfg


def pg_env(cfg):
    return {'PATH': '/usr/bin:/bin', 'HOME': '/root', 'LANG': 'C', 'PGHOST': '127.0.0.1',
            'PGPORT': str(cfg['port']), 'PGDATABASE': cfg['database'], 'PGUSER': cfg['user'],
            'PGPASSWORD': cfg['password'], 'PGOPTIONS': '-c default_transaction_read_only=on -c statement_timeout=600000 -c lock_timeout=2000'}


def identity(env):
    query = "SELECT system_identifier::text || ':' || (SELECT oid::text FROM pg_database WHERE datname=current_database()) FROM pg_control_system()"
    result = subprocess.run([str(PG / 'psql'), '-XAt', '-v', 'ON_ERROR_STOP=1', '-c', query], env=env, cwd='/', stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True, timeout=30).stdout.strip()
    if not re.fullmatch(rb'[0-9]+:[0-9]+', result):
        raise ValueError('database identity unavailable')
    return hashlib.sha256(result).hexdigest()


def readback(path):
    fd = os.open(path, FILE)
    with os.fdopen(fd, 'rb') as f:
        info = os.fstat(f.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o077 or info.st_nlink != 1 or not info.st_size:
            raise ValueError('invalid private file')
        h = hashlib.sha256()
        for block in iter(lambda: f.read(CHUNK), b''):
            h.update(block)
        if stable(info) != stable(os.fstat(f.fileno())):
            raise ValueError('file changed')
        return {'size': info.st_size, 'sha256': h.hexdigest()}


def verify_files(path, cfg, manifest):
    if set(manifest) != {'format', 'created', 'installationSha256', 'databaseSha256', 'files', 'sourcesAtomic', 'restoreTested'} or manifest['format'] != 'epilaniya.protected-capture.v1' or manifest['sourcesAtomic'] is not False or manifest['restoreTested'] is not False:
        raise ValueError('invalid manifest')
    if manifest['installationSha256'] != cfg['installationSha256'] or manifest['databaseSha256'] != cfg['databaseSha256']:
        raise ValueError('capture identity mismatch')
    if set(manifest['files']) != {'database.dump', 'runtime-private.tar.gz'}:
        raise ValueError('invalid manifest files')
    for name in manifest['files']:
        if readback(path / name) != manifest['files'][name]:
            raise ValueError('readback mismatch')
    subprocess.run([str(PG / 'pg_restore'), '--list', str(path / 'database.dump')], cwd='/', env={'PATH': '/usr/bin:/bin', 'LANG': 'C'}, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True, timeout=600)
    with tarfile.open(path / 'runtime-private.tar.gz', 'r:gz') as tar:
        for member in tar:
            if member.isfile():
                with tar.extractfile(member) as f:
                    while f.read(CHUNK):
                        pass
            elif not member.isdir():
                raise ValueError('unsafe archive entry')


def lock():
    protected(STATE, True)
    if STATE.stat().st_mode & 0o077:
        raise ValueError('private state required')
    fd = os.open(STATE / 'capture.lock', os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    s = os.fstat(fd)
    if not stat.S_ISREG(s.st_mode) or s.st_uid != 0 or s.st_mode & 0o077 or s.st_nlink != 1:
        os.close(fd)
        raise ValueError('invalid lock')
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    return fd


def capture(cfg):
    if shutil.disk_usage(STATE).free < cfg['requiredFreeBytes']:
        raise ValueError('insufficient free space')
    env = pg_env(cfg)
    if identity(env) != cfg['databaseSha256']:
        raise ValueError('database identity mismatch')
    now = dt.datetime.now(dt.timezone.utc)
    name = 'capture-' + now.strftime('%Y%m%dT%H%M%SZ') + '-' + secrets.token_hex(16)
    path = STATE / ('.partial-' + name)
    path.mkdir(mode=0o700)
    dump = path / 'database.dump'
    with dump.open('xb') as f:
        os.fchmod(f.fileno(), 0o600)
        process = subprocess.Popen([str(PG / 'pg_dump'), '-Fc', '--lock-wait-timeout=2s'], cwd='/', env=env, stdout=f, stderr=subprocess.DEVNULL, start_new_session=True)
        try:
            result = process.wait(timeout=cfg['captureTimeoutSeconds'])
            if result != 0:
                raise subprocess.CalledProcessError(result, 'pg_dump')
        except BaseException:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            process.wait()
            raise
        f.flush()
        os.fsync(f.fileno())
    if identity(env) != cfg['databaseSha256']:
        raise ValueError('database identity changed')
    archive(path / 'runtime-private.tar.gz', cfg['installationSha256'])
    files = {name: readback(path / name) for name in ('database.dump', 'runtime-private.tar.gz')}
    manifest = {'format': 'epilaniya.protected-capture.v1', 'created': now.isoformat(), 'installationSha256': cfg['installationSha256'], 'databaseSha256': cfg['databaseSha256'], 'files': files, 'sourcesAtomic': False, 'restoreTested': False}
    verify_files(path, cfg, manifest)
    with (path / 'manifest.json').open('x') as f:
        os.fchmod(f.fileno(), 0o600)
        json.dump(manifest, f, sort_keys=True)
        f.write('\n')
        f.flush()
        os.fsync(f.fileno())
    fd = os.open(path, DIR)
    os.fsync(fd)
    os.close(fd)
    libc = ctypes.CDLL(None, use_errno=True)
    result = libc.renameat2(-100, os.fsencode(path), -100, os.fsencode(STATE / name), 1)
    if result != 0:
        raise OSError(ctypes.get_errno(), 'renameat2 failed')
    fd = os.open(STATE, DIR)
    os.fsync(fd)
    os.close(fd)
    print(json.dumps({'capture': name, 'restoreTested': False}))


def check(cfg):
    entries = sorted((p for p in STATE.iterdir() if NAME.fullmatch(p.name)), reverse=True)
    if not entries:
        raise ValueError('no capture')
    path = entries[0]
    protected(path, True)
    if path.stat().st_mode & 0o077:
        raise ValueError('private capture required')
    if {p.name for p in path.iterdir()} != {'database.dump', 'runtime-private.tar.gz', 'manifest.json'}:
        raise ValueError('invalid capture contents')
    readback(path / 'manifest.json')
    with (path / 'manifest.json').open('rb') as f:
        manifest = json.load(f)
    verify_files(path, cfg, manifest)
    created = dt.datetime.fromisoformat(manifest['created'])
    age = (dt.datetime.now(dt.timezone.utc) - created).total_seconds()
    if age < 0 or age >= cfg['maxAgeSeconds']:
        raise ValueError('capture stale')
    print(json.dumps({'created': manifest['created'], 'ageSeconds': int(age)}))


def main():
    if os.geteuid() != 0 or sys.argv[1:] not in (['capture'], ['check']):
        raise ValueError('invalid invocation')
    protected(SOURCE.parent, True)
    for program in ('pg_dump', 'pg_restore', 'psql'):
        protected(PG / program)
    cfg = config()
    fd = lock()
    try:
        capture(cfg) if sys.argv[1] == 'capture' else check(cfg)
    finally:
        os.close(fd)


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, KeyError, TypeError, json.JSONDecodeError, tarfile.TarError, subprocess.SubprocessError):
        print('protected backup failed', file=sys.stderr)
        sys.exit(1)
