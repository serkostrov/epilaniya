#!/usr/bin/env python3
"""Apply the explicitly approved local TEST widget identity; no external providers."""
import sys,json,datetime,importlib.util,secrets,os,stat
from pathlib import Path
ROOT=Path(__file__).resolve().parents[2]
sys.path.insert(0,str(ROOT/'scripts/config'));sys.path.insert(0,str(ROOT))
from common import api,config,read_json,REGISTRY,grant,rule
def private_json(path,value):
 path=Path(path);path.parent.mkdir(parents=True,exist_ok=True)
 temp=path.with_name(path.name+'.tmp')
 fd=os.open(temp,os.O_WRONLY|os.O_CREAT|os.O_TRUNC,0o600)
 os.fchmod(fd,0o600)
 with os.fdopen(fd,'w') as f:json.dump(value,f,ensure_ascii=False,indent=2);f.write('\n');f.flush();os.fsync(f.fileno())
 os.replace(temp,path)
spec=importlib.util.spec_from_file_location('widget_helpers',ROOT/'scripts/runtime/provision-capability-reader.py');h=importlib.util.module_from_spec(spec);spec.loader.exec_module(h)
HANDLE='epilaniya-widget-demo';NAME='TEST — виджет онлайн-записи';ns='513126353489821697';wf='513126353932386305'
state_path=ROOT/'.runtime/widget-provision-state.json'
def main():
 if sys.argv[1:]!=['--apply-approved']:raise RuntimeError('Use --apply-approved only for the user-approved local TEST scope')
 cfg=config();assert Path(cfg['project_root']).resolve()==ROOT and cfg['corteza_port']==18082 and cfg['postgres_port']==18962
 registry=read_json(REGISTRY);assert registry['namespaceID']==ns and registry['workflows']['WF-04']['workflowID']==wf
 roles=h.response_set(api('/system/roles/?limit=1000&deleted=1&archived=1'));users=h.response_set(api('/system/users/?limit=1000&deleted=1&suspended=1'));clients=h.response_set(api('/system/auth/clients/?limit=1000&deleted=1'))
 users += h.response_set(api('/system/users/?limit=1000&deleted=1&suspended=1&kind=bot'))
 users=list({u['userID']:u for u in users}.values())
 role=h.one_exact(roles,HANDLE,'role');user=h.one_exact(users,HANDLE,'user');client=h.one_exact(clients,HANDLE,'client')
 state=read_json(state_path) if state_path.exists() else {}
 if state.get('userID'):user=api('/system/users/'+str(state['userID']))
 if state.get('roleID'):role=api('/system/roles/'+str(state['roleID']))
 if state.get('clientID'):client=api('/system/auth/clients/'+str(state['clientID']))
 if not state:
  if role or user or client or any(u.get('email')==HANDLE+'@epilaniya.local' for u in users):raise RuntimeError('Conflicting pre-existing identity; refusing to reuse')
  stamp=datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%SZ');snapshot=ROOT/'.runtime/snapshots'/('widget-before-'+stamp+'.json')
  private_json(snapshot,{'at':stamp,'scope':{'namespaceID':ns,'networkId':'8000000000000000039','branches':['8000000000000000041','8000000000000000042']},'role':None,'user':None,'client':None,'memberships':[],'rules':[]})
  state={'snapshot':str(snapshot.relative_to(ROOT))};private_json(state_path,state)
 state.update(status='pending',stage='identity-reconciliation');private_json(state_path,state)
 access={'readableModules':[],'editableModules':[],'operations':[],'allBranches':False,'ownEmployeeOnly':False,'allEmployees':False}
 if not role:
  role=api('/system/roles/','POST',{'handle':HANDLE,'name':NAME,'meta':{'description':'Protected TEST machine: WF-04 public_booking only'},'labels':{'epilaniya-namespace':ns,'epilaniya-access':json.dumps(access,separators=(',',':'))}})
  state['roleID']=role['roleID'];private_json(state_path,state)
 assert role['roleID']==state['roleID'] and role['name']==NAME and role['handle']==HANDLE
 assert not role.get('deletedAt') and not role.get('archivedAt')
 assert role.get('labels',{}).get('epilaniya-namespace')==ns and json.loads(role.get('labels',{}).get('epilaniya-access','null'))==access
 rid=role['roleID']
 rules=[]
 for code,f in registry['workflows'].items():
  res='corteza::automation:workflow/'+f['workflowID']
  for op in ['execute','read','update','delete','triggers.manage','sessions.manage']:
   rules.append(rule(rid,res,op,'allow' if code=='WF-04' and op=='execute' else 'deny'))
 for component in ['system','compose','automation']:rules.append(rule(rid,'corteza::'+component+'/', 'grant','deny'))
 rules.append(rule(rid,'corteza::compose:namespace/'+ns,'read','deny'))
 for m in registry['modules'].values():
  mod='corteza::compose:module/'+ns+'/'+m['moduleID'];rec='corteza::compose:record/'+ns+'/'+m['moduleID']+'/*'
  for op in ['read','records.search','record.create','owned-record.create']:rules.append(rule(rid,mod,op,'deny'))
  for op in ['read','update','delete']:rules.append(rule(rid,rec,op,'deny'))
 before=h.read_role_grants(rid)
 if any(r not in rules for r in before):raise RuntimeError('Unexpected rule outside approved scope')
 grant(rid,rules)
 assert sorted(h.read_role_grants(rid),key=str)==sorted(rules,key=str)
 if not user:
  user=api('/system/users/','POST',{'handle':HANDLE,'email':HANDLE+'@epilaniya.local','name':NAME,'kind':'bot','meta':{}})
  state['userID']=user['userID'];private_json(state_path,state)
 assert user['userID']==state['userID'] and user['kind']=='bot' and user['handle']==HANDLE and user['name']==NAME and user['email']==HANDLE+'@epilaniya.local'
 assert not user.get('deletedAt') and not user.get('suspendedAt')
 uid=user['userID'];h.ensure_membership(rid,uid)
 h.CLIENT_HANDLE=HANDLE;h.CLIENT_NAME=NAME;h.CLIENT_DESCRIPTION='TEST widget WF-04 public_booking only'
 if client:assert str(client['authClientID'])==str(state.get('clientID')), 'OAuth identity checkpoint mismatch'
 cid,secret=h.ensure_client(uid,rid)
 if state.get('clientID'):assert str(cid)==str(state['clientID'])
 state.update(clientID=cid,stage='private-credentials');private_json(state_path,state)
 private_json(ROOT/'.runtime/widget-epilaniya-demo-client.json',{'clientID':cid,'clientSecret':secret,'userID':uid,'roleID':rid,'testOnly':True})
 state['clientID']=cid;state['ruleCount']=len(rules);private_json(state_path,state)
 token=h.oauth_token(cfg,cid,secret)
 status,raw=api('/automation/workflows/'+wf,access_token=token,raw=True)
 assert json.loads(raw).get('error'), 'Machine unexpectedly read workflow definition'
 secret_path=ROOT/'.runtime/widget-session-secret'
 if not secret_path.exists():
  temp=secret_path.with_name(secret_path.name+'.tmp')
  fd=os.open(temp,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
  with os.fdopen(fd,'w') as f:f.write(secrets.token_hex(32)+'\n');f.flush();os.fsync(f.fileno())
  os.replace(temp,secret_path)
 assert len(secret_path.read_text().strip())>=32 and stat.S_IMODE(secret_path.stat().st_mode)==0o600
 state.update(status='complete',stage='native-identity-only');state.pop('error',None);private_json(state_path,state)
 print(json.dumps({'status':'native_identity_verified_only','userID':uid,'roleID':rid,'clientID':cid,'ruleCount':len(rules),'snapshot':state['snapshot'],'credentials':'.runtime/widget-epilaniya-demo-client.json'}))
if __name__=='__main__':
 try:main()
 except Exception as error:
  if state_path.exists():
   state=read_json(state_path);state.update(status='pending',error=type(error).__name__);private_json(state_path,state)
  raise
