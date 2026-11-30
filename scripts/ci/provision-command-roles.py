#!/usr/bin/env python3
"""Provision two synthetic users and native workflow permissions in CI."""
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
from urllib.parse import urlencode

root = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(root / 'scripts/config'), str(root)]
from common import REGISTRY, api, config, grant, read_json, rule
from scripts.runtime.runtime import cli, private_json

cfg = config()
if (os.environ.get('GITHUB_ACTIONS') != 'true'
    or Path(os.environ['GITHUB_WORKSPACE']).resolve() != root
    or Path(cfg['project_root']).resolve() != root
    or Path(REGISTRY).resolve().parent != Path(os.environ['RUNNER_TEMP']).resolve()):
    raise SystemExit('A disposable GitHub Actions runtime is required')
registry = read_json(REGISTRY)
users = []
for suffix, readable in [('writer', ['networks', 'branches', 'clients', 'client_contacts']), ('reader', ['networks', 'branches'])]:
    access = {'readableModules': readable, 'editableModules': [], 'operations': [], 'allBranches': False, 'ownEmployeeOnly': False, 'allEmployees': False}
    role = api('/system/roles/', 'POST', {'handle': 'epilaniya-ci-' + suffix, 'name': 'CI ' + suffix, 'labels': {'epilaniya-namespace': str(registry['namespaceID']), 'epilaniya-access': json.dumps(access, separators=(',', ':'))}})
    email = f'ci-{suffix}@epilaniya.local'
    password = secrets.token_urlsafe(30) + 'Aa1!'
    try:
        cli(['users', 'add', email, '--password', password], capture=True)
    except subprocess.CalledProcessError:
        raise SystemExit('Synthetic user provisioning failed') from None
    user = next(row for row in api('/system/users/?limit=300')['set'] if row['email'] == email)
    api(f"/system/roles/{role['roleID']}/member/{user['userID']}", 'POST', {})
    if suffix == 'writer':
        grant(role['roleID'], [rule(role['roleID'], 'corteza::automation:workflow/' + registry['workflows']['WF-01']['workflowID'], 'execute', 'allow')])
    subprocess.run(['node', 'scripts/ci/seed-role.mjs', str(user['userID'])], cwd=root, check=True)
    subprocess.run([sys.executable, 'scripts/config/sync-scopes.py', '--user-id', str(user['userID'])], cwd=root, check=True, stdout=subprocess.DEVNULL)
    users.append({'email': email, 'password': password, 'userId': str(user['userID']), 'roleId': str(role['roleID']), 'kind': suffix})
    resources = ['corteza::automation:workflow/' + registry['workflows'][code]['workflowID'] for code in ('WF-01', 'WF-29')]
    trace = api('/automation/permissions/trace?' + urlencode([('userID', str(user['userID']))] + [('resource[]', resource) for resource in resources]))
    states = {row['resource']: row['access'] for row in trace if row.get('operation') == 'execute' and row.get('resource') in resources}
    if states.get(resources[0]) != ('allow' if suffix == 'writer' else 'deny') or states.get(resources[1]) != 'deny':
        raise SystemExit('Synthetic native action permissions do not match the matrix')
private_json(root / '.runtime/ci-command-users.json', users)
print('Verified native WF-01 and WF-29 execute permissions for both synthetic users')
