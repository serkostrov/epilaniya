#!/usr/bin/env python3
"""Fixed three-branch WF37 runner. Inspect saves only a private metadata manifest.

Preview writes native receipts/private plans. Apply requires a reviewed manifest
hash and explicit verified backup. All source reads/plans remain on source host;
stdout contains aggregates only. No uploads, new workflows or direct DB writes.
Krasnoarmeyskiy is not a permitted scope and its records are never selected.
"""
from __future__ import annotations
import argparse
from collections import Counter
from dataclasses import dataclass, asdict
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

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.migration.yclients import run_yclients_products as common
from scripts.migration.yclients import run_visit_materialization as prior

ROOT = common.ROOT
NETWORK = '515236727552475137'
NAMESPACE = '515135005988225025'
NETWORK_CODE = 'EPILANIYA_MIGRATION_20260925'
FORMAT = 'epilaniya.visit-materialization-three-branches.v2'
BATCH_SIZE = 100
SCOPES = {'8000000000000001335': ('641454', 5000),
          '8000000000000001338': ('705004', 5000),
          '8000000000000001344': ('1039752', 2976)}
HANDLES = ('networks','branches','legacy_visits','external_ids','import_runs','lifecycle_states','visits','visit_items')
SOURCE_FIELDS = ('network_id','branch_id','source_key','content_hash','source_file_sha256','visit_id')
VISIT_FIELDS = ('network_id','branch_id','source_legacy_visit_id','source_key','source_file_sha256','source_content_hash')
LINK_FIELDS = ('network_id','source_system','source_tenant','entity_kind','external_id','target_module','target_record_id','import_run_id')
RUN_FIELDS = ('network_id','state','source_system','source_files','source_checksums_json','mapping_version')
require = prior.require
digest = common.digest
save = common.save_state

@dataclass(frozen=True)
class Scope:
    branch_id: str
    tenant: str
    expected_rows: int
    timezone: str = 'Europe/Volgograd'

    @classmethod
    def for_branch(cls, branch):
        require(branch in SCOPES, 'BRANCH_NOT_ALLOWLISTED')
        return cls(branch, *SCOPES[branch])

    def validate(self):
        require(self.branch_id in SCOPES and (self.tenant,self.expected_rows)==SCOPES[self.branch_id]
                and self.timezone=='Europe/Volgograd', 'BRANCH_SCOPE_CHANGED')

    def context(self):
        self.validate()
        return {'format':FORMAT,'networkId':NETWORK,'namespaceId':NAMESPACE,**asdict(self)}


def wire(code, key, request):
    require(code in ('WF-37','WF-12') and common.KEY_RE.fullmatch(key), 'COMMAND_CODE_INVALID')
    return json.dumps({'operationKey':key,'request':request},ensure_ascii=False,sort_keys=True,
                      separators=(',',':'),allow_nan=False).encode()


def fields_sql(fields):
    return 'jsonb_build_object('+','.join("'"+f+"',\"values\"->'"+f+"'" for f in fields)+')'


