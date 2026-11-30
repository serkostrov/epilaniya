#!/usr/bin/env python3
"""Same-host, pinned amoCRM existing-client cohort; default inspect is read-only.

Explicit preview writes owned CSV/packet attachments and native WF27 receipts.
Apply requires a completed preview and an explicitly reviewed backup reference
plus both hashes. Unknown upload stops; unknown command resumes its exact saved
envelope only after independent receipt and record readback. No direct DB writes.
"""
from __future__ import annotations

import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import sys
import urllib.error
import urllib.request
from uuid import uuid4

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from scripts.migration.yclients import run_yclients_products as common
from scripts.migration.yclients.run_yclients_client_reconcile import LiveAdapter, verify_backup

ROOT = common.ROOT
NETWORK = '515236727552475137'
BRANCH = '8000000000000001341'
TENANT = 'epilaniya:amocrm:main'
VERSION = 'amocrm-existing-contact-owner-v1'
SOURCE_SHA = '8214cf736277d4a857f380d76cac39e0ed447d0e1496b79a2b6f1ca16f5165f5'
PLAN_HASH = 'fdcf8c0611b0395032d5e551155a360eb38b77d74d0612518aa35a899be9dc82'
SOURCE_PATH = Path('/srv/epilaniya/.runtime/amocrm-live-20260926/source.csv')
PLAN_PATH = Path('/srv/epilaniya/.runtime/amo-existing-clients-710247/plan.json')
EXPECTED_ROWS = 1301
BATCH_SIZE = 100
FORMAT = 'epilaniya.amocrm-existing-clients-runner.v1'
CODE_HASHES = {
    'modules/domain/amocrm-existing-contact-owner.mjs': 'd7619470817fa942e174cdf48975daf8afee0a6c90d1b4292377cd4de4424f5c',
    'modules/domain/operations.mjs': 'c278d2d401e04ad28e5d5d0362e11f303b303d7d9f790626660ad7e2872e1080',
    'scripts/migration/verify_amocrm_existing_contact_source.py': '56aca64c49be0f2355286d8c9168bd5addc9752c1d9aa105cab8081fc635abec',
}

# Stable proof keys are independent of the local source layout.
DOMAIN_SOURCE_PATHS = {
    'modules/domain/amocrm-existing-contact-owner.mjs': 'modules/domain/crm/amocrm-existing-contact-owner.mjs',
    'modules/domain/operations.mjs': 'modules/domain/operations/operations.mjs',
}
DATA_FIELDS = ('client_id', 'branch_id', 'stage_id', 'source_id', 'origin', 'source_system',
               'source_tenant', 'source_record_id', 'source_pipeline', 'source_stage',
               'source_channel_raw', 'source_company_yclients_id', 'source_created_at_local',
               'source_updated_at_local', 'source_file_sha256', 'source_csv_record_ordinal', 'source_row_sha256')
FIELDS = {
    'networks': ('code', 'active'),
    'branches': ('network_id', 'code', 'active', 'timezone'),
    'clients': ('network_id', 'active', 'merged_into_id'),
    'lifecycle_states': ('network_id', 'entity_kind', 'name', 'active'),
    'channels': ('network_id', 'code', 'active'),
    'leads': ('network_id', *DATA_FIELDS),
    'external_ids': ('network_id', 'source_system', 'source_tenant', 'entity_kind', 'external_id',
                     'target_module', 'target_record_id', 'import_run_id'),
    'import_runs': ('network_id', 'source_system', 'source_files', 'source_checksums_json', 'mapping_version',
                    'mode', 'state', 'counts_json', 'issues_json', 'backup_reference', 'approved_by'),
}
ID = re.compile(r'[1-9][0-9]{0,18}')
SHA = re.compile(r'[a-f0-9]{64}')
digest = common.digest
save = common.save_state


def require(condition, code):
    if not condition:
        raise ValueError(code)


def value(row, field):
    entries = row.get('values', {}).get(field) or []
    return entries[0] if entries else None


def active(value_):
    return value_ is True or value_ in ('1', 'true')


def json_value(row, field):
    result = value(row, field)
    return json.loads(result) if isinstance(result, str) else result


