import {requireThat} from '../errors.mjs';
import {lockVisitClient} from './visit-client-lock.mjs';
import {requireRecord} from '../access/auth.mjs';
import {timestamp,refreshMetrics} from '../crm/clients.mjs';
import {quantity} from '../math.mjs';
import {consumeProduct} from './booking.mjs';

// Imported attendance is a status, not proof of a native product delivery.
// Record the explicitly requested procedure consumption without inventing a
// lifecycle transition or repeating a previously recorded service delivery.
export async function consumeVisitProducts(tx,actor,r){
 requireThat(Object.keys(r).every(key=>['networkId','visitId','mode','expectedRevision','reason'].includes(key)),'PRODUCT_REQUEST_INVALID','Списание не меняет состояние или данные записи',422);
 requireThat(Number.isSafeInteger(r.expectedRevision)&&r.expectedRevision>0,'REVISION_REQUIRED','Обновите запись перед списанием',409);
 const visit=await lockVisitClient(tx,actor,r.visitId);requireRecord(actor,visit);
 requireThat(visit.revision===r.expectedRevision,'REVISION_CONFLICT','Запись изменилась; обновите данные',409);
 if(!actor.superuser&&actor.access?.ownEmployeeOnly&&!actor.access?.allEmployees)requireThat(actor.employeeId===visit.employee_id,'EMPLOYEE_FORBIDDEN','Доступен только свой визит',403);
 requireThat(visit.client_id&&visit.employee_id&&visit.ends_at,'VISIT_DETAILS_REQUIRED','Заполните клиента, сотрудника и время окончания записи',409);
 const state=await tx.get('lifecycle_states',visit.state_id);
 requireThat(state.active===true&&state.entity_kind==='visit'&&state.counts_as_attended===true,'VISIT_NOT_ATTENDED','Сначала отметьте приход клиента',409);
 requireThat(!(await tx.list('service_deliveries',{where:{visit_id:visit.recordID},limit:1})).length,'VISIT_ALREADY_DELIVERED','Услуги визита уже проведены',409);
 const allItems=await tx.list('visit_items',{where:{visit_id:visit.recordID},limit:101});
 requireThat(allItems.length<=100,'VISIT_ITEMS_LIMIT','Состав записи требует сверки',409);
 const items=allItems.filter(item=>!item.retail_item_id);
 requireThat(items.length>0&&items.length<=50&&items.every(item=>item.service_id&&item.client_product_unit_id&&!item.sale_item_id&&quantity(item.quantity)>0n),'PRODUCT_VISIT_ITEMS_REQUIRED','Выберите абонемент для каждой услуги визита',409);
 for(const item of items){const unit=await tx.get('client_product_units',item.client_product_unit_id);requireThat(unit.unit_kind==='procedure','PRODUCT_PROCEDURE_REQUIRED','Выберите процедурный абонемент',409);}
 const deliveries=[];
 for(const item of items){
  const delivery=await tx.create('service_deliveries',{visit_id:visit.recordID,visit_item_id:item.recordID,client_id:visit.client_id,branch_id:visit.branch_id,employee_id:visit.employee_id,service_id:item.service_id,quantity:item.quantity,occurred_at:timestamp(),operation_id:tx.operationId});
  await consumeProduct(tx,actor,visit,item,delivery);deliveries.push(delivery);
 }
 // Advance the revision to invalidate stale forms; the status remains intact.
 const updated=await tx.update('visits',visit.recordID,{state_id:visit.state_id},{expectedRevision:r.expectedRevision,audit:true});
 await refreshMetrics(tx,actor,{clientId:visit.client_id});return{visit:updated,deliveries};
}