def snapshot_sql(registry, scope, metadata_only=False):
    """One MVCC snapshot; materialize scoped projections once, never rejoin IDs as text."""
    scope.validate()
    require(str(registry['namespaceID'])==NAMESPACE,'REGISTRY_NAMESPACE_CHANGED')
    modules=registry['modules']
    for h in HANDLES:
        m=modules[h]
        require(re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*',m['table']) and
                common.ID_RE.fullmatch(str(m['moduleID'])),'REGISTRY_MODULE_INVALID')
    def base(h):
        m=modules[h]
        return (f'rel_module={m["moduleID"]} AND rel_namespace={NAMESPACE} AND deleted_at IS NULL AND '+
                (f'id={NETWORK}' if h=='networks' else f'"values"->\'network_id\'->>0=\'{NETWORK}\''))
    ctes=[]
    def add(h,where,values):
        name='cohort_'+h
        ctes.append(f'{name} AS MATERIALIZED (SELECT id,revision,{values} AS "values" FROM "{modules[h]["table"]}" WHERE {base(h)} AND {where})')
        return name
    add('networks','true',fields_sql(('code','active')))
    add('branches',f'id={scope.branch_id}',fields_sql(('network_id','code','timezone','active')))
    add('legacy_visits',f'"values"->\'branch_id\'->>0=\'{scope.branch_id}\'',fields_sql(SOURCE_FIELDS) if metadata_only else '"values"')
    add('external_ids',
        f'"values"->\'source_system\'->>0=\'yclients\' AND ('
        f'("values"->\'entity_kind\'->>0=\'branches\' AND "values"->\'external_id\'->>0=\'{scope.tenant}\') OR '
        f'("values"->\'source_tenant\'->>0=\'{scope.tenant}\' AND "values"->\'entity_kind\'->>0 IN (\'legacy_visits\',\'visits\')))',fields_sql(LINK_FIELDS))
    # Distinct native numeric keys enable direct PK lookups. Malformed IDs fail
    # later provenance verification; they are never interpolated or cast blindly.
    ctes.append('run_ids AS MATERIALIZED (SELECT DISTINCT CASE WHEN "values"->\'import_run_id\'->>0 ~ \'^[1-9][0-9]{0,18}$\' THEN ("values"->\'import_run_id\'->>0)::numeric END AS id FROM cohort_external_ids)')
    add('import_runs','id IN (SELECT id FROM run_ids)',fields_sql(RUN_FIELDS))
    add('lifecycle_states','false' if metadata_only else '"values"->\'entity_kind\'->>0=\'visit\'',"'{}'::jsonb" if metadata_only else '"values"')
    add('visits',f'"values"->\'branch_id\'->>0=\'{scope.branch_id}\' AND ('
        '"values"->\'source_legacy_visit_id\'->>0 IN (SELECT id::text FROM cohort_legacy_visits) OR '
        '"values"->\'source_key\'->>0 IN (SELECT "values"->\'source_key\'->>0 FROM cohort_legacy_visits) OR '
        'id IN (SELECT CASE WHEN "values"->\'visit_id\'->>0 ~ \'^[1-9][0-9]{0,18}$\' THEN ("values"->\'visit_id\'->>0)::numeric END FROM cohort_legacy_visits))',
        fields_sql(VISIT_FIELDS) if metadata_only else '"values"')
    add('visit_items','false' if metadata_only else '"values"->\'visit_id\'->>0 IN (SELECT id::text FROM cohort_visits)',
        "'{}'::jsonb" if metadata_only else '"values"')
    parts=[f"'{h}',(SELECT coalesce(json_agg(json_build_object('id',id::text,'revision',revision,'values',\"values\") ORDER BY id),'[]'::json) FROM cohort_{h})" for h in HANDLES]
    return 'WITH '+','.join(ctes)+' SELECT json_build_object('+','.join(parts)+')'


def readonly_sql(sql, application):
    require(application in ('epilaniya-visits-snapshot-v2','epilaniya-visits-metrics-v2'),'QUERY_APPLICATION_INVALID')
    # Transaction-local planner choice avoids misestimated 1-row semijoins
    # becoming repeated full-network scans. No global settings or writes.
    return ("BEGIN READ ONLY; SET LOCAL statement_timeout='120s'; SET LOCAL lock_timeout='3s'; "
            "SET LOCAL idle_in_transaction_session_timeout='125s'; SET LOCAL enable_nestloop=off; "
            f"SET LOCAL application_name='{application}'; "+sql+'; ROLLBACK;')

class Adapter(common.LiveAdapter):
    def __init__(self, scope):
        scope.validate(); self.scope=scope
        require(ROOT.resolve()==Path('/srv/epilaniya'),'SOURCE_HOST_REQUIRED')
        super().__init__()
        require(all(self.configuration.get(k)==v for k,v in
                    [('domain_port',18083),('corteza_port',18082),('postgres_port',18962)]),'RUNTIME_TARGET_CHANGED')

    def snapshot(self, metadata_only=False):
        from scripts.config.common import read_json, query
        registry=read_json(ROOT/'config/generated/registry.json')
        raw=json.loads(query(readonly_sql(snapshot_sql(registry,self.scope,metadata_only),'epilaniya-visits-snapshot-v2')))
        return {h:[prior.decode(r,registry['modules'][h]['fields']) for r in raw[h]] for h in HANDLES}

    def command(self, code, key, body):
        require(body.get('networkId')==NETWORK,'COMMAND_NETWORK_CHANGED')
        if code=='WF-37':
            require(body.get('branchId')==self.scope.branch_id and body.get('sourceTenant')==self.scope.tenant,'COMMAND_BRANCH_CHANGED')
        data=wire(code,key,body)
        req=urllib.request.Request(f"http://127.0.0.1:{self.configuration['domain_port']}/v1/actions/{code}",data=data,method='POST',
            headers={'Authorization':'Bearer '+self.token,'Content-Type':'application/json','Accept':'application/json'})
        try: response=urllib.request.urlopen(req,timeout=130)
        except urllib.error.HTTPError as error: response=error
        with response: return json.load(response)

    def metrics(self, client_id):
        from scripts.config.common import query, read_json
        require(common.ID_RE.fullmatch(client_id),'METRIC_CLIENT_INVALID')
        reg=read_json(ROOT/'config/generated/registry.json'); m=reg['modules']['client_metrics']
        require(str(reg['namespaceID'])==NAMESPACE and re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*',m['table']) and
                common.ID_RE.fullmatch(str(m['moduleID'])),'REGISTRY_MODULE_INVALID')
        raw=json.loads(query(readonly_sql(f'SELECT coalesce(json_agg(json_build_object(\'id\',id::text,\'revision\',revision,\'values\',"values")),\'[]\'::json) FROM "{m["table"]}" WHERE rel_module={m["moduleID"]} AND rel_namespace={NAMESPACE} AND deleted_at IS NULL AND "values"->\'network_id\'->>0=\'{NETWORK}\' AND "values"->\'client_id\'->>0=\'{client_id}\'','epilaniya-visits-metrics-v2')))
        return [prior.decode(r,m['fields']) for r in raw]


