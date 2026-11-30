import {requireThat} from '../errors.mjs';
import {lockVisitClient} from './visit-client-lock.mjs';
import {requireRecord} from '../access/auth.mjs';
import {timestamp,refreshMetrics} from '../crm/clients.mjs';
import {quantity} from '../math.mjs';

export async function completeVisitServices(tx,actor,r,{consumeProduct,guardOrdinaryServiceQuantities}){
 requireThat(Object.keys(r).every(key=>['networkId','visitId','mode','expectedRevision','reason'].includes(key)),'SERVICE_REQUEST_INVALID','Оказание не меняет данные записи',422);
 requireThat(Number.isSafeInteger(r.expectedRevision)&&r.expectedRevision>0,'REVISION_REQUIRED','Обновите запись перед оказанием',409);
 const visit=await lockVisitClient(tx,actor,r.visitId);requireRecord(actor,visit);
 requireThat(visit.revision===r.expectedRevision,'REVISION_CONFLICT','Запись изменилась; обновите данные',409);
 if(!actor.superuser&&actor.access?.ownEmployeeOnly&&!actor.access?.allEmployees)requireThat(actor.employeeId===visit.employee_id,'EMPLOYEE_FORBIDDEN','Доступен только свой визит',403);
 requireThat(visit.client_id&&visit.branch_id&&visit.employee_id&&visit.ends_at,'VISIT_DETAILS_REQUIRED','Заполните клиента, филиал, сотрудника и время окончания записи',409);
 const state=await tx.get('lifecycle_states',visit.state_id);
 requireThat(state.active===true&&state.entity_kind==='visit'&&state.code==='arrived'&&state.counts_as_attended===true,'VISIT_NOT_ATTENDED','Сначала отметьте приход клиента',409);
 requireThat(!(await tx.list('service_deliveries',{where:{visit_id:visit.recordID},limit:1})).length,'VISIT_ALREADY_DELIVERED','Услуги визита уже проведены',409);
 const allItems=await tx.list('visit_items',{where:{visit_id:visit.recordID},limit:101});
 requireThat(allItems.length<=100,'VISIT_ITEMS_LIMIT','Состав записи требует сверки',409);
 const items=allItems.filter(item=>!item.retail_item_id);
 requireThat(items.length>0&&items.length<=50&&items.every(item=>item.service_id),'VISIT_DETAILS_REQUIRED','Укажите услуги визита',409);
 const sold=[];
 for(const item of items){
  quantity(item.quantity);
  const unit=item.client_product_unit_id?await tx.get('client_product_units',item.client_product_unit_id):null;
  if(unit){const product=await tx.get('client_products',unit.client_product_id);requireThat(product.network_id===visit.network_id&&product.client_id===visit.client_id&&product.state==='active'&&(!product.allowed_branch_ids?.length||product.allowed_branch_ids.includes(visit.branch_id)),'PRODUCT_UNAVAILABLE','Продукт недоступен клиенту или филиалу',409);}
  if(unit?.unit_kind==='procedure')requireThat(!item.sale_item_id,'PRODUCT_SALE_FORBIDDEN','Процедура абонемента не является новой продажей',409);
  else {
   requireThat(!unit||unit.unit_kind==='money','PRODUCT_UNAVAILABLE','Продукт недоступен',409);
   requireThat(item.sale_item_id,'VISIT_SALE_REQUIRED','Сначала оформите продажу услуги',409);
   const saleItem=await tx.get('sale_items',item.sale_item_id),sale=await tx.get('sales',saleItem.sale_id);
   requireThat(saleItem.kind==='service'&&sale.branch_id===visit.branch_id,'VISIT_SALE_MISMATCH','Продажа не соответствует услуге и филиалу',409);
   sold.push({...item,client_product_unit_id:null});
  }
 }
 await guardOrdinaryServiceQuantities(tx,visit,sold);
 const deliveries=[];
 for(const item of items){
  const delivery=await tx.create('service_deliveries',{visit_id:visit.recordID,visit_item_id:item.recordID,sale_item_id:item.sale_item_id,client_id:visit.client_id,branch_id:visit.branch_id,employee_id:visit.employee_id,service_id:item.service_id,quantity:item.quantity,occurred_at:timestamp(),operation_id:tx.operationId});
  await consumeProduct(tx,actor,visit,item,delivery);deliveries.push(delivery);
 }
 const updated=await tx.update('visits',visit.recordID,{state_id:visit.state_id},{expectedRevision:r.expectedRevision,audit:true});
 await refreshMetrics(tx,actor,{clientId:visit.client_id});return{visit:updated,deliveries};
}
