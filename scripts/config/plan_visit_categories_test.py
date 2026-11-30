#!/usr/bin/env python3
"""Read-only TEST provisioning plan. There is deliberately no apply command.

Native IDs in templates are placeholders, replaced only after independent native
readback in a future reviewed executor. No API mutation is available here.
"""
import argparse
import copy
import datetime
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'scripts/config'))
from generate import native_field

NAMESPACE = '513126353489821697'
PORTS = (18182, 18963, 18183)
MODULE = 'visit_categories'
MODULE_ID = '__VISIT_CATEGORIES_MODULE_ID__'
FIELD_ID = '__VISITS_CATEGORY_IDS_FIELD_ID__'
FIELD_KEYS = ('fieldID', 'name', 'kind', 'label', 'isRequired', 'isMulti', 'options', 'config', 'expressions', 'defaultValue')
ROLE_KEYS = ('name', 'handle', 'meta', 'labels', 'updatedAt')
EQUALITY = re.compile(r'format\("(id:)?%d", ([A-Za-z_.]+)\) == "(id:)?([1-9][0-9]*)"\Z')


class PlanError(ValueError):
    pass


def need(condition, code):
    if not condition:
        raise PlanError(code)


def sha(value):
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


def valid_id(value):
    return isinstance(value, str) and re.fullmatch(r'[1-9][0-9]*', value) and int(value) <= 18446744073709551615


def guard(environment, registry):
    need(tuple(environment.get(k) for k in ('corteza_port', 'postgres_port', 'domain_port')) == PORTS, 'TEST_CONTOUR_REQUIRED')
    need(registry.get('namespaceID') == NAMESPACE, 'TEST_NAMESPACE_REQUIRED')


def split_top(text, operator):
    output = []; depth = 0; quote = None; escaped = False; start = 0; pos = 0
    while pos < len(text):
        char = text[pos]
        if quote:
            if escaped: escaped = False
            elif char == '\\': escaped = True
            elif char == quote: quote = None
        elif char in ('"', "'"): quote = char
        elif char == '(': depth += 1
        elif char == ')':
            depth -= 1; need(depth >= 0, 'SCOPE_SYNTAX_UNRECOGNIZED')
        elif depth == 0 and text.startswith(operator, pos):
            output.append(text[start:pos]); pos += len(operator); start = pos; continue
        pos += 1
    need(depth == 0 and quote is None, 'SCOPE_SYNTAX_UNRECOGNIZED')
    output.append(text[start:]); return output


def unwrap(text):
    need(text.startswith('(') and text.endswith(')'), 'SCOPE_SYNTAX_UNRECOGNIZED')
    inside = text[1:-1]; split_top(inside, ' || '); return inside


def equality(text, variable):
    match = EQUALITY.fullmatch(text)
    need(match and match[2] == variable and bool(match[1]) == bool(match[3]) and valid_id(match[4]), 'SCOPE_COMPARISON_UNRECOGNIZED')
    return match[4]


def branch_gate(text):
    # Canonical direct-branch clauses have two grouping layers, unlike employee
    # clauses. Parse their entire grammar; do not scrape IDs out of arbitrary code.
    clauses = split_top(unwrap(unwrap(text)), ' || ')
    return [equality(clause, 'resource.values.branch_id') for clause in clauses]


def visit_scopes(role, visits_id):
    expression = role['meta']['context']['expr']; result = []
    if expression == 'false': return result
    for group in split_top(expression, ' || '):
        terms = split_top(unwrap(group), ' && ')
        need(len(terms) == 3, 'SCOPE_GROUP_UNRECOGNIZED')
        user = equality(terms[0], 'userID'); namespace = equality(terms[1], 'resource.namespaceID')
        need(namespace == NAMESPACE and role['handle'] == 'epilaniya-scope-' + user, 'SCOPE_IDENTITY_MISMATCH')
        module_text = unwrap(terms[2])
        if module_text == 'false': continue
        seen = set()
        for clause in split_top(module_text, ' || '):
            entry = split_top(unwrap(clause), ' && ')
            need(len(entry) == 2, 'SCOPE_MODULE_UNRECOGNIZED')
            mid = equality(entry[0], 'resource.moduleID'); need(mid not in seen, 'DUPLICATE_SCOPE_MODULE'); seen.add(mid)
            if mid != visits_id: continue
            conditions = split_top(unwrap(entry[1]), ' && ')
            network = equality(conditions[0], 'resource.values.network_id'); branches = None
            for condition in conditions[1:]:
                if 'resource.values.branch_id' in condition:
                    need(branches is None, 'DUPLICATE_BRANCH_SCOPE'); branches = branch_gate(condition)
                else:
                    for part in split_top(unwrap(condition), ' || '): equality(part, 'resource.values.employee_id')
            result.append(dict(userID=user, networkID=network, branchIDs=branches))
    return result


