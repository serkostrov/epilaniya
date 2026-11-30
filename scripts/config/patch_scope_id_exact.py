#!/usr/bin/env python3
"""Selectively tighten existing production scope ID comparisons; default is read-only."""
import argparse
import copy
import hashlib
import json
import os
import re
import sys
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
NAMESPACE = '515135005988225025'
PRODUCTION_ROOT = '/srv/epilaniya'
KNOWN_ID_EXPRESSIONS = frozenset(('userID', 'resource.namespaceID', 'resource.moduleID', 'resource.ID',
    'resource.values.network_id', 'resource.values.branch_id', 'resource.values.origin_branch_id',
    'resource.values.cash_branch_id', 'resource.values.employee_id'))
EXACT = re.compile(r'format\("(?P<prefix>id:)?%d", (?P<variable>[A-Za-z_.]+)\) == "(?P<valueprefix>id:)?(?P<value>[0-9]+)"')
HANDLE = re.compile(r'epilaniya-scope-([1-9][0-9]{0,19})\Z')
WRITE_KEYS = ('name', 'handle', 'meta', 'labels', 'updatedAt')


class GateError(Exception):
    pass


def need(condition, code):
    if not condition:
        raise GateError(code)


def sha(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode()).hexdigest()


def expression_sha(expression):
    return hashlib.sha256(expression.encode()).hexdigest()


def transform(expression):
    """Scan outside quoted literals and replace only complete known equality syntax.

    Offsets refer to the original text. Untouched segments are copied verbatim;
    this is deliberately not a parser/pretty-printer for the surrounding policy.
    """
    need(isinstance(expression, str) and len(expression) <= 1000000, 'INVALID_EXPRESSION')
    output = []; changes = []; comparisons = []; position = 0; copied = 0
    while position < len(expression):
        boundary = position == 0 or not (expression[position - 1].isalnum() or expression[position - 1] in '_.')
        if boundary and expression.startswith('format(', position):
            match = EXACT.match(expression, position)
            # Reject unfamiliar format-based policy comparisons instead of
            # silently declaring a partially recognized policy repaired.
            need(match is not None, 'UNRECOGNIZED_FORMAT_COMPARISON')
            variable, value = match['variable'], match['value']
            need(variable in KNOWN_ID_EXPRESSIONS and re.fullmatch(r'[1-9][0-9]{0,19}', value)
                 and int(value) <= 18446744073709551615, 'UNRECOGNIZED_ID_COMPARISON')
            need(bool(match['prefix']) == bool(match['valueprefix']), 'MIXED_ID_PREFIX')
            end = match.end()
            need(end == len(expression) or expression[end] in ' )&|\t\r\n', 'COMPARISON_BOUNDARY_REQUIRED')
            comparisons.append(dict(variable=variable, value=value))
            if not match['prefix']:
                replacement = f'format("id:%d", {variable}) == "id:{value}"'
                output.extend((expression[copied:position], replacement))
                changes.append(dict(start=position, end=end, old=match[0], new=replacement))
                copied = end
            position = end
            continue
        if expression[position] in ('"', "'"):
            quote = expression[position]; position += 1
            while position < len(expression):
                if expression[position] == '\\':
                    position += 2
                elif expression[position] == quote:
                    position += 1
                    break
                else:
                    position += 1
            else:
                raise GateError('UNTERMINATED_EXPRESSION_LITERAL')
            continue
        position += 1
    output.append(expression[copied:])
    return ''.join(output), changes, comparisons


