#!/usr/bin/env python3
"""Metadata-only production category plan from a private staged blueprint and its
reviewed SHA-256. Live design is not changed; no apply or arbitrary path/contour flags.
"""
import argparse
import hashlib
import json
import os
import re
import stat
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'scripts/config'))
import plan_visit_categories_test as p
from visit_categories_plan_core import Contour, prepare as prepare_core, visit_scopes

PRODUCTION_ROOT = Path('/srv/epilaniya')
REGISTRY_PATH = 'config/generated/registry.json'
CONTOUR = Contour('515135005988225025', (18082, 18962, 18083), REGISTRY_PATH,
                  'epilaniya.visit-categories.production-plan.v1')
REGISTRY_METADATA = dict(uid=999, gid=986, mode=0o600, serviceUid=999)
ACTOR_EVIDENCE = 'readonly-production-source-actorContext-and-existing-visits-readPolicy'
NODE = PRODUCTION_ROOT / '.runtime/node/bin/node'
STAGED_BLUEPRINT = ROOT / '.runtime/releases/20260928-visit-categories/blueprint.json'
LIVE_BLUEPRINT = ROOT / 'config/design/04-configuration-blueprint.json'
MAX_BLUEPRINT_BYTES = 4 * 1024 * 1024
PLANNER_FILES = ('scripts/config/plan_visit_categories_production.py',
                 'scripts/config/visit_categories_plan_core.py',
                 'scripts/config/plan_visit_categories_test.py', 'scripts/config/generate.py')


def code_hash():
    return p.sha({name: hashlib.sha256((ROOT / name).read_bytes()).hexdigest() for name in PLANNER_FILES})


def guard_snapshot(snapshot):
    p.need(snapshot.get('root') == str(PRODUCTION_ROOT) and
           snapshot.get('environment') == dict(corteza_port=18082, postgres_port=18962, domain_port=18083) and
           snapshot.get('registryPath') == REGISTRY_PATH and
           snapshot.get('registry', {}).get('namespaceID') == CONTOUR.namespace,
           'PRODUCTION_CONTOUR_REQUIRED')
    p.need(snapshot.get('registryMetadata') == REGISTRY_METADATA, 'PRODUCTION_REGISTRY_METADATA_REQUIRED')
    p.need(snapshot.get('generatedRegistryHash') == p.sha(snapshot['registry']) and
           snapshot.get('registryDifferences') == dict(topKeys=[], modules=[]), 'CANONICAL_REGISTRY_REQUIRED')
    p.need(snapshot.get('actorContextEvidence') == ACTOR_EVIDENCE and
           re.fullmatch('[a-f0-9]{64}', snapshot.get('domainCodeHash', '')) and
           snapshot.get('plannerCodeHash') == code_hash() and
           re.fullmatch('[a-f0-9]{64}', snapshot.get('liveBlueprintSha256', '')) and
           re.fullmatch('[1-9][0-9]*', snapshot.get('domainProcessPID', '')), 'PINNED_SOURCE_EVIDENCE_REQUIRED')
    p.need(not any(index.get('name') == 'epi_uq_visit_categories_0' for index in snapshot['databaseIndexes']),
           'PREEXISTING_INDEX_REVIEW_REQUIRED')
    for key in ('membershipsHash', 'identityHash', 'grantsHash'):
        p.need(re.fullmatch('[a-f0-9]{64}', snapshot.get(key, '')), 'METADATA_HASH_REQUIRED')
    modules = snapshot['allModules']; roles = snapshot['allRoles']
    p.need(len({m['moduleID'] for m in modules}) == len(modules) and
           len({m['handle'] for m in modules}) == len(modules), 'MODULE_SET_INVALID')
    p.need(len({r['roleID'] for r in roles}) == len(roles), 'ROLE_SET_INVALID')
    by_handle = {m['handle']: m for m in modules}
    p.need(snapshot['nativeVisits'] == by_handle.get('visits') and
           snapshot['nativeCategory'] == by_handle.get('visit_categories') and
           snapshot['nativeCatalogTemplate'] == by_handle.get('client_categories'), 'MODULE_SNAPSHOT_MISMATCH')
    expected_roles = [r for r in roles if r.get('labels', {}).get('epilaniya-namespace') == CONTOUR.namespace]
    expected_contexts = [r for r in roles if r.get('handle', '').startswith('epilaniya-scope-') and
                         CONTOUR.namespace in r.get('meta', {}).get('context', {}).get('expr', '')]
    p.need(snapshot['roles'] == expected_roles and snapshot['contexts'] == expected_contexts, 'ROLE_SNAPSHOT_MISMATCH')
    scopes = [scope for role in expected_contexts for scope in visit_scopes(role, snapshot['nativeVisits']['moduleID'], CONTOUR)]
    pairs = sorted(set((s['userID'], s['networkID']) for s in scopes))
    actual = [(a['userID'], a['networkID']) for a in snapshot['actors']]
    p.need(len(actual) == len(set(actual)) and sorted(actual) == pairs, 'ACTOR_COHORT_MISMATCH')


