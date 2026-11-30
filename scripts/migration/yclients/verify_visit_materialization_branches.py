#!/usr/bin/env python3
"""Read-only final proof for the three fixed WF37 cohorts; no commands/API calls.
Run on /srv/epilaniya only, after all three journals are complete. All source
payloads stay in process memory on that host; stdout contains aggregates only.
"""
from __future__ import annotations
import hashlib
import importlib.util
import json
import re
import stat
import sys
from decimal import Decimal
from datetime import datetime
from pathlib import Path

ROOT = Path('/srv/epilaniya')
RUNNER = ROOT/'scripts/migration/yclients/run_visit_materialization_branches.py'
RUNNER_SHA = '787530e529d028eaba3bba2ace8e00427af6a2981e047b67b3072415644fa469'
SCOPES = (('8000000000000001335','641454',5000),('8000000000000001338','705004',5000),('8000000000000001344','1039752',2976))
NETWORK = '515236727552475137'
NAMESPACE = '515135005988225025'
ID = re.compile(r'[1-9][0-9]*')
KEY = re.compile(r'[A-Za-z0-9:_-]{8,200}')


def need(ok, code):
    if not ok: raise ValueError(code)


def private_json(path):
    info=path.lstat()
    need(stat.S_ISREG(info.st_mode) and not stat.S_IMODE(info.st_mode)&0o077,'PRIVATE_FILE_REQUIRED')
    data=path.read_bytes()
    after=path.lstat()
    stable=('st_dev','st_ino','st_size','st_mtime_ns','st_ctime_ns','st_mode','st_uid','st_gid','st_nlink')
    need(all(getattr(after,k)==getattr(info,k) for k in stable),'PRIVATE_FILE_CHANGED')
    return json.loads(data), hashlib.sha256(data).hexdigest()


def amount(value, *, rubles=False):
    if value is None or value=='': return None
    need(type(value) in (str,int,float) if rubles else type(value) in (str,int),'AMOUNT_TYPE_INVALID')
    text=re.sub(r'\s','',str(value)).replace(',','.') if rubles else str(value)
    need(re.fullmatch(r'(?:0|[1-9][0-9]*)(?:\.[0-9]{1,2})?' if rubles else r'(?:0|[1-9][0-9]*)',text),'AMOUNT_INVALID')
    out=int(Decimal(text)*100) if rubles else int(text)
    need(out<=2**53-1,'AMOUNT_RANGE_INVALID')
    return out


def unique(rows, field, code):
    result={}
    for row in rows:
        key=row.get(field);need(key is not None and key not in result,code);result[key]=row
    return result


def aggregate(snapshot, scope):
    """Independent count, backlink and exact integer accounting checks."""
    sources=unique(snapshot['legacy_visits'],'recordID','DUPLICATE_SOURCE_ID')
    visits=unique(snapshot['visits'],'recordID','DUPLICATE_VISIT_ID')
    items=unique(snapshot['visit_items'],'recordID','DUPLICATE_ITEM_ID')
    need(len(sources)==scope.expected_rows and len(visits)==scope.expected_rows,'COHORT_INCOMPLETE')
    need(all(s.get('network_id')==NETWORK and s.get('branch_id')==scope.branch_id for s in sources.values()),'SOURCE_SCOPE_CHANGED')
    target_ids=[s.get('visit_id') for s in sources.values()]
    need(all(target_ids),'PENDING_SOURCE_LINKS')
    need(len(set(target_ids))==len(sources) and set(target_ids)==set(visits),'DUPLICATE_OR_EXTRA_TARGET')
    grouped={key:[] for key in visits}
    for item in items.values():
        need(item.get('network_id')==NETWORK and item.get('visit_id') in grouped,'ITEM_SCOPE_CHANGED')
        grouped[item['visit_id']].append(item)
    source_amounts=[];native_amounts=[];source_base=[];native_base=[]
    for sid,source in sources.items():
        visit=visits[source['visit_id']]
        need(visit.get('network_id')==NETWORK and visit.get('branch_id')==scope.branch_id and visit.get('source_legacy_visit_id')==sid,'BACKLINK_MISMATCH')
        need(all(visit.get(v)==source.get(s) for v,s in [('source_key','source_key'),('source_file_sha256','source_file_sha256'),('source_content_hash','content_hash')]),'PROVENANCE_MISMATCH')
        original=source['services_json'];actual=grouped[visit['recordID']]
        need(all(ID.fullmatch(str(i.get('line_number',''))) for i in actual),'ITEM_LINE_INVALID')
        actual=sorted(actual,key=lambda i:int(i['line_number']))
        need([str(i['line_number']) for i in actual]==[str(i+1) for i in range(len(original))],'ITEM_LINES_MISMATCH')
        for a,b in zip(original,actual):
            final=amount(a.get('final_price_rub'),rubles=True);native=amount(b.get('final_amount_minor'))
            base=amount(a.get('base_price_rub'),rubles=True);native_b=amount(b.get('base_unit_price_minor'))
            need((final,base)==(native,native_b),'ITEM_AMOUNT_MISMATCH')
            source_amounts.append(final);native_amounts.append(native);source_base.append(base);native_base.append(native_b)
    need(len(items)==len(source_amounts),'EXTRA_ITEMS')
    return {'branchId':scope.branch_id,'sourceTenant':scope.tenant,'sourceRows':len(sources),'visits':len(visits),'items':len(items),
            'knownFinalAmountMinor':str(sum(x for x in native_amounts if x is not None)),
            'unknownFinalAmountCount':native_amounts.count(None),'knownBaseAmountMinor':str(sum(x for x in native_base if x is not None)),
            'unknownBaseAmountCount':native_base.count(None),'pendingSourceLinks':0,'duplicateTargets':0,'backlinkMismatches':0,'provenanceMismatches':0}


