import {authorizeCommand,authorizeReplay} from '../access/auth.mjs';
import {requireExpectedActor} from '../access/action-context.mjs';
import {requireOperationPermission} from '../access/operation-permissions.mjs';
import {roleRows} from '../access/access-management.mjs';
import {digest,identifier} from '../store.mjs';
import {requireThat} from '../errors.mjs';

const COMMAND='WF-29';
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const id=value=>typeof value==='string'&&/^[1-9][0-9]{0,18}$/.test(value)&&BigInt(value)<=9223372036854775807n;
const exactKeys=(value,keys)=>object(value)&&Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));
const date=value=>value!=null&&Number.isFinite(new Date(value).getTime());

/** This envelope is separate from workflow input: never rewrite the original request. */
export function parseCommandStatusEnvelope(envelope,actorId){
 requireThat(exactKeys(envelope,['expectedActorId','operationKey','request']),'INVALID_REQUEST','Передайте исходный запрос, ключ и пользователя',422);
 requireThat(id(envelope.expectedActorId),'INVALID_EXPECTED_ACTOR','Укажите пользователя исходной операции',422);
 requireExpectedActor(actorId,envelope.expectedActorId);
 requireThat(typeof envelope.operationKey==='string'&&envelope.operationKey.length>=8&&envelope.operationKey.length<=200,'OPERATION_KEY_REQUIRED','Укажите исходный ключ операции',422);
 requireThat(object(envelope.request)&&id(envelope.request.networkId),'NETWORK_REQUIRED','Укажите сеть исходной операции',422);
 return envelope;
}

function supported(request){
 const keys=['networkId','branchId','mode','employeeId','expectedRevision','employee','branches','accessRoleId','userId','reason'];
 return Object.keys(request).every(key=>keys.includes(key))&&(!Object.hasOwn(request,'mode')||request.mode==='staff')&&
  id(request.employeeId)&&Number.isSafeInteger(request.expectedRevision)&&request.expectedRevision>=1&&
  (!Object.hasOwn(request,'userId')||id(request.userId))&&(!Object.hasOwn(request,'accessRoleId')||id(request.accessRoleId))&&
  (!Object.hasOwn(request,'branchId')||id(request.branchId))&&
  (!Object.hasOwn(request,'employee')||object(request.employee)&&!Object.hasOwn(request.employee,'user_id'))&&
  (!Object.hasOwn(request,'branches')||Array.isArray(request.branches)&&request.branches.length<=10000&&request.branches.every(row=>object(row)&&id(row.branchId)));
}

async function selectedRoleAllowed(tx,actor,request){
 if(!request.accessRoleId)return true;
 const role=(await roleRows(tx)).find(row=>row.roleID===request.accessRoleId&&!row.protected&&!row.archived_at);
 if(!role)return false;
 const assigned=(await tx.query('SELECT 1 FROM role_members WHERE rel_resource=$1 AND rel_role=$2 LIMIT 1',[
  'corteza::system:user/'+request.userId,request.accessRoleId])).rows.length===1;
 if(!assigned)requireOperationPermission(actor,'manage_access');
 return true;
}

