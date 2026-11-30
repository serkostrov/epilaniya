#!/usr/bin/env python3
"""Fixed-contour production category executor. Default is read-only preview.

No retries, no recovery, no arbitrary namespace/paths, no business-record writes.
An incomplete journal requires independent readback and a new reviewed proposal.
"""
import argparse
import copy
import fcntl
import hashlib
import json
import os
import re
import stat
import subprocess
import sys
import tarfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'scripts/config'))
import plan_visit_categories_test as p
import plan_visit_categories_production as production
from visit_categories_production_executor_core import (Journal, MODULE_ROUTE, exact, execute,
    index_spec, resolved, validate_packet, verify_category, verify_schema, verify_predeclared_definition)

PRODUCTION_ROOT = Path('/srv/epilaniya')
PACKET = PRODUCTION_ROOT / '.runtime/visit-categories-production-plan/packet.json'
BLUEPRINT = PRODUCTION_ROOT / '.runtime/releases/20260928-visit-categories/blueprint.json'
SOURCE_MANIFEST = PRODUCTION_ROOT / 'scripts/config/visit_categories_production_executor_sources.json'
JOURNAL_PREFIX = 'visit-categories-production-apply-'
LOCK = PRODUCTION_ROOT / '.runtime/visit-categories-production-config-writer.lock'
PG_RESTORE = Path('/usr/lib/postgresql/16/bin/pg_restore')
SOURCE_FILES = (*production.PLANNER_FILES, 'scripts/config/apply_visit_categories_test.py',
    'scripts/config/visit_categories_production_executor_core.py', 'scripts/config/apply_visit_categories_production.py',
    'scripts/config/common.py', 'scripts/runtime/runtime.py', 'scripts/deploy/backup.py')


def sha256(raw): return hashlib.sha256(raw).hexdigest()


def stable_stat(info):
    # atime legitimately changes on first read (relatime); it is not drift.
    return tuple(getattr(info, k) for k in ('st_dev','st_ino','st_size','st_mtime_ns','st_ctime_ns',
        'st_uid','st_gid','st_mode','st_nlink'))


def domain_process_pid():
    result = subprocess.run(['/usr/bin/systemctl','show','epilaniya-domain.service','--property=MainPID','--value'],
        capture_output=True, text=True, timeout=10)
    pid = result.stdout.strip()
    p.need(result.returncode == 0 and re.fullmatch('[1-9][0-9]*', pid), 'DOMAIN_PROCESS_REQUIRED')
    return pid


