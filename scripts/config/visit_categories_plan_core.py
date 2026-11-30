"""Pure category planning with explicit contour; no I/O, globals mutation or apply.

The original TEST entrypoints stay byte-identical. Only their contour-independent
validators are reused; parity tests compare this builder with their exact plan.
"""
import copy
import json
import re
from dataclasses import dataclass

import plan_visit_categories_test as p


@dataclass(frozen=True)
class Contour:
    namespace: str
    ports: tuple
    registry_path: str
    plan_format: str


def visit_scopes(role, visits_id, contour):
    expression = role['meta']['context']['expr']; result = []
    if expression == 'false': return result
    for group in p.split_top(expression, ' || '):
        terms = p.split_top(p.unwrap(group), ' && ')
        p.need(len(terms) == 3, 'SCOPE_GROUP_UNRECOGNIZED')
        user = p.equality(terms[0], 'userID'); namespace = p.equality(terms[1], 'resource.namespaceID')
        p.need(namespace == contour.namespace and role['handle'] == 'epilaniya-scope-' + user, 'SCOPE_IDENTITY_MISMATCH')
        module_text = p.unwrap(terms[2])
        if module_text == 'false': continue
        seen = set()
        for clause in p.split_top(module_text, ' || '):
            entry = p.split_top(p.unwrap(clause), ' && ')
            p.need(len(entry) == 2, 'SCOPE_MODULE_UNRECOGNIZED')
            mid = p.equality(entry[0], 'resource.moduleID'); p.need(mid not in seen, 'DUPLICATE_SCOPE_MODULE'); seen.add(mid)
            if mid != visits_id: continue
            conditions = p.split_top(p.unwrap(entry[1]), ' && ')
            network = p.equality(conditions[0], 'resource.values.network_id'); branches = None
            for condition in conditions[1:]:
                if 'resource.values.branch_id' in condition:
                    p.need(branches is None, 'DUPLICATE_BRANCH_SCOPE'); branches = p.branch_gate(condition)
                else:
                    for part in p.split_top(p.unwrap(condition), ' || '): p.equality(part, 'resource.values.employee_id')
            result.append(dict(userID=user, networkID=network, branchIDs=branches))
    return result


def category_clause(scope, actor, contour):
    p.need(actor['userID'] == scope['userID'] and actor['networkID'] == scope['networkID'] and actor['canReadVisits'] is True, 'ACTOR_SCOPE_MISMATCH')
    broad = actor['allBranches'] or actor['superuser']
    p.need(type(actor['allBranches']) is bool and type(actor['superuser']) is bool, 'ACTOR_SCOPE_MISMATCH')
    if scope['branchIDs'] is None:
        p.need(broad, 'CURRENT_BRANCH_SCOPE_DRIFT'); branch = '!isEmpty(resource.values.branch_id)'
    else:
        p.need(not broad and sorted(scope['branchIDs']) == sorted(actor['branchIDs']), 'CURRENT_BRANCH_SCOPE_DRIFT')
        p.need(scope['branchIDs'] and len(set(scope['branchIDs'])) == len(scope['branchIDs']), 'INVALID_BRANCH_SCOPE')
        branch = '(' + ' || '.join(p.exact('resource.values.branch_id', bid) for bid in scope['branchIDs']) + ')'
    return '(' + ' && '.join([p.exact('userID', scope['userID']), p.exact('resource.namespaceID', contour.namespace),
        p.exact('resource.moduleID', p.MODULE_ID), p.exact('resource.values.network_id', scope['networkID']), branch]) + ')'


def record_read_proof(snapshot, contexts, contour):
    grants = snapshot['grants']; p.need(p.sha(grants) == snapshot['grantsHash'], 'GRANTS_HASH_MISMATCH')
    keys = [tuple(row[:3]) for row in grants]; p.need(len(keys) == len(set(keys)), 'DUPLICATE_NATIVE_GRANT')
    resource = f'corteza::compose:record/{contour.namespace}/*/*'
    p.need([snapshot['authenticatedRoleID'], resource, 'read', 0] in grants, 'AUTHENTICATED_NAMESPACE_RECORD_DENY_REQUIRED')
    for item in contexts:
        p.need([item['roleID'], resource, 'read', 1] in grants, 'CONTEXTUAL_RECORD_READ_ALLOW_REQUIRED')
        p.need(item['before']['meta']['context'].get('resourceTypes') == ['corteza::compose:record'], 'CONTEXT_RESOURCE_TYPE_REQUIRED')
    return dict(authenticatedNamespaceDeny=True, contextRoleIDs=sorted(item['roleID'] for item in contexts), resource=resource, newRecordReadGrants=0)


