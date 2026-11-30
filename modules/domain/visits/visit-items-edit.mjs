import {sourceOpeningServiceAllowed,verifySourceOpeningProduct} from '../imports/source-opening-product.mjs';
import {sourceFirstUseDayExpiry,sourceFirstUseMonthExpiry} from '../imports/source-opening-rule.mjs';
import {lockVisitClient} from './visit-client-lock.mjs';
import {requireThat} from '../errors.mjs';
import {requireOperationPermission} from '../access/operation-permissions.mjs';
import {integer,quantity,nonnegativeQuantity,linePrice} from '../math.mjs';
import {identifier} from '../store.mjs';
import {selectPolicy} from '../operations/policies.mjs';
import {visitLinePrice} from './visit-price.mjs';
import {prepareVisitReservationEdit} from './visit-reservation-edit.mjs';

export async function validateVisitProductBinding(tx,visit,item) {
 if(!item.client_product_unit_id)return;
 const unit=await tx.get('client_product_units',item.client_product_unit_id);
 const product=await tx.get('client_products',unit.client_product_id);
 requireThat(product.client_id===visit.client_id&&product.state==='active','PRODUCT_UNAVAILABLE','Абонемент недоступен клиенту',409);
 requireThat(!product.expires_at||Date.parse(product.expires_at)>Date.now(),'PRODUCT_EXPIRED','Срок абонемента истёк',409);
 requireThat(!product.allowed_branch_ids?.length||product.allowed_branch_ids.includes(visit.branch_id),'PRODUCT_BRANCH_FORBIDDEN','Абонемент недоступен в филиале',403);
 const opening=await verifySourceOpeningProduct(tx,product,unit);
 if(opening){
  requireThat(opening.source.rules_json?.rulesVerified===true,'SOURCE_PRODUCT_RULES_UNRESOLVED','Правила исходного абонемента не подтверждены',409);
  requireThat(sourceOpeningServiceAllowed(product,opening.pool,visit.branch_id,item.service_id),'PRODUCT_SERVICE_MISMATCH','Услуга не входит в исходный пул');
  requireThat(!item.sale_item_id,'SOURCE_PRODUCT_SALE_FORBIDDEN','Исходное право не является новой продажей',409);
  if(!product.expires_at){
   const rules=opening.source.rules_json,duration=rules.sourceDuration,months=Number(duration?.value),days=Number(rules.validityDays);
   const calendar=duration?.kind==='custom_months'&&/^[1-9][0-9]*$/.test(duration.value)&&months<=99&&duration.observedUnitTokens?.[0]==='мес.'&&rules.validityDays===undefined;
   const dayPeriod=(duration===undefined||duration.kind==='custom_days'&&Number(duration.value)===days&&duration.observedUnitTokens?.[0]==='д.')&&Number.isSafeInteger(days)&&days>0&&days<=36500;
   requireThat(rules.expiryMode==='first_use'&&(calendar||dayPeriod)&&opening.source.status==='Выпущен','SOURCE_PRODUCT_EXPIRY_UNRESOLVED','Срок исходного абонемента не подтверждён',409);
   // Validate the exact source rule without activating or changing a balance.
   if(calendar)sourceFirstUseMonthExpiry(new Date().toISOString(),months);else sourceFirstUseDayExpiry(new Date().toISOString(),days);
  }
 }else{
  requireThat(!unit.source_pool_key,'SOURCE_OPENING_INVALID','Начальный пул не имеет подтверждённого источника',409);
  requireThat(unit.unit_kind==='procedure'&&unit.service_id===item.service_id,'PRODUCT_SERVICE_MISMATCH','Услуга не входит в абонемент');
 }
 requireThat(nonnegativeQuantity(unit.remaining_quantity)>=quantity(item.quantity),'PRODUCT_EXHAUSTED','Недостаточно процедур в абонементе',409);
}

