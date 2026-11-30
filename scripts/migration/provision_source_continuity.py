#!/usr/bin/env python3
"""Provision the approved visit and cash continuity fields without reseeding data."""
import argparse
import copy
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'scripts/config'))
import common
import apply
from generate import allowed_role

MODULES = ('visits', 'visit_items', 'legacy_visits', 'money_movements')
WORKFLOWS = ('WF-05', 'WF-34', 'WF-37', 'WF-38')

def prepare(registry, blueprint, modules=MODULES, workflows=WORKFLOWS):
    result = copy.deepcopy(registry)
    for module in blueprint['module_definitions']:
        if module['handle'] not in modules:
            continue
        target = result['modules'][module['handle']]
        previous = {field['name']: field for field in target['fields']}
        target['fields'] = [{**field, **({'fieldID': previous[field['name']]['fieldID']}
            if previous.get(field['name'], {}).get('fieldID') else {})} for field in module['fields']]
        for key, source in [('writeMode', 'write_mode'), ('uniqueKeys', 'unique_keys'), ('versioned', 'versioned'), ('checks', 'checks')]:
            target[key] = module[source]
    for workflow in blueprint['workflows']:
        if workflow['code'] in workflows:
            result['workflows'].setdefault(workflow['code'], {'handle': workflow['handle'], 'stepID': '10'})
    return result

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--registry', type=Path, default=common.REGISTRY)
    parser.add_argument('--expected-corteza-port', type=int, required=True)
    parser.add_argument('--expected-postgres-port', type=int, required=True)
    parser.add_argument('--apply', action='store_true')
    parser.add_argument('--visits-only', action='store_true', help='Provision journal changes without money fields or WF-38')
    parser.add_argument('--money-only', action='store_true', help='Provision only money fields and WF-38')
    parser.add_argument('--include-payroll-fields', action='store_true', help='Also provision existing payout references on expense records')
    args = parser.parse_args()
    if args.visits_only and args.money_only:
        parser.error('--visits-only and --money-only are mutually exclusive')
    if args.money_only and args.include_payroll_fields:
        parser.error('--include-payroll-fields cannot be combined with --money-only')
    config = common.config()
    if config['project_root'] != str(ROOT) or config['corteza_port'] != args.expected_corteza_port or config['postgres_port'] != args.expected_postgres_port:
        raise RuntimeError('Installation identity or ports do not match')
    blueprint = common.read_json(common.BLUEPRINT)
    modules = ('money_movements',) if args.money_only else tuple(handle for handle in MODULES if not args.visits_only or handle != 'money_movements')
    if args.include_payroll_fields:
        modules += ('expenses',)
    workflows = ('WF-38',) if args.money_only else tuple(code for code in WORKFLOWS if not args.visits_only or code != 'WF-38')
    registry = prepare(common.read_json(args.registry), blueprint, modules, workflows)
    selected = {**blueprint, 'module_definitions': [m for m in blueprint['module_definitions'] if m['handle'] in modules],
                'workflows': [w for w in blueprint['workflows'] if w['code'] in workflows]}
    before_execute = json.loads(common.query("SELECT coalesce(json_agg(json_build_object('role',rel_role::text,'resource',resource,'access',access)), '[]'::json) FROM rbac_rules WHERE operation='execute'"))
    native_workflows = common.api('/automation/workflows/?limit=200&disabled=1')['set']
    for definition in selected['workflows']:
        matches = [w for w in native_workflows if w['handle'] == definition['handle']]
        registered = registry['workflows'][definition['code']].get('workflowID')
        if len(matches) > 1 or registered and (len(matches) != 1 or str(matches[0]['workflowID']) != str(registered)):
            raise RuntimeError('Native workflow identity mismatch: ' + definition['code'])
    for module in selected['module_definitions']:
        mapped = registry['modules'][module['handle']]
        native = common.api(f"/compose/namespace/{registry['namespaceID']}/module/{mapped['moduleID']}")
        if native['handle'] != module['handle'] or (native.get('config', {}).get('dal', {}).get('ident')) != mapped['table']:
            raise RuntimeError('Native module identity mismatch: ' + module['handle'])
        expected = {f['name']: f for f in mapped['fields']}
        for field in native['fields']:
            before = expected.get(field['name'])
            if not before or before['corteza_kind'] != field['kind'] or before.get('fieldID') and str(before['fieldID']) != str(field['fieldID']):
                raise RuntimeError('Unexpected native field: ' + module['handle'] + '.' + field['name'])
    print(json.dumps({'mode': 'apply' if args.apply else 'preview', 'modules': modules, 'workflows': workflows}))
    if not args.apply:
        return
    apply.REGISTRY = args.registry
    apply.modules(registry, selected)
    workflow_factory = apply.workflow
    def workflow_for_installation(definition, secret):
        payload = workflow_factory(definition, secret)
        for step in payload['steps']:
            for argument in step.get('arguments', []):
                if argument.get('target') == 'url':
                    argument['value'] = f"http://127.0.0.1:{config['domain_port']}/internal/workflows/{definition['code']}"
        return payload
    apply.workflow = workflow_for_installation
    apply.workflows(registry, selected)
    seeded = set(json.loads(common.query("SELECT coalesce(json_agg(DISTINCT resource), '[]'::json) FROM rbac_rules WHERE operation='execute'")))
    intended_rules = []
    for role, role_id in registry['roles'].items():
        rules = []
        for handle in modules:
            module = registry['modules'][handle]
            base = f"corteza::compose:module/{registry['namespaceID']}/{module['moduleID']}"
            rules.append(common.rule(role_id, base, 'record.create', 'deny'))
            for field in module['fields']:
                resource = f"corteza::compose:module-field/{registry['namespaceID']}/{module['moduleID']}/{field['fieldID']}"
                rules.append(common.rule(role_id, resource, 'record.value.update', 'deny'))
        for workflow in selected['workflows']:
            mapped = registry['workflows'][workflow['code']]
            resource = 'corteza::automation:workflow/' + mapped['workflowID']
            if resource not in seeded:
                rules.append(common.rule(role_id, resource, 'execute', 'allow' if allowed_role(role, workflow) else 'inherit'))
            for operation in ('read', 'update', 'delete', 'triggers.manage', 'sessions.manage'):
                rules.append(common.rule(role_id, resource, operation, 'deny'))
        common.grant(role_id, rules)
        intended_rules.extend(rules)
    for code in workflows:
        registry['workflows'][code]['executePolicySource'] = 'corteza'
    common.write_json(args.registry, registry)
    after_execute = json.loads(common.query("SELECT coalesce(json_agg(json_build_object('role',rel_role::text,'resource',resource,'access',access)), '[]'::json) FROM rbac_rules WHERE operation='execute'"))
    old_resources = {rule['resource'] for rule in before_execute}
    stable = lambda rows: sorted(json.dumps(row, sort_keys=True) for row in rows)
    if stable(before_execute) != stable([rule for rule in after_execute if rule['resource'] in old_resources]):
        raise RuntimeError('Existing native workflow execute policies changed')
    permission_rows = json.loads(common.query("SELECT coalesce(json_agg(json_build_object('role',rel_role::text,'resource',resource,'operation',operation,'access',access)), '[]'::json) FROM rbac_rules"))
    permissions = {(row['role'], row['resource'], row['operation']): row['access'] for row in permission_rows}
    for rule in intended_rules:
        actual = permissions.get((rule['roleID'], rule['resource'], rule['operation']))
        expected = {'allow': 1, 'deny': 0, 'inherit': None}[rule['access']]
        if actual != expected:
            raise RuntimeError('Native permission readback mismatch')
    for handle in modules:
        mapped = registry['modules'][handle]
        native = common.api(f"/compose/namespace/{registry['namespaceID']}/module/{mapped['moduleID']}")
        actual = {f['name']: f for f in native['fields']}
        if set(actual) != {f['name'] for f in mapped['fields']}:
            raise RuntimeError('Native field readback mismatch: ' + handle)
        for field in mapped['fields']:
            current = actual[field['name']]
            if str(current['fieldID']) != str(field['fieldID']) or current['kind'] != field['corteza_kind'] or bool(current.get('isRequired')) != bool(field['required'] and field['corteza_kind'] != 'Bool'):
                raise RuntimeError('Native field readback mismatch: ' + handle + '.' + field['name'])
    triggers = common.api('/automation/triggers/?limit=200&disabled=1')['set']
    for definition in selected['workflows']:
        mapped = registry['workflows'][definition['code']]
        native = common.api('/automation/workflows/' + mapped['workflowID'])
        if native['handle'] != definition['handle'] or str(native['workflowID']) != str(mapped['workflowID']) or not native['enabled'] or str(native.get('runAs', '0')) != '0':
            raise RuntimeError('Native workflow readback mismatch: ' + definition['code'])
        step = next((s for s in native['steps'] if str(s['stepID']) == '20'), None)
        arguments = {a['target']: a for a in step.get('arguments', [])} if step else {}
        if not step or step['ref'] != 'httpRequestSend' or arguments.get('url', {}).get('value') != f"http://127.0.0.1:{config['domain_port']}/internal/workflows/{definition['code']}" or arguments.get('headerAuthBearer', {}).get('value') != config['domain_workflow_secret'] or arguments.get('method', {}).get('value') != 'POST':
            raise RuntimeError('Native workflow bridge readback mismatch: ' + definition['code'])
        trigger = next((t for t in triggers if str(t['triggerID']) == str(mapped['triggerID'])), None)
        if not trigger or str(trigger['workflowID']) != str(mapped['workflowID']) or trigger['eventType'] != 'onManual' or not trigger['enabled']:
            raise RuntimeError('Native workflow trigger readback mismatch: ' + definition['code'])
    print('Native continuity fields, workflow IDs and command-only permissions verified.')

if __name__ == '__main__':
    main()