def catalog_template_config(template, registry, contour):
    config = template['config']
    if config.get('dal', {}).get('connectionID') != '0':
        return p.template_config(template)
    # Corteza 2024.9: modulesByConnection and GetConnectionByID resolve zero
    # to the default connection. This observed production representation does
    # not extend the frozen TEST planner's accepted template.
    production = Contour('515135005988225025', (18082, 18962, 18083),
        'config/generated/registry.json', 'epilaniya.visit-categories.production-plan.v1')
    p.need(contour == production and registry['modules']['client_categories']['table'] == 'compose_record',
        'CATALOG_STORAGE_TEMPLATE_REVIEW_REQUIRED')
    expected = {'dal': {'connectionID': '0', 'constraints': None, 'ident': 'compose_record',
        'systemFieldEncoding': {key: None for key in ('id','moduleID','namespaceID','revision','meta','ownedBy','createdAt','createdBy','updatedAt','updatedBy','deletedAt','deletedBy')}},
        'privacy': {'usageDisclosure': ''}, 'discovery': {key: {'result': [{'lang': '', 'fields': []}]} for key in ('public','private','protected')},
        'recordRevisions': {'enabled': False, 'ident': ''}, 'recordDeDup': {}}
    # Canonical JSON comparison also rejects a numeric 0 in place of false.
    p.need(p.sha(config) == p.sha(expected), 'CATALOG_STORAGE_TEMPLATE_REVIEW_REQUIRED')
    return copy.deepcopy(config)


