import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {Database} from '../../modules/domain/store.mjs';
import {ROOT,settings} from '../../modules/domain/config.mjs';
import {emptyAccess} from '../../modules/domain/access/access-policy.mjs';

const live=process.env.EPILANIYA_LIVE_TESTS==='1';
test('role management persists native ACL, rejects stale/protected edits and invalidates old memberships',{skip:!live,timeout:120000},async()=>{
 const db=new Database(),fixture=JSON.parse(fs.readFileSync(path.join(ROOT,'.runtime/test-fixture.json'),'utf8'));
 const maintenance=JSON.parse(fs.readFileSync(path.join(ROOT,'.runtime/admin-token.json'),'utf8')).access_token;
 const base='http://127.0.0.1:'+settings().port,unique=randomUUID();let roleId,userId,employeeId;const extraEmployees=[];
 const native=async(route,{method='GET',body,token=maintenance}={})=>{const response=await fetch(settings().corteza+'/api'+route,{method,headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});const raw=await response.text();let data;try{data=JSON.parse(raw);}catch{data={error:raw,status:response.status};}return data.response??data;};
 const call=async(route,{method='GET',body,token=maintenance}={})=>{const response=await fetch(base+route,{method,headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});return{status:response.status,body:await response.json()};};
 const access=async()=>{const result=await call('/v1/access?networkId='+fixture.networkId);assert.equal(result.status,200,JSON.stringify(result));return result.body;};
 const command=async(request,key=randomUUID(),token=maintenance)=>call('/v1/actions/WF-29',{method:'POST',token,body:{operationKey:key,request:{networkId:fixture.networkId,...request}}});
 const applied=async response=>{assert.equal(response.status,200,JSON.stringify(response));let value=response.body.result;for(let i=0;i<50&&['pending','applying'].includes(value.state);i++){await new Promise(r=>setTimeout(r,250));value=(await call('/v1/access/changes/'+value.changeId+'?networkId='+fixture.networkId)).body;}assert.equal(value.state,'applied',JSON.stringify(value));return value;};
 const issueToken=()=>{const file=path.join(ROOT,'.runtime/role-management-test-token.json');execFileSync('python3',['scripts/runtime/runtime.py','issue-token','--user',`test-roles-${unique}@epilaniya.local`,'--output',file],{cwd:ROOT,stdio:'ignore'});return JSON.parse(fs.readFileSync(file,'utf8')).access_token;};
 try{
  const initial=await access();assert.equal(initial.catalog.actions.length,33);
  const permissions={...emptyAccess(),readableModules:['branches','client_contacts','clients','networks'],actions:{'WF-01':'allow'}};
  const request={mode:'access_role_save',name:'TEST роли '+unique,description:'Изолированный тест прав',permissions};
  const key=randomUUID(),created=await applied(await command(request,key));roleId=created.result.roleId;
  const replay=await applied(await command(request,key));assert.equal(replay.changeId,created.changeId);assert.equal(replay.result.roleId,roleId);
  let saved=(await access()).roles.find(r=>r.roleID===roleId);assert.equal(saved.permissions.actions['WF-01'],'allow');assert.equal(saved.permissions.actions['WF-02'],'inherit');
  const stale=await command({...request,roleId,expectedVersion:'stale'});assert.equal(stale.status,409);assert.equal(stale.body.error.code,'ACCESS_VERSION_CONFLICT');
  const protectedRole=initial.roles.find(r=>r.protected);assert.ok(protectedRole);const blocked=await command({...request,roleId:protectedRole.roleID,expectedVersion:protectedRole.version,name:protectedRole.name});assert.equal(blocked.status,403);assert.equal(blocked.body.error.code,'PROTECTED_ROLE');
  const user=await native('/system/users/',{method:'POST',body:{email:`test-roles-${unique}@epilaniya.local`,name:'TEST роль пользователя',emailConfirmed:true}});assert.ok(user.userID,JSON.stringify(user));userId=user.userID;
  const adminRole=initial.roles.find(r=>r.handle==='epilaniya-administrator');await native(`/system/roles/${adminRole.roleID}/member/${userId}`,{method:'POST'});
  employeeId=await db.transaction(async tx=>{const template=await tx.get('employees',fixture.employeeId);const employee=await tx.create('employees',{user_id:userId,full_name:'TEST роль пользователя',position_id:template.position_id,status:'active'});await tx.create('employee_branches',{employee_id:employee.recordID,branch_id:fixture.branchA,valid_from:'2020-01-01',active:true,can_receive_visits:false});return employee.recordID;},{actorId:fixture.adminId,networkId:fixture.networkId});
  const oldToken=issueToken();
  assert.equal((await call('/v1/access?networkId='+fixture.networkId,{token:oldToken})).status,403);
  assert.equal((await command(request,randomUUID(),oldToken)).status,403);
  const member=(await access()).users.find(u=>u.userId===userId);
  await applied(await command({mode:'access_assign_roles',userId,roleIds:[roleId],expectedVersion:member.version}));
  const staleSession=await call('/v1/schema?networkId='+fixture.networkId,{token:oldToken});assert.equal(staleSession.status,401,JSON.stringify(staleSession));assert.equal(staleSession.body.error.code,'SESSION_ROLES_CHANGED');
  let token=issueToken();const schema=await call('/v1/schema?networkId='+fixture.networkId,{token});assert.equal(schema.status,200,JSON.stringify(schema));assert.deepEqual(schema.body.permissions.actions,['WF-01']);
  const raw=await native(`/compose/namespace/${db.registry.namespaceID}/module/${db.registry.modules.sales.moduleID}/record/`,{method:'POST',body:{values:[]},token});assert.ok(raw.error,'raw native transaction write must remain denied');
  const definition=await native(`/automation/workflows/${db.registry.workflows['WF-01'].workflowID}`,{token});assert.ok(definition.error,'workflow secret definition must remain denied');
  const action=await call('/v1/actions/WF-01',{method:'POST',token,body:{operationKey:randomUUID(),request:{networkId:fixture.networkId,fullName:'TEST custom role '+unique}}});assert.equal(action.status,200,JSON.stringify(action));
  saved=(await access()).roles.find(r=>r.roleID===roleId);
  const changed={...saved.permissions,actions:{...saved.permissions.actions,'WF-01':'deny','WF-02':'allow'}};
  await applied(await command({...request,roleId,expectedVersion:saved.version,permissions:changed}));
  const refreshed=await call('/v1/schema?networkId='+fixture.networkId,{token});assert.equal(refreshed.status,200,JSON.stringify(refreshed));assert.deepEqual(refreshed.body.permissions.actions,['WF-02']);
  const denied=await call('/v1/actions/WF-01',{method:'POST',token,body:{operationKey:randomUUID(),request:{networkId:fixture.networkId,fullName:'TEST denied'}}});assert.equal(denied.status,403);assert.equal(denied.body.error.code,'ROLE_FORBIDDEN');
  const currentUser=(await access()).users.find(u=>u.userId===userId);
  const protectAssignment=await command({mode:'access_assign_roles',userId,roleIds:[protectedRole.roleID],expectedVersion:currentUser.version});assert.equal(protectAssignment.status,403);assert.equal(protectAssignment.body.error.code,'PROTECTED_ROLE');
  const memberships=await db.pool.query('SELECT rel_role::text FROM role_members WHERE rel_resource=$1',['corteza::system:user/'+userId]);assert.ok(memberships.rows.some(r=>r.rel_role===roleId));assert.ok(!memberships.rows.some(r=>r.rel_role===adminRole.roleID));
  assert.equal((await db.pool.query('SELECT count(*)::int AS n FROM epilaniya_command_receipts WHERE operation_key=$1',[key])).rows[0].n,1);
  saved=(await access()).roles.find(r=>r.roleID===roleId);
  await applied(await command({...request,roleId,expectedVersion:saved.version,permissions:{...saved.permissions,actions:{...saved.permissions.actions,'WF-29':'allow'}}}));
  saved=(await access()).roles.find(r=>r.roleID===roleId);
  const selfLock=await command({...request,roleId,expectedVersion:saved.version,permissions:{...saved.permissions,actions:{...saved.permissions.actions,'WF-29':'inherit'}}},randomUUID(),token);
  assert.equal(selfLock.status,409,JSON.stringify(selfLock));assert.equal(selfLock.body.error.code,'SELF_ACCESS_LOCKOUT');
  const self=(await access()).users.find(u=>u.userId===userId);
  const selfAssignment=await command({mode:'access_assign_roles',userId,roleIds:[],expectedVersion:self.version},randomUUID(),token);
  assert.equal(selfAssignment.status,409);assert.equal(selfAssignment.body.error.code,'SELF_ACCESS_LOCKOUT');
  const target=await native('/system/users/',{method:'POST',body:{email:`test-roles-target-${unique}@epilaniya.local`,name:'TEST несколько сетей',emailConfirmed:true}});assert.ok(target.userID);
  await db.transaction(async tx=>{
   const template=await tx.get('employees',fixture.employeeId),other=await tx.create('networks',{code:'TEST_ACCESS_'+unique,name:'TEST другая сеть',base_currency:'RUB',timezone:'Europe/Moscow',active:true});
   for(const networkId of [fixture.networkId,other.recordID]){tx.networkId=networkId;const position=networkId===fixture.networkId?template.position_id:(await tx.create('positions',{code:'TEST_ROLE',name:'TEST роль',active:true})).recordID;extraEmployees.push({networkId,id:(await tx.create('employees',{user_id:target.userID,full_name:'TEST несколько сетей',position_id:position,status:'active'})).recordID});}
  },{actorId:fixture.adminId,networkId:fixture.networkId});
  const targetRow=(await access()).users.find(u=>u.userId===target.userID);
  const crossNetwork=await command({mode:'access_assign_roles',userId:target.userID,roleIds:[roleId],expectedVersion:targetRow.version},randomUUID(),token);
  assert.equal(crossNetwork.status,403,JSON.stringify(crossNetwork));assert.equal(crossNetwork.body.error.code,'NETWORK_FORBIDDEN');

 }finally{
  for(const employee of extraEmployees)await db.transaction(tx=>tx.update('employees',employee.id,{status:'inactive'}),{actorId:fixture.adminId,networkId:employee.networkId});
  if(userId&&roleId)await native(`/system/roles/${roleId}/member/${userId}`,{method:'DELETE'});
  if(employeeId)await db.transaction(tx=>tx.update('employees',employeeId,{status:'inactive'}),{actorId:fixture.adminId,networkId:fixture.networkId});
  if(userId)execFileSync('python3',['scripts/config/sync-scopes.py','--revoke-user',userId],{cwd:ROOT,stdio:'ignore'});
  if(roleId)await native(`/system/roles/${roleId}/archive`,{method:'POST'});
  await db.close();
 }
});
