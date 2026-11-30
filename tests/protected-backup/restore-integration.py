#!/usr/bin/env python3
"""Synthetic-only EP-025 archive and PostgreSQL restore on a disposable CI host."""
import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import pwd
import re
import shutil
import subprocess
import tarfile
import tempfile
import time

STATE = Path('/var/lib/epilaniya-protected-backup')
PG = Path('/usr/lib/postgresql/16/bin')
FILES = {'database.dump', 'runtime-private.tar.gz'}
MAX_FILE = 64 * 1024 * 1024


def digest(path):
    h = hashlib.sha256()
    size = 0
    with path.open('rb') as f:
        while block := f.read(1024 * 1024):
            h.update(block)
            size += len(block)
    return {'sha256': h.hexdigest(), 'size': size}


def validate(bundle):
    if bundle.is_symlink() or not bundle.is_dir():
        raise ValueError('invalid bundle')
    if {p.name for p in bundle.iterdir()} != FILES | {'manifest.json'}:
        raise ValueError('invalid bundle contents')
    for path in bundle.iterdir():
        if path.is_symlink() or not path.is_file():
            raise ValueError('invalid bundle file')
    manifest = json.loads((bundle / 'manifest.json').read_text())
    if (set(manifest) != {'format', 'created', 'installationSha256', 'databaseSha256', 'files', 'sourcesAtomic', 'restoreTested'}
        or manifest['format'] != 'epilaniya.protected-capture.v1' or manifest['sourcesAtomic'] is not False
        or manifest['restoreTested'] is not False or set(manifest['files']) != FILES):
        raise ValueError('invalid manifest')
    for name in FILES:
        if digest(bundle / name) != manifest['files'][name]:
            raise ValueError('bundle hash mismatch')
    seen = {}
    with tarfile.open(bundle / 'runtime-private.tar.gz', 'r:gz') as tar:
        for member in tar:
            path = PurePosixPath(member.name)
            if (not member.name or path.is_absolute() or str(path) != member.name or '..' in path.parts
                or member.name in seen or not (member.isfile() or member.isdir()) or member.size > MAX_FILE):
                raise ValueError('unsafe archive member')
            for parent in path.parents:
                if str(parent) != '.' and seen.get(str(parent)) == 'file':
                    raise ValueError('file is archive parent')
            seen[member.name] = 'file' if member.isfile() else 'dir'
        for name in seen:
            for parent in PurePosixPath(name).parents:
                if str(parent) != '.' and seen.get(str(parent)) == 'file':
                    raise ValueError('file is archive parent')
        registry = tar.extractfile('config/generated/registry.json')
        if registry is None or hashlib.sha256(registry.read()).hexdigest() != manifest['installationSha256']:
            raise ValueError('registry mismatch')
    return manifest


def extract(bundle, target):
    validate(bundle)
    target.mkdir(mode=0o700)
    with tarfile.open(bundle / 'runtime-private.tar.gz', 'r:gz') as tar:
        for member in tar:
            path = target.joinpath(*PurePosixPath(member.name).parts)
            if member.isdir():
                path.mkdir(parents=True, exist_ok=True, mode=0o700)
                continue
            path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            source = tar.extractfile(member)
            expected = hashlib.sha256()
            with path.open('xb') as f:
                os.chmod(path, 0o600)
                while block := source.read(1024 * 1024):
                    expected.update(block)
                    f.write(block)
            if digest(path) != {'sha256': expected.hexdigest(), 'size': member.size}:
                raise ValueError('restored file mismatch')


def expect_rejected(bundle, target):
    try:
        extract(bundle, target)
    except (OSError, ValueError, KeyError, TypeError, tarfile.TarError):
        if target.exists():
            raise AssertionError('rejected bundle created target')
        return
    raise AssertionError('unsafe bundle was accepted')


def copy_bundle(source, destination):
    destination.mkdir(mode=0o700)
    for name in FILES | {'manifest.json'}:
        shutil.copyfile(source / name, destination / name)


def run(args, **kw):
    return subprocess.run([str(x) for x in args], check=True, timeout=120,
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE, **kw)


