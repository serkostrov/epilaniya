#!/usr/bin/env python3
"""Initial native bootstrap; existing installations use targeted migrations."""
import argparse, copy
from common import *
from generate import ROLES, native_field, workflow, allowed_role

RETAIL_BASE_FIELDS=('network_id','code','name','price_minor','branch_ids','active')
RETAIL_METADATA_FIELDS=(
    'source_category_tenant','source_category_id','source_category_name',
    'receipt_name','sku','barcode','sale_unit','writeoff_unit',
    'writeoff_per_sale_unit','net_mass_g',
)
RETAIL_METADATA_TYPES=('S','S','S','S','S','S','S','S','Q','N')
RETAIL_METADATA_KINDS=('String',)*8+('Number',)*2

def retail_definition(b):
    m=next((m for m in b['module_definitions'] if m['handle']=='retail_items'),None)
    if not m or tuple(f['name'] for f in m['fields'])!=RETAIL_BASE_FIELDS+RETAIL_METADATA_FIELDS:
        raise RuntimeError('retail_items blueprint field set is not the approved metadata gate')
    if any(f['required'] or not f['read_only'] or f['logical_type']!=logical or f['corteza_kind']!=kind
           for f,logical,kind in zip(m['fields'][len(RETAIL_BASE_FIELDS):],RETAIL_METADATA_TYPES,RETAIL_METADATA_KINDS)):
        raise RuntimeError('retail_items metadata must be optional, inert and read-only')
    if m['fields'][0].get('reference')!='networks' or not m['fields'][0]['read_only'] or m['fields'][4].get('reference')!='branches' or not m['fields'][4].get('multi'):
        raise RuntimeError('retail_items network and branch references changed')
    return m

def retail_registry_fields(m, native_fields, registered_fields, *, fresh=False):
    expected=[f['name'] for f in m['fields']]
    names=[f['name'] for f in native_fields]
    if len(names)!=len(set(names)) or set(names)!=set(expected):
        raise RuntimeError('retail_items native field readback differs from blueprint')
    by_name={f['name']:f for f in native_fields}
    for f in registered_fields:
        if f['name'] not in by_name:
            raise RuntimeError('retail_items registered field missing from native readback: '+f['name'])
        actual=by_name[f['name']]
        if fresh and 'fieldID' not in f:
            continue
        if str(actual.get('fieldID'))!=str(f.get('fieldID')):
            raise RuntimeError('retail_items existing native field ID changed: '+f['name'])
    for f in m['fields']:
        actual=by_name[f['name']]
        if actual.get('kind')!=f['corteza_kind'] or not str(actual.get('fieldID','')).isdigit() or int(actual['fieldID'])<=0:
            raise RuntimeError('retail_items native field kind/ID invalid: '+f['name'])
        if f['name'] in RETAIL_METADATA_FIELDS and (actual.get('isRequired') or actual.get('isMulti')):
            raise RuntimeError('retail_items metadata native field is not optional scalar: '+f['name'])
        if f['name'] in RETAIL_METADATA_FIELDS and f['corteza_kind']=='Number' and str((actual.get('options') or {}).get('precision'))!=str(f['precision']):
            raise RuntimeError('retail_items metadata native precision mismatch: '+f['name'])
    if by_name['branch_ids'].get('isMulti') is not True:
        raise RuntimeError('retail_items native branch reference is not multi-valued')
    if len({str(f['fieldID']) for f in native_fields})!=len(native_fields):
        raise RuntimeError('retail_items native field IDs are not unique')
    return [{**copy.deepcopy(f),'fieldID':str(by_name[f['name']]['fieldID'])} for f in m['fields']]

def upsert(path, existing, payload, id_key, method='POST'):
    if existing:
        payload=copy.deepcopy(payload)
        if existing.get('updatedAt'):payload['updatedAt']=existing['updatedAt']
        return api(path+existing[id_key],method,payload)
    return api(path,'POST',payload)

def roles(r):
    found={x['handle']:x for x in api('/system/roles/?limit=200')['set']}
    for h,name in ROLES.items():
        row=found.get(h) or api('/system/roles/','POST',{'handle':h,'name':name,'meta':{}})
        r['roles'][h]=row['roleID']
    write_json(REGISTRY,r)