def exact(variable, value):
    need(valid_id(value) or value == MODULE_ID, 'INVALID_SCOPE_ID')
    return f'format("id:%d", {variable}) == "id:{value}"'


def category_clause(scope, actor, module_id=MODULE_ID):
    need(actor['userID'] == scope['userID'] and actor['networkID'] == scope['networkID'] and actor['canReadVisits'] is True, 'ACTOR_SCOPE_MISMATCH')
    broad = actor['allBranches'] or actor['superuser']
    need(type(actor['allBranches']) is bool and type(actor['superuser']) is bool, 'ACTOR_SCOPE_MISMATCH')
    if scope['branchIDs'] is None:
        need(broad, 'CURRENT_BRANCH_SCOPE_DRIFT'); branch = '!isEmpty(resource.values.branch_id)'
    else:
        need(not broad and sorted(scope['branchIDs']) == sorted(actor['branchIDs']), 'CURRENT_BRANCH_SCOPE_DRIFT')
        need(scope['branchIDs'] and len(set(scope['branchIDs'])) == len(scope['branchIDs']), 'INVALID_BRANCH_SCOPE')
        branch = '(' + ' || '.join(exact('resource.values.branch_id', bid) for bid in scope['branchIDs']) + ')'
    return '(' + ' && '.join([exact('userID', scope['userID']), exact('resource.namespaceID', NAMESPACE),
        exact('resource.moduleID', module_id), exact('resource.values.network_id', scope['networkID']), branch]) + ')'


def role_payload(role):
    need(role.get('updatedAt') and not role.get('archivedAt') and not role.get('deletedAt'), 'ROLE_CAS_REQUIRED')
    return {key: copy.deepcopy(role[key]) for key in ROLE_KEYS if key in role}


def field_payload(field):
    return {key: copy.deepcopy(field[key]) for key in FIELD_KEYS if key in field}


def normalized_field(field):
    result = field_payload(field); result.pop('fieldID', None)
    config = result.get('config', {})
    expected = {'dal': {'encodingStrategy': {'json': {'ident': 'values'}}}}
    native = dict(expected, privacy={'usageDisclosure': ''}, recordRevisions={'enabled': False})
    need(config in (expected, native), 'FIELD_CONFIG_DRIFT')
    result['config'] = expected
    need(result.get('expressions', {}) in ({}, {'validators': [], 'sanitizers': [], 'formatters': []}), 'FIELD_EXPRESSION_DRIFT')
    result['expressions'] = {'validators': [], 'sanitizers': [], 'formatters': []}
    if result.get('kind') == 'Select':
        for option in result.get('options', {}).get('options', []):
            if option.get('style') == {'backgroundColor': '', 'textColor': ''}: option.pop('style')
    return result


def template_config(template):
    config = copy.deepcopy(template['config']); dal = config['dal']
    expected = {'dal': {'connectionID': dal.get('connectionID'), 'constraints': None, 'ident': 'compose_record',
        'systemFieldEncoding': {key: None for key in ('id','moduleID','namespaceID','revision','meta','ownedBy','createdAt','createdBy','updatedAt','updatedBy','deletedAt','deletedBy')}},
        'privacy': {'usageDisclosure': ''}, 'discovery': {key: {'result': [{'lang': '', 'fields': []}]} for key in ('public','private','protected')},
        'recordRevisions': {'enabled': False, 'ident': ''}, 'recordDeDup': {}}
    need(valid_id(dal.get('connectionID')) and config == expected, 'CATALOG_STORAGE_TEMPLATE_REVIEW_REQUIRED')
    return config


