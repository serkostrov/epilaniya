import {safeVisitAutomationChanged} from '../crm/lead-automation-owners.mjs';
import {requireThat} from '../errors.mjs';
import {requireMinuteStart,usesConfiguredBookingWindow} from './booking-time.mjs';
import {filterRecords,requireBranch,requireRecord} from '../access/auth.mjs';
import {requireOperationPermission} from '../access/operation-permissions.mjs';
import {selectPolicy} from '../operations/policies.mjs';
import {refreshMetrics} from '../crm/clients.mjs';
import {sameCategoryIds,validateVisitCategoryIds} from './visit-categories.mjs';
import {requireVisitLead} from './visit-lead.mjs';

const fields={clientId:'client_id',employeeId:'employee_id',leadId:'lead_id',startsAt:'starts_at',endsAt:'ends_at',stateId:'state_id',note:'note',categoryIds:'category_ids'};
const visible=(actor,module,record)=>{requireRecord(actor,record);requireThat(filterRecords(actor,module,[record]).length===1,'ROLE_FORBIDDEN','Нет доступа к записи',403);return record;};
const instant=value=>{
 const valid=typeof value==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value);
 const local=valid?value.slice(0,19):'',wall=Date.parse(`${local}Z`);
 requireThat(valid&&Number(local.slice(0,4))>0&&Number.isFinite(wall)&&new Date(wall).toISOString().slice(0,19)===local&&Number.isFinite(Date.parse(value)),
  'INVALID_VISIT_TIME','Укажите корректное время записи',422);
 return new Date(value).toISOString();
};
const reservationKey=row=>row.employee_id&&!row.resource_id?`employee:${row.employee_id}`:row.resource_id&&!row.employee_id?`resource:${row.resource_id}`:null;

async function normalSlotChecks(tx,before,next,state,items,resources){
 requireThat(!state.is_terminal||state.code==='no_show','VISIT_TERMINAL','Завершённую запись нельзя переносить',409);
 requireThat(before.booking_policy_id,'VISIT_DETAILS_REQUIRED','Уточните правила записи',409);
 const policy=await selectPolicy(tx,'booking_policies',{id:before.booking_policy_id,branchId:before.branch_id});
 const now=Date.now(),remaining=(Date.parse(before.starts_at)-now)/60000,notice=(Date.parse(next.starts_at)-now)/60000;
 requireThat(remaining>=Number(policy.reschedule_cutoff_minutes),'CHANGE_CUTOFF','Срок переноса записи истёк',409);
 const configuredWindow=usesConfiguredBookingWindow(before);
 requireThat(notice>=Number(policy.minimum_notice_minutes)&&(!configuredWindow||notice<=Number(policy.booking_horizon_days)*1440),
  'BOOKING_HORIZON','Время не входит в разрешённый период записи',409);
 if(!configuredWindow&&next.starts_at!==before.starts_at)requireMinuteStart(next.starts_at);
 const skills=await tx.list('employee_services',{where:{employee_id:next.employee_id,active:'true'},limit:100000});
 for(const item of items)if(item.service_id){
  const service=await tx.get('services',item.service_id),offers=await tx.list('service_offers',{where:{service_id:item.service_id,branch_id:before.branch_id,active:'true'},limit:2});
  requireThat(service.active&&offers.length===1&&skills.some(skill=>skill.service_id===item.service_id),
   'SERVICE_NOT_OFFERED','Услуга недоступна после переноса',409);
  const resourceId=item.resource_id??before.resource_id;
  if(service.requires_resource){
   requireThat(resourceId,'RESOURCE_REQUIRED','Для услуги нужен аппарат');
   const resource=await tx.get('resources',resourceId);
   requireThat(service.resource_type_ids?.includes(resource.type_id),'RESOURCE_TYPE_MISMATCH','Тип аппарата не подходит');
  }
 }
 const {availability}=await import('./booking.mjs');
 if(!state.occupies_slot)return[];
 await availability(tx,before.branch_id,next.employee_id,resources,next.starts_at,next.ends_at,{excludeVisitId:before.recordID});
 const reservations=(await tx.list('reservations',{where:{visit_id:before.recordID},limit:1001})).filter(row=>row.state!=='released');
 requireThat(reservations.length>0,'HOLD_EXPIRED','Бронь записи отсутствует или истекла',409);
 const keys=new Set([`employee:${before.employee_id}`,...resources.map(id=>`resource:${id}`)]);
 requireThat(reservations.length===keys.size&&new Set(reservations.map(reservationKey)).size===keys.size&&reservations.every(row=>
  keys.has(reservationKey(row))&&row.branch_id===before.branch_id&&row.starts_at===before.starts_at&&row.ends_at===before.ends_at&&['held','confirmed'].includes(row.state)),
  'VISIT_RESERVATION_CONFLICT','Состав брони требует сверки',409);
 requireThat(reservations.every(row=>row.state==='held'
  ?Number.isFinite(Date.parse(row.hold_expires_at))&&Date.parse(row.hold_expires_at)>Date.now()
  :row.hold_expires_at==null),'HOLD_EXPIRED','Бронь записи отсутствует или истекла',409);
 return reservations;
}