def success_result(receipt, command, actor, r):
    saved=command['envelope']
    need(receipt is not None,'RECEIPT_MISSING')
    need(all(receipt.get(k)==v for k,v in {'networkId':NETWORK,'operationKey':saved['operationKey'],'actorId':actor,'command':saved['code'],'requestHash':saved['requestHash']}.items()),'RECEIPT_CONTEXT_CHANGED')
    response=receipt.get('response') or {}
    need(receipt.get('operationState')=='succeeded' and receipt.get('operationId')==response.get('operationId'),'RECEIPT_OPERATION_CHANGED')
    finish_time(receipt.get('finishedAt'))
    need(receipt.get('status')==200 and response.get('ok') is True and isinstance(response.get('result'),dict),'RECEIPT_NOT_SUCCESSFUL')
    need(isinstance(command.get('result'),dict) and r.digest(command['result'])==r.digest(response['result']),'JOURNAL_RECEIPT_RESULT_CHANGED')
    return response['result']


def rejected_backup_result(receipt, entry, actor):
    command=entry['command'];saved=command['envelope']
    need(entry.get('reason')=='MIGRATION_BACKUP_INVALID' and command.get('attempts')==1 and
         'result' not in command and entry.get('recovery')=='private backup ownership corrected for the domain service; fresh preview required',
         'BACKUP_REJECTION_JOURNAL_CHANGED')
    need(receipt is not None and all(receipt.get(k)==v for k,v in
         {'networkId':NETWORK,'operationKey':saved['operationKey'],'actorId':actor,
          'command':saved['code'],'requestHash':saved['requestHash']}.items()),'BACKUP_REJECTION_CONTEXT_CHANGED')
    need(all(receipt.get(k)==entry['receipt'].get(k) for k in
         ('operationKey','actorId','command','requestHash','status','response')),
         'BACKUP_REJECTION_RECEIPT_CHANGED')
    response=receipt.get('response') or {}
    need(receipt.get('status')==422 and receipt.get('operationState')=='rejected' and
         receipt.get('operationId')==response.get('operationId') and response.get('ok') is False and
         response.get('error',{}).get('code')=='MIGRATION_BACKUP_INVALID' and 'result' not in response,
         'BACKUP_REJECTION_RESULT_CHANGED')
    finish_time(receipt.get('finishedAt'))


def rejected_backup_scope(entry, expected_rows, preview_hash, backup_reference):
    request=entry['command']['envelope']['request']
    need(request.get('mode')=='apply' and request.get('rows')==expected_rows and
         request.get('previewHash')==preview_hash and request.get('backupReference')==backup_reference,
         'BACKUP_REJECTION_BATCH_CHANGED')


def apply_preview_commands(batch, expected_rows, recovered=False):
    previews=batch.get('previews');selected=batch.get('applyPreview')
    expected_flags=[False,True,True] if recovered else [False,True]
    need(isinstance(previews,list) and len(previews)==len(expected_flags) and
         all(isinstance(c.get('result'),dict) and type(c.get('forApply')) is bool and
             c.get('envelope',{}).get('code')=='WF-37' and
             c['envelope'].get('request',{}).get('mode')=='preview' and
             c['envelope']['request'].get('rows')==expected_rows for c in previews) and
         [c['forApply'] for c in previews]==expected_flags and
         all(c['result']==selected for c in previews if c['forApply']) and
         batch.get('apply',{}).get('envelope',{}).get('request',{}).get('rows')==expected_rows,
         'APPLY_PREVIEW_MISSING')
    return previews


