"""Production-only schema provisioning state machine; no transports on import.

All effect methods are supplied by the fixed-contour adapter. No TEST executor
entry point, recovery path, or mutable contour globals are used.
"""
import copy

import plan_visit_categories_test as p
import plan_visit_categories_production as production
from visit_categories_plan_core import record_read_proof
from apply_visit_categories_test import Journal, resolved, index_spec, expected_grants

NAMESPACE = '515135005988225025'
MODULE_ROUTE = '/compose/namespace/' + NAMESPACE + '/module/'
FIELDS = ('network_id', 'branch_id', 'code', 'name', 'color', 'active')
INDEX_NAME = 'epi_uq_visit_categories_0'


def exact(left, right):
    # JSON equality must distinguish False from 0 (Python's == does not).
    return p.sha(left) == p.sha(right)


def verify_predeclared_definition(live_blueprint, staged_blueprint):
    def matches(document):
        p.need(isinstance(document, dict) and isinstance(document.get('module_definitions'), list), 'LIVE_BLUEPRINT_MODULES_REQUIRED')
        return [module for module in document['module_definitions'] if isinstance(module, dict) and module.get('handle') == 'visit_categories']
    live, staged = matches(live_blueprint), matches(staged_blueprint)
    p.need(len(live) == len(staged) == 1 and exact(live[0], staged[0]), 'CATEGORY_PREDECLARE_REQUIRED')


def validate_packet(packet, blueprint, plan_hash, blueprint_sha256):
    p.need(set(packet) == {'snapshot', 'plan', 'blueprintSource'}, 'PACKET_KEYS_INVALID')
    before, plan = packet['snapshot'], packet['plan']
    p.need(packet['blueprintSource'] == dict(path='/srv/epilaniya/.runtime/releases/20260928-visit-categories/blueprint.json',
        sha256=blueprint_sha256), 'BLUEPRINT_SOURCE_MISMATCH')
    p.need(exact(production.prepare(before, blueprint), plan), 'PLAN_RECOMPUTE_MISMATCH')
    p.verify_preflight(before, plan, plan_hash, exclusive_writer=True)
    p.need(tuple(f['name'] for f in plan['modulePayload']['fields']) == FIELDS, 'CATEGORY_FIELDS_INVALID')
    p.need(plan['uniqueIndex'] == dict(name=INDEX_NAME, schema='public', table='compose_record',
        fields=['network_id', 'branch_id', 'code'], moduleID=p.MODULE_ID, deletedAtIsNull=True), 'INDEX_DEFINITION_DRIFT')
    role_ids = [item['roleID'] for item in plan['roles'] + plan['contexts']]
    p.need(len(set(role_ids)) == len(role_ids), 'OVERLAPPING_ROLE_UPDATES_REQUIRE_REVIEW')
    return before, plan


def verify_category(category, plan):
    mid = category.get('moduleID'); p.verify_native_module_id(plan, mid)
    p.need(int(mid) <= 9223372036854775807, 'INDEX_MODULE_ID_INVALID')
    p.need(not category.get('labels') and not category.get('issues') and not category.get('deletedAt'), 'CATEGORY_METADATA_INVALID')
    p.need(category.get('namespaceID') == NAMESPACE and all(exact(category.get(k), plan['modulePayload'][k])
        for k in ('handle', 'name', 'meta', 'config')), 'CATEGORY_MODULE_READBACK_MISMATCH')
    actual, expected = category['fields'], plan['modulePayload']['fields']
    p.need(len(actual) == len(expected) == 6 and len({f['fieldID'] for f in actual}) == 6, 'CATEGORY_FIELDS_READBACK_MISMATCH')
    for field, wanted in zip(actual, expected):
        p.need(p.valid_id(field.get('fieldID')) and field.get('moduleID') == mid and
            field.get('namespaceID') == NAMESPACE and not field.get('labels') and not field.get('deletedAt'), 'CATEGORY_FIELD_IDENTITY_MISMATCH')
        p.need(exact(p.normalized_field(field), p.normalized_field(wanted)), 'CATEGORY_FIELDS_READBACK_MISMATCH')
    return {f['name']: f['fieldID'] for f in actual}


def monotonic_update(before, after):
    if before.get('updatedAt') == after.get('updatedAt'): return
    p.need(p.native_timestamp(after.get('updatedAt')) >= p.native_timestamp(before.get('updatedAt') or before.get('createdAt')),
        'NATIVE_TIMESTAMP_REGRESSED')


