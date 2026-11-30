import {quantity,quantityString} from '../math.mjs';

const amount=value=>{try{return quantityString(quantity(value));}catch{return null;}};
const matches=(fact,visit,item)=>fact.network_id===visit.network_id&&fact.visit_id===visit.recordID&&fact.visit_item_id===item.recordID&&fact.client_id===visit.client_id&&fact.branch_id===visit.branch_id&&fact.employee_id===visit.employee_id&&fact.service_id===item.service_id&&(fact.sale_item_id??null)===(item.sale_item_id??null)&&!fact.reverses_id&&fact.operation_id;
export function deriveServiceCompletion({visit,state,items,deliveries,units,sales,coverage,serviceAllowed,productAvailable=serviceAllowed}){
 items=items.filter(item=>!item.retail_item_id);
 const lines=items.filter(item=>item.service_id).map(item=>{
  const unit=units.get(item.client_product_unit_id),sale=sales.get(item.sale_item_id),required=amount(item.quantity);
  const kind=unit?.unit_kind==='procedure'?'procedure':unit?.unit_kind==='money'?'certificate':!item.client_product_unit_id&&item.sale_item_id?'sale':'unassigned';
  const relevant=deliveries.filter(fact=>fact.visit_item_id===item.recordID),fact=relevant[0];
  const proof=relevant.length===1&&matches(fact,visit,item)&&amount(fact.quantity)===required&&required!==null;
  const procedureProof=coverage.find(row=>row.visitItemId===item.recordID)?.fullyCovered===true;
  const delivered=proof&&(kind!=='procedure'||procedureProof);
  const validSale=sale?.item.kind==='service'&&sale.item.service_id===item.service_id&&sale.sale.state==='posted'&&sale.sale.client_id===visit.client_id&&sale.sale.branch_id===visit.branch_id;
  const eligible=required!==null&&(kind==='procedure'? !item.sale_item_id&&productAvailable(unit,item):['sale','certificate'].includes(kind)&&validSale&&(kind!=='certificate'||productAvailable(unit,item)));
  return {visitItemId:item.recordID,serviceId:item.service_id,requiredQuantity:required,deliveredQuantity:delivered?required:relevant.length?null:'0.0000',kind,state:delivered?'delivered':relevant.length?'requires_review':'pending',eligible};
 });
 const completed=lines.length>0&&lines.length===items.length&&deliveries.length===lines.length&&lines.every(line=>line.state==='delivered');
 const attended=state?.active===true&&state.entity_kind==='visit'&&state.code==='arrived'&&state.counts_as_attended===true;
 const canComplete=!deliveries.length&&items.length>0&&items.length<=50&&lines.length===items.length&&attended&&!!visit.employee_id&&!!visit.ends_at&&lines.every(line=>line.eligible);
 const blockedReason=canComplete||completed?null:deliveries.length?'Проверьте существующие факты оказания':!attended?'Сначала отметьте приход клиента':'Проверьте услуги и их продажу или абонемент';
 return{canComplete,blockedReason,completed,lines:lines.map(({eligible,...line})=>line)};
}