def prepare(snapshot, blueprint):
    guard_snapshot(snapshot)
    return prepare_core(snapshot, blueprint, CONTOUR)


ACTOR_SCRIPT = '''import {Database} from './modules/domain/store.mjs';
import {actorContext,readPolicy} from './modules/domain/access/auth.mjs';
import {ROOT,settings,readRegistry} from './modules/domain/config.mjs';
import fs from 'node:fs';
const s=settings(),registry=readRegistry(),url=new URL(s.database);
if(ROOT!=='/srv/epilaniya'||s.corteza!=='http://127.0.0.1:18082'||s.port!==18083||url.hostname!=='127.0.0.1'||url.port!=='18962'||registry.namespaceID!=='515135005988225025'||JSON.stringify(registry)!==JSON.stringify(JSON.parse(fs.readFileSync('config/generated/registry.json','utf8'))))throw Error('PRODUCTION_CONTOUR');
const db=new Database();try{const rows=[];
for(const [userID,networkID] of JSON.parse(fs.readFileSync(0,'utf8'))){
rows.push(await db.transaction(async tx=>{await tx.query('SET TRANSACTION READ ONLY');
const a=await actorContext(tx,userID,networkID);let canReadVisits=true;try{readPolicy(a,'visits');}catch{canReadVisits=false;}
return{userID,networkID,allBranches:a.access.allBranches,superuser:a.superuser,branchIDs:[...a.branches].sort(),roleIDs:[...a.roleIds].sort(),canReadVisits};
},{actorId:userID,networkId:networkID}));}
process.stdout.write(JSON.stringify(rows));}finally{await db.close();}'''


