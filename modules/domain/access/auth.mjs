import {certificatePublicProjection} from '../finance/certificate-private-receiver.mjs';
import {canReadFinanceOverview,requireFinanceOverview,overviewModules,overviewActions,financePrivateFields,cashPrivateFields,visibleFinanceRecord} from '../finance/finance-visibility.mjs';
import {nativeRoles,decodeAccess,mergeAccess,canAccess,allBranches,OPERATION_LABELS} from './access-policy.mjs';
import {settings,definitions,blueprint} from '../config.mjs';
import {requireThat,DomainError} from '../errors.mjs';
import {requireOperationPermission} from './operation-permissions.mjs';
import {decode,identifier} from '../store.mjs';
// Coalesce only requests already in flight. Never cache a completed identity or
// permission decision: the next request must recheck the native session.
const pendingAuthentication = new Map();
async function authenticateNative(bearer) {
  const response=await fetch(settings().corteza+'/auth/oauth2/userinfo',{headers:{authorization:bearer},signal:AbortSignal.timeout(10000)});
  requireThat(response.status!==429&&response.status<500,'AUTH_TEMPORARILY_UNAVAILABLE','Проверка сессии временно недоступна. Повторите запрос.',503);
  requireThat(response.ok,'UNAUTHENTICATED','Сессия недействительна',401);
  const user=await response.json();requireThat(/^\d+$/.test(String(user.sub??'')),'UNAUTHENTICATED','Не удалось проверить пользователя',401);return String(user.sub);
}
export async function authenticate(bearer) {
  requireThat(/^Bearer [^\s]+$/.test(bearer??''),'UNAUTHENTICATED','Войдите в Corteza',401);
  let pending=pendingAuthentication.get(bearer);
  if(!pending){
    pending=authenticateNative(bearer).finally(()=>pendingAuthentication.delete(bearer));
    pendingAuthentication.set(bearer,pending);
  }
  return pending;
}
// Identity queries are scoped by user/employee; never truncate live assignments.
async function identityRecords(tx,handle,where) {
  const module=tx.module(handle),args=[String(module.moduleID),String(tx.registry.namespaceID)];
  const predicates=['rel_module=$1','rel_namespace=$2','deleted_at IS NULL'];
  for(const [field,value] of Object.entries(where)){args.push(String(value));predicates.push(`"values"->'${field}'->>0=$${args.length}`);}
  return(await tx.query(`SELECT * FROM ${identifier(module.table)} WHERE ${predicates.join(' AND ')} ORDER BY id`,args)).rows.map(row=>decode(handle,row));
}
async function liveIdentity(tx,actorId) {
  const user=(await tx.query('SELECT id,name FROM users WHERE id=$1 AND deleted_at IS NULL AND suspended_at IS NULL',[actorId])).rows[0];
  requireThat(user,'ACTOR_DISABLED','Пользователь отключён',403);
  const membership=(await tx.query(`SELECT r.id::text,r.handle FROM roles r JOIN role_members rm ON rm.rel_role=r.id WHERE rm.rel_resource=$1 AND r.deleted_at IS NULL AND r.archived_at IS NULL`,['corteza::system:user/'+actorId])).rows;
  const roles=membership.map(r=>r.handle),roleIds=membership.map(r=>r.id);
  const superuser=roles.includes('super-admin');
  const mapped=Object.entries(tx.registry.roles??{}).filter(([,id])=>roleIds.includes(String(typeof id==='object'?id.roleID:id))).map(([key])=>key);
  const managed=(await nativeRoles(tx)).filter(role=>!role.archived_at&&roleIds.includes(role.roleID));
  const access=mergeAccess(managed.map(role=>decodeAccess(role.access)));
  const effective=[...new Set([...roles,...mapped,...(roles.includes('epilaniya-accountant')?['financier']:[])])];
  requireThat(superuser||managed.length>0,'ROLE_FORBIDDEN','Нет действующей роли Epilaniya',403);
  const employees=await identityRecords(tx,'employees',{user_id:actorId,status:'active'});
  return{id:String(actorId),name:user.name||employees[0]?.full_name||'Пользователь',roles:effective,roleIds,superuser,employees,access};
}
export async function userContext(tx,actorId) {
  const identity=await liveIdentity(tx,actorId),module=tx.module('networks');
  const ids=[...new Set(identity.employees.map(employee=>employee.network_id))];
  const networks=(await tx.query(`SELECT * FROM ${identifier(module.table)} WHERE rel_module=$1 AND rel_namespace=$2 AND deleted_at IS NULL ${identity.superuser?'':'AND id::text=ANY($3::text[])'} ORDER BY id`,[String(module.moduleID),String(tx.registry.namespaceID),...(identity.superuser?[]:[ids])])).rows.map(row=>decode('networks',row));
  return{userId:identity.id,name:identity.name,networks:networks.map(network=>network.recordID),networkOptions:networks.map(network=>({recordID:network.recordID,name:network.name||network.code||network.recordID}))};
}
export async function actorContext(tx,actorId,networkId) {
  const {employees,...identity}=await liveIdentity(tx,actorId);
  const employee=employees.find(e=>e.network_id===String(networkId));
  requireThat(identity.superuser||employee,'NETWORK_FORBIDDEN','Нет действующего назначения в сети',403);
  const network=await tx.get('networks',String(networkId));
  const today=localDateInZone(network.timezone);
  const assignments=employee?await identityRecords(tx,'employee_branches',{employee_id:employee.recordID,active:'true'}):[];
  const branches=assignments.filter(a=>a.network_id===String(networkId)&&a.valid_from<=today&&(!a.valid_to||a.valid_to>=today)).map(a=>a.branch_id);
  return {...identity,networkId:String(networkId),employeeId:employee?.recordID,branches,scopeDate:today};
}
export function localDateInZone(timeZone,instant=new Date()) {
  requireThat(timeZone,'NETWORK_TIMEZONE_REQUIRED','Не указан часовой пояс сети',503);
  const parts=Object.fromEntries(new Intl.DateTimeFormat('en-CA',{
    timeZone,year:'numeric',month:'2-digit',day:'2-digit',
  }).formatToParts(instant).map(part=>[part.type,part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}
export function hasRole(actor,...allowed){return actor.superuser||allowed.some(x=>actor.roles.some(r=>r===x||r===`epilaniya-${x}`||r===`epilaniya_${x}`));}
export function requireRole(actor,...roles){requireThat(hasRole(actor,...roles),'ROLE_FORBIDDEN','Недостаточно прав для действия',403);}
export function requireBranch(actor,id){requireThat(id,'BRANCH_REQUIRED','Укажите филиал');requireThat(allBranches(actor)||actor.branches.includes(String(id)),'BRANCH_FORBIDDEN','Нет доступа к филиалу',403);}
export function isSourceScopedProduct(record){
 const config=record?.configuration_snapshot_json,marker=config?.sourceOpening;
 return record?.module==='client_products'&&typeof record.source_snapshot_id==='string'&&/^[1-9][0-9]*$/.test(record.source_snapshot_id)&&config?.origin==='yclients_opening_v1'&&marker&&typeof marker==='object'&&!Array.isArray(marker)&&marker.financialBasis==='unresolved';
}
const branchIdsValid=ids=>Array.isArray(ids)&&ids.length>0&&ids.every(id=>typeof id==='string'&&/^[1-9][0-9]*$/.test(id))&&new Set(ids).size===ids.length;
const sourceCandidate=record=>record?.module==='client_products'&&record.source_snapshot_id!=null&&record.source_snapshot_id!=='';
function sourceScopeValid(record){
 if(record.module==='source_package_snapshots')return typeof record.branch_id==='string'&&/^[1-9][0-9]*$/.test(record.branch_id);
 if(!sourceCandidate(record))return true;
 return isSourceScopedProduct(record)&&typeof record.branch_id==='string'&&/^[1-9][0-9]*$/.test(record.branch_id)&&branchIdsValid(record.allowed_branch_ids);
}
export function requireRecord(actor,record){
 const networkRecord=record.module==='networks';
 requireThat(networkRecord?record.recordID===actor.networkId:record.network_id===actor.networkId,'NETWORK_FORBIDDEN','Нет доступа к сети',403);
 requireThat(sourceScopeValid(record),'BRANCH_FORBIDDEN','Не определена область исходного продукта',403);
 const sourceProduct=isSourceScopedProduct(record),sourceSnapshot=record.module==='source_package_snapshots';
 if(sourceProduct&&!allBranches(actor))requireThat(record.allowed_branch_ids.some(id=>actor.branches.includes(id)),'BRANCH_FORBIDDEN','Продукт недоступен в филиале',403);
 if((sourceProduct||sourceSnapshot)&&!allBranches(actor))requireThat(branchIdsValid(record._branchIds)&&record._branchIds.some(id=>actor.branches.includes(id)),'BRANCH_FORBIDDEN','Нет доступа к исходному продукту',403);
 if(record.module==='visit_categories')requireThat(record.branch_id,'BRANCH_FORBIDDEN','Не определён филиал категории записи',403);
 if(!allBranches(actor)){
  if(record.module==='calls')requireThat(record.branch_id,'BRANCH_FORBIDDEN','Не определён филиал звонка',403);
  if(record.module==='call_analyses')requireThat(Array.isArray(record._branchIds)&&record._branchIds.length>0,'BRANCH_FORBIDDEN','Не определён филиал разбора звонка',403);
 }
 for(const k of ['branch_id','origin_branch_id','cash_branch_id'])if(record[k]&&!(k==='branch_id'&&(sourceProduct||sourceSnapshot)))requireBranch(actor,record[k]);
 if(record._branchIds?.length)requireThat(allBranches(actor)||record._branchIds.some(id=>actor.branches.includes(id)),'BRANCH_FORBIDDEN','Нет доступа к записи филиала',403);
}
export function authorizeRetailItemPatch(actor,current,patch){
 requireRecord(actor,current);
 if(allBranches(actor))return;
 // A shared item changes for every listed branch; reading one branch is not
 // enough to edit it. Empty branch_ids means network-wide visibility.
 const currentIds=current.branch_ids;
 requireThat(Array.isArray(currentIds)&&currentIds.length>0&&currentIds.every(id=>actor.branches.includes(String(id))),
  'BRANCH_FORBIDDEN','Нет права изменять товар другого филиала',403);
 if(Object.hasOwn(patch,'branch_ids')){
  const nextIds=patch.branch_ids;
  requireThat(Array.isArray(nextIds)&&nextIds.length>0&&nextIds.every(id=>
   currentIds.includes(String(id))&&actor.branches.includes(String(id))),
  'BRANCH_FORBIDDEN','Нельзя расширить доступность товара по филиалам',403);
 }
}
export function authorizeRetailItemCreate(actor,values){
 if(allBranches(actor))return;
 const branchIds=values.branch_ids;
 requireThat(Array.isArray(branchIds)&&branchIds.length>0&&branchIds.every(id=>actor.branches.includes(String(id))),
  'BRANCH_FORBIDDEN','Укажите только доступные филиалы товара',403);
}
const commands=new Set(blueprint.workflows.map(workflow=>workflow.code));
export function authorizeCommand(actor,code){
 if(overviewActions.has(code))requireFinanceOverview(actor);
 requireThat(commands.has(code),'UNKNOWN_COMMAND','Неизвестное действие',404);
 requireThat(actor.allowedActions?.includes(code),'ROLE_FORBIDDEN','Нет прав на запуск этого действия в Corteza',403);
}
const branchChildren=new Set(['sale_items','visit_items','refund_items','payment_allocations','client_products','client_product_units','product_movements','payment_intents','call_analyses']);
export function readPolicy(actor,handle){
 requireThat(handle!=='certificate_source_snapshots'||actor.superuser,'CERTIFICATE_PRIVATE_FORBIDDEN','Раздел недоступен',403);
 if(overviewModules.has(handle))requireFinanceOverview(actor);
 requireThat(canAccess(actor,'readableModules',handle),'ROLE_FORBIDDEN','Нет доступа к этому разделу',403);
 return{unrestrictedBranches:allBranches(actor),requiresDirectBranch:['calls','visit_categories','source_package_snapshots'].includes(handle),requiresParentBranch:branchChildren.has(handle),requiresScope:['payroll_runs','payroll_periods','calculation_runs'].includes(handle),ownEmployeeOnly:!actor.superuser&&!actor.access?.allEmployees&&(actor.access?.ownEmployeeOnly===true||['employees','employee_branches'].includes(handle))};
}
export function filterRecords(actor,handle,rows){
 const policy=readPolicy(actor,handle);
 return rows.filter(r=>{
   if(handle==='networks')return r.recordID===actor.networkId;
   if(r.network_id!==actor.networkId)return false;
   if(!sourceScopeValid({...r,module:handle}))return false;
   const sourceProduct=isSourceScopedProduct({...r,module:handle}),sourceSnapshot=handle==='source_package_snapshots';
   if(handle==='visit_categories'&&!r.branch_id)return false;
   if(policy.ownEmployeeOnly&&(handle==='employees'?r.recordID!==actor.employeeId:handle==='visits'?r.employee_id!==actor.employeeId:r.employee_id&&r.employee_id!==actor.employeeId))return false;
   if(!policy.unrestrictedBranches){
     if(policy.requiresDirectBranch&&!r.branch_id)return false;
     if(handle==='branches'&&!actor.branches.includes(r.recordID))return false;
     if(['branch_id','origin_branch_id','cash_branch_id'].some(k=>r[k]&&!(k==='branch_id'&&(sourceProduct||sourceSnapshot))&&!actor.branches.includes(r[k])))return false;
     if(sourceProduct&&!r.allowed_branch_ids.some(id=>actor.branches.includes(id)))return false;
     if((sourceProduct||sourceSnapshot)&&(!branchIdsValid(r._branchIds)||!r._branchIds.some(id=>actor.branches.includes(id))))return false;
     if(handle==='retail_items'&&r.branch_ids?.length&&!r.branch_ids.some(id=>actor.branches.includes(id)))return false;
     if(r._branchIds?.length&&!r._branchIds.some(id=>actor.branches.includes(id)))return false;
     if(policy.requiresParentBranch&&!r._branchIds?.length)return false;
     if(policy.requiresScope){
       const scope=r.scope_json??r.policy_versions_json?.scope;const ids=scope?.branchIds??scope?.branch_ids;
       if(!Array.isArray(ids)||!ids.length||ids.some(id=>!actor.branches.includes(String(id))))return false;
     }
   }return true;
 }).map(r=>{
   const copy={...r};delete copy._branchIds;if(handle==='integration_connections'){delete copy.secret_ref;delete copy.settings_json;}
   return certificatePublicProjection(visibleFinanceRecord(actor,handle,copy));
 });
}
export function permissionsFor(actor){
 const allowed=check=>{try{check();return true;}catch(error){if(error instanceof DomainError&&error.status===403)return false;throw error;}};
 return{
  actions:[...commands].filter(code=>allowed(()=>authorizeCommand(actor,code))),
  editableModules:Object.keys(definitions).filter(handle=>allowed(()=>authorizeEdit(actor,handle,{}))),
  readableModules:Object.keys(definitions).filter(handle=>allowed(()=>readPolicy(actor,handle))),
  operations:actor.superuser?Object.keys(OPERATION_LABELS):actor.access?.operations??[],
 };
}
export function fieldsFor(actor,module){
 return module.fields.filter(field=>canReadFinanceOverview(actor)||!financePrivateFields(module.handle).has(field.name)).map(field=>{
  if(field.read_only)return field;
  try{authorizeEdit(actor,module.handle,{[field.name]:null});return field;}
  catch(error){if(error instanceof DomainError&&error.status===403)return{...field,read_only:true};throw error;}
 });
}
export function authorizeEdit(actor,handle,data){
 if(handle==='product_templates'&&Object.hasOwn(data,'certificate_rules_json'))requireFinanceOverview(actor);
 if(handle==='cash_accounts'&&Object.keys(data).some(key=>cashPrivateFields.has(key)))requireFinanceOverview(actor);
 const d=definitions[handle];requireThat(d&&['config','crud'].includes(d.write_mode),'COMMAND_REQUIRED','Эта сущность изменяется бизнес-действием',403);
 requireThat(canAccess(actor,'editableModules',handle),'ROLE_FORBIDDEN','Нет прав на изменение раздела',403);
 requireThat(!['employees','employee_branches'].includes(handle),'COMMAND_REQUIRED','Доступ сотрудника изменяется отдельным действием',403);
 if(handle==='leads')requireThat(!Object.keys(data).some(key=>['client_id','stage_id','closed_at','refusal_reason_id','communication_thread_ids','source_planned_budget_minor'].includes(key)),'COMMAND_REQUIRED','Клиент, этап, связи и сумма источника изменяются отдельным действием',403);
 requireThat(!d.versioned||!data.publication_state||data.publication_state==='draft','PUBLICATION_COMMAND_REQUIRED','Публикация выполняется отдельным действием',403);
 for(const key of ['branch_id','origin_branch_id','cash_branch_id'])if(data[key])requireBranch(actor,String(data[key]));
 if(handle==='clients'&&Object.hasOwn(data,'personal_discount_bps'))requireThat(canAccess(actor,'operations','personal_discount'),'ROLE_FORBIDDEN','Нет прав на изменение персональной скидки',403);
}
export function authorizeLifecycleEdit(handle,data,current){
 if(['lifecycle_states','lifecycle_transitions'].includes(handle))
  requireThat(!['lead','lead_message','lead_automation','gift_wheel'].includes(data.entity_kind)&&!['lead','lead_message','lead_automation','gift_wheel'].includes(current?.entity_kind),'COMMAND_REQUIRED','Воронка заявок изменяется в настройках этапов',403);
}
export async function authorizeReplay(tx,actor,value,command){
 if(command==='WF-24'&&value?.mode==='bonus_policy'){
  const {authorizeBonusPolicy}=await import('../finance/bonus-policy-publish.mjs');
  return authorizeBonusPolicy(tx,actor,value);
 }
 if((command==='WF-08'||command==='WF-09')&&value?.bonus){
  authorizeCommand(actor,command);
  const {authorizeVisitBonusReplay}=await import('../visits/visit-bonuses.mjs');
  await authorizeVisitBonusReplay(tx,actor,value);
 }
 if(command==='WF-41'&&value?.action==='bonus_basis_publish'){
  const {authorizePayrollBonusBasisWrite}=await import('../payroll/payroll-bonus-basis.mjs');
  return authorizePayrollBonusBasisWrite(tx,actor,value);
 }
 if(command==='WF-27'&&value?.mappingVersion==='yclients-bonuses-v1'){
  const {authorizeBonusImport}=await import('../imports/source-bonus-import.mjs');
  return authorizeBonusImport(tx,actor,value);
 }
 if(command==='WF-01'&&['bonus_adjust','bonus_issue'].includes(value?.mode)){
  const {authorizeClientBonusReplay}=await import('../finance/client-bonuses.mjs');
  return authorizeClientBonusReplay(tx,actor,value);
 }
 if(command==='WF-04'&&value?.initialStateId!==undefined){
  authorizeCommand(actor,'WF-06');
  if(!actor.superuser&&actor.access?.ownEmployeeOnly&&!actor.access?.allEmployees)
   requireThat(actor.employeeId===value.employeeId,'EMPLOYEE_FORBIDDEN','Доступна только своя запись',403);
 }

 if(command==='WF-04'&&value?.retailItems?.length||command==='WF-05'&&value?.mode==='edit_retail'){
  readPolicy(actor,'retail_items');
  for(const item of value.retailItems??[]){
   const product=await tx.get('retail_items',item.retailItemId);
   requireThat(filterRecords(actor,'retail_items',[product]).length===1,'ROLE_FORBIDDEN','Нет доступа к товару',403);
  }
 }
 if(command==='WF-05'&&['edit_retail','change_client'].includes(value?.mode)){
  const visit=await tx.get('visits',value.visitId);
  requireThat(filterRecords(actor,'visits',[visit]).length===1,'ROLE_FORBIDDEN','Нет права читать запись',403);
  if(value.mode==='change_client')await authorizeReplay(tx,actor,{module:'clients',recordID:value.clientId});
 }

 if(command==='WF-27'&&value?.mappingVersion==='amocrm-leads-v2'){
  authorizeCommand(actor,command);
  requireThat(actor.superuser===true,'ROLE_FORBIDDEN','Перенос доступен администратору миграции',403);
  requireThat(value.networkId===tx.networkId&&actor.networkId===tx.networkId,'NETWORK_FORBIDDEN','Неверная сеть',403);
 }
 if(command==='WF-03'&&value?.mode==='set_note_pin'){
  const lead=await tx.get('leads',value.leadId);
  requireRecord(actor,lead);
  requireThat(filterRecords(actor,'leads',[lead]).length===1,'ROLE_FORBIDDEN','Нет доступа к сделке',403);
 }
 if(command==='WF-03'&&value?.mode==='edit_note'){
  const {authorizeLeadNoteEditReplay}=await import('../crm/lead-note-edits.mjs');
  await authorizeLeadNoteEditReplay(tx,actor,value);
 }
 if(command==='WF-03'&&value?.mode==='gift_wheel_status'){authorizeCommand(actor,'WF-03');readPolicy(actor,'leads');authorizeEdit(actor,'leads',{});const lead=await tx.get('leads',String(value.leadId));requireRecord(actor,lead);requireThat(filterRecords(actor,'leads',[lead]).length===1,'ROLE_FORBIDDEN','Нет доступа к заявке',403);}
 if(value?.mode==='relink_client'){const {authorizeClientRelinkReplay}=await import('../crm/client-phone-match.mjs');await authorizeClientRelinkReplay(tx,actor,value);return;}
 if(value?.mode==='wazzup_link_existing'||value?.state==='linked'&&value?.chatType==='telegram'&&value?.threadId&&value?.connectionId){
  const {authorizeWazzupManualReplay}=await import('../crm/wazzup-manual-link.mjs');
  await authorizeWazzupManualReplay(tx,actor,value);
 }
 if(command==='WF-29'){
  authorizeCommand(actor,command);
  const capability=value?.mode==='staff_services'?'manage_employee_services':['access_role_save','access_assign_roles'].includes(value?.mode)?'manage_access':'manage_employee_profiles';
  requireOperationPermission(actor,capability);
  if(capability==='manage_employee_profiles'){const {authorizeStaffReplay}=await import('./staff-scope.mjs');await authorizeStaffReplay(tx,actor,value);}
 }
 if(command==='WF-06'&&['consume_products','complete_services'].includes(value?.mode)){
  const visit=await tx.get('visits',String(value.visitId));requireRecord(actor,visit);
  requireThat(filterRecords(actor,'visits',[visit]).length===1,'ROLE_FORBIDDEN','Нет права читать запись',403);
  if(!actor.superuser&&actor.access?.ownEmployeeOnly&&!actor.access?.allEmployees)requireThat(actor.employeeId===visit.employee_id,'EMPLOYEE_FORBIDDEN','Доступен только свой визит',403);
 }
 if(value?.mode==='existing_credit'){
  const client=await tx.get('clients',String(value.clientId));requireRecord(actor,client);
  requireThat(filterRecords(actor,'clients',[client]).length===1,'ROLE_FORBIDDEN','Нет права читать клиента',403);
  const sale=await tx.get('sales',String(value.saleId));requireRecord(actor,sale);
  requireThat(sale.client_id===value.clientId&&sale.branch_id===value.branchId,'CLIENT_SALE_MISMATCH','Продажа не относится к выбранному клиенту или филиалу',403);
 }
 if(value?.mode==='staff_services'){
  const {authorizeEmployeeServicesReplay}=await import('../visits/employee-services.mjs');
  await authorizeEmployeeServicesReplay(tx,actor,value);
 }
 if(!value||typeof value!=='object')return;
 if(Array.isArray(value)){for(const item of value)await authorizeReplay(tx,actor,item);return;}
 if(value.mode==='edit'&&value.visitId&&Object.hasOwn(value.patch??{},'leadId')){
  const visit=await tx.get('visits',String(value.visitId));requireRecord(actor,visit);
  requireThat(filterRecords(actor,'visits',[visit]).length===1,'ROLE_FORBIDDEN','Нет права читать запись',403);
  requireThat(!visit.lead_id||visit.lead_id===value.patch.leadId,'VISIT_LEAD_IMMUTABLE','У записи уже есть другая заявка',409);
  const {requireVisitLead}=await import('../visits/visit-lead.mjs');
  await requireVisitLead(tx,actor,visit);
  await requireVisitLead(tx,actor,{...visit,client_id:Object.hasOwn(value.patch,'clientId')?value.patch.clientId:visit.client_id,lead_id:value.patch.leadId},{requireRead:true});
 }
 if(['category_add','category_revoke'].includes(value.mode)){
  readPolicy(actor,'client_categories');readPolicy(actor,'client_category_links');
  if(value.clientId)await authorizeReplay(tx,actor,{module:'clients',recordID:String(value.clientId)});
  if(value.mode==='category_add'&&value.categoryId)await authorizeReplay(tx,actor,{module:'client_categories',recordID:String(value.categoryId)});
  if(value.mode==='category_revoke'&&value.linkId)await authorizeReplay(tx,actor,{module:'client_category_links',recordID:String(value.linkId)});
 }
 if(value.mode==='edit'&&value.visitId&&Object.hasOwn(value.patch??{},'categoryIds')){
  readPolicy(actor,'visit_categories');
  const visit=await tx.get('visits',String(value.visitId));requireRecord(actor,visit);
  requireThat(filterRecords(actor,'visits',[visit]).length===1,'ROLE_FORBIDDEN','Нет права читать запись',403);
 }
 if(Array.isArray(value.budgetUpdates))for(const item of value.budgetUpdates){
  const lead=await tx.get('leads',String(item.leadId));
  requireRecord(actor,lead);
  requireThat(filterRecords(actor,'leads',[lead]).length===1,'ROLE_FORBIDDEN','Нет доступа к заявке',403);
 }
 if(Array.isArray(value.metadataUpdates))for(const item of value.metadataUpdates){
  const retail=await tx.get('retail_items',String(item.retailItemId));
  requireRecord(actor,retail);
  requireThat(filterRecords(actor,'retail_items',[retail]).length===1,
   'ROLE_FORBIDDEN','Нет доступа к товару',403);
  authorizeRetailItemPatch(actor,retail,{});
  requireBranch(actor,String(item.branchId));
  requireThat(retail.branch_ids?.length===1&&retail.branch_ids[0]===String(item.branchId),
   'BRANCH_FORBIDDEN','Филиал товара изменился',403);
 }
 if(value.legacyVisitId){
  const current=await tx.get('legacy_visits',String(value.legacyVisitId));
  requireRecord(actor,current);
  requireThat(filterRecords(actor,'legacy_visits',[current]).length===1,'ROLE_FORBIDDEN','Нет права читать запись',403);
  if(value.patch?.clientId)await authorizeReplay(tx,actor,{module:'clients',recordID:String(value.patch.clientId)});
 }
 if(value.module&&value.recordID&&definitions[value.module]){
  const current=await tx.get(value.module,value.recordID);
  if(value.module==='branches')requireBranch(actor,current.recordID);
  else if(value.module!=='networks')requireRecord(actor,current);
  if(value.module==='visits'){
   requireThat(!value.lead_id||value.lead_id===current.lead_id,'VISIT_LEAD_MISMATCH','Связь записи с заявкой изменилась',409);
   const {requireVisitLead}=await import('../visits/visit-lead.mjs');
   await requireVisitLead(tx,actor,current);
  }
  if(value.module==='legacy_visits'){
   requireThat(filterRecords(actor,'legacy_visits',[current]).length===1,'ROLE_FORBIDDEN','Нет права читать запись',403);
   const disclosedClients=[value.operator_correction_json?.clientId,value.effective_client_id,value.client_candidate_id].filter(Boolean);
   for(const id of new Set([...disclosedClients,...(disclosedClients.length?[current.operator_correction_json?.clientId]:[])].filter(Boolean)))
    await authorizeReplay(tx,actor,{module:'clients',recordID:String(id)});
  }
  if(value.module==='employees'&&!allBranches(actor)){const {authorizeStaffReplay}=await import('./staff-scope.mjs');await authorizeStaffReplay(tx,actor,{employeeId:current.recordID});}
  if(value.module==='clients')requireThat(filterRecords(actor,'clients',[current]).length===1,'ROLE_FORBIDDEN','Нет права читать клиента',403);
  if(['client_categories','client_category_links'].includes(value.module)){
   requireThat(filterRecords(actor,value.module,[current]).length===1,'ROLE_FORBIDDEN','Нет права читать категорию клиента',403);
   if(value.module==='client_category_links'){
    await authorizeReplay(tx,actor,{module:'clients',recordID:current.client_id});
    await authorizeReplay(tx,actor,{module:'client_categories',recordID:current.category_id});
   }
  }
 }
 for(const key of ['branchId','branch_id','origin_branch_id','cash_branch_id'])if(value[key])requireBranch(actor,String(value[key]));
 for(const key of ['branchIds','branch_ids'])if(Array.isArray(value[key]))for(const id of value[key])requireBranch(actor,String(id));
 for(const child of Object.values(value))if(child&&typeof child==='object')await authorizeReplay(tx,actor,child);
}
