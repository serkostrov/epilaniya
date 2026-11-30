#!/usr/bin/env python3
"""Build the expected action matrix for this disposable native installation."""
import json
import os
from pathlib import Path
import sys

root = Path(__file__).resolve().parents[2]
if os.environ.get('GITHUB_ACTIONS') != 'true' or Path(os.environ['GITHUB_WORKSPACE']).resolve() != root:
    raise SystemExit('A disposable GitHub Actions checkout is required')
sys.path.insert(0, str(root / 'scripts/config'))
from generate import ROLES, allowed_role

blueprint = json.loads((root / 'config/design/04-configuration-blueprint.json').read_text())
rows = [{'code': workflow['code'], 'blueprintNative': [role for role in ROLES if allowed_role(role, workflow)]} for workflow in blueprint['workflows']]
target = root / 'docs/actions-audit/native-matrix.json'
target.parent.mkdir(parents=True, exist_ok=True)
with target.open('x') as output:
    json.dump({'workflowRoleMatrix': rows}, output)
    output.write('\n')
print(f'Prepared expected matrix for {len(rows)} workflows')