def main():
    if (os.geteuid() != 0 or os.environ.get('GITHUB_ACTIONS') != 'true'
        or os.environ.get('CI') != 'true' or not os.environ.get('GITHUB_RUN_ID', '').isdigit()):
        raise RuntimeError('disposable GitHub Actions root runner required')
    total_start = time.monotonic()
    captures = [p for p in STATE.iterdir() if re.fullmatch(r'capture-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{32}', p.name)]
    if len(captures) != 1:
        raise ValueError('one synthetic capture required')
    bundle = captures[0]
    workspace = Path(tempfile.mkdtemp(prefix='ep025-synthetic-restore-', dir='/var/tmp'))
    workspace.chmod(0o755)
    started = time.monotonic()
    manifest = validate(bundle)
    with tarfile.open(bundle / 'runtime-private.tar.gz', 'r:gz') as synthetic:
        if (synthetic.extractfile('config/generated/registry.json').read() != b'{\"synthetic\":true}'
            or synthetic.extractfile('example.env').read() != b'synthetic'
            or synthetic.extractfile('snapshots/root-only').read() != b'private synthetic'):
            raise ValueError('synthetic fixture required')
    validate_seconds = time.monotonic() - started
    invalid = workspace / 'tampered'
    copy_bundle(bundle, invalid)
    with (invalid / 'database.dump').open('ab') as f:
        f.write(b'synthetic corruption')
    expect_rejected(invalid, workspace / 'tampered-output')
    malicious = workspace / 'unsafe'
    copy_bundle(bundle, malicious)
    with tarfile.open(malicious / 'runtime-private.tar.gz', 'w:gz') as tar:
        data = b'synthetic'
        member = tarfile.TarInfo('../outside')
        member.size = len(data)
        tar.addfile(member, io.BytesIO(data))
    altered = json.loads((malicious / 'manifest.json').read_text())
    altered['files']['runtime-private.tar.gz'] = digest(malicious / 'runtime-private.tar.gz')
    (malicious / 'manifest.json').write_text(json.dumps(altered))
    expect_rejected(malicious, workspace / 'unsafe-output')
    assert not (workspace / 'outside').exists()
    started = time.monotonic()
    restored_runtime = workspace / 'restored-runtime'
    extract(bundle, restored_runtime)
    assert (restored_runtime / 'example.env').read_bytes() == b'synthetic'
    assert (restored_runtime / 'snapshots/root-only').read_bytes() == b'private synthetic'
    extract_seconds = time.monotonic() - started
    account = pwd.getpwnam('postgres')
    cluster, socket = workspace / 'target-cluster', workspace / 'target-socket'
    cluster.mkdir(mode=0o700);socket.mkdir(mode=0o700)
    os.chown(cluster, account.pw_uid, account.pw_gid);os.chown(socket, account.pw_uid, account.pw_gid)
    dump = workspace / 'synthetic-target.dump'
    shutil.copyfile(bundle / 'database.dump', dump)
    os.chmod(dump, 0o600);os.chown(dump, account.pw_uid, account.pw_gid)
    if digest(dump) != manifest['files']['database.dump']:
        raise ValueError('target input mismatch')
    env = {'PATH':'/usr/bin:/bin','LANG':'C','PGHOST':str(socket),'PGPORT':'19477','PGUSER':'postgres','PGDATABASE':'postgres','PGPASSFILE':'/dev/null','PGSERVICEFILE':'/dev/null'}
    def pg(args):
        return run(['/usr/sbin/runuser','-u','postgres','--',*args], env=env)
    started = time.monotonic()
    pg([PG/'initdb','-D',cluster,'--no-locale','--encoding=UTF8','--auth=trust'])
    running = False
    try:
        opts = "-c listen_addresses='' -c unix_socket_directories='" + str(socket).replace("'", "''") + "' -c port=19477"
        pg([PG/'pg_ctl','-D',cluster,'-l',cluster/'server.log','-o',opts,'-w','start'])
        running = True
        pg([PG/'createdb','ep025_synthetic_restore'])
        pg([PG/'pg_restore','--exit-on-error','--no-owner','--no-acl','-d','ep025_synthetic_restore',dump])
        result = pg([PG/'psql','-XAt','-v','ON_ERROR_STOP=1','-d','ep025_synthetic_restore','-c',"SELECT count(*) FROM backup_test WHERE value='synthetic'"]).stdout.strip()
        if result != b'1':
            raise ValueError('synthetic database mismatch')
        listen = pg([PG/'psql','-XAt','-v','ON_ERROR_STOP=1','-d','ep025_synthetic_restore','-c','SHOW listen_addresses']).stdout.strip()
        if listen:
            raise ValueError('target exposed to TCP')
    finally:
        if running:
            pg([PG/'pg_ctl','-D',cluster,'-m','fast','-w','stop'])
    print(json.dumps({'format':'epilaniya.protected-capture.v1','archive_readback':'passed','postgres_restore':'passed','tamper':'rejected','traversal':'rejected','app_readback':'not_run','seconds':{'validate':round(validate_seconds,3),'extract':round(extract_seconds,3),'postgres':round(time.monotonic()-started,3),'total':round(time.monotonic()-total_start,3)}}))


if __name__ == '__main__':
    main()