def source_meta(row):
    return {'id':row['recordID'],'revision':row['revision'],**{f:row.get(f) for f in SOURCE_FIELDS}}


def inventory(snapshot, scope, *, metadata_only=False):
    scope.validate(); require(set(snapshot)==set(HANDLES),'SNAPSHOT_INCOMPLETE')
    for h,rows in snapshot.items():
        require(isinstance(rows,list),'SNAPSHOT_INVALID'); prior.unique(rows)
        require(all(common.ID_RE.fullmatch(r['recordID']) and type(r['revision']) is int and r['revision']>0 and
                    (h=='networks' or r.get('network_id')==NETWORK) for r in rows),'SNAPSHOT_SCOPE_CHANGED')
    require(len(snapshot['networks'])==1 and snapshot['networks'][0]['recordID']==NETWORK and
            snapshot['networks'][0].get('code')==NETWORK_CODE and snapshot['networks'][0].get('active') is True,'NETWORK_CHANGED')
    require(len(snapshot['branches'])==1,'BRANCH_CHANGED'); branch=snapshot['branches'][0]
    require(branch['recordID']==scope.branch_id and branch.get('code')=='YC-'+scope.tenant and
            branch.get('timezone')==scope.timezone and branch.get('active') is True,'BRANCH_CHANGED')
    sources=sorted(snapshot['legacy_visits'],key=lambda r:int(r['recordID']))
    require(len(sources)==scope.expected_rows and all(r.get('branch_id')==scope.branch_id for r in sources),'SOURCE_COHORT_CHANGED')
    require(len({r.get('source_key') for r in sources})==len(sources),'SOURCE_KEY_DUPLICATE')
    runs=prior.unique(snapshot['import_runs']); visits=prior.unique(snapshot['visits']); links={}
    for link in snapshot['external_ids']:
        require(link.get('source_system')=='yclients' and (link.get('entity_kind')=='branches' and link.get('external_id')==scope.tenant or link.get('source_tenant')==scope.tenant),'MAPPING_SCOPE_CHANGED')
        key=(link.get('entity_kind'),link.get('external_id'))
        require(key[0] in ('branches','legacy_visits','visits') and key not in links,'MAPPING_DUPLICATE'); links[key]=link
    bm=links.get(('branches',scope.tenant),{})
    require(bm.get('target_module')=='branches' and bm.get('target_record_id')==scope.branch_id,'BRANCH_MAPPING_CHANGED')
    imported={}; keys={r.get('source_key') for r in sources}; by_source={}; by_key={}
    for v in visits.values():
        by_source.setdefault(v.get('source_legacy_visit_id'),[]).append(v)
        by_key.setdefault(v.get('source_key'),[]).append(v)
    require(all(kind=='branches' or key in keys for kind,key in links),'EXTRA_SOURCE_MAPPING')
    for row in sources:
        require(all(common.SHA_RE.fullmatch(str(row.get(f,''))) for f in ('source_key','content_hash','source_file_sha256')),'SOURCE_PROOF_INVALID')
        mapping=links.get(('legacy_visits',row['source_key']),{}); run=runs.get(mapping.get('import_run_id'),{})
        require(mapping.get('target_module')=='legacy_visits' and mapping.get('target_record_id')==row['recordID'] and
                run.get('source_system')=='yclients' and run.get('state')=='succeeded' and run.get('source_files') and
                row['source_file_sha256'] in run.get('source_checksums_json',{}).values(),'SOURCE_IMPORT_UNVERIFIED')
        target=row.get('visit_id'); vm=links.get(('visits',row['source_key']))
        candidates=list({v['recordID']:v for v in by_source.get(row['recordID'],[])+by_key.get(row['source_key'],[])}.values())
        if not target and not vm:
            require(not candidates,'UNMAPPED_NATIVE_VISIT'); continue
        visit=visits.get(target,{}); vr=runs.get((vm or {}).get('import_run_id'),{})
        require(vm and vm.get('target_module')=='visits' and vm.get('target_record_id')==target and len(candidates)==1 and
                candidates[0]['recordID']==target and visit.get('branch_id')==scope.branch_id and
                visit.get('source_legacy_visit_id')==row['recordID'] and visit.get('source_key')==row['source_key'] and
                visit.get('source_file_sha256')==row['source_file_sha256'] and visit.get('source_content_hash')==row['content_hash'] and
                vr.get('mapping_version')=='ordinary-visits-v1' and vr.get('state')=='succeeded' and vr.get('source_system')=='yclients' and
                row['source_file_sha256'] in vr.get('source_checksums_json',{}).values(),'VISIT_PROVENANCE_CHANGED')
        imported[row['recordID']]=visit
    require(len(visits)==len(imported),'EXTRA_NATIVE_VISIT')
    result={'sources':sources,'imported':imported,'metadata':[source_meta(r) for r in sources],
            'counts':{'sourceRows':len(sources),'alreadyImported':len(imported),'pending':len(sources)-len(imported)}}
    if metadata_only: return result
    states={}
    for code in prior.STATES.values():
        matches=[s for s in snapshot['lifecycle_states'] if s.get('entity_kind')=='visit' and s.get('active') is True and s.get('code')==code]
        require(len(matches)==1 and matches[0].get('counts_as_attended') is (code=='arrived') and
                matches[0].get('occupies_slot') is (code in ('booked','confirmed')),'VISIT_STATE_CHANGED')
        states[code]=matches[0]['recordID']
    status=Counter(s.get('operator_correction_json',{}).get('status',s.get('status')) for s in sources)
    require(set(status)<=set(prior.STATES),'SOURCE_STATUS_UNMAPPED')
    amounts=[prior.rubles(item.get('final_price_rub')) for s in sources for item in s['services_json']]
    result.update(states=states,sourceHash=digest([{'id':s['recordID'],'hash':prior.source_digest(s)} for s in sources]))
    result['counts'].update(items=len(amounts),knownFinalAmountMinor=str(sum(int(a) for a in amounts if a is not None)),
                            unknownAmountCount=amounts.count(None),stateCounts={prior.STATES[k]:v for k,v in status.items()})
    return result