def prepare(snapshot, blueprint):
    registry = snapshot['registry']; guard(snapshot['environment'], registry)
    need(snapshot['registryPath'] == '.runtime/registry.local.json', 'LOCAL_REGISTRY_REQUIRED')
    definitions = {m['handle']: m for m in blueprint['module_definitions']}
    definition = definitions[MODULE]; category_field = next(f for f in definitions['visits']['fields'] if f['name'] == 'category_ids')
    need(definition['write_mode'] == 'config' and definition['unique_keys'] == [['network_id','branch_id','code']], 'APPROVED_DEFINITION_REQUIRED')
    need(category_field['reference'] == MODULE and category_field['multi'] and category_field['read_only'] and not category_field['required'], 'APPROVED_VISIT_FIELD_REQUIRED')
    need(snapshot['categoryRecordCount']==0,'EMPTY_CATEGORY_CATALOG_REQUIRED')
    need(MODULE not in registry['modules'] and snapshot['nativeCategory'] is None, 'EXISTING_CATEGORY_REQUIRES_READBACK_PLAN')
    native = snapshot['nativeVisits']; mapped = registry['modules']['visits']
    need(native['moduleID'] == mapped['moduleID'] and native['namespaceID'] == NAMESPACE and native['handle'] == 'visits', 'VISITS_IDENTITY_DRIFT')
    need(not native.get('labels') and all(not field.get('labels') for field in native['fields']), 'EXISTING_SCHEMA_LABELS_REVIEW_REQUIRED')
    need([f['name'] for f in native['fields']] == [f['name'] for f in mapped['fields']] and all(str(f['fieldID']) == str(g['fieldID']) for f,g in zip(native['fields'], mapped['fields'])), 'REGISTRY_NATIVE_FIELDS_DRIFT')
    need(not any(f['name'] == 'category_ids' for f in native['fields']), 'EXISTING_VISIT_FIELD_REQUIRES_READBACK_PLAN')
    for actual, field in zip(native['fields'], mapped['fields']):
        need(normalized_field(actual) == normalized_field(native_field(field, registry)), 'REGISTRY_NATIVE_SCHEMA_DRIFT')
    target = copy.deepcopy(registry)
    target['modules'][MODULE] = dict(moduleID=MODULE_ID,table='compose_record',writeMode='config',fields=copy.deepcopy(definition['fields']),uniqueKeys=copy.deepcopy(definition['unique_keys']))
    new_module = dict(handle=MODULE,name=definition['label'],meta={},config=template_config(snapshot['nativeCatalogTemplate']),
        fields=[native_field(field,target) for field in definition['fields']])
    visits_payload = {key: copy.deepcopy(native[key]) for key in ('name','handle','meta','config','updatedAt') if key in native}
    visits_payload['fields'] = [field_payload(field) for field in native['fields']] + [native_field(category_field,target)]
    roles = []; conflicts = []; read_ids = []; edit_ids = []; managed = []
    for role in snapshot['roles']:
        labels = role.get('labels', {})
        if labels.get('epilaniya-namespace') != NAMESPACE: continue
        managed.append(role['roleID'])
        raw = labels.get('epilaniya-access')
        if raw is None: continue
        access = json.loads(raw) if isinstance(raw,str) else copy.deepcopy(raw)
        need(isinstance(access,dict) and all(isinstance(access.get(key),list) for key in ('readableModules','editableModules','operations')), 'ROLE_ACCESS_INVALID')
        read = 'visits' in access['readableModules']; edit = 'client_categories' in access['editableModules']
        if edit and not read: conflicts.append(role['roleID'])
        need(MODULE not in access['readableModules'] and MODULE not in access['editableModules'], 'PREEXISTING_CATEGORY_ACCESS_REVIEW_REQUIRED')
        if not read and not edit: continue
        if read: access['readableModules'].append(MODULE); read_ids.append(role['roleID'])
        if edit: access['editableModules'].append(MODULE); edit_ids.append(role['roleID'])
        payload=role_payload(role); payload['labels']['epilaniya-access']=json.dumps(access,ensure_ascii=False,separators=(',',':'))
        roles.append(dict(roleID=role['roleID'],before=role,payload=payload))
    need(not conflicts, 'EDIT_WITHOUT_VISITS_READ:' + ','.join(conflicts))
    contexts = []
    for role in snapshot['contexts']:
        found = visit_scopes(role,mapped['moduleID'])
        if not found: continue
        clauses=[]
        for scope in found:
            actors=[a for a in snapshot['actors'] if a['userID']==scope['userID'] and a['networkID']==scope['networkID']]
            need(len(actors)==1,'LIVE_ACTOR_CONTEXT_REQUIRED');clauses.append(category_clause(scope,actors[0]))
        payload=role_payload(role);original=role['meta']['context']['expr']
        payload['meta']['context']['expr']='('+original+') || '+' || '.join(clauses)
        contexts.append(dict(roleID=role['roleID'],before=role,payload=payload,categoryClauses=clauses))
    grants=[]; denied=sorted(set(managed+[snapshot['authenticatedRoleID']]))
    for rid in denied:
        for resource,operation in [(f'corteza::compose:module/{NAMESPACE}/{MODULE_ID}','record.create'),
            (f'corteza::compose:record/{NAMESPACE}/{MODULE_ID}/*','update'),(f'corteza::compose:record/{NAMESPACE}/{MODULE_ID}/*','delete'),
            (f'corteza::compose:module-field/{NAMESPACE}/{mapped["moduleID"]}/{FIELD_ID}','record.value.update')]:
            grants.append(dict(roleID=rid,resource=resource,operation=operation,access='deny'))
        for field in definition['fields']:
            grants.append(dict(roleID=rid,resource=f'corteza::compose:module-field/{NAMESPACE}/{MODULE_ID}/__CATEGORY_FIELD_{field["name"]}__',operation='record.value.update',access='deny'))
    for rid in read_ids:
        for operation in ('read','records.search'):
            grants.append(dict(roleID=rid,resource=f'corteza::compose:module/{NAMESPACE}/{MODULE_ID}',operation=operation,access='allow'))
    legacy_ids=sorted(set(mid for role in snapshot['contexts'] for mid in re.findall(r'format\("%d", resource\.moduleID\) == "([0-9]+)"',role['meta']['context']['expr'])))
    need(all(valid_id(mid) for mid in legacy_ids),'LEGACY_MODULE_ID_INVALID')
    read_proof=record_read_proof(snapshot,contexts)
    plan=dict(format='epilaniya.visit-categories.test-plan.v2',snapshotHash=sha(snapshot),blueprintHash=sha(blueprint),recordReadProof=read_proof,
        existingModuleIDs=sorted(m['moduleID'] for m in registry['modules'].values()),legacyModuleIDs=legacy_ids,
        executionOrder=['fresh-preflight-and-verified-backup','create-category-module','independent-native-ID-and-float-collision-guard','append-optional-visits-field','unique-index-schema-only','native-write-denies','atomic-local-registry','role-labels-and-context-CAS','module-read-search-allows','full-independent-readback'],
        schemaConcurrency=dict(exclusiveConfigWriterWindow=True,moduleUpdatedAtIsCAS=False,freshExactPrePostRead=True),
        modulePayload=new_module,visitsPayload=visits_payload,registryTemplate=target,visitRegistryField=category_field,
        roles=roles,contexts=contexts,grantDeltas=grants,
        uniqueIndex=dict(name='epi_uq_visit_categories_0',schema='public',table='compose_record',fields=['network_id','branch_id','code'],moduleID=MODULE_ID,deletedAtIsNull=True),
        requirements=['empty catalog: no record creation','verified backup before future execution','fresh role CAS and no foreign label/grant writes',
            'native readback before registry ID replacement','preserve registry uid/gid/mode and verify service-read','independent final schema/role/grant/cohort readback'])
    plan['planHash']=sha(plan)
    plan['summary']=dict(mode='read-only-plan',namespaceID=NAMESPACE,newModules=1,newVisitFields=1,readRoles=len(read_ids),editRoles=len(edit_ids),
        contextRoles=len(contexts),nativeGrantDeltas=len(grants),registryDifferences=snapshot['registryDifferences'],planHash=plan['planHash'],nativeWrites=0)
    return plan