class Live:
    def __init__(self):
        import common
        self.common = common
        p.need(ROOT == PRODUCTION_ROOT, 'PRODUCTION_ROOT_REQUIRED')
        self.file = ROOT / REGISTRY_PATH
        self.check_contour()

    def check_contour(self):
        environment = self.common.config()
        p.need(environment.get('project_root') == str(PRODUCTION_ROOT) and
               tuple(environment.get(k) for k in ('corteza_port','postgres_port','domain_port')) == CONTOUR.ports,
               'PRODUCTION_CONTOUR_REQUIRED')
        p.need(self.file.is_file() and not self.file.is_symlink() and self.file.resolve() == self.file, 'CANONICAL_REGISTRY_REQUIRED')
        stat = self.file.stat(); p.need((stat.st_uid, stat.st_gid, stat.st_mode & 0o777) == (999, 986, 0o600), 'PRODUCTION_REGISTRY_METADATA_REQUIRED')
        self.registry = json.loads(self.file.read_text())
        p.need(self.registry['namespaceID'] == CONTOUR.namespace, 'PRODUCTION_NAMESPACE_REQUIRED')

    def api(self, route):
        p.need(route in (f'/compose/namespace/{CONTOUR.namespace}/module/?limit=200', '/system/roles/?limit=200'), 'READ_ROUTE_FORBIDDEN')
        try: return self.common.api(route, method='GET')
        except Exception: raise p.PlanError('NATIVE_METADATA_READ_FAILED') from None

    def sql(self, query):
        p.need(query.startswith('SELECT ') and ';' not in query, 'READ_QUERY_REQUIRED')
        try: return json.loads(self.common.query('BEGIN READ ONLY; ' + query + '; COMMIT;'))
        except Exception: raise p.PlanError('METADATA_READ_FAILED') from None

    def actors(self, pairs):
        p.need(all(len(pair) == 2 and all(p.valid_id(x) for x in pair) for pair in pairs), 'ACTOR_PAIRS_INVALID')
        try:
            result = subprocess.run([str(NODE), '--input-type=module', '-e', ACTOR_SCRIPT], cwd=ROOT,
                env=dict(os.environ, EPILANIYA_REGISTRY=str(self.file)), input=json.dumps(pairs),
                capture_output=True, text=True, timeout=90)
            p.need(result.returncode == 0, 'ACTOR_CONTEXT_READ_FAILED')
            return json.loads(result.stdout)
        except Exception: raise p.PlanError('ACTOR_CONTEXT_READ_FAILED') from None

    def snapshot(self):
        self.check_contour(); before_registry = self.registry
        domain_hash = p.domain_code_hash(); planner_hash = code_hash()
        live_blueprint_hash = hashlib.sha256(LIVE_BLUEPRINT.read_bytes()).hexdigest()
        modules = self.api(f'/compose/namespace/{CONTOUR.namespace}/module/?limit=200')
        roles = self.api('/system/roles/?limit=200')
        p.need(not modules.get('filter', {}).get('nextPage') and not roles.get('filter', {}).get('nextPage'), 'NATIVE_PAGE_INCOMPLETE')
        all_modules = sorted(modules['set'], key=lambda m: m['moduleID']); all_roles = sorted(roles['set'], key=lambda r: r['roleID'])
        by_handle = {m['handle']: m for m in all_modules}
        contexts = [r for r in all_roles if r.get('handle', '').startswith('epilaniya-scope-') and
                    CONTOUR.namespace in r.get('meta', {}).get('context', {}).get('expr', '')]
        scopes = [scope for role in contexts for scope in visit_scopes(role, self.registry['modules']['visits']['moduleID'], CONTOUR)]
        pairs = sorted(set((s['userID'], s['networkID']) for s in scopes)); actors = self.actors(pairs)
        grants = self.sql("SELECT coalesce(json_agg(json_build_array(rel_role::text,resource,operation,access) ORDER BY rel_role,resource,operation),'[]') FROM rbac_rules")
        members = self.sql("SELECT coalesce(json_agg(json_build_array(rel_role::text,rel_resource) ORDER BY rel_role,rel_resource),'[]') FROM role_members")
        indexes = self.sql("SELECT coalesce(json_agg(json_build_object('name',c.relname,'table',t.relname,'schema',n.nspname,'unique',i.indisunique,'valid',i.indisvalid,'ready',i.indisready,'keys',i.indnkeyatts,'attributes',i.indnatts,'expressions',pg_get_expr(i.indexprs,i.indrelid),'predicate',pg_get_expr(i.indpred,i.indrelid)) ORDER BY n.nspname,c.relname),'[]') FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid JOIN pg_class t ON t.oid=i.indrelid JOIN pg_namespace n ON n.oid=t.relnamespace WHERE n.nspname='public'")
        p.need('visit_categories' not in by_handle, 'EXISTING_CATEGORY_REQUIRES_READBACK_PLAN')
        identity = {}
        for handle in ('employees', 'employee_branches'):
            mapped = self.registry['modules'][handle]
            p.need(re.fullmatch(r'[a-z_][a-z_0-9]*', mapped['table']) and p.valid_id(mapped['moduleID']), 'INVALID_STORAGE_TABLE')
            identity[handle] = self.sql(f'''SELECT coalesce(json_agg(json_build_array(id::text,revision,deleted_at,"values"->'network_id',"values"->'user_id',"values"->'employee_id',"values"->'branch_id',"values"->'status',"values"->'active',"values"->'valid_from',"values"->'valid_to') ORDER BY id),'[]') FROM "{mapped['table']}" WHERE rel_namespace={CONTOUR.namespace} AND rel_module={mapped['moduleID']}''')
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
        p.need(self.registry == before_registry and p.domain_code_hash() == domain_hash and code_hash() == planner_hash and
               hashlib.sha256(LIVE_BLUEPRINT.read_bytes()).hexdigest() == live_blueprint_hash, 'SOURCE_CHANGED_DURING_SNAPSHOT')
        return dict(root=str(PRODUCTION_ROOT), environment=dict(zip(('corteza_port','postgres_port','domain_port'), CONTOUR.ports)),
            registryPath=REGISTRY_PATH, registry=self.registry, registryMetadata=dict(REGISTRY_METADATA),
            generatedRegistryHash=p.sha(self.registry), registryDifferences=dict(topKeys=[], modules=[]),
            nativeVisits=by_handle['visits'], nativeCategory=None, nativeCatalogTemplate=by_handle['client_categories'],
            roles=[r for r in all_roles if r.get('labels', {}).get('epilaniya-namespace') == CONTOUR.namespace], contexts=contexts,
            actors=actors, allModules=all_modules, allRoles=all_roles, domainCodeHash=domain_hash, plannerCodeHash=planner_hash,
            liveBlueprintSha256=live_blueprint_hash, domainProcessPID=pid,
            actorContextEvidence=ACTOR_EVIDENCE, databaseIndexes=indexes, categoryRecordCount=0,
            authenticatedRoleID=next(r['roleID'] for r in all_roles if r['handle'] == 'authenticated'),
            grants=grants, grantsHash=p.sha(grants), membershipsHash=p.sha(members), identityHash=p.sha(identity))