// Retain the reservation IDs, state and original hold expiry. Reinsert only the
// exclusion rows inside the same transaction, so time/employee changes cannot
// extend a hold or turn it into a confirmation.
async function moveReservations(tx,reservations,next){
 if(!reservations.length)return;
 const stale=await tx.query('DELETE FROM epilaniya_slot_locks WHERE network_id=$1 AND hold_expires_at<=now() RETURNING reservation_id::text',[tx.networkId]);
 for(const row of stale.rows)await tx.update('reservations',row.reservation_id,{state:'released'});
 for(const row of reservations)await tx.query('DELETE FROM epilaniya_slot_locks WHERE reservation_id=$1',[row.recordID]);
 for(const row of reservations){
  const patch={starts_at:next.starts_at,ends_at:next.ends_at,...(row.employee_id?{employee_id:next.employee_id}:{})};
  const updated=await tx.update('reservations',row.recordID,patch,{expectedRevision:row.revision,audit:true});
  await tx.query('INSERT INTO epilaniya_slot_locks(reservation_id,network_id,branch_id,resource_key,starts_at,ends_at,hold_expires_at) VALUES($1,$2,$3,$4,$5,$6,$7)',
   [updated.recordID,tx.networkId,updated.branch_id,reservationKey(updated),updated.starts_at,updated.ends_at,updated.hold_expires_at??null]);
 }
}

