#!/usr/bin/env python3
"""Exercise the installed package against an isolated local PostgreSQL cluster."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time

REPO = Path(__file__).resolve().parents[2]
SRC = Path('/srv/epilaniya')
STATE = Path('/var/lib/epilaniya-protected-backup')
CONFIG = Path('/etc/epilaniya/protected-backup/config.json')
PREFIX = Path('/usr/local/libexec/epilaniya-protected-backup')
PG = Path('/usr/lib/postgresql/16/bin')
LAUNCH = PREFIX / 'launcher.py'


def run(command, **kw):
    return subprocess.run([str(c) for c in command], check=True, **kw)


def command(action, success=True):
    result = subprocess.run(['/usr/bin/python3', '-I', str(LAUNCH), action], capture_output=True, text=True, timeout=120)
    assert (result.returncode == 0) == success, (action, result.stdout, result.stderr)
    return result


def main():
    assert os.geteuid() == 0
    assert not any(p.exists() for p in (SRC, STATE, CONFIG.parent, PREFIX))
    tmp = Path(tempfile.mkdtemp(prefix='ep025-ci-', dir='/var/tmp'))
    cluster = tmp / 'cluster'
    cluster.mkdir()
    postgres = subprocess.check_output(['id', '-u', 'postgres'], text=True).strip()
    postgres_group = subprocess.check_output(['id', '-g', 'postgres'], text=True).strip()
    os.chmod(tmp, 0o755)
    os.chown(cluster, int(postgres), int(postgres_group))
    run(['runuser', '-u', 'postgres', '--', PG / 'initdb', '-D', cluster, '-A', 'trust', '--no-locale'], stdout=subprocess.DEVNULL)
    port = '19476'
    run(['runuser', '-u', 'postgres', '--', PG / 'pg_ctl', '-D', cluster, '-o', f'-h 127.0.0.1 -p {port}', '-w', 'start'], stdout=subprocess.DEVNULL)
    try:
        env = {'PATH': '/usr/bin:/bin', 'PGHOST': '127.0.0.1', 'PGPORT': port, 'PGUSER': 'postgres', 'PGDATABASE': 'postgres'}
        run([PG / 'psql', '-X', '-c', "CREATE TABLE backup_test(value text); INSERT INTO backup_test VALUES ('synthetic');"], env=env, stdout=subprocess.DEVNULL)
        identity = subprocess.check_output([str(PG / 'psql'), '-XAt', '-c', "SELECT system_identifier::text || ':' || (SELECT oid::text FROM pg_database WHERE datname=current_database()) FROM pg_control_system()"], env=env).strip()
        (SRC / '.runtime' / 'snapshots').mkdir(parents=True)
        (SRC / '.runtime' / 'storage').mkdir()
        (SRC / '.runtime' / 'auth-assets').mkdir()
        (SRC / 'config' / 'generated').mkdir(parents=True)
        (SRC / 'config' / 'generated' / 'registry.json').write_text('{"synthetic":true}')
        (SRC / '.runtime' / 'example.env').write_text('synthetic')
        runtime_config = SRC / '.runtime/environment.json'
        runtime_config.write_text(json.dumps({'project_root': str(SRC), 'database': 'postgres', 'database_user': 'postgres', 'database_password': 'synthetic', 'postgres_port': int(port)}))
        runtime_config.chmod(0o600)
        (SRC / '.runtime').chmod(0o700)
        (SRC / '.runtime' / 'snapshots' / 'root-only').write_text('private synthetic')
        for directory, subdirs, files in os.walk(SRC):
            os.chown(directory, 65534, 65534)
            for name in files:
                os.chown(Path(directory) / name, 65534, 65534)
        os.chown(SRC / '.runtime' / 'snapshots' / 'root-only', 0, 0)
        (SRC / '.runtime' / 'snapshots' / 'root-only').chmod(0o600)
        STATE.mkdir(mode=0o700)
        CONFIG.parent.mkdir(parents=True, mode=0o700)
        installation_pin = hashlib.sha256((SRC / 'config/generated/registry.json').read_bytes()).hexdigest()
        database_pin = hashlib.sha256(identity).hexdigest()
        helper = REPO / 'scripts/deploy/protected-backup/prepare-config.py'
        source_before = runtime_config.read_bytes()
        pins_dir = Path('/etc/epilaniya/mac-backup')
        pins_dir.mkdir(mode=0o700)
        pins_file = pins_dir / 'config.json'
        pins_file.write_text(json.dumps({'installationId': installation_pin, 'databaseId': '0' * 64}))
        pins_file.chmod(0o600)
        with helper.open('rb') as script:
            rejected = subprocess.run(['/usr/bin/python3', '-I', '-B', '-', '--trusted-mac-pins'], stdin=script, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        assert rejected.returncode != 0 and not CONFIG.exists()
        pins_file.write_text(json.dumps({'installationId': installation_pin, 'databaseId': database_pin}))
        good_pins = pins_file.read_bytes()
        pins_file.unlink()
        pins_file.symlink_to(runtime_config)
        with helper.open('rb') as script:
            rejected = subprocess.run(['/usr/bin/python3', '-I', '-B', '-', '--trusted-mac-pins'], stdin=script, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        assert rejected.returncode != 0 and not CONFIG.exists()
        pins_file.unlink()
        pins_file.write_bytes(good_pins)
        pins_file.chmod(0o600)
        with helper.open('rb') as script:
            rejected = subprocess.run(['/usr/bin/python3', '-I', '-B', '-', installation_pin, '0' * 64], stdin=script, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        assert rejected.returncode != 0 and not CONFIG.exists()
        fail_program = '''import importlib.util, sys
from unittest.mock import patch
spec=importlib.util.spec_from_file_location('helper',sys.argv[1])
helper=importlib.util.module_from_spec(spec);spec.loader.exec_module(helper)
try:
    with patch.object(helper.json,'dump',side_effect=OSError('synthetic failure')):
        helper.prepare(sys.argv[2],sys.argv[3])
except OSError:
    sys.exit(0)
sys.exit(1)
'''
        run(['/usr/bin/python3', '-I', '-B', '-c', fail_program, helper, installation_pin, database_pin])
        assert not CONFIG.exists()
        temporary = list(CONFIG.parent.glob('.config-*.tmp'))
        assert len(temporary) == 1 and temporary[0].stat().st_uid == 0 and temporary[0].stat().st_mode & 0o777 == 0o600
        with helper.open('rb') as script:
            prepared = run(['/usr/bin/python3', '-I', '-B', '-', '--trusted-mac-pins'], stdin=script, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        assert prepared.stdout == b'private configuration prepared\n' and prepared.stderr == b''
        assert subprocess.run(['runuser', '-u', 'nobody', '--', 'cat', str(CONFIG)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode != 0
        info = CONFIG.stat()
        assert info.st_uid == 0 and info.st_mode & 0o777 == 0o600 and info.st_nlink == 1
        assert runtime_config.read_bytes() == source_before
        initial = CONFIG.read_bytes()
        cfg = json.loads(initial)
        assert cfg['password'] == 'synthetic' and cfg['installationSha256'] == installation_pin and cfg['databaseSha256'] == database_pin
        with helper.open('rb') as script:
            rejected = subprocess.run(['/usr/bin/python3', '-I', '-B', '-', installation_pin, database_pin], stdin=script, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        assert rejected.returncode != 0 and CONFIG.read_bytes() == initial and CONFIG.stat().st_nlink == 1
        cfg.update(requiredFreeBytes=1, maxAgeSeconds=3600, captureTimeoutSeconds=120)
        CONFIG.write_text(json.dumps(cfg))
        PREFIX.parent.mkdir(mode=0o755, exist_ok=True)
        stage = Path('/var/lib/ep025-ci-package')
        stage.mkdir(mode=0o700)
        bundle = stage / 'bundle.tar.gz'
        digest = subprocess.check_output(['python3', str(REPO / 'scripts/deploy/protected-backup/build.py'), str(bundle)], text=True).strip()
        with (REPO / 'scripts/deploy/protected-backup/install.py').open('rb') as installer:
            run(['/usr/bin/python3', '-I', '-', bundle, digest], stdin=installer, stdout=subprocess.DEVNULL)
        command('capture')
        capture = next(STATE.glob('capture-*'))
        command('check')
        candidate = stage / 'candidate'
        candidate.mkdir(mode=0o700)
        source = REPO / 'scripts/deploy/protected-backup'
        for name in ('build.py', 'worker.py', 'launcher.py'):
            shutil.copyfile(source / name, candidate / name)
        with (candidate / 'worker.py').open('ab') as f:
            f.write(b'\n# next synthetic release\n')
        next_bundle = stage / 'next.tar.gz'
        next_digest = subprocess.check_output(['python3', str(candidate / 'build.py'), str(next_bundle)], text=True).strip()
        import tarfile
        staged_release = PREFIX / 'releases' / next_digest
        staged_release.mkdir(mode=0o755)
        with tarfile.open(next_bundle) as tar:
            for member in tar:
                (staged_release / member.name).write_bytes(tar.extractfile(member).read())
                (staged_release / member.name).chmod(0o444)
        staged_release.chmod(0o555)
        assert (PREFIX / 'active').read_text().strip() == digest
        command('check')
        with (source / 'install.py').open('rb') as installer:
            run(['/usr/bin/python3', '-I', '-', next_bundle, next_digest], stdin=installer, stdout=subprocess.DEVNULL)
        assert (PREFIX / 'active').read_text().strip() == next_digest
        digest = next_digest
        command('check')
        with (candidate / 'launcher.py').open('ab') as f:
            f.write(b'\n# changed bootstrap\n')
        rejected_bundle = stage / 'rejected.tar.gz'
        rejected_digest = subprocess.check_output(['python3', str(candidate / 'build.py'), str(rejected_bundle)], text=True).strip()
        with (source / 'install.py').open('rb') as installer:
            rejected = subprocess.run(['/usr/bin/python3', '-I', '-', str(rejected_bundle), rejected_digest], stdin=installer, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        assert rejected.returncode != 0
        assert (PREFIX / 'active').read_text().strip() == digest
        command('check')
        assert subprocess.run(['runuser', '-u', 'nobody', '--', 'cat', str(capture / 'runtime-private.tar.gz')], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode != 0
        assert subprocess.run(['runuser', '-u', 'nobody', '--', 'sh', '-c', f'echo x >> {PREFIX}/active'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode != 0
        import tarfile
        with tarfile.open(capture / 'runtime-private.tar.gz') as tar:
            assert tar.extractfile('snapshots/root-only').read() == b'private synthetic'
            assert tar.extractfile('example.env').read() == b'synthetic'
        before = set(STATE.iterdir())
        (SRC / '.runtime' / 'unsafe.env').symlink_to('/etc/passwd')
        command('capture', False)
        assert before.issubset(set(STATE.iterdir()))
        assert len(list(STATE.glob('.partial-*'))) == 1
        (SRC / '.runtime' / 'unsafe.env').unlink()
        os.link(SRC / '.runtime' / 'example.env', SRC / '.runtime' / 'unsafe.env')
        command('capture', False)
        (SRC / '.runtime' / 'unsafe.env').unlink()
        registry = SRC / 'config/generated/registry.json'
        original_registry = registry.read_bytes()
        with registry.open('r+b') as f:
            f.truncate(16 * 1024 * 1024 + 1)
        published = set(STATE.glob('capture-*'))
        command('capture', False)
        assert set(STATE.glob('capture-*')) == published
        registry.write_bytes(original_registry)
        lock = os.open(STATE / 'capture.lock', os.O_RDWR)
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        command('capture', False)
        command('check', False)
        os.close(lock)
        worker = PREFIX / 'releases' / digest / 'worker.py'
        original_worker = worker.read_bytes()
        worker.chmod(0o644)
        worker.write_bytes(original_worker + b'\n# tamper\n')
        command('check', False)
        worker.write_bytes(original_worker)
        worker.chmod(0o444)
        command('check')
        dump = capture / 'database.dump'
        saved = dump.read_bytes()
        dump.write_bytes(saved + b'corruption')
        command('check', False)
        dump.write_bytes(saved)
        command('check')
        cfg['databaseSha256'] = '0' * 64
        CONFIG.write_text(json.dumps(cfg))
        before = set(STATE.iterdir())
        command('capture', False)
        assert set(STATE.iterdir()) == before
        cfg['databaseSha256'] = hashlib.sha256(identity).hexdigest()
        cfg['captureTimeoutSeconds'] = 1
        CONFIG.write_text(json.dumps(cfg))
        pg_dump = PG / 'pg_dump'
        original_dump = PG / 'pg_dump.ep025-ci-original'
        pid_file = tmp / 'sleep.pid'
        os.rename(pg_dump, original_dump)
        try:
            pg_dump.write_text('#!/bin/sh\nsleep 30 &\necho $! > ' + str(pid_file) + '\nwait\n')
            pg_dump.chmod(0o755)
            before_partial = set(STATE.glob('.partial-*'))
            started = time.monotonic()
            command('capture', False)
            assert time.monotonic() - started < 10
            assert len(set(STATE.glob('.partial-*')) - before_partial) == 1
            child = int(pid_file.read_text())
            try:
                state = Path('/proc') / str(child) / 'stat'
                assert not state.exists() or state.read_text().split()[2] == 'Z'
            except FileNotFoundError:
                pass
        finally:
            os.replace(original_dump, pg_dump)
        command('check')
        cfg['captureTimeoutSeconds'] = 120
        before = set(STATE.iterdir())
        cfg['requiredFreeBytes'] = 2**62
        CONFIG.write_text(json.dumps(cfg))
        command('capture', False)
        assert set(STATE.iterdir()) == before
        print('protected capture integration passed')
    finally:
        run(['runuser', '-u', 'postgres', '--', PG / 'pg_ctl', '-D', cluster, '-m', 'fast', '-w', 'stop'], stdout=subprocess.DEVNULL)


if __name__ == '__main__':
    main()
