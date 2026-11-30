#!/usr/bin/env python3
"""Widen only the synthetic master role for the negative control."""
import json
import os
from pathlib import Path
import sys
root = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(root / 'scripts/config'))
from common import REGISTRY, api, config, read_json
cfg = config()
if (os.environ.get('GITHUB_ACTIONS') != 'true' or Path(os.environ['GITHUB_WORKSPACE']).resolve() != root
    or Path(cfg['project_root']).resolve() != root or Path(REGISTRY).resolve().parent != Path(os.environ['RUNNER_TEMP']).resolve()):
    raise SystemExit('A disposable GitHub Actions runtime is required')
users = read_json(root / '.runtime/ci-master-users.json')
role = api('/system/roles/' + users[0]['roleId'])
if role['handle'] != 'epilaniya-master':
    raise SystemExit('Synthetic role identity changed')
access = json.loads(role['labels']['epilaniya-access'])
if access['ownEmployeeOnly'] is not True or access['allEmployees'] is not False or access['readableModules']:
    raise SystemExit('Synthetic master policy changed before negative control')
access.update({'readableModules': ['payroll_lines'], 'ownEmployeeOnly': False, 'allEmployees': True})
role['labels']['epilaniya-access'] = json.dumps(access, separators=(',', ':'))
payload = {key: role[key] for key in ('handle', 'name', 'meta', 'labels', 'updatedAt') if key in role}
api('/system/roles/' + users[0]['roleId'], 'PUT', payload)
if json.loads(api('/system/roles/' + users[0]['roleId'])['labels']['epilaniya-access']) != access:
    raise SystemExit('Widened synthetic master policy did not persist')
print('Synthetic master policy now allows all employee payroll lines')
