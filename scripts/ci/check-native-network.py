#!/usr/bin/env python3
"""Check native record scope and command-only writes using a synthetic token."""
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
registry = read_json(REGISTRY)
fixture = read_json(root / '.runtime/ci-network-fixture.json')
token = read_json(root / '.runtime/ci-network-token.json')['access_token']
path = f"/compose/namespace/{registry['namespaceID']}/module/{registry['modules']['work_intervals']['moduleID']}/record/"
def raw(route, method='GET', body=None):
    status, data = api(route, method, body, token, True)
    try: result = json.loads(data)
    except ValueError: raise SystemExit('Native API did not return JSON') from None
    return status, result

def permitted(record_id):
    status, response = raw(path + record_id)
    return 200 <= status < 300 and not response.get('error') and response.get('response', {}).get('recordID') == record_id

if permitted(fixture['otherNetwork']):
    raise SystemExit('CI native network mutation sentinel')
if sys.argv[1:] == ['--network-denial-only']:
    print('Native second-network record denied')
    raise SystemExit(0)
if sys.argv[1:]: raise SystemExit('Unknown verification mode')
if not permitted(fixture['own']) or permitted(fixture['otherBranch']):
    raise SystemExit('Native branch scope did not match the fixture')
status, response = raw(path + '?limit=100')
if status != 200 or response.get('error'):
    raise SystemExit('Native record list is unavailable')
ids = {row['recordID'] for row in response['response']['set']}
if fixture['own'] not in ids or fixture['otherBranch'] in ids or fixture['otherNetwork'] in ids:
    raise SystemExit('Native record list crossed a branch or network')
original = api(path + fixture['own'])
valid = [{'name': 'network_id', 'value': read_json(root / '.runtime/ci-fixture.json')['networkId']},
         {'name': 'branch_id', 'value': read_json(root / '.runtime/ci-fixture.json')['branchA']},
         {'name': 'kind', 'value': 'work'}, {'name': 'starts_at', 'value': '2026-06-02T09:00:00Z'},
         {'name': 'ends_at', 'value': '2026-06-02T10:00:00Z'}]
_, created = raw(path, 'POST', {'values': valid})
_, updated = raw(path + fixture['own'], 'POST', {'values': [{'name': 'kind', 'value': 'break'}]})
if not created.get('error') or not updated.get('error'):
    raise SystemExit('Native command-only write was not denied')
current = api(path + fixture['own'])
if current != original:
    raise SystemExit('Denied native update changed the synthetic record')
status, response = raw(path + '?limit=100')
if status != 200 or response.get('error') or {row['recordID'] for row in response['response']['set']} != ids:
    raise SystemExit('Denied native create changed the synthetic list')
print('Native own read, branch/network filtering and command-only create/update denial verified')
