#!/usr/bin/env python3
"""Bounded calls schema/scope cutover. Default: read-only production preview.

Apply is deliberately non-resumable: an attempt journal without verification
requires independent readback and a new reviewed recovery plan, never a retry.
"""
import argparse
import copy
import json
import os
import re
import subprocess
import sys
import urllib.request
from pathlib import Path

import plan_call_branch_cutover as planner
from patch_scope_id_exact import GateError, Live as ScopeLive, need, sha, private_write, protected_role

ROOT = Path(__file__).resolve().parents[2]
MODULE_ROUTE = f'/compose/namespace/{planner.NAMESPACE}/module/{planner.CALLS}'
GUARDS = ('membershipSha256', 'grantsSha256', 'roleLabelsSha256', 'assignmentsSha256')
RECOVERY_ORIGINAL_HASH = '87f6de2be527dcdc79e7d7acc3e9793333d01f7b831b8ff9cea6e70b4e0706e4'
RECOVERY_FIELD_ID = '515634293247049729'
RECOVERY_PLAN_HASH = 'f6f82130b705c92f6494bff032f1052054d16da405f7e385cd5d6206c82618b0'
ORIGINAL_JOURNAL_FILES = ('before.json', 'plan.json', 'schema.attempt.json')


def fields(module):
    return [{key: copy.deepcopy(field[key]) for key in planner.FIELD_KEYS if key in field} for field in module['fields']]


def prepare(snapshot, branch):
    registry = snapshot['fullRegistry']
    need(snapshot['registry'] == dict(namespaceID=registry['namespaceID'], modules={key: registry['modules'][key]
         for key in ('calls', 'call_analyses', 'branches')}), 'FULL_REGISTRY_MISMATCH')
    for key in GUARDS: need(key in snapshot['scopes'], 'COMPLETE_SNAPSHOT_REQUIRED')
    protection = snapshot['writeProtection']
    managed = sorted(str(value['roleID'] if isinstance(value, dict) else value) for value in registry['roles'].values())
    need(managed and protection['managedRoleIDs'] == managed, 'MANAGED_ROLE_SET_DRIFT')
    # Corteza pkg/rbac/permissions.go: Deny=0, Allow=1, Inherit=-1.
    expected = sorted([[rid, resource, operation, 0] for rid in managed for resource, operation in (
        (f'corteza::compose:module/{planner.NAMESPACE}/{planner.CALLS}', 'record.create'),
        (f'corteza::compose:record/{planner.NAMESPACE}/{planner.CALLS}/*', 'update'))])
    need(protection['recordGates'] == expected, 'COMMAND_ONLY_RECORD_DENIES_REQUIRED')
    # The reviewed payload has no label mutation path. Unexpected native
    # labels require a new plan instead of silently dropping field labels.
    need(not snapshot['nativeCalls'].get('labels') and all(not field.get('labels') for field in snapshot['nativeCalls']['fields']), 'NATIVE_LABELS_REVIEW_REQUIRED')
    plan = planner.prepare(snapshot, branch)
    # Corteza does not reliably version field-only updates, and the first
    # module update has no updatedAt. Preserve the actual native payload; never
    # invent a timestamp. The operator must exclude parallel config writers.
    plan['schemaConcurrency'] = dict(mode='exclusive-schema-config-writer-window', nativeModuleCAS=False,
        fullSnapshotBeforeAndAfter=True, nativeRoleCAS=True)
    plan['planHash'] = sha({key: value for key, value in plan.items() if key not in ('planHash', 'summary')})
    plan['summary']['planHash'] = plan['planHash']
    plan['summary']['schemaConcurrency'] = plan['schemaConcurrency']
    for item in plan['roles']:
        need(isinstance(item['payload'].get('updatedAt'), str) and item['payload']['updatedAt'], 'ROLE_CAS_REQUIRED')
    return plan


