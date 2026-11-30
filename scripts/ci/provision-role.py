#!/usr/bin/env python3
"""Create one restricted synthetic employee in the disposable CI runtime."""
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys

root = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(root / 'scripts/config'))
sys.path.insert(0, str(root))
from common import REGISTRY, api, config, read_json
from scripts.runtime.runtime import cli, private_json

runtime = root / '.runtime'
registry = read_json(REGISTRY)
cfg = config()
if os.environ.get('GITHUB_ACTIONS') != 'true' or Path(cfg['project_root']).resolve() != root or Path(REGISTRY).resolve().parent != Path(os.environ['RUNNER_TEMP']).resolve():
    raise SystemExit('A disposable GitHub Actions runtime is required')
credentials = {'email': 'ci-restricted@epilaniya.local', 'password': secrets.token_urlsafe(30) + 'Aa1!'}
access = {'readableModules': ['networks', 'branches'], 'editableModules': [], 'operations': [], 'allBranches': False, 'ownEmployeeOnly': False, 'allEmployees': False}
role = api('/system/roles/', 'POST', {'handle': 'epilaniya-ci-restricted', 'name': 'CI restricted', 'labels': {'epilaniya-namespace': str(registry['namespaceID']), 'epilaniya-access': json.dumps(access, separators=(',', ':'))}})
try:
    cli(['users', 'add', credentials['email'], '--password', credentials['password']], capture=True)
except subprocess.CalledProcessError:
    raise SystemExit('Synthetic user provisioning failed') from None
users = api('/system/users/?limit=300')['set']
user = next(user for user in users if user['email'] == credentials['email'])
api(f"/system/roles/{role['roleID']}/member/{user['userID']}", 'POST', {})
credentials['userId'] = str(user['userID'])
credentials['roleId'] = str(role['roleID'])
private_json(runtime / 'ci-role.json', credentials)
subprocess.run(['node', 'scripts/ci/seed-role.mjs', credentials['userId']], cwd=root, check=True)
subprocess.run([sys.executable, 'scripts/config/sync-scopes.py', '--user-id', credentials['userId']], cwd=root, check=True, stdout=subprocess.DEVNULL)
print('Created restricted synthetic employee in one branch')
