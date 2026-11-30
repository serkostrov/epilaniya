#!/usr/bin/env python3
"""Wait for a local dependency without exposing its token or URL query."""
import json
import os
import sys
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
identity_override = os.environ.get("EPILANIYA_WORKER_IDENTITY_FILE")
token_override = os.environ.get("EPILANIYA_WORKER_TOKEN_FILE")
if bool(identity_override) != bool(token_override):
    raise SystemExit("WORKER_PATH_PAIR_REQUIRED")
token_file = ROOT / (token_override or ".runtime/worker-token.json")
identity_file = ROOT / (identity_override or ".runtime/worker-identity.json")
if any(not item.resolve().is_relative_to((ROOT / ".runtime").resolve()) or item.suffix != ".json" for item in (token_file, identity_file)) or token_file.resolve() == identity_file.resolve():
    raise SystemExit("WORKER_PATHS_INVALID")
dependency = sys.argv[1]
if dependency not in {"corteza", "domain"}:
    raise SystemExit("Unknown dependency")
for _ in range(90):
    try:
        if dependency == "corteza":
            with urllib.request.urlopen("http://127.0.0.1:18082/auth/login", timeout=2) as response:
                assert response.status == 200 and 'name="password"' in response.read().decode()
        else:
            for item in (token_file, identity_file):
                assert item.is_file() and not item.is_symlink() and not item.stat().st_mode & 0o077
            identity = json.loads(identity_file.read_text())
            token = json.loads(token_file.read_text())["access_token"]
            request = urllib.request.Request("http://127.0.0.1:18083/v1/me", headers={"Authorization": "Bearer " + token})
            with urllib.request.urlopen(request, timeout=2) as response:
                assert response.status == 200
                me = json.load(response)
                assert me.get("userId") == identity.get("userId") and identity.get("networkId") in me.get("networks", [])
        raise SystemExit(0)
    except Exception:
        time.sleep(1)
raise SystemExit("Dependency did not become ready")