def verify_module(before, after, plan):
    old = fields(before); actual = fields(after)
    need(len(actual) == len(old) + 1 and [field for field in actual if field['name'] != 'branch_id'] == old, 'EXISTING_FIELDS_CHANGED')
    need(all(after.get(key) == before.get(key) for key in ('moduleID', 'namespaceID', 'handle', 'name', 'meta', 'config', 'createdAt', 'deletedAt')), 'MODULE_METADATA_CHANGED')
    prior = {field['name']: field for field in before['fields']}
    for field in after['fields']:
        if field['name'] in prior:
            need(all(field.get(key) == prior[field['name']].get(key) for key in ('namespaceID', 'moduleID', 'createdAt', 'deletedAt', 'labels')), 'EXISTING_FIELD_METADATA_CHANGED')
    branch = next(field for field in actual if field['name'] == 'branch_id')
    field_id = str(branch.get('fieldID', ''))
    need(re.fullmatch(r'[1-9][0-9]*', field_id) and field_id not in {str(f['fieldID']) for f in old}, 'BRANCH_FIELD_ID_INVALID')
    raw_branch = next(field for field in after['fields'] if field['name'] == 'branch_id')
    need(str(raw_branch.get('moduleID')) == planner.CALLS and str(raw_branch.get('namespaceID')) == planner.NAMESPACE
         and not raw_branch.get('deletedAt') and not raw_branch.get('labels'), 'BRANCH_FIELD_IDENTITY_MISMATCH')
    expected = next(field for field in plan['modulePayload']['fields'] if field['name'] == 'branch_id')
    need({key: branch.get(key) for key in expected if key not in ('config', 'expressions')}
         == {key: value for key, value in expected.items() if key not in ('config', 'expressions')}, 'BRANCH_FIELD_READBACK_MISMATCH')
    # Pinned compose/types/module_field.go has these two non-omitempty zero
    # structs; module_field_expr.go omits empty lists. Accept only their exact
    # proven representations, never strip arbitrary config or expressions.
    need(expected['config'] == {'dal': {'encodingStrategy': {'json': {'ident': 'values'}}}}
         and expected['expressions'] == {'validators': [], 'sanitizers': [], 'formatters': []}, 'BRANCH_EXPECTED_DEFAULTS_DRIFT')
    native_config = dict(expected['config'], privacy={'usageDisclosure': ''}, recordRevisions={'enabled': False})
    need(branch.get('config') in (expected['config'], native_config)
         and branch.get('expressions') in (expected['expressions'], {}), 'BRANCH_FIELD_READBACK_MISMATCH')
    return field_id


def registry_after(before, field_id, plan):
    result = copy.deepcopy(before)
    field = copy.deepcopy(plan['branchRegistryField']); field['fieldID'] = field_id
    result['modules']['calls']['fields'].insert(1, field)
    return result


def persist(file, value):
    private_write(file, value)
    descriptor = os.open(file.parent, os.O_RDONLY)
    try: os.fsync(descriptor)
    finally: os.close(descriptor)


def unchanged_access(before, after, expected_roles=None):
    for key in GUARDS: need(after['scopes'][key] == before['scopes'][key], 'UNRELATED_ACCESS_DRIFT')
    need(after['actorContexts'] == before['actorContexts'] and after['writeProtection'] == before['writeProtection'], 'ACTOR_OR_WRITE_PROTECTION_DRIFT')
    original = {role['roleID']: role for role in before['scopes']['roles']}
    actual = {role['roleID']: role for role in after['scopes']['roles']}
    need(set(actual) == set(original), 'ROLE_SET_DRIFT')
    for rid, role in original.items():
        if expected_roles and rid in expected_roles:
            need(protected_role(actual[rid]) == protected_role(role)
                 and actual[rid]['meta']['context']['expr'] == expected_roles[rid]['meta']['context']['expr'], 'ROLE_READBACK_MISMATCH')
        else: need(actual[rid] == role, 'ROLE_SNAPSHOT_DRIFT')