def finish_time(value):
    need(isinstance(value,str),'RECEIPT_FINISH_TIME_REQUIRED')
    try:result=datetime.fromisoformat(value.replace('Z','+00:00'))
    except ValueError:raise ValueError('RECEIPT_FINISH_TIME_INVALID') from None
    need(result.tzinfo is not None,'RECEIPT_FINISH_TIME_INVALID')
    return result


def metric_latest(timed_results, rows):
    """All receipts are verified; current metrics match the latest finished WF12."""
    latest={}
    ordered=sorted(timed_results,key=lambda pair:(finish_time(pair[0]),pair[1].get('metrics',{}).get('revision',0)))
    for finished,result in ordered:
        m=result.get('metrics',{});client=m.get('client_id')
        need(isinstance(client,str) and ID.fullmatch(client) and m.get('network_id')==NETWORK and type(m.get('revision')) is int and m['revision']>0,'METRIC_RESULT_INVALID')
        previous=latest.get(client)
        if previous:
            need(previous['recordID']==m.get('recordID'),'METRIC_ID_CHANGED')
            need(previous['revision']<=m['revision'],'METRIC_REVISION_ORDER_CHANGED')
            if previous['revision']==m['revision']:need(previous==m,'METRIC_SAME_REVISION_CHANGED')
        latest[client]=m
    current=unique(rows,'client_id','METRIC_CLIENT_DUPLICATE')
    need(set(current)==set(latest),'METRIC_CLIENT_SET_CHANGED')
    ignored={'module','createdAt','updatedAt','ownedBy','_branchIds'}
    for client,expected in latest.items():
        actual=current[client]
        need(actual.get('network_id')==NETWORK,'METRIC_NETWORK_CHANGED')
        need(all((actual.get(k) if actual.get(k)!='' else None)==(v if v!='' else None) for k,v in expected.items() if k not in ignored),'METRIC_CURRENT_READBACK_CHANGED')
    return len(latest)