def valid_id(ident):
    return isinstance(ident, str) and bool(ID.fullmatch(ident)) and int(ident) <= 9223372036854775807


def bytes_json(data):
    return json.dumps(data, ensure_ascii=False, sort_keys=True, separators=(',', ':'), allow_nan=False).encode()


def private_read(path):
    common._private_path(path)
    require(path.is_file() and path.stat().st_size <= 32 * 1024 * 1024, 'PRIVATE_FILE_INVALID')
    return path.read_bytes()


def release_proof():
    for filename, expected in CODE_HASHES.items():
        code_path = ROOT / DOMAIN_SOURCE_PATHS.get(filename, filename)
        if not code_path.exists():
            code_path = ROOT / filename
        require(hashlib.sha256(code_path.read_bytes()).hexdigest() == expected, 'REVIEWED_CODE_CHANGED')


def load_bundle(plan_path=PLAN_PATH, source_path=SOURCE_PATH):
    """Reparse pinned bytes locally; contacts live only in the verifier's memory."""
    release_proof()
    raw_plan = private_read(plan_path)
    plan = json.loads(raw_plan)
    require(plan.get('planHash') == PLAN_HASH and digest({k:v for k,v in plan.items() if k != 'planHash'}) == PLAN_HASH,
            'PLAN_HASH_CHANGED')
    require(plan.get('format') == 'epilaniya.amocrm-existing-clients-plan.v1' and plan.get('networkId') == NETWORK
            and plan.get('branchId') == BRANCH and plan.get('sourceTenant') == TENANT
            and plan.get('sourceFileSha256') == SOURCE_SHA and plan.get('summary', {}).get('candidateRows') == EXPECTED_ROWS,
            'PLAN_CONTEXT_INVALID')
    candidates = plan.get('candidates', [])
    require(len(candidates) == EXPECTED_ROWS, 'COHORT_COUNT_INVALID')
    records = [item['record'] for item in candidates]
    seen = set()
    for item, record in zip(candidates, records):
        data = record.get('data', {})
        require(set(record) == {'module', 'externalId', 'data'} and record['module'] == 'leads'
                and valid_id(record['externalId']) and record['externalId'] not in seen
                and set(data) == set(DATA_FIELDS) and all(isinstance(v, str) for v in data.values())
                and all(valid_id(data[k]) for k in ('client_id', 'stage_id', 'source_id'))
                and data['client_id'] == item.get('identityProof', {}).get('clientId'), 'PLAN_ROW_INVALID')
        seen.add(record['externalId'])
    records.sort(key=lambda record:int(record['externalId']))
    source = private_read(source_path)
    require(hashlib.sha256(source).hexdigest() == SOURCE_SHA, 'SOURCE_HASH_CHANGED')
    # The parser uses the exact source path. Check it again after parsing to bind
    # packets and uploaded bytes despite an accidental concurrent file rewrite.
    sys.path.insert(0, str(ROOT / 'scripts/migration'))
    from scripts.migration.audit_amocrm_leads import read_csv
    from scripts.migration.verify_amocrm_existing_contact_source import verify_rows
    header, rows, source_sha = read_csv(source_path)
    for start in range(0, len(records), BATCH_SIZE):
        verify_rows(header, rows, source_sha, {'sourceFileSha256': SOURCE_SHA, 'networkId': NETWORK,
                    'mappingVersion': VERSION, 'sourceSystem': 'amocrm', 'sourceTenant': TENANT,
                    'records': records[start:start+BATCH_SIZE]})
    require(private_read(source_path) == source and private_read(plan_path) == raw_plan, 'SOURCE_CHANGED_DURING_READ')
    return {'planHash': PLAN_HASH, 'records': records, 'sourceBytes': source,
            'cohortHash': digest(records), 'planPath': str(plan_path), 'sourcePath': str(source_path)}