def apply_plan(live, snapshot, plan, expected_hash, backup, *, exclusive_schema_window=False):
    need(exclusive_schema_window is True, 'EXCLUSIVE_SCHEMA_WINDOW_REQUIRED')
    # Recompute the plan as well as its source: a modified payload can never be
    # authorized merely by retaining a previously reviewed planHash string.
    need(prepare(snapshot, plan['branchRegistryField']) == plan and expected_hash == plan['planHash'], 'FRESH_PLAN_HASH_REQUIRED')
    need(sha(live.snapshot()) == plan['snapshotHash'], 'SNAPSHOT_DRIFT')
    need(backup.absolute() == backup.resolve(), 'BACKUP_SYMLINK_FORBIDDEN')
    backup.mkdir(parents=True, exist_ok=False, mode=0o700)
    descriptor = os.open(backup.parent, os.O_RDONLY)
    try: os.fsync(descriptor)
    finally: os.close(descriptor)
    persist(backup / 'before.json', snapshot)
    persist(backup / 'plan.json', plan)
    persist(backup / 'schema.attempt.json', dict(state='unknown-until-verified', payloadHash=sha(plan['modulePayload'])))
    # No native/file operation intervenes between this fresh GET and the POST.
    # The journal intentionally errs on the side of an unverified attempt if
    # the final preflight rejects; such an artifact is never auto-resumed.
    need(live.api(MODULE_ROUTE) == plan['moduleBefore'], 'MODULE_SNAPSHOT_DRIFT')
    live.api(MODULE_ROUTE, 'POST', plan['modulePayload'])
    field_id = verify_module(plan['moduleBefore'], live.api(MODULE_ROUTE), plan)
    persist(backup / 'schema.verified.json', dict(fieldID=field_id))
    # A config/access writer running during schema creation must stop this
    # release before either the registry or the contextual roles are changed.
    intermediate = live.snapshot()
    unchanged_access(snapshot, intermediate)
    need(intermediate['fullRegistry'] == snapshot['fullRegistry'], 'REGISTRY_SNAPSHOT_DRIFT')
    return finish_registry_and_roles(live, snapshot, plan, backup, field_id)


def finish_registry_and_roles(live, snapshot, plan, backup, field_id):
    target = registry_after(snapshot['fullRegistry'], field_id, plan)
    persist(backup / 'registry.attempt.json', dict(state='unknown-until-verified', beforeHash=sha(snapshot['fullRegistry']), afterHash=sha(target)))
    live.write_registry(snapshot['fullRegistry'], target)
    persist(backup / 'registry.verified.json', dict(afterHash=sha(target), fieldID=field_id))
    updated = {}
    for item in plan['roles']:
        rid = str(item['roleID']); route = '/system/roles/' + rid
        need(live.api(route) == item['before'], 'ROLE_SNAPSHOT_DRIFT')
        persist(backup / (rid + '.attempt.json'), dict(state='unknown-until-verified', payloadHash=sha(item['payload'])))
        live.api(route, 'PUT', item['payload'])
        after = live.api(route)
        need(protected_role(after) == protected_role(item['before'])
             and after['meta']['context']['expr'] == item['payload']['meta']['context']['expr'], 'ROLE_READBACK_MISMATCH')
        updated[rid] = item['payload']
        persist(backup / (rid + '.verified.json'), dict(updatedAt=after.get('updatedAt'), expressionHash=sha(after['meta']['context']['expr'])))
    # Final expressions have wrapped network clauses. Re-read the exact
    # accepted identities rather than parsing the newly written policy.
    final = live.snapshot(actor_contexts=snapshot['actorContexts'])
    unchanged_access(snapshot, final, updated)
    need(final['fullRegistry'] == target, 'REGISTRY_READBACK_MISMATCH')
    need(verify_module(plan['moduleBefore'], final['nativeCalls'], plan) == field_id, 'BRANCH_FIELD_ID_DRIFT')
    persist(backup / 'after.json', final)
    result = dict(verified=True, fieldID=field_id, updatedRoleIDs=list(updated), grantsChanged=0, businessWrites=0, backup=str(backup))
    persist(backup / 'complete.json', result)
    return result