def record_read_proof(snapshot, contexts):
    grants=snapshot['grants'];need(sha(grants)==snapshot['grantsHash'],'GRANTS_HASH_MISMATCH')
    keys=[tuple(row[:3]) for row in grants];need(len(keys)==len(set(keys)),'DUPLICATE_NATIVE_GRANT')
    resource=f'corteza::compose:record/{NAMESPACE}/*/*'
    need([snapshot['authenticatedRoleID'],resource,'read',0] in grants,'AUTHENTICATED_NAMESPACE_RECORD_DENY_REQUIRED')
    for item in contexts:
        need([item['roleID'],resource,'read',1] in grants,'CONTEXTUAL_RECORD_READ_ALLOW_REQUIRED')
        need(item['before']['meta']['context'].get('resourceTypes')==['corteza::compose:record'],'CONTEXT_RESOURCE_TYPE_REQUIRED')
    return dict(authenticatedNamespaceDeny=True,contextRoleIDs=sorted(item['roleID'] for item in contexts),resource=resource,newRecordReadGrants=0)


def domain_code_hash():
    domain = ROOT / 'modules/domain'
    return sha({p.relative_to(domain).as_posix(): hashlib.sha256(p.read_bytes()).hexdigest()
                for p in sorted(domain.rglob('*.mjs'))})


