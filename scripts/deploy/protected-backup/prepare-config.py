#!/usr/bin/python3
"""Future root-only preparation; copy credentials locally without printing them."""
import ctypes
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import stat
import subprocess
import sys

SOURCE = Path('/srv/epilaniya')
DEST = Path('/etc/epilaniya/protected-backup')
PG = '/usr/lib/postgresql/16/bin/psql'
TRUSTED_PINS = Path('/etc/epilaniya/mac-backup/config.json')
DIR = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
FILE = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
MAX_CONFIG = 1024 * 1024
MAX_REGISTRY = 16 * 1024 * 1024


def signature(s):
    return (s.st_dev, s.st_ino, s.st_mode, s.st_nlink, s.st_size, s.st_mtime_ns, s.st_ctime_ns)


def protected_dir(path, private=False):
    if not path.is_absolute() or '..' in path.parts:
        raise ValueError('invalid protected path')
    for item in (*reversed(path.parents), path):
        s = item.lstat()
        if not stat.S_ISDIR(s.st_mode) or s.st_uid != 0 or s.st_mode & 0o022:
            raise ValueError('unprotected directory')
    if private and path.stat().st_mode & 0o077:
        raise ValueError('private directory required')


def directory(parent, name, device):
    fd = os.open(name, DIR, dir_fd=parent)
    if os.fstat(fd).st_dev != device:
        os.close(fd)
        raise ValueError('cross-device source')
    return fd


def file(parent, name, device, limit):
    fd = os.open(name, FILE, dir_fd=parent)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_dev != device or info.st_size > limit:
            raise ValueError('invalid source file')
        with os.fdopen(fd, 'rb', closefd=False) as f:
            data = f.read(limit + 1)
        if len(data) != info.st_size or signature(info) != signature(os.fstat(fd)):
            raise ValueError('source changed')
        return fd, info, data
    except BaseException:
        os.close(fd)
        raise


def trusted_pins():
    protected_dir(TRUSTED_PINS.parent)
    parent = os.open(TRUSTED_PINS.parent, DIR)
    try:
        device = os.fstat(parent).st_dev
        fd, info, data = file(parent, TRUSTED_PINS.name, device, MAX_CONFIG)
        try:
            if info.st_uid != 0 or info.st_mode & 0o022:
                raise ValueError('unprotected trusted pins')
            pins = json.loads(data)
            if not isinstance(pins, dict):
                raise ValueError('invalid trusted pins')
            values = (pins.get('installationId'), pins.get('databaseId'))
            if any(not isinstance(value, str) or not re.fullmatch('[0-9a-f]{64}', value) for value in values):
                raise ValueError('invalid trusted pins')
            if signature(info) != signature(os.fstat(fd)):
                raise ValueError('trusted pins changed')
            return values
        finally:
            os.close(fd)
    finally:
        os.close(parent)