def expected_plan(source, states, scope):
    c=source.get('operator_correction_json',{}); raw=source.get('source_visit_json',{}); names=c.get('serviceNames')
    require(names is None or len(names)==len(source['services_json']),'SOURCE_ITEM_NAMES_CHANGED')
    visit={'branch_id':scope.branch_id,'starts_at':prior.instant(c.get('startsAtLocal',source['starts_at_local'])),
           'state_id':states[prior.STATES[c.get('status',source['status'])]],'client_name_snapshot':c.get('clientName',source.get('client_name')),
           'employee_name_snapshot':c.get('employeeName',source.get('employee_name')),'note':c.get('note',raw.get('comment')),
           'origin':'import','source_legacy_visit_id':source['recordID'],'source_key':source['source_key'],
           'source_file_sha256':source['source_file_sha256'],'source_content_hash':source['content_hash'],
           **{k:None for k in ('ends_at','duration_minutes','sum_durations','booking_policy_id','request_purpose','payment_state')}}
    items=[{'line_number':str(i+1),'name_snapshot':names[i] if names is not None else item['service_name'],
            'base_unit_price_minor':prior.rubles(item.get('base_price_rub')),'final_amount_minor':prior.rubles(item.get('final_price_rub')),
            'quantity':None,'discount_bps':None,'duration_minutes':None} for i,item in enumerate(source['services_json'])]
    return visit,items


