#!/usr/bin/env python3
"""Bounded TEST categories provisioning. Default: read-only preflight.

No automatic resume/retry: every attempt is durable before its side effect. An
incomplete journal requires independent readback and a separately reviewed plan.
The operator must exclude other config/access writers for the entire window.
"""
import argparse
import copy
import fcntl
import json
import os
import re
import subprocess
import sys
import tarfile
from pathlib import Path

import plan_visit_categories_test as p

ROOT = p.ROOT
MODULE_ROUTE = f'/compose/namespace/{p.NAMESPACE}/module/'
INDEX_NAME = 'epi_uq_visit_categories_0'
RECOVERY_ORIGINAL_PLAN_HASH = '2db56a75dd40da9d03e1cade454da4dea582533e1fe09aeddc6c41fb62a7fca3'
RECOVERY_SCHEMA_HASH = '77c4f0516cd6c6a78da3421991ad3ee58832330665e1513b7b3de5b97058c491'
RECOVERY_MODULE_ID = '515616246234611713'
RECOVERY_FIELD_ID = '515616246237626369'
RECOVERY_BACKUP_PROOF = dict(reference=str(ROOT/'.runtime/backups/20260928T055431Z'),
    checksums={'database.dump':'7081707e2a35d0559555059bcb9ef3e4aa3dbd3336efe4f279364399b08c3f8d',
               'runtime-private.tar.gz':'47fa361a4f5beee0f12ffa82c6f25f7024d297f4d33364c2f5288fd7ab4f18a6'},
    runtimeProof=True,databaseListVerified=True)
ORIGINAL_JOURNAL_FILES = {'before.json','plan.json','backup.json','01-module.attempt.json','01-module.verified.json','02-visits-field.attempt.json'}
NATIVE_TIMESTAMP_EVIDENCE = dict(commit='3835dfc4ac8bd89381753f09042ad147a4502576',file='compose/service/module.go',line=912,
    sha256='bb5b1a71ad7dab0f4276b954d0f4ce4aab0de87a0c0926be91cd7647cd2cdb32',behavior='existing submitted fields always receive UpdatedAt = now()')


def private_read(file):
    file = Path(file)
    p.need(file.absolute() == file.resolve() and file.is_file(), 'PRIVATE_FILE_REQUIRED')
    for path in (file, file.parent):
        stat = path.stat()
        p.need(stat.st_uid == os.geteuid() and stat.st_mode & 0o077 == 0, 'PRIVATE_FILE_REQUIRED')
    return json.loads(file.read_text())


