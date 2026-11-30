#!/usr/bin/env python3
"""Synchronize fail-closed native read scopes from live user/employment rows.

Trusted access mutations: invoke --revoke-user ID BEFORE transaction; after
commit invoke --user-id ID. Failure leaves role context false. Scope metadata
on transaction-owned child records is stamped only by the domain service.
"""
import argparse, datetime, re
from zoneinfo import ZoneInfo
from common import *

PARENT_FIELDS={'call_id','sale_id','visit_id','refund_id','money_movement_id','receivable_id','sale_item_id','visit_item_id','client_product_id','unit_id','payroll_run_id','delivery_id','service_delivery_id','product_movement_id','reversal_of_id','client_product_unit_id','source_money_movement_id'}
ACCESS_LABEL='epilaniya-access'
NAMESPACE_LABEL='epilaniya-namespace'
ACCESS_LIST_FIELDS=('readableModules','editableModules','operations')
ACCESS_BOOL_FIELDS=('allBranches','ownEmployeeOnly','allEmployees')
ACCESS_OPERATION_KEYS={'personal_discount','adjust_client_bonuses','manual_price','manual_duration','work_interval','payroll_adjust_prior','payroll_attendance','payroll_approve_attendance','payroll_create_period','manage_employee_services','manage_employee_profiles','manage_access','payroll_payout'}
LOG_PRIVATE_FIELDS={'business_operations':('result_json',),'audit_events':('before_json','after_json')}
OWNER_ROLES={'super-admin','owner','epilaniya-owner','epilaniya_owner'}

def lit(value): return json.dumps(str(value))
def exact(expr,value):
    # gval coerces numeric strings to float64 even for equality. A nonnumeric
    # prefix keeps native uint64 IDs distinct above JavaScript's safe range.
    return f'format("id:%d", {expr}) == {lit("id:"+str(value))}'
def rows(h,r):
    m=r['modules'][h]
    return json.loads(query(f"SELECT coalesce(json_agg(json_build_object('id',id::text,'values',values)), '[]'::json) FROM {m['table']} WHERE rel_module={m['moduleID']} AND deleted_at IS NULL"))
def val(row,k,default=None):return next(iter(row['values'].get(k,[])),default)
def role_for(user_id,roles):
    h='epilaniya-scope-'+str(user_id)
    return roles.get(h)

def empty_access():
    return {'readableModules':[],'editableModules':[],'operations':[],'allBranches':False,'ownEmployeeOnly':False,'allEmployees':False}

def normalize_access(value,r=None):
    """Return only the trusted scope fields; malformed labels grant nothing."""
    if not isinstance(value,dict):return empty_access()
    if any(not isinstance(value.get(k),list) or len(value[k])>500 or any(type(item) is not str for item in value[k]) for k in ACCESS_LIST_FIELDS):return empty_access()
    if any(type(value.get(k)) is not bool for k in ACCESS_BOOL_FIELDS):return empty_access()
    readable=sorted(set(value['readableModules']));editable=sorted(set(value['editableModules']));operations=sorted(set(value['operations']))
    if r is not None:
        modules=set(r.get('modules',{}));editable_modules={h for h,m in r.get('modules',{}).items() if m.get('writeMode') in ['config','crud'] and h not in ['employees','employee_branches']}
        if any(handle not in modules for handle in readable) or any(handle not in editable_modules for handle in editable):return empty_access()
    if any(key not in ACCESS_OPERATION_KEYS for key in operations) or any(handle not in readable for handle in editable):return empty_access()
    if value['ownEmployeeOnly'] and value['allEmployees']:return empty_access()
    return {'readableModules':readable,'editableModules':editable,'operations':operations,'allBranches':value['allBranches'],'ownEmployeeOnly':value['ownEmployeeOnly'],'allEmployees':value['allEmployees']}

def access_from_role(role,r=None):
    """Decode role.labels[epilaniya-access], with no role-name fallback."""
    if not isinstance(role,dict) or not isinstance(role.get('labels'),dict):return empty_access()
    raw=role['labels'].get(ACCESS_LABEL)
    if isinstance(raw,str):
        try:raw=json.loads(raw)
        except (TypeError,ValueError):return empty_access()
    return normalize_access(raw,r)

def merge_access(policies,r=None):
    result=empty_access()
    for value in policies:
        policy=normalize_access(value,r)
        for key in ACCESS_LIST_FIELDS:result[key].extend(policy[key])
        for key in ACCESS_BOOL_FIELDS:result[key] = result[key] or policy[key]
    for key in ACCESS_LIST_FIELDS:result[key]=sorted(set(result[key]))
    return result

