#!/usr/bin/env python3
"""Isolated native access test with two branches, another network and parent-scoped rows."""
import importlib.util, subprocess
from common import *
def main():
 r=read_json(REGISTRY);ns=r['namespaceID'];made=[]
 user=next(x for x in api('/system/users/?limit=200')['set'] if x['email']=='probe-operator@epilaniya.local');uid=user['userID'];rid=r['roles']['epilaniya-administrator']
 try:api(f'/system/roles/{rid}/member/{uid}','POST',{})
 except RuntimeError as e:
  if 'not unique' not in str(e):raise
 subprocess.run(['python3',str(ROOT/'scripts/runtime/runtime.py'),'issue-token','--user','probe-operator@epilaniya.local','--output',str(ROOT/'.runtime/probe-operator-token.json')],check=True,stdout=subprocess.DEVNULL)
 op=token(ROOT/'.runtime/probe-operator-token.json')
 def create(h,v):
  fields={f['name']:f for f in r['modules'][h]['fields']};vv=[]
  for k,x in v.items():
   if isinstance(x,bool):x='1' if x else '0'
   if fields[k].get('json_encoded'):x=json.dumps(x)
   vv.append({'name':k,'value':str(x),'place':0})
  row=api(f"/compose/namespace/{ns}/module/{r['modules'][h]['moduleID']}/record/",'POST',{'values':vv});made.append((h,row['recordID']));return row['recordID']
 def read(h,id):return api(f"/compose/namespace/{ns}/module/{r['modules'][h]['moduleID']}/record/{id}",access_token=op,raw=True)
 def allowed(h,id):return not json.loads(read(h,id)[1]).get('error')
 def sync(*args):subprocess.run(['python3',str(ROOT/'scripts/config/sync-scopes.py'),*args],check=True,stdout=subprocess.PIPE)
 try:
  network=create('networks',dict(code='SCOPE_PROBE_A',name='Scope probe A',base_currency='RUB',timezone='UTC',active=False));other=create('networks',dict(code='SCOPE_PROBE_B',name='Scope probe B',base_currency='RUB',timezone='UTC',active=False))
  city=create('cities',dict(network_id=network,code='SCOPE',name='Scope',timezone='UTC',active=False))
  a=create('branches',dict(network_id=network,city_id=city,code='A',name='Probe branch A',address='TEST',timezone='UTC',opening_hours_json={},active=False))
  b=create('branches',dict(network_id=network,city_id=city,code='B',name='Probe branch B',address='TEST',timezone='UTC',opening_hours_json={},active=False))
  position=create('positions',dict(network_id=network,code='PROBE',name='Probe',active=False))
  employee=create('employees',dict(network_id=network,user_id=uid,full_name='Probe operator',position_id=position,status='active'))
  assignment=create('employee_branches',dict(network_id=network,employee_id=employee,branch_id=a,valid_from='2026-01-01',can_receive_visits=True,active=True))
  values=dict(kind='work',starts_at='2026-09-12T08:00:00Z',ends_at='2026-09-12T09:00:00Z')
  own=create('work_intervals',dict(network_id=network,branch_id=a,**values));foreign=create('work_intervals',dict(network_id=network,branch_id=b,**values));foreign_network=create('work_intervals',dict(network_id=other,branch_id=b,**values))
  # Child fixtures have deliberately minimal values to test DAL RBAC independently
  # of domain validation. They are isolated, never used as financial acceptance.
  children=[]
  for i,branch in enumerate([a,b,None]):
   id=str(7000000000000000010+i);meta={} if branch is None else {'epilaniyaBranchIds':[branch]};vv={'network_id':[network]};mid=r['modules']['sale_items']['moduleID']
   query(f"INSERT INTO epilaniya_sale_items(id,rel_namespace,rel_module,values,meta) VALUES({id},{ns},{mid},'{json.dumps(vv)}'::jsonb,'{json.dumps(meta)}'::jsonb) ON CONFLICT(id) DO UPDATE SET values=EXCLUDED.values,meta=EXCLUDED.meta,deleted_at=NULL")
   made.append(('sale_items',id));children.append(id)
  sync('--user-id',uid)
  checks={'ownBranchRead':allowed('work_intervals',own),'crossBranchDenied':not allowed('work_intervals',foreign),'crossNetworkDenied':not allowed('work_intervals',foreign_network),'childOwnBranchRead':allowed('sale_items',children[0]),'childCrossBranchDenied':not allowed('sale_items',children[1]),'childMissingMetadataDenied':not allowed('sale_items',children[2])}
  listed=api(f"/compose/namespace/{ns}/module/{r['modules']['work_intervals']['moduleID']}/record/?limit=200",access_token=op)['set'];ids={x['recordID'] for x in listed};checks['listCrossBranchFiltered']=own in ids and foreign not in ids and foreign_network not in ids
  _,raw=api(f"/compose/namespace/{ns}/module/{r['modules']['work_intervals']['moduleID']}/record/",'POST',{'values':[{'name':'network_id','value':network}]},op,True);checks['criticalNativeCreateDenied']=bool(json.loads(raw).get('error'))
  _,raw=api(f"/compose/namespace/{ns}/module/{r['modules']['work_intervals']['moduleID']}/record/{own}",'POST',{'values':[{'name':'branch_id','value':b}]},op,True);checks['criticalNativeUpdateDenied']=bool(json.loads(raw).get('error'))
  sync('--revoke-user',uid);checks['scopeRevocationImmediate']=not allowed('work_intervals',own)
  write_json(ROOT/'config/generated/native-scope-proof.json',{'passed':all(checks.values()),'checks':checks,'userID':uid,'scope':'isolated test data; fixtures soft-deleted after test'})
  print(json.dumps(checks,indent=2));assert all(checks.values()),checks
 finally:
  sync('--revoke-user',uid)
  for h,id in reversed(made):
   # Mark cleanup directly because the minimal child fixtures intentionally lack domain validation fields.
   query(f"UPDATE {r['modules'][h]['table']} SET deleted_at=now() WHERE id={id}")
if __name__=='__main__':main()