def validate_preview(result, rows, inv, scope):
    require(common.SHA_RE.fullmatch(str(result.get('previewHash',''))),'PREVIEW_HASH_INVALID')
    plans=result.get('visits'); require(isinstance(plans,list) and [p.get('legacyVisitId') for p in plans]==[r['recordID'] for r in rows],'PREVIEW_ROWS_CHANGED')
    counts=dict(requested=len(rows),alreadyImported=0,visits=0,items=0,unlinkedClients=0,unlinkedEmployees=0,knownFinalAmountMinor='0',unknownAmountCount=0)
    total=0
    for source,plan in zip(rows,plans):
        if source['recordID'] in inv['imported']:
            require(plan.get('visitId')==inv['imported'][source['recordID']]['recordID'] and plan.get('visit') is None and plan.get('items')==[],'PREVIEW_EXISTING_CHANGED')
            counts['alreadyImported']+=1; continue
        expected,items=expected_plan(source,inv['states'],scope); visit=plan.get('visit',{})
        require(plan.get('visitId') is None and set(visit)==set(expected)|{'client_id','employee_id'} and
                all(visit.get(k)==v for k,v in expected.items()),'PREVIEW_SOURCE_CHANGED')
        require(all(visit.get(k) is None or common.ID_RE.fullmatch(visit[k]) for k in ('client_id','employee_id')),'PREVIEW_IDENTITY_INVALID')
        require(len(plan.get('items',[]))==len(items),'PREVIEW_ITEMS_CHANGED')
        for actual,expected_item in zip(plan['items'],items):
            require(set(actual)==set(expected_item)|{'service_id'} and all(actual.get(k)==v for k,v in expected_item.items()) and
                    (actual.get('service_id') is None or common.ID_RE.fullmatch(actual['service_id'])),'PREVIEW_ITEM_CHANGED')
            amount=actual['final_amount_minor']; total+=int(amount or 0); counts['unknownAmountCount']+=amount is None
        counts['visits']+=1; counts['items']+=len(items); counts['unlinkedClients']+=visit['client_id'] is None; counts['unlinkedEmployees']+=visit['employee_id'] is None
    counts['knownFinalAmountMinor']=str(total)
    require(result.get('counts')==counts,'PREVIEW_COUNTS_CHANGED'); return counts


def readback(snapshot, inv, preview, result, scope):
    require(result.get('previewHash')==preview['previewHash'] and result.get('counts')==preview['counts'],'APPLY_RESULT_CHANGED')
    run=result.get('run',{}); require(run.get('mapping_version')=='ordinary-visits-v1' and run.get('state')=='succeeded','APPLY_RUN_INVALID')
    returned=prior.unique(result.get('visits',[])); require(len(returned)==len(preview['visits']),'APPLY_COUNT_CHANGED')
    for plan in preview['visits']:
        v=inv['imported'].get(plan['legacyVisitId']); require(v and v['recordID'] in returned,'READBACK_INCOMPLETE')
        if plan['visit'] is None:
            require(v['recordID']==plan['visitId'],'EXISTING_VISIT_CHANGED'); continue
        prior.compare_native(v,plan['visit'],text_fields=('note',))
        links=[r for r in snapshot['external_ids'] if r.get('entity_kind')=='visits' and r.get('external_id')==v['source_key']]
        require(len(links)==1 and links[0].get('import_run_id')==run.get('recordID'),'APPLY_RUN_CHANGED')
        items=sorted([i for i in snapshot['visit_items'] if i.get('visit_id')==v['recordID']],key=lambda i:int(i['line_number']))
        require(len(items)==len(plan['items']),'ITEM_READBACK_COUNT_CHANGED')
        for actual,expected in zip(items,plan['items']): prior.compare_native(actual,expected)


def code_pins():
    paths=[Path(__file__),Path(prior.__file__),Path(common.__file__)]
    paths += [ROOT / path for path in (
        "modules/domain/visits/visit-materialization.mjs",
        "modules/domain/imports/source-visit-plan.mjs",
        "modules/domain/engine.mjs",
        "modules/domain/store.mjs",
        "modules/domain/contracts.mjs",
        "modules/domain/visits/incomplete-visit-slots.mjs",
    )]
    return {p.name:hashlib.sha256(p.read_bytes()).hexdigest() for p in paths}


def load_private(path):
    common._private_path(path)
    return json.loads(path.read_bytes())


def seal_manifest(adapter, scope, path):
    """Inspect: one consistent metadata snapshot; never invokes native commands."""
    inv=inventory(adapter.snapshot(metadata_only=True),scope,metadata_only=True)
    actor=adapter.actor_id(); require(common.ID_RE.fullmatch(actor),'ACTOR_INVALID')
    body={**scope.context(),'actorId':actor,'codePins':code_pins(),'sources':inv['metadata']}
    body['metadataHash']=digest(body['sources'])
    manifest={**body,'manifestHash':digest(body)}
    if path.exists(): require(load_private(path)==manifest,'MANIFEST_ALREADY_EXISTS_CHANGED')
    else: save(path,manifest)
    return {'mode':'inspect','branchId':scope.branch_id,'sourceTenant':scope.tenant,**inv['counts'],
            'metadataHash':manifest['metadataHash'],'manifestHash':manifest['manifestHash']}


