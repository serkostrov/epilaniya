#!/usr/bin/env python3
"""Temporarily broaden the synthetic role for the browser negative control."""
import json
import os
from pathlib import Path
import sys

root = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(root / 'scripts/config'))
from common import REGISTRY, api, config, read_json

cfg = config()
if (os.environ.get('GITHUB_ACTIONS') != 'true'
    or Path(os.environ['GITHUB_WORKSPACE']).resolve() != root
    or Path(cfg['project_root']).resolve() != root
    or Path(REGISTRY).resolve().parent != Path(os.environ['RUNNER_TEMP']).resolve()):
    raise SystemExit('A disposable GitHub Actions runtime is required')
identity = read_json(root / '.runtime/ci-role.json')
role = api('/system/roles/' + identity['roleId'])
if role['handle'] != 'epilaniya-ci-restricted':
    raise SystemExit('Synthetic role identity changed')
access = json.loads(role['labels']['epilaniya-access'])
if access['allBranches'] is not False:
    raise SystemExit('Synthetic role was already broadened')
access['allBranches'] = True
role['labels']['epilaniya-access'] = json.dumps(access, separators=(',', ':'))
payload = {key: role[key] for key in ('handle', 'name', 'meta', 'labels', 'updatedAt') if key in role}
api('/system/roles/' + identity['roleId'], 'PUT', payload)
readback = api('/system/roles/' + identity['roleId'])
if json.loads(readback['labels']['epilaniya-access']) != access:
    raise SystemExit('Synthetic role change was not persisted')
print('Synthetic role now has allBranches=true for the negative control')