def private_bytes(file, *, max_bytes, exact_mode=True):
    """Stable regular-file read without following a symlink; never prints data."""
    file = Path(file)
    p.need(file.absolute() == file.resolve(), 'PRIVATE_FILE_SYMLINK_FORBIDDEN')
    parent = file.parent.stat()
    p.need(stat.S_ISDIR(parent.st_mode) and parent.st_uid == os.geteuid() and parent.st_mode & 0o077 == 0, 'PRIVATE_PARENT_REQUIRED')
    with os.fdopen(os.open(file, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as stream:
        before = os.fstat(stream.fileno())
        p.need(stat.S_ISREG(before.st_mode) and before.st_uid == os.geteuid() and before.st_nlink == 1 and
            (stat.S_IMODE(before.st_mode) == 0o600 if exact_mode else before.st_mode & 0o077 == 0), 'PRIVATE_FILE_REQUIRED')
        p.need(0 < before.st_size <= max_bytes, 'PRIVATE_FILE_SIZE_INVALID')
        raw = stream.read(max_bytes + 1); after = os.fstat(stream.fileno())
        p.need(stable_stat(before) == stable_stat(after) == stable_stat(file.stat()) and len(raw) == before.st_size, 'PRIVATE_FILE_CHANGED_DURING_READ')
    return raw


def read_manifest(expected_sha256):
    p.need(re.fullmatch('[a-f0-9]{64}', expected_sha256 or ''), 'SOURCE_MANIFEST_SHA256_REQUIRED')
    # Source directories may be public; the manifest is code, never credentials.
    p.need(SOURCE_MANIFEST.resolve() == SOURCE_MANIFEST and SOURCE_MANIFEST.is_file(), 'SOURCE_MANIFEST_PATH_INVALID')
    raw = SOURCE_MANIFEST.read_bytes()
    p.need(sha256(raw) == expected_sha256, 'SOURCE_MANIFEST_SHA256_MISMATCH')
    pins = json.loads(raw)
    p.need(set(pins) == {'format', 'sources'} and pins['format'] == 'epilaniya.visit-categories.production-executor-sources.v1' and
        set(pins['sources']) == set(SOURCE_FILES) and all(re.fullmatch('[a-f0-9]{64}', v) for v in pins['sources'].values()), 'SOURCE_MANIFEST_INVALID')
    return pins['sources']


def verify_source_tree(root, pins):
    p.need(set(pins) == set(SOURCE_FILES), 'SOURCE_SET_DRIFT')
    for name, expected in pins.items():
        file = root / name
        p.need(file.resolve() == file and file.is_file() and sha256(file.read_bytes()) == expected, 'SOURCE_CODE_DRIFT:' + name)


def backup_runtime_members(archive_path, environment, registry):
    with tarfile.open(archive_path, 'r:gz') as archive:
        for name, expected in (('environment.json', environment), ('config/generated/registry.json', registry)):
            members = [m for m in archive.getmembers() if m.name == name]
            p.need(len(members) == 1 and members[0].isfile() and 0 < members[0].size <= 16 * 1024 * 1024, 'BACKUP_RUNTIME_PROOF_MISSING')
            with archive.extractfile(members[0]) as stream:
                p.need(exact(json.load(stream), expected), 'BACKUP_RUNTIME_PROOF_MISMATCH')


def private_backup_hash(file, expected):
    p.need(file.resolve() == file and file.is_file(), 'PRIVATE_BACKUP_FILE_REQUIRED')
    with os.fdopen(os.open(file, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as stream:
        before = os.fstat(stream.fileno())
        p.need(stat.S_ISREG(before.st_mode) and before.st_uid == os.geteuid() and before.st_nlink == 1 and
            stat.S_IMODE(before.st_mode) == 0o600 and before.st_size > 0, 'PRIVATE_BACKUP_FILE_REQUIRED')
        digest = hashlib.sha256()
        while chunk := stream.read(1024 * 1024): digest.update(chunk)
        after = os.fstat(stream.fileno())
        p.need(stable_stat(before) == stable_stat(after) == stable_stat(file.stat()) and digest.hexdigest() == expected, 'BACKUP_HASH_MISMATCH')
    return stable_stat(after)


def validate_journal_path(path):
    path = Path(path)
    p.need(os.geteuid() == 0, 'ROOT_EXECUTOR_REQUIRED')
    p.need(path.parent == PRODUCTION_ROOT / '.runtime' and path.resolve() == path and
        re.fullmatch(JOURNAL_PREFIX + r'[a-zA-Z0-9-]{8,80}', path.name) and not path.exists(), 'NEW_FIXED_JOURNAL_REQUIRED')
    parent = path.parent.stat()
    # The existing runtime directory belongs to the service; never chown it.
    # Root creates its own private journal and lock inside this fixed parent.
    p.need(path.parent.resolve() == path.parent and stat.S_ISDIR(parent.st_mode) and
        (parent.st_uid, parent.st_gid, stat.S_IMODE(parent.st_mode)) == (999, 986, 0o700), 'PRODUCTION_RUNTIME_PARENT_REQUIRED')
    return path


class Live(production.Live):
    def __init__(self, packet, packet_bytes, blueprint_sha256, manifest_sha256):
        p.need(os.geteuid() == 0, 'ROOT_EXECUTOR_REQUIRED')
        super().__init__()
        self.packet = packet; self.packet_hash = sha256(packet_bytes)
        self.blueprint_sha256 = blueprint_sha256; self.manifest_sha256 = manifest_sha256
        self.environment_hash = p.sha(self.common.config()); self.latest = None
        p.need(self.common.PG_BIN == PG_RESTORE.parent, 'PRODUCTION_POSTGRES_BINARY_REQUIRED')
        self.verify_sources()

    def verify_sources(self):
        p.need(ROOT == PRODUCTION_ROOT, 'PRODUCTION_ROOT_REQUIRED')
        verify_source_tree(ROOT, read_manifest(self.manifest_sha256))
        self.check_contour()
        p.need(p.sha(self.common.config()) == self.environment_hash, 'ENVIRONMENT_DRIFT')
        p.need(p.domain_code_hash() == self.packet['snapshot']['domainCodeHash'] and
            production.code_hash() == self.packet['snapshot']['plannerCodeHash'], 'DOMAIN_OR_PLANNER_CODE_DRIFT')
        live_blueprint = ROOT / 'config/design/04-configuration-blueprint.json'
        raw_live_blueprint = live_blueprint.read_bytes()
        p.need(live_blueprint.resolve() == live_blueprint and
            sha256(raw_live_blueprint) == self.packet['snapshot']['liveBlueprintSha256'], 'LIVE_BLUEPRINT_DRIFT')
        p.need(domain_process_pid() == self.packet['snapshot']['domainProcessPID'], 'DOMAIN_PROCESS_DRIFT')
        p.need(sha256(private_bytes(PACKET, max_bytes=32 * 1024 * 1024)) == self.packet_hash, 'PACKET_SOURCE_DRIFT')
        staged = production.read_staged_blueprint(self.blueprint_sha256)
        verify_predeclared_definition(json.loads(raw_live_blueprint), staged)

    def native(self, route, method, body):
        self.verify_sources(); plan = self.packet['plan']; before = self.packet['snapshot']
        allowed = method == 'POST' and route == MODULE_ROUTE and exact(body, plan['modulePayload'])
        if self.latest and self.latest['nativeCategory']:
            mid = self.latest['nativeCategory']['moduleID']; verify_category(self.latest['nativeCategory'], plan)
            payload = copy.deepcopy(plan['visitsPayload']); payload['fields'][-1]['options']['moduleID'] = mid
            allowed |= method == 'POST' and route == MODULE_ROUTE + before['nativeVisits']['moduleID'] and exact(body, payload)
            if len(self.latest['nativeVisits']['fields']) == len(before['nativeVisits']['fields']) + 1:
                ids = verify_schema(before['nativeVisits'], self.latest['nativeVisits'], self.latest['nativeCategory'], plan)
                for item in plan['roles'] + plan['contexts']:
                    allowed |= method == 'PUT' and route == '/system/roles/' + item['roleID'] and exact(body, resolved(item['payload'], ids))
                grants = resolved(plan['grantDeltas'], ids)
                for rid in {g['roleID'] for g in grants}:
                    for access in ('deny', 'allow'):
                        selected = [g for g in grants if g['roleID'] == rid and g['access'] == access]
                        allowed |= bool(selected) and method == 'PATCH' and route == '/compose/permissions/' + rid + '/rules' and exact(body, {'rules': selected})
        p.need(allowed, 'NATIVE_MUTATION_NOT_IN_PLAN')
        try: self.common.api(route, method, body)
        except Exception: raise p.PlanError('NATIVE_RESULT_UNKNOWN_REVIEW_JOURNAL') from None

    def index(self, sql, module_id):
        self.verify_sources()
        p.need(self.latest and self.latest['nativeCategory']['moduleID'] == module_id and index_spec(module_id)[0] == sql, 'SCHEMA_SQL_NOT_ALLOWED')
        try: self.common.query(sql)
        except Exception: raise p.PlanError('INDEX_RESULT_UNKNOWN_REVIEW_JOURNAL') from None

    def write_registry(self, before, after, service_uid):
        self.verify_sources()
        ids = verify_schema(self.packet['snapshot']['nativeVisits'], self.latest['nativeVisits'], self.latest['nativeCategory'], self.packet['plan'])
        p.need(service_uid == 999 and exact(before, self.packet['snapshot']['registry']) and
            exact(after, p.registry_after(before, self.packet['plan'], ids)), 'REGISTRY_TARGET_NOT_IN_PLAN')
        p.atomic_registry(self.file, before, after, service_uid=999)

    def verify_backup(self, backup, snapshot):
        self.verify_sources()
        p.need(set(backup) == {'reference','checksums'} and set(backup['checksums']) == {'database.dump','runtime-private.tar.gz'} and
            all(re.fullmatch('[a-f0-9]{64}', v) for v in backup['checksums'].values()), 'PINNED_BACKUP_HASHES_REQUIRED')
        reference = Path(backup['reference'])
        p.need(reference.parent == PRODUCTION_ROOT / '.runtime/backups' and reference.resolve() == reference and
            re.fullmatch(r'[0-9]{8}T[0-9]{6}Z', reference.name), 'PRODUCTION_BACKUP_PATH_REQUIRED')
        info = reference.stat()
        p.need(stat.S_ISDIR(info.st_mode) and info.st_uid == os.geteuid() and stat.S_IMODE(info.st_mode) == 0o700, 'PRIVATE_BACKUP_REQUIRED')
        fingerprints = {name: private_backup_hash(reference / name, digest) for name, digest in backup['checksums'].items()}
        try:
            backup_runtime_members(reference / 'runtime-private.tar.gz', self.common.config(), snapshot['registry'])
            result = subprocess.run([str(PG_RESTORE), '--list', str(reference / 'database.dump')], capture_output=True, text=True, timeout=120)
            p.need(result.returncode == 0 and re.search(r'^;\s+dbname:\s*' + re.escape(self.common.config()['database']) + r'\s*$', result.stdout, re.M), 'BACKUP_DATABASE_SCOPE_MISMATCH')
            p.need(fingerprints == {name: private_backup_hash(reference / name, digest) for name, digest in backup['checksums'].items()}, 'BACKUP_CHANGED_DURING_PROOF')
        except p.PlanError: raise
        except Exception: raise p.PlanError('BACKUP_VERIFICATION_FAILED') from None
        return dict(reference=str(reference), checksums=backup['checksums'], runtimeProof=True, databaseListVerified=True)

    # snapshot is defined below; bounded metadata only, with the ORIGINAL cohort.

    def snapshot(self, *, actor_pairs):
        self.verify_sources(); before_registry = self.registry
        domain_hash = p.domain_code_hash(); planner_hash = production.code_hash()
        modules = self.api(f'/compose/namespace/{production.CONTOUR.namespace}/module/?limit=200')
        roles = self.api('/system/roles/?limit=200')
        p.need(not modules.get('filter', {}).get('nextPage') and not roles.get('filter', {}).get('nextPage'), 'NATIVE_PAGE_INCOMPLETE')
        all_modules = sorted(modules['set'], key=lambda m: m['moduleID']); all_roles = sorted(roles['set'], key=lambda r: r['roleID'])
        by_handle = {m['handle']: m for m in all_modules}
        contexts = [r for r in all_roles if r.get('handle', '').startswith('epilaniya-scope-') and
                    production.CONTOUR.namespace in r.get('meta', {}).get('context', {}).get('expr', '')]
        pairs = sorted(tuple(pair) for pair in actor_pairs)
        expected = sorted((a['userID'], a['networkID']) for a in self.packet['snapshot']['actors'])
        p.need(pairs == expected and len(pairs) == len(set(pairs)), 'ORIGINAL_ACTOR_COHORT_REQUIRED')
        actors = self.actors(pairs)
        grants = self.sql("SELECT coalesce(json_agg(json_build_array(rel_role::text,resource,operation,access) ORDER BY rel_role,resource,operation),'[]') FROM rbac_rules")
        members = self.sql("SELECT coalesce(json_agg(json_build_array(rel_role::text,rel_resource) ORDER BY rel_role,rel_resource),'[]') FROM role_members")
        indexes = self.sql("SELECT coalesce(json_agg(json_build_object('name',c.relname,'table',t.relname,'schema',n.nspname,'unique',i.indisunique,'valid',i.indisvalid,'ready',i.indisready,'keys',i.indnkeyatts,'attributes',i.indnatts,'expressions',pg_get_expr(i.indexprs,i.indrelid),'predicate',pg_get_expr(i.indpred,i.indrelid)) ORDER BY n.nspname,c.relname),'[]') FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid JOIN pg_class t ON t.oid=i.indrelid JOIN pg_namespace n ON n.oid=t.relnamespace WHERE n.nspname='public'")
        category = by_handle.get('visit_categories')
        count = 0
        if category:
            verify_category(category, self.packet['plan'])
            count = self.sql(f"SELECT count(*) FROM compose_record WHERE rel_namespace={production.CONTOUR.namespace} AND rel_module={category['moduleID']}")
            p.need(type(count) is int and count == 0, 'CATEGORY_CATALOG_NOT_EMPTY')
        identity = {}
        for handle in ('employees', 'employee_branches'):
            mapped = self.registry['modules'][handle]
            p.need(re.fullmatch(r'[a-z_][a-z_0-9]*', mapped['table']) and p.valid_id(mapped['moduleID']), 'INVALID_STORAGE_TABLE')
            identity[handle] = self.sql(f'''SELECT coalesce(json_agg(json_build_array(id::text,revision,deleted_at,"values"->'network_id',"values"->'user_id',"values"->'employee_id',"values"->'branch_id',"values"->'status',"values"->'active',"values"->'valid_from',"values"->'valid_to') ORDER BY id),'[]') FROM "{mapped['table']}" WHERE rel_namespace={production.CONTOUR.namespace} AND rel_module={mapped['moduleID']}''')
        identity['users'] = self.sql("SELECT coalesce(json_agg(json_build_array(id::text,updated_at,deleted_at,suspended_at) ORDER BY id),'[]') FROM users")
        # Service ownership metadata only; neither argv, environment nor tokens.
        try:
            process = subprocess.run(['/usr/bin/systemctl','show','epilaniya-domain.service','--property=MainPID','--value'], capture_output=True, text=True, timeout=10)
            pid = process.stdout.strip(); p.need(process.returncode == 0 and re.fullmatch(r'[1-9][0-9]*', pid), 'DOMAIN_SERVICE_UID_REQUIRED')
            status = Path('/proc') / pid / 'status'
            uid = re.search(r'^Uid:\s+([0-9]+)\s+([0-9]+)', status.read_text(), re.M)
            p.need(uid and uid[1] == uid[2] == '999', 'DOMAIN_SERVICE_UID_REQUIRED')
        except Exception: raise p.PlanError('DOMAIN_SERVICE_UID_REQUIRED') from None
        self.check_contour()
        p.need(self.registry == before_registry and p.domain_code_hash() == domain_hash and production.code_hash() == planner_hash, 'SOURCE_CHANGED_DURING_SNAPSHOT')
        result = dict(root=str(PRODUCTION_ROOT), environment=dict(zip(('corteza_port','postgres_port','domain_port'), production.CONTOUR.ports)),
            registryPath=production.REGISTRY_PATH, registry=self.registry, registryMetadata=dict(production.REGISTRY_METADATA),
            generatedRegistryHash=p.sha(self.registry), registryDifferences=dict(topKeys=[], modules=[]),
            nativeVisits=by_handle['visits'], nativeCategory=category, nativeCatalogTemplate=by_handle['client_categories'],
            roles=[r for r in all_roles if r.get('labels', {}).get('epilaniya-namespace') == production.CONTOUR.namespace], contexts=contexts,
            actors=actors, allModules=all_modules, allRoles=all_roles, domainCodeHash=domain_hash, plannerCodeHash=planner_hash,
            actorContextEvidence=production.ACTOR_EVIDENCE, databaseIndexes=indexes, categoryRecordCount=count,
            liveBlueprintSha256=sha256((ROOT / 'config/design/04-configuration-blueprint.json').read_bytes()), domainProcessPID=pid,
            authenticatedRoleID=next(r['roleID'] for r in all_roles if r['handle'] == 'authenticated'),
            grants=grants, grantsHash=p.sha(grants), membershipsHash=p.sha(members), identityHash=p.sha(identity))

        self.verify_sources(); self.latest = result
        return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--plan-file', type=Path, required=True)
    parser.add_argument('--plan-sha256', required=True, help='Canonical plan.planHash emitted by the production planner')
    parser.add_argument('--blueprint-sha256', required=True)
    parser.add_argument('--source-manifest-sha256', required=True)
    parser.add_argument('--apply', action='store_true')
    parser.add_argument('--exclusive-config-writer-window', action='store_true')
    parser.add_argument('--journal', type=Path)
    parser.add_argument('--backup-reference')
    parser.add_argument('--backup-database-sha256')
    parser.add_argument('--backup-runtime-sha256')
    args = parser.parse_args()
    p.need(os.geteuid() == 0, 'ROOT_EXECUTOR_REQUIRED')
    p.need(ROOT == PRODUCTION_ROOT and args.plan_file == PACKET, 'FIXED_PRODUCTION_PATHS_REQUIRED')
    raw = private_bytes(PACKET, max_bytes=32 * 1024 * 1024); packet = json.loads(raw)
    blueprint = production.read_staged_blueprint(args.blueprint_sha256)
    before, plan = validate_packet(packet, blueprint, args.plan_sha256, args.blueprint_sha256)
    live = Live(packet, raw, args.blueprint_sha256, args.source_manifest_sha256)
    pairs = sorted((a['userID'], a['networkID']) for a in before['actors'])
    if not args.apply:
        p.need(not args.journal and not any((args.backup_reference, args.backup_database_sha256, args.backup_runtime_sha256)), 'PREVIEW_HAS_NO_MUTATION_INPUTS')
        p.verify_preflight(live.snapshot(actor_pairs=pairs), plan, args.plan_sha256, exclusive_writer=True)
        print(json.dumps(dict(preview=True, planHash=plan['planHash'], nativeWrites=0, businessWrites=0)))
        return
    p.need(args.exclusive_config_writer_window and args.journal and args.backup_reference and
        args.backup_database_sha256 and args.backup_runtime_sha256, 'APPLY_PROOFS_AND_EXCLUSIVE_WINDOW_REQUIRED')
    directory = validate_journal_path(args.journal)
    backup = dict(reference=args.backup_reference, checksums={'database.dump':args.backup_database_sha256,
        'runtime-private.tar.gz':args.backup_runtime_sha256})
    # This lock coordinates this executor only. The operator must also exclude
    # native/UI config and permission writers for the entire approved window.
    descriptor = os.open(LOCK, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    try:
        info = os.fstat(descriptor)
        p.need(stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid() and stat.S_IMODE(info.st_mode) == 0o600 and info.st_nlink == 1, 'PRIVATE_LOCK_REQUIRED')
        try: fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError: raise p.PlanError('CONFIG_EXECUTOR_ALREADY_RUNNING') from None
        live.verify_backup(backup, before)
        p.verify_preflight(live.snapshot(actor_pairs=pairs), plan, args.plan_sha256, exclusive_writer=True)
        result = execute(live, packet, blueprint, args.plan_sha256, args.blueprint_sha256, backup,
            Journal(directory), exclusive_writer_window=True)
        print(json.dumps(result))
    finally: os.close(descriptor)


if __name__ == '__main__':
    try: main()
    except Exception as error:
        # Never print native response bodies, credentials, private archive data,
        # or claim zero effects after an unknown result.
        print(json.dumps(dict(error=str(error) if isinstance(error, p.PlanError) else 'PRODUCTION_EXECUTOR_FAILED',
            retryAllowed=False, requiresIndependentReadback=True)))
        sys.exit(1)
