#!/usr/bin/env python3
"""Append only the three command-owned bonus payment fields to live Compose modules."""

import argparse
import copy
import json
import os
from pathlib import Path
import re
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT), str(ROOT / 'scripts/config')]
from common import BLUEPRINT, REGISTRY, api, grant, query, read_json, rule
from generate import native_field
from provision_source_opening_packages import by_name, digest, numeric, verify_backup, verify_module

TARGETS = {
    'receivables': 'bonus_covered_minor',
    'refunds': 'bonus_restored_minor',
    'refund_items': 'bonus_restored_minor',
}


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def field_resource(namespace, module_id, field_id):
    return f'corteza::compose:module-field/{numeric(namespace)}/{numeric(module_id)}/{numeric(field_id)}'


def permission_snapshot(namespace, module_id):
    namespace, module_id = numeric(namespace), numeric(module_id)
    resources = f"resource IN ('corteza::compose:module/{namespace}/{module_id}', 'corteza::compose:record/{namespace}/{module_id}/*') OR resource LIKE 'corteza::compose:module-field/{namespace}/{module_id}/%'"
    rows = json.loads(query(f"SELECT coalesce(json_agg(r ORDER BY role_id,resource,operation), '[]'::json) FROM "
                            f"(SELECT rel_role::text AS role_id, resource, operation, access FROM rbac_rules WHERE {resources}) r"))
    access_names = {0: 'deny', 1: 'allow', -1: 'inherit'}
    for row in rows:
        row['access'] = access_names[row['access']]
    return rows


def inspect():
    registry = read_json(REGISTRY)
    namespace = numeric(registry['namespaceID'])
    roles = sorted({numeric(value) for value in registry['roles'].values()})
    require(roles, 'Native role registry is empty')
    modules = {module['handle']: module for module in read_json(BLUEPRINT)['module_definitions']}
    targets = {}
    for handle, name in TARGETS.items():
        entry, module = registry['modules'][handle], modules[handle]
        field = by_name(module['fields'])[name]
        require(entry['writeMode'] == module['write_mode'] == 'command' and field['read_only'] and
                field['corteza_kind'] == 'Number' and field['precision'] == 0 and not field['required'],
                f'Unexpected command field contract: {handle}')
        module_id = numeric(entry['moduleID'])
        route = f'/compose/namespace/{namespace}/module/{module_id}'
        before = api(route)
        require(before.get('handle') == handle and numeric(before['moduleID']) == module_id and
                numeric(before['namespaceID']) == namespace and not before.get('issues') and
                (before.get('config', {}).get('dal', {}).get('ident') or 'compose_record') == entry['table'],
                f'Unexpected live module: {handle}')
        fields = by_name(before['fields'])
        require(all(fields.get(item['name'], {}).get('fieldID') == item.get('fieldID') and item.get('fieldID')
                    for item in entry['fields'] if item['name'] != name), f'Runtime registry field drift: {handle}')
        require(not (set(fields) - {name} - set(by_name(entry['fields']))), f'Unregistered native field: {handle}')
        wanted = native_field(field, registry)
        permissions = permission_snapshot(namespace, module_id)
        require(all(any(item['role_id'] == role and item['resource'] == f'corteza::compose:module/{namespace}/{module_id}' and
                        item['operation'] == 'record.create' and item['access'] == 'deny' for item in permissions) and
                    any(item['role_id'] == role and item['resource'] == f'corteza::compose:record/{namespace}/{module_id}/*' and
                        item['operation'] == 'update' and item['access'] == 'deny' for item in permissions) for role in roles),
                f'Native record create/update denies missing: {handle}')
        if name in fields:
            baseline = {**before, 'fields': [item for item in before['fields'] if item['name'] != name]}
            verify_module(baseline, before, {'fields': [*baseline['fields'], wanted]})
            registered = by_name(entry['fields']).get(name)
            require(not registered or registered.get('fieldID') == fields[name]['fieldID'], f'Field identity changed: {handle}')
        targets[handle] = dict(route=route, before=before, field=field, wanted=wanted, permissions=permissions)
    return {'registry': registry, 'namespace': namespace, 'roles': roles, 'targets': targets}


