#!/usr/bin/env python3
"""Provision one non-superuser for native and domain network scope checks."""
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
root = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(root / 'scripts/config'), str(root)]
from common import REGISTRY, api, config, read_json
from scripts.runtime.runtime import cli, issue_token, private_json
cfg = config()
if (os.environ.get('GITHUB_ACTIONS') != 'true' or Path(os.environ['GITHUB_WORKSPACE']).resolve() != root
    or Path(cfg['project_root']).resolve() != root or Path(REGISTRY).resolve().parent != Path(os.environ['RUNNER_TEMP']).resolve()):
    raise SystemExit('A disposable GitHub Actions runtime is required')
registry = read_json(REGISTRY)
defaults = read_json(root / 'config/design/access-defaults.json')
access = {**defaults['epilaniya-administrator'], 'allBranches': False}
role = api('/system/roles/', 'POST', {'handle': 'epilaniya-ci-network', 'name': 'CI network scope', 'labels': {'epilaniya-namespace': str(registry['namespaceID']), 'epilaniya-access': json.dumps(access, separators=(',', ':'))}})
email, password = 'ci-network@epilaniya.local', secrets.token_urlsafe(30) + 'Aa1!'
try:
    cli(['users', 'add', email, '--password', password], capture=True)
except subprocess.CalledProcessError:
    raise SystemExit('Synthetic user provisioning failed') from None
user = next(row for row in api('/system/users/?limit=300')['set'] if row['email'] == email)
user_id = str(user['userID'])
api(f"/system/roles/{role['roleID']}/member/{user_id}", 'POST', {})
private_json(root / '.runtime/ci-network-user.json', {'userId': user_id, 'email': email, 'password': password})
subprocess.run(['node', 'scripts/ci/seed-network-scope.mjs', 'initial'], cwd=root, check=True)
subprocess.run([sys.executable, 'scripts/config/sync-scopes.py', '--user-id', user_id], cwd=root, check=True, stdout=subprocess.DEVNULL)
issue_token(email, str(root / '.runtime/ci-network-token.json'), '24h')
print('Provisioned one network-scoped synthetic user')
