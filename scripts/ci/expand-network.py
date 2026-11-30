#!/usr/bin/env python3
"""Revoke, add a synthetic second-network assignment, then resync native scope."""
import os
from pathlib import Path
import subprocess
import sys
root = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(root / 'scripts/config'))
from common import REGISTRY, config, read_json
cfg = config()
if (os.environ.get('GITHUB_ACTIONS') != 'true' or Path(os.environ['GITHUB_WORKSPACE']).resolve() != root
    or Path(cfg['project_root']).resolve() != root or Path(REGISTRY).resolve().parent != Path(os.environ['RUNNER_TEMP']).resolve()):
    raise SystemExit('A disposable GitHub Actions runtime is required')
user_id = str(read_json(root / '.runtime/ci-network-user.json')['userId'])
if not user_id.isdigit(): raise SystemExit('Invalid synthetic user')
subprocess.run([sys.executable, 'scripts/config/sync-scopes.py', '--revoke-user', user_id], cwd=root, check=True, stdout=subprocess.DEVNULL)
subprocess.run(['node', 'scripts/ci/seed-network-scope.mjs', 'expand'], cwd=root, check=True)
subprocess.run([sys.executable, 'scripts/config/sync-scopes.py', '--user-id', user_id], cwd=root, check=True, stdout=subprocess.DEVNULL)
print('Synthetic user now has an assignment in the second network')