def private_output(file, packet):
    file = Path(file); parent = file.parent; stat = parent.stat()
    p.need(file.absolute() == file.resolve() and not file.exists() and
           parent.absolute() == parent.resolve() and stat.st_uid == os.geteuid() and stat.st_mode & 0o077 == 0,
           'PRIVATE_PLAN_PATH_REQUIRED')
    descriptor = os.open(file, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(descriptor, 'w') as stream:
        json.dump(packet, stream, ensure_ascii=False, indent=2); stream.write('\n'); stream.flush(); os.fsync(stream.fileno())


def read_staged_blueprint(expected_sha256):
    p.need(isinstance(expected_sha256, str) and re.fullmatch('[a-f0-9]{64}', expected_sha256), 'BLUEPRINT_SHA256_REQUIRED')
    file = STAGED_BLUEPRINT
    try:
        parent = file.parent.stat()
        p.need(file.resolve() == file and not file.is_symlink() and
               stat.S_ISDIR(parent.st_mode) and parent.st_uid == os.geteuid() and
               stat.S_IMODE(parent.st_mode) == 0o700, 'PRIVATE_BLUEPRINT_SOURCE_REQUIRED')
        descriptor = os.open(file, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(descriptor, 'rb') as stream:
            before = os.fstat(stream.fileno())
            p.need(stat.S_ISREG(before.st_mode) and before.st_uid == os.geteuid() and
                   stat.S_IMODE(before.st_mode) == 0o600 and before.st_nlink == 1, 'PRIVATE_BLUEPRINT_SOURCE_REQUIRED')
            p.need(0 < before.st_size <= MAX_BLUEPRINT_BYTES, 'BLUEPRINT_SIZE_INVALID')
            raw = stream.read(MAX_BLUEPRINT_BYTES + 1)
            after = os.fstat(stream.fileno())
            fields = ('st_dev', 'st_ino', 'st_size', 'st_mtime_ns', 'st_ctime_ns', 'st_uid', 'st_gid', 'st_mode', 'st_nlink')
            p.need(all(getattr(before, key) == getattr(after, key) for key in fields) and
                   len(raw) == before.st_size, 'BLUEPRINT_CHANGED_DURING_READ')
    except FileNotFoundError:
        raise p.PlanError('STAGED_BLUEPRINT_MISSING') from None
    except OSError:
        raise p.PlanError('PRIVATE_BLUEPRINT_SOURCE_REQUIRED') from None
    p.need(hashlib.sha256(raw).hexdigest() == expected_sha256, 'BLUEPRINT_SHA256_MISMATCH')
    try:
        blueprint = json.loads(raw)
    except (ValueError, UnicodeError):
        raise p.PlanError('INVALID_REVIEWED_BLUEPRINT') from None
    p.need(isinstance(blueprint, dict), 'INVALID_REVIEWED_BLUEPRINT')
    return blueprint


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--inventory', type=Path, help='Existing metadata-only snapshot for offline planning')
    parser.add_argument('--plan-file', type=Path, help='New private metadata packet; no native writes')
    parser.add_argument('--blueprint-sha256', required=True, help='Reviewed SHA-256 of the fixed private .runtime/releases/20260928-visit-categories/blueprint.json')
    args = parser.parse_args()
    blueprint = read_staged_blueprint(args.blueprint_sha256)
    snapshot = json.loads(args.inventory.read_text()) if args.inventory else Live().snapshot()
    plan = prepare(snapshot, blueprint)
    if args.plan_file: private_output(args.plan_file, dict(snapshot=snapshot, plan=plan,
        blueprintSource=dict(path=str(STAGED_BLUEPRINT), sha256=args.blueprint_sha256)))
    print(json.dumps(plan['summary'], ensure_ascii=False))


if __name__ == '__main__':
    try: main()
    except Exception as error:
        print(json.dumps(dict(error=str(error) if isinstance(error, p.PlanError) else 'INVALID_PRODUCTION_PLAN_INPUT', nativeWrites=0)))
        sys.exit(1)