def role_label(role,name):
    labels=role.get('labels') if isinstance(role,dict) else None
    value=labels.get(name) if isinstance(labels,dict) else None
    return value if isinstance(value,str) else None

def role_in_namespace(role,namespace):
    return role_label(role,NAMESPACE_LABEL)==str(namespace)

def finance_native_access(access,memberships):
    # Native record reads have no request-level client context. Staff finance
    # reads therefore use the scoped domain API, while workflow execute grants
    # and the domain role's client/cash permissions remain unchanged.
    if OWNER_ROLES.intersection(memberships):
        return access
    private={'cash_accounts','sales','sale_items','money_movements','receivables',
             'payment_allocations','client_metrics','client_branch_metrics',
             'accounting_entries','attribution_entries','calculation_runs','certificate_allocations','certificate_source_snapshots',
             'installment_plans','payment_intents','source_client_account_events','source_client_account_snapshots'}
    return {**access,'readableModules':[handle for handle in access['readableModules'] if handle not in private]}


def active(value):
    return value is True or value=='true'

def active_contexts(user_id,employees,assignments,branch_rows,access,today):
    """Build one branch scope per network for every active employee of a user."""
    if today is None:raise ValueError('Network-local date is required for scope synchronization')
    by_network={}
    own=[e for e in employees if str(val(e,'user_id'))==str(user_id) and val(e,'status')=='active' and val(e,'network_id') is not None]
    for employee in own:
        network=str(val(employee,'network_id'))
        if isinstance(today,dict) and network not in today:continue
        network_today=today[network] if isinstance(today,dict) else today
        entry=by_network.setdefault(network,{'networkID':network,'employeeIDs':set(),'branchIDs':set()});entry['employeeIDs'].add(str(employee['id']))
        entry['branchIDs'].update(str(val(a,'branch_id')) for a in assignments if str(val(a,'employee_id'))==str(employee['id']) and active(val(a,'active')) and (not val(a,'valid_from') or str(val(a,'valid_from'))<=network_today) and (not val(a,'valid_to') or str(val(a,'valid_to'))>=network_today) and str(val(a,'network_id'))==network and val(a,'branch_id') is not None)
    if access['allBranches']:
        for network,entry in by_network.items():entry['branchIDs']={str(b['id']) for b in branch_rows if str(val(b,'network_id'))==network and active(val(b,'active'))}
    return [{'networkID':network,'employeeIDs':sorted(entry['employeeIDs']),'branchIDs':sorted(entry['branchIDs'])} for network,entry in sorted(by_network.items())]

def id_checks(expr,values):
    return ' || '.join(exact(expr,x) for x in values) or 'false'

def field_checks(field,values):
    name=field['name']
    if field.get('multi'):
        checks=' || '.join(f'has(split(join(resource.values.{name}, ","), ","), {lit(x)})' for x in values) or 'false'
        return f'(isEmpty(resource.values.{name}) || ({checks}))'
    return '('+id_checks('resource.values.'+name,values)+')'
def set_context(user_id,expr,role=None):
    payload={'handle':'epilaniya-scope-'+str(user_id),'name':'Область данных · '+str(user_id),'meta':{'description':'Generated from active employee/branch assignments; revoke before changing access.','context':{'expr':expr,'resourceTypes':['corteza::compose:record']}}}
    if role:
        if role.get('updatedAt'):payload['updatedAt']=role['updatedAt']
        return api('/system/roles/'+role['roleID'],'PUT',payload)
    return api('/system/roles/','POST',payload)
def privacy_role_for(user_id,roles):
    return roles.get('epilaniya-log-privacy-'+str(user_id))


def native_id(value):
    if not re.fullmatch(r'[1-9][0-9]*',str(value)):raise ValueError('Invalid native ID')
    return str(value)


def set_log_privacy_context(user_id,expr,role=None):
    uid=native_id(user_id)
    metadata=dict(role.get('meta') or {}) if role else {}
    payload={'handle':'epilaniya-log-privacy-'+uid,'name':role.get('name') if role else 'Защита данных журнала · '+uid,
             'meta':{**metadata,'context':{'expr':expr,'resourceTypes':['corteza::compose:module-field','corteza::compose:record','corteza::compose:module']}}}
    if role:
        if role.get('labels') is not None:payload['labels']=role['labels']
        if role.get('updatedAt'):payload['updatedAt']=role['updatedAt']
        return api('/system/roles/'+role['roleID'],'PUT',payload)
    return api('/system/roles/','POST',payload)