def prepare(snapshot, blueprint, contour):
    registry = snapshot['registry']; namespace = contour.namespace
    p.need(tuple(snapshot['environment'].get(k) for k in ('corteza_port', 'postgres_port', 'domain_port')) == contour.ports, 'CONTOUR_REQUIRED')
    p.need(registry.get('namespaceID') == namespace and snapshot['registryPath'] == contour.registry_path, 'REGISTRY_CONTOUR_REQUIRED')
    definitions = {m['handle']: m for m in blueprint['module_definitions']}
    definition = definitions[p.MODULE]; category_field = next(f for f in definitions['visits']['fields'] if f['name'] == 'category_ids')
    p.need(definition['write_mode'] == 'config' and definition['unique_keys'] == [['network_id','branch_id','code']], 'APPROVED_DEFINITION_REQUIRED')
    p.need(category_field['reference'] == p.MODULE and category_field['multi'] and category_field['read_only'] and not category_field['required'], 'APPROVED_VISIT_FIELD_REQUIRED')
    p.need(snapshot['categoryRecordCount'] == 0, 'EMPTY_CATEGORY_CATALOG_REQUIRED')
    p.need(p.MODULE not in registry['modules'] and snapshot['nativeCategory'] is None, 'EXISTING_CATEGORY_REQUIRES_READBACK_PLAN')
    native = snapshot['nativeVisits']; mapped = registry['modules']['visits']
    p.need(native['moduleID'] == mapped['moduleID'] and native['namespaceID'] == namespace and native['handle'] == 'visits', 'VISITS_IDENTITY_DRIFT')
    p.need(not native.get('labels') and all(not field.get('labels') for field in native['fields']), 'EXISTING_SCHEMA_LABELS_REVIEW_REQUIRED')
    p.need([f['name'] for f in native['fields']] == [f['name'] for f in mapped['fields']] and all(str(f['fieldID']) == str(g['fieldID']) for f,g in zip(native['fields'], mapped['fields'])), 'REGISTRY_NATIVE_FIELDS_DRIFT')
    p.need(not any(f['name'] == 'category_ids' for f in native['fields']), 'EXISTING_VISIT_FIELD_REQUIRES_READBACK_PLAN')
    for actual, field in zip(native['fields'], mapped['fields']):
        p.need(p.normalized_field(actual) == p.normalized_field(p.native_field(field, registry)), 'REGISTRY_NATIVE_SCHEMA_DRIFT')
    target = copy.deepcopy(registry)
    target['modules'][p.MODULE] = dict(moduleID=p.MODULE_ID, table='compose_record', writeMode='config', fields=copy.deepcopy(definition['fields']), uniqueKeys=copy.deepcopy(definition['unique_keys']))
    new_module = dict(handle=p.MODULE, name=definition['label'], meta={}, config=catalog_template_config(snapshot['nativeCatalogTemplate'], registry, contour),
        fields=[p.native_field(field, target) for field in definition['fields']])
    visits_payload = {key: copy.deepcopy(native[key]) for key in ('name','handle','meta','config','updatedAt') if key in native}
    visits_payload['fields'] = [p.field_payload(field) for field in native['fields']] + [p.native_field(category_field, target)]
    roles = []; conflicts = []; read_ids = []; edit_ids = []; managed = []
    for role in snapshot['roles']:
        labels = role.get('labels', {})
        if labels.get('epilaniya-namespace') != namespace: continue
        managed.append(role['roleID']); raw = labels.get('epilaniya-access')
        if raw is None: continue
        access = json.loads(raw) if isinstance(raw, str) else copy.deepcopy(raw)
        p.need(isinstance(access, dict) and all(isinstance(access.get(key), list) for key in ('readableModules','editableModules','operations')), 'ROLE_ACCESS_INVALID')
        read = 'visits' in access['readableModules']; edit = 'client_categories' in access['editableModules']
        if edit and not read: conflicts.append(role['roleID'])
        p.need(p.MODULE not in access['readableModules'] and p.MODULE not in access['editableModules'], 'PREEXISTING_CATEGORY_ACCESS_REVIEW_REQUIRED')
        if not read and not edit: continue
        if read: access['readableModules'].append(p.MODULE); read_ids.append(role['roleID'])
        if edit: access['editableModules'].append(p.MODULE); edit_ids.append(role['roleID'])
        payload = p.role_payload(role); payload['labels']['epilaniya-access'] = json.dumps(access, ensure_ascii=False, separators=(',', ':'))
        roles.append(dict(roleID=role['roleID'], before=role, payload=payload))
    p.need(not conflicts, 'EDIT_WITHOUT_VISITS_READ:' + ','.join(conflicts))
    contexts = []
    for role in snapshot['contexts']:
        found = visit_scopes(role, mapped['moduleID'], contour)
        if not found: continue
        clauses = []
        for scope in found:
            actors = [a for a in snapshot['actors'] if a['userID'] == scope['userID'] and a['networkID'] == scope['networkID']]
            p.need(len(actors) == 1, 'LIVE_ACTOR_CONTEXT_REQUIRED'); clauses.append(category_clause(scope, actors[0], contour))
        payload = p.role_payload(role); original = role['meta']['context']['expr']
        payload['meta']['context']['expr'] = '(' + original + ') || ' + ' || '.join(clauses)
        contexts.append(dict(roleID=role['roleID'], before=role, payload=payload, categoryClauses=clauses))
    grants = []; denied = sorted(set(managed + [snapshot['authenticatedRoleID']]))
    for rid in denied:
        for resource, operation in [(f'corteza::compose:module/{namespace}/{p.MODULE_ID}', 'record.create'),
            (f'corteza::compose:record/{namespace}/{p.MODULE_ID}/*', 'update'), (f'corteza::compose:record/{namespace}/{p.MODULE_ID}/*', 'delete'),
            (f'corteza::compose:module-field/{namespace}/{mapped["moduleID"]}/{p.FIELD_ID}', 'record.value.update')]:
            grants.append(dict(roleID=rid, resource=resource, operation=operation, access='deny'))
        for field in definition['fields']:
            grants.append(dict(roleID=rid, resource=f'corteza::compose:module-field/{namespace}/{p.MODULE_ID}/__CATEGORY_FIELD_{field["name"]}__', operation='record.value.update', access='deny'))
    for rid in read_ids:
        for operation in ('read','records.search'):
            grants.append(dict(roleID=rid, resource=f'corteza::compose:module/{namespace}/{p.MODULE_ID}', operation=operation, access='allow'))
    legacy_ids = sorted(set(mid for role in snapshot['contexts'] for mid in re.findall(r'format\("%d", resource\.moduleID\) == "([0-9]+)"', role['meta']['context']['expr'])))
    p.need(all(p.valid_id(mid) for mid in legacy_ids), 'LEGACY_MODULE_ID_INVALID')
    plan = dict(format=contour.plan_format, snapshotHash=p.sha(snapshot), blueprintHash=p.sha(blueprint), recordReadProof=record_read_proof(snapshot, contexts, contour),
        existingModuleIDs=sorted(m['moduleID'] for m in registry['modules'].values()), legacyModuleIDs=legacy_ids,
        executionOrder=['fresh-preflight-and-verified-backup','create-category-module','independent-native-ID-and-float-collision-guard','append-optional-visits-field','unique-index-schema-only','native-write-denies','atomic-local-registry','role-labels-and-context-CAS','module-read-search-allows','full-independent-readback'],
        schemaConcurrency=dict(exclusiveConfigWriterWindow=True, moduleUpdatedAtIsCAS=False, freshExactPrePostRead=True),
        modulePayload=new_module, visitsPayload=visits_payload, registryTemplate=target, visitRegistryField=category_field,
        roles=roles, contexts=contexts, grantDeltas=grants,
        uniqueIndex=dict(name='epi_uq_visit_categories_0', schema='public', table='compose_record', fields=['network_id','branch_id','code'], moduleID=p.MODULE_ID, deletedAtIsNull=True),
        requirements=['empty catalog: no record creation','verified backup before future execution','fresh role CAS and no foreign label/grant writes',
            'native readback before registry ID replacement','preserve registry uid/gid/mode and verify service-read','independent final schema/role/grant/cohort readback'])
    plan['planHash'] = p.sha(plan)
    plan['summary'] = dict(mode='read-only-plan', namespaceID=namespace, newModules=1, newVisitFields=1, readRoles=len(read_ids), editRoles=len(edit_ids),
        contextRoles=len(contexts), nativeGrantDeltas=len(grants), registryDifferences=snapshot['registryDifferences'], planHash=plan['planHash'], nativeWrites=0)
    return plan