export async function editVisitItems(tx,actor,r,{availability,releaseReservations,reserve,validateProduct=validateVisitProductBinding,visitOverride,extraVisitPatch={},formSave=false}) {
 const lockedVisit=await lockVisitClient(tx,actor,r.visitId);
 const visit=visitOverride?{...lockedVisit,...visitOverride}:lockedVisit;
 requireThat(r.expectedRevision!==undefined,'REVISION_REQUIRED','Передайте версию визита',422);
 requireThat(Number(r.expectedRevision)===lockedVisit.revision,'REVISION_CONFLICT','Визит изменён; обновите данные',409);
 const state=await tx.get('lifecycle_states',visit.state_id);
 requireThat((formSave?['booked','arrived','confirmed','no_show'].includes(state.code):!state.is_terminal&&(!state.counts_as_attended||state.code==='arrived')),'VISIT_TERMINAL','Услуги завершённого визита изменяются отдельной корректировкой',409);
 const old=await tx.list('visit_items',{where:{visit_id:visit.recordID},limit:1001});
 requireThat(old.length<=1000,'VISIT_ITEMS_LIMIT','Состав записи требует сверки',409);
 const deliveries=await tx.list('service_deliveries',{where:{visit_id:visit.recordID}});
 const sales=await tx.list('sales',{where:{visit_id:visit.recordID}});
 const payments=await tx.list('money_movements',{where:{visit_id:visit.recordID}});
 requireThat(!old.some(item=>item.sale_item_id)&&!deliveries.length&&!sales.length&&!payments.length,'VISIT_HAS_FINANCIAL_FACTS','У визита уже есть проведённые финансовые факты',409);
 requireThat(Array.isArray(r.items)&&r.items.length>0&&r.items.length<=50,'ITEMS_REQUIRED','Выберите услуги');
 requireThat(visit.client_id&&visit.employee_id&&visit.starts_at,'VISIT_DETAILS_REQUIRED','Заполните клиента, сотрудника и время записи',409);
 const policy=visit.booking_policy_id?await tx.get('booking_policies',visit.booking_policy_id):await selectPolicy(tx,'booking_policies',{branchId:visit.branch_id});
 if(!visit.booking_policy_id)requireThat(r.reason?.trim(),'REASON_REQUIRED','Укажите причину подготовки исходной записи к оплате',422);
 const skills=await tx.list('employee_services',{where:{employee_id:visit.employee_id,branch_id:visit.branch_id,active:'true'}});
 const prepared=[],resources=new Set(),usedIds=new Set();
 for(const [index,line] of r.items.entries()) {
  const service=await tx.get('services',line.serviceId);
  const offers=await tx.list('service_offers',{where:{service_id:line.serviceId,branch_id:visit.branch_id,active:'true'}});
  requireThat(service.active&&offers.length===1&&skills.some(skill=>skill.service_id===line.serviceId),'SERVICE_NOT_OFFERED','Мастер не оказывает услугу в этом филиале',403);
  if(service.for_new_clients)requireThat(!(await tx.list('service_deliveries',{where:{client_id:visit.client_id}})).length,'NEW_CLIENT_ONLY','Услуга доступна только новым клиентам');
  const offer=offers[0],resourceId=line.resourceId??visit.resource_id;
  if(service.requires_resource) {
   requireThat(resourceId,'RESOURCE_REQUIRED','Для услуги нужен аппарат');
   const resource=await tx.get('resources',resourceId);
   requireThat(service.resource_type_ids?.includes(resource.type_id),'RESOURCE_TYPE_MISMATCH','Тип аппарата не подходит');
  }
  if(resourceId){const resource=await tx.get('resources',resourceId);requireThat(resource.active&&resource.branch_id===visit.branch_id,'RESOURCE_BRANCH_FORBIDDEN','Аппарат недоступен в филиале');resources.add(resourceId);}
  const previous=line.visitItemId?old.find(item=>item.recordID===line.visitItemId):null;
  if(line.visitItemId){requireThat(previous&&!previous.retail_item_id&&!usedIds.has(line.visitItemId),'VISIT_ITEM_MISMATCH','Позиция не принадлежит визиту или повторена');usedIds.add(line.visitItemId);}
  let base=previous?.service_id===line.serviceId&&/^\d+$/.test(String(previous.base_unit_price_minor??''))?previous.base_unit_price_minor:offer.price_minor??service.base_price_minor;
  if(line.unitPriceMinor!==undefined) {
   requireOperationPermission(actor,'manual_price');requireThat(r.reason,'REASON_REQUIRED','Укажите причину изменения цены');base=integer(line.unitPriceMinor).toString();
  }
  const qty=String(line.quantity??'1'),price=visitLinePrice(previous,line,base,qty),discount=price.snapshotPreserved&&linePrice(base,qty,price.discountBps).final!==price.final?null:price.discountBps;
  const priorDuration=previous?.service_id===line.serviceId?Number(previous.duration_minutes)*10000/Number(quantity(previous.quantity??'1')):NaN;
  const duration=(Number.isFinite(priorDuration)&&priorDuration>0?priorDuration:Number(offer.duration_minutes??service.duration_minutes))*Number(quantity(qty))/10000;
  requireThat(Number.isSafeInteger(duration)&&duration>0,'INVALID_DURATION','Длительность услуги должна быть целым числом минут');
  const item={visit_id:visit.recordID,line_number:String(index+1),service_id:line.serviceId,quantity:qty,base_unit_price_minor:String(base),discount_bps:discount,final_amount_minor:price.final.toString(),duration_minutes:String(duration),resource_id:resourceId,client_product_unit_id:line.clientProductUnitId};
  await validateProduct(tx,visit,item);prepared.push(item);
 }
 // Selecting a product reserves no rights. WF-06 rechecks and consumes under
 // its client lock at actual delivery; concurrent use cannot create a balance.
 const sum=formSave?true:visit.sum_durations??policy.sum_service_duration_default;requireThat(typeof sum==='boolean','DURATION_RULE_REQUIRED','Не задано правило длительности');
 let duration=sum?prepared.reduce((total,item)=>total+Number(item.duration_minutes),0):Math.max(...prepared.map(item=>Number(item.duration_minutes)));
 if(!sum) {
  requireThat(['max','fixed'].includes(policy.non_summed_duration_rule_json?.mode),'DURATION_RULE_REQUIRED','Не задано правило длительности');
  if(policy.non_summed_duration_rule_json.mode==='fixed')duration=Number(policy.non_summed_duration_rule_json.minutes);
 }
 requireThat(Number.isSafeInteger(duration)&&duration>0&&duration<=1440,'INVALID_DURATION','Длительность: 1–1440 минут');
 let end=new Date(Date.parse(visit.starts_at)+duration*60000).toISOString();
 if(formSave&&Object.hasOwn(extraVisitPatch,'ends_at')){
  const requested=(Date.parse(extraVisitPatch.ends_at)-Date.parse(visit.starts_at))/60000;
  requireThat(Number.isSafeInteger(requested)&&requested>0&&requested<=1440,'INVALID_DURATION','Окончание должно быть позже начала, с точностью до минуты',422);
  if(requested!==duration)requireOperationPermission(actor,'manual_duration');
  duration=requested;end=new Date(Date.parse(extraVisitPatch.ends_at)).toISOString();
 }
 const applyReservations=state.occupies_slot?await prepareVisitReservationEdit(tx,lockedVisit,{...visit,...extraVisitPatch,ends_at:end},[...resources],{availability,releaseReservations,reserve}):null;
 // Only unposted visit lines are replaced; immutable accounting facts survive.
 const module=tx.module('visit_items');
 for(const item of old.filter(row=>!row.retail_item_id)) {
  await tx.audit('visit_items',item.recordID,'delete',item,null);
  await tx.query(`UPDATE ${identifier(module.table)} SET deleted_at=now(),deleted_by=$1 WHERE id=$2 AND rel_module=$3 AND rel_namespace=$4 AND deleted_at IS NULL`,[actor.id,item.recordID,String(module.moduleID),String(tx.registry.namespaceID)]);
 }
 const items=old.filter(row=>row.retail_item_id);for(const item of prepared)items.push(await tx.create('visit_items',item,{audit:true}));
 const updated=await tx.update('visits',visit.recordID,{...extraVisitPatch,duration_minutes:String(duration),ends_at:end,sum_durations:sum,booking_policy_id:policy.recordID},{expectedRevision:r.expectedRevision,audit:true});
 if(applyReservations)await applyReservations(updated);
 return {visit:updated,items};
}
