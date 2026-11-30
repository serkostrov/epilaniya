import {readBonusAllocations} from '../visits/visit-bonuses.mjs';
import {authorizeCommand,readPolicy,requireRecord,requireBranch} from '../access/auth.mjs';
import {readRecord} from '../read-query.mjs';
import {requireThat} from '../errors.mjs';
import {positive,integer} from '../math.mjs';
import {affectsClientBalance} from './client-balance.mjs';
const id=v=>typeof v==='string'&&/^[1-9][0-9]{0,18}$/.test(v)&&BigInt(v)<=9223372036854775807n;
const valid=ok=>requireThat(ok,'REFUND_FUNDING_UNAVAILABLE','Не удалось подтвердить исходные оплаты возврата',409);
export function parseRefundFundingQuery(params){
 const keys=[...params.keys()];requireThat(keys.length===2&&new Set(keys).size===2&&keys.every(k=>['networkId','saleId'].includes(k))&&id(params.get('networkId'))&&id(params.get('saleId')),'INVALID_QUERY','Укажите сеть и продажу',422);
 return{networkId:params.get('networkId'),saleId:params.get('saleId')};
}
// Internal allocation reads inherit one proved sale/client/branch target. They
// never grant a generic module read or reveal the certificate's original buyer.
export async function readCertificateRefundFunding(tx,actor,input){
 valid(input&&Object.getPrototypeOf(input)===Object.prototype&&Object.keys(input).sort().join(',')==='networkId,saleId'&&id(input.networkId)&&id(input.saleId));
 valid(input.networkId===tx.networkId&&actor.networkId===tx.networkId);authorizeCommand(actor,'WF-11');
 for(const handle of ['sales','receivables','payment_allocations'])readPolicy(actor,handle);
 const sale=await readRecord(tx,actor,'sales',input.saleId);valid(sale.state==='posted'&&id(sale.client_id)&&id(sale.branch_id));requireBranch(actor,sale.branch_id);
 await readRecord(tx,actor,'clients',sale.client_id);
 const revisions=[],choices=[];let rowsRead=0;
 const bonusRows=await readBonusAllocations(tx,{saleId:sale.recordID});
 const bounded=async(handle,where,max)=>{const rows=await tx.list(handle,{where,limit:max+1});rowsRead+=rows.length;requireThat(rows.length<=max&&rowsRead<=10000,'REFUND_FUNDING_TOO_LARGE','Уточните исходную продажу для возврата',422);valid(new Set(rows.map(r=>r.recordID)).size===rows.length);for(const r of rows)valid(r.network_id===tx.networkId&&id(r.recordID));return rows;};
 const items=await bounded('sale_items',{sale_id:sale.recordID},100);let duesCount=0;
 for(const item of items){valid(item.sale_id===sale.recordID);const dues=await bounded('receivables',{sale_item_id:item.recordID},100);duesCount+=dues.length;requireThat(duesCount<=200,'REFUND_FUNDING_TOO_LARGE','Уточните исходную продажу для возврата',422);
  for(const due of dues){requireRecord(actor,due);valid(due.sale_item_id===item.recordID&&due.client_id===sale.client_id&&due.origin_branch_id===sale.branch_id&&Number.isSafeInteger(due.revision)&&due.revision>=0);revisions.push({receivableId:due.recordID,revision:due.revision});
   const net={cash:0n,certificate:0n};
   for(const [kind,handle]of [['cash','payment_allocations'],['certificate','certificate_allocations']]){
    const rows=await bounded(handle,{receivable_id:due.recordID},200);const originals=new Map(rows.filter(r=>!r.reverses_id).map(r=>[r.recordID,r]));
    for(const r of rows){valid(r.receivable_id===due.recordID);positive(r.amount_minor);if(r.reverses_id)valid(originals.has(r.reverses_id));if(kind==='certificate')valid(r.client_id===sale.client_id&&r.branch_id===sale.branch_id);}
    for(const original of originals.values()){
     const restores=rows.filter(r=>r.reverses_id===original.recordID);let remaining=positive(original.amount_minor);for(const r of restores)remaining-=positive(r.amount_minor);valid(remaining>=0n);net[kind]+=remaining;
     if(kind==='cash'){
      const movement=await tx.get('money_movements',original.money_movement_id);valid(movement.network_id===tx.networkId&&movement.client_id===sale.client_id&&movement.kind==='receipt'&&movement.state==='posted'&&affectsClientBalance(movement));valid(positive(original.amount_minor)<=positive(movement.amount_minor));
      for(const r of restores)valid(r.money_movement_id===original.money_movement_id);
     }else{
      const movement=await tx.get('product_movements',original.product_movement_id);valid(movement.network_id===tx.networkId&&movement.kind==='consume'&&movement.unit_id===original.unit_id&&movement.certificate_allocation_id===original.recordID&&integer(movement.amount_minor)===positive(original.amount_minor));
      for(const r of restores){valid(r.unit_id===original.unit_id);const restore=await tx.get('product_movements',r.product_movement_id);valid(restore.network_id===tx.networkId&&restore.kind==='restore'&&restore.unit_id===original.unit_id&&restore.reverses_id===movement.recordID&&restore.certificate_allocation_id===r.recordID&&integer(restore.amount_minor)===positive(r.amount_minor));}
     }
     if(remaining>0n)choices.push({kind,allocationId:original.recordID,receivableId:due.recordID,saleItemId:item.recordID,availableMinor:String(remaining),label:`${kind==='cash'?'Денежная оплата':'Сертификат'} ${choices.length+1}`});
    }
   }
   valid(net.cash===integer(due.allocated_minor??0)&&net.certificate===integer(due.certificate_covered_minor??0));
   const rows=bonusRows.filter(row=>row.receivable_id===due.recordID);
   const originals=new Map(rows.filter(row=>!row.reverses_id).map(row=>[row.id,row]));
   let bonus=0n;
   for(const row of rows)valid(row.sale_item_id===item.recordID&&row.client_id===sale.client_id&&
    row.branch_id===sale.branch_id&&(!row.reverses_id||originals.has(row.reverses_id)));
   for(const original of originals.values()){
    const remaining=positive(original.amount_minor)-rows.filter(row=>row.reverses_id===original.id)
     .reduce((sum,row)=>sum+positive(row.amount_minor),0n);
    valid(remaining>=0n);bonus+=remaining;
    if(remaining>0n)choices.push({kind:'bonus',allocationId:original.id,receivableId:due.recordID,
     saleItemId:item.recordID,availableMinor:remaining.toString(),label:`Бонусы ${choices.length+1}`});
   }
   valid(bonus===integer(due.bonus_covered_minor??0));
   const outstanding=integer(due.amount_minor)-integer(due.cancelled_minor??0)-net.cash-net.certificate-bonus;
   valid(outstanding>=0n&&outstanding===integer(due.outstanding_minor));
  }
 }
 valid(Number.isSafeInteger(sale.revision)&&sale.revision>=0);
 return{saleId:sale.recordID,clientId:sale.client_id,branchId:sale.branch_id,saleRevision:sale.revision,dueRevisions:revisions,choices};
}
