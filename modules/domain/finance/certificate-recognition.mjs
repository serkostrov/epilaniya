import {collectExternalCertificateConsumptionMovements} from './certificate-external-source-consumption.mjs';
import {integer,positive,quantity,nonnegativeQuantity,roundDivide} from '../math.mjs';
import {requireThat} from '../errors.mjs';
import {certificateBasisAt} from './certificate-settlement.mjs';
const map=rows=>new Map((rows??[]).map(r=>[r.recordID,r]));
const sum=rows=>rows.reduce((n,r)=>n+integer(r.amount_minor),0n);
const invariant=ok=>requireThat(ok,'CERTIFICATE_RECOGNITION_INVARIANT','Сертификатное основание требует сверки',409);
const refundValue=r=>integer(r.refund_minor??0)+integer(r.cancel_obligation_minor??0)+integer(r.certificate_restored_minor??0)+integer(r.bonus_restored_minor??0);

// One chronological evaluation per complete unit/target dependency graph. The
// caller filters emitted targets to its owned client partition; foreign buyer
// rows are dependencies, not a second original-sale reporting partition.
export function buildCertificateRecognition(data,policy){
 const deps=data.certificate_dependencies??{},join=k=>[...(data[k]??[]),...(deps[k]??[])].filter((r,i,a)=>a.findIndex(x=>x.recordID===r.recordID)===i);
 const allocations=join('certificate_allocations'),dues=map(join('receivables')),items=map(join('sale_items')),sales=map(join('sales')),units=map(join('client_product_units')),products=map(join('client_products')),refunds=map(join('refunds'));
 const originals=allocations.filter(a=>!a.reverses_id),affected=new Set(originals.map(a=>dues.get(a.receivable_id)?.sale_item_id).filter(Boolean)),owned=new Set((data.sale_items??[]).map(i=>i.recordID));
 const movements=new Set([...allocations.map(a=>a.product_movement_id),...collectExternalCertificateConsumptionMovements(data)]),entries=[],issues=[],active=new Map(),restored=new Map(),qtyByItem=new Map(),refundByItem=new Map(),componentValues=new Map(),segments=new Map(),deliveryQuantities=new Map();
 const events=[];
 const push=(kind,row,at)=>{invariant(typeof at==='string'&&Number.isFinite(Date.parse(at)));events.push({kind,row,at,group:at+':'+(row.operation_id??row.recordID)});};
 for(const a of allocations)push('coverage',a,a.allocated_at);
 for(const d of join('service_deliveries'))if(affected.has(d.sale_item_id))push('delivery',d,d.occurred_at);
 for(const item of join('sale_items'))if(affected.has(item.recordID)){const sale=sales.get(item.sale_id);invariant(sale?.state==='posted');push('sale',item,sale.sold_at);}
 for(const line of join('refund_items'))if(affected.has(line.sale_item_id)){const r=refunds.get(line.refund_id);if(r?.state==='posted')push('refund',line,r.approved_at??r.requested_at);}
 events.sort((a,b)=>Date.parse(a.at)-Date.parse(b.at)||(BigInt(a.row.recordID)<BigInt(b.row.recordID)?-1:1));
 // Group atomic refund/delivery/coverage legs before evaluating a desired
 // balance, avoiding a transient refund quantity without its delivery reversal.
 const groups=[];for(const e of events){let g=groups.find(x=>x.key===e.group);if(!g){g={key:e.group,at:e.at,events:[]};groups.push(g);}g.events.push(e);}
 groups.sort((a,b)=>Date.parse(a.at)-Date.parse(b.at)||a.key.localeCompare(b.key));
 const emit=(component,desired,item,sale,origin,g,delivery)=>{
  const before=componentValues.get(component)??0n,delta=desired-before;componentValues.set(component,desired);if(!delta||!owned.has(item.recordID))return;
  const base={source_entity:'certificate_recognition',sale_item_id:item.recordID,client_id:sale.client_id,branch_id:delivery?.branch_id??sale.branch_id,recognized_at:g.at,certificate_component:component,certificate_origin_sale_id:origin.saleId,certificate_seller_id:origin.sellerId,certificate_service_delivery_id:delivery?.recordID,certificate_source_anchor_json:origin.anchor};
  const id=`${g.events[0].row.recordID}/${component}`;
  if(delta>0n){const entry={...base,key:`certificate_recognition:${id}`,source_record_id:id,kind:'revenue',amount_minor:String(delta)};entries.push(entry);const ledger=segments.get(component)??[];ledger.push({key:entry.key,remaining:delta,base:{...base}});segments.set(component,ledger);return;}
  let pending=-delta,part=0;for(const original of segments.get(component)??[]){const amount=pending<original.remaining?pending:original.remaining;if(!amount)continue;original.remaining-=amount;pending-=amount;entries.push({...original.base,recognized_at:g.at,key:`certificate_recognition:${id}/reverse/${part}`,source_record_id:`${id}/reverse/${part++}`,kind:'reversal',amount_minor:String(-amount),reverse_key:original.key});if(!pending)break;}invariant(pending===0n);
 };
 const issue=(unit,code)=>{if(!issues.some(x=>x.id===unit.recordID&&x.code===code))issues.push({entity:'client_product_units',id:unit.recordID,code});};
 const seenSales=new Set();
 for(const g of groups){
  for(const e of g.events){const r=e.row;
   if(e.kind==='sale')seenSales.add(r.recordID);
   if(e.kind==='coverage'){
    const original=r.reverses_id&&originals.find(a=>a.recordID===r.reverses_id);invariant(!r.reverses_id||original&&original.unit_id===r.unit_id&&original.receivable_id===r.receivable_id);
    if(original){const next=(restored.get(original.recordID)??0n)+positive(r.amount_minor);invariant(next<=positive(original.amount_minor));restored.set(original.recordID,next);active.set(original.recordID,positive(original.amount_minor)-next);}
    else{invariant(!active.has(r.recordID));active.set(r.recordID,positive(r.amount_minor));}
   }
   if(e.kind==='delivery'){if(r.reverses_id){const original=join('service_deliveries').find(x=>x.recordID===r.reverses_id);invariant(original&&!original.reverses_id&&original.sale_item_id===r.sale_item_id&&original.visit_id===r.visit_id&&original.employee_id===r.employee_id&&join('service_deliveries').filter(x=>x.reverses_id===original.recordID).reduce((n,x)=>n+quantity(x.quantity),0n)<=quantity(original.quantity));}const signed=(r.reverses_id?-1n:1n)*quantity(r.quantity),before=qtyByItem.get(r.sale_item_id)??0n;invariant(before+signed>=0n);qtyByItem.set(r.sale_item_id,before+signed);const deliveryId=r.reverses_id??r.recordID;const priorQuantity=deliveryQuantities.get(deliveryId)??0n;invariant(priorQuantity+signed>=0n);deliveryQuantities.set(deliveryId,priorQuantity+signed);}
   if(e.kind==='refund'){const before=refundByItem.get(r.sale_item_id)??{value:0n,quantity:0n};refundByItem.set(r.sale_item_id,{value:before.value+refundValue(r),quantity:before.quantity+quantity(r.quantity)});}
  }
  const values=new Map(),faces=new Map();
  for(const [unitId,unit]of units){const product=products.get(unit.client_product_id);if(product?.kind!=='certificate')continue;
   const legs=originals.filter(a=>a.unit_id===unitId&&active.has(a.recordID)).sort((a,b)=>Date.parse(a.allocated_at)-Date.parse(b.allocated_at)||a.recordID.localeCompare(b.recordID,'en',{numeric:true}));
   const proof=product.configuration_snapshot_json?.certificate?.basis;let used=0n;
   for(const leg of legs){const face=active.get(leg.recordID),target=dues.get(leg.receivable_id)?.sale_item_id;invariant(target&&items.has(target));faces.set(target,(faces.get(target)??0n)+face);
    try{
     const originalItem=product.sale_item_id&&items.get(product.sale_item_id),originalSale=originalItem&&sales.get(originalItem.sale_id);
     invariant(!product.sale_item_id||originalItem&&originalSale&&String(originalItem.final_amount_minor)===proof.considerationMinor&&proof.originalSellerId===originalSale.seller_id&&proof.originalSaleItemId===originalItem.recordID);
     if(product.certificate_source_snapshot_id)invariant(positive(proof.nominalMinor)-integer(proof.openingUsedMinor)===positive(unit.issued_minor));else invariant(positive(proof.nominalMinor)===positive(unit.issued_minor));
     let anchor;
     if(!originalSale){anchor=proof.originalAttribution;invariant(anchor&&Object.getPrototypeOf(anchor)===Object.prototype&&Object.keys(anchor).sort().join(',')==='occurredAt,originalBuyerClientId,proofSHA256,sourceChannelId'&&/^[1-9]\d*$/.test(anchor.originalBuyerClientId)&&/^[1-9]\d*$/.test(anchor.sourceChannelId)&&/^[a-f0-9]{64}$/.test(anchor.proofSHA256)&&Number.isFinite(Date.parse(anchor.occurredAt))&&anchor.originalBuyerClientId===product.configuration_snapshot_json.certificate.originalBuyerClientId);}
     invariant(typeof proof.originalSellerId==='string'&&/^[1-9]\d*$/.test(proof.originalSellerId));
     const value=certificateBasisAt(proof,used+face)-certificateBasisAt(proof,used);
     values.set(leg.recordID,{value,leg,target,sellerId:proof.originalSellerId,saleId:originalSale?.recordID??null,anchor});
    }catch{issue(unit,'CERTIFICATE_BASIS_UNVERIFIED');}used+=face;
   }
  }
  for(const id of affected){if(!seenSales.has(id))continue;const item=items.get(id),sale=sales.get(item.sale_id),refund=refundByItem.get(id)??{value:0n,quantity:0n};
   const total=quantity(item.quantity)-refund.quantity,delivered=item.kind==='retail'?total:qtyByItem.get(id)??0n,netPrice=integer(item.final_amount_minor)-refund.value,face=faces.get(id)??0n;
   invariant(total>=0n&&delivered>=0n&&delivered<=total&&netPrice>=0n&&face<=netPrice);
   if(item.kind==='retail')invariant(policy.recognition_basis!=='service_delivered'||policy.sold_metric_rule_json?.retail_recognition==='sale_posted');
   // Each original delivery owns its performer/branch and cumulative rounding
   // segment. A join's insertion order never selects the credited employee.
   const deliveries=join('service_deliveries').filter(d=>d.sale_item_id===id&&!d.reverses_id&&deliveryQuantities.has(d.recordID)).sort((a,b)=>Date.parse(a.occurred_at)-Date.parse(b.occurred_at)||(BigInt(a.recordID)<BigInt(b.recordID)?-1:1));
   const emitDelivered=(component,amount,origin)=>{
    let cumulative=0n,previous=0n;
    for(const delivery of deliveries){cumulative+=deliveryQuantities.get(delivery.recordID);const next=total>0n?roundDivide(amount*cumulative,total):0n;const desired=next-previous;previous=next;emit(`${component}/delivery/${delivery.recordID}`,desired,item,sale,origin,g,delivery);}
    invariant(cumulative===delivered);
   };
   if(policy.recognition_basis==='sale_posted')emit(`target/${id}`,netPrice-face,item,sale,{saleId:sale.recordID,sellerId:sale.seller_id},g);
   if(policy.recognition_basis==='service_delivered'){
    if(item.kind==='retail')emit(`target/${id}`,netPrice-face,item,sale,{saleId:sale.recordID,sellerId:sale.seller_id},g);
    else emitDelivered(`target/${id}`,netPrice-face,{saleId:sale.recordID,sellerId:sale.seller_id});
    for(const a of originals.filter(a=>dues.get(a.receivable_id)?.sale_item_id===id)){
     const value=values.get(a.recordID);if(!value)continue;
     if(item.kind==='retail')emit(`coverage/${a.recordID}`,value.value,item,sale,value,g);
     else emitDelivered(`coverage/${a.recordID}`,value.value,value);
    }
   }
  }
 }
 return{entries,coverageIssues:issues,affected,productMovementIds:movements};
}