class Journal:
    def __init__(self, directory):
        self.directory = Path(directory)
        p.need(self.directory.absolute() == self.directory.resolve(), 'JOURNAL_SYMLINK_FORBIDDEN')
        # Existing journals are never resumed, even if the last request failed.
        p.need(not self.directory.exists(), 'EXISTING_JOURNAL_REQUIRES_REVIEW')
        self.directory.mkdir(mode=0o700)
        self.sync(self.directory.parent)

    @staticmethod
    def sync(directory):
        descriptor = os.open(directory, os.O_RDONLY)
        try: os.fsync(descriptor)
        finally: os.close(descriptor)

    def write(self, name, value):
        p.need(re.fullmatch(r'[a-zA-Z0-9.-]+\.json', name), 'JOURNAL_FILENAME_INVALID')
        descriptor = os.open(self.directory / name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(descriptor, 'w') as stream:
            json.dump(value, stream, ensure_ascii=False, indent=2)
            stream.write('\n'); stream.flush(); os.fsync(stream.fileno())
        self.sync(self.directory)

    def mutation(self, name, request, send, readback):
        self.write(name + '.attempt.json', dict(state='unknown-until-verified', request=request, requestHash=p.sha(request)))
        send()  # Never retry a timeout, native error, or incomplete readback.
        result = readback()
        self.write(name + '.verified.json', dict(readback=result, readbackHash=p.sha(result)))
        return result


def resolved(value, ids):
    replacements = {p.MODULE_ID: ids['moduleID'], p.FIELD_ID: ids['visitFieldID'],
                    **{'__CATEGORY_FIELD_' + name + '__': field for name, field in ids['categoryFields'].items()}}
    def transform(item):
        if isinstance(item, str):
            for old, new in replacements.items(): item = item.replace(old, new)
            p.need('__VISIT_' not in item and '__CATEGORY_FIELD_' not in item, 'UNRESOLVED_NATIVE_ID')
            return item
        if isinstance(item, list): return [transform(v) for v in item]
        if isinstance(item, dict): return {k: transform(v) for k, v in item.items()}
        return item
    return transform(value)


def index_spec(module_id):
    p.need(p.valid_id(module_id) and int(module_id) <= 9223372036854775807, 'INDEX_MODULE_ID_INVALID')
    # Identifiers are constants, not request text. Do not run the full migration.
    columns = ('network_id', 'branch_id', 'code')
    expression = ','.join(f'(\"values\"->\'{name}\'->>0)' for name in columns)
    sql = (f'BEGIN; SET LOCAL lock_timeout = \'3s\'; CREATE UNIQUE INDEX "{INDEX_NAME}" ON "public"."compose_record" '
           f'({expression}) WHERE deleted_at IS NULL AND rel_module={module_id}; COMMIT;')
    expected = dict(name=INDEX_NAME, table='compose_record', schema='public', unique=True, valid=True, ready=True,
                    keys=3, attributes=3,
                    expressions=', '.join(f'(("values" -> \'{name}\'::text) ->> 0)' for name in columns),
                    predicate=f"((deleted_at IS NULL) AND (rel_module = ('{module_id}'::bigint)::numeric))")
    return sql, expected


def expected_grants(before, additions):
    rows = {tuple(row[:3]): row for row in before}
    p.need(len(rows) == len(before), 'DUPLICATE_NATIVE_GRANT')
    for grant in additions:
        key = (grant['roleID'], grant['resource'], grant['operation'])
        p.need(key not in rows, 'GRANT_DELTA_OVERWRITES_EXISTING')
        p.need(grant['access'] in ('allow', 'deny'), 'INVALID_GRANT_DELTA')
        rows[key] = [*key, 1 if grant['access'] == 'allow' else 0]
    return sorted(rows.values(), key=lambda row: tuple(row[:3]))


def verify_state(before, after, plan, *, category=None, schema=False, index=None, registry=None, roles=None, grants=(), frozen_visits=None):
    for key in ('environment', 'registryMetadata', 'generatedRegistryHash', 'domainCodeHash', 'actorContextEvidence',
                'membershipsHash', 'identityHash', 'actors', 'authenticatedRoleID', 'categoryRecordCount'):
        p.need(after[key] == before[key], 'UNRELATED_STATE_DRIFT:' + key)
    p.need(after['registry'] == (registry if registry is not None else before['registry']), 'REGISTRY_SNAPSHOT_DRIFT')
    old_modules = {m['moduleID']: m for m in before['allModules']}
    new_modules = {m['moduleID']: m for m in after['allModules']}
    expected_ids = set(old_modules) | ({category['moduleID']} if category else set())
    p.need(set(new_modules) == expected_ids and len(new_modules) == len(after['allModules']), 'MODULE_SET_DRIFT')
    for module_id, original in old_modules.items():
        if schema and module_id == before['nativeVisits']['moduleID']:
            p.verify_schema(original, new_modules[module_id], category, plan)
            if frozen_visits is not None: p.need(new_modules[module_id] == frozen_visits, 'FROZEN_VISITS_SCHEMA_DRIFT')
        else: p.need(new_modules[module_id] == original, 'UNRELATED_SCHEMA_DRIFT')
    if category:
        p.verify_category(new_modules[category['moduleID']], plan)
        p.need(new_modules[category['moduleID']] == category, 'CATEGORY_SCHEMA_DRIFT')
    old_roles = {r['roleID']: r for r in before['allRoles']}
    new_roles = {r['roleID']: r for r in after['allRoles']}
    p.need(set(old_roles) == set(new_roles) and len(new_roles) == len(after['allRoles']), 'ROLE_SET_DRIFT')
    for role_id, original in old_roles.items():
        p.need(new_roles[role_id] == (roles or {}).get(role_id, original), 'UNRELATED_ROLE_DRIFT')
    actual_grants = sorted(after['grants'], key=lambda row: tuple(row[:3]))
    p.need(p.sha(after['grants']) == after['grantsHash'] and actual_grants == expected_grants(before['grants'], grants), 'GRANT_READBACK_MISMATCH')
    expected_indexes = before['databaseIndexes'] + ([index] if index else [])
    p.need(sorted(after['databaseIndexes'], key=p.sha) == sorted(expected_indexes, key=p.sha), 'INDEX_READBACK_MISMATCH')


def validate_packet(snapshot, plan, expected_hash):
    blueprint = json.loads((ROOT / 'config/design/04-configuration-blueprint.json').read_text())
    p.need(p.prepare(snapshot, blueprint) == plan, 'PLAN_RECOMPUTE_MISMATCH')
    p.verify_preflight(snapshot, plan, expected_hash, exclusive_writer=True)
    p.need(not any(row['name'] == INDEX_NAME for row in snapshot['databaseIndexes']), 'PREEXISTING_INDEX_REVIEW_REQUIRED')
    p.need(plan['uniqueIndex'] == dict(name=INDEX_NAME, schema='public', table='compose_record',
           fields=['network_id', 'branch_id', 'code'], moduleID=p.MODULE_ID, deletedAtIsNull=True), 'INDEX_DEFINITION_DRIFT')


def execute(live, snapshot, plan, expected_hash, backup, journal, *, exclusive_writer_window=False):
    p.need(exclusive_writer_window is True, 'EXCLUSIVE_CONFIG_WRITER_WINDOW_REQUIRED')
    validate_packet(snapshot, plan, expected_hash)
    proof = live.verify_backup(backup, snapshot)
    pairs = sorted(set((a['userID'], a['networkID']) for a in snapshot['actors']))
    fresh = lambda: live.snapshot(actor_pairs=pairs)
    p.verify_preflight(fresh(), plan, expected_hash, exclusive_writer=True)
    journal.write('before.json', snapshot); journal.write('plan.json', plan); journal.write('backup.json', proof)
    route = MODULE_ROUTE
    def read_category():
        current = fresh(); found = current['nativeCategory']
        p.need(found is not None, 'CATEGORY_MODULE_MISSING')
        p.verify_category(found, plan)  # Includes post-ID float-bucket guard.
        verify_state(snapshot, current, plan, category=found)
        return found
    category = journal.mutation('01-module', dict(method='POST', route=route, body=plan['modulePayload']),
        lambda: live.native(route, 'POST', plan['modulePayload']), read_category)
    mid = category['moduleID']; visits_id = snapshot['nativeVisits']['moduleID']
    payload = copy.deepcopy(plan['visitsPayload']); payload['fields'][-1]['options']['moduleID'] = mid
    p.need(live.read_module(visits_id) == snapshot['nativeVisits'], 'VISITS_SNAPSHOT_DRIFT')
    def read_fields():
        current = fresh(); ids = p.verify_schema(snapshot['nativeVisits'], current['nativeVisits'], current['nativeCategory'], plan)
        verify_state(snapshot, current, plan, category=category, schema=True)
        return ids
    ids = journal.mutation('02-visits-field', dict(method='POST', route=route + visits_id, body=payload),
        lambda: live.native(route + visits_id, 'POST', payload), read_fields)
    applied = fresh()
    verify_state(snapshot, applied, plan, category=category, schema=True)
    return finish_after_schema(live, snapshot, plan, backup, journal, applied, ids)


def finish_after_schema(live, snapshot, plan, backup, journal, applied, ids, *, result_fields=None):
    # This shared continuation deliberately has no schema POST path.
    pairs = sorted(set((a['userID'], a['networkID']) for a in snapshot['actors']))
    fresh = lambda: live.snapshot(actor_pairs=pairs)
    category = applied['nativeCategory']; mid = category['moduleID']; frozen_visits = applied['nativeVisits']
    p.need(p.verify_schema(snapshot['nativeVisits'], frozen_visits, category, plan)==ids,'SCHEMA_CONTINUATION_ID_DRIFT')
    verify_state(snapshot, fresh(), plan, category=category, schema=True, frozen_visits=frozen_visits)
    sql, index = index_spec(mid)
    def read_index():
        verify_state(snapshot, fresh(), plan, category=category, schema=True, index=index, frozen_visits=frozen_visits)
        return index
    journal.mutation('03-index', dict(kind='schema-only-sql', sql=sql), lambda: live.index(sql), read_index)
    grants = resolved(plan['grantDeltas'], ids); applied_grants = []; applied_roles = {}
    target = None
    def check_current():
        current = fresh()
        verify_state(snapshot, current, plan, category=category, schema=True, index=index, frozen_visits=frozen_visits,
                     registry=target, roles=applied_roles, grants=applied_grants)
        return current
    def apply_grants(access, prefix):
        for role_id in sorted(set(g['roleID'] for g in grants if g['access'] == access)):
            check_current()
            selected = [g for g in grants if g['access'] == access and g['roleID'] == role_id]
            grant_route = f'/compose/permissions/{role_id}/rules'
            def read_grants():
                current = fresh()
                verify_state(snapshot, current, plan, category=category, schema=True, index=index, frozen_visits=frozen_visits,
                             registry=target, roles=applied_roles, grants=applied_grants + selected)
                return dict(grantsHash=current['grantsHash'], addedRules=len(selected))
            journal.mutation(f'{prefix}-acl-{role_id}', dict(method='PATCH', route=grant_route, body={'rules': selected}),
                             lambda: live.native(grant_route, 'PATCH', {'rules': selected}), read_grants)
            applied_grants.extend(selected)
    # Protect raw native writes before either registry or read access is exposed.
    apply_grants('deny', '04')
    target = p.registry_after(snapshot['registry'], plan, ids)
    def read_registry():
        check_current()
        return dict(registryHash=p.sha(target), metadata=snapshot['registryMetadata'])
    journal.mutation('05-registry', dict(kind='atomic-registry', beforeHash=p.sha(snapshot['registry']), after=target),
                     lambda: live.write_registry(snapshot['registry'], target, snapshot['registryMetadata']['serviceUid']), read_registry)
    for item in plan['roles'] + plan['contexts']:
        role_id = item['roleID']; role_route = '/system/roles/' + role_id; payload = resolved(item['payload'], ids)
        check_current()
        p.need(live.read_role(role_id) == item['before'], 'ROLE_SNAPSHOT_DRIFT')
        def read_role():
            actual = live.read_role(role_id); p.verify_role(item['before'], actual, payload)
            return actual
        actual = journal.mutation('06-role-' + role_id, dict(method='PUT', route=role_route, body=payload),
            lambda: live.native(role_route, 'PUT', payload), read_role)
        applied_roles[role_id] = actual
    apply_grants('allow', '07')
    final = check_current()
    p.need(p.verify_schema(snapshot['nativeVisits'], final['nativeVisits'], final['nativeCategory'], plan) == ids, 'FINAL_ID_DRIFT')
    # The original contextual record grants remain present; no new read blanket.
    p.record_read_proof(final, plan['contexts'])
    live.verify_backup(backup, snapshot)
    journal.write('after.json', final)
    result = dict(verified=True, planHash=plan['planHash'], nativeModuleID=mid, visitFieldID=ids['visitFieldID'],
                  updatedRoles=len(applied_roles), addedGrants=len(applied_grants), businessWrites=0,
                  runningDomainAcceptance=False, requiresRestartAndFunctionalProof=True)
    result.update(result_fields or {})
    journal.write('complete.json', result)
    return result


def read_original_journal(directory):
    directory=Path(directory)
    p.need(directory.absolute()==directory.resolve() and directory.is_dir(),'ORIGINAL_JOURNAL_REQUIRED')
    p.need({file.name for file in directory.iterdir()}==ORIGINAL_JOURNAL_FILES,'ORIGINAL_JOURNAL_STATE_DRIFT')
    return {name:private_read(directory/name) for name in sorted(ORIGINAL_JOURNAL_FILES)}


def prepare_recovery(snapshot, plan, applied, original):
    validate_packet(snapshot,plan,RECOVERY_ORIGINAL_PLAN_HASH)
    p.need(plan['planHash']==RECOVERY_ORIGINAL_PLAN_HASH,'RECOVERY_ORIGINAL_PLAN_MISMATCH')
    p.need(p.sha(applied)==RECOVERY_SCHEMA_HASH,'RECOVERY_SCHEMA_SNAPSHOT_MISMATCH')
    p.need(set(original)==ORIGINAL_JOURNAL_FILES and original['before.json']==snapshot and original['plan.json']==plan,'ORIGINAL_JOURNAL_STATE_DRIFT')
    p.need(original['backup.json']==RECOVERY_BACKUP_PROOF,'ORIGINAL_BACKUP_PROOF_DRIFT')
    category=applied['nativeCategory']
    ids=p.verify_schema(snapshot['nativeVisits'],applied['nativeVisits'],category,plan)
    p.need(ids['moduleID']==RECOVERY_MODULE_ID and ids['visitFieldID']==RECOVERY_FIELD_ID,'RECOVERY_NATIVE_ID_MISMATCH')
    verify_state(snapshot,applied,plan,category=category,schema=True)
    requests={'01-module':dict(method='POST',route=MODULE_ROUTE,body=plan['modulePayload'])}
    payload=copy.deepcopy(plan['visitsPayload']);payload['fields'][-1]['options']['moduleID']=ids['moduleID']
    requests['02-visits-field']=dict(method='POST',route=MODULE_ROUTE+snapshot['nativeVisits']['moduleID'],body=payload)
    for name,request in requests.items():
        p.need(original[name+'.attempt.json']==dict(state='unknown-until-verified',request=request,requestHash=p.sha(request)),'ORIGINAL_ATTEMPT_DRIFT')
    p.need(original['01-module.verified.json']==dict(readback=category,readbackHash=p.sha(category)),'ORIGINAL_CATEGORY_READBACK_DRIFT')
    result=dict(format='epilaniya.visit-categories.test-recovery.v1',originalPlanHash=plan['planHash'],
        schemaAppliedSnapshotHash=p.sha(applied),originalJournalHash=p.sha(original),nativeIDs=ids,schemaPOSTs=0,
        nativeTimestampEvidence=NATIVE_TIMESTAMP_EVIDENCE,backupProof=original['backup.json'],
        executionOrder=plan['executionOrder'][4:])
    result['recoveryHash']=p.sha(result)
    return result


def verify_recovery_fresh(live, applied, recovery):
    pairs=sorted(set((a['userID'],a['networkID']) for a in applied['actors']))
    p.need(p.sha(live.snapshot(actor_pairs=pairs))==recovery['schemaAppliedSnapshotHash'],'RECOVERY_FRESH_SNAPSHOT_DRIFT')


def execute_recovery(live,snapshot,plan,applied,original,recovery,expected_hash,backup,journal,*,exclusive_writer_window=False):
    p.need(exclusive_writer_window is True,'EXCLUSIVE_CONFIG_WRITER_WINDOW_REQUIRED')
    p.need(prepare_recovery(snapshot,plan,applied,original)==recovery and recovery['recoveryHash']==expected_hash,'RECOVERY_PLAN_MISMATCH')
    p.need(backup=={key:recovery['backupProof'][key] for key in ('reference','checksums')},'RECOVERY_BACKUP_DRIFT')
    proof=live.verify_backup(backup,snapshot)
    p.need(proof==recovery['backupProof'],'RECOVERY_BACKUP_PROOF_DRIFT')
    verify_recovery_fresh(live,applied,recovery)
    journal.write('original-before.json',snapshot);journal.write('before.json',applied);journal.write('plan.json',plan)
    journal.write('recovery-plan.json',recovery);journal.write('original-journal.json',original);journal.write('backup.json',proof)
    journal.write('schema.verified.json',dict(nativeIDs=recovery['nativeIDs'],schemaPOSTs=0,snapshotHash=p.sha(applied)))
    return finish_after_schema(live,snapshot,plan,backup,journal,applied,recovery['nativeIDs'],
        result_fields=dict(mode='schema-applied-recovery',schemaPOSTs=0,recoveryHash=recovery['recoveryHash']))


def private_output(file,value):
    file=Path(file);parent=file.parent;stat=parent.stat()
    p.need(file.absolute()==file.resolve() and stat.st_uid==os.geteuid() and stat.st_mode&0o077==0,'PRIVATE_OUTPUT_REQUIRED')
    with os.fdopen(os.open(file,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600),'w') as stream:
        json.dump(value,stream,ensure_ascii=False,indent=2);stream.write('\n');stream.flush();os.fsync(stream.fileno())
    Journal.sync(parent)


class Live(p.Live):
    def __init__(self, node, code_hash):
        super().__init__(node); self.code_hash = code_hash

    def mutation_guard(self):
        p.guard(self.common.config(), json.loads(self.file.read_text()))
        p.need(p.domain_code_hash() == self.code_hash, 'DOMAIN_CODE_DRIFT')

    def native(self, route, method, body):
        self.mutation_guard()
        allowed = ((method == 'POST' and re.fullmatch(re.escape(MODULE_ROUTE) + r'([1-9][0-9]*)?', route))
                   or (method == 'PUT' and re.fullmatch(r'/system/roles/[1-9][0-9]*', route))
                   or (method == 'PATCH' and re.fullmatch(r'/compose/permissions/[1-9][0-9]*/rules', route)))
        p.need(allowed, 'NATIVE_MUTATION_ROUTE_FORBIDDEN')
        try: self.common.api(route, method, body)
        except Exception: raise p.PlanError('NATIVE_RESULT_UNKNOWN_REVIEW_JOURNAL') from None

    def read_module(self, module_id):
        p.need(p.valid_id(module_id), 'MODULE_ID_INVALID')
        return self.api(MODULE_ROUTE + module_id)

    def read_role(self, role_id):
        p.need(p.valid_id(role_id), 'ROLE_ID_INVALID')
        return self.api('/system/roles/' + role_id)

    def index(self, sql):
        self.mutation_guard()
        # SQL must be byte-identical to the one approved fixed-shape statement.
        match = re.search(r' AND rel_module=([1-9][0-9]*); COMMIT;\Z', sql)
        p.need(match and index_spec(match[1])[0] == sql, 'SCHEMA_SQL_NOT_ALLOWED')
        try: self.common.query(sql)
        except Exception: raise p.PlanError('INDEX_RESULT_UNKNOWN_REVIEW_JOURNAL') from None

    def write_registry(self, before, after, service_uid):
        self.mutation_guard(); p.atomic_registry(self.file, before, after, service_uid=service_uid)

    def verify_backup(self, backup, snapshot):
        sys.path.insert(0, str(ROOT))
        from scripts.migration.yclients.run_yclients_products import verify_backup
        from scripts.runtime.runtime import PG_BIN
        p.need(set(backup) == {'reference', 'checksums'} and set(backup['checksums']) == {'database.dump', 'runtime-private.tar.gz'}
               and all(re.fullmatch(r'[a-f0-9]{64}', value) for value in backup['checksums'].values()), 'PINNED_BACKUP_HASHES_REQUIRED')
        try:
            reference, checksums = verify_backup(backup['reference'], backup['checksums'])
            with tarfile.open(Path(reference) / 'runtime-private.tar.gz', 'r:gz') as archive:
                for name, expected in [('environment.json', self.common.config()), ('registry.local.json', snapshot['registry'])]:
                    members = [member for member in archive.getmembers() if member.name == name]
                    p.need(len(members) == 1 and members[0].isfile(), 'BACKUP_RUNTIME_PROOF_MISSING')
                    p.need(json.load(archive.extractfile(members[0])) == expected, 'BACKUP_RUNTIME_PROOF_MISMATCH')
            result = subprocess.run([str(PG_BIN / 'pg_restore'), '--list', str(Path(reference) / 'database.dump')],
                capture_output=True, text=True, timeout=120)
            p.need(result.returncode == 0 and re.search(r'^;\s+dbname:\s*' + re.escape(self.common.config()['database']) + r'\s*$', result.stdout, re.M), 'BACKUP_DATABASE_SCOPE_MISMATCH')
            return dict(reference=reference, checksums=checksums, runtimeProof=True, databaseListVerified=True)
        except p.PlanError: raise
        except Exception: raise p.PlanError('BACKUP_VERIFICATION_FAILED') from None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--plan-file', type=Path, required=True)
    parser.add_argument('--plan-hash', required=True)
    parser.add_argument('--apply', action='store_true')
    parser.add_argument('--recover', action='store_true')
    parser.add_argument('--schema-applied-file', type=Path)
    parser.add_argument('--schema-applied-hash')
    parser.add_argument('--original-journal-directory', type=Path)
    parser.add_argument('--recovery-hash')
    parser.add_argument('--recovery-plan-file', type=Path)
    parser.add_argument('--exclusive-config-writer-window', action='store_true')
    parser.add_argument('--journal-directory', type=Path)
    parser.add_argument('--backup-reference')
    parser.add_argument('--backup-database-sha256')
    parser.add_argument('--backup-runtime-sha256')
    parser.add_argument('--node', default='/Users/alexlol/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node')
    args = parser.parse_args(); packet = private_read(args.plan_file)
    snapshot, plan = packet['snapshot'], packet['plan']; validate_packet(snapshot, plan, args.plan_hash)
    live = Live(args.node, snapshot['domainCodeHash'])
    recovery=applied=original=None
    if args.recover:
        p.need(args.schema_applied_file and args.original_journal_directory and args.schema_applied_hash==RECOVERY_SCHEMA_HASH,'PINNED_RECOVERY_INPUTS_REQUIRED')
        schema_packet=private_read(args.schema_applied_file)
        p.need(set(schema_packet)=={'originalPlanHash','snapshot'} and schema_packet['originalPlanHash']==RECOVERY_ORIGINAL_PLAN_HASH,'RECOVERY_SNAPSHOT_PACKET_INVALID')
        applied=schema_packet['snapshot'];original=read_original_journal(args.original_journal_directory)
        recovery=prepare_recovery(snapshot,plan,applied,original)
        verify_recovery_fresh(live,applied,recovery)
        backup_input={key:recovery['backupProof'][key] for key in ('reference','checksums')}
        p.need(live.verify_backup(backup_input,snapshot)==recovery['backupProof'],'RECOVERY_BACKUP_PROOF_DRIFT')
        if args.recovery_plan_file:private_output(args.recovery_plan_file,recovery)
        if not args.apply:
            print(json.dumps(dict(mode='read-only-recovery-preflight',originalPlanHash=plan['planHash'],recoveryHash=recovery['recoveryHash'],schemaAppliedSnapshotHash=recovery['schemaAppliedSnapshotHash'],schemaPOSTs=0,nativeWrites=0)))
            return
        p.need(args.recovery_hash==recovery['recoveryHash'],'PINNED_RECOVERY_HASH_REQUIRED')
    if not args.apply:
        p.verify_preflight(live.snapshot(), plan, args.plan_hash, exclusive_writer=True)
        print(json.dumps(dict(mode='read-only-preflight', planHash=plan['planHash'], nativeWrites=0)))
        return
    p.need(args.exclusive_config_writer_window and args.journal_directory and args.backup_reference
           and args.backup_database_sha256 and args.backup_runtime_sha256, 'EXPLICIT_APPLY_PREREQUISITES_REQUIRED')
    runtime = (ROOT / '.runtime').resolve()
    p.need(args.journal_directory.absolute() == args.journal_directory.resolve()
           and args.journal_directory.parent == runtime, 'PRIVATE_RUNTIME_JOURNAL_REQUIRED')
    backup = dict(reference=args.backup_reference, checksums={'database.dump': args.backup_database_sha256,
                   'runtime-private.tar.gz': args.backup_runtime_sha256})
    descriptor = os.open(runtime / 'visit-categories-config-writer.lock', os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        stat = os.fstat(descriptor)
        p.need(stat.st_uid == os.geteuid() and stat.st_mode & 0o077 == 0, 'PRIVATE_WRITER_LOCK_REQUIRED')
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if args.recover:
            # Re-read the immutable original journal immediately before the new run.
            p.need(read_original_journal(args.original_journal_directory)==original,'ORIGINAL_JOURNAL_STATE_DRIFT')
            result=execute_recovery(live,snapshot,plan,applied,original,recovery,args.recovery_hash,backup,Journal(args.journal_directory),
                                    exclusive_writer_window=args.exclusive_config_writer_window)
        else:
            result = execute(live, snapshot, plan, args.plan_hash, backup, Journal(args.journal_directory),
                             exclusive_writer_window=args.exclusive_config_writer_window)
        print(json.dumps(result))
    finally: os.close(descriptor)


if __name__ == '__main__':
    try: main()
    except Exception as error:
        print(json.dumps(dict(error=str(error) if isinstance(error, p.PlanError) else 'EXECUTOR_STOPPED_REVIEW_PRIVATE_JOURNAL', retry=False)))
        raise SystemExit(1)