/** Called in a READ ONLY, REPEATABLE READ transaction. No workflow or repair is run. */
export async function readCommandStatus(tx,actor,input){
 const envelope=parseCommandStatusEnvelope(input,actor.id),request=envelope.request;
 requireThat(actor.networkId===request.networkId&&tx.networkId===request.networkId,'NETWORK_FORBIDDEN','Нет доступа к сети',403);
 authorizeCommand(actor,COMMAND);requireOperationPermission(actor,'manage_employee_profiles');
 const requestHash=digest({code:COMMAND,request});
 const unresolved={command:COMMAND,actorId:actor.id,networkId:request.networkId,operationKey:envelope.operationKey,requestHash,state:'unresolved',allowNewAttempt:false};
 if(!supported(request))return unresolved;
 const receipt=(await tx.query('SELECT * FROM epilaniya_command_receipts WHERE network_id=$1 AND operation_key=$2 AND actor_id=$3 AND command=$4',[
  request.networkId,envelope.operationKey,actor.id,COMMAND])).rows[0];
 if(!receipt||String(receipt.network_id)!==actor.networkId||String(receipt.actor_id)!==actor.id||receipt.command!==COMMAND||receipt.operation_key!==envelope.operationKey||receipt.request_hash!==requestHash)return unresolved;
 const response=receipt.response;
 if(receipt.status!==500||!exactKeys(response,['ok','operationId','error'])||response.ok!==false||response.error?.code!=='INTERNAL_ERROR'||!id(String(receipt.operation_id??''))||response.operationId!==String(receipt.operation_id))return unresolved;
 const operationId=String(receipt.operation_id),operation=await tx.get('business_operations',operationId,{optional:true});
 if(!operation||operation.network_id!==actor.networkId||operation.actor_id!==actor.id||operation.command_code!==COMMAND||
  operation.idempotency_key!==envelope.operationKey||operation.request_hash!==requestHash||operation.state!=='failed'||
  operation.error_code!=='INTERNAL_ERROR'||!exactKeys(operation.result_json,['error'])||operation.result_json.error?.code!=='INTERNAL_ERROR'||!date(operation.finished_at))return unresolved;
 const employee=await tx.get('employees',request.employeeId,{optional:true});
 if(!employee||employee.revision!==request.expectedRevision||!id(employee.user_id)||
  Object.hasOwn(request,'userId')&&request.userId!==employee.user_id)return unresolved;
 // These are live write/replay scopes, without creating a position or assigning roles.
 await authorizeReplay(tx,actor,request,COMMAND);await authorizeReplay(tx,actor,response);
 if(!await selectedRoleAllowed(tx,actor,{...request,userId:employee.user_id}))return unresolved;
 const recovery=(await tx.query('SELECT * FROM epilaniya_access_changes WHERE id=$1 AND network_id=$2 AND actor_id=$3',[
  operationId,actor.networkId,actor.id])).rows[0];
 if(!recovery||String(recovery.id)!==operationId||String(recovery.network_id)!==actor.networkId||String(recovery.actor_id)!==actor.id||
  !exactKeys(recovery.request,['mode','userIds','transactionId'])||recovery.request.mode!=='scope_sync'||
  !Array.isArray(recovery.request.userIds)||recovery.request.userIds.length!==1||recovery.request.userIds[0]!==employee.user_id||
  typeof recovery.request.transactionId!=='string'||!/^[1-9]\d{0,19}$/.test(recovery.request.transactionId)||BigInt(recovery.request.transactionId)>18446744073709551615n||
  !date(recovery.created_at)||!date(recovery.updated_at)||new Date(recovery.updated_at)<new Date(recovery.created_at))return unresolved;
 // Engine commits the failed receipt after rolling back business_effects. An
 // old/missing xid status cannot prove the origin transaction has finished.
 const origin=(await tx.query('SELECT pg_xact_status($1::xid8) AS state',[recovery.request.transactionId])).rows[0];
 if(origin?.state!=='committed')return unresolved;
 if(['pending','applying'].includes(recovery.state))return{...unresolved,state:'pending'};
 if(recovery.state!=='applied'||recovery.error!=null||!exactKeys(recovery.result,['scopeSynchronization'])||recovery.result.scopeSynchronization!=='applied')return unresolved;
 const audits=tx.module('audit_events'),operations=tx.module('business_operations');
 const effects=(await tx.query(`SELECT
  EXISTS(SELECT 1 FROM ${identifier(audits.table)} WHERE rel_namespace=$1 AND rel_module=$2 AND "values"->'network_id'->>0=$3 AND "values"->'operation_id'->>0=$4) AS audit,
  EXISTS(SELECT 1 FROM ${identifier(operations.table)} WHERE rel_namespace=$1 AND rel_module=$5 AND "values"->'network_id'->>0=$3 AND "values"->'correlation_id'->>0=$4) AS child,
  EXISTS(SELECT 1 FROM epilaniya_access_changes ac JOIN ${identifier(operations.table)} bo ON bo.id=ac.id WHERE bo.rel_namespace=$1 AND bo.rel_module=$5 AND bo."values"->'network_id'->>0=$3 AND bo."values"->'correlation_id'->>0=$4) AS plan`,[
  String(tx.registry.namespaceID),String(audits.moduleID),actor.networkId,operationId,String(operations.moduleID)])).rows[0];
 if(!effects||effects.audit!==false||effects.child!==false||effects.plan!==false)return unresolved;
 return{...unresolved,operationId,state:'failed',errorCode:'INTERNAL_ERROR',allowNewAttempt:true};
}