def main():
    need(len(sys.argv)==1,'NO_ARGUMENTS_ALLOWED')
    need(ROOT.resolve()==ROOT and hashlib.sha256(RUNNER.read_bytes()).hexdigest()==RUNNER_SHA,'RUNNER_PIN_CHANGED')
    sys.path.insert(0,str(ROOT))
    spec=importlib.util.spec_from_file_location('frozen_branch_verifier_dependency',RUNNER)
    r=importlib.util.module_from_spec(spec);sys.modules[spec.name]=r;spec.loader.exec_module(r)
    from scripts.config.common import read_json,query
    config=read_json(ROOT/'.runtime/environment.json')
    need(all(config.get(k)==v for k,v in [('postgres_port',18962),('domain_port',18083),('corteza_port',18082)]),'CONTOUR_CHANGED')
    registry=read_json(ROOT/'config/generated/registry.json');need(str(registry['namespaceID'])==NAMESPACE,'NAMESPACE_CHANGED')
    registry_hash=r.digest(registry);files={};packs=[];commands={};rejected_commands={}
    for branch,tenant,count in SCOPES:
        scope=r.Scope.for_branch(branch);need(scope.tenant==tenant and scope.expected_rows==count,'SCOPE_CHANGED')
        folder=ROOT/'.runtime'/f'visit-materialization-{tenant}-ux-v2-20260928'
        manifest,mhash=private_json(folder/'manifest.json');state,jhash=private_json(folder/'journal.json')
        files[folder/'manifest.json']=mhash;files[folder/'journal.json']=jhash
        need(state.get('complete') is True,'JOURNAL_NOT_COMPLETE')
        need(state.get('scope')==scope.context() and state.get('manifestHash')==manifest.get('manifestHash'),'JOURNAL_CONTEXT_CHANGED')
        r.check_manifest(manifest,scope,manifest['manifestHash'],state['actorId'])
        need(isinstance(state.get('batches'),dict) and isinstance(state.get('metrics'),dict),'JOURNAL_INVALID')
        packs.append({'scope':scope,'manifest':manifest,'state':state})
    # One MVCC statement for all three cohorts, using the frozen branch-only SQL.
    sql='SELECT json_build_object('+','.join("'"+p['scope'].branch_id+"',("+r.snapshot_sql(registry,p['scope'])+")" for p in packs)+')'
    raw=json.loads(query(r.readonly_sql(sql,'epilaniya-visits-snapshot-v2')))
    for p in packs:
        scope,state=p['scope'],p['state']
        snapshot={h:[r.prior.decode(row,registry['modules'][h]['fields']) for row in raw[scope.branch_id][h]] for h in r.HANDLES}
        inv=r.inventory(snapshot,scope);r.check_sources(inv,p['manifest'],state)
        need(state['sourceIds']==[s['recordID'] for s in inv['sources']],'JOURNAL_SOURCE_IDS_CHANGED')
        p.update(snapshot=snapshot,inv=inv,summary=aggregate(snapshot,scope))
        batches=state['batches'];expected_batches=[str(i) for i in range((scope.expected_rows+r.BATCH_SIZE-1)//r.BATCH_SIZE)]
        source_revisions={source['id']:source['revision'] for source in p['manifest']['sources']}
        need(len(source_revisions)==scope.expected_rows,'MANIFEST_SOURCE_REVISIONS_CHANGED')
        need(set(batches)==set(expected_batches),'BATCH_SET_CHANGED')
        for number in expected_batches:
            batch=batches[number];offset=int(number)*r.BATCH_SIZE
            need(batch.get('verified') is True and batch.get('ids')==state['sourceIds'][offset:offset+r.BATCH_SIZE] and 'apply' in batch and 'applyPreview' in batch,'BATCH_NOT_VERIFIED')
            apply=batch['apply'];preview=batch['applyPreview']
            expected_rows=[{'legacyVisitId':source_id,'expectedRevision':source_revisions[source_id]} for source_id in batch['ids']]
            previews=apply_preview_commands(batch,expected_rows,scope.branch_id==SCOPES[0][0] and number=='0')
            need([v['legacyVisitId'] for v in preview['visits']]==batch['ids'],'PREVIEW_BATCH_IDS_CHANGED')
            need([v['legacyVisitId'] for v in apply['envelope']['request']['rows']]==batch['ids'],'APPLY_BATCH_IDS_CHANGED')
            for command in (*previews,apply):
                r.validate_command(command,state,scope);key=command['envelope']['operationKey'];need(key not in commands and key not in rejected_commands,'OPERATION_KEY_DUPLICATE')
                commands[key]=(command,state['actorId'])
            need(apply['envelope']['request'].get('previewHash')==preview['previewHash'],'APPLY_PREVIEW_HASH_CHANGED')
            rejected=batch.get('rejectedApplies',[])
            need(isinstance(rejected,list),'REJECTED_APPLIES_INVALID')
            if rejected:need(scope.branch_id==SCOPES[0][0] and number=='0' and len(rejected)==1,'UNEXPECTED_REJECTED_APPLY')
            for entry in rejected:
                command=entry['command'];r.validate_command(command,state,scope)
                rejected_backup_scope(entry,expected_rows,preview['previewHash'],state['backup']['reference'])
                key=command['envelope']['operationKey'];need(key not in commands and key not in rejected_commands,'OPERATION_KEY_DUPLICATE')
                rejected_commands[key]=(entry,state['actorId'])
        clients=sorted({v['client_id'] for v in inv['imported'].values() if v.get('client_id')},key=int)
        need(state.get('metricClientIds')==clients and set(state['metrics'])==set(clients),'METRIC_SCOPE_CHANGED')
        for client,command in state['metrics'].items():
            need(command.get('verified') is True and command['envelope']['request'].get('clientId')==client,'METRIC_NOT_VERIFIED')
            r.validate_command(command,state,scope);key=command['envelope']['operationKey'];need(key not in commands and key not in rejected_commands,'OPERATION_KEY_DUPLICATE')
            commands[key]=(command,state['actorId'])
        p['summary']['metricReceipts']=len(clients)
    need(len(rejected_commands)==1,'BACKUP_REJECTION_MISSING')
    keys=list(commands)+list(rejected_commands);clients=sorted({c for p in packs for c in p['state']['metricClientIds']},key=int)
    need(all(KEY.fullmatch(k) for k in keys) and all(ID.fullmatch(c) for c in clients),'SQL_IDS_INVALID')
    m=registry['modules']['client_metrics'];need(re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*',m['table']) and ID.fullmatch(str(m['moduleID'])),'METRIC_MODULE_INVALID')
    quoted_keys=','.join("'"+k+"'" for k in keys);quoted_clients=','.join("'"+c+"'" for c in clients) or "''"
    operation_module=registry['modules']['business_operations']
    need(re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*',operation_module['table']) and ID.fullmatch(str(operation_module['moduleID'])),'OPERATION_MODULE_INVALID')
    receipt_query=("SELECT coalesce(json_agg(json_build_object('networkId',c.network_id::text,'operationKey',c.operation_key,'actorId',c.actor_id::text,'command',c.command,'requestHash',c.request_hash,'status',c.status,'response',c.response,'operationId',o.id::text,'operationState',o.\"values\"->'state'->>0,'finishedAt',o.\"values\"->'finished_at'->>0)),'[]'::json) "
                   + 'FROM epilaniya_command_receipts c LEFT JOIN "'+operation_module['table']+'" o ON o.id=c.operation_id AND o.rel_module='+str(operation_module['moduleID'])+' AND o.rel_namespace='+NAMESPACE+" AND o.deleted_at IS NULL AND o.\"values\"->'network_id'->>0='"+NETWORK+"' WHERE c.network_id="+NETWORK+" AND c.operation_key IN ("+quoted_keys+")")
    metric_query=("SELECT coalesce(json_agg(json_build_object('id',id::text,'revision',revision,'values',\"values\")),'[]'::json) FROM \""+m['table']+"\" WHERE rel_module="+str(m['moduleID'])+" AND rel_namespace="+NAMESPACE+" AND deleted_at IS NULL AND \"values\"->'network_id'->>0='"+NETWORK+"' AND \"values\"->'client_id'->>0 IN ("+quoted_clients+")")
    sql="SELECT json_build_object('receipts',("+receipt_query+"),'metrics',("+metric_query+"))"

    proof=json.loads(query(r.readonly_sql(sql,'epilaniya-visits-metrics-v2')))
    receipts=unique(proof['receipts'],'operationKey','DUPLICATE_RECEIPT');need(set(receipts)==set(commands)|set(rejected_commands),'RECEIPT_SET_CHANGED')
    results={key:success_result(receipts[key],command,actor,r) for key,(command,actor) in commands.items()}
    for key,(entry,actor) in rejected_commands.items():rejected_backup_result(receipts[key],entry,actor)
    for p in packs:
        for batch in p['state']['batches'].values():
            r.readback(p['snapshot'],p['inv'],batch['applyPreview'],results[batch['apply']['envelope']['operationKey']],p['scope'])
    metrics=[r.prior.decode(row,m['fields']) for row in proof['metrics']]
    unique_metrics=metric_latest([(receipts[k]['finishedAt'],results[k]) for k,(c,_) in commands.items() if c['envelope']['code']=='WF-12'],metrics)
    for path,expected in files.items():need(private_json(path)[1]==expected,'JOURNAL_CHANGED_DURING_READBACK')
    need(r.digest(read_json(ROOT/'config/generated/registry.json'))==registry_hash,'REGISTRY_CHANGED_DURING_READBACK')
    for p in packs:r.check_manifest(p['manifest'],p['scope'],p['manifest']['manifestHash'],p['state']['actorId'])
    summaries=[p['summary'] for p in packs]
    print(json.dumps({'complete':True,'scope':'three-fixed-source-cohorts','branches':summaries,'verifiedSources':sum(x['sourceRows'] for x in summaries),'verifiedItems':sum(x['items'] for x in summaries),'knownFinalAmountMinor':str(sum(int(x['knownFinalAmountMinor']) for x in summaries)),'verifiedReceipts':len(receipts),'verifiedSuccessfulReceipts':len(commands),'verifiedRejectedReceipts':len(rejected_commands),'verifiedMetricReceipts':sum(x['metricReceipts'] for x in summaries),'uniqueCurrentMetrics':unique_metrics,'proofHash':r.digest({'summaries':summaries,'journalHashes':{str(k):v for k,v in files.items()},'receiptHashes':{k:r.digest(v) for k,v in receipts.items()}}),'apiCalls':0,'businessWrites':0},sort_keys=True))

if __name__=='__main__':
    try:main()
    except Exception as error:
        code=str(error) if re.fullmatch(r'[A-Z][A-Z0-9_]+',str(error)) else 'FINAL_CHECK_FAILED_PRIVATE_DIAGNOSTIC_REQUIRED'
        print(json.dumps({'complete':False,'code':code}),file=sys.stderr);raise SystemExit(1) from None