def check_manifest(manifest, scope, expected_hash, actor):
    require(common.SHA_RE.fullmatch(expected_hash or '') and manifest.get('manifestHash')==expected_hash and
            digest({k:v for k,v in manifest.items() if k!='manifestHash'})==expected_hash,'MANIFEST_HASH_CHANGED')
    require(all(manifest.get(k)==v for k,v in scope.context().items()) and manifest.get('actorId')==actor and
            manifest.get('codePins')==code_pins(),'MANIFEST_SCOPE_CHANGED')
    require(manifest.get('metadataHash')==digest(manifest['sources']),'MANIFEST_METADATA_CHANGED')


def check_sources(inv, manifest, state=None):
    original={r['id']:r for r in manifest['sources']}
    require(len(original)==len(manifest['sources']) and set(original)=={r['recordID'] for r in inv['sources']},'SOURCE_IDS_CHANGED')
    for row in inv['sources']:
        before=original[row['recordID']]; after=source_meta(row)
        require(all(after[f]==before[f] for f in SOURCE_FIELDS if f!='visit_id'),'SOURCE_METADATA_CHANGED')
        # Only this source's single materialization may increase its revision.
        linked=not before['visit_id'] and bool(after['visit_id'])
        require(after['revision']==before['revision']+int(linked) and
                (not before['visit_id'] or after['visit_id']==before['visit_id']),'SOURCE_REVISION_CHANGED')
        if linked:
            allowed=state is not None and any(row['recordID'] in b['ids'] and 'apply' in b for b in state['batches'].values())
            require(allowed,'UNJOURNALED_MATERIALIZATION')
    if state is not None: require(state.get('sourceHash')==inv['sourceHash'],'SOURCE_CONTENT_CHANGED')


def new_command(code,request,scope):
    key=f'visits:{scope.tenant}:{code.lower()}:{uuid4().hex}'
    return {'envelope':{'code':code,'operationKey':key,'request':request,'requestHash':digest({'code':code,'request':request}),
                        'wireSha256':hashlib.sha256(wire(code,key,request)).hexdigest()},'attempts':0}


def validate_command(command,state,scope):
    saved=command['envelope']; code=saved['code']; req=saved['request']; key=saved['operationKey']
    require(req.get('networkId')==NETWORK and saved['requestHash']==digest({'code':code,'request':req}) and
            saved['wireSha256']==hashlib.sha256(wire(code,key,req)).hexdigest(),'JOURNAL_ENVELOPE_CHANGED')
    if code=='WF-37':
        require(req.get('branchId')==scope.branch_id and req.get('sourceTenant')==scope.tenant and
                req.get('mode') in ('preview','apply') and 0<len(req.get('rows',[]))<=BATCH_SIZE and
                all(set(r)=={'legacyVisitId','expectedRevision'} and r['legacyVisitId'] in state['sourceIds'] and
                    type(r['expectedRevision']) is int and r['expectedRevision']>0 for r in req['rows']),'JOURNAL_BRANCH_CHANGED')
        require(len({r['legacyVisitId'] for r in req['rows']})==len(req['rows']),'JOURNAL_ROWS_DUPLICATE')
        if req['mode']=='apply':
            require(req.get('confirm') is True and common.SHA_RE.fullmatch(req.get('previewHash','')) and
                    req.get('backupReference')==state['backup']['reference'],'JOURNAL_APPLY_CHANGED')
    else: require(code=='WF-12' and set(req)=={'networkId','clientId'} and req['clientId'] in state.get('metricClientIds',[]),'JOURNAL_METRICS_CHANGED')


def execute(adapter,state,path,command,scope,recheck):
    validate_command(command,state,scope); saved=command['envelope']
    require(not command.get('rejected'),'COMMAND_REJECTED')
    recheck()
    status,result=prior.receipt_result(adapter.receipt(NETWORK,saved['operationKey']),saved,state['actorId'])
    if status=='success': command['result']=result; save(path,state); return result
    if status=='concurrent':
        require(command.get('attempts',0)<3,'CONCURRENT_UPDATE_REVIEW_REQUIRED')
    command['attempts']+=1; save(path,state)
    try: response=adapter.command(saved['code'],saved['operationKey'],saved['request'])
    except Exception:
        raise RuntimeError('COMMAND_OUTCOME_UNKNOWN_REPLAY_SAME_ENVELOPE') from None
    status,result=prior.receipt_result(adapter.receipt(NETWORK,saved['operationKey']),saved,state['actorId'])
    if status=='success': command['result']=result; save(path,state); return result
    if status=='concurrent': raise RuntimeError('CONCURRENT_UPDATE_REPLAY_SAME_ENVELOPE')
    if isinstance(response,dict) and response.get('ok') is False:
        command['rejected']=True; save(path,state); raise ValueError('COMMAND_REJECTED_WITHOUT_RECEIPT')
    raise RuntimeError('COMMAND_OUTCOME_UNKNOWN_REPLAY_SAME_ENVELOPE')