def modules(r,b, *, fresh_registry=False):
    found={x['slug']:x for x in api('/compose/namespace/?limit=200')['set']}
    ns=found.get(b['namespace_handle']) or api('/compose/namespace/','POST',{'name':'Эпилания','slug':b['namespace_handle'],'enabled':True,'meta':{}})
    r['namespaceID']=ns['namespaceID'];write_json(REGISTRY,r)
    query((ROOT/'config/generated/schema.sql').read_text())
    path=f"/compose/namespace/{r['namespaceID']}/module/"
    found={x['handle']:x for x in api(path+'?limit=200')['set']}
    # Native links require existing module IDs, hence all modules first.
    for m in b['module_definitions']:
        h=m['handle'];data={'handle':h,'name':m['label'],'meta':{},'config':{'dal':{'ident':r['modules'][h]['table']}},'fields':[]}
        row=found.get(h) or api(path,'POST',data)
        r['modules'][h]['moduleID']=row['moduleID']
    write_json(REGISTRY,r)
    for m in b['module_definitions']:
        h=m['handle'];old=api(path+r['modules'][h]['moduleID']);fields={f['name']:f for f in old['fields']}
        data={'handle':h,'name':m['label'],'meta':{},'config':{'dal':{'ident':r['modules'][h]['table']},'recordRevisions':{'enabled':False}},'fields':[]}
        for f in m['fields']:
            nf=native_field(f,r)
            if f['name'] in fields:nf['fieldID']=fields[f['name']]['fieldID']
            data['fields'].append(nf)
        row=upsert(path,old,data,'moduleID')
        if row.get('issues'):raise RuntimeError(h+': '+json.dumps(row['issues']))
        if h=='retail_items':
            r['modules'][h]['fields']=retail_registry_fields(retail_definition(b),row['fields'],r['modules'][h]['fields'],fresh=fresh_registry)
        else:
            ids={f['name']:f['fieldID'] for f in row['fields']}
            for f in r['modules'][h]['fields']:f['fieldID']=ids[f['name']]
        print('module',h,len(row['fields']),flush=True)
    write_json(REGISTRY,r)

def retail_metadata(r,b):
    """Provision only inert retail metadata, then persist verified native IDs."""
    m=retail_definition(b);h=m['handle'];mapped=r['modules'][h]
    if not r.get('namespaceID') or not mapped.get('moduleID') or not mapped.get('table'):
        raise RuntimeError('retail_items must already be natively provisioned')
    registered=mapped['fields'];registered_names=tuple(f['name'] for f in registered)
    if registered_names not in (RETAIL_BASE_FIELDS,RETAIL_BASE_FIELDS+RETAIL_METADATA_FIELDS):
        raise RuntimeError('retail_items registry has unexpected fields')
    if any(not str(f.get('fieldID','')).isdigit() or int(f['fieldID'])<=0 for f in registered):
        raise RuntimeError('retail_items registry has no verified native field IDs')
    if not r.get('roles') or any(not str(rid).isdigit() or int(rid)<=0 for rid in r['roles'].values()):
        raise RuntimeError('native role IDs are missing; cannot deny field updates')
    path=f"/compose/namespace/{r['namespaceID']}/module/"
    old=api(path+str(mapped['moduleID']))
    if str(old.get('moduleID'))!=str(mapped['moduleID']) or old.get('handle')!=h:
        raise RuntimeError('retail_items native module identity mismatch')
    live_fields=old.get('fields',[]);live_names=[f['name'] for f in live_fields]
    if len(live_names)!=len(set(live_names)) or not set(RETAIL_BASE_FIELDS)<=set(live_names) or not set(live_names)<=set(RETAIL_BASE_FIELDS+RETAIL_METADATA_FIELDS):
        raise RuntimeError('retail_items native module has unexpected fields')
    live={f['name']:f for f in live_fields}
    for f in registered:
        if f['name'] not in live or str(live[f['name']].get('fieldID'))!=str(f['fieldID']):
            raise RuntimeError('retail_items registry/native field ID mismatch: '+f['name'])
    config=old.get('config') or {}
    if (config.get('dal') or {}).get('ident')!=mapped['table']:
        raise RuntimeError('retail_items native DAL table differs from registry')
    data={'handle':h,'name':m['label'],'meta':copy.deepcopy(old.get('meta') or {}),'config':copy.deepcopy(config),'fields':[]}
    for f in m['fields']:
        nf=native_field(f,r)
        if f['name'] in live:
            if live[f['name']].get('kind')!=f['corteza_kind']:
                raise RuntimeError('retail_items native field kind mismatch: '+f['name'])
            nf['fieldID']=live[f['name']]['fieldID']
        data['fields'].append(nf)
    row=upsert(path,old,data,'moduleID')
    if row.get('issues'):raise RuntimeError(h+': '+json.dumps(row['issues']))
    readback=api(path+str(mapped['moduleID']))
    if str(readback.get('moduleID'))!=str(mapped['moduleID']) or readback.get('handle')!=h:
        raise RuntimeError('retail_items native module changed during provision')
    fields=retail_registry_fields(m,readback['fields'],registered)
    ns=r['namespaceID'];mid=mapped['moduleID']
    for rid in r['roles'].values():
        grant(rid,[rule(rid,f"corteza::compose:module-field/{ns}/{mid}/{f['fieldID']}",'record.value.update','deny')
                   for f in fields if f['name'] in RETAIL_METADATA_FIELDS])
    mapped['fields']=fields
    write_json(REGISTRY,r)
    print('retail_metadata',len(RETAIL_METADATA_FIELDS),flush=True)

