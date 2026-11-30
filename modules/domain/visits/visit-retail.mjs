import {filterRecords,readPolicy} from '../access/auth.mjs';
import {requireThat} from '../errors.mjs';
import {linePrice} from '../math.mjs';
import {identifier} from '../store.mjs';
import {lockVisitClient} from './visit-client-lock.mjs';

export async function visitRetailProduct(tx,actor,branchId,id){
 const product=await tx.get('retail_items',id);
 requireThat(filterRecords(actor,'retail_items',[product]).length===1&&product.active===true&&(!product.branch_ids?.length||product.branch_ids.includes(branchId)),
  'ITEM_UNAVAILABLE','Товар недоступен в филиале',403);
 return product;
}

export async function prepareVisitRetail(tx,actor,branchId,items){
 requireThat(Array.isArray(items)&&items.length<=50,'VISIT_ITEMS_LIMIT','Добавьте до 50 товарных позиций');
 return Promise.all(items.map(async(item,index)=>{
  const product=await visitRetailProduct(tx,actor,branchId,item.retailItemId);
  const quantity=String(item.quantity??'1'),discount=String(item.discountBps??'0');
  const price=linePrice(product.price_minor,quantity,discount);
  return{retail_item_id:product.recordID,name_snapshot:product.name,line_number:String(51+index),quantity,base_unit_price_minor:product.price_minor,discount_bps:discount,final_amount_minor:price.final.toString()};
 }));
}

export async function editVisitRetail(tx,actor,r){
 readPolicy(actor,'retail_items');
 const visit=await lockVisitClient(tx,actor,r.visitId);
 requireThat(filterRecords(actor,'visits',[visit]).length===1,'ROLE_FORBIDDEN','Нет права читать запись',403);
 requireThat(Number.isSafeInteger(r.expectedRevision)&&visit.revision===r.expectedRevision,'REVISION_CONFLICT','Запись уже изменена; обновите данные',409);
 requireThat(!r.branchId||r.branchId===visit.branch_id,'BRANCH_FORBIDDEN','Запись относится к другому филиалу',403);
 if(!actor.superuser&&actor.access?.ownEmployeeOnly&&!actor.access?.allEmployees)
  requireThat(actor.employeeId===visit.employee_id,'EMPLOYEE_FORBIDDEN','Доступна только своя запись',403);
 const state=await tx.get('lifecycle_states',visit.state_id);
 requireThat(!state.is_terminal,'VISIT_TERMINAL','Товары завершённой записи изменяются отдельно',409);
 const old=await tx.list('visit_items',{where:{visit_id:visit.recordID},limit:1001});
 requireThat(old.length<=1000,'VISIT_ITEMS_LIMIT','Состав записи требует сверки',409);
 const retail=old.filter(item=>item.retail_item_id);
 const sales=await tx.list('sales',{where:{visit_id:visit.recordID},limit:1});
 requireThat(!sales.length&&!retail.some(item=>item.sale_item_id),'VISIT_HAS_FINANCIAL_FACTS','Товары уже связаны с продажей',409);
 const prepared=await prepareVisitRetail(tx,actor,visit.branch_id,r.retailItems);
 const module=tx.module('visit_items');
 for(const item of retail){
  await tx.audit('visit_items',item.recordID,'delete',item,null);
  await tx.query(`UPDATE ${identifier(module.table)} SET deleted_at=now(),deleted_by=$1 WHERE id=$2 AND rel_module=$3 AND rel_namespace=$4 AND deleted_at IS NULL`,[actor.id,item.recordID,String(module.moduleID),String(tx.registry.namespaceID)]);
 }
 for(const item of prepared)await tx.create('visit_items',{...item,visit_id:visit.recordID},{audit:true});
 const updated=await tx.update('visits',visit.recordID,{payment_state:visit.payment_state},{expectedRevision:r.expectedRevision,audit:true});
 await tx.audit('visits',visit.recordID,'edit_retail',visit,updated,'Изменение товаров записи');
 return{visit:updated};
}