def read_original_journal(directory):
    need(directory.absolute() == directory.resolve() and directory.is_dir()
         and not directory.stat().st_mode & 0o077, 'PRIVATE_JOURNAL_REQUIRED')
    need(sorted(file.name for file in directory.iterdir()) == sorted(ORIGINAL_JOURNAL_FILES), 'ORIGINAL_JOURNAL_STATE_DRIFT')
    result = {}
    for name in ORIGINAL_JOURNAL_FILES:
        file = directory / name
        need(file.is_file() and not file.is_symlink() and not file.stat().st_mode & 0o077, 'PRIVATE_JOURNAL_REQUIRED')
        result[name] = json.loads(file.read_text())
    return result


def prepare_recovery(original, snapshot):
    need(set(original) == set(ORIGINAL_JOURNAL_FILES), 'ORIGINAL_JOURNAL_STATE_DRIFT')
    before = original['before.json']; plan = original['plan.json']
    need(plan['planHash'] == RECOVERY_ORIGINAL_HASH and prepare(before, plan['branchRegistryField']) == plan, 'ORIGINAL_PLAN_MISMATCH')
    need(original['schema.attempt.json'] == dict(state='unknown-until-verified', payloadHash=sha(plan['modulePayload'])), 'SCHEMA_ATTEMPT_MISMATCH')
    unchanged_access(before, snapshot)
    need(snapshot['fullRegistry'] == before['fullRegistry'] and snapshot['registry'] == before['registry'], 'REGISTRY_SNAPSHOT_DRIFT')
    need(verify_module(plan['moduleBefore'], snapshot['nativeCalls'], plan) == RECOVERY_FIELD_ID, 'RECOVERY_FIELD_ID_MISMATCH')
    result = dict(version='calls-branch-schema-applied-recovery-v1', originalPlanHash=RECOVERY_ORIGINAL_HASH,
        originalJournalHash=sha(original), snapshotHash=sha(snapshot), fieldID=RECOVERY_FIELD_ID,
        registryAfterHash=sha(registry_after(before['fullRegistry'], RECOVERY_FIELD_ID, plan)), schemaPOSTs=0,
        rolePayloadsHash=sha([item['payload'] for item in plan['roles']]))
    result['planHash'] = sha(result)
    result['summary'] = dict(mode='recovery-preview', planHash=result['planHash'], snapshotHash=result['snapshotHash'],
        originalPlanHash=RECOVERY_ORIGINAL_HASH, fieldID=RECOVERY_FIELD_ID, schemaPOSTs=0, registryFieldAdds=1,
        roleChanges=len(plan['roles']), changedClauses=plan['summary']['changedClauses'], grantsChanged=0, businessWrites=0)
    return result


def apply_recovery(live, original, snapshot, recovery, expected_hash, backup, *, exclusive_schema_window=False):
    need(exclusive_schema_window is True, 'EXCLUSIVE_SCHEMA_WINDOW_REQUIRED')
    need(prepare_recovery(original, snapshot) == recovery and expected_hash == recovery['planHash'], 'FRESH_RECOVERY_HASH_REQUIRED')
    need(live.original_journal() == original and sha(live.snapshot()) == recovery['snapshotHash'], 'RECOVERY_SNAPSHOT_DRIFT')
    need(backup.absolute() == backup.resolve(), 'BACKUP_SYMLINK_FORBIDDEN')
    backup.mkdir(parents=True, exist_ok=False, mode=0o700)
    descriptor = os.open(backup.parent, os.O_RDONLY)
    try: os.fsync(descriptor)
    finally: os.close(descriptor)
    # Preserve the full current state (including the already-created field)
    # before touching the registry or any role. The original journal is read-only.
    persist(backup / 'before.json', snapshot)
    persist(backup / 'plan.json', recovery)
    persist(backup / 'original-journal.json', original)
    need(live.api(MODULE_ROUTE) == snapshot['nativeCalls'], 'RECOVERY_SCHEMA_SNAPSHOT_DRIFT')
    persist(backup / 'schema.verified.json', dict(fieldID=RECOVERY_FIELD_ID, schemaPOSTs=0))
    return finish_registry_and_roles(live, original['before.json'], original['plan.json'], backup, RECOVERY_FIELD_ID)