def verify_preflight(snapshot, plan, expected_hash, *, exclusive_writer=False):
    need(exclusive_writer is True, 'EXCLUSIVE_CONFIG_WRITER_WINDOW_REQUIRED')
    need(expected_hash == plan['planHash'] == sha({k:v for k,v in plan.items() if k not in ('planHash','summary')}), 'PLAN_HASH_MISMATCH')
    need(sha(snapshot) == plan['snapshotHash'], 'SNAPSHOT_DRIFT')


def verify_role(before, after, payload):
    expected=copy.deepcopy(before);expected.update(copy.deepcopy(payload));expected.pop('updatedAt',None)
    actual=copy.deepcopy(after);actual.pop('updatedAt',None)
    need(actual==expected,'ROLE_READBACK_MISMATCH')


def verify_native_module_id(plan, module_id):
    need(valid_id(module_id) and module_id not in plan['existingModuleIDs'],'CATEGORY_MODULE_ID_INVALID')
    # Old conditions are retained verbatim. Refuse a new ID that their legacy
    # numeric-string equality could mistake for an existing readable module.
    need(all(float(module_id)!=float(old) for old in plan['legacyModuleIDs']),'LEGACY_MODULE_ID_FLOAT_COLLISION')


def verify_category(native_category, plan):
    mid=native_category.get('moduleID');verify_native_module_id(plan,mid)
    need(not native_category.get('labels') and not native_category.get('issues') and not native_category.get('deletedAt'),'CATEGORY_METADATA_INVALID')
    need(native_category.get('namespaceID')==NAMESPACE and all(native_category.get(key)==plan['modulePayload'][key] for key in ('handle','name','meta','config')), 'CATEGORY_MODULE_READBACK_MISMATCH')
    expected=copy.deepcopy(plan['modulePayload']['fields']);actual=native_category['fields']
    need(len(actual)==len(expected) and len({f['fieldID'] for f in actual})==len(actual),'CATEGORY_FIELDS_READBACK_MISMATCH')
    for field,wanted in zip(actual,expected):
        need(valid_id(field.get('fieldID')) and field.get('moduleID')==mid and field.get('namespaceID')==NAMESPACE and not field.get('labels') and not field.get('deletedAt'), 'CATEGORY_FIELD_IDENTITY_MISMATCH')
        need(normalized_field(field)==normalized_field(wanted),'CATEGORY_FIELDS_READBACK_MISMATCH')
    return {f['name']:f['fieldID'] for f in actual}


def native_timestamp(value):
    match=re.fullmatch(r'(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})',value) if isinstance(value,str) else None
    need(match is not None,'NATIVE_FIELD_TIMESTAMP_INVALID')
    try:
        instant=datetime.datetime.fromisoformat(match[1]+match[3].replace('Z','+00:00'))
        delta=instant.astimezone(datetime.timezone.utc)-datetime.datetime(1970,1,1,tzinfo=datetime.timezone.utc)
        return (delta.days*86400+delta.seconds)*1000000000+int((match[2] or '').ljust(9,'0'))
    except ValueError:raise PlanError('NATIVE_FIELD_TIMESTAMP_INVALID') from None


def verify_prior_fields(prior, current):
    # Corteza 3835dfc compose/service/module.go:912 timestamps every existing
    # submitted field, even when the schema properties are unchanged.
    without_updated=lambda field:{key:value for key,value in field.items() if key!='updatedAt'}
    need([without_updated(field) for field in current]==[without_updated(field) for field in prior], 'EXISTING_VISITS_FIELDS_CHANGED')
    for before,after in zip(prior,current):
        previous=before.get('updatedAt');actual=after.get('updatedAt')
        if previous==actual:continue
        lower=previous or before.get('createdAt')
        need(native_timestamp(actual)>=native_timestamp(lower),'NATIVE_FIELD_TIMESTAMP_REGRESSED')