def verify_schema(before, after, category, plan):
    fields = verify_category(category, plan); mid = category['moduleID']
    p.need(not after.get('issues'), 'VISITS_SCHEMA_ISSUES')
    immutable = lambda m: {k: v for k, v in m.items() if k not in ('fields', 'updatedAt')}
    p.need(exact(immutable(before), immutable(after)), 'VISITS_METADATA_CHANGED')
    monotonic_update(before, after)
    prior, current = before['fields'], after['fields']
    p.need(len(current) == len(prior) + 1, 'VISITS_FIELD_COUNT_MISMATCH')
    # Native 3835dfc timestamps all submitted old fields; no other drift allowed.
    p.verify_prior_fields(prior, current[:-1])
    strip_time = lambda fs: [{k: v for k, v in f.items() if k != 'updatedAt'} for f in fs]
    p.need(exact(strip_time(prior), strip_time(current[:-1])), 'EXISTING_VISITS_FIELDS_CHANGED')
    added = current[-1]; wanted = copy.deepcopy(plan['visitsPayload']['fields'][-1]); wanted['options']['moduleID'] = mid
    p.need(p.valid_id(added.get('fieldID')) and added['fieldID'] not in {f['fieldID'] for f in prior} | set(fields.values()) and
        added.get('moduleID') == before['moduleID'] and added.get('namespaceID') == NAMESPACE and
        not added.get('labels') and not added.get('deletedAt'), 'VISIT_FIELD_IDENTITY_MISMATCH')
    p.need(exact(p.normalized_field(added), p.normalized_field(wanted)), 'VISIT_FIELD_READBACK_MISMATCH')
    return dict(moduleID=mid, visitFieldID=added['fieldID'], categoryFields=fields)


def verify_role(before, after, payload):
    p.verify_role(before, after, payload)
    expected = copy.deepcopy(before); expected.update(payload)
    strip = lambda r: {k: v for k, v in r.items() if k != 'updatedAt'}
    p.need(exact(strip(expected), strip(after)), 'ROLE_READBACK_MISMATCH')
    monotonic_update(before, after)


def verify_state(before, after, plan, *, category=None, schema=False, index=None, registry=None, roles=None, grants=(), frozen_visits=None):
    for key in ('root', 'environment', 'registryPath', 'registryMetadata', 'registryDifferences', 'domainCodeHash',
                'plannerCodeHash', 'liveBlueprintSha256', 'domainProcessPID', 'actorContextEvidence', 'membershipsHash', 'identityHash', 'actors', 'authenticatedRoleID', 'categoryRecordCount'):
        p.need(exact(after[key], before[key]), 'UNRELATED_STATE_DRIFT:' + key)
    current_registry = before['registry'] if registry is None else registry
    p.need(exact(after['registry'], current_registry) and after['generatedRegistryHash'] == p.sha(current_registry), 'REGISTRY_SNAPSHOT_DRIFT')
    original = {m['moduleID']: m for m in before['allModules']}; modules = {m['moduleID']: m for m in after['allModules']}
    p.need(set(modules) == set(original) | ({category['moduleID']} if category else set()) and
        len(modules) == len(after['allModules']) and len({m['handle'] for m in after['allModules']}) == len(modules), 'MODULE_SET_DRIFT')
    for mid, module in original.items():
        if schema and mid == before['nativeVisits']['moduleID']:
            verify_schema(module, modules[mid], category, plan)
            if frozen_visits is not None: p.need(exact(modules[mid], frozen_visits), 'FROZEN_VISITS_SCHEMA_DRIFT')
        else: p.need(exact(modules[mid], module), 'UNRELATED_SCHEMA_DRIFT')
    if category:
        verify_category(modules[category['moduleID']], plan)
        p.need(exact(modules[category['moduleID']], category), 'CATEGORY_SCHEMA_DRIFT')
    by_handle = {m['handle']: m for m in after['allModules']}
    p.need(exact(after['nativeVisits'], by_handle.get('visits')) and exact(after['nativeCategory'], by_handle.get('visit_categories')) and
        exact(after['nativeCatalogTemplate'], by_handle.get('client_categories')), 'MODULE_SNAPSHOT_MISMATCH')
    old_roles = {r['roleID']: r for r in before['allRoles']}; actual_roles = {r['roleID']: r for r in after['allRoles']}
    p.need(set(old_roles) == set(actual_roles) and len(actual_roles) == len(after['allRoles']), 'ROLE_SET_DRIFT')
    for rid, role in old_roles.items():
        p.need(exact(actual_roles[rid], (roles or {}).get(rid, role)), 'UNRELATED_ROLE_DRIFT')
    p.need(exact(after['roles'], [r for r in after['allRoles'] if r.get('labels', {}).get('epilaniya-namespace') == NAMESPACE]) and
        exact(after['contexts'], [r for r in after['allRoles'] if r.get('handle', '').startswith('epilaniya-scope-') and
            NAMESPACE in r.get('meta', {}).get('context', {}).get('expr', '')]), 'ROLE_SNAPSHOT_MISMATCH')
    p.need(after['grantsHash'] == p.sha(after['grants']) and exact(sorted(after['grants'], key=lambda r: tuple(r[:3])),
        expected_grants(before['grants'], grants)), 'GRANT_READBACK_MISMATCH')
    p.need(exact(sorted(after['databaseIndexes'], key=p.sha), sorted(before['databaseIndexes'] + ([index] if index else []), key=p.sha)), 'INDEX_READBACK_MISMATCH')


