#!/usr/bin/env python3
"""Broaden one synthetic native grant for the negative control."""
import os
from pathlib import Path
import sys
from urllib.parse import urlencode

root = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(root / 'scripts/config'))
from common import REGISTRY, api, config, grant, read_json, rule
cfg = config()
if (os.environ.get('GITHUB_ACTIONS') != 'true' or Path(os.environ['GITHUB_WORKSPACE']).resolve() != root
    or Path(cfg['project_root']).resolve() != root or Path(REGISTRY).resolve().parent != Path(os.environ['RUNNER_TEMP']).resolve()):
    raise SystemExit('A disposable GitHub Actions runtime is required')
reader = next(user for user in read_json(root / '.runtime/ci-command-users.json') if user['kind'] == 'reader')
role = api('/system/roles/' + reader['roleId'])
if role['handle'] != 'epilaniya-ci-reader':
    raise SystemExit('Synthetic role identity changed')
resource = 'corteza::automation:workflow/' + read_json(REGISTRY)['workflows']['WF-01']['workflowID']
grant(reader['roleId'], [rule(reader['roleId'], resource, 'execute', 'allow')])
trace = api('/automation/permissions/trace?' + urlencode([('userID', reader['userId']), ('resource[]', resource)]))
if not any(row.get('resource') == resource and row.get('operation') == 'execute' and row.get('access') == 'allow' for row in trace):
    raise SystemExit('Expanded native action grant did not take effect')
print('Synthetic reader now has native WF-01 execute permission')
