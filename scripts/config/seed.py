#!/usr/bin/env python3
"""Seed inactive setup network, draft rules, disabled provider connections and UI metadata."""
import copy, subprocess
from common import *
from generate import ROLES, allowed_role

def main():
    r=read_json(REGISTRY);b=read_json(BLUEPRINT);ns=r['namespaceID'];seed={};cache={}
    def records(h):
        if h not in cache:
            table=r['modules'][h]['table'];mid=r['modules'][h]['moduleID']
            raw=query(f"SELECT coalesce(json_agg(json_build_object('id',id::text,'values',values)), '[]'::json) FROM {table} WHERE rel_module={mid} AND deleted_at IS NULL")
            cache[h]=json.loads(raw)
        return cache[h]
    def scalar(row,name):return next(iter(row['values'].get(name,[])),None)
    def ensure(h,values,key):
        existing=next((row for row in records(h) if all(str(scalar(row,k))==str(values[k]) for k in key)),None)
        if existing and not h.startswith('ui_'):return existing['id']
        fields={f['name']:f for f in r['modules'][h]['fields']};payload=[]
        for name,value in values.items():
            f=fields[name]
            if f.get('json_encoded'):value=json.dumps(value,ensure_ascii=False,separators=(',',':'))
            if isinstance(value,bool):value='1' if value else '0'
            vv=value if f.get('multi') else [value]
            for i,v in enumerate(vv):payload.append({'name':name,'value':str(v),'place':i})
        path=f"/compose/namespace/{ns}/module/{r['modules'][h]['moduleID']}/record/"
        if existing:
            def canonical(k,v):
                if fields[k].get('json_encoded'):
                    try:return json.loads(v)
                    except (ValueError,TypeError):return v
                return str(v)
            if all(canonical(v['name'],scalar(existing,v['name']))==canonical(v['name'],v['value']) for v in payload):return existing['id']
            old=api(path+existing['id']);data={'values':payload}
            if old.get('updatedAt'):data['updatedAt']=old['updatedAt']
            row=api(path+existing['id'],'POST',data)
        else:row=api(path,'POST',{'values':payload})
        cache.pop(h,None)
        return row['recordID']
    network=ensure('networks',{'code':'EPILANIYA_SETUP','name':'Эпилания — настройка','base_currency':'RUB','timezone':'UTC','active':False},['code']);seed['networkID']=network
    # UTC is a technical placeholder on this inactive setup network, not a chosen branch timezone.
    drafts=[('booking_policies','booking','Правила записи',{}),('sales_policies','sales','Правила долга и рассрочки',{'block_new_sale_on_network_debt':True}),('accounting_policies','accounting','Продажи, выручка и возврат',{}),('attribution_policies','first_client_source','Первый источник клиента',{'method':'first_client_source'}),('attribution_policies','sale_source','Источник конкретной продажи',{'method':'sale_source'}),('motivation_schemes','motivation','Мотивация сотрудников',{})]
    drafts += [('automation_rules',kind,title,{'kind':kind}) for kind,title in [('inactive_client','Потерянный клиент'),('product_ending','Заканчивается абонемент'),('debtor','Должник'),('unconfirmed_visit','Неподтверждённая запись'),('category','Категория клиента')]]
    seed['draftRules']={}
    for h,key,title,extra in drafts:
        values={'network_id':network,'policy_key':key,'version':1,'publication_state':'draft','name':title,**extra}
        seed['draftRules'][h+':'+key]=ensure(h,values,['network_id','policy_key','version'])
    # Providers are catalog entries; connections are disabled and hold references only.
    module=(ROOT/'modules/integrations/providers.mjs').as_uri()
    definitions=json.loads(subprocess.check_output(['node','--input-type=module','-e',f'import {{PROVIDER_DEFINITIONS,CONNECTION_TEMPLATES}} from {json.dumps(module)}; process.stdout.write(JSON.stringify({{definitions:PROVIDER_DEFINITIONS,templates:CONNECTION_TEMPLATES}}));'],text=True))
    seed['providers']={};seed['connections']={}
    for key,template in definitions['templates'].items():
        definition=definitions['definitions'][key]
        capabilities={k:definition.get(k,[]) for k in ['operations','events','lookups']};capabilities['configured']=False
        provider=ensure('providers',{'network_id':network,'code':key,'name':definition['name'],'kind':definition['kind'],'adapter_key':key,'capabilities_json':capabilities,'active':True},['network_id','code'])
        values={'network_id':network,'provider_id':provider,**copy.deepcopy(template)}
        values['external_account_id']='__NOT_CONFIGURED__';values['enabled']=False
        values={k:v for k,v in values.items() if k in {f['name'] for f in r['modules']['integration_connections']['fields']}}
        seed['providers'][key]=provider;seed['connections'][key]=ensure('integration_connections',values,['provider_id','external_account_id'])
    # Native metadata stays API-addressable for a future frontend without React now.
    seed['views']={};seed['actions']={}
    components={'String':'TextField','Number':'NumberField','Bool':'BooleanField','Select':'SelectField','Record':'RecordSelect','User':'UserSelect','DateTime':'DateTimeField','File':'FileField'}
    for m in b['module_definitions']:
        h=m['handle'];columns=[f['name'] for f in m['fields'] if f['name'] not in ['network_id','content_hash','published_by','published_at']][:7]
        view=ensure('ui_views',{'network_id':network,'code':h,'name':m['label'],'module_handle':h,'kind':'form','component_key':'MetadataRecordForm','columns_json':columns,'filters_json':{},'sort_json':{'field':'createdAt','direction':'desc'},'layout_json':{'nativeListPageID':r['pages']['list-'+h],'nativeRecordPageID':r['pages']['record-'+h]},'allowed_role_ids_json':list(r['roles'].values()),'active':True},['network_id','code']);seed['views'][h]=view
        for i,f in enumerate(m['fields']):
            ensure('ui_fields',{'network_id':network,'view_id':view,'field_name':f['name'],'component_key':'JSONField' if f.get('json_encoded') else components[f['corteza_kind']],'label':f['label'],'sort_order':i,'visible_when_json':{},'readonly_when_json':{'commandOnly':m['write_mode'] not in ['crud','config'],'readOnly':f['read_only'],'serverAuthoritative':True},'format_json':{'logicalType':f['logical_type'],'precision':f.get('precision'),'multi':f.get('multi',False),'reference':f.get('reference'),'required':f['required'],'requiredOnPublish':f['required_on_publish']}},['view_id','field_name'])
    contracts_path=ROOT/'config/generated/action-contracts.json'
    subprocess.run(['node',str(ROOT/'scripts/sync-action-contracts.mjs'),'--export-only'],check=True)
    action_contracts=read_json(contracts_path)
    for w in b['workflows']:
        view=seed['views'][w['modules'][0]]
        role_ids=[rid for h,rid in r['roles'].items() if allowed_role(h,w)]
        rid=ensure('ui_actions',{'network_id':network,'code':w['code'],'name':w['title'],'view_id':view,'kind':'workflow','target_key':w['handle'],'input_schema_json':action_contracts[w['code']],'allowed_role_ids_json':role_ids,'visible_when_json':{},'requires_reason':w['code'] in ['WF-11','WF-16','WF-18','WF-31','WF-34']},['network_id','code']);seed['actions'][w['code']]=rid
    write_json(ROOT/'config/seed/setup-records.json',seed)
    print(f"Seeded inactive setup network, {len(seed['draftRules'])} draft rules, {len(seed['connections'])} disabled connections, {len(seed['views'])} metadata views, {sum(len(m['fields']) for m in b['module_definitions'])} field mappings, {len(seed['actions'])} action mappings.")
if __name__=='__main__':main()