def log_privacy_rules(role_id,r):
    namespace=native_id(r['namespaceID']);rules=[]
    for handle,names in LOG_PRIVATE_FIELDS.items():
        module=r['modules'][handle];module_id=native_id(module['moduleID']);fields={f['name']:f for f in module['fields']}
        for name in names:
            resource=f"corteza::compose:module-field/{namespace}/{module_id}/{native_id(fields[name]['fieldID'])}"
            rules.append(rule(role_id,resource,'record.value.read','deny'))
    # New certificate modules remain private native carriers. Scoped refunds
    # read safe legs through the domain endpoint, not these raw modules.
    present=[handle for handle in ('certificate_allocations','certificate_source_snapshots') if handle in r['modules']]
    if present and len(present)!=2:raise ValueError('CERTIFICATE_REGISTRY_INCOMPLETE')
    for handle in present:
        module=r['modules'][handle];mid=native_id(module['moduleID'])
        rules.append(rule(role_id,f"corteza::compose:record/{namespace}/{mid}/*",'read','deny'))
        rules.append(rule(role_id,f"corteza::compose:module/{namespace}/{mid}",'records.search','deny'))
        for field in module['fields']:
            rules.append(rule(role_id,f"corteza::compose:module-field/{namespace}/{mid}/{native_id(field['fieldID'])}",'record.value.read','deny'))
    if present:
        for handle,name in [('client_products','certificate_source_snapshot_id'),('accounting_entries','certificate_source_anchor_json')]:
            fields=[f for f in r['modules'][handle]['fields'] if f['name']==name]
            if len(fields)!=1:raise ValueError('CERTIFICATE_FIELD_BINDING_INCOMPLETE')
            module=r['modules'][handle]
            rules.append(rule(role_id,f"corteza::compose:module-field/{namespace}/{native_id(module['moduleID'])}/{native_id(fields[0]['fieldID'])}",'record.value.read','deny'))
    return rules



def revoke_user_contexts(user_id,roles,r):
    # Exports bypass record scopes on the current native build. Never disable
    # the field denies here, including before an eventual owner grant.
    record_role=role_for(user_id,roles)
    if record_role:roles[record_role['handle']]=set_context(user_id,'false',record_role)
    ensure_log_privacy(user_id,r,roles)


def ensure_log_privacy(user_id,r,roles):
    existing=privacy_role_for(user_id,roles)
    uid=native_id(user_id)
    # Validate the exact field resources before creating anything. Never remove
    # an existing staff deny while refreshing it; new contexts start inactive.
    rules=log_privacy_rules(existing['roleID'] if existing else '0',r)
    role=existing or set_log_privacy_context(uid,'false')
    rid=role['roleID']
    for field_rule in rules:field_rule['roleID']=str(rid)
    grant(rid,rules)
    # A nonnumeric prefix avoids gval coercing large uint64 IDs to float64.
    saved=set_log_privacy_context(uid,f'format("id:%d", userID) == "id:{uid}"',role)
    roles[saved['handle']]=saved
    return saved


def sync_log_privacy(user_id,memberships,r,roles):
    # Only a successful live membership read may remove field protection.
    if OWNER_ROLES.intersection(memberships):
        existing=privacy_role_for(user_id,roles)
        if existing:roles[existing['handle']]=set_log_privacy_context(user_id,'false',existing)
        return
    return ensure_log_privacy(user_id,r,roles)

def network_expression(user_id,context,access,r):
    network=context['networkID'];employees=context['employeeIDs'];branches=context['branchIDs'];parts=[]
    for h,m in r['modules'].items():
        if h not in access['readableModules']:continue
        fields=m['fields'];condition=exact('resource.values.network_id',network)
        if h=='networks':condition=exact('resource.ID',network)
        elif h=='branches':condition=exact('resource.values.network_id',network) if access['allBranches'] else id_checks('resource.ID',branches)
        else:
            direct=[f for f in fields if f.get('reference')=='branches']
            if direct and not access['allBranches']:
                condition+=' && ('+' && '.join(field_checks(f,branches) for f in direct)+')'
            elif not access['allBranches'] and any(f['name'] in PARENT_FIELDS for f in fields):
                checks=' || '.join(f'has(resource.meta.epilaniyaBranchIds, {lit(x)})' for x in branches) or 'false'
                condition+=' && ('+checks+')'
        # Employee cards and their assignments stay private unless a role
        # explicitly grants allEmployees. ownEmployeeOnly has the same
        # restriction for every employee-linked module, except when allEmployees
        # is granted by any merged role.
        employee_field=next((f for f in fields if f['name']=='employee_id'),None)
        own_module=h in ['employees','employee_branches'] and not access['allEmployees']
        own_module=own_module or (employee_field is not None and access['ownEmployeeOnly'] and not access['allEmployees'])
        if own_module:
            if h=='employees':condition+=' && '+id_checks('resource.ID',employees)
            elif employee_field:
                condition+=' && '+field_checks(employee_field,employees)
        parts.append('('+exact('resource.moduleID',m['moduleID'])+' && ('+condition+'))')
    modules=' || '.join(parts) if parts else 'false'
    return exact('userID',user_id)+' && '+exact('resource.namespaceID',r['namespaceID'])+' && ('+modules+')'