/** Operator correction with a revision; posted financial facts never change here. */
export async function editVisit(tx,actor,request,{detachLead=false,branchId}={}){
 requireThat(Number.isSafeInteger(request.expectedRevision)&&request.expectedRevision>0,'REVISION_REQUIRED','Обновите запись перед изменением',409);
 requireThat(typeof request.reason==='string'&&request.reason.trim().length>0&&request.reason.length<=1000,'REASON_REQUIRED','Укажите причину изменения',422);
 const input=request.patch;
 requireThat(input&&typeof input==='object'&&!Array.isArray(input)&&Object.keys(input).length>0&&Object.keys(input).every(key=>Object.hasOwn(fields,key)),
  'INVALID_VISIT_PATCH','Укажите изменяемые поля записи',422);
 for(const field of ['clientId','employeeId'])if(Object.hasOwn(input,field)&&input[field]!==null)
  requireThat(typeof input[field]==='string'&&/^[1-9][0-9]*$/.test(input[field]),'INVALID_ID','Некорректная ссылка',422);
 if(Object.hasOwn(input,'leadId'))requireThat(typeof input.leadId==='string'&&/^[1-9][0-9]*$/.test(input.leadId),'INVALID_ID','Некорректная ссылка на заявку',422);
 await tx.lock(`visit-day-integrity:${tx.networkId}`);
 const observed=visible(actor,'visits',await tx.get('visits',request.visitId));
 requireThat(observed.revision===request.expectedRevision,'REVISION_CONFLICT','Запись уже изменена; обновите данные',409);
 const desiredClient=Object.hasOwn(input,'clientId')?input.clientId:observed.client_id;
 for(const id of [...new Set([observed.client_id,desiredClient].filter(Boolean))].sort())await tx.lock(`client:${tx.networkId}:${id}`);
 const before=visible(actor,'visits',await tx.get('visits',request.visitId,{lock:true}));
 requireThat(before.revision===observed.revision&&(before.client_id??null)===(observed.client_id??null),
  'REVISION_CONFLICT','Запись уже изменена; обновите данные',409);
 requireBranch(actor,before.branch_id);
 if(detachLead){
  requireThat(!branchId||branchId===before.branch_id,'BRANCH_FORBIDDEN','Запись относится к другому филиалу',403);
  if(!actor.superuser&&actor.access?.ownEmployeeOnly&&!actor.access?.allEmployees)
   requireThat(actor.employeeId===before.employee_id,'EMPLOYEE_FORBIDDEN','Доступна только своя запись',403);
 }

 const patch=Object.fromEntries(Object.entries(input).map(([key,value])=>[fields[key],value]));
 if(Object.hasOwn(input,'leadId'))requireThat(!before.lead_id||before.lead_id===input.leadId,
  'VISIT_LEAD_IMMUTABLE','У записи уже есть другая заявка',409);
 if(detachLead&&patch.client_id!==before.client_id&&before.lead_id)patch.lead_id=null;
 if(Object.hasOwn(input,'leadId')||Object.hasOwn(input,'clientId'))
  await requireVisitLead(tx,actor,{...before,...patch},{requireRead:Object.hasOwn(input,'leadId')});
 if(Object.hasOwn(input,'categoryIds')){
  patch.category_ids=await validateVisitCategoryIds(tx,actor,before,input.categoryIds);
  const changed=!sameCategoryIds(before.category_ids,patch.category_ids);
  if(Object.keys(input).length===1){
   requireThat(changed,'VISIT_UNCHANGED','Запись не изменилась',409);
   const visit=await tx.update('visits',before.recordID,patch,{expectedRevision:request.expectedRevision});
   await tx.audit('visits',before.recordID,'correct',before,visit,request.reason.trim());
   return{visit};
  }
  if(!changed)delete patch.category_ids;
 }
 if(Object.hasOwn(input,'startsAt'))patch.starts_at=instant(input.startsAt);
 if(Object.hasOwn(input,'endsAt')){
  patch.ends_at=input.endsAt===null?null:instant(input.endsAt);
  if(input.endsAt===null&&before.ends_at!==null)requireOperationPermission(actor,'manual_duration');
 }
 if(Object.hasOwn(input,'note'))requireThat(typeof input.note==='string'&&input.note.length<=10000,'INVALID_NOTE','Комментарий слишком длинный',422);
 if(Object.keys(input).length===1&&Object.hasOwn(input,'note')){
  requireThat((before.note??'')!==input.note,'VISIT_UNCHANGED','Комментарий не изменился',409);
  const visit=await tx.update('visits',before.recordID,{note:input.note},{expectedRevision:request.expectedRevision});
  await tx.audit('visits',before.recordID,'correct',before,visit,request.reason.trim());
  return{visit};
 }
 const next={...before,...patch},source=Boolean(before.source_legacy_visit_id);
 if(!source)requireThat(next.client_id&&next.employee_id&&next.ends_at&&input.stateId===undefined,
  'VISIT_DETAILS_REQUIRED','Сохраните клиента, сотрудника и время окончания; состояние меняется действием записи',422);
 for(const [field,module]of [['client_id','clients'],['employee_id','employees']])if(Object.hasOwn(patch,field)&&patch[field]!==null){
  const linked=visible(actor,module,await tx.get(module,patch[field]));
  if(module==='clients')requireThat(!linked.merged_into_id&&linked.active!==false,'CLIENT_INACTIVE','Клиент недоступен',422);
  if(module==='employees'){
   const assignments=await tx.list('employee_branches',{where:{employee_id:linked.recordID,branch_id:before.branch_id},limit:100000});
   requireThat(assignments.length>0,'EMPLOYEE_BRANCH_FORBIDDEN','Сотрудник не назначен в этот филиал',403);
  }
 }
 const state=visible(actor,'lifecycle_states',await tx.get('lifecycle_states',next.state_id));
 requireThat(state.entity_kind==='visit'&&state.active===true,'INVALID_STATE','Состояние записи недоступно',422);
 const items=await tx.list('visit_items',{where:{visit_id:before.recordID},limit:1001});
 requireThat(items.length<=1000,'VISIT_ITEMS_LIMIT','Состав записи требует сверки',409);
 const serviceItems=items.filter(item=>!item.retail_item_id);
 const timeChanged=['starts_at','ends_at'].some(key=>Object.hasOwn(patch,key)&&patch[key]!==before[key]);
 if(timeChanged&&next.ends_at){
  const duration=(Date.parse(next.ends_at)-Date.parse(next.starts_at))/60000;
  requireThat(Number.isSafeInteger(duration)&&duration>0&&duration<=1440,'INVALID_DURATION','Окончание должно быть позже начала, длительность — до 24 часов',422);
  const priorDuration=before.ends_at?(Date.parse(before.ends_at)-Date.parse(before.starts_at))/60000:null;
  const automaticDuration=serviceItems.length&&serviceItems.every(item=>Number.isSafeInteger(Number(item.duration_minutes))&&Number(item.duration_minutes)>0)
   ?serviceItems.reduce((sum,item)=>sum+Number(item.duration_minutes),0):null;
  if(duration!==priorDuration&&duration!==automaticDuration)requireOperationPermission(actor,'manual_duration');
  patch.duration_minutes=String(duration);
 }else if(timeChanged&&Object.hasOwn(patch,'ends_at'))patch.duration_minutes=null;
 const changesFacts=Object.keys(patch).some(key=>key!=='note'&&key!=='duration_minutes'&&key!=='category_ids'&&patch[key]!==before[key]);
 if(changesFacts){
  const deliveries=await tx.list('service_deliveries',{where:{visit_id:before.recordID},limit:1});
  const money=await tx.list('money_movements',{where:{visit_id:before.recordID,state:'posted'},limit:1});
  const sales=await tx.list('sales',{where:{visit_id:before.recordID},limit:1001});
  requireThat(sales.length<=1000,'VISIT_FINANCIAL_LINKS_LIMIT','Финансовые связи записи требуют сверки',409);
  let postedSale=sales.some(sale=>sale.state==='posted'),indirectMoney=false;
  for(const sale of sales)if(!postedSale){
   if((await tx.list('money_movements',{where:{sale_id:sale.recordID,state:'posted'},limit:1})).length){indirectMoney=true;break;}
  }
  requireThat(!deliveries.length&&!money.length&&!postedSale&&!indirectMoney&&!items.some(item=>item.sale_item_id||item.client_product_unit_id),
   'VISIT_HAS_FINANCIAL_FACTS','Сначала скорректируйте связанные финансовые операции',409);
 }
 const changed=Object.entries(patch).some(([key,value])=>(before[key]??null)!==value);
 if(!changed&&Object.keys(input).length===1&&Object.hasOwn(input,'leadId'))return{visit:before};
 requireThat(changed,'VISIT_UNCHANGED','Запись не изменилась',409);
 const slotChanged=['starts_at','ends_at','employee_id','state_id'].some(key=>Object.hasOwn(patch,key)&&patch[key]!==before[key]);
 if(slotChanged){
  const {releaseReservations,reserve}=await import('./booking.mjs');
  const resources=[...new Set([before.resource_id,...items.map(item=>item.resource_id)].filter(Boolean))];
  for(const key of [...new Set([before.employee_id,next.employee_id].filter(Boolean).map(id=>`employee:${id}`).concat(resources.map(id=>`resource:${id}`)))].sort())await tx.lock(`slot:${tx.networkId}:${key}`);
  if(!source){
   const reservations=await normalSlotChecks(tx,before,next,state,items,resources);
   await moveReservations(tx,reservations,next);
  }else{
   await releaseReservations(tx,before.recordID);
   // Source corrections do not import today's prices, work hours or policy.
   // The ordinary exclusion constraint protects each confirmed known interval.
   if(state.occupies_slot&&next.employee_id&&next.ends_at)await reserve(tx,{...next,...patch},{confirmation_required:false},resources);
  }
 }
 const visit=await tx.update('visits',before.recordID,patch,{expectedRevision:request.expectedRevision});
 await tx.audit('visits',before.recordID,'correct',before,visit,request.reason.trim());
 for(const clientId of new Set([before.client_id,visit.client_id].filter(Boolean)))await refreshMetrics(tx,actor,{clientId});
 const automation=await safeVisitAutomationChanged(tx,actor,visit,'edit',{before});
 return{visit,automation};
}
