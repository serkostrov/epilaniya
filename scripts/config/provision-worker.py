#!/usr/bin/env python3
"""Provision a local automation worker restricted to the isolated TEST fixture."""
import subprocess, urllib.parse
from common import *

def main():
    r=read_json(REGISTRY);f=read_json(ROOT/'.runtime/test-fixture.json');ns=r['namespaceID']
    def records(h):
        m=r['modules'][h]
        return json.loads(query(f"SELECT coalesce(json_agg(json_build_object('id',id::text,'values',values)), '[]'::json) FROM {m['table']} WHERE rel_module={m['moduleID']} AND deleted_at IS NULL"))
    def val(row,k):return next(iter(row['values'].get(k,[])),None)
    network=next(x for x in records('networks') if x['id']==f['networkId'])
    assert str(val(network,'code')).startswith('TEST_'),'Worker provisioning is restricted to TEST fixtures'
    source=next(x for x in records('employees') if x['id']==f['employeeId'])
    assert val(source,'network_id')==f['networkId']
    email='epilaniya-local-worker@epilaniya.local'
    user=next((x for x in api('/system/users/?limit=300')['set'] if x['email']==email),None)
    if not user:user=api('/system/users/','POST',{'email':email,'name':'Локальный тестовый worker','handle':'epilaniya-local-worker','emailConfirmed':True})
    uid=user['userID'];expected={r['roles'][x] for x in ['epilaniya-system','epilaniya-integration']}
    existing=json.loads(query("SELECT coalesce(json_agg(rel_role::text), '[]'::json) FROM role_members WHERE rel_resource='corteza::system:user/"+uid+"'"))
    assert set(existing).issubset(expected),'Unexpected worker role membership; manual review required'
    for rid in expected-set(existing):api(f'/system/roles/{rid}/member/{uid}','POST',{})
    subprocess.run(['python3',str(ROOT/'scripts/config/sync-scopes.py'),'--revoke-user',uid],check=True)
    def ensure(h,v,keys):
        old=next((x for x in records(h) if all(str(val(x,k))==str(v[k]) for k in keys)),None)
        if old:return old['id']
        values=[{'name':k,'value':('1' if x else '0') if isinstance(x,bool) else str(x),'place':0} for k,x in v.items()]
        return api(f"/compose/namespace/{ns}/module/{r['modules'][h]['moduleID']}/record/",'POST',{'values':values})['recordID']
    employee=ensure('employees',{'network_id':f['networkId'],'user_id':uid,'full_name':'TEST — локальный worker','position_id':val(source,'position_id'),'status':'active'},['user_id','network_id'])
    for branch in [f['branchA'],f['branchB']]:
        ensure('employee_branches',{'network_id':f['networkId'],'employee_id':employee,'branch_id':branch,'valid_from':'2026-01-01','can_receive_visits':False,'active':True},['employee_id','branch_id'])
    subprocess.run(['python3',str(ROOT/'scripts/config/sync-scopes.py'),'--user-id',uid],check=True)
    subprocess.run(['python3',str(ROOT/'scripts/runtime/runtime.py'),'issue-token','--user',email,'--output',str(ROOT/'.runtime/worker-token.json')],check=True)
    identity=ROOT/'.runtime/worker-identity.json'
    write_json(identity,{'userId':uid,'networkId':f['networkId'],'employeeId':employee,'branchIds':[f['branchA'],f['branchB']],'testOnly':True})
    identity.chmod(0o600)
    checks={}
    for code,expected_access in [('WF-15','allow'),('WF-17','allow'),('WF-23','deny')]:
        resource='corteza::automation:workflow/'+r['workflows'][code]['workflowID']
        traces=api('/automation/permissions/trace?'+urllib.parse.urlencode({'resource':resource,'userID':uid}))
        trace=next(x for x in traces if x['operation']=='execute');checks[code]=trace
        assert trace['access']==expected_access,(code,trace)
    write_json(ROOT/'config/generated/worker-permission-proof.json',{'passed':True,'workerUserID':uid,'roles':['epilaniya-system','epilaniya-integration'],'trace':checks})
    print('Provisioned worker for isolated TEST network; token stored privately in .runtime.')
if __name__=='__main__':main()
