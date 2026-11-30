#!/usr/bin/env python3
"""Expand the synthetic manager's native membership for the negative control."""
import os
from pathlib import Path
import subprocess
import sys
root = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(root / 'scripts/config'))
from common import REGISTRY, api, config, query, read_json
cfg = config()
if (os.environ.get('GITHUB_ACTIONS') != 'true' or Path(os.environ['GITHUB_WORKSPACE']).resolve() != root
    or Path(cfg['project_root']).resolve() != root or Path(REGISTRY).resolve().parent != Path(os.environ['RUNNER_TEMP']).resolve()):
    raise SystemExit('A disposable GitHub Actions runtime is required')
users = read_json(root / '.runtime/ci-finance-users.json')
manager = next(user for user in users if user['kind'] == 'manager')
owner = next(user for user in users if user['kind'] == 'owner')
if not manager['userId'].isdigit() or not owner['roleId'].isdigit() or api('/system/roles/' + owner['roleId'])['handle'] != 'epilaniya-owner':
    raise SystemExit('Synthetic native identities do not match')
api(f"/system/roles/{owner['roleId']}/member/{manager['userId']}", 'POST', {})
subprocess.run([sys.executable, 'scripts/config/sync-scopes.py', '--user-id', manager['userId']], cwd=root, check=True, stdout=subprocess.DEVNULL)
found = int(query("SELECT count(*) FROM role_members WHERE rel_role=" + owner['roleId'] + " AND rel_resource='corteza::system:user/" + manager['userId'] + "'"))
if found != 1:
    raise SystemExit('Expanded native membership was not persisted')
print('Synthetic manager now also has native owner membership')