class AmoAdapter(LiveAdapter):
    def __init__(self):
        require(ROOT.resolve() == Path('/srv/epilaniya'), 'SOURCE_HOST_REQUIRED')
        super().__init__()
        require(self.configuration['domain_port'] == 18083 and self.configuration['corteza_port'] == 18082
                and self.configuration['postgres_port'] == 18962, 'RUNTIME_TARGET_CHANGED')

    def command(self, code, key, body):
        require(code == 'WF-27', 'COMMAND_CODE_INVALID')
        # The journal sorts keys. Canonical wire bytes make a replay identical
        # before and after its JSON reload, as well as preserving requestHash.
        data = bytes_json({'operationKey':key, 'request':body})
        request = urllib.request.Request(
            f"http://127.0.0.1:{self.configuration['domain_port']}/v1/actions/WF-27",
            data=data, method='POST', headers={'Authorization':'Bearer '+self.token,
                'Content-Type':'application/json', 'Accept':'application/json'})
        try:
            response = urllib.request.urlopen(request, timeout=130)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            return json.load(response)

    def snapshot(self, records, extra_run_ids=()):
        """One SQL statement, selected metadata only. Never contacts or visits."""
        from scripts.config.common import query, read_json
        registry = read_json(ROOT / 'config/generated/registry.json')
        namespace = str(registry['namespaceID'])
        require(valid_id(namespace) and all(valid_id(x) for x in extra_run_ids), 'QUERY_SCOPE_INVALID')
        source_ids = [r['externalId'] for r in records]
        client_ids = sorted({r['data']['client_id'] for r in records})
        require(len(source_ids) == EXPECTED_ROWS and all(valid_id(x) for x in source_ids+client_ids), 'QUERY_COHORT_INVALID')
        quoted = lambda ids: ','.join("'" + x + "'" for x in ids) or "''"
        def scope(handle):
            module = registry['modules'][handle]
            require(re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', module['table']) and valid_id(str(module['moduleID'])), 'REGISTRY_INVALID')
            return '"' + module['table'] + '"', f"rel_namespace={namespace} AND rel_module={module['moduleID']} AND deleted_at IS NULL"
        in_network = f"\"values\"->'network_id'->>0='{NETWORK}'"
        amo = f"{in_network} AND \"values\"->'source_system'->>0='amocrm' AND \"values\"->'source_tenant'->>0='{TENANT}'"
        table, where = scope('external_ids')
        selected = f"{amo} AND \"values\"->'entity_kind'->>0='leads' AND \"values\"->'external_id'->>0 IN ({quoted(source_ids)})"
        cte = f'WITH selected_maps AS (SELECT id,"values" FROM {table} WHERE {where} AND {selected}) '
        projections = []
        for handle, fields in FIELDS.items():
            table, where = scope(handle)
            if handle == 'networks': where += f' AND id={NETWORK}'
            elif handle == 'branches': where += f' AND id={BRANCH}'
            elif handle == 'clients': where += f' AND id::text IN ({quoted(client_ids)})'
            elif handle == 'leads':
                where += f" AND (({amo} AND \"values\"->'source_record_id'->>0 IN ({quoted(source_ids)})) OR id::text IN (SELECT \"values\"->'target_record_id'->>0 FROM selected_maps))"
            elif handle == 'external_ids': where += ' AND id IN (SELECT id FROM selected_maps)'
            elif handle == 'import_runs':
                where += f" AND (id::text IN (SELECT \"values\"->'import_run_id'->>0 FROM selected_maps) OR id::text IN ({quoted(extra_run_ids)}))"
            else:
                ids = sorted({r['data']['stage_id' if handle == 'lifecycle_states' else 'source_id'] for r in records})
                where += f' AND id::text IN ({quoted(ids)})'
            projection = 'jsonb_build_object(' + ','.join(f"'{f}',\"values\"->'{f}'" for f in fields) + ')'
            projections.append(f"'{handle}',(SELECT coalesce(json_agg(json_build_object('id',id::text,'revision',revision,'values',{projection}) ORDER BY id),'[]'::json) FROM {table} WHERE {where})")
        # Fingerprint existing clients/contacts and unrelated amo leads/mappings;
        # only id+revision are projected, never contact values or other payload.
        unchanged = []
        for handle in ('clients', 'client_contacts', 'leads', 'external_ids'):
            table, where = scope(handle)
            where += ' AND ' + (in_network if handle in ('clients', 'client_contacts') else amo)
            if handle == 'leads': where += f" AND coalesce(\"values\"->'source_record_id'->>0,'') NOT IN ({quoted(source_ids)})"
            if handle == 'external_ids': where += ' AND id NOT IN (SELECT id FROM selected_maps)'
            unchanged.append(f"'{handle}',(SELECT md5(coalesce(string_agg(id::text||':'||revision::text,',' ORDER BY id),'')) FROM {table} WHERE {where})")
        projections.append("'unrelated',json_build_object(" + ','.join(unchanged) + ')')
        result = json.loads(query(cte + 'SELECT json_build_object(' + ','.join(projections) + ')'))
        result['registryScope'] = {'namespaceId':namespace, 'modules':{
            handle:{key:registry['modules'][handle][key] for key in ('moduleID','table')}
            for handle in (*FIELDS, 'client_contacts')}}
        return result


def indexed(rows):
    require(isinstance(rows, list) and all(valid_id(r.get('id')) and type(r.get('revision')) is int and r['revision'] > 0 for r in rows), 'READBACK_ROW_INVALID')
    result = {r['id']:r for r in rows}
    require(len(result) == len(rows), 'READBACK_DUPLICATE_ID')
    return result


def inspect_snapshot(snapshot, records):
    tables = {handle:indexed(snapshot[handle]) for handle in FIELDS}
    network = tables['networks'].get(NETWORK, {})
    require(len(tables['networks']) == 1 and value(network, 'code') == 'EPILANIYA_MIGRATION_20260925'
            and active(value(network, 'active')), 'NETWORK_SCOPE_CHANGED')
    branch = tables['branches'].get(BRANCH, {})
    require(len(tables['branches']) == 1 and value(branch, 'code') == 'YC-710247' and active(value(branch, 'active'))
            and value(branch, 'timezone') == 'Europe/Volgograd', 'BRANCH_SCOPE_CHANGED')
    for handle, rows in tables.items():
        if handle != 'networks': require(all(value(r, 'network_id') == NETWORK for r in rows.values()), 'READBACK_FOREIGN_NETWORK')
    selected = {r['externalId']:r for r in records}
    mappings = {}; leads = {}
    for mapping in tables['external_ids'].values():
        source_id = value(mapping, 'external_id')
        require(source_id in selected and source_id not in mappings and value(mapping, 'source_system') == 'amocrm'
                and value(mapping, 'source_tenant') == TENANT and value(mapping, 'entity_kind') == 'leads'
                and value(mapping, 'target_module') == 'leads', 'MAPPING_CONFLICT')
        mappings[source_id] = mapping
    for lead in tables['leads'].values():
        source_id = value(lead, 'source_record_id')
        require(source_id in selected and source_id not in leads, 'LEAD_COHORT_CONFLICT')
        leads[source_id] = lead
    require(set(leads) == set(mappings), 'LEAD_MAPPING_MEMBERSHIP_MISMATCH')
    for record in records:
        data = record['data']; client = tables['clients'].get(data['client_id'], {})
        require(active(value(client, 'active')) and not value(client, 'merged_into_id'), 'CLIENT_INACTIVE_OR_MISSING')
        stage = tables['lifecycle_states'].get(data['stage_id'], {})
        channel = tables['channels'].get(data['source_id'], {})
        require(active(value(stage, 'active')) and value(stage, 'entity_kind') == 'lead' and value(stage, 'name') == data['source_stage'], 'STAGE_CHANGED')
        require(active(value(channel, 'active')) and value(channel, 'code') == 'amocrm_import', 'CHANNEL_CHANGED')
        ident = record['externalId']
        if ident in leads:
            require(value(mappings[ident], 'target_record_id') == leads[ident]['id']
                    and all(value(leads[ident], key) == expected or
                            (key == 'source_channel_raw' and expected == '' and value(leads[ident],key) is None)
                            for key,expected in data.items()), 'LEAD_DATA_CHANGED')
    require(isinstance(snapshot.get('unrelated'), dict) and set(snapshot['unrelated']) == {'clients','client_contacts','leads','external_ids'}, 'UNRELATED_PROOF_MISSING')
    return {'mapped': sorted(mappings, key=int), 'tables': tables, 'mappings': mappings, 'leads': leads}


def request_for(state, batch, mode):
    result = {'networkId':NETWORK, 'mode':mode, 'sourceSystem':'amocrm', 'sourceTenant':TENANT,
              'mappingVersion':VERSION, 'sourceFileIds':[state['sourceAttachment']['id'], batch['attachment']['id']],
              'checksums':{state['sourceAttachment']['id']:SOURCE_SHA, batch['attachment']['id']:batch['packetSha256']},
              'records':batch['records']}
    if mode == 'apply':
        result.update(confirm=True, previewHash=batch['freshPreview']['result']['previewHash'], backupReference=state['backup']['reference'])
    return result


def envelope(request):
    return {'code':'WF-27', 'operationKey':'amo-existing:710247:'+uuid4().hex, 'request':request,
            'requestHash':digest({'code':'WF-27','request':request})}


def receipt_result(receipt, saved, actor):
    if receipt is None: return None
    require(receipt.get('actorId') == actor and receipt.get('command') == saved['code']
            and receipt.get('operationKey') == saved['operationKey'] and receipt.get('requestHash') == saved['requestHash'], 'RECEIPT_CONTEXT_CHANGED')
    response = receipt.get('response')
    require(receipt.get('status') == 200 and isinstance(response, dict) and response.get('ok') is True
            and isinstance(response.get('result'), dict), 'COMMAND_REJECTED_REVIEW_REQUIRED')
    return response['result']


def check_result(result, count, mode, preview_hash=None):
    require(result.get('issues') == [] and result.get('counts') == {'leads':count}
            and type(result.get('skipped')) is int and result['skipped'] == 0
            and type(result.get('inserted')) is int and result['inserted'] == (count if mode == 'apply' else 0)
            and isinstance(result.get('previewHash'), str) and SHA.fullmatch(result['previewHash'])
            and not any(result.get(k) for k in ('updated','rebound','createdClients','linkedClients')), 'WF27_NOT_CREATE_ONLY')
    require((mode == 'preview' and result.get('run') is None) or
            (mode == 'apply' and isinstance(result.get('run'), dict) and valid_id(result['run'].get('recordID'))
             and result['previewHash'] == preview_hash), 'WF27_RESULT_INVALID')


def verify_batch(snapshot, batch, state):
    current = inspect_snapshot(snapshot, state['records'])
    applied = batch['apply']; request = applied['envelope']['request']; result = applied['result']
    check_result(result, len(batch['records']), 'apply', request['previewHash'])
    run_id = result['run']['recordID']; run = current['tables']['import_runs'].get(run_id, {})
    require(value(run,'source_system') == 'amocrm' and value(run,'mapping_version') == VERSION
            and value(run,'state') == 'succeeded' and value(run,'mode') == 'apply'
            and value(run,'approved_by') == state['actorId'] and value(run,'backup_reference') == state['backup']['reference']
            and run.get('values',{}).get('source_files') == request['sourceFileIds']
            and json_value(run,'source_checksums_json') == request['checksums']
            and json_value(run,'counts_json') == {'leads':len(batch['records'])}
            and json_value(run,'issues_json') == [], 'IMPORT_RUN_PROVENANCE_CHANGED')
    for record in batch['records']:
        ident = record['externalId']
        require(ident in current['mappings'] and value(current['mappings'][ident],'import_run_id') == run_id, 'BATCH_READBACK_INCOMPLETE')
    observed = {'runId':run_id,'runRevision':run['revision'],'rows':[
        {'sourceId':r['externalId'], 'leadId':current['leads'][r['externalId']]['id'],
         'leadRevision':current['leads'][r['externalId']]['revision'],
         'mappingId':current['mappings'][r['externalId']]['id'],
         'mappingRevision':current['mappings'][r['externalId']]['revision']}
        for r in batch['records']]}
    require('readback' not in batch or batch['readback'] == observed, 'VERIFIED_MAPPING_OR_REVISION_CHANGED')
    batch['readback'] = observed
    return current


def upload(adapter, state, path, entry, body, name, actor, recheck):
    expected = {'sha256':hashlib.sha256(body).hexdigest(), 'bytes':len(body)}
    if 'attachment' in entry:
        proof = entry['attachment']
        require(adapter.attachment(proof['id'], actor) == proof and {k:proof[k] for k in expected} == expected, 'ATTACHMENT_CHANGED')
        return proof
    require('upload' not in entry, 'UPLOAD_OUTCOME_UNKNOWN_REVIEW_REQUIRED')
    recheck()
    entry['upload'] = {'name':name, **expected}
    save(path,state)
    try:ident, checksum = adapter.upload(body,name)
    except Exception:
        raise RuntimeError('UPLOAD_OUTCOME_UNKNOWN_REVIEW_REQUIRED') from None
    # Journal the returned ID before checking it, so ownership/storage failures
    # never cause another POST and the exact attachment remains reviewable.
    entry['returnedUploadId'] = str(ident)
    save(path,state)
    require(valid_id(str(ident)) and checksum == expected['sha256'], 'UPLOAD_RETURN_INVALID')
    proof = adapter.attachment(str(ident),actor)
    require(proof == {'id':str(ident), **expected}, 'ATTACHMENT_CHANGED')
    entry['attachment'] = proof
    save(path,state)
    return proof


def execute(adapter, state, path, batch, phase, mode, recheck):
    entry = batch[phase]; saved = entry['envelope']
    expected = request_for(state,batch,mode)
    require(not entry.get('rejected') and saved.get('code') == 'WF-27' and common.KEY_RE.fullmatch(saved.get('operationKey',''))
            and saved.get('request') == expected and saved.get('requestHash') == digest({'code':'WF-27','request':expected}), 'JOURNAL_ENVELOPE_INVALID')
    snapshot = recheck()
    receipt = adapter.receipt(NETWORK,saved['operationKey'])
    result = receipt_result(receipt,saved,state['actorId'])
    if result is None:
        current = inspect_snapshot(snapshot,state['records'])
        overlap = set(current['mapped']) & {r['externalId'] for r in batch['records']}
        require(not overlap, 'UNRECEIPTED_ROWS_REVIEW_REQUIRED')
        require(entry.get('attempts',0) < 3, 'COMMAND_RETRY_LIMIT_REVIEW_REQUIRED')
        entry['attempts'] = entry.get('attempts',0) + 1
        save(path,state)
        try:response = adapter.command('WF-27',saved['operationKey'],saved['request'])
        except Exception:
            raise RuntimeError('COMMAND_OUTCOME_UNKNOWN_SAME_ENVELOPE_ONLY') from None
        receipt = adapter.receipt(NETWORK,saved['operationKey'])
        if receipt is None:
            if isinstance(response,dict) and response.get('ok') is False:
                entry['rejected'] = True
                save(path,state)
                raise ValueError('COMMAND_REJECTED_REVIEW_REQUIRED')
            raise RuntimeError('COMMAND_OUTCOME_UNKNOWN_SAME_ENVELOPE_ONLY')
        result = receipt_result(receipt,saved,state['actorId'])
    check_result(result,len(batch['records']),mode,expected.get('previewHash'))
    entry['result'] = result
    save(path,state)
    return result


def run(path, *, mode='inspect', adapter=None, bundle=None, backup_reference=None, backup_hashes=None,
        source_attachment_id=None, backup_verifier=verify_backup, bundle_loader=load_bundle):
    require(mode in ('inspect','preview','apply'), 'MODE_INVALID')
    bundle = bundle if bundle is not None else bundle_loader()
    records = bundle['records']
    require(len(records) == EXPECTED_ROWS and bundle['planHash'] == PLAN_HASH and bundle['cohortHash'] == digest(records), 'BUNDLE_INVALID')
    adapter = adapter or AmoAdapter()
    actor = adapter.actor_id(); require(valid_id(actor),'ACTOR_INVALID')
    initial = adapter.snapshot(records); current = inspect_snapshot(initial,records)
    if mode == 'inspect':
        return {'mode':mode,'selected':len(records),'mapped':len(current['mapped']),'pending':len(records)-len(current['mapped']),
                'planHash':PLAN_HASH,'nativeWrites':0}
    if mode == 'apply':
        require(backup_reference and isinstance(backup_hashes,dict) and set(backup_hashes) == {'database.dump','runtime-private.tar.gz'}
                and all(isinstance(v,str) and SHA.fullmatch(v) for v in backup_hashes.values()), 'REVIEWED_BACKUP_REQUIRED')
    common._private_directory(path.parent)
    lock = path.with_name(path.name+'.lock')
    require(not lock.is_symlink(),'JOURNAL_LOCK_INVALID')
    fd = os.open(lock,os.O_CREAT|os.O_RDWR|getattr(os,'O_NOFOLLOW',0),0o600)
    try:
        common._private_path(lock); fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
        context = {'format':FORMAT,'actorId':actor,'networkId':NETWORK,'branchId':BRANCH,'sourceTenant':TENANT,
                   'version':VERSION,'planHash':PLAN_HASH,'cohortHash':bundle['cohortHash'],'records':records,
                   'sourcePath':bundle['sourcePath'],'planPath':bundle['planPath'],'codeHashes':CODE_HASHES}
        if path.exists():
            state = json.loads(private_read(path))
            require(all(state.get(k) == v for k,v in context.items()), 'JOURNAL_CONTEXT_CHANGED')
        else:
            require(mode == 'preview' and not current['mapped'],'ALL_ROWS_MUST_BE_NEW')
            state = {**context,'baselineUnrelated':initial['unrelated'],
                     'scopeHash':digest({k:initial[k] for k in ('networks','branches','registryScope')}),'batches':[]}
            for start in range(0,len(records),BATCH_SIZE):
                packet = records[start:start+BATCH_SIZE]
                require(len(bytes_json(packet)) <= 1024*1024, 'PACKET_ATTACHMENT_TOO_LARGE')
                state['batches'].append({'records':packet,'packetSha256':hashlib.sha256(bytes_json(packet)).hexdigest()})
            save(path,state)
        expected_batches = [records[i:i+BATCH_SIZE] for i in range(0,len(records),BATCH_SIZE)]
        require([b['records'] for b in state['batches']] == expected_batches and all(b['packetSha256'] == hashlib.sha256(bytes_json(b['records'])).hexdigest() for b in state['batches']), 'JOURNAL_BATCHES_CHANGED')
        if mode == 'apply':
            require(state.get('previewComplete') is True,'NATIVE_PREVIEW_REQUIRED')
            ref, hashes = backup_verifier(backup_reference,backup_hashes)
            backup = {'reference':ref,'sha256':hashes}
            require(ref == backup_reference and hashes == backup_hashes
                    and ('backup' not in state or state['backup'] == backup), 'BACKUP_CHANGED')
            state['backup'] = backup; save(path,state)
        def fresh():
            require(adapter.actor_id() == actor,'ACTOR_CHANGED')
            now = bundle_loader()
            require(now == bundle,'SOURCE_OR_PLAN_CHANGED')
            if 'sourceAttachment' in state:
                require(adapter.attachment(state['sourceAttachment']['id'],actor) == state['sourceAttachment'],'SOURCE_ATTACHMENT_CHANGED')
            for batch in state['batches']:
                if 'attachment' in batch:
                    require(adapter.attachment(batch['attachment']['id'],actor) == batch['attachment'],'PACKET_ATTACHMENT_CHANGED')
            if mode == 'apply':
                require(backup_verifier(state['backup']['reference'],state['backup']['sha256']) == (state['backup']['reference'],state['backup']['sha256']), 'BACKUP_CHANGED')
            snap = adapter.snapshot(records)
            inspected = inspect_snapshot(snap,records)
            require(digest({k:snap[k] for k in ('networks','branches','registryScope')}) == state['scopeHash'],'RUNTIME_SCOPE_CHANGED')
            require(snap['unrelated'] == state['baselineUnrelated'],'UNRELATED_RECORDS_CHANGED')
            allowed = set()
            for batch in state['batches']:
                if 'apply' in batch:
                    allowed.update(r['externalId'] for r in batch['records'])
                    if batch['apply'].get('result'): verify_batch(snap,batch,state)
            require(set(inspected['mapped']) <= allowed,'UNEXPECTED_EXISTING_ROWS')
            return snap
        fresh()
        if source_attachment_id:
            require(valid_id(source_attachment_id),'SOURCE_ATTACHMENT_ID_INVALID')
            proof = adapter.attachment(source_attachment_id,actor)
            require(proof == {'id':source_attachment_id,'sha256':SOURCE_SHA,'bytes':len(bundle['sourceBytes'])},'SOURCE_ATTACHMENT_CHANGED')
            require(not state.get('sourceUpload') and ('sourceAttachment' not in state or state['sourceAttachment'] == proof),'SOURCE_ATTACHMENT_REBIND_FORBIDDEN')
            state['sourceAttachment'] = proof; save(path,state)
        if 'sourceAttachment' not in state:
            require(mode == 'preview','SOURCE_ATTACHMENT_REQUIRED')
            entry = state.setdefault('sourceUpload',{})
            state['sourceAttachment'] = upload(adapter,state,path,entry,bundle['sourceBytes'],'amocrm-'+SOURCE_SHA[:16]+'.csv',actor,fresh)
            save(path,state)
        for batch in state['batches']:
            if 'attachment' not in batch:
                require(mode == 'preview','PACKET_ATTACHMENT_REQUIRED')
                upload(adapter,state,path,batch,bytes_json(batch['records']),'amocrm-existing-'+batch['packetSha256'][:16]+'.json',actor,fresh)
            if mode == 'preview':
                require('apply' not in batch,'PREVIEW_AFTER_APPLY_FORBIDDEN')
                if 'preview' not in batch:
                    batch['preview'] = {'envelope':envelope(request_for(state,batch,'preview'))}; save(path,state)
                execute(adapter,state,path,batch,'preview','preview',fresh)
                continue
            if 'apply' not in batch:
                if 'freshPreview' not in batch:
                    batch['freshPreview'] = {'envelope':envelope(request_for(state,batch,'preview'))}; save(path,state)
                execute(adapter,state,path,batch,'freshPreview','preview',fresh)
                batch['apply'] = {'envelope':envelope(request_for(state,batch,'apply'))}; save(path,state)
            result = execute(adapter,state,path,batch,'apply','apply',fresh)
            snap = fresh()
            verify_batch(snap,batch,state)
            batch['verified'] = True; save(path,state)
        final = fresh(); final_state = inspect_snapshot(final,records)
        if mode == 'preview':
            require(not final_state['mapped'],'PREVIEW_CREATED_ROWS')
            state['previewComplete'] = True
        else:
            require(set(final_state['mapped']) == {r['externalId'] for r in records}
                    and all(b.get('verified') for b in state['batches']), 'FINAL_COHORT_INCOMPLETE')
            for batch in state['batches']: verify_batch(final,batch,state)
            state['complete'] = True
        state['finalMetadataHash'] = digest(final); save(path,state)
        return {'mode':mode,'selected':len(records),'batches':len(state['batches']),'mapped':len(final_state['mapped']),
                'pending':len(records)-len(final_state['mapped']),'verified':state.get('complete',False),'planHash':PLAN_HASH}
    finally:
        os.close(fd)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--state',type=Path,default=ROOT/'.runtime/amo-existing-clients-710247/runner.json')
    parser.add_argument('--source-attachment-id')
    parser.add_argument('--backup-reference')
    parser.add_argument('--backup-database-sha256')
    parser.add_argument('--backup-runtime-sha256')
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument('--preview',action='store_true'); modes.add_argument('--apply',action='store_true')
    args = parser.parse_args()
    try:
        result = run(args.state,mode='apply' if args.apply else 'preview' if args.preview else 'inspect',
                     source_attachment_id=args.source_attachment_id,backup_reference=args.backup_reference,
                     backup_hashes={'database.dump':args.backup_database_sha256,'runtime-private.tar.gz':args.backup_runtime_sha256})
        print(json.dumps(result,ensure_ascii=False))
    except Exception as error:
        code = str(error) if isinstance(error,(ValueError,RuntimeError)) and re.fullmatch(r'[A-Z][A-Z0-9_]{3,100}',str(error)) else 'RUNNER_STOPPED_REVIEW_REQUIRED'
        print(json.dumps({'error':code}),file=sys.stderr)
        raise SystemExit(1) from None


if __name__ == '__main__':
    main()
