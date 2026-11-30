import {requireThat} from '../errors.mjs';

// A booking policy attached by a reschedule does not turn imported history into
// native accounting. Actual posted facts and product bindings determine the path.
export async function hasOperationalVisitFacts(tx,visit){
 const where={visit_id:visit.recordID};
 if((await tx.list('service_deliveries',{where,limit:1})).length)return true;
 if((await tx.list('money_movements',{where:{...where,state:'posted'},limit:1})).length)return true;
 const items=await tx.list('visit_items',{where,limit:1001});
 requireThat(items.length<=1000,'VISIT_ITEMS_LIMIT','Состав записи требует сверки',409);
 if(items.some(item=>item.sale_item_id||item.client_product_unit_id))return true;
 const sales=await tx.list('sales',{where,limit:1001});
 requireThat(sales.length<=1000,'VISIT_FINANCIAL_LINKS_LIMIT','Финансовые связи записи требуют сверки',409);
 for(const sale of sales){
  if(sale.state==='posted'||(await tx.list('money_movements',{where:{sale_id:sale.recordID,state:'posted'},limit:1})).length)return true;
 }
 return false;
}