def expression(user_id,contexts,access,r):
    clauses=[network_expression(user_id,context,access,r) for context in contexts]
    return '('+(' || '.join(clauses) if clauses else 'false')+')'
def local_date_by_network(network_rows,instant=None):
    """Use each network's civil date; never grant a scope using server UTC by accident."""
    if instant is None:instant=datetime.datetime.now(datetime.timezone.utc)
    result={}
    for network in network_rows:
        timezone=val(network,'timezone')
        if not timezone:continue
        result[str(network['id'])]=instant.astimezone(ZoneInfo(timezone)).date().isoformat()
    return result
def main():
    parser=argparse.ArgumentParser();parser.add_argument('--user-id');parser.add_argument('--revoke-user');args=parser.parse_args();r=read_json(REGISTRY)
    roles={x['handle']:x for x in api('/system/roles/?limit=1000')['set']}
    if args.revoke_user:
        revoke_user_contexts(args.revoke_user,roles,r)
        report_path=ROOT/'config/generated/native-scopes.json'
        if report_path.exists():
            report=read_json(report_path);report['users']=[x for x in report.get('users',[]) if x['userID']!=args.revoke_user];write_json(report_path,report)
        print('Native scope revoked for '+args.revoke_user);return
    users=json.loads(query("SELECT coalesce(json_agg(json_build_object('id',id::text,'active',deleted_at IS NULL AND suspended_at IS NULL)), '[]'::json) FROM users"))
    employees=rows('employees',r);assignments=rows('employee_branches',r);branch_rows=rows('branches',r);today=local_date_by_network(rows('networks',r));report=[]
    if args.user_id and (ROOT/'config/generated/native-scopes.json').exists():
        report=[x for x in read_json(ROOT/'config/generated/native-scopes.json').get('users',[]) if x['userID']!=args.user_id]
    for user in users:
        uid=user['id']
        if args.user_id and args.user_id!=uid:continue
        # Protect fields and revoke stale record scope before reading memberships.
        revoke_user_contexts(uid,roles,r)
        existing=role_for(uid,roles)
        memberships=json.loads(query("SELECT coalesce(json_agg(handle), '[]'::json) FROM roles JOIN role_members ON roles.id=role_members.rel_role WHERE role_members.rel_resource='corteza::system:user/"+uid+"' AND deleted_at IS NULL AND archived_at IS NULL"))
        if OWNER_ROLES.intersection(memberships):sync_log_privacy(uid,memberships,r,roles)
        active_employees=[e for e in employees if str(val(e,'user_id'))==uid and val(e,'status')=='active']
        if not active_employees or not user['active']:
            if existing:set_context(uid,'false',existing)
            continue
        # Revoke first, including on sync error; never retain stale broader scope.
        existing=set_context(uid,'false',existing)
        access=merge_access((access_from_role(roles[h],r) for h in memberships if h in roles and role_in_namespace(roles[h],r['namespaceID'])),r)
        contexts=active_contexts(uid,active_employees,assignments,branch_rows,access,today)
        if not contexts:
            # Keep the context role revoked for malformed/incomplete employment
            # rows instead of dereferencing an absent network scope.
            continue
        expr=expression(uid,contexts,finance_native_access(access,memberships),r)
        role=set_context(uid,expr,existing);rid=role['roleID']
        grant(rid,[rule(rid,f"corteza::compose:record/{r['namespaceID']}/*/*",'read')])
        report.append({'userID':uid,'employeeID':contexts[0]['employeeIDs'][0],'networkID':contexts[0]['networkID'],'branchIDs':contexts[0]['branchIDs'],'employeeIDs':[x for c in contexts for x in c['employeeIDs']],'networkIDs':[c['networkID'] for c in contexts],'scopes':contexts,'contextRoleID':rid})
    write_json(ROOT/'config/generated/native-scopes.json',{'users':report,'source':'live active employee and branch assignments','childScope':'server-stamped record meta.epilaniyaBranchIds; missing meta denies child read'})
    print('Synchronized native scopes for '+str(len(report))+' active employees.')
if __name__=='__main__':main()
