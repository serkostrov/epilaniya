#!/usr/bin/env python3
"""Read-only production calls schema/scope plan. This helper has no apply mode."""
import argparse
import copy
import json
import re
from pathlib import Path

from generate import native_field
from patch_scope_id_exact import NAMESPACE, need, prepare as strict_scope_plan, sha, expression_sha, private_write

ROOT = Path(__file__).resolve().parents[2]
CALLS = '515135006011293697'
ANALYSES = '515135006011621377'
BRANCHES = '515135005989339137'
GROUP = re.compile(r'format\("id:%d", userID\) == "id:([0-9]+)" && format\("id:%d", resource.namespaceID\) == "id:([0-9]+)" && \(')
MODULE = re.compile(r'\(format\("id:%d", resource.moduleID\) == "id:([0-9]+)" && \(')
NETWORK = re.compile(r'format\("id:%d", resource.values.network_id\) == "id:([0-9]+)"')
BRANCH_ID = re.compile(r'format\("id:%d", resource.ID\) == "id:([0-9]+)"')
FIELD_KEYS = ('fieldID', 'name', 'kind', 'label', 'isRequired', 'isMulti', 'options', 'config', 'expressions', 'defaultValue')


def closing_parenthesis(text, start):
    need(text[start] == '(', 'INVALID_CLAUSE_START')
    depth = 0; quote = None; escaped = False
    for index in range(start, len(text)):
        char = text[index]
        if quote:
            if escaped: escaped = False
            elif char == '\\': escaped = True
            elif char == quote: quote = None
            continue
        if char in ('"', "'"): quote = char
        elif char == '(': depth += 1
        elif char == ')':
            depth -= 1
            if depth == 0: return index
    raise ValueError('UNBALANCED_SCOPE_CLAUSE')


def scope_changes(expression, actors):
    groups = list(GROUP.finditer(expression)); changes = []; unchanged = []; diagnostics = []
    for group_index, group in enumerate(groups):
        need(group[2] == NAMESPACE, 'FOREIGN_NAMESPACE_CONTEXT')
        end = groups[group_index + 1].start() if group_index + 1 < len(groups) else len(expression)
        clauses = []
        for match in MODULE.finditer(expression, group.end(), end):
            open_condition = match.end() - 1; close_condition = closing_parenthesis(expression, open_condition)
            need(close_condition + 1 < end and expression[close_condition + 1] == ')', 'MODULE_CLAUSE_BOUNDARY')
            clauses.append(dict(moduleID=match[1], start=open_condition + 1, end=close_condition,
                condition=expression[open_condition + 1:close_condition]))
        need(len({clause['moduleID'] for clause in clauses}) == len(clauses), 'DUPLICATE_MODULE_CLAUSE')
        targets = [clause for clause in clauses if clause['moduleID'] in (CALLS, ANALYSES)]
        if not targets: continue
        branches = next((clause for clause in clauses if clause['moduleID'] == BRANCHES), None)
        broad = NETWORK.fullmatch(branches['condition']) if branches else None
        branch_ids = []
        if branches and not broad and branches['condition'] != 'false':
            for part in branches['condition'].split(' || '):
                found = BRANCH_ID.fullmatch(part); need(found is not None, 'UNKNOWN_BRANCH_POLICY')
                branch_ids.append(found[1])
            need(len(set(branch_ids)) == len(branch_ids), 'DUPLICATE_BRANCH_POLICY')
        for clause in targets:
            network = NETWORK.match(clause['condition'])
            need(network is not None, 'CALL_NETWORK_POLICY_REQUIRED')
            actor = next((actor for actor in actors if actor['userID'] == group[1] and actor['networkID'] == network[1]), None)
            need(actor is not None and type(actor['allBranches']) is bool and type(actor['superuser']) is bool, 'CURRENT_ACTOR_CONTEXT_REQUIRED')
            if actor['allBranches'] or actor['superuser']:
                if broad: need(network[1] == broad[1], 'BROAD_NETWORK_POLICY_MISMATCH')
                unchanged.append(dict(moduleID=clause['moduleID'], networkID=network[1], reason='existing-all-branches'))
                continue
            need(branches is not None and not broad, 'EXISTING_LIMITED_BRANCH_POLICY_REQUIRED')
            need(sorted(actor['branchIDs']) == sorted(branch_ids), 'CURRENT_BRANCH_ASSIGNMENT_DRIFT')
            need('resource.values.branch_id' not in clause['condition'] and 'resource.meta.epilaniyaBranchIds' not in clause['condition'], 'ALREADY_SCOPED_CLAUSE_REVIEW_REQUIRED')
            if clause['moduleID'] == CALLS:
                gate = ' || '.join(f'format("id:%d", resource.values.branch_id) == "id:{bid}"' for bid in branch_ids) or 'false'
            else:
                gate = ' || '.join(f'has(resource.meta.epilaniyaBranchIds, "{bid}")' for bid in branch_ids) or 'false'
            replacement = '(' + clause['condition'] + ') && (' + gate + ')'
            changes.append(dict(start=clause['start'], end=clause['end'], before=clause['condition'], after=replacement))
            diagnostics.append(dict(moduleID=clause['moduleID'], networkID=network[1], branchIDs=branch_ids))
    # Replace only condition spans of already-readable modules. No new module,
    # network, branch or employee grants are added by this plan.
    after = expression
    for change in reversed(changes): after = after[:change['start']] + change['after'] + after[change['end']:]
    return after, changes, diagnostics, unchanged


