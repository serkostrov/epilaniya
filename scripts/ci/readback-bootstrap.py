#!/usr/bin/env python3
"""Compare the disposable registry with the newly provisioned native API."""
import json
from pathlib import Path
import sys

root = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(root / 'scripts/config'))
from common import REGISTRY, api, read_json

registry = read_json(REGISTRY)
blueprint = read_json(root / 'config/design/04-configuration-blueprint.json')
ns = registry['namespaceID']
assert str(ns).isdigit() and int(ns) > 0
native_modules = {row['handle']: row for row in api(f'/compose/namespace/{ns}/module/?limit=200')['set']}
assert set(native_modules) == {module['handle'] for module in blueprint['module_definitions']}
for handle, module in registry['modules'].items():
    native = api(f"/compose/namespace/{ns}/module/{module['moduleID']}")
    assert native_modules[handle]['moduleID'] == module['moduleID']
    actual = {f['name']: str(f['fieldID']) for f in native['fields']}
    expected = {f['name']: str(f['fieldID']) for f in module['fields']}
    if actual != expected:
        missing = sorted(expected.keys() - actual.keys())
        extra = sorted(actual.keys() - expected.keys())
        changed = sorted(name for name in actual.keys() & expected.keys() if actual[name] != expected[name])
        raise RuntimeError(f'{handle}: missing={missing}, extra={extra}, changed IDs={changed}')
native_roles = {row['handle']: str(row['roleID']) for row in api('/system/roles/?limit=200')['set']}
assert all(native_roles[handle] == str(role_id) for handle, role_id in registry['roles'].items())
assert registry['roles']
native_workflows = {row['handle']: str(row['workflowID']) for row in api('/automation/workflows/?limit=200&disabled=1')['set']}
assert registry['workflows']
assert all(native_workflows[w['handle']] == str(w['workflowID']) for w in registry['workflows'].values())
print(f"Native readback: {len(native_modules)} modules, {len(registry['roles'])} roles, {len(registry['workflows'])} workflows")
