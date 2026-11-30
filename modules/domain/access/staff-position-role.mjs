import {roleRows,enqueueAccessChange} from './access-management.mjs';
import {requireThat} from '../errors.mjs';
import {requireOperationPermission} from './operation-permissions.mjs';
import {digest} from '../store.mjs';

export async function ensureRolePosition(tx,role) {
 const code='role-'+role.roleID;
 await tx.lock(`staff-position:${tx.networkId}:${code}`);
 const rows=await tx.list('positions',{where:{code},limit:2});
 requireThat(rows.length<=1,'POSITION_ROLE_CONFLICT','Должность требует сверки',409);
 if(rows[0])return rows[0].name===role.name&&rows[0].active===true?rows[0]:tx.update('positions',rows[0].recordID,{name:role.name,active:true},{expectedRevision:rows[0].revision,audit:true});
 return tx.create('positions',{code,name:role.name,active:true},{audit:true});
}
export async function readStaffContext(tx,actor) {
 requireOperationPermission(actor,'manage_employee_profiles');
 const positions=await tx.list('positions',{where:{active:'true'},limit:10000});
 const roles=(await roleRows(tx)).filter(role=>!role.protected&&!role.archived_at);
 return{positions,roles:roles.map(role=>({roleID:role.roleID,name:role.name,protected:false,positionId:positions.find(position=>position.code==='role-'+role.roleID)?.recordID}))};
}
export async function selectedStaffRole(tx,actor,r) {
 if(r.accessRoleId===undefined)return null;
 requireThat(typeof r.accessRoleId==='string'&&/^[1-9]\d*$/.test(r.accessRoleId),'INVALID_ROLE','Выберите должность');
 const role=(await roleRows(tx)).find(role=>role.roleID===r.accessRoleId&&!role.protected&&!role.archived_at);
 requireThat(role,'PROTECTED_ROLE','Эта должность недоступна для назначения',403);
 return{role,position:await ensureRolePosition(tx,role)};
}
export async function assignStaffPositionRole(tx,actor,userId,role,ctx) {
 if(await staffRoleIsAssigned(tx,userId,role))return null;
 requireOperationPermission(actor,'manage_access');
 const memberships=(await tx.query('SELECT rel_role::text FROM role_members WHERE rel_resource=$1 ORDER BY rel_role',['corteza::system:user/'+userId])).rows.map(row=>row.rel_role);
 const child=await tx.create('business_operations',{command_code:'WF-29',idempotency_key:'staff-role:'+tx.operationId,request_hash:digest({userId,roleId:role.roleID}),actor_id:actor.id,branch_scope_json:actor.branches,state:'running',accepted_at:new Date().toISOString(),correlation_id:tx.operationId});
 const parentId=tx.operationId;tx.operationId=child.recordID;
 try{return await enqueueAccessChange(tx,actor,{mode:'access_assign_roles',userId,roleIds:[role.roleID],expectedVersion:digest(memberships)},ctx);}
 finally{tx.operationId=parentId;}
}

export async function staffRoleIsAssigned(tx,userId,role) {
 const managed=new Set((await roleRows(tx)).filter(row=>!row.protected&&!row.archived_at).map(row=>row.roleID));
 const memberships=(await tx.query('SELECT rel_role::text FROM role_members WHERE rel_resource=$1 ORDER BY rel_role',['corteza::system:user/'+userId])).rows.map(row=>row.rel_role).filter(id=>managed.has(id));
 return memberships.includes(role.roleID);
}