def verify_schema(before_visits, after_visits, native_category, plan):
    category_fields=verify_category(native_category,plan);mid=native_category['moduleID']
    need(not after_visits.get('issues'),'VISITS_SCHEMA_ISSUES')
    for key in ('moduleID','namespaceID','handle','name','meta','config','createdAt','deletedAt'):
        need(after_visits.get(key)==before_visits.get(key),'VISITS_METADATA_CHANGED')
    prior=before_visits['fields'];current=after_visits['fields'];need(len(current)==len(prior)+1,'VISITS_FIELD_COUNT_MISMATCH')
    verify_prior_fields(prior,current[:-1])
    added=current[-1];wanted=copy.deepcopy(plan['visitsPayload']['fields'][-1]);wanted['options']['moduleID']=mid
    need(valid_id(added.get('fieldID')) and added['fieldID'] not in {f['fieldID'] for f in prior} and added.get('moduleID')==before_visits['moduleID'] and added.get('namespaceID')==NAMESPACE and not added.get('labels') and not added.get('deletedAt'),'VISIT_FIELD_IDENTITY_MISMATCH')
    need(normalized_field(added)==normalized_field(wanted),'VISIT_FIELD_READBACK_MISMATCH')
    return dict(moduleID=mid,visitFieldID=added['fieldID'],categoryFields=category_fields)


def registry_after(before, plan, ids):
    target=copy.deepcopy(plan['registryTemplate']);target['modules'][MODULE]['moduleID']=ids['moduleID']
    for field in target['modules'][MODULE]['fields']:field['fieldID']=ids['categoryFields'][field['name']]
    field=copy.deepcopy(plan['visitRegistryField']);field['fieldID']=ids['visitFieldID'];target['modules']['visits']['fields'].append(field)
    unrelated=copy.deepcopy(target);unrelated['modules'].pop(MODULE);unrelated['modules']['visits']['fields'].pop()
    need(unrelated==before,'UNRELATED_REGISTRY_CHANGED');return target


def atomic_registry(file, before, after, *, service_uid):
    """Future executor utility, never invoked by this read-only command."""
    file=Path(file);need(file.absolute()==file.resolve() and file.is_file(),'REGISTRY_SYMLINK_FORBIDDEN')
    stat=file.stat();metadata=(stat.st_uid,stat.st_gid,stat.st_mode&0o777)
    need(stat.st_uid==service_uid and stat.st_mode&0o400,'SERVICE_REGISTRY_READ_REQUIRED')
    need(json.loads(file.read_text())==before,'REGISTRY_SNAPSHOT_DRIFT')
    fd,name=tempfile.mkstemp(prefix='.visit-categories-registry-',dir=file.parent)
    try:
        with os.fdopen(fd,'w') as stream:
            json.dump(after,stream,ensure_ascii=False,indent=2);stream.write('\n');stream.flush();os.fsync(stream.fileno())
            os.fchown(stream.fileno(),stat.st_uid,stat.st_gid);os.fchmod(stream.fileno(),stat.st_mode&0o777);os.fsync(stream.fileno())
        current=file.stat();need((current.st_uid,current.st_gid,current.st_mode&0o777)==metadata and json.loads(file.read_text())==before,'REGISTRY_SNAPSHOT_DRIFT')
        os.replace(name,file);directory=os.open(file.parent,os.O_RDONLY)
        try:os.fsync(directory)
        finally:os.close(directory)
        current=file.stat();need((current.st_uid,current.st_gid,current.st_mode&0o777)==metadata and json.loads(file.read_text())==after,'REGISTRY_READBACK_MISMATCH')
        with file.open('rb') as stream:need(bool(stream.read(1)),'SERVICE_REGISTRY_READ_REQUIRED')
    finally:
        if os.path.exists(name):os.unlink(name)


