#!/usr/bin/env python3
"""Configure two actual native roles and synthetic employees on the CI runner."""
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
users = []
for kind in ('manager', 'owner'):
    role_id = str(registry['roles']['epilaniya-' + kind])
    role = api('/system/roles/' + role_id)
    if role['handle'] != 'epilaniya-' + kind:
        raise SystemExit('Native role identity mismatch')
    access = {'readableModules': ['networks', 'branches', 'cash_accounts', 'money_movements', 'receivables', 'channels'],
              'editableModules': ['channels'] if kind == 'manager' else [], 'operations': [],
              'allBranches': kind == 'owner', 'ownEmployeeOnly': False, 'allEmployees': False}
    labels = dict(role.get('labels') or {})
    if labels.get('epilaniya-namespace') or labels.get('epilaniya-access'):
        raise SystemExit('Native CI role already has a configured access policy')
    labels.update({'epilaniya-namespace': str(registry['namespaceID']), 'epilaniya-access': json.dumps(access, separators=(',', ':'))})
    payload = {key: role[key] for key in ('handle', 'name', 'meta', 'updatedAt') if key in role}
    payload['labels'] = labels
    api('/system/roles/' + role_id, 'PUT', payload)
    if json.loads(api('/system/roles/' + role_id)['labels']['epilaniya-access']) != access:
        raise SystemExit('Synthetic access labels did not persist')
    email, password = f'ci-finance-{kind}@epilaniya.local', secrets.token_urlsafe(30) + 'Aa1!'
    try:
        cli(['users', 'add', email, '--password', password], capture=True)
    except subprocess.CalledProcessError:
        raise SystemExit('Synthetic user provisioning failed') from None
    user = next(user for user in api('/system/users/?limit=300')['set'] if user['email'] == email)
    user_id = str(user['userID'])
    api(f'/system/roles/{role_id}/member/{user_id}', 'POST', {})
    subprocess.run(['node', 'scripts/ci/seed-role.mjs', user_id], cwd=root, check=True)
    subprocess.run([sys.executable, 'scripts/config/sync-scopes.py', '--user-id', user_id], cwd=root, check=True, stdout=subprocess.DEVNULL)
    resource = 'corteza::automation:workflow/' + str(registry['workflows']['WF-33']['workflowID'])
    trace = api('/automation/permissions/trace?' + urlencode([('userID', user_id), ('resource[]', resource)]))
    if not any(row.get('resource') == resource and row.get('operation') == 'execute' and row.get('access') == 'allow' for row in trace):
        raise SystemExit('Expected native WF-33 execute grant not present')
    users.append({'kind': kind, 'userId': user_id, 'roleId': role_id, 'email': email, 'password': password})
private_json(root / '.runtime/ci-finance-users.json', users)
print('Verified native manager and owner identities, labels and WF-33 grants')
