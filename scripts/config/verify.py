#!/usr/bin/env python3
"""Check actual native definitions, DAL mappings, routes and inactive setup data."""
import datetime
from common import *

def main():
    r=read_json(REGISTRY);b=read_json(BLUEPRINT);ns=r['namespaceID'];errors=[];field_count=0
    def check(test,message):
        if not test:errors.append(message)
    check(len(r['modules'])==86,'Expected 86 modules')
    tables=set()
    for source in b['module_definitions']:
        h=source['handle'];m=r['modules'][h];native=api(f"/compose/namespace/{ns}/module/{m['moduleID']}")
        check(not native.get('issues'),h+': DAL issues')
        check(native['handle']==h,h+': incorrect handle')
        check(native['config']['dal']['ident']==m['table'],h+': table mapping mismatch')
        check(len(native['fields'])==len(source['fields']),h+': field count mismatch')
        field_count+=len(native['fields']);fields={f['name']:f for f in native['fields']};tables.add(m['table'])
        for expected in source['fields']:
            f=fields.get(expected['name']);check(bool(f),h+': missing '+expected['name'])
            if not f:continue
            check(f['kind']==expected['corteza_kind'],h+'.'+f['name']+': native kind mismatch')
            if expected.get('reference'):check(f['options'].get('moduleID')==r['modules'][expected['reference']]['moduleID'],h+'.'+f['name']+': broken native reference')
            check(f['isMulti']==expected.get('multi',False),h+'.'+f['name']+': cardinality mismatch')
    check(field_count==sum(len(m['fields']) for m in b['module_definitions']),'Field count does not match the blueprint')
    for table in tables:check(query("SELECT to_regclass('"+table+"') IS NOT NULL")=='t','Missing table '+table)
    triggers=api('/automation/triggers/?limit=300&disabled=1')['set'];wf_count=0
    for code,w in r['workflows'].items():
        native=api('/automation/workflows/'+w['workflowID']);wf_count+=1
        check(native.get('enabled') and not native.get('issues'),code+': not enabled or compile issues')
        check(native.get('runAs','0')=='0',code+': unexpected privileged runAs')
        check(any(t['workflowID']==w['workflowID'] and t['enabled'] and t['eventType']=='onManual' for t in triggers),code+': missing enabled native trigger')
    check('WF-34' in r['workflows'] and any(w['code']=='WF-34' for w in b['workflows']),'WF-34 is missing')
    check(wf_count==len(b['workflows'])==34,'Expected 34 workflows')
    pages=api(f'/compose/namespace/{ns}/page/?limit=300')['set'];layouts=0
    for p in pages:
        if not p['blocks']:continue
        ll=api(f"/compose/namespace/{ns}/page/{p['pageID']}/layout/")['set'];layouts+=len(ll)
        check(bool(ll),p['handle']+': missing layout')
    check(len(pages)==186,'Expected 186 native pages');check(layouts==173,'Expected 173 content layouts')
    seed=read_json(ROOT/'config/seed/setup-records.json')
    def scalar(h,id,k):
        raw=query(f"SELECT values FROM {r['modules'][h]['table']} WHERE id={id}")
        if not raw:return None
        row=json.loads(raw);return next(iter(row.get(k,[])),None)
    check(scalar('networks',seed['networkID'],'active') is False,'Setup network is missing or active')
    for key,id in seed['draftRules'].items():check(scalar(key.split(':')[0],id,'publication_state')=='draft','Setup rule is missing or published: '+key)
    for key,id in seed['connections'].items():check(scalar('integration_connections',id,'enabled') is False,'Setup provider record is missing or enabled: '+key)
    report={'checkedAt':datetime.datetime.now(datetime.timezone.utc).isoformat(),'passed':not errors,'modules':len(r['modules']),'fields':field_count,'dedicatedTables':len(tables-{'compose_record'}),'workflows':wf_count,'roles':len(r['roles']),'nativePages':len(pages),'nativeLayouts':layouts,'draftRules':len(seed['draftRules']),'disabledConnections':len(seed['connections']),'errors':errors}
    write_json(ROOT/'config/generated/configuration-proof.json',report);print(json.dumps(report,ensure_ascii=False,indent=2));assert not errors
if __name__=='__main__':main()
