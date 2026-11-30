#!/usr/bin/env python3
"""Read back that the denied CI command created no receipt, change or role."""
import json
import os
from pathlib import Path
import re
import sys
root = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(root / 'scripts/config'))
from common import REGISTRY, config, query
cfg = config()
if (os.environ.get('GITHUB_ACTIONS') != 'true' or Path(os.environ['GITHUB_WORKSPACE']).resolve() != root
    or Path(cfg['project_root']).resolve() != root or Path(REGISTRY).resolve().parent != Path(os.environ['RUNNER_TEMP']).resolve()):
    raise SystemExit('A disposable GitHub Actions runtime is required')
request = json.loads((root / '.runtime/ci-denied-command.json').read_text())
key = request['operationKey']
if not re.fullmatch(r'[a-f0-9-]{36}', key):
    raise SystemExit('Invalid synthetic operation key')
result = json.loads(query("SELECT json_build_object('receipts', (SELECT count(*) FROM epilaniya_command_receipts WHERE operation_key='" + key + "'), 'changes', (SELECT count(*) FROM epilaniya_access_changes WHERE request->>'name'='CI_DENIED_ROLE'), 'roles', (SELECT count(*) FROM roles WHERE name='CI_DENIED_ROLE'))"))
if result != {'receipts': 0, 'changes': 0, 'roles': 0}:
    raise SystemExit('Denied WF-29 left a persistent effect')
print('Denied WF-29 created no receipt, access change or role')