def execute(live, packet, blueprint, plan_hash, blueprint_sha256, backup, journal, *, exclusive_writer_window=False):
    p.need(exclusive_writer_window is True, 'EXCLUSIVE_CONFIG_WRITER_WINDOW_REQUIRED')
    before, plan = validate_packet(packet, blueprint, plan_hash, blueprint_sha256)
    live.verify_sources()
    proof = live.verify_backup(backup, before)
    pairs = sorted((a['userID'], a['networkID']) for a in before['actors'])
    def fresh():
        live.verify_sources()
        result = live.snapshot(actor_pairs=pairs)
        live.verify_sources()
        return result
    p.verify_preflight(fresh(), plan, plan_hash, exclusive_writer=True)
    journal.write('before.json', before); journal.write('plan.json', plan); journal.write('backup.json', proof)
    state = dict(category=None, schema=False, index=None, registry=None, roles={}, grants=[], frozen_visits=None)
    def current():
        snapshot = fresh(); verify_state(before, snapshot, plan, **state); return snapshot
    def effect(name, request, send, readback):
        current()
        def guarded_send():
            # Also check after the durable attempt and immediately before effect.
            current(); live.verify_sources(); return send()
        return journal.mutation(name, request, guarded_send, readback)
    def read_category():
        now = fresh(); category = now['nativeCategory']; p.need(category is not None, 'CATEGORY_MODULE_MISSING')
        verify_category(category, plan)
        verify_state(before, now, plan, **dict(state, category=category))
        state['category'] = category
        return category
    category = effect('01-module', dict(method='POST', route=MODULE_ROUTE, body=plan['modulePayload']),
        lambda: live.native(MODULE_ROUTE, 'POST', plan['modulePayload']), read_category)
    visits_id = before['nativeVisits']['moduleID']; payload = copy.deepcopy(plan['visitsPayload'])
    payload['fields'][-1]['options']['moduleID'] = category['moduleID']
    def read_schema():
        now = fresh(); ids = verify_schema(before['nativeVisits'], now['nativeVisits'], category, plan)
        verify_state(before, now, plan, **dict(state, schema=True, frozen_visits=now['nativeVisits']))
        state.update(schema=True, frozen_visits=now['nativeVisits'])
        return ids
    ids = effect('02-visits-field', dict(method='POST', route=MODULE_ROUTE + visits_id, body=payload),
        lambda: live.native(MODULE_ROUTE + visits_id, 'POST', payload), read_schema)
    sql, index = index_spec(ids['moduleID'])
    def read_index():
        verify_state(before, fresh(), plan, **dict(state, index=index)); state['index'] = index; return index
    effect('03-index', dict(kind='schema-only-sql', sql=sql), lambda: live.index(sql, ids['moduleID']), read_index)
    grants = resolved(plan['grantDeltas'], ids)
    def apply_grants(access, prefix):
        for rid in sorted({g['roleID'] for g in grants if g['access'] == access}):
            selected = [g for g in grants if g['roleID'] == rid and g['access'] == access]
            route = '/compose/permissions/' + rid + '/rules'; body = {'rules': selected}
            def read_grants():
                now = fresh(); additions = state['grants'] + selected
                verify_state(before, now, plan, **dict(state, grants=additions)); state['grants'] = additions
                return dict(grantsHash=now['grantsHash'], addedRules=len(selected))
            effect(prefix + '-acl-' + rid, dict(method='PATCH', route=route, body=body),
                lambda: live.native(route, 'PATCH', body), read_grants)
    apply_grants('deny', '04')
    target = p.registry_after(before['registry'], plan, ids)
    def read_registry():
        verify_state(before, fresh(), plan, **dict(state, registry=target)); state['registry'] = target
        return dict(registryHash=p.sha(target), metadata=before['registryMetadata'])
    effect('05-registry', dict(kind='atomic-registry', beforeHash=p.sha(before['registry']), after=target),
        lambda: live.write_registry(before['registry'], target, 999), read_registry)
    for item in plan['roles'] + plan['contexts']:
        rid = item['roleID']; route = '/system/roles/' + rid; payload = resolved(item['payload'], ids)
        def read_role():
            now = fresh(); actual = next(r for r in now['allRoles'] if r['roleID'] == rid)
            verify_role(item['before'], actual, payload)
            changed = dict(state['roles'], **{rid: actual})
            verify_state(before, now, plan, **dict(state, roles=changed)); state['roles'] = changed
            return actual
        effect('06-role-' + rid, dict(method='PUT', route=route, body=payload),
            lambda: live.native(route, 'PUT', payload), read_role)
    apply_grants('allow', '07')
    final = current()
    p.need(verify_schema(before['nativeVisits'], final['nativeVisits'], category, plan) == ids, 'FINAL_ID_DRIFT')
    record_read_proof(final, plan['contexts'], production.CONTOUR)
    live.verify_backup(backup, before); live.verify_sources()
    journal.write('after.json', final)
    result = dict(verified=True, planHash=plan_hash, nativeModuleID=ids['moduleID'], visitFieldID=ids['visitFieldID'],
        updatedRoles=len(state['roles']), addedGrants=len(state['grants']), businessWrites=0,
        runningDomainAcceptance=False, requiresRestartAndFunctionalProof=True)
    journal.write('complete.json', result)
    return result