def recovery_journal_files(original):
    return {'before.json', 'plan.json', 'original-journal.json', 'schema.verified.json', 'registry.attempt.json', 'registry.verified.json'} | {
        str(item['roleID']) + suffix for item in original['plan.json']['roles'] for suffix in ('.attempt.json', '.verified.json')}


def verify_applied_recovery(original, journal, snapshot):
    # Pure final verification: no repair, journal completion marker or retry.
    need(set(journal) == recovery_journal_files(original), 'RECOVERY_JOURNAL_STATE_DRIFT')
    need(journal['original-journal.json'] == original, 'ORIGINAL_JOURNAL_DRIFT')
    recovery = prepare_recovery(original, journal['before.json'])
    need(journal['plan.json'] == recovery and recovery['planHash'] == RECOVERY_PLAN_HASH, 'RECOVERY_PLAN_MISMATCH')
    before = original['before.json']; plan = original['plan.json']
    targets = {str(item['roleID']): item['payload'] for item in plan['roles']}
    unchanged_access(before, snapshot, targets)
    need(verify_module(plan['moduleBefore'], snapshot['nativeCalls'], plan) == RECOVERY_FIELD_ID, 'RECOVERY_FIELD_ID_MISMATCH')
    target = registry_after(before['fullRegistry'], RECOVERY_FIELD_ID, plan)
    need(snapshot['fullRegistry'] == target, 'REGISTRY_READBACK_MISMATCH')
    need(journal['schema.verified.json'] == dict(fieldID=RECOVERY_FIELD_ID, schemaPOSTs=0), 'SCHEMA_JOURNAL_MISMATCH')
    need(journal['registry.attempt.json'] == dict(state='unknown-until-verified', beforeHash=sha(before['fullRegistry']), afterHash=sha(target))
         and journal['registry.verified.json'] == dict(afterHash=sha(target), fieldID=RECOVERY_FIELD_ID), 'REGISTRY_JOURNAL_MISMATCH')
    roles = {str(role['roleID']): role for role in snapshot['scopes']['roles']}
    for rid, payload in targets.items():
        need(journal[rid + '.attempt.json'] == dict(state='unknown-until-verified', payloadHash=sha(payload))
             and journal[rid + '.verified.json'] == dict(updatedAt=roles[rid].get('updatedAt'), expressionHash=sha(payload['meta']['context']['expr'])), 'ROLE_JOURNAL_MISMATCH')
    result = dict(mode='read-only-applied-recovery-verification', verified=True, originalPlanHash=RECOVERY_ORIGINAL_HASH,
        recoveryPlanHash=RECOVERY_PLAN_HASH, fieldID=RECOVERY_FIELD_ID, registryHash=sha(target),
        scopeSnapshotHash=sha(snapshot['scopes']), snapshotHash=sha(snapshot), verifiedRoleIDs=sorted(targets),
        roleCount=len(roles), actorContextCount=len(snapshot['actorContexts']), protectedAccessUnchanged=True,
        nativeWrites=0, registryWrites=0, journalWrites=0, businessWrites=0)
    result['proofHash'] = sha(result)
    return result