def prepare(snapshot, branch_field):
    scope_snapshot = snapshot['scopes']
    need(strict_scope_plan(scope_snapshot)['summary']['changedRoles'] == 0, 'STRICT_ID_SCOPES_REQUIRED_FIRST')
    registry = snapshot['registry']; native = snapshot['nativeCalls']; mapped = registry['modules']['calls']
    need(str(registry['namespaceID']) == NAMESPACE and str(mapped['moduleID']) == CALLS
         and str(registry['modules']['call_analyses']['moduleID']) == ANALYSES
         and str(registry['modules']['branches']['moduleID']) == BRANCHES, 'REGISTRY_IDENTITY_MISMATCH')
    need(native['handle'] == 'calls' and str(native['moduleID']) == CALLS and str(native['namespaceID']) == NAMESPACE
         and native['config']['dal']['ident'] == mapped['table'], 'NATIVE_CALLS_IDENTITY_MISMATCH')
    need(branch_field['name'] == 'branch_id' and branch_field['corteza_kind'] == 'Record'
         and branch_field['reference'] == 'branches' and branch_field['required'] and branch_field['read_only'], 'APPROVED_BRANCH_FIELD_REQUIRED')
    before_fields = [{key: copy.deepcopy(field[key]) for key in FIELD_KEYS if key in field} for field in native['fields']]
    need(len({field['name'] for field in before_fields}) == len(before_fields), 'DUPLICATE_NATIVE_FIELD')
    registered = {field['name']: field for field in mapped['fields']}
    need({field['name'] for field in before_fields} == set(registered), 'REGISTERED_FIELD_SET_DRIFT')
    for field in before_fields:
        need(str(field['fieldID']) == str(registered[field['name']]['fieldID'])
             and field['kind'] == registered[field['name']]['corteza_kind'], 'REGISTERED_FIELD_ID_DRIFT')
    need('branch_id' not in registered, 'BRANCH_FIELD_ALREADY_EXISTS_REVIEW_REQUIRED')
    fields = copy.deepcopy(before_fields); fields.insert(1, native_field(branch_field, registry))
    module_payload = {key: copy.deepcopy(native[key]) for key in ('handle', 'name', 'meta', 'config', 'updatedAt') if key in native}
    module_payload['fields'] = fields
    roles = []; summaries = []
    for role in scope_snapshot['roles']:
        expression = role['meta']['context']['expr']; after, changes, limited, broad = scope_changes(expression, snapshot['actorContexts'])
        payload = {key: copy.deepcopy(role[key]) for key in ('name', 'handle', 'meta', 'labels', 'updatedAt') if key in role}
        payload['meta']['context']['expr'] = after
        if changes: roles.append(dict(roleID=role['roleID'], before=role, payload=payload, spans=changes))
        summaries.append(dict(roleID=role['roleID'], changedClauses=len(changes), limited=limited, unchangedAllBranches=broad,
            beforeSha256=expression_sha(expression), afterSha256=expression_sha(after)))
    # This artifact is a proposal only. An apply runner must re-fetch this entire
    # snapshot, retain IDs, CAS updatedAt and read back both schema and scopes.
    result = dict(version='calls-branch-cutover-v1', namespaceID=NAMESPACE, snapshotHash=sha(snapshot),
        moduleID=CALLS, moduleBefore=native, modulePayload=module_payload, branchRegistryField=branch_field, roles=roles)
    result['planHash'] = sha(result)
    result['summary'] = dict(mode='preview-only', planHash=result['planHash'], snapshotHash=result['snapshotHash'],
        nativeFieldAdds=1, roleChanges=len(roles), changedClauses=sum(row['changedClauses'] for row in summaries),
        untouchedAllBranchesClauses=sum(len(row['unchangedAllBranches']) for row in summaries), rows=summaries,
        businessWrites=0, grantsChanged=0, membershipsChanged=0, labelsChanged=0)
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--inventory', type=Path, required=True)
    parser.add_argument('--plan-file', type=Path)
    args = parser.parse_args()
    blueprint = json.loads((ROOT / 'config/design/04-configuration-blueprint.json').read_text())
    calls = next(module for module in blueprint['module_definitions'] if module['handle'] == 'calls')
    branch = next(field for field in calls['fields'] if field['name'] == 'branch_id')
    plan = prepare(json.loads(args.inventory.read_text()), branch)
    if args.plan_file: private_write(args.plan_file, plan)
    print(json.dumps(plan['summary'], ensure_ascii=False))


if __name__ == '__main__':
    try: main()
    except Exception as error:
        from patch_scope_id_exact import GateError
        print(json.dumps({'error': str(error) if isinstance(error, GateError) else 'CALL_SCOPE_PLAN_FAILED'}))
        raise SystemExit(1)
