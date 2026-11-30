#!/usr/bin/env python3
"""Private, restorable database and runtime snapshot for this installation."""
import datetime
import hashlib
import subprocess
import sys
import tarfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from scripts.runtime.runtime import PG_BIN, environment

folder = ROOT / ".runtime/backups" / datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
folder.mkdir(parents=True, mode=0o700)
dump = folder / "database.dump"
subprocess.run([str(PG_BIN / "pg_dump"), "-Fc", "--file", str(dump)], env=environment(), check=True)
dump.chmod(0o600)
subprocess.run([str(PG_BIN / "pg_restore"), "--list", str(dump)], check=True, stdout=subprocess.DEVNULL)
private = folder / "runtime-private.tar.gz"
with tarfile.open(private, "w:gz") as archive:
    for pattern in ("*.json", "*.env"):
        for path in (ROOT / ".runtime").glob(pattern):
            archive.add(path, arcname=path.name)
    for name in ("storage", "snapshots", "auth-assets"):
        path = ROOT / ".runtime" / name
        if path.exists():
            archive.add(path, arcname=name)
    registry = ROOT / "config/generated/registry.json"
    if registry.exists():
        if not registry.is_file() or registry.is_symlink() or registry.resolve() != registry:
            raise RuntimeError("Canonical registry must be a regular local file")
        archive.add(registry, arcname="config/generated/registry.json", recursive=False)
private.chmod(0o600)
for path in (dump, private):
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    print(path.name, path.stat().st_size, digest)
print("Backup directory:", folder)
