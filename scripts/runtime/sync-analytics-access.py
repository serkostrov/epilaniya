#!/usr/bin/env python3
"""Apply only WF-33 execute permissions and its existing UI action metadata."""
import json
import sys
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlencode

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'config'))
from common import ROOT, BLUEPRINT, REGISTRY, api, config, read_json, rule, grant
from generate import allowed_role

r = read_json(REGISTRY)
b = read_json(BLUEPRINT)
assert config()['corteza_port'] == 18082, 'Only the isolated local Corteza is supported'
workflow = next(w for w in b['workflows'] if w['code'] == 'WF-33')
resource = 'corteza::automation:workflow/' + r['workflows']['WF-33']['workflowID']
desired = [rule(rid, resource, 'execute', 'allow' if allowed_role(handle, workflow) else 'inherit')
           for handle, rid in r['roles'].items()]
before = []
def read_rules(role):
    # Without an explicit resource Corteza returns no rules, not every rule.
    return api(f'/automation/permissions/{role}/rules?' + urlencode({'resource': resource}))

for handle, rid in r['roles'].items():
    rows = read_rules(rid)
    before.extend(x for x in rows if x['resource'] == resource and x['operation'] == 'execute')

module = r['modules']['ui_actions']['moduleID']
record_base = f"/compose/namespace/{r['namespaceID']}/module/{module}/record/"
actions = api(record_base + '?query=code%3D%27WF-33%27&limit=100')['set']
assert len(actions) <= 1, 'Unexpected duplicate WF-33 metadata'
for action in actions:
    assert any(v['name'] == 'code' and v['value'] == 'WF-33' for v in action['values'])
stamp = datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')
backup = ROOT / '.runtime' / 'snapshots' / f'analytics-access-{stamp}.json'
backup.parent.mkdir(parents=True, exist_ok=True)
backup.write_text(json.dumps({'resource': resource, 'rules': before, 'desired': desired,
                              'uiActions': actions}, ensure_ascii=False, indent=2))
backup.chmod(0o600)

for item in desired:
    grant(item['roleID'], [item])
    rules = read_rules(item['roleID'])
    saved = next((x['access'] for x in rules if x['resource'] == resource and x['operation'] == 'execute'), 'inherit')
    assert saved == item['access'], f"Permission readback failed for {item['roleID']}"

role_ids = [item['roleID'] for item in desired if item['access'] == 'allow']
for action in actions:
    values = [dict(v) for v in action['values']]
    field = next(v for v in values if v['name'] == 'allowed_role_ids_json')
    field['value'] = json.dumps(role_ids, separators=(',', ':'))
    body = {'values': values}
    if action.get('updatedAt'):
        body['updatedAt'] = action['updatedAt']
    api(record_base + action['recordID'], 'POST', body)
    saved = api(record_base + action['recordID'])
    assert json.loads(next(v['value'] for v in saved['values'] if v['name'] == 'allowed_role_ids_json')) == role_ids
print(json.dumps({'workflow': 'WF-33', 'allowedRoles': workflow['roles'],
                  'uiActions': len(actions), 'backup': str(backup.relative_to(ROOT))}, ensure_ascii=False))