def workflows(r,b):
    found={x['handle']:x for x in api('/automation/workflows/?limit=200&disabled=1')['set']}
    triggers=api('/automation/triggers/?limit=200&disabled=1')['set']
    for w in b['workflows']:
        payload=workflow(w,config()['domain_workflow_secret'])
        row=upsert('/automation/workflows/',found.get(w['handle']),payload,'workflowID','PUT')
        if row.get('issues'):raise RuntimeError(w['code']+': '+json.dumps(row['issues']))
        wid=row['workflowID'];r['workflows'][w['code']]['workflowID']=wid
        existing=next((t for t in triggers if t['workflowID']==wid and t['eventType']=='onManual'),None)
        t=upsert('/automation/triggers/',existing,{'workflowID':wid,'workflowStepID':'10','enabled':True,'resourceType':'compose:page','eventType':'onManual','meta':{'description':w['title'],'visual':{}},'constraints':[{'name':'namespace.slug','op':'eq','values':[b['namespace_handle']]}],'input':{},'ownedBy':'0'},'triggerID','PUT')
        r['workflows'][w['code']]['triggerID']=t['triggerID']
        print('workflow',w['code'],flush=True)
    write_json(REGISTRY,r)

def access(r,b):
    ns=r['namespaceID'];known=api('/system/roles/?limit=200')['set'];auth=next(x['roleID'] for x in known if x['handle']=='authenticated')
    # Bootstrap execute rights once. A configuration re-apply must not overwrite
    # the live role/action matrix edited with native Corteza permissions.
    seeded=set(json.loads(query("SELECT coalesce(json_agg(DISTINCT resource), '[]'::json) FROM rbac_rules WHERE operation='execute' AND resource LIKE 'corteza::automation:workflow/%'")))
    seed_execute={w['code'] for w in b['workflows'] if r['workflows'][w['code']].get('executePolicySource')!='corteza' and 'corteza::automation:workflow/'+r['workflows'][w['code']]['workflowID'] not in seeded}
    # Remove the inherited all-record read grant for this namespace. Context role
    # permissions have priority and selectively grant records for exact live users.
    deny=[rule(auth,f'corteza::compose:record/{ns}/*/*','read','deny'),rule(auth,'corteza::automation:workflow/*','execute','deny')]
    for op in ['export','modules.export','charts.export']:deny.append(rule(auth,f'corteza::compose:namespace/{ns}',op,'deny'))
    for op in ['workflow.create','workflows.search','triggers.search','sessions.search']:deny.append(rule(auth,'corteza::automation/',op,'deny'))
    grant(auth,deny)
    manager=r['roles']['epilaniya-manager'];configurator=r['roles']['epilaniya-configurator']
    for handle,rid in r['roles'].items():
        rules=[rule(rid,f'corteza::compose:page/{ns}/*','page-layouts.search')]
        for op in ['read','modules.search','pages.search']:rules.append(rule(rid,f'corteza::compose:namespace/{ns}',op))
        for m in b['module_definitions']:
            mid=r['modules'][m['handle']]['moduleID'];module=f'corteza::compose:module/{ns}/{mid}';record=f'corteza::compose:record/{ns}/{mid}/*'
            for op in ['read','records.search']:rules.append(rule(rid,module,op))
            rules.append(rule(rid,module,'record.create','deny'))
            for op in ['update','delete']:rules.append(rule(rid,record,op,'deny'))
            # Roles receive no blanket record read; sync-scopes creates user context.
            for f in r['modules'][m['handle']]['fields']:
                res=f"corteza::compose:module-field/{ns}/{mid}/{f['fieldID']}"
                rules.append(rule(rid,res,'record.value.update','deny'))
                sensitive=(m['handle']=='legacy_visits' and f['name']=='operator_correction_json') or (m['handle'] in ['payroll_lines','payroll_runs','employee_motivation','motivation_components'] and handle not in ['epilaniya-manager','epilaniya-accountant','epilaniya-configurator','epilaniya-owner','epilaniya-system']) or (f['name'] in ['secret_ref','request_json','response_json'] and handle not in ['epilaniya-manager','epilaniya-configurator','epilaniya-owner','epilaniya-system'])
                if sensitive:rules.append(rule(rid,res,'record.value.read','deny'))
        for w in b['workflows']:
            res='corteza::automation:workflow/'+r['workflows'][w['code']]['workflowID']
            for op in ['read','update','delete','triggers.manage','sessions.manage']:rules.append(rule(rid,res,op,'deny'))
            allowed=allowed_role(handle,w)
            # Common roles combine their explicit grants; authenticated is the
            # lower-priority deny fallback. A deny on another common role would
            # incorrectly disable system+integration and other valid combinations.
            if w['code'] in seed_execute:
                rules.append(rule(rid,res,'execute','allow' if allowed else 'inherit'))
        grant(rid,rules)
        print('access',handle,len(rules),flush=True)
    for w in b['workflows']:r['workflows'][w['code']]['executePolicySource']='corteza'
    write_json(REGISTRY,r)