def prepare(expected_registry, expected_database):
    if not all(re.fullmatch('[0-9a-f]{64}', x) for x in (expected_registry, expected_database)):
        raise ValueError('invalid pins')
    protected_dir(SOURCE.parent)
    protected_dir(DEST, private=True)
    protected_dir(Path(PG).parent)
    pg_info = Path(PG).lstat()
    if not stat.S_ISREG(pg_info.st_mode) or pg_info.st_uid != 0 or pg_info.st_mode & 0o022 or pg_info.st_nlink != 1:
        raise ValueError('unprotected psql')
    root = os.open(SOURCE, DIR)
    try:
        device = os.fstat(root).st_dev
        runtime = directory(root, '.runtime', device)
        try:
            ri = os.fstat(runtime)
            if ri.st_mode & 0o077:
                raise ValueError('runtime must be private')
            env_fd, env_info, raw = file(runtime, 'environment.json', device, MAX_CONFIG)
            try:
                if env_info.st_uid not in (0, ri.st_uid) or env_info.st_mode & 0o077:
                    raise ValueError('private environment required')
                cfg = json.loads(raw)
                if not isinstance(cfg, dict) or cfg.get('project_root') != str(SOURCE):
                    raise ValueError('invalid environment')
                for key in ('database', 'database_user', 'database_password'):
                    if not isinstance(cfg.get(key), str) or not cfg[key] or '\x00' in cfg[key]:
                        raise ValueError('invalid database config')
                if type(cfg.get('postgres_port')) is not int or not 1 <= cfg['postgres_port'] <= 65535:
                    raise ValueError('invalid port')
                config_dir = directory(root, 'config', device)
                try:
                    generated = directory(config_dir, 'generated', device)
                    try:
                        registry_fd, registry_info, registry = file(generated, 'registry.json', device, MAX_REGISTRY)
                        try:
                            if hashlib.sha256(registry).hexdigest() != expected_registry:
                                raise ValueError('installation identity mismatch')
                            env = {'PATH': '/usr/bin:/bin', 'LANG': 'C', 'HOME': '/root',
                                   'PGHOST': '127.0.0.1', 'PGPORT': str(cfg['postgres_port']),
                                   'PGDATABASE': cfg['database'], 'PGUSER': cfg['database_user'],
                                   'PGPASSWORD': cfg['database_password'], 'PGCONNECT_TIMEOUT': '5',
                                   'PGOPTIONS': '-c default_transaction_read_only=on -c statement_timeout=5000'}
                            query = "SELECT system_identifier::text || ':' || (SELECT oid::text FROM pg_database WHERE datname=current_database()) FROM pg_control_system()"
                            result = subprocess.run([PG, '-XAt', '-v', 'ON_ERROR_STOP=1', '-c', query], cwd='/', env=env, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True, timeout=10).stdout.strip()
                            if not re.fullmatch(rb'[0-9]+:[0-9]+', result) or hashlib.sha256(result).hexdigest() != expected_database:
                                raise ValueError('database identity mismatch')
                            if signature(env_info) != signature(os.fstat(env_fd)) or signature(registry_info) != signature(os.fstat(registry_fd)):
                                raise ValueError('source changed')
                            result_cfg = {'installationSha256': expected_registry, 'databaseSha256': expected_database,
                                'database': cfg['database'], 'user': cfg['database_user'], 'password': cfg['database_password'],
                                'port': cfg['postgres_port'], 'requiredFreeBytes': 4294967296,
                                'maxAgeSeconds': 86400, 'captureTimeoutSeconds': 14400}
                            destination = os.open(DEST, DIR)
                            try:
                                d = os.fstat(destination)
                                if d.st_uid != 0 or d.st_mode & 0o077:
                                    raise ValueError('private destination required')
                                temporary = '.config-' + secrets.token_hex(16) + '.tmp'
                                output = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=destination)
                                with os.fdopen(output, 'w') as f:
                                    json.dump(result_cfg, f, sort_keys=True)
                                    f.write('\n')
                                    f.flush()
                                    os.fsync(f.fileno())
                                try:
                                    rename = ctypes.CDLL(None, use_errno=True).renameat2
                                except AttributeError:
                                    raise ValueError('renameat2 unavailable') from None
                                rename.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
                                rename.restype = ctypes.c_int
                                if rename(destination, os.fsencode(temporary), destination, b'config.json', 1) != 0:
                                    raise OSError(ctypes.get_errno(), 'renameat2 failed')
                                os.fsync(destination)
                            finally:
                                os.close(destination)
                        finally:
                            os.close(registry_fd)
                    finally:
                        os.close(generated)
                finally:
                    os.close(config_dir)
            finally:
                os.close(env_fd)
        finally:
            os.close(runtime)
    finally:
        os.close(root)


if __name__ == '__main__':
    try:
        if os.geteuid() != 0:
            raise ValueError('invalid invocation')
        if sys.argv[1:] == ['--trusted-mac-pins']:
            expected_registry, expected_database = trusted_pins()
        elif len(sys.argv) == 3:
            expected_registry, expected_database = sys.argv[1:]
        else:
            raise ValueError('invalid invocation')
        prepare(expected_registry, expected_database)
        print('private configuration prepared')
    except (OSError, ValueError, TypeError, json.JSONDecodeError, subprocess.SubprocessError):
        print('configuration preparation failed', file=sys.stderr)
        sys.exit(1)