def atomic_registry(registry):
    mode = REGISTRY.stat().st_mode & 0o777
    with tempfile.NamedTemporaryFile(mode='w', dir=REGISTRY.parent, delete=False) as output:
        candidate = Path(output.name)
        try:
            os.fchmod(output.fileno(), mode)
            json.dump(registry, output, ensure_ascii=False, indent=2)
            output.write('\n')
            output.flush()
            os.fsync(output.fileno())
            os.replace(candidate, REGISTRY)
        finally:
            candidate.unlink(missing_ok=True)


def apply(plan, expected_hash, backup_reference):
    require(digest(plan) == expected_hash, 'Native preview changed')
    verify_backup(backup_reference)
    registry = copy.deepcopy(plan['registry'])
    namespace, roles = plan['namespace'], plan['roles']
    field_ids = {}
    for handle, target in plan['targets'].items():
        before, route, field, wanted = (target[key] for key in ('before', 'route', 'field', 'wanted'))
        require(api(route) == before, f'Native module changed after preview: {handle}')
        name = field['name']
        if name not in by_name(before['fields']):
            payload = {key: copy.deepcopy(before[key]) for key in ('handle', 'name', 'meta', 'config', 'updatedAt') if key in before}
            payload['fields'] = [*before['fields'], wanted]
            written = api(route, 'POST', payload)
            require(not written.get('issues'), f'Native module reported errors: {handle}')
            current = api(route)
            verify_module(before, current, payload)
        else:
            current = before
        field_id = numeric(by_name(current['fields'])[name]['fieldID'])
        module_id = registry['modules'][handle]['moduleID']
        resource = field_resource(namespace, module_id, field_id)
        field_rule = lambda item: item['resource'] == resource and item['operation'] == 'record.value.update'
        prior = target['permissions']
        require(all(item['access'] == 'deny' for item in prior if field_rule(item)), f'Existing field update grant: {handle}')
        for role in roles:
            if not any(field_rule(item) and item['role_id'] == role for item in prior):
                grant(role, [rule(role, resource, 'record.value.update', 'deny')])
        permissions = permission_snapshot(namespace, module_id)
        require([item for item in permissions if not field_rule(item)] == [item for item in prior if not field_rule(item)] and
                {item['role_id'] for item in permissions if field_rule(item) and item['access'] == 'deny'} >= set(roles) and
                all(item['access'] == 'deny' for item in permissions if field_rule(item)), f'Native permission readback mismatch: {handle}')
        fields = registry['modules'][handle]['fields']
        if name not in by_name(fields):
            fields.append({**field, 'fieldID': field_id})
        field_ids[handle] = field_id
    require(read_json(REGISTRY) == plan['registry'], 'Runtime registry changed after preview')
    if registry != plan['registry']:
        atomic_registry(registry)
    require(read_json(REGISTRY) == registry, 'Runtime registry readback mismatch')
    return field_ids


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--apply', action='store_true')
    parser.add_argument('--preview-hash')
    parser.add_argument('--backup-reference')
    args = parser.parse_args()
    if args.apply and (not re.fullmatch(r'[a-f0-9]{64}', args.preview_hash or '') or not args.backup_reference or
                       not os.environ.get('EPILANIYA_REGISTRY')):
        parser.error('--apply requires EPILANIYA_REGISTRY, --preview-hash and --backup-reference')
    plan = inspect()
    report = {'namespaceID': plan['namespace'], 'previewHash': digest(plan), 'fields': TARGETS}
    if args.apply:
        report['nativeFieldIds'] = apply(plan, args.preview_hash, args.backup_reference)
    print(json.dumps(report, ensure_ascii=False))


if __name__ == '__main__':
    main()
