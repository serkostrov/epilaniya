import {postClientBonusExpiries} from '../finance/bonus-expiry.mjs';
import {prepareVisitRetail,editVisitRetail,visitRetailProduct} from './visit-retail.mjs';
import {saveVisitForm} from './visit-form-save.mjs';
import {ATTENDANCE_CODES,changeVisitAttendance} from './visit-attendance.mjs';
import {hasOperationalVisitFacts} from './visit-operational-facts.mjs';
import {requireUnoccupiedWorkIntervals} from './work-interval-occupancy.mjs';
import {workIntervalChangeRanges} from './work-interval-change.mjs';
import {removeWorkIntervals} from './work-interval-removal.mjs';
import {lockVisitClient} from './visit-client-lock.mjs';
import {editVisitItems} from './visit-items-edit.mjs';
import {sourceFirstUseDayExpiry,sourceFirstUseMonthExpiry} from '../imports/source-opening-rule.mjs';
import {sourceOpeningServiceAllowed,verifySourceOpeningProduct} from '../imports/source-opening-product.mjs';
import {acceptsOnlineVisits} from './employee-booking.mjs';
import {isWidgetMachine} from '../../public-booking/config.mjs';
import {publicBooking} from '../../public-booking/command.mjs';
import {requireThat} from '../errors.mjs';
import {requireMinuteStart,usesConfiguredBookingWindow} from './booking-time.mjs';
import {authorizeCommand,localDateInZone,requireBranch,requireRecord} from '../access/auth.mjs';
import {requireOperationPermission} from '../access/operation-permissions.mjs';
import {selectPolicy} from '../operations/policies.mjs';
import {parseOpeningHours,withinOpeningHours} from './branch-hours.mjs';
import {integer,quantity,nonnegativeQuantity,linePrice} from '../math.mjs';
import {transition,timestamp,refreshMetrics,balances,leadCreate} from '../crm/clients.mjs';
import {prepareBookingLeadAutomation,completeBookingLeadAutomation} from '../crm/lead-booking-automation.mjs';
import {safeVisitAutomationChanged} from '../crm/lead-automation-owners.mjs';
import {requireVisitLead} from './visit-lead.mjs';
import {requireCompleteVisitSlots} from './incomplete-visit-slots.mjs';
import {selectAutomaticResources} from './automatic-resources.mjs';
import {editVisit} from './visit-edit.mjs';
const overlaps=(a,b,c,d)=>a<d&&b>c;
function validateProvidedLeadId(value){
 if(value===undefined)return;
 requireThat(typeof value==='string'&&/^[1-9][0-9]{0,18}$/.test(value)&&BigInt(value)<=9223372036854775807n,
  'INVALID_ID','Укажите корректный идентификатор заявки');
}
export async function availability(tx,branch,employeeId,resourceIds,start,end,{excludeVisitId,online=false}={}){
 await tx.lock(`visit-day-integrity:${tx.networkId}`);
 for(const key of [`employee:${employeeId}`,...resourceIds.map(id=>`resource:${id}`)].sort())await tx.lock(`slot:${tx.networkId}:${key}`);
 const employee=await tx.get('employees',employeeId);requireThat(employee.status==='active','EMPLOYEE_INACTIVE','Сотрудник не работает');
 const branchRecord=await tx.get('branches',branch);
 const date=localDateInZone(branchRecord.timezone,new Date(start));
 const assignments=await tx.list('employee_branches',{where:{employee_id:employeeId,branch_id:branch,active:'true'}});
 const eligible=assignments.filter(a=>a.can_receive_visits&&a.valid_from<=date&&(!a.valid_to||a.valid_to>=date));
 requireThat(eligible.length,'EMPLOYEE_BRANCH_FORBIDDEN','Сотрудник не принимает в этом филиале');
 if(online)requireThat(eligible.some(acceptsOnlineVisits),'EMPLOYEE_NOT_ONLINE','Сотрудник недоступен для онлайн-записи');
 await requireCompleteVisitSlots(tx,{branchId:branch,employeeId,resourceIds,from:start,to:end,excludeVisitId});
 for(const resourceId of resourceIds){const resource=await tx.get('resources',resourceId);requireThat(resource.active&&resource.branch_id===branch,'RESOURCE_BRANCH_FORBIDDEN','Аппарат недоступен в филиале');}
 const intervals=await tx.list('work_intervals',{where:{branch_id:branch},limit:100000});
 for(const [field,id]of [['employee_id',employeeId],...resourceIds.map(id=>['resource_id',id])]){
   const relevant=intervals.filter(x=>x[field]===id);requireThat(relevant.some(x=>x.kind==='work'&&x.starts_at<=start&&x.ends_at>=end),'OUTSIDE_WORK_HOURS','Интервал не входит в рабочее время',409,{field,id});
   requireThat(!relevant.some(x=>x.kind!=='work'&&(online||x.kind!=='online_block')&&overlaps(start,end,x.starts_at,x.ends_at)),'WORK_BREAK','Интервал пересекается с перерывом или отсутствием',409,{field,id});
 }
}
export async function releaseReservations(tx,visitId){const rows=await tx.list('reservations',{where:{visit_id:visitId}});for(const row of rows){await tx.query('DELETE FROM epilaniya_slot_locks WHERE reservation_id=$1',[row.recordID]);if(row.state!=='released')await tx.update('reservations',row.recordID,{state:'released'});}return rows.length;}
export async function reserve(tx,visit,policy,resourceIds){
 const keys=[`employee:${visit.employee_id}`,...resourceIds.map(x=>`resource:${x}`)].sort();for(const key of keys)await tx.lock(`slot:${tx.networkId}:${key}`);
 const stale=await tx.query('DELETE FROM epilaniya_slot_locks WHERE network_id=$1 AND hold_expires_at<=now() RETURNING reservation_id::text',[tx.networkId]);
 for(const row of stale.rows)await tx.update('reservations',row.reservation_id,{state:'released'});
 const held=policy.confirmation_required;const expires=held?new Date(Date.now()+Number(policy.hold_minutes)*60000).toISOString():null;
 for(const key of keys){const [kind,id]=key.split(':');const reservation=await tx.create('reservations',{visit_id:visit.recordID,branch_id:visit.branch_id,...(kind==='employee'?{employee_id:id}:{resource_id:id}),starts_at:visit.starts_at,ends_at:visit.ends_at,state:held?'held':'confirmed',hold_expires_at:expires,operation_id:tx.operationId});await tx.query('INSERT INTO epilaniya_slot_locks(reservation_id,network_id,branch_id,resource_key,starts_at,ends_at,hold_expires_at) VALUES($1,$2,$3,$4,$5,$6,$7)',[reservation.recordID,tx.networkId,visit.branch_id,key,visit.starts_at,visit.ends_at,expires]);}
}
export async function setWorkInterval(tx,actor,r){
 requireOperationPermission(actor,'work_interval');requireBranch(actor,r.branchId);requireThat(!!r.employeeId!==!!r.resourceId,'INTERVAL_TARGET_REQUIRED','Выберите сотрудника или аппарат');
 const start=new Date(r.startsAt).toISOString(),end=new Date(r.endsAt).toISOString();requireThat(start<end,'INVALID_INTERVAL','Конец должен быть позже начала');
 const old=r.intervalId?await tx.get('work_intervals',r.intervalId,{lock:true}):null;
 if(old){requireRecord(actor,old);requireThat(old.branch_id===r.branchId&&(old.employee_id||undefined)===(r.employeeId||undefined)&&(old.resource_id||undefined)===(r.resourceId||undefined),'INTERVAL_TARGET_MISMATCH','Интервал относится к другому сотруднику или филиалу',403);requireThat(Number.isSafeInteger(r.expectedRevision)&&r.expectedRevision>=1,'REVISION_REQUIRED','Обновите интервал перед изменением',409);requireThat(r.expectedRevision===old.revision,'REVISION_CONFLICT','Расписание изменено; перечитайте текущую версию',409);}
 await tx.lock(`visit-day-integrity:${tx.networkId}`);
 const slotKey=r.employeeId?`employee:${r.employeeId}`:`resource:${r.resourceId}`;
 const oldSlotKey=old?(old.employee_id?`employee:${old.employee_id}`:`resource:${old.resource_id}`):null;
 for(const key of [...new Set([slotKey,oldSlotKey].filter(Boolean))].sort())await tx.lock(`slot:${tx.networkId}:${key}`);
 if(r.employeeId){
  const employee=await tx.get('employees',r.employeeId),branch=await tx.get('branches',r.branchId);
  requireThat(employee.status==='active','EMPLOYEE_INACTIVE','Сотрудник не работает');
  const firstDate=localDateInZone(branch.timezone,new Date(start)),lastDate=localDateInZone(branch.timezone,new Date(Date.parse(end)-1));
  const assignments=await tx.list('employee_branches',{where:{employee_id:r.employeeId,branch_id:r.branchId,active:'true'},limit:100000});
  requireThat(assignments.some(a=>a.valid_from<=firstDate&&(!a.valid_to||a.valid_to>=lastDate)),'EMPLOYEE_BRANCH_FORBIDDEN','На этот период сотрудник не назначен в филиал');
 }
 if(r.resourceId){const resource=await tx.get('resources',r.resourceId);requireThat(resource.branch_id===r.branchId,'RESOURCE_BRANCH_FORBIDDEN','Аппарат находится в другом филиале');}
 const data={branch_id:r.branchId,employee_id:r.employeeId??null,resource_id:r.resourceId??null,kind:r.kind,starts_at:start,ends_at:end,note:r.note};
 const affected=workIntervalChangeRanges(old,data);
 if(affected.length)await requireUnoccupiedWorkIntervals(tx,{branchId:r.branchId,employeeId:r.employeeId,resourceId:r.resourceId,ranges:affected,message:r.kind==='work'?'Новое рабочее время не покрывает существующие записи. Расширьте интервал или перенесите эти записи.':'Перерыв или отсутствие пересекается с существующими записями. Выберите свободное время.'});
 if(old)return{interval:await tx.update('work_intervals',r.intervalId,data,{expectedRevision:r.expectedRevision,audit:true})};
 return{interval:await tx.create('work_intervals',data,{audit:true})};
}
export async function createVisit(tx,actor,r){
 if(r.mode==='public_booking')return publicBooking(tx,actor,r);
 requireThat(!isWidgetMachine(actor.id,actor.roles),'PUBLIC_MODE_REQUIRED','Технический аккаунт может выполнять только публичную запись',403);
 return createVisitCore(tx,actor,r);
}
export function resolveVisitDuration(actor,start,calculatedDuration,r){
 let requestedEndDuration;
 if(r.endsAt!==undefined){
  const endAt=Date.parse(r.endsAt);requestedEndDuration=(endAt-Date.parse(start))/60000;
  requireThat(Number.isSafeInteger(requestedEndDuration)&&requestedEndDuration>0&&requestedEndDuration<=1440,'INVALID_DURATION','Окончание должно быть позже начала, с точностью до минуты (до 24 часов)');
 }
 if(r.durationMinutes!==undefined&&requestedEndDuration!==undefined)requireThat(Number(r.durationMinutes)===requestedEndDuration,'DURATION_END_MISMATCH','Длительность не совпадает со временем окончания');
 const requestedDuration=r.durationMinutes??requestedEndDuration;
 if(requestedDuration!==undefined&&Number(requestedDuration)!==calculatedDuration){
  requireOperationPermission(actor,'manual_duration');
  requireThat(typeof r.reason==='string'&&r.reason.trim(),'REASON_REQUIRED','Укажите причину изменения длительности');
  return Number(requestedDuration);
 }
 return calculatedDuration;
}
export async function createVisitCore(tx,actor,r){
 await tx.lock(`visit-day-integrity:${tx.networkId}`);
 if(r.mode==='work_interval')return setWorkInterval(tx,actor,r);
 if(r.mode==='work_interval_delete')return removeWorkIntervals(tx,actor,r);
 validateProvidedLeadId(r.leadId);
 requireBranch(actor,r.branchId);
 await tx.lock(`client:${tx.networkId}:${r.clientId}`);
 const client=await tx.get('clients',r.clientId);requireRecord(actor,client);requireThat(client.active&&!client.merged_into_id,'CLIENT_INACTIVE','Клиент неактивен');
 if(r.leadId)await requireVisitLead(tx,actor,{client_id:r.clientId,branch_id:r.branchId,lead_id:r.leadId},{expectedRevision:r.expectedLeadRevision,requireRead:r.expectedLeadRevision!==undefined});
 else requireThat(r.sourceId,'SOURCE_REQUIRED','Укажите источник новой заявки');
 const startsAt=new Date(r.startsAt),notice=(startsAt.getTime()-Date.now())/60000;
 const manual=(r.origin??'admin')==='admin'&&!r.seriesId;
 const historical=notice<0&&manual;
 const states=await tx.list('lifecycle_states',{where:{entity_kind:'visit',is_initial:'true',active:'true'}});
 requireThat(states.length===1,'INITIAL_STATE_REQUIRED','Настройте одно начальное состояние визита');
 let state=states[0];
 const explicitState=r.initialStateId!==undefined&&r.initialStateId!==state.recordID;
 if(r.initialStateId!==undefined){
  requireThat((r.origin??'admin')==='admin'&&!r.seriesId,'INVALID_ATTENDANCE_STATE','Статус можно выбрать только для отдельной записи');
  authorizeCommand(actor,'WF-06');
  if(!actor.superuser&&actor.access?.ownEmployeeOnly&&!actor.access?.allEmployees)
   requireThat(actor.employeeId===r.employeeId,'EMPLOYEE_FORBIDDEN','Доступна только своя запись',403);
  if(explicitState)state=await tx.get('lifecycle_states',r.initialStateId);
  requireThat(state.active===true&&state.entity_kind==='visit'&&ATTENDANCE_CODES.includes(state.code),'INVALID_ATTENDANCE_STATE','Выберите статус записи',422);
 }
 const skipConfirmation=historical||explicitState&&['no_show','arrived'].includes(state.code);
 const automationPlan=skipConfirmation?null:await prepareBookingLeadAutomation(tx,actor,r);
 const policy=await selectPolicy(tx,'booking_policies',{id:r.policyId,branchId:r.branchId});
 const start=startsAt.toISOString();
 requireThat((historical||notice>=Number(policy.minimum_notice_minutes))&&(manual||notice<=Number(policy.booking_horizon_days)*1440),'BOOKING_HORIZON','Время не входит в разрешённый период записи');
 const branch=await tx.get('branches',r.branchId);requireThat(branch.active,'BRANCH_INACTIVE','Филиал отключён');
 if(manual)requireMinuteStart(start);
 else{
  const minute=new Intl.DateTimeFormat('en-GB',{timeZone:branch.timezone,hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(startsAt);const[h,m]=minute.split(':').map(Number);
  requireThat((h*60+m)%Number(policy.slot_step_minutes)===0&&startsAt.getUTCSeconds()===0,'SLOT_STEP','Время не соответствует шагу записи');
 }
 requireThat(Array.isArray(r.items)&&r.items.length>0&&r.items.length<=50,'ITEMS_REQUIRED','Выберите услуги');
 const discount=String(r.discountBps??client.personal_discount_bps??0);const items=[];const resources=new Set();
 const employeeServices=await tx.list('employee_services',{where:{employee_id:r.employeeId,branch_id:r.branchId,active:'true'}});
 for(const [index,item]of r.items.entries()){
  const service=await tx.get('services',item.serviceId);requireThat(service.active,'SERVICE_INACTIVE','Услуга отключена');
  const offers=await tx.list('service_offers',{where:{service_id:service.recordID,branch_id:r.branchId,active:'true'}});requireThat(offers.length===1,'SERVICE_NOT_OFFERED','Услуга не предлагается в филиале');const offer=offers[0];
  requireThat(employeeServices.some(x=>x.service_id===service.recordID),'EMPLOYEE_SERVICE_FORBIDDEN','Мастер не оказывает услугу');
  if(r.origin==='widget')requireThat(offer.online_available,'SERVICE_NOT_ONLINE','Услуга недоступна для онлайн-записи');
  if(service.for_new_clients){const deliveries=await tx.list('service_deliveries',{where:{client_id:r.clientId}});requireThat(deliveries.length===0,'NEW_CLIENT_ONLY','Услуга доступна только новым клиентам');}
  const resourceId=item.resourceId??r.resourceId;if(service.requires_resource&&resourceId){const resource=await tx.get('resources',resourceId);requireThat(service.resource_type_ids?.includes(resource.type_id),'RESOURCE_TYPE_MISMATCH','Тип аппарата не подходит для услуги');}
  if(resourceId)resources.add(resourceId);const qty=item.quantity??'1';const price=linePrice(offer.price_minor??service.base_price_minor,qty,item.discountBps??discount);
  const duration=Number(offer.duration_minutes??service.duration_minutes)*Number(quantity(qty))/10000;requireThat(Number.isSafeInteger(duration)&&duration>0,'INVALID_DURATION','Длительность должна быть целым числом минут');
  items.push({...(service.requires_resource&&!resourceId?{resourceTypes:service.resource_type_ids??[]}:{}),line_number:String(index+1),service_id:service.recordID,quantity:String(qty),base_unit_price_minor:offer.price_minor??service.base_price_minor,discount_bps:String(item.discountBps??discount),final_amount_minor:price.final.toString(),duration_minutes:String(duration),resource_id:resourceId,client_product_unit_id:item.clientProductUnitId});
 }
 const sum=r.sumDurations??policy.sum_service_duration_default;requireThat(typeof sum==='boolean','DURATION_RULE_REQUIRED','Не задано правило суммирования длительностей');
 let duration=sum?items.reduce((a,b)=>a+Number(b.duration_minutes),0):Math.max(...items.map(x=>Number(x.duration_minutes)));
 if(!sum){requireThat(['max','fixed'].includes(policy.non_summed_duration_rule_json?.mode),'DURATION_RULE_REQUIRED','Настройте длительность при отключённом суммировании');if(policy.non_summed_duration_rule_json.mode==='fixed')duration=Number(policy.non_summed_duration_rule_json.minutes);}
 duration=resolveVisitDuration(actor,start,duration,r);
 requireThat(Number.isSafeInteger(duration)&&duration>0&&duration<=1440,'INVALID_DURATION','Длительность: 1–1440 минут');const end=new Date(Date.parse(start)+duration*60000).toISOString();
 if(r.origin==='widget')requireThat(withinOpeningHours(parseOpeningHours(branch.opening_hours_json),branch.timezone,start,end),'OUTSIDE_BRANCH_HOURS','Время вне часов работы филиала',409);
 await selectAutomaticResources(tx,{branchId:r.branchId,start,end,online:r.origin==='widget',items});
 for(const item of items){if(item.resource_id)resources.add(item.resource_id);delete item.resourceTypes;}
 await availability(tx,r.branchId,r.employeeId,[...resources],start,end,{online:r.origin==='widget'});
 const retail=r.retailItems===undefined?[]:await prepareVisitRetail(tx,actor,r.branchId,r.retailItems);
 const leadId=r.leadId??(await leadCreate(tx,actor,{clientId:r.clientId,branchId:r.branchId,sourceId:r.sourceId,origin:'admin',preferredAt:start,
  ...(items.length===1?{serviceId:items[0].service_id}:{})},{skipAutomation:skipConfirmation})).lead.recordID;
 const visit=await tx.create('visits',{client_id:r.clientId,branch_id:r.branchId,employee_id:r.employeeId,resource_id:r.resourceId,lead_id:leadId,series_id:r.seriesId,starts_at:start,ends_at:end,duration_minutes:String(duration),sum_durations:sum,state_id:state.recordID,payment_state:'unpaid',source_id:r.sourceId??client.first_source_id,origin:r.origin??'admin',booking_policy_id:policy.recordID,request_purpose:r.purpose??'new_sale',note:r.note});
 const lines=[];for(const item of [...items,...retail])lines.push(await tx.create('visit_items',{...item,visit_id:visit.recordID}));if(explicitState?state.code!=='no_show':state.occupies_slot)await reserve(tx,visit,policy,[...resources]);
 if(explicitState&&state.counts_as_attended)await postClientBonusExpiries(tx,actor,visit);
 if(explicitState)await refreshMetrics(tx,actor,{clientId:visit.client_id});
 if(historical){const skipped={jobs:[],skipped:'historical_visit'};return{visit,items:lines,confirmation:skipped,automation:skipped};}
 const confirmation=skipConfirmation?{jobs:[],skipped:state.code}:await completeBookingLeadAutomation(tx,actor,visit,automationPlan);
 const automation=await safeVisitAutomationChanged(tx,actor,visit,'create');
 return{visit,items:lines,confirmation,automation};
}
export async function moveOrCancel(tx,actor,r){
 await tx.lock(`visit-day-integrity:${tx.networkId}`);
 if(r.mode==='edit')return r.items?saveVisitForm(tx,actor,r,{availability,releaseReservations,reserve}):editVisit(tx,actor,r);
 if(r.mode==='edit_items')return editVisitItems(tx,actor,r,{availability,releaseReservations,reserve});
 if(r.mode==='edit_retail')return editVisitRetail(tx,actor,r);
 if(r.mode==='change_client')return editVisit(tx,actor,{visitId:r.visitId,expectedRevision:r.expectedRevision,reason:'Смена клиента записи',patch:{clientId:r.clientId}},{detachLead:true,branchId:r.branchId});
 const visit=await tx.get('visits',r.visitId,{lock:true});requireRecord(actor,visit);
 if(r.expectedRevision!==undefined)requireThat(Number.isSafeInteger(r.expectedRevision)&&r.expectedRevision>0&&r.expectedRevision===visit.revision,'REVISION_CONFLICT','Запись уже изменена; обновите данные',409);
 requireThat(visit.booking_policy_id||(r.mode==='move'&&visit.source_legacy_visit_id),'VISIT_DETAILS_REQUIRED','Уточните правила записи перед переносом',409);
 const policy=visit.booking_policy_id?await tx.get('booking_policies',visit.booking_policy_id):await selectPolicy(tx,'booking_policies',{branchId:visit.branch_id});
 const currentState=await tx.get('lifecycle_states',visit.state_id);requireThat(!currentState.is_terminal,'VISIT_TERMINAL','Завершённый визит нельзя переносить или отменять',409);
 const remaining=(Date.parse(visit.starts_at)-Date.now())/60000;const cutoff=Number(r.mode==='cancel'?policy.cancel_cutoff_minutes:policy.reschedule_cutoff_minutes);
 requireThat(remaining>=cutoff,'CHANGE_CUTOFF','Срок переноса или отмены истёк',409);
 if(r.mode==='cancel'){requireThat(r.reason,'REASON_REQUIRED','Укажите причину отмены');const {target}=await transition(tx,actor,'visit',visit,r.stateId,r);requireThat(!target.occupies_slot&&!target.counts_as_attended,'INVALID_CANCEL_STATE','Состояние не является отменой');await releaseReservations(tx,visit.recordID);const cancelled=await tx.update('visits',visit.recordID,{state_id:target.recordID,cancel_reason:r.reason},{expectedRevision:r.expectedRevision??null,audit:true});const automation=await safeVisitAutomationChanged(tx,actor,cancelled,'cancel',{before:visit});return{visit:cancelled,automation};}
 requireThat(r.mode==='move','INVALID_MODE','Выберите перенос или отмену');const branch=r.branchId??visit.branch_id;requireBranch(actor,branch);requireThat(!visit.source_legacy_visit_id||branch===visit.branch_id,'SOURCE_VISIT_BRANCH_MOVE','Запись из YCLIENTS можно перенести в пределах текущего филиала',409);requireThat(branch===visit.branch_id||!(visit.category_ids?.length),'VISIT_CATEGORIES_BRANCH_CHANGE','Сначала снимите категории записи перед переносом в другой филиал',409);const employee=r.employeeId??visit.employee_id;const resource=r.resourceId??visit.resource_id;const duration=Number(visit.duration_minutes),confirmedDuration=(Date.parse(visit.ends_at)-Date.parse(visit.starts_at))/60000;
 requireThat(Number.isSafeInteger(duration)&&duration>0&&duration<=1440&&Number.isSafeInteger(confirmedDuration)&&duration===confirmedDuration,'VISIT_DURATION_REQUIRED','Для переноса уточните время окончания записи',409);
 const start=new Date(r.startsAt).toISOString(),end=new Date(Date.parse(start)+duration*60000).toISOString();
 await requireVisitLead(tx,actor,{...visit,branch_id:branch});
 const items=await tx.list('visit_items',{where:{visit_id:visit.recordID}});
 if(branch!==visit.branch_id){requireThat(!items.some(i=>i.sale_item_id)&&!(await tx.list('service_deliveries',{where:{visit_id:visit.recordID}})).length,'VISIT_HAS_FINANCIAL_FACTS','Сначала разберите продажу или оказание перед сменой филиала',409);}
 if(branch!==visit.branch_id)for(const item of items)if(item.retail_item_id)await visitRetailProduct(tx,actor,branch,item.retail_item_id);
 const nextPolicy=await selectPolicy(tx,'booking_policies',{id:r.policyId??(branch===visit.branch_id?policy.recordID:undefined),branchId:branch});
 const configuredWindow=usesConfiguredBookingWindow(visit),notice=(Date.parse(start)-Date.now())/60000;
 requireThat(notice>=Number(nextPolicy.minimum_notice_minutes)&&(!configuredWindow||notice<=Number(nextPolicy.booking_horizon_days)*1440),'BOOKING_HORIZON','Время не входит в разрешённый период записи');
 if(!configuredWindow)requireMinuteStart(start);
 const services=await tx.list('employee_services',{where:{employee_id:employee,branch_id:branch,active:'true'}});
 const resources=[];for(const item of items){if(item.service_id){const svc=await tx.get('services',item.service_id),offers=await tx.list('service_offers',{where:{service_id:item.service_id,branch_id:branch,active:'true'}});requireThat(svc.active&&offers.length===1&&services.some(x=>x.service_id===item.service_id),'SERVICE_NOT_OFFERED','Услуга недоступна после переноса');const itemResource=r.itemResources?.[item.recordID]??(r.resourceId??item.resource_id);if(svc.requires_resource){requireThat(itemResource,'RESOURCE_REQUIRED','Для услуги нужен аппарат');const res=await tx.get('resources',itemResource);requireThat(svc.resource_type_ids?.includes(res.type_id),'RESOURCE_TYPE_MISMATCH','Тип аппарата не подходит');}if(itemResource)resources.push(itemResource);item._nextResource=itemResource;}}
 await availability(tx,branch,employee,[...new Set(resources)],start,end,{excludeVisitId:visit.recordID});await releaseReservations(tx,visit.recordID);
 const moved=await tx.update('visits',visit.recordID,{branch_id:branch,employee_id:employee,resource_id:resource,starts_at:start,ends_at:end,booking_policy_id:nextPolicy.recordID},{expectedRevision:r.expectedRevision??null,audit:true});for(const item of items)await tx.update('visit_items',item.recordID,{resource_id:item._nextResource??null});await reserve(tx,moved,nextPolicy,[...new Set(resources)]);const automation=await safeVisitAutomationChanged(tx,actor,moved,'move',{before:visit});return{visit:moved,automation};
}
export async function consumeProduct(tx,actor,visit,item,delivery){
 if(!item.client_product_unit_id)return;
 const observedUnit=await tx.get('client_product_units',item.client_product_unit_id);if(observedUnit.unit_kind==='money'){requireThat(item.sale_item_id,'CERTIFICATE_TARGET_SALE_REQUIRED','Сначала оформите целевую продажу и сертификатное покрытие',409);const dues=await tx.list('receivables',{where:{sale_item_id:item.sale_item_id},limit:100000}),ids=new Set(dues.map(d=>d.recordID));const covered=(await tx.list('certificate_allocations',{where:{unit_id:observedUnit.recordID},limit:100000})).filter(a=>ids.has(a.receivable_id)).reduce((n,a)=>n+(a.reverses_id?-1n:1n)*integer(a.amount_minor),0n);requireThat(covered>0n,'CERTIFICATE_COVERAGE_REQUIRED','Сначала оформите сертификатное покрытие',409);return;}
await tx.lock(`client:${tx.networkId}:${visit.client_id}`);
 const unit=await tx.get('client_product_units',item.client_product_unit_id,{lock:true});let product=await tx.get('client_products',unit.client_product_id,{lock:true});
 const opening=await verifySourceOpeningProduct(tx,product,unit);
 requireThat(product.client_id===visit.client_id&&product.state==='active','PRODUCT_UNAVAILABLE','Продукт недоступен клиенту');requireThat(!product.expires_at||Number.isFinite(Date.parse(product.expires_at))&&Date.parse(product.expires_at)>Date.now(),'PRODUCT_EXPIRED','Срок продукта истёк');requireThat(!product.allowed_branch_ids?.length||product.allowed_branch_ids.includes(visit.branch_id),'PRODUCT_BRANCH_FORBIDDEN','Продукт недоступен в филиале');
 const policy=await selectPolicy(tx,'sales_policies',{branchId:visit.branch_id}),balance=await balances(tx,visit.client_id);const rule=policy.existing_product_with_debt_json;
 requireThat(rule&&typeof rule.allow==='boolean','PRODUCT_DEBT_RULE_REQUIRED','Не задано правило использования оплаченного продукта при долге');if(!rule.allow)requireThat((policy.debt_basis==='overdue_only'?balance.overdue:balance.outstanding)<=integer(policy.debt_threshold_minor??0),'NETWORK_DEBT','Использование продукта запрещено при долге',409);
 if(opening){
  requireThat(opening.source.rules_json?.rulesVerified===true,'SOURCE_PRODUCT_RULES_UNRESOLVED','Правила исходного абонемента не подтверждены',409);
  requireThat(sourceOpeningServiceAllowed(product,opening.pool,visit.branch_id,item.service_id),'PRODUCT_SERVICE_MISMATCH','Процедура не входит в исходный пул');
  requireThat(!item.sale_item_id&&!delivery.sale_item_id,'SOURCE_PRODUCT_SALE_FORBIDDEN','Исходное право не является новой продажей',409);
  if(!product.expires_at){
   const rules=opening.source.rules_json,days=Number(rules.validityDays),duration=rules.sourceDuration,months=Number(duration?.value),calendar=duration?.kind==='custom_months'&&/^[1-9][0-9]*$/.test(duration.value)&&months<=99&&duration.observedUnitTokens?.[0]==='мес.'&&rules.validityDays===undefined;
   const dayPeriod=(duration===undefined||duration.kind==='custom_days'&&Number(duration.value)===days&&duration.observedUnitTokens?.[0]==='д.')&&Number.isSafeInteger(days)&&days>0&&days<=36500;
   requireThat(rules.expiryMode==='first_use'&&(calendar||dayPeriod)&&opening.source.status==='Выпущен','SOURCE_PRODUCT_EXPIRY_UNRESOLVED','Срок исходного абонемента не подтверждён',409);
   const activatedAt=timestamp();product=await tx.update('client_products',product.recordID,{expires_at:calendar?sourceFirstUseMonthExpiry(activatedAt,months):sourceFirstUseDayExpiry(activatedAt,days),configuration_snapshot_json:{...product.configuration_snapshot_json,sourceActivation:{activatedAt,serviceDeliveryId:delivery.recordID,operationId:tx.operationId}}},{audit:true});
  }
 }
 if(unit.unit_kind==='procedure'){requireThat(opening?sourceOpeningServiceAllowed(product,opening.pool,visit.branch_id,item.service_id):unit.service_id===item.service_id,'PRODUCT_SERVICE_MISMATCH','Процедура не входит в продукт');const remaining=nonnegativeQuantity(unit.remaining_quantity),amount=quantity(item.quantity);requireThat(remaining>=amount,'PRODUCT_EXHAUSTED','Недостаточно процедур',409);const next=remaining-amount;const string=n=>`${n/10000n}.${String(n%10000n).padStart(4,'0')}`;await tx.update('client_product_units',unit.recordID,{remaining_quantity:string(next)});await tx.create('product_movements',{unit_id:unit.recordID,kind:'consume',quantity:item.quantity,visit_item_id:item.recordID,service_delivery_id:delivery.recordID,occurred_at:timestamp(),operation_id:tx.operationId});}
 else{const amount=integer(item.final_amount_minor),remaining=integer(unit.remaining_minor);requireThat(amount>0n&&remaining>=amount,'PRODUCT_EXHAUSTED','Недостаточно номинала',409);await tx.update('client_product_units',unit.recordID,{remaining_minor:(remaining-amount).toString()});await tx.create('product_movements',{unit_id:unit.recordID,kind:'consume',amount_minor:amount.toString(),visit_item_id:item.recordID,service_delivery_id:delivery.recordID,occurred_at:timestamp(),operation_id:tx.operationId});}
 const all=await tx.list('client_product_units',{where:{client_product_id:product.recordID}});if(all.every(u=>Number(u.remaining_quantity??u.remaining_minor??0)===0))await tx.update('client_products',product.recordID,{state:'exhausted'});
}
export async function guardOrdinaryServiceQuantities(tx,visit,items){
 const requested=new Map();for(const item of items)if(item.service_id&&item.sale_item_id&&!item.client_product_unit_id){const saleItem=await tx.get('sale_items',item.sale_item_id);if(saleItem.kind!=='service')continue;const sale=await tx.get('sales',saleItem.sale_id);requireThat(sale.state==='posted'&&sale.client_id===visit.client_id&&saleItem.service_id===item.service_id,'VISIT_SALE_MISMATCH','Оказание не соответствует проданной услуге клиента');const group=requested.get(saleItem.recordID)??{saleItem,sale,quantity:0n};group.quantity+=quantity(item.quantity);requested.set(saleItem.recordID,group);}
 for(const{saleItem,sale,quantity:requestedQuantity}of requested.values()){
  const refundIds=new Set((await tx.list('refunds',{where:{sale_id:sale.recordID,state:'posted'},limit:100000})).map(refund=>refund.recordID)),returned=(await tx.list('refund_items',{where:{sale_item_id:saleItem.recordID},limit:100000})).filter(line=>refundIds.has(line.refund_id)).reduce((total,line)=>total+quantity(line.quantity),0n);
  const history=await tx.list('service_deliveries',{where:{sale_item_id:saleItem.recordID},limit:100000}),originals=new Map(history.filter(fact=>!fact.reverses_id).map(fact=>[fact.recordID,fact])),reversed=new Set();
  for(const fact of history.filter(fact=>fact.reverses_id)){const original=originals.get(fact.reverses_id);requireThat(original&&!reversed.has(original.recordID)&&quantity(original.quantity)===quantity(fact.quantity)&&['visit_id','visit_item_id','branch_id','employee_id','service_id','client_id'].every(key=>original[key]===fact[key]),'SERVICE_DELIVERY_HISTORY_INVALID','Некорректная история сторно оказания');reversed.add(original.recordID);}
  const active=[...originals.values()].filter(fact=>!reversed.has(fact.recordID));requireThat(active.every(fact=>fact.client_id===visit.client_id&&fact.service_id===saleItem.service_id),'SERVICE_DELIVERY_HISTORY_INVALID','Оказание относится к другой услуге клиента');const delivered=active.reduce((total,fact)=>total+quantity(fact.quantity),0n),sold=quantity(saleItem.quantity);
  requireThat(returned+delivered<=sold,'SERVICE_QUANTITY_RECONCILIATION_REQUIRED','Возвраты и оказания превышают проданное количество');requireThat(returned+delivered+requestedQuantity<=sold,'SERVICE_SOLD_QUANTITY_EXHAUSTED','Оказание превышает остаток проданной услуги с учётом возвратов',409,{saleItemId:saleItem.recordID});
 }
}

export async function visitTransition(tx,actor,r){
 if(r.mode==='attendance')return changeVisitAttendance(tx,actor,r,{availability,releaseReservations,reserve});
 if(r.mode==='complete_services'){const{completeVisitServices}=await import('./visit-service-completion.mjs');return completeVisitServices(tx,actor,r,{consumeProduct,guardOrdinaryServiceQuantities});}
 if(r.mode==='consume_products'){const{consumeVisitProducts}=await import('./visit-product-consume.mjs');return consumeVisitProducts(tx,actor,r);}
 await tx.lock(`visit-day-integrity:${tx.networkId}`);
 const observed=await tx.get('visits',r.visitId);
 requireRecord(actor,observed);
 if(observed.source_legacy_visit_id&&!await hasOperationalVisitFacts(tx,observed)){
  requireRecord(actor,observed);
  if(!actor.superuser&&actor.access?.ownEmployeeOnly&&!actor.access?.allEmployees)
   requireThat(actor.employeeId===observed.employee_id,'EMPLOYEE_FORBIDDEN','Доступен только свой визит',403);
  const{target}=await transition(tx,actor,'visit',observed,r.stateId,r);
  const{editVisit}=await import('./visit-edit.mjs');
  const corrected=await editVisit(tx,actor,{
   visitId:r.visitId,
   expectedRevision:r.expectedRevision??observed.revision,
   reason:r.reason?.trim()||`Переход в статус ${target.code} из журнала`,
   patch:{stateId:target.recordID},
  });
  return{visit:corrected.visit,deliveries:[]};
 }
 await tx.lock(`visit-day-integrity:${tx.networkId}`);
 const visit=await lockVisitClient(tx,actor,r.visitId);if(!actor.superuser&&actor.access?.ownEmployeeOnly&&!actor.access?.allEmployees)requireThat(actor.employeeId===visit.employee_id,'EMPLOYEE_FORBIDDEN','Доступен только свой визит',403);
 requireThat(visit.client_id&&visit.employee_id&&visit.ends_at,'VISIT_DETAILS_REQUIRED','Заполните клиента, сотрудника и время окончания записи',409);
 const{target,rule}=await transition(tx,actor,'visit',visit,r.stateId,r);const deliveries=[];
 const sourceState=await tx.get('lifecycle_states',visit.state_id);requireThat(!sourceState.counts_as_attended,'VISIT_ALREADY_DELIVERED','Изменение оказанного визита требует отдельной корректировки фактов',409);
 if(target.counts_as_attended){await tx.lock(`client:${tx.networkId}:${visit.client_id}`);const existing=await tx.list('service_deliveries',{where:{visit_id:visit.recordID}});requireThat(!existing.length,'VISIT_ALREADY_DELIVERED','Услуги визита уже проведены',409);
  const items=await tx.list('visit_items',{where:{visit_id:visit.recordID}});requireThat(items.every(item=>!item.service_id||item.quantity!=null&&Number(item.quantity)>0),'VISIT_DETAILS_REQUIRED','Уточните количество услуг перед завершением записи',409);await guardOrdinaryServiceQuantities(tx,visit,items);for(const item of items){if(!item.service_id)continue;const delivery=await tx.create('service_deliveries',{visit_id:visit.recordID,visit_item_id:item.recordID,sale_item_id:item.sale_item_id,client_id:visit.client_id,branch_id:visit.branch_id,employee_id:visit.employee_id,service_id:item.service_id,quantity:item.quantity,occurred_at:timestamp(),operation_id:tx.operationId});await consumeProduct(tx,actor,visit,item,delivery);deliveries.push(delivery);}}
 if(!target.occupies_slot)await releaseReservations(tx,visit.recordID);else if(rule.action_code==='confirm'){const reservations=(await tx.list('reservations',{where:{visit_id:visit.recordID}})).filter(x=>x.state!=='released');requireThat(reservations.length&&reservations.every(x=>!x.hold_expires_at||x.hold_expires_at>timestamp()),'HOLD_EXPIRED','Временная бронь истекла',409);for(const reservation of reservations){await tx.update('reservations',reservation.recordID,{state:'confirmed',hold_expires_at:null});await tx.query('UPDATE epilaniya_slot_locks SET hold_expires_at=NULL WHERE reservation_id=$1',[reservation.recordID]);}}
 const updated=await tx.update('visits',visit.recordID,{state_id:target.recordID},{expectedRevision:r.expectedRevision??null,audit:true});if(target.counts_as_attended)await postClientBonusExpiries(tx,actor,updated);await refreshMetrics(tx,actor,{clientId:visit.client_id});const automation=await safeVisitAutomationChanged(tx,actor,updated,'state',{before:visit});return{visit:updated,deliveries,automation};
}
export async function seriesCreate(tx,actor,r){validateProvidedLeadId(r.leadId);await tx.lock(`visit-day-integrity:${tx.networkId}`);requireThat(Array.isArray(r.startsAtList)&&r.startsAtList.length>0&&r.startsAtList.length<=52,'INVALID_SERIES','Задайте от 1 до 52 дат');requireBranch(actor,r.branchId);const policy=await selectPolicy(tx,'booking_policies',{id:r.policyId,branchId:r.branchId});const series=await tx.create('booking_series',{client_id:r.clientId,branch_id:r.branchId,recurrence_json:{startsAt:r.startsAtList},occurrences:String(r.startsAtList.length),policy_id:policy.recordID,operation_id:tx.operationId});const visits=[];for(const startsAt of [...r.startsAtList].sort())visits.push(await createVisit(tx,actor,{...r,startsAt,seriesId:series.recordID}));return{series,visits};}
export const bookingHandlers={'WF-04':createVisit,'WF-05':moveOrCancel,'WF-06':visitTransition,'WF-07':seriesCreate};