class Live:
    def __init__(self,node):
        import common
        self.common=common;self.environment=common.config();self.file=ROOT/'.runtime/registry.local.json';self.registry=json.loads(self.file.read_text());guard(self.environment,self.registry)
        need(self.file.resolve()==self.file and self.file.is_file(),'LOCAL_REGISTRY_REQUIRED')
        self.node=node
    def api(self,route):
        need(route.startswith(('/compose/namespace/'+NAMESPACE+'/', '/system/roles/')),'READ_ROUTE_FORBIDDEN')
        try:return self.common.api(route)
        except Exception:raise PlanError('NATIVE_READ_FAILED') from None
    def snapshot(self, *, actor_pairs=None):
        initial_code_hash=domain_code_hash()
        self.registry=json.loads(self.file.read_text());guard(self.common.config(),self.registry)
        self.environment=self.common.config()
        modules=self.api(f'/compose/namespace/{NAMESPACE}/module/?limit=200');roles=self.api('/system/roles/?limit=200')
        need(not modules.get('filter',{}).get('nextPage') and not roles.get('filter',{}).get('nextPage'),'NATIVE_PAGE_INCOMPLETE')
        by_handle={m['handle']:m for m in modules['set']};all_roles=roles['set']
        contexts=[r for r in all_roles if r.get('handle','').startswith('epilaniya-scope-') and NAMESPACE in r.get('meta',{}).get('context',{}).get('expr','')]
        if actor_pairs is None:
            scopes=[scope for role in contexts for scope in visit_scopes(role,self.registry['modules']['visits']['moduleID'])]
            pairs=sorted(set((s['userID'],s['networkID']) for s in scopes))
        else:
            pairs=sorted(set(tuple(pair) for pair in actor_pairs))
            need(all(len(pair)==2 and all(valid_id(value) for value in pair) for pair in pairs),'ACTOR_PAIRS_INVALID')
        script='''import {Database} from './modules/domain/store.mjs';
import {actorContext,readPolicy} from './modules/domain/access/auth.mjs';
import {settings,readRegistry} from './modules/domain/config.mjs';
import fs from 'node:fs';
const s=settings(),registry=readRegistry();
if(s.corteza!=='http://127.0.0.1:18182'||s.port!==18183||new URL(s.database).port!=='18963'||registry.namespaceID!=='513126353489821697')throw Error('TEST_CONTOUR');
const db=new Database();try{const rows=[];for(const [userID,networkID] of JSON.parse(fs.readFileSync(0,'utf8'))){rows.push(await db.transaction(async tx=>{await tx.query('SET TRANSACTION READ ONLY');const a=await actorContext(tx,userID,networkID);let canReadVisits=true;try{readPolicy(a,'visits');}catch{canReadVisits=false;}return{userID,networkID,allBranches:a.access.allBranches,superuser:a.superuser,branchIDs:[...a.branches].sort(),roleIDs:[...a.roleIds].sort(),canReadVisits};},{actorId:userID,networkId:networkID}));}process.stdout.write(JSON.stringify(rows));}finally{await db.close();}'''
        env=dict(os.environ,EPILANIYA_REGISTRY=str(self.file))
        result=subprocess.run([self.node,'--input-type=module','-e',script],cwd=ROOT,env=env,input=json.dumps(pairs),text=True,capture_output=True,timeout=90)
        need(result.returncode==0,'ACTOR_CONTEXT_READ_FAILED');actors=json.loads(result.stdout)
        native_roles=[r for r in all_roles if r.get('labels',{}).get('epilaniya-namespace')==NAMESPACE]
        authenticated=next(r['roleID'] for r in all_roles if r['handle']=='authenticated')
        def sql_json(sql):
            try:return json.loads(self.common.query(sql))
            except Exception:raise PlanError('METADATA_READ_FAILED') from None
        # Snapshot ALL prior grants, including authenticated and other namespaces
        # in this isolated TEST database. Only exact additive deltas are allowed.
        grants=sql_json("SELECT coalesce(json_agg(json_build_array(rel_role::text,resource,operation,access) ORDER BY rel_role,resource,operation),'[]') FROM rbac_rules")
        members=sql_json("SELECT coalesce(json_agg(json_build_array(rel_role::text,rel_resource) ORDER BY rel_role,rel_resource),'[]') FROM role_members")
        indexes=sql_json("SELECT coalesce(json_agg(json_build_object('name',c.relname,'table',t.relname,'schema',n.nspname,'unique',i.indisunique,'valid',i.indisvalid,'ready',i.indisready,'keys',i.indnkeyatts,'attributes',i.indnatts,'expressions',pg_get_expr(i.indexprs,i.indrelid),'predicate',pg_get_expr(i.indpred,i.indrelid)) ORDER BY n.nspname,c.relname),'[]') FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid JOIN pg_class t ON t.oid=i.indrelid JOIN pg_namespace n ON n.oid=t.relnamespace WHERE n.nspname='public'")
        category_id=by_handle.get(MODULE,{}).get('moduleID')
        need(category_id is None or valid_id(category_id),'CATEGORY_ID_INVALID')
        category_count=sql_json(f"SELECT count(*) FROM compose_record WHERE rel_namespace={NAMESPACE} AND rel_module={category_id}") if category_id else 0
        identity={}
        for handle in ('employees','employee_branches'):
            mapped=self.registry['modules'][handle];need(re.fullmatch(r'[a-z_]+',mapped['table']),'INVALID_STORAGE_TABLE')
            identity[handle]=sql_json(f'''SELECT coalesce(json_agg(json_build_array(id::text,revision,deleted_at,"values"->'network_id',"values"->'user_id',"values"->'employee_id',"values"->'branch_id',"values"->'status',"values"->'active',"values"->'valid_from',"values"->'valid_to') ORDER BY id),'[]') FROM "{mapped['table']}" WHERE rel_namespace={NAMESPACE} AND rel_module={mapped['moduleID']}''')
        identity['users']=sql_json("SELECT coalesce(json_agg(json_build_array(id::text,updated_at,deleted_at,suspended_at) ORDER BY id),'[]') FROM users")
        generated=json.loads((ROOT/'config/generated/registry.json').read_text())
        listener=subprocess.run(['/usr/sbin/lsof','-nP','-iTCP:18183','-sTCP:LISTEN','-Fpu'],capture_output=True,text=True,timeout=10)
        uids=sorted(set(int(x[1:]) for x in listener.stdout.splitlines() if x.startswith('u')))
        need(listener.returncode==0 and len(uids)==1,'DOMAIN_SERVICE_UID_REQUIRED');stat=self.file.stat()
        need(stat.st_uid==uids[0] and stat.st_mode&0o400,'SERVICE_REGISTRY_READ_REQUIRED')
        need(json.loads(self.file.read_text())==self.registry,'REGISTRY_SNAPSHOT_DRIFT')
        need(domain_code_hash()==initial_code_hash,'DOMAIN_CODE_CHANGED_DURING_SNAPSHOT')
        return dict(environment={key:self.environment[key] for key in ('corteza_port','postgres_port','domain_port')},registryPath='.runtime/registry.local.json',registry=self.registry,
            registryMetadata=dict(uid=stat.st_uid,gid=stat.st_gid,mode=stat.st_mode&0o777,serviceUid=uids[0]),generatedRegistryHash=sha(generated),
            registryDifferences=dict(topKeys=[k for k in sorted(set(generated)|set(self.registry)) if generated.get(k)!=self.registry.get(k)],modules=[k for k in sorted(set(generated['modules'])|set(self.registry['modules'])) if generated['modules'].get(k)!=self.registry['modules'].get(k)]),
            nativeVisits=by_handle['visits'],nativeCategory=by_handle.get(MODULE),nativeCatalogTemplate=by_handle['client_categories'],roles=native_roles,contexts=contexts,actors=actors,
            allModules=sorted(modules['set'],key=lambda m:m['moduleID']),allRoles=sorted(all_roles,key=lambda r:r['roleID']),
            domainCodeHash=initial_code_hash,actorContextEvidence='readonly-evaluation-of-pinned-worktree-source-not-running-process',
            databaseIndexes=indexes,categoryRecordCount=category_count,authenticatedRoleID=authenticated,grants=grants,grantsHash=sha(grants),membershipsHash=sha(members),identityHash=sha(identity))


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--inventory',type=Path,help='Offline metadata snapshot only')
    parser.add_argument('--plan-file',type=Path,help='Explicit private local output; no native writes')
    parser.add_argument('--node',default='/Users/alexlol/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node')
    args=parser.parse_args()
    snapshot=json.loads(args.inventory.read_text()) if args.inventory else Live(args.node).snapshot()
    plan=prepare(snapshot,json.loads((ROOT/'config/design/04-configuration-blueprint.json').read_text()))
    if args.plan_file:
        parent=args.plan_file.parent;stat=parent.stat()
        need(not args.plan_file.exists() and parent.resolve()==parent.absolute() and stat.st_uid==os.geteuid() and stat.st_mode&0o077==0,'PRIVATE_PLAN_PATH_REQUIRED')
        with os.fdopen(os.open(args.plan_file,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600),'w') as stream:
            json.dump(dict(snapshot=snapshot,plan=plan),stream,ensure_ascii=False,indent=2);stream.write('\n');stream.flush();os.fsync(stream.fileno())
    print(json.dumps(plan['summary'],ensure_ascii=False))


if __name__=='__main__':
    try:main()
    except (PlanError,KeyError,ValueError):
        # Failures contain only bounded diagnostic codes, never native payloads,
        # bearer tokens, role labels or subprocess stderr.
        error=sys.exc_info()[1]
        print(json.dumps({'error':str(error) if isinstance(error,PlanError) else 'INVALID_PLAN_INPUT'}));sys.exit(1)