class Live(ScopeLive):
    def original_journal(self):
        return read_original_journal(ROOT / '.runtime/calls-branch-cutover' / RECOVERY_ORIGINAL_HASH)

    def recovery_journal(self, original):
        directory = ROOT / '.runtime/calls-branch-cutover-recovery' / RECOVERY_PLAN_HASH
        need(directory.absolute() == directory.resolve() and directory.is_dir()
             and not directory.stat().st_mode & 0o077, 'PRIVATE_JOURNAL_REQUIRED')
        need({file.name for file in directory.iterdir()} == recovery_journal_files(original), 'RECOVERY_JOURNAL_STATE_DRIFT')
        result = {}
        for name in sorted(recovery_journal_files(original)):
            file = directory / name
            need(file.is_file() and not file.is_symlink() and not file.stat().st_mode & 0o077, 'PRIVATE_JOURNAL_REQUIRED')
            result[name] = json.loads(file.read_text())
        return result

    def api(self, route, method='GET', payload=None):
        if route != MODULE_ROUTE: return super().api(route, method, payload)
        need(method in ('GET', 'POST'), 'NATIVE_ROUTE_FORBIDDEN')
        request = urllib.request.Request('http://127.0.0.1:18082/api' + route, method=method,
            headers={'Authorization': 'Bearer ' + self.token, 'Content-Type': 'application/json'},
            data=None if payload is None else json.dumps(payload).encode())
        try:
            with urllib.request.urlopen(request, timeout=30) as response: result = json.load(response)
        except Exception: raise GateError('NATIVE_REQUEST_FAILED_OUTCOME_UNKNOWN' if method != 'GET' else 'NATIVE_READ_FAILED') from None
        need(not result.get('error'), 'NATIVE_REQUEST_FAILED')
        return result.get('response', result)

    def actors(self, scopes, *, actor_contexts=None):
        pairs = set()
        if actor_contexts is not None:
            need(isinstance(actor_contexts, list) and actor_contexts, 'ACCEPTED_ACTOR_CONTEXTS_REQUIRED')
            for context in actor_contexts:
                uid = context['userID']; network = context['networkID']
                need(isinstance(uid, str) and isinstance(network, str)
                     and re.fullmatch(r'[1-9][0-9]*', uid) and re.fullmatch(r'[1-9][0-9]*', network), 'ACCEPTED_ACTOR_ID_INVALID')
                pairs.add((uid, network))
            need(len(pairs) == len(actor_contexts), 'DUPLICATE_ACCEPTED_ACTOR_CONTEXT')
        for role in scopes['roles'] if actor_contexts is None else []:
            expression = role['meta']['context']['expr']
            groups = list(planner.GROUP.finditer(expression))
            for index, group in enumerate(groups):
                end = groups[index + 1].start() if index + 1 < len(groups) else len(expression)
                for module in planner.MODULE.finditer(expression, group.end(), end):
                    if module[1] not in (planner.CALLS, planner.ANALYSES): continue
                    match = planner.NETWORK.match(expression, module.end())
                    need(match, 'CALL_NETWORK_POLICY_REQUIRED'); pairs.add((group[1], match[1]))
        script = '''import fs from 'node:fs';
import {Database} from './modules/domain/store.mjs';
import {actorContext} from './modules/domain/access/auth.mjs';
import {ROOT,settings,readRegistry} from './modules/domain/config.mjs';
const s=settings(),dbURL=new URL(s.database);
if(ROOT!=='/srv/epilaniya'||dbURL.hostname!=='127.0.0.1'||dbURL.port!=='18962'||s.corteza!=='http://127.0.0.1:18082'||s.port!==18083||JSON.stringify(readRegistry())!==JSON.stringify(JSON.parse(fs.readFileSync('config/generated/registry.json','utf8'))))throw Error('CONTOUR');
const db=new Database();try{const result=[];
for(const [userID,networkID] of JSON.parse(fs.readFileSync(0,'utf8'))){
result.push(await db.transaction(async tx=>{await tx.query('SET TRANSACTION READ ONLY');const a=await actorContext(tx,userID,networkID);
return {userID,networkID,allBranches:a.access.allBranches,superuser:a.superuser,branchIDs:[...a.branches].sort(),roleIDs:[...a.roleIds].sort()};},{actorId:userID,networkId:networkID}));}
process.stdout.write(JSON.stringify(result));}finally{await db.close();}'''
        try:
            result = subprocess.run([str(ROOT / '.runtime/node/bin/node'), '--input-type=module', '-e', script], cwd=ROOT,
                input=json.dumps(sorted(pairs)), text=True, capture_output=True, timeout=120)
            need(result.returncode == 0, 'ACTOR_CONTEXT_READ_FAILED')
            return json.loads(result.stdout)
        except Exception: raise GateError('ACTOR_CONTEXT_READ_FAILED') from None

    def snapshot(self, *, actor_contexts=None):
        self.registry = self.common.read_json(self.common.REGISTRY)
        scopes = super().snapshot()
        managed = sorted(str(value['roleID'] if isinstance(value, dict) else value) for value in self.registry['roles'].values())
        need(managed and all(re.fullmatch(r'[1-9][0-9]*', rid) for rid in managed), 'MANAGED_ROLE_ID_INVALID')
        gates = self.query("SELECT coalesce(json_agg(json_build_array(rel_role::text,resource,operation,access) ORDER BY rel_role::text,resource,operation),'[]') FROM rbac_rules WHERE rel_role IN (" + ','.join(managed)
            + f") AND ((resource='corteza::compose:module/{planner.NAMESPACE}/{planner.CALLS}' AND operation='record.create') OR (resource='corteza::compose:record/{planner.NAMESPACE}/{planner.CALLS}/*' AND operation='update'))")
        return dict(scopes=scopes, fullRegistry=self.registry,
            registry=dict(namespaceID=self.registry['namespaceID'], modules={key: self.registry['modules'][key] for key in ('calls', 'call_analyses', 'branches')}),
            nativeCalls=self.api(MODULE_ROUTE), actorContexts=self.actors(scopes, actor_contexts=actor_contexts),
            writeProtection=dict(managedRoleIDs=managed, recordGates=gates))

    def write_registry(self, before, after):
        file = self.common.REGISTRY
        need(file.absolute() == file.resolve() and file.is_file(), 'REGISTRY_SYMLINK_FORBIDDEN')
        need(self.common.read_json(file) == before, 'REGISTRY_SNAPSHOT_DRIFT')
        prior_stat = file.stat()
        metadata = (prior_stat.st_uid, prior_stat.st_gid, prior_stat.st_mode & 0o777)
        temporary = file.with_name('.registry.calls-cutover-' + sha(after) + '.json')
        private_write(temporary, after)
        # A root-run cutover must not make the private runtime registry unreadable
        # to the existing service owner. All metadata work precedes replacement.
        try:
            os.chown(temporary, metadata[0], metadata[1])
            os.chmod(temporary, metadata[2])
        except OSError: raise GateError('REGISTRY_METADATA_PRESERVE_FAILED') from None
        staged_stat = temporary.stat()
        need((staged_stat.st_uid, staged_stat.st_gid, staged_stat.st_mode & 0o777) == metadata, 'REGISTRY_METADATA_PRESERVE_FAILED')
        descriptor = os.open(temporary, os.O_RDONLY)
        try: os.fsync(descriptor)
        finally: os.close(descriptor)
        # The coordinated release must exclude other registry writers. Native
        # updatedAt provides API CAS; the file has a final content drift check.
        need(self.common.read_json(file) == before, 'REGISTRY_SNAPSHOT_DRIFT')
        current_stat = file.stat()
        need((current_stat.st_uid, current_stat.st_gid, current_stat.st_mode & 0o777) == metadata, 'REGISTRY_METADATA_DRIFT')
        os.replace(temporary, file)
        descriptor = os.open(file.parent, os.O_RDONLY)
        try: os.fsync(descriptor)
        finally: os.close(descriptor)
        need(self.common.read_json(file) == after, 'REGISTRY_READBACK_MISMATCH')
        final_stat = file.stat()
        need((final_stat.st_uid, final_stat.st_gid, final_stat.st_mode & 0o777) == metadata, 'REGISTRY_METADATA_READBACK_MISMATCH')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--apply', action='store_true')
    parser.add_argument('--recover-schema-applied', action='store_true',
        help='Explicit recovery of the pinned original incomplete journal and existing field; never sends a schema POST')
    parser.add_argument('--verify-applied-recovery', action='store_true',
        help='Read-only final verification of the pinned completed writes; never updates data or journals')
    parser.add_argument('--exclusive-schema-window', action='store_true',
        help='Required for apply: operator excludes all parallel schema/registry/config writers until verified completion')
    parser.add_argument('--plan-hash')
    parser.add_argument('--inventory', type=Path, help='Offline preview only')
    parser.add_argument('--plan-file', type=Path)
    args = parser.parse_args()
    if args.verify_applied_recovery:
        need(not any((args.apply, args.recover_schema_applied, args.inventory, args.plan_file, args.plan_hash, args.exclusive_schema_window)), 'READONLY_VERIFIER_FLAGS_REQUIRED')
        live = Live(); original = live.original_journal(); journal = live.recovery_journal(original)
        snapshot = live.snapshot(actor_contexts=original['before.json']['actorContexts'])
        print(json.dumps(verify_applied_recovery(original, journal, snapshot), ensure_ascii=False)); return
    need(not (args.apply and args.inventory), 'OFFLINE_APPLY_FORBIDDEN')
    need(not (args.recover_schema_applied and args.inventory), 'RECOVERY_REQUIRES_LIVE_READBACK')
    need(not args.apply or args.exclusive_schema_window, 'EXCLUSIVE_SCHEMA_WINDOW_REQUIRED')
    live = None if args.inventory else Live()
    snapshot = json.loads(args.inventory.read_text()) if args.inventory else live.snapshot()
    if args.recover_schema_applied:
        original = live.original_journal(); recovery = prepare_recovery(original, snapshot)
        if args.plan_file: private_write(args.plan_file, dict(snapshot=snapshot, original=original, plan=recovery))
        output = dict(recovery['summary'], mode='recovery-apply' if args.apply else 'recovery-preview')
        if args.apply: output['result'] = apply_recovery(live, original, snapshot, recovery, args.plan_hash,
            ROOT / '.runtime/calls-branch-cutover-recovery' / recovery['planHash'], exclusive_schema_window=args.exclusive_schema_window)
        print(json.dumps(output, ensure_ascii=False)); return
    blueprint = json.loads((ROOT / 'config/design/04-configuration-blueprint.json').read_text())
    branch = next(field for module in blueprint['module_definitions'] if module['handle'] == 'calls' for field in module['fields'] if field['name'] == 'branch_id')
    plan = prepare(snapshot, branch)
    if args.plan_file: private_write(args.plan_file, dict(snapshot=snapshot, plan=plan))
    output = dict(plan['summary'], mode='apply' if args.apply else 'preview', managedRolesWithRecordDenies=len(snapshot['writeProtection']['managedRoleIDs']))
    if args.apply: output['result'] = apply_plan(live, snapshot, plan, args.plan_hash,
        ROOT / '.runtime/calls-branch-cutover' / plan['planHash'], exclusive_schema_window=args.exclusive_schema_window)
    print(json.dumps(output, ensure_ascii=False))


if __name__ == '__main__':
    try: main()
    except Exception as error:
        print(json.dumps({'error': str(error) if isinstance(error, GateError) else 'CALL_BRANCH_CUTOVER_FAILED', 'retry': False}))
        sys.exit(1)
