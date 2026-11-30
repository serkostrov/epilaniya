import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {ROOT} from '../config.mjs';
import {digest,Transaction} from '../store.mjs';
import {requireThat,failure} from '../errors.mjs';
import {actorContext,authorizeCommand} from './auth.mjs';
import {requireOperationPermission} from './operation-permissions.mjs';
import {resolveNativeActions} from './native-access.mjs';
import {nativeAccessWriter} from './native-client.mjs';
import {nativeRoles,decodeAccess,validateAccess,emptyAccess,accessCatalog,NAMESPACE_LABEL,ACCESS_LABEL,PROTECTED_HANDLES} from './access-policy.mjs';

const id=value=>typeof value==='string'&&/^\d+$/.test(value);
const timestamp=()=>new Date().toISOString();
const userResource=uid=>'corteza::system:user/'+uid;
const roleResource=rid=>'corteza::system:role/'+rid;
const workflowResource=flow=>'corteza::automation:workflow/'+flow.workflowID;
const accessName=value=>({0:'deny',1:'allow','-1':'inherit'})[value]??'inherit';
const giftMachine=handle=>typeof handle==='string'&&handle.startsWith('epilaniya-gift-wheel-');
const safeRole=(role,registry)=>role&&!role.deleted_at&&!PROTECTED_HANDLES.has(role.handle)&&!giftMachine(role.handle)&&!role.meta?.context&&(Object.hasOwn(registry.roles,role.handle)||role.handle.startsWith('epilaniya-role-'+registry.namespaceID+'-'));
export async function roleRows(tx){
 const roles=await nativeRoles(tx),rules=(await tx.query("SELECT rel_role::text,resource,operation,access FROM rbac_rules WHERE rel_role=ANY($1::bigint[]) AND operation='execute'",[roles.map(r=>r.roleID)])).rows;
 return roles.map(role=>{
  const actions=Object.fromEntries(Object.entries(tx.registry.workflows).map(([code,flow])=>[code,accessName(rules.find(rule=>rule.rel_role===role.roleID&&rule.resource===workflowResource(flow))?.access)]));
  const permissions={...decodeAccess(role.access),actions};
  return{...role,permissions,version:digest({name:role.name,handle:role.handle,meta:role.meta,access:role.access,updatedAt:role.updated_at,archivedAt:role.archived_at,actions}),protected:!safeRole(role,tx.registry)};
 });
}
async function memberships(tx,uid){return(await tx.query('SELECT rel_role::text FROM role_members WHERE rel_resource=$1 ORDER BY rel_role',[userResource(uid)])).rows.map(r=>r.rel_role);}
async function memberUsers(tx,rid){return(await tx.query("SELECT substring(rel_resource FROM '[0-9]+$') AS id FROM role_members WHERE rel_role=$1 AND rel_resource LIKE 'corteza::system:user/%' ORDER BY rel_resource",[rid])).rows.map(r=>r.id);}
export async function protectedUser(tx,uid){
 const user=(await tx.query('SELECT id::text,name,email,kind,handle FROM users WHERE id=$1 AND deleted_at IS NULL AND suspended_at IS NULL',[uid])).rows[0];
 if(!user||user.kind==='system'||user.handle==='epilaniya-widget-demo'||giftMachine(user.handle))return true;
 const roles=(await tx.query('SELECT r.handle FROM roles r JOIN role_members rm ON rm.rel_role=r.id WHERE rm.rel_resource=$1 AND r.deleted_at IS NULL',[userResource(uid)])).rows;
 return roles.some(r=>r.handle==='super-admin'||PROTECTED_HANDLES.has(r.handle)||giftMachine(r.handle)||['epilaniya-access-manager','epilaniya-capability-reader','epilaniya-widget-demo'].includes(r.handle));
}
async function assertUserScope(tx,actor,uid){
 requireThat(id(uid)&&!(await protectedUser(tx,uid)),'PROTECTED_USER','Системной учётной записью нельзя управлять здесь',403);
 const employees=await tx.list('employees',{where:{user_id:uid,status:'active'},scope:false,limit:100000});
 requireThat(employees.some(e=>e.network_id===actor.networkId),'NETWORK_FORBIDDEN','Пользователь не назначен в текущую сеть',403);
 if(!actor.superuser){
  const own=await tx.list('employees',{where:{user_id:actor.id,status:'active'},scope:false,limit:100000});
  requireThat(employees.every(e=>own.some(a=>a.network_id===e.network_id)),'NETWORK_FORBIDDEN','Роль действует во всех сетях пользователя. Для изменения нужен доступ к каждой из них.',403);
 }
}
async function assertRoleScope(tx,actor,role){
 requireThat(safeRole(role,tx.registry),'PROTECTED_ROLE','Системную или служебную роль нельзя изменять',403);
 if(!actor.superuser)for(const uid of await memberUsers(tx,role.roleID))await assertUserScope(tx,actor,uid);
}
export async function readAccess(tx,actor){
 authorizeCommand(actor,'WF-29');requireOperationPermission(actor,'manage_access');
 const roles=(await roleRows(tx)).filter(r=>!r.archived_at&&(safeRole(r,tx.registry)||PROTECTED_HANDLES.has(r.handle))),employees=await tx.list('employees',{where:{status:'active'},limit:100000});
 const users=[];
 for(const employee of employees){
  const uid=employee.user_id;if(!id(uid)||users.some(u=>u.userId===uid)||await protectedUser(tx,uid))continue;
  const user=(await tx.query('SELECT name,email FROM users WHERE id=$1',[uid])).rows[0];
  const ids=await memberships(tx,uid);
  users.push({userId:uid,name:employee.full_name||user.name,email:user.email,employeeId:employee.recordID,roles:ids.filter(id=>roles.some(r=>r.roleID===id)),version:digest(ids)});
 }
 return{roles:roles.filter(r=>!r.archived_at&&(safeRole(r,tx.registry)||PROTECTED_HANDLES.has(r.handle))).map(({roleID,handle,name,meta,version,protected:protectedRole,permissions})=>({roleID,handle,name,description:meta?.description??'',version,protected:protectedRole,permissions})),users,catalog:accessCatalog()};
}
export function validatePermissions(input,registry){
 const policy=validateAccess(input),actions=input.actions;
 requireThat(actions&&typeof actions==='object'&&!Array.isArray(actions)&&Object.keys(actions).every(code=>registry.workflows[code])&&Object.values(actions).every(value=>['allow','deny','inherit'].includes(value)),'INVALID_ACCESS','Некорректные разрешения действий');
 return{...policy,actions:Object.fromEntries(Object.keys(registry.workflows).map(code=>[code,actions[code]??'inherit']))};
}
// A configurable role cannot remove its editor's final route back to this screen.
function assertSelfAccess(actor,roles,nextIds,replacement){
 if(actor.superuser)return;
 const access=nextIds.map(rid=>(replacement?.roleID===rid?replacement:roles.find(r=>r.roleID===rid))?.permissions.actions['WF-29']??'inherit');
 requireThat(access.includes('allow')&&!access.includes('deny')&&nextIds.some(rid=>(replacement?.roleID===rid?replacement:roles.find(r=>r.roleID===rid))?.permissions.operations.includes('manage_access')),'SELF_ACCESS_LOCKOUT','Нельзя отозвать у себя последний доступ к управлению ролями',409);
}
async function validateIntent(tx,actor,r){
 authorizeCommand(actor,'WF-29');requireOperationPermission(actor,'manage_access');const roles=await roleRows(tx);
 if(r.mode==='access_role_save'){
  requireThat(typeof r.name==='string'&&r.name.trim().length>0&&r.name.trim().length<=120,'ROLE_NAME_REQUIRED','Введите название роли (до 120 символов)');
  requireThat(r.description===undefined||typeof r.description==='string'&&r.description.length<=1000,'INVALID_DESCRIPTION','Описание роли слишком длинное');
  const permissions=validatePermissions(r.permissions,tx.registry);
  requireThat(r.roleId===undefined||id(r.roleId),'INVALID_ROLE','Неверный идентификатор роли');
  const duplicate=(await tx.query('SELECT id::text FROM roles WHERE name=$1 AND deleted_at IS NULL AND ($2::bigint IS NULL OR id<>$2)',[r.name.trim(),r.roleId??null])).rows[0];
  requireThat(!duplicate,'ROLE_NAME_EXISTS','Роль с таким названием уже существует',409);
  const role=r.roleId?roles.find(x=>x.roleID===r.roleId):null;
  if(r.roleId){await assertRoleScope(tx,actor,role);requireThat(!role.archived_at,'ROLE_ARCHIVED','Изменение этой роли ещё выполняется',409);requireThat(r.expectedVersion===role.version,'ACCESS_VERSION_CONFLICT','Роль уже изменена. Обновите список.',409);}
  const current=await memberships(tx,actor.id);
  if(role&&current.includes(role.roleID))assertSelfAccess(actor,roles,current,{...role,permissions});
  return{mode:r.mode,roleId:role?.roleID,name:r.name.trim(),description:r.description??'',permissions,expectedVersion:r.expectedVersion,before:role?{roleId:role.roleID,name:role.name,description:role.meta?.description??'',permissions:role.permissions}:null};
 }
 requireThat(r.mode==='access_assign_roles','INVALID_MODE','Неизвестный режим управления доступом');
 await assertUserScope(tx,actor,r.userId);
 requireThat(Array.isArray(r.roleIds)&&r.roleIds.every(id)&&new Set(r.roleIds).size===r.roleIds.length,'INVALID_ROLE','Выберите роли без повторов');
 for(const rid of r.roleIds)requireThat(roles.some(role=>role.roleID===rid&&!role.protected&&!role.archived_at),'PROTECTED_ROLE','Эта роль недоступна для назначения',403);
 const current=await memberships(tx,r.userId);
 requireThat(r.expectedVersion===digest(current),'ACCESS_VERSION_CONFLICT','Роли пользователя уже изменены. Обновите список.',409);
 const managed=roles.filter(role=>!role.protected).map(r=>r.roleID);
 const next=[...current.filter(rid=>!managed.includes(rid)),...r.roleIds];
 if(r.userId===actor.id)assertSelfAccess(actor,roles,next);
 return{mode:r.mode,userId:r.userId,roleIds:r.roleIds.sort(),expectedVersion:r.expectedVersion,before:{roleIds:current}};
}
export async function enqueueAccessChange(tx,actor,r,ctx){
 await tx.lock('access-intent:'+tx.registry.namespaceID);
 const intent=await validateIntent(tx,actor,r);
 await tx.query('INSERT INTO epilaniya_access_changes(id,network_id,actor_id,request) VALUES($1,$2,$3,$4)',[tx.operationId,actor.networkId,actor.id,intent]);
 const changeId=tx.operationId;
 const result={changeId,state:'pending'};
 ctx.afterCommit.push(async()=>{await processAccessChanges(ctx.engine.db,{changeId});const row=(await ctx.engine.db.pool.query('SELECT * FROM epilaniya_access_changes WHERE id=$1',[changeId])).rows[0];Object.assign(result,changeView(row));});
 return result;
}
const changeView=row=>({changeId:String(row.id),state:row.state,...(row.result?{result:row.result}:{}),...(row.error?{error:row.error}:{})});
export async function readAccessChange(tx,actor,changeId){
 authorizeCommand(actor,'WF-29');requireOperationPermission(actor,'manage_access');requireThat(id(changeId),'INVALID_ID','Неверный идентификатор');
 const row=(await tx.query('SELECT * FROM epilaniya_access_changes WHERE id=$1 AND network_id=$2',[changeId,actor.networkId])).rows[0];
 requireThat(row,'NOT_FOUND','Изменение не найдено',404);return changeView(row);
}
export function syncUserScopes(uid,revoke=false){return new Promise((resolve,reject)=>{
 const child=spawn('python3',['scripts/config/sync-scopes.py',revoke?'--revoke-user':'--user-id',uid],{cwd:ROOT,stdio:['ignore','ignore','pipe']});
 child.on('error',reject);child.stderr.resume();child.on('close',code=>code===0?resolve():reject(new Error('Native scope synchronization failed')));
});}
async function roleById(tx,rid){return(await nativeRoles(tx)).find(r=>r.roleID===rid);}
export async function applyAccessPlan(tx,job,{native=nativeAccessWriter,syncScopes=syncUserScopes}={}){
 const r=job.request,namespace=String(tx.registry.namespaceID),credentials=JSON.parse(fs.readFileSync(path.join(ROOT,'.runtime/access-manager-client.json'),'utf8'));
 const grantTarget=async rid=>{
  const role=await roleById(tx,rid);
  requireThat(safeRole(role,tx.registry)||rid===credentials.guardRoleID,'PROTECTED_ROLE','Служебная роль защищена',403);
  await native(`/system/permissions/${credentials.roleID}/rules`,{method:'PATCH',body:{rules:['read','update','delete','members.manage'].map(operation=>({roleID:credentials.roleID,resource:roleResource(rid),operation,access:'allow'}))}});
  const actual=(await tx.query('SELECT operation,access FROM rbac_rules WHERE rel_role=$1 AND resource=$2',[credentials.roleID,roleResource(rid)])).rows;
  const expected=['delete','members.manage','read','update'];
  requireThat(actual.length===expected.length&&actual.every(rule=>rule.access===1&&expected.includes(rule.operation)),'ACCESS_BRIDGE_READBACK_FAILED','Corteza ещё не подтвердила служебный доступ',503);
 };
 if(r.mode==='scope_sync'){
  for(const uid of r.userIds)await syncScopes(uid);
  return{scopeSynchronization:'applied'};
 }
 if(r.mode==='access_role_save'){
  const handle='epilaniya-role-'+namespace+'-'+job.id;
  let role=r.roleId?await roleById(tx,r.roleId):(await nativeRoles(tx)).find(role=>role.handle===handle);
  if(!role){await native('/system/roles/',{method:'POST',body:{name:r.name,handle,meta:{description:r.description},labels:{[NAMESPACE_LABEL]:namespace,[ACCESS_LABEL]:JSON.stringify(emptyAccess())}}});role=(await nativeRoles(tx)).find(role=>role.handle===handle);}
  requireThat(safeRole(role,tx.registry),'PROTECTED_ROLE','Роль защищена',403);
  await grantTarget(role.roleID);
  // Remove the role from live identities while its labels and native rules differ.
  if(!role.archived_at)await native(`/system/roles/${role.roleID}/archive`,{method:'POST'});
  for(const uid of await memberUsers(tx,role.roleID))await syncScopes(uid,true);
  const actions=r.permissions.actions,{actions:_,...policy}=r.permissions;
  await native(`/automation/permissions/${role.roleID}/rules`,{method:'PATCH',body:{rules:Object.entries(tx.registry.workflows).map(([code,flow])=>({roleID:role.roleID,resource:workflowResource(flow),operation:'execute',access:actions[code]}))}});
  const current=await native(`/system/roles/${role.roleID}`);
  await native(`/system/roles/${role.roleID}`,{method:'PUT',body:{name:r.name,handle:role.handle,meta:{...(current.meta??{}),description:r.description},labels:{...(current.labels??{}),[NAMESPACE_LABEL]:namespace,[ACCESS_LABEL]:JSON.stringify(policy)},...(current.updatedAt?{updatedAt:current.updatedAt}:{})}});
  const saved=(await roleRows(tx)).find(x=>x.roleID===role.roleID);
  requireThat(saved.name===r.name&&(saved.meta?.description??'')===r.description&&digest(saved.permissions)===digest(r.permissions),'ACCESS_READBACK_FAILED','Corteza ещё не подтвердила права',503);
  await native(`/system/roles/${role.roleID}/unarchive`,{method:'POST'});
  const {ensureRolePosition}=await import('./staff-position-role.mjs');
  await ensureRolePosition(tx,saved);
  for(const uid of await memberUsers(tx,role.roleID))await syncScopes(uid);
  return{roleId:role.roleID};
 }
 const roles=await nativeRoles(tx),managed=roles.filter(role=>safeRole(role,tx.registry));
 await syncScopes(r.userId,true);
 requireThat(id(credentials.guardRoleID),'ACCESS_GUARD_MISSING','Защитная роль приложения не настроена',503);
 await grantTarget(credentials.guardRoleID);
 if(!(await memberships(tx,r.userId)).includes(credentials.guardRoleID))await native(`/system/roles/${credentials.guardRoleID}/member/${r.userId}`,{method:'POST'});
 // Revoke first; intermediate memberships must never be a union of old/new grants.
 for(const adding of [false,true])for(const role of managed){
  const current=await memberships(tx,r.userId),has=current.includes(role.roleID),want=r.roleIds.includes(role.roleID);
  if(has!==want&&want===adding){await grantTarget(role.roleID);await native(`/system/roles/${role.roleID}/member/${r.userId}`,{method:want?'POST':'DELETE'});}
 }
 requireThat(digest((await memberships(tx,r.userId)).filter(rid=>managed.some(r=>r.roleID===rid)).sort())===digest([...r.roleIds].sort()),'ACCESS_READBACK_FAILED','Corteza ещё не подтвердила назначение ролей',503);
 await syncScopes(r.userId);
 return{userId:r.userId,requiresFreshLogin:true};
}
export async function processAccessChanges(db,{changeId,native,syncScopes}={}){
 const client=await db.pool.connect(),lock='access-apply:'+db.registry.namespaceID;
 let acquired=false;
 try{
  acquired=(await client.query('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS acquired',[lock])).rows[0].acquired;if(!acquired)return;
  const jobs=(await client.query("SELECT * FROM epilaniya_access_changes WHERE state IN ('pending','applying') AND next_attempt_at<=now() AND ($1::bigint IS NULL OR id=$1) ORDER BY created_at LIMIT 10",[changeId??null])).rows;
  for(const job of jobs){
   const tx=new Transaction(client,db.registry,{actorId:String(job.actor_id),networkId:String(job.network_id)});tx.operationId=String(job.id);
   try{
    if(job.request.mode==='scope_sync'&&job.request.transactionId){
     const state=(await client.query('SELECT pg_xact_status($1::xid8) AS state',[job.request.transactionId])).rows[0].state;
     if(state==='in progress')continue;
     tx.operationId=null;
    }
    if(job.state==='pending'){
     try{const actor=await actorContext(tx,String(job.actor_id),String(job.network_id));actor.allowedActions=await resolveNativeActions(tx,actor);await validateIntent(tx,actor,job.request);}
     catch(error){if(!error.status||error.status>=500)throw error;await client.query("UPDATE epilaniya_access_changes SET state='failed',error=$2,updated_at=now() WHERE id=$1",[job.id,failure(error).error]);await tx.update('business_operations',String(job.id),{state:'rejected',finished_at:timestamp(),error_code:error.code,result_json:{changeId:String(job.id),state:'failed',error:failure(error).error}});await finishReceipt(client,job.id);continue;}
     await client.query("UPDATE epilaniya_access_changes SET state='applying',updated_at=now() WHERE id=$1",[job.id]);
    }
    const result=await applyAccessPlan(tx,job,{native,syncScopes});
    await client.query('BEGIN');
    try{
     await client.query("UPDATE epilaniya_access_changes SET state='applied',result=$2,error=NULL,updated_at=now() WHERE id=$1",[job.id,result]);
     const {before,...intent}=job.request;
     await tx.audit('business_operations',String(job.id),'access_applied',before??null,{...intent,result});
     if(job.request.mode!=='scope_sync')await tx.update('business_operations',String(job.id),{state:'succeeded',finished_at:timestamp(),result_json:{changeId:String(job.id),state:'applied',result}});
     await finishReceipt(client,job.id);await client.query('COMMIT');
    }catch(error){await client.query('ROLLBACK');throw error;}
   }catch(error){
    await client.query("UPDATE epilaniya_access_changes SET attempts=attempts+1,error=$2,next_attempt_at=now()+interval '10 seconds',updated_at=now() WHERE id=$1",[job.id,{code:'ACCESS_SYNC_PENDING',message:'Изменение сохранено. Ожидается подтверждение Corteza.'}]);
    console.error(JSON.stringify({event:'access_sync_pending',changeId:String(job.id),code:error.code??error.name}));
   }
  }
 }finally{if(acquired)await client.query('SELECT pg_advisory_unlock(hashtextextended($1,0))',[lock]);client.release();}
}
async function finishReceipt(client,id){
 const row=(await client.query('SELECT * FROM epilaniya_access_changes WHERE id=$1',[id])).rows[0];
 if(row.request.mode==='scope_sync')return;
 await client.query("UPDATE epilaniya_command_receipts SET response=jsonb_set(response,'{result}',$2::jsonb) WHERE operation_id=$1 AND response->>'ok'='true'",[id,JSON.stringify(changeView(row))]);
}
export async function enqueueScopeSync(tx,userIds,ctx){
 const unique=[...new Set(userIds.filter(id))];if(!unique.length)return;
 // Persist independently BEFORE revocation. A full transaction rollback must
 // still restore native scopes from the committed employee/branch rows.
 const transactionId=(await tx.query('SELECT pg_current_xact_id()::text AS id')).rows[0].id;
 await ctx.engine.db.outsideTransaction("INSERT INTO epilaniya_access_changes(id,network_id,actor_id,request,state) VALUES($1,$2,$3,$4,'applying') ON CONFLICT(id) DO NOTHING",[tx.operationId,tx.networkId,tx.actorId,{mode:'scope_sync',userIds:unique,transactionId}]);
 ctx.afterCommit.push(()=>processAccessChanges(ctx.engine.db,{changeId:tx.operationId}));
}
