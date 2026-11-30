import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {Database} from '../../modules/domain/store.mjs';
import {ROOT,settings} from '../../modules/domain/config.mjs';
import {seedTest} from '../../scripts/seed-test.mjs';
const live=process.env.EPILANIYA_LIVE_TESTS==='1';
test('native and domain APIs enforce branch, current roles, critical writes and invocation identity',{skip:!live},async()=>{
 const db=new Database();let server;
 try{
  const f=await seedTest(db),adminToken=JSON.parse(fs.readFileSync(path.join(ROOT,'.runtime/admin-token.json'))).access_token;
  const {createServer}=await import('../../modules/domain/server.mjs');({server}=await createServer({db}));await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const base=`http://127.0.0.1:${server.address().port}`;
  const api=async(route,{token=adminToken,method='GET',data}={})=>{const response=await fetch(settings().corteza+'/api'+route,{method,headers:{authorization:'Bearer '+token,'content-type':'application/json',accept:'application/json'},body:data===undefined?undefined:JSON.stringify(data)});const result=await response.json();assert.ok(!result.error,JSON.stringify(result));return result.response??result;};
  const defaults=JSON.parse(fs.readFileSync(path.join(ROOT,'config/design/access-defaults.json'),'utf8'));
  const administrator=defaults['epilaniya-administrator'];
  const roleSuffix=randomUUID();
  const scopedRole=await api('/system/roles/',{method:'POST',data:{
   handle:`epilaniya-test-access-${roleSuffix}`,name:`TEST — проверка области филиала ${roleSuffix}`,
   labels:{'epilaniya-namespace':String(db.registry.namespaceID),'epilaniya-access':JSON.stringify({...administrator,editableModules:[...administrator.editableModules,'sales_tasks'],allBranches:false})},
  }});
  await api(`/automation/permissions/${scopedRole.roleID}/rules`,{method:'PATCH',data:{rules:['WF-01','WF-08'].map(code=>({
   roleID:scopedRole.roleID,resource:`corteza::automation:workflow/${db.registry.workflows[code].workflowID}`,operation:'execute',access:'allow',
  }))}});
  const email=`test-access-${Date.now()}@epilaniya.local`;const user=await api('/system/users/',{method:'POST',data:{email,name:'TEST — доступ только филиал А',emailConfirmed:true}});await api(`/system/roles/${scopedRole.roleID}/member/${user.userID}`,{method:'POST',data:{}});
  const tokenFile=path.join(ROOT,'.runtime/acceptance-operator-token.json');execFileSync('python3',['scripts/runtime/runtime.py','issue-token','--user',email,'--output',tokenFile],{cwd:ROOT,stdio:'ignore'});const token=JSON.parse(fs.readFileSync(tokenFile)).access_token;
  const records=await db.transaction(async tx=>{const reference=await tx.get('employees',f.employeeId);const employee=await tx.create('employees',{user_id:user.userID,full_name:'TEST — оператор А',position_id:reference.position_id,status:'active'});await tx.create('employee_branches',{employee_id:employee.recordID,branch_id:f.branchA,valid_from:'2020-01-01',can_receive_visits:false,active:true});const client=await tx.create('clients',{full_name:'TEST доступ клиента',active:true});return{employee,client};},{actorId:f.adminId,networkId:f.networkId});
  execFileSync('python3',['scripts/config/sync-scopes.py','--user-id',user.userID],{cwd:ROOT,stdio:'ignore'});
  const call=async(route,data,withToken=token)=>{const response=await fetch(base+route,{method:data?'POST':'GET',headers:{authorization:'Bearer '+withToken,'content-type':'application/json',accept:'application/json'},body:data?JSON.stringify(data):undefined});return{status:response.status,body:await response.json()};};
  const policyKey=`TEST_API_POLICY_${randomUUID()}`;const drafts=await Promise.all([1,2].map(()=>call(`/v1/records/sales_policies?networkId=${f.networkId}`,{values:{policy_key:policyKey,name:'TEST версия из API'}},adminToken)));for(const draft of drafts){assert.equal(draft.status,201,JSON.stringify(draft));assert.equal(draft.body.publication_state,'draft');}assert.deepEqual(drafts.map(x=>x.body.version).sort(),['1','2']);
  const manualVersion=await call(`/v1/records/sales_policies?networkId=${f.networkId}`,{values:{policy_key:policyKey,name:'TEST подмена номера',version:'99'}},adminToken);assert.equal(manualVersion.status,403);assert.equal(manualVersion.body.error.code,'READ_ONLY_FIELD');
  const own=await call(`/v1/records/branches/${f.branchA}?networkId=${f.networkId}`);assert.equal(own.status,200,JSON.stringify(own));
  const other=await call(`/v1/records/branches/${f.branchB}?networkId=${f.networkId}`);assert.equal(other.status,404,JSON.stringify(other));
  const sale=await call('/v1/actions/WF-08',{operationKey:randomUUID(),request:{networkId:f.networkId,clientId:records.client.recordID,branchId:f.branchB,sellerId:f.employeeId,sourceId:f.channelId,items:[{kind:'service',serviceId:f.serviceId}]}});assert.equal(sale.status,403,JSON.stringify(sale));assert.equal(sale.body.error.code,'BRANCH_FORBIDDEN');
  const task=await call(`/v1/records/sales_tasks?networkId=${f.networkId}`,{values:{client_id:records.client.recordID,branch_id:f.branchB,title:'TEST forbidden branch'}});assert.equal(task.status,403);assert.equal(task.body.error.code,'BRANCH_FORBIDDEN');
  const discountResponse=await fetch(base+`/v1/records/clients/${records.client.recordID}?networkId=${f.networkId}`,{method:'PATCH',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({expectedRevision:records.client.revision,values:{personal_discount_bps:'10000'}})});assert.equal(discountResponse.status,403);
  const raw=await call(`/v1/records/money_movements?networkId=${f.networkId}`,{values:{amount_minor:'100'}});assert.equal(raw.status,403);assert.equal(raw.body.error.code,'COMMAND_REQUIRED');
  const reg=db.registry;const native=await fetch(settings().corteza+`/api/compose/namespace/${reg.namespaceID}/module/${reg.modules.sales.moduleID}/record/`,{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json',accept:'application/json'},body:JSON.stringify({values:[]})});assert.ok((await native.json()).error,'Native API accepted a command-only raw write');
  const key=randomUUID();const forged=await call('/v1/actions/WF-01',{operationKey:key,request:{networkId:f.networkId,fullName:'TEST actual operator',actorId:f.adminId}},token);assert.equal(forged.status,200,JSON.stringify(forged));const operation=await db.transaction(tx=>tx.get('business_operations',forged.body.operationId),{actorId:f.adminId,networkId:f.networkId});assert.equal(operation.actor_id,user.userID);
  const saleKey=randomUUID(),saleRequest={networkId:f.networkId,clientId:records.client.recordID,branchId:f.branchA,sellerId:f.employeeId,sourceId:f.channelId,items:[{kind:'service',serviceId:f.serviceId}]};const ownSale=await call('/v1/actions/WF-08',{operationKey:saleKey,request:saleRequest});assert.equal(ownSale.status,200,JSON.stringify(ownSale));
  await db.transaction(async tx=>{const assignments=await tx.list('employee_branches',{where:{employee_id:records.employee.recordID}});for(const a of assignments)await tx.update('employee_branches',a.recordID,{active:false});await tx.create('employee_branches',{employee_id:records.employee.recordID,branch_id:f.branchB,valid_from:'2020-01-01',can_receive_visits:false,active:true});},{actorId:f.adminId,networkId:f.networkId});
  execFileSync('python3',['scripts/config/sync-scopes.py','--user-id',user.userID],{cwd:ROOT,stdio:'ignore'});
  const inaccessibleReplay=await call('/v1/actions/WF-08',{operationKey:saleKey,request:saleRequest});assert.equal(inaccessibleReplay.status,403,JSON.stringify(inaccessibleReplay));assert.equal(inaccessibleReplay.body.error.code,'BRANCH_FORBIDDEN');
  // Remove membership but keep same previously issued JWT. Domain rechecks DB live.
  await api(`/system/roles/${scopedRole.roleID}/member/${user.userID}`,{method:'DELETE'});const revoked=await call('/v1/actions/WF-01',{operationKey:randomUUID(),request:{networkId:f.networkId,fullName:'TEST revoked'}});assert.equal(revoked.status,403,JSON.stringify(revoked));assert.equal(revoked.body.error.code,'ROLE_FORBIDDEN');
  await db.transaction(tx=>tx.update('employees',records.employee.recordID,{status:'inactive'}),{actorId:f.adminId,networkId:f.networkId});execFileSync('python3',['scripts/config/sync-scopes.py','--revoke-user',user.userID],{cwd:ROOT,stdio:'ignore'});
 }finally{if(server)await new Promise(resolve=>server.close(resolve));await db.close();}
});