def run(scope, manifest_path, state_path, *, mode='inspect', manifest_hash=None, backup_reference=None,
        adapter=None, verify_backup=common.verify_backup, progress=None):
    scope.validate(); require(mode in ('inspect','preview','apply'),'MODE_INVALID')
    adapter=adapter or Adapter(scope)
    # Separate branch directories and an exclusive journal lock also guard inspect.
    require(manifest_path!=state_path,'JOURNAL_PATH_INVALID'); common._private_directory(state_path.parent)
    lock=state_path.with_name(state_path.name+'.lock'); require(not lock.is_symlink(),'LOCK_SYMLINK_FORBIDDEN')
    fd=os.open(lock,os.O_CREAT|os.O_RDWR|getattr(os,'O_NOFOLLOW',0),0o600)
    try:
        common._private_path(lock); fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
        if mode=='inspect': return seal_manifest(adapter,scope,manifest_path)
        manifest=load_private(manifest_path); actor=adapter.actor_id(); check_manifest(manifest,scope,manifest_hash,actor)
        inv=inventory(adapter.snapshot(),scope)
        if state_path.exists():
            state=load_private(state_path)
            require(state.get('manifestHash')==manifest_hash and state.get('actorId')==actor and
                    state.get('scope')==scope.context() and isinstance(state.get('batches'),dict) and
                    isinstance(state.get('metrics'),dict),'JOURNAL_CONTEXT_CHANGED')
            check_sources(inv,manifest,state)
        else:
            check_sources(inv,manifest)
            state={'manifestHash':manifest_hash,'actorId':actor,'scope':scope.context(),'sourceHash':inv['sourceHash'],
                   'sourceIds':[r['recordID'] for r in inv['sources']],'batches':{},'metrics':{}}
            save(state_path,state)
        require(state['sourceIds']==[r['recordID'] for r in inv['sources']],'JOURNAL_IDS_CHANGED')
        def backup_check():
            require(backup_reference is not None,'EXPLICIT_BACKUP_REQUIRED')
            ref,hashes=verify_backup(backup_reference,state.get('backup',{}).get('sha256'))
            evidence={'reference':ref,'sha256':hashes}
            if 'backup' in state: require(state['backup']==evidence,'BACKUP_CHANGED')
            else: state['backup']=evidence; save(state_path,state)
        if mode=='apply' or 'backup' in state: backup_check()
        def fresh():
            check_manifest(manifest,scope,manifest_hash,adapter.actor_id())
            snap=adapter.snapshot(); current=inventory(snap,scope); check_sources(current,manifest,state)
            return snap,current
        def report(phase,n,total):
            if progress: progress({'branchId':scope.branch_id,'phase':phase,'completed':n,'total':total})
        preview_counts=[]
        for offset in range(0,len(state['sourceIds']),BATCH_SIZE):
            ids=state['sourceIds'][offset:offset+BATCH_SIZE]; number=str(offset//BATCH_SIZE)
            batch=state['batches'].setdefault(number,{'ids':ids,'previews':[]})
            require(batch['ids']==ids,'BATCH_IDS_CHANGED')
            snap,current=fresh(); selected={r['recordID']:r for r in current['sources']}; rows=[selected[i] for i in ids]
            if batch.get('verified'):
                require(all(i in current['imported'] for i in ids),'VERIFIED_BATCH_INCOMPLETE'); continue
            if 'apply' in batch:
                require(mode=='apply','PENDING_APPLY_REQUIRES_APPLY_MODE'); backup_check()
                result=execute(adapter,state,state_path,batch['apply'],scope,fresh)
                snap,current=fresh(); readback(snap,current,batch['applyPreview'],result,scope)
                batch['verified']=True; save(state_path,state); report('materialize',offset+len(ids),len(state['sourceIds'])); continue
            previous=batch['previews'][-1] if batch['previews'] else None
            if previous and 'result' not in previous: command=previous
            elif mode=='preview' and previous: command=previous
            else:
                request={'networkId':NETWORK,'branchId':scope.branch_id,'sourceTenant':scope.tenant,'mode':'preview',
                         'rows':[{'legacyVisitId':r['recordID'],'expectedRevision':r['revision']} for r in rows]}
                command=new_command('WF-37',request,scope); command['forApply']=mode=='apply'; batch['previews'].append(command); save(state_path,state)
            preview=execute(adapter,state,state_path,command,scope,fresh)
            # Resolve an unknown preview first, then obtain a new apply preview.
            if mode=='apply' and not command.get('forApply'):
                snap,current=fresh(); selected={r['recordID']:r for r in current['sources']}; rows=[selected[i] for i in ids]
                request={**command['envelope']['request'],'rows':[{'legacyVisitId':r['recordID'],'expectedRevision':r['revision']} for r in rows]}
                command=new_command('WF-37',request,scope); command['forApply']=True; batch['previews'].append(command); save(state_path,state)
                preview=execute(adapter,state,state_path,command,scope,fresh)
            counts=validate_preview(preview,rows,current,scope); preview_counts.append(counts)
            if mode=='preview': report('preview',offset+len(ids),len(state['sourceIds'])); continue
            if counts['visits']==0:
                batch['verified']=True; save(state_path,state); continue
            backup_check(); batch['applyPreview']=preview
            request={**command['envelope']['request'],'mode':'apply','confirm':True,'previewHash':preview['previewHash'],'backupReference':state['backup']['reference']}
            batch['apply']=new_command('WF-37',request,scope); save(state_path,state)
            result=execute(adapter,state,state_path,batch['apply'],scope,fresh)
            snap,current=fresh(); readback(snap,current,preview,result,scope)
            batch['verified']=True; save(state_path,state); report('materialize',offset+len(ids),len(state['sourceIds']))
        snap,final=fresh()
        if mode=='preview':
            return {'mode':mode,'branchId':scope.branch_id,**final['counts'],'previewedRows':sum(c['requested'] for c in preview_counts),
                    'unlinkedClients':sum(c['unlinkedClients'] for c in preview_counts),'unlinkedEmployees':sum(c['unlinkedEmployees'] for c in preview_counts)}
        require(len(final['imported'])==scope.expected_rows,'MATERIALIZATION_INCOMPLETE')
        clients=sorted({v['client_id'] for v in final['imported'].values() if v.get('client_id')},key=int)
        if 'metricClientIds' not in state: state['metricClientIds']=clients; save(state_path,state)
        require(state['metricClientIds']==clients,'METRIC_CLIENT_SCOPE_CHANGED')
        for i,client in enumerate(clients,1):
            command=state['metrics'].get(client)
            if command and command.get('verified'): continue
            if command is None:
                command=new_command('WF-12',{'networkId':NETWORK,'clientId':client},scope); state['metrics'][client]=command; save(state_path,state)
            def metric_fresh():
                check_manifest(manifest,scope,manifest_hash,adapter.actor_id()); backup_check()
            result=execute(adapter,state,state_path,command,scope,metric_fresh); metrics=adapter.metrics(client)
            require(len(metrics)==1 and metrics[0]['recordID']==result.get('metrics',{}).get('recordID') and
                    metrics[0].get('network_id')==NETWORK and metrics[0].get('client_id')==client,'METRICS_READBACK_MISSING')
            prior.compare_native(metrics[0],{k:v for k,v in result['metrics'].items() if k not in ('module','createdAt','updatedAt','ownedBy','_branchIds')})
            command['verified']=True; save(state_path,state); report('metrics',i,len(clients))
        _,final=fresh()
        require(len(final['imported'])==scope.expected_rows and clients==sorted({v['client_id'] for v in final['imported'].values() if v.get('client_id')},key=int),'FINAL_COHORT_CHANGED')
        state['complete']=True; save(state_path,state)
        return {'mode':mode,'branchId':scope.branch_id,**final['counts'],'verifiedRows':scope.expected_rows,'refreshedClients':len(clients),'complete':True}
    finally: os.close(fd)


def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('--branch',required=True,choices=sorted(SCOPES))
    modes=p.add_mutually_exclusive_group(); modes.add_argument('--preview',action='store_true'); modes.add_argument('--apply',action='store_true')
    p.add_argument('--manifest-hash'); p.add_argument('--backup-reference')
    args=p.parse_args(); scope=Scope.for_branch(args.branch)
    folder=ROOT/'.runtime'/('visit-materialization-'+scope.tenant+'-ux-v2-20260928')
    try:
        result=run(scope,folder/'manifest.json',folder/'journal.json',mode='apply' if args.apply else 'preview' if args.preview else 'inspect',
                   manifest_hash=args.manifest_hash,backup_reference=args.backup_reference,
                   progress=lambda r:print(json.dumps(r,sort_keys=True),flush=True))
    except Exception as error:
        code=str(error) if re.fullmatch(r'[A-Z][A-Z0-9_]+',str(error)) else 'RUNNER_FAILED_PRIVATE_DIAGNOSTIC_REQUIRED'
        print(json.dumps({'ok':False,'code':code}),file=sys.stderr); raise SystemExit(1) from None
    print(json.dumps(result,sort_keys=True))

if __name__=='__main__': main()