def pages(r,b):
    ns=r['namespaceID'];path=f'/compose/namespace/{ns}/page/'
    found={x['handle']:x for x in api(path+'?limit=300')['set']};r.setdefault('pages',{})
    groups={}
    for i,group in enumerate(dict.fromkeys(m['group'] for m in b['module_definitions'])):
        h='group-'+str(i+1)
        p=upsert(path,found.get(h),{'handle':h,'title':group,'visible':True,'weight':i,'selfID':'0','moduleID':'0','blocks':[],'config':{},'meta':{}},'pageID');groups[group]=p['pageID'];r['pages'][h]=p['pageID']
    for i,m in enumerate(b['module_definitions']):
        h=m['handle'];mid=r['modules'][h]['moduleID'];cols=[f['name'] for f in m['fields'] if f['name'] not in ['network_id','content_hash','published_by','published_at','version']][:7]
        editable=m['write_mode'] in ['config','crud']
        blocks=[{'blockID':'1','kind':'RecordList','title':'','options':{'moduleID':mid,'fields':[{'name':x} for x in cols],'perPage':25,'presort':'createdAt DESC','hideRecordEditButton':not editable,'hideRecordCloneButton':True,'hideRecordDeleteButton':True,'hideAddButton':not editable,'allowExport':False,'selectable':False},'xywh':[0,0,48,20]}]
        lp=upsert(path,found.get('list-'+h),{'handle':'list-'+h,'title':m['label'],'visible':True,'weight':i,'selfID':groups[m['group']],'moduleID':'0','blocks':blocks,'config':{},'meta':{}},'pageID')
        r['pages']['list-'+h]=lp['pageID'];ensure_layout(ns,lp,False)
        chunks=[m['fields'][x:x+10] for x in range(0,len(m['fields']),10)]
        blocks=[{'blockID':str(j+1),'kind':'Record','title':'','options':{'fields':[{'name':f['name']} for f in ff],'horizontalFieldLayout':False},'xywh':[(j%2)*24,(j//2)*30,24,30]} for j,ff in enumerate(chunks)]
        rp=upsert(path,found.get('record-'+h),{'handle':'record-'+h,'title':m['label'],'visible':False,'selfID':lp['pageID'],'moduleID':mid,'blocks':blocks,'config':{},'meta':{}},'pageID')
        r['pages']['record-'+h]=rp['pageID'];ensure_layout(ns,rp,editable)
    buttons=[{'label':w['title'],'workflowID':r['workflows'][w['code']]['workflowID'],'stepID':'10','resourceType':'compose:page','enabled':True} for w in b['workflows']]
    p=upsert(path,found.get('operations'),{'handle':'operations','title':'Операции','visible':True,'weight':-1,'selfID':'0','moduleID':'0','blocks':[{'blockID':'1','kind':'Automation','title':'','options':{'buttons':buttons,'sealed':True},'xywh':[0,0,48,28]}],'config':{},'meta':{}},'pageID')
    r['pages']['operations']=p['pageID'];ensure_layout(ns,p,False);write_json(REGISTRY,r)
    print('pages',len(r['pages']),flush=True)
def ensure_layout(ns,p,editable):
    path=f"/compose/namespace/{ns}/page/{p['pageID']}/layout/"
    found=api(path)['set'];payload={'handle':'default','meta':{'title':p['title']},'config':{'useTitle':True,'buttons':{k:{'enabled':editable if k in ['new','edit','submit'] else k=='back'} for k in ['new','edit','submit','delete','clone','back']}},'blocks':[{'blockID':x['blockID'],'xywh':x['xywh']} for x in p['blocks']],'ownedBy':'0','moduleID':p.get('moduleID','0')}
    upsert(path,found[0] if found else None,payload,'pageLayoutID')

def _bootstrap_list(api_client, path):
    response=api_client(path)
    if not isinstance(response,dict) or not isinstance(response.get('set'),list):
        raise RuntimeError('BOOTSTRAP_INVENTORY_INVALID: native inventory is incomplete')
    paging=response.get('filter') or {}
    if not isinstance(paging,dict) or paging.get('nextPage'):
        raise RuntimeError('BOOTSTRAP_INVENTORY_INCOMPLETE: use a targeted migration or review the complete native inventory before bootstrap')
    return response['set']

def assert_bootstrap_target_empty(registry, blueprint, *, api_client=None, query_fn=None):
    """Read native API and storage before the first provisioning writer.

    Corteza 2024.9 REST list handlers omit the deleted-state filter. The storage
    SELECT also checks soft-deleted metadata and API-hidden namespaces/modules.
    """
    api_client=api if api_client is None else api_client
    query_fn=query if query_fn is None else query_fn
    slug=blueprint.get('namespace_handle')
    if not isinstance(slug,str) or not re.fullmatch(r'[a-zA-Z0-9_-]+',slug):
        raise RuntimeError('BOOTSTRAP_TARGET_INVALID: blueprint namespace handle is missing or invalid')
    registered=str(registry.get('namespaceID') or '0')
    if not re.fullmatch(r'\d+',registered):
        raise RuntimeError('BOOTSTRAP_TARGET_INVALID: registry namespace ID is invalid')
    namespaces=_bootstrap_list(api_client,'/compose/namespace/?limit=200')
    if any(not isinstance(row,dict) for row in namespaces):
        raise RuntimeError('BOOTSTRAP_INVENTORY_INVALID: malformed native namespace')
    matches=[row for row in namespaces if row.get('slug')==slug]
    if len(matches)>1:
        raise RuntimeError('BOOTSTRAP_TARGET_AMBIGUOUS: multiple matching namespaces')
    native_id=None
    if matches:
        native_id=str(matches[0].get('namespaceID') or '')
        if not re.fullmatch(r'[1-9]\d*',native_id):
            raise RuntimeError('BOOTSTRAP_INVENTORY_INVALID: missing native namespace ID')
        modules_found=_bootstrap_list(api_client,f'/compose/namespace/{native_id}/module/?limit=1')
        if modules_found:
            raise RuntimeError('BOOTSTRAP_EXISTING_MODULES: namespace already has modules; use a targeted migration instead of configuration reapply')
    # Only a validated slug and numeric ID enter this read-only SELECT.
    stored=json.loads(query_fn(
        "SELECT coalesce(json_agg(json_build_object('namespaceID',n.id::text,'slug',n.slug,"
        "'deleted',n.deleted_at IS NOT NULL,'moduleCount',"
        "(SELECT count(*) FROM compose_module m WHERE m.rel_namespace=n.id))), '[]'::json) "
        f"FROM compose_namespace n WHERE n.slug='{slug}' OR n.id={int(registered)}"))
    if not isinstance(stored,list):
        raise RuntimeError('BOOTSTRAP_INVENTORY_INVALID: malformed native storage inventory')
    if any(not isinstance(row,dict) or row.get('slug')!=slug or row.get('deleted') is not False
           or str(row.get('namespaceID'))!=native_id for row in stored):
        raise RuntimeError('BOOTSTRAP_TARGET_MISMATCH: native API, storage and registry target differ; use a targeted migration')
    if len(stored)!=(1 if native_id else 0):
        raise RuntimeError('BOOTSTRAP_TARGET_MISMATCH: native API and storage inventory differ')
    if any(type(row.get('moduleCount')) is not int or row['moduleCount']!=0 for row in stored):
        raise RuntimeError('BOOTSTRAP_EXISTING_MODULES: native storage contains modules, including deleted modules; use a targeted migration')

def main(argv=None, *, api_client=None, query_fn=None):
    parser=argparse.ArgumentParser(description=__doc__,allow_abbrev=False)
    parser.add_argument('--bootstrap',action='store_true',help='Initial setup of an absent or empty namespace only')
    parser.add_argument('--ci-fresh-registry', action='store_true', help='Use an ID-free registry in an isolated CI runtime')
    parser.add_argument('mode',nargs='?',choices=['retail_metadata'],help='Existing targeted retail metadata migration')
    args=parser.parse_args(argv)
    if args.ci_fresh_registry and (not args.bootstrap or os.environ.get('GITHUB_ACTIONS') != 'true' or not os.environ.get('EPILANIYA_REGISTRY')):
        parser.error('--ci-fresh-registry requires an isolated GitHub Actions bootstrap')
    if args.bootstrap and args.mode:
        parser.error('--bootstrap cannot be combined with a targeted migration')
    if not args.bootstrap and not args.mode:
        parser.error('Choose --bootstrap for a new empty installation; existing installations require a targeted migration')
    r=read_json(REGISTRY);b=read_json(BLUEPRINT)
    if args.mode=='retail_metadata':
        retail_metadata(r,b)
        return
    if args.ci_fresh_registry:
        temp = os.environ.get('RUNNER_TEMP')
        if not temp or REGISTRY.is_symlink() or REGISTRY.resolve().parent != Path(temp).resolve():
            raise RuntimeError('CI_FRESH_REGISTRY_PATH_INVALID')
        if str(r.get('namespaceID') or '0') != '0' or r.get('roles') or r.get('pages') or any(str(m.get('moduleID') or '0') != '0' or any('fieldID' in f for f in m['fields']) for m in r['modules'].values()) or any(w.get('workflowID') or w.get('triggerID') for w in r['workflows'].values()):
            raise RuntimeError('CI_FRESH_REGISTRY_NOT_EMPTY')
    assert_bootstrap_target_empty(r,b,api_client=api_client,query_fn=query_fn)
    for writer in (roles,modules,workflows,access,pages):
        if writer is roles: writer(r)
        elif writer is modules and args.ci_fresh_registry: writer(r,b,fresh_registry=True)
        else: writer(r,b)
if __name__=='__main__':main()
