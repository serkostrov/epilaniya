import {quantity,quantityString} from '../math.mjs';

const id=value=>typeof value==='string'&&/^[1-9]\d*$/.test(value);
const rows=value=>Array.isArray(value)?value:[];
function exactQuantity(value){
 if(typeof value!=='string'&&!(typeof value==='number'&&Number.isSafeInteger(value)))return null;
 try{return quantity(value);}catch{return null;}
}
function index(records){
 const result=new Map();
 for(const record of records){
  if(!record||!id(record.recordID))continue;
  result.set(record.recordID,result.has(record.recordID)?null:record);
 }
 return result;
}
function deliveryMatches(delivery,visit,item){
 return delivery&&id(delivery.recordID)&&delivery.network_id===visit.network_id&&
  delivery.visit_id===visit.recordID&&delivery.visit_item_id===item.recordID&&
  delivery.client_id===visit.client_id&&delivery.branch_id===visit.branch_id&&
  delivery.service_id===item.service_id&&delivery.employee_id===visit.employee_id&&id(delivery.operation_id)&&
  (delivery.sale_item_id??null)===(item.sale_item_id??null);
}

// Quantities describe confirmed procedure consumption only. They do not change
// monetary payment_state or infer coverage from an assigned unit or its balance.
export function deriveVisitProcedureCoverage({visit,visitItems=[],productUnits=[],deliveries=[],movements=[],serviceAllowed=(unit,item)=>unit.service_id===item.service_id}={}){
 const items=rows(visitItems),units=rows(productUnits),facts=rows(deliveries),history=rows(movements);
 const unitById=index(units),deliveryById=index(facts),movementById=index(history),itemById=index(items);
 const visitValid=visit&&id(visit.recordID)&&id(visit.network_id)&&id(visit.client_id)&&id(visit.branch_id)&&id(visit.employee_id);
 return items.filter(item=>item&&item.visit_id===visit?.recordID&&item.service_id).map(item=>{
  const required=exactQuantity(item.quantity);
  const result={visitItemId:item.recordID,coveredQuantity:'0.0000',requiredQuantity:required===null?null:quantityString(required),fullyCovered:false};
  if(!visitValid||required===null||!id(item.recordID)||!id(item.service_id)||itemById.get(item.recordID)!==item||item.network_id!==visit.network_id)return result;
  const unit=unitById.get(item.client_product_unit_id);
  if(!unit||unit.network_id!==visit.network_id||!id(unit.client_product_id)||unit.unit_kind!=='procedure'||!serviceAllowed(unit,item))return result;

  const consumed=new Map(),usedDeliveries=new Set();
  for(const movement of history){
   if(!movement||movement.kind!=='consume')continue;
   const delivery=deliveryById.get(movement.service_delivery_id);
   const relevant=movement.visit_item_id===item.recordID||delivery?.visit_id===visit.recordID&&delivery?.visit_item_id===item.recordID;
   if(!relevant)continue;
   const amount=exactQuantity(movement.quantity),delivered=exactQuantity(delivery?.quantity);
   if(movementById.get(movement.recordID)!==movement||movement.network_id!==visit.network_id||
      movement.unit_id!==unit.recordID||movement.visit_item_id!==item.recordID||movement.reverses_id||movement.certificate_allocation_id||
      !deliveryMatches(delivery,visit,item)||delivery.reverses_id||movement.operation_id!==delivery.operation_id||
      amount===null||amount!==delivered||amount>required||usedDeliveries.has(delivery.recordID))return result;
   consumed.set(movement.recordID,{movement,delivery,amount});usedDeliveries.add(delivery.recordID);
  }
  if(!consumed.size)return result;

  const restored=new Set();
  for(const reversal of history){
   if(!reversal||reversal.kind!=='restore'&&!reversal.reverses_id)continue;
   const original=movementById.get(reversal.reverses_id),proof=consumed.get(reversal.reverses_id);
   // An orphan restoration of this unit cannot establish a reliable net balance.
   if(!proof){if(reversal.unit_id===unit.recordID&&(!original||original.kind!=='consume'))return result;continue;}
   if(movementById.get(reversal.recordID)!==reversal||reversal.kind!=='restore'||reversal.network_id!==visit.network_id||
      reversal.unit_id!==unit.recordID||reversal.certificate_allocation_id||!id(reversal.operation_id)||
      exactQuantity(reversal.quantity)!==proof.amount||restored.has(proof.movement.recordID))return result;
   restored.add(proof.movement.recordID);
  }

  const reversedDeliveries=new Set();
  for(const reversal of facts){
   if(!reversal||!reversal.reverses_id)continue;
   const original=deliveryById.get(reversal.reverses_id);
   const relevant=usedDeliveries.has(reversal.reverses_id)||reversal.visit_id===visit.recordID&&reversal.visit_item_id===item.recordID;
   if(!relevant)continue;
   if(deliveryById.get(reversal.recordID)!==reversal||!original||original.reverses_id||
      !deliveryMatches(reversal,visit,item)||!deliveryMatches(original,visit,item)||
      reversal.employee_id!==original.employee_id||exactQuantity(reversal.quantity)!==exactQuantity(original.quantity)||
      reversedDeliveries.has(original.recordID))return result;
   reversedDeliveries.add(original.recordID);
  }

  let covered=0n;
  for(const {movement,delivery,amount}of consumed.values())if(!restored.has(movement.recordID)&&!reversedDeliveries.has(delivery.recordID))covered+=amount;
  if(covered>required)return result;
  return{...result,coveredQuantity:quantityString(covered),fullyCovered:covered===required};
 });
}
