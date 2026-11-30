#!/usr/bin/env python3
"""Provision two native master identities in the disposable CI runtime."""
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
from urllib.parse import urlencode
root = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(root / 'scripts/config'), str(root)]
from common import REGISTRY, api, config, read_json
from scripts.runtime.runtime import cli, private_json
cfg = config()
if (os.environ.get('GITHUB_ACTIONS') != 'true' or Path(os.environ['GITHUB_WORKSPACE']).resolve() != root
    or Path(cfg['project_root']).resolve() != root or Path(REGISTRY).resolve().parent != Path(os.environ['RUNNER_TEMP']).resolve()):
    raise SystemExit('A disposable GitHub Actions runtime is required')
registry = read_json(REGISTRY)
role_id = str(registry['roles']['epilaniya-master'])
role = api('/system/roles/' + role_id)
if role['handle'] != 'epilaniya-master' or (role.get('labels') or {}).get('epilaniya-namespace'):
    raise SystemExit('Native master role already has a configured policy')
access = {'readableModules': [], 'editableModules': [], 'operations': [], 'allBranches': False, 'ownEmployeeOnly': True, 'allEmployees': False}
labels = dict(role.get('labels') or {})
labels.update({'epilaniya-namespace': str(registry['namespaceID']), 'epilaniya-access': json.dumps(access, separators=(',', ':'))})
payload = {key: role[key] for key in ('handle', 'name', 'meta', 'updatedAt') if key in role}
payload['labels'] = labels
api('/system/roles/' + role_id, 'PUT', payload)
if json.loads(api('/system/roles/' + role_id)['labels']['epilaniya-access']) != access:
    raise SystemExit('Synthetic master access policy did not persist')
users = []
for kind in ('a', 'b'):
    email, password = f'ci-master-{kind}@epilaniya.local', secrets.token_urlsafe(30) + 'Aa1!'
    try:
        cli(['users', 'add', email, '--password', password], capture=True)
    except subprocess.CalledProcessError:
        raise SystemExit('Synthetic user provisioning failed') from None
    user = next(user for user in api('/system/users/?limit=300')['set'] if user['email'] == email)
    user_id = str(user['userID'])
    api(f'/system/roles/{role_id}/member/{user_id}', 'POST', {})
    resource = 'corteza::automation:workflow/' + str(registry['workflows']['WF-06']['workflowID'])
    trace = api('/automation/permissions/trace?' + urlencode([('userID', user_id), ('resource[]', resource)]))
    if not any(row.get('resource') == resource and row.get('operation') == 'execute' and row.get('access') == 'allow' for row in trace):
        raise SystemExit('Expected native master WF-06 grant not present')
    users.append({'kind': kind, 'userId': user_id, 'roleId': role_id, 'email': email, 'password': password})
private_json(root / '.runtime/ci-master-users.json', users)
subprocess.run(['node', 'scripts/ci/seed-master-data.mjs'], cwd=root, check=True)
for user in users:
    subprocess.run([sys.executable, 'scripts/config/sync-scopes.py', '--user-id', user['userId']], cwd=root, check=True, stdout=subprocess.DEVNULL)
print('Verified two native master identities and WF-06 grants')
