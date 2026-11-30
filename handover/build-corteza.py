#!/usr/bin/env python3
"""Build the pinned Corteza server from the checksum-verified file snapshot."""

import os
from pathlib import Path
import re
import subprocess
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from scripts.runtime import runtime


def verify_server():
    manifest = runtime.ROOT / "handover/CORTEZA-SERVER.sha256"
    prefix = "platform/corteza/server/"
    expected = {}
    for line in manifest.read_text(encoding="utf-8").splitlines():
        digest, separator, name = line.partition("  ")
        path = Path(name)
        if not separator or not re.fullmatch(r"[0-9a-f]{64}", digest):
            raise RuntimeError("Invalid Corteza SHA-256 manifest entry")
        if not name.startswith(prefix) or ".." in path.parts or name in expected:
            raise RuntimeError(f"Invalid or duplicate manifest path: {name}")
        expected[name] = digest

    paths = list(runtime.SERVER.rglob("*"))
    if runtime.SERVER.is_symlink() or any(path.is_symlink() for path in paths):
        raise RuntimeError("Corteza server must be an ordinary directory of files")
    actual = {path.relative_to(runtime.ROOT).as_posix(): path for path in paths if path.is_file()}
    if not expected or expected.keys() != actual.keys():
        raise RuntimeError("Corteza server file inventory differs from the handover manifest")
    for name, path in sorted(actual.items()):
        if runtime.digest(path) != expected[name]:
            raise RuntimeError(f"Corteza SHA-256 mismatch: {name}")
    print(f"Verified {len(expected)} Corteza server files", flush=True)


def main():
    if sys.argv[1:] not in ([], ["--verify-only"]):
        raise RuntimeError("Usage: python3 handover/build-corteza.py [--verify-only]")
    verify_server()
    if sys.argv[1:]:
        return
    go = runtime.RUNTIME / "go/bin/go"
    if not go.is_file() or "go1.24.1 " not in runtime.run([go, "version"], capture_output=True, text=True).stdout:
        raise RuntimeError("Run python3 scripts/runtime/runtime.py prepare first (Go 1.24.1)")
    runtime.BINARY.parent.mkdir(parents=True, exist_ok=True)
    env = os.environ.copy()
    env.update(GOCACHE=str(runtime.RUNTIME / "go-cache"), CGO_ENABLED="1", GOTOOLCHAIN="local")
    env.setdefault("GOMAXPROCS", "2")
    release = f"2024.9.10-epilaniya.{runtime.UPSTREAM_COMMIT[:9]}"
    runtime.run(
        [go, "build", "-p", env["GOMAXPROCS"], "-mod=vendor", "-trimpath", "-buildvcs=false",
         "-ldflags", f"-X github.com/cortezaproject/corteza/server/pkg/version.Version={release}",
         "-o", runtime.BINARY, "./cmd/corteza"],
        cwd=runtime.SERVER, env=env,
    )
    runtime.private_json(runtime.RUNTIME / "build-manifest.json", {
        "upstream_commit": runtime.UPSTREAM_COMMIT,
        "binary_sha256": runtime.digest(runtime.BINARY),
        "built_at": time.time(),
        "server_manifest_sha256": runtime.digest(runtime.ROOT / "handover/CORTEZA-SERVER.sha256"),
    })
    print(f"Built isolated Corteza {release}")


if __name__ == "__main__":
    try:
        main()
    except (OSError, RuntimeError, subprocess.CalledProcessError) as error:
        print(error, file=sys.stderr)
        raise SystemExit(1)
