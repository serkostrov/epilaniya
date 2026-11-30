#!/usr/bin/env python3
"""Smoke test using only a fresh synthetic local database."""
import datetime
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import tarfile
import tempfile

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('local_validation', ROOT / 'scripts/migration/mac-backup/local-validation.py')
validation = importlib.util.module_from_spec(spec)
spec.loader.exec_module(validation)
with tempfile.TemporaryDirectory(prefix='mac-receipt-synthetic-', dir='/private/tmp') as temporary:
    root = Path(temporary)
    cluster, socket = root / 'source-cluster', root / 'socket'
    socket.mkdir()
    env = {**os.environ, 'PGHOST': str(socket), 'PGPORT': '65433'}
    for key in ('PGDATABASE', 'PGUSER', 'PGPASSWORD', 'PGSERVICE', 'PGSERVICEFILE', 'PGOPTIONS'):
        env.pop(key, None)
    def run(*args):
        subprocess.run([str(validation.PG_BIN / args[0]), *args[1:]], env=env, check=True,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=120)
    try:
        run('initdb', '-D', str(cluster), '--no-locale', '--encoding=UTF8', '--auth=trust')
        run('pg_ctl', '-D', str(cluster), '-l', str(root / 'source.log'), '-o',
            "-c listen_addresses='' -c unix_socket_directories='" + str(socket) + "' -c port=65433", '-w', 'start')
        run('createdb', 'synthetic')
        run('psql', '-d', 'synthetic', '-c', 'CREATE ROLE mac_receipt_probe LOGIN')
        probe_env = {**env, 'PGUSER':'mac_receipt_probe'}
        probe = subprocess.run([str(validation.PG_BIN / 'psql'), '-XAt', '-d', 'synthetic', '-c', "SELECT system_identifier::text || ':' || (SELECT oid::text FROM pg_database WHERE datname=current_database()) FROM pg_control_system()"], env=probe_env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30)
        print('Synthetic unprivileged identity query: ' + ('available' if probe.returncode == 0 else 'denied'), flush=True)
        run('pg_dump', '-Fc', '--file', str(root / 'database.dump'), 'synthetic')
    finally:
        if (cluster / 'postmaster.pid').exists():
            run('pg_ctl', '-D', str(cluster), '-m', 'immediate', '-w', 'stop')
    os.chmod(root / 'database.dump', 0o600)
    fd = validation.open_private(root / 'database.dump')
    try:
        before = validation.hash_fd(fd)
        validation.restore_dump(fd, root)
        if validation.hash_fd(fd) != before:
            raise RuntimeError('SYNTHETIC_DUMP_CHANGED')
    finally:
        os.close(fd)
    import shutil
    backup = root / 'capture-synthetic'; backup.mkdir(mode=0o700)
    shutil.copyfile(root / 'database.dump', backup / 'database.dump'); os.chmod(backup / 'database.dump', 0o600)
    with tarfile.open(backup / 'runtime-private.tar.gz','w:gz') as archive:
        entry=tarfile.TarInfo('config/generated/registry.json'); entry.size=2; archive.addfile(entry,io.BytesIO(b'{}'))
        for name in validation.REQUIRED_DIRS:
            entry=tarfile.TarInfo(name); entry.type=tarfile.DIRTYPE; archive.addfile(entry)
        for name in validation.REQUIRED_FILES:
            entry=tarfile.TarInfo(name); entry.size=1; archive.addfile(entry,io.BytesIO(b'x'))
    os.chmod(backup / 'runtime-private.tar.gz',0o600)
    files={}
    for name in ('database.dump','runtime-private.tar.gz'):
        data=(backup/name).read_bytes(); files[name]={'sha256':hashlib.sha256(data).hexdigest(),'size':len(data)}
    now=datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='milliseconds').replace('+00:00','Z')
    facts={'format':'epilaniya.mac-capture.v1','captureId':'a'*32,'nonce':'b'*32,'installationId':hashlib.sha256(b'{}').hexdigest(),'databaseId':'d'*64,'startedAt':now,'endedAt':now,'sourcesAtomic':False,'files':files}
    (backup/'capture.json').write_text(json.dumps(facts)); os.chmod(backup/'capture.json',0o600)
    key=root/'key.pem'
    subprocess.run(['node','-e',"const {generateKeyPairSync}=require('crypto'); require('fs').writeFileSync(process.argv[1],generateKeyPairSync('ed25519').privateKey.export({type:'pkcs8',format:'pem'}),{mode:0o600})",str(key)],check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    os.chmod(key,0o600)
    script=ROOT/'tests/migration/mac-backup-attest-smoke.mjs'
    subprocess.run(['node',str(script),str(root),str(backup),str(key)],check=True,timeout=240)
print('Synthetic isolated restore and signed attestation passed')