def prepare(snapshot):
    need(snapshot.get('root') == PRODUCTION_ROOT and str(snapshot.get('namespaceID')) == NAMESPACE
         and snapshot.get('nativePort') == 18082 and snapshot.get('postgresPort') == 18962, 'PRODUCTION_CONTOUR_REQUIRED')
    roles = snapshot.get('roles'); need(isinstance(roles, list) and roles, 'SCOPE_ROLES_REQUIRED')
    need(len({str(role['roleID']) for role in roles}) == len(roles), 'DUPLICATE_ROLE_ID')
    rows = []; prepared = []
    for role in sorted(roles, key=lambda row: int(row['roleID'])):
        handle = HANDLE.fullmatch(role.get('handle', ''))
        need(handle and not any(role.get(key) for key in ('isSystem', 'isBypass', 'isClosed', 'deletedAt', 'archivedAt')), 'GENERATED_CONTEXT_REQUIRED')
        need(role.get('name') == 'Область данных · ' + handle[1], 'GENERATED_ROLE_NAME_DRIFT')
        context = role.get('meta', {}).get('context', {})
        need(context.get('resourceTypes') == ['corteza::compose:record'], 'CONTEXT_RESOURCE_TYPE_DRIFT')
        before = context.get('expr')
        after, changes, comparisons = transform(before)
        namespaces = {part['value'] for part in comparisons if part['variable'] == 'resource.namespaceID'}
        users = {part['value'] for part in comparisons if part['variable'] == 'userID'}
        if before == 'false':
            status = 'revoked'
        elif NAMESPACE not in namespaces:
            need(namespaces and users == {handle[1]}, 'CONTEXT_IDENTITY_DRIFT')
            status = 'other-namespace'
        else:
            need(namespaces == {NAMESPACE} and users == {handle[1]}, 'CONTEXT_IDENTITY_DRIFT')
            status = 'change' if changes else 'already-strict'
        if status != 'change':
            after = before; changes = []
        else:
            need(isinstance(role.get('updatedAt'), str) and role['updatedAt'], 'EXPECTED_UPDATED_AT_REQUIRED')
        payload = {key: copy.deepcopy(role[key]) for key in WRITE_KEYS if key in role}
        payload['meta']['context']['expr'] = after
        prepared.append(dict(before=copy.deepcopy(role), payload=payload, status=status, changes=changes))
        rows.append(dict(roleID=role['roleID'], userID=handle[1], status=status, updatedAt=role.get('updatedAt'),
            expressionBytes=len(before.encode()), beforeSha256=expression_sha(before), afterSha256=expression_sha(after), comparisons=len(changes)))
    need(any(row['status'] in ('change', 'already-strict') for row in rows), 'TARGET_NAMESPACE_SCOPES_REQUIRED')
    snapshot_hash = sha(snapshot)
    return dict(planHash=sha(dict(version='scope-id-exact-v1', snapshotHash=snapshot_hash, roles=rows)), snapshotHash=snapshot_hash,
        roles=prepared, summary=dict(namespaceID=NAMESPACE, roleCount=len(rows),
        changedRoles=sum(row['status'] == 'change' for row in rows), comparisons=sum(row['comparisons'] for row in rows), roles=rows))


def protected_role(role):
    result = copy.deepcopy(role)
    result.pop('updatedAt', None)
    result['meta']['context'].pop('expr', None)
    return result


class Live:
    def __init__(self):
        sys.path.insert(0, str(ROOT / 'scripts/config'))
        import common
        self.common = common
        config = common.config(); registry = common.read_json(common.REGISTRY)
        need(str(ROOT) == PRODUCTION_ROOT and config.get('project_root') == PRODUCTION_ROOT
             and config.get('corteza_port') == 18082 and config.get('postgres_port') == 18962
             and str(registry['namespaceID']) == NAMESPACE, 'PRODUCTION_CONTOUR_REQUIRED')
        self.registry = registry
        file = ROOT / '.runtime/admin-token.json'; stat = file.lstat()
        need(file.is_file() and not file.is_symlink() and not stat.st_mode & 0o077, 'PRIVATE_FILE_REQUIRED')
        self.token = json.loads(file.read_text())['access_token']

    def api(self, route, method='GET', payload=None):
        need(re.fullmatch(r'/system/roles/[1-9][0-9]*', route) is not None and method in ('GET', 'PUT'), 'NATIVE_ROUTE_FORBIDDEN')
        request = urllib.request.Request('http://127.0.0.1:18082/api' + route, method=method,
            headers={'Authorization': 'Bearer ' + self.token, 'Content-Type': 'application/json'},
            data=None if payload is None else json.dumps(payload).encode())
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                result = json.load(response)
        except Exception:
            raise GateError('NATIVE_REQUEST_FAILED') from None
        need(not result.get('error'), 'NATIVE_REQUEST_FAILED')
        return result.get('response', result)

    def query(self, sql):
        try:
            return json.loads(self.common.query('BEGIN READ ONLY; ' + sql + '; COMMIT;'))
        except Exception:
            raise GateError('METADATA_READ_FAILED') from None

    def snapshot(self):
        ids = self.query("SELECT coalesce(json_agg(id::text ORDER BY id),'[]') FROM roles WHERE handle LIKE 'epilaniya-scope-%' AND deleted_at IS NULL AND archived_at IS NULL")
        roles = [self.api('/system/roles/' + role_id) for role_id in ids]
        membership = self.query("SELECT coalesce(json_agg(json_build_array(rel_role::text,rel_resource) ORDER BY rel_role,rel_resource),'[]') FROM role_members")
        grants = self.query("SELECT coalesce(json_agg(json_build_array(rel_role::text,resource,operation,access) ORDER BY rel_role,resource,operation),'[]') FROM rbac_rules")
        labels = self.query("SELECT coalesce(json_agg(json_build_array(rel_resource::text,name,value) ORDER BY rel_resource,name),'[]') FROM labels WHERE kind='role'")
        assignments = {}
        for handle in ('employees', 'employee_branches'):
            module = self.registry['modules'][handle]
            need(re.fullmatch(r'[a-z_][a-z_0-9]*', module['table']) is not None and str(module['moduleID']).isdigit(), 'INVALID_REGISTRY')
            rows = self.query(f"SELECT coalesce(json_agg(json_build_array(id::text,revision,updated_at,deleted_at) ORDER BY id),'[]') FROM {module['table']} WHERE rel_module={module['moduleID']} AND rel_namespace={NAMESPACE}")
            assignments[handle] = sha(rows)
        return dict(root=PRODUCTION_ROOT, namespaceID=NAMESPACE, nativePort=18082, postgresPort=18962, roles=roles,
            membershipSha256=sha(membership), grantsSha256=sha(grants), roleLabelsSha256=sha(labels), assignmentsSha256=assignments)


def private_write(file, value):
    descriptor = os.open(file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, 'w') as output:
        json.dump(value, output, ensure_ascii=False, indent=2)
        output.write('\n'); output.flush(); os.fsync(output.fileno())


def apply_plan(live, snapshot, plan, expected_hash, backup):
    need(expected_hash == plan['planHash'], 'FRESH_PLAN_HASH_REQUIRED')
    need(sha(snapshot) == plan['snapshotHash'] and sha(live.snapshot()) == plan['snapshotHash'], 'SNAPSHOT_DRIFT')
    if not plan['summary']['changedRoles']:
        return dict(verified=True, updatedRoleIDs=[])
    need(backup.absolute() == backup.resolve(), 'BACKUP_SYMLINK_FORBIDDEN')
    backup.mkdir(parents=True, exist_ok=False, mode=0o700)
    private_write(backup / 'before.json', snapshot)
    private_write(backup / 'plan.json', dict(planHash=plan['planHash'], snapshotHash=plan['snapshotHash'], **plan['summary']))
    updated = []
    for item in plan['roles']:
        if item['status'] != 'change':
            continue
        role_id = item['before']['roleID']; route = '/system/roles/' + role_id
        # The complete original snapshot and native updatedAt are checked. A
        # failed/unknown PUT is never retried automatically with a new version.
        need(live.api(route) == item['before'], 'ROLE_SNAPSHOT_DRIFT')
        private_write(backup / (role_id + '.attempt.json'), dict(roleID=role_id, beforeSha256=expression_sha(item['before']['meta']['context']['expr'])))
        live.api(route, 'PUT', item['payload'])
        after = live.api(route)
        need(protected_role(after) == protected_role(item['before'])
             and after['meta']['context']['expr'] == item['payload']['meta']['context']['expr'], 'ROLE_READBACK_MISMATCH')
        private_write(backup / (role_id + '.verified.json'), dict(roleID=role_id, updatedAt=after.get('updatedAt'), afterSha256=expression_sha(after['meta']['context']['expr'])))
        updated.append(role_id)
    after = live.snapshot()
    for key in ('membershipSha256', 'grantsSha256', 'roleLabelsSha256', 'assignmentsSha256'):
        need(after.get(key) == snapshot.get(key), 'UNRELATED_ACCESS_DRIFT')
    need({role['roleID'] for role in after['roles']} == {role['roleID'] for role in snapshot['roles']}, 'ROLE_SET_DRIFT')
    after_roles = {role['roleID']: role for role in after['roles']}
    for item in plan['roles']:
        actual = after_roles[item['before']['roleID']]
        need(protected_role(actual) == protected_role(item['before'])
             and actual['meta']['context']['expr'] == item['payload']['meta']['context']['expr'], 'FINAL_ROLE_READBACK_MISMATCH')
    private_write(backup / 'after.json', after)
    return dict(verified=True, updatedRoleIDs=updated, backup=str(backup))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--inventory', type=Path, help='Offline preview of a saved metadata snapshot; never applies')
    parser.add_argument('--apply', action='store_true')
    parser.add_argument('--plan-hash')
    args = parser.parse_args()
    need(not (args.inventory and args.apply), 'OFFLINE_APPLY_FORBIDDEN')
    live = None if args.inventory else Live()
    snapshot = json.loads(args.inventory.read_text()) if args.inventory else live.snapshot()
    plan = prepare(snapshot)
    output = dict(mode='apply' if args.apply else 'preview', planHash=plan['planHash'], snapshotHash=plan['snapshotHash'], **plan['summary'])
    if args.apply:
        need(all(key in snapshot for key in ('roleLabelsSha256', 'assignmentsSha256')), 'COMPLETE_LIVE_SNAPSHOT_REQUIRED')
        output['result'] = apply_plan(live, snapshot, plan, args.plan_hash, ROOT / '.runtime/scope-id-exact' / plan['planHash'])
    print(json.dumps(output, ensure_ascii=False))


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        print(json.dumps({'error': str(error) if isinstance(error, GateError) else 'SCOPE_ID_PATCH_FAILED'}))
        sys.exit(1)
