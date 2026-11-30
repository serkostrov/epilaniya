import {requireThat} from '../errors.mjs';
import {requireBranch,requireRecord} from '../access/auth.mjs';
import {integer,positive} from '../math.mjs';
import {lockVisitClient} from './visit-client-lock.mjs';
import {certificateReceivableState} from '../finance/certificate-settlement.mjs';

const present=value=>value!==undefined&&value!==null&&value!=='';
const fail=(ok,code='PAYMENT_REVERSAL_INVALID',message='Исходная оплата требует сверки',status=409)=>requireThat(ok,code,message,status);
const revision=value=>Number.isSafeInteger(value)&&value>0;
const validId=value=>typeof value==='string'&&/^[1-9]\d{0,18}$/.test(value)&&BigInt(value)<=9223372036854775807n;
const complete=async(tx,module,where)=>{
 const rows=await tx.list(module,{where,limit:5001});
 fail(rows.length<=5000,'FINANCE_HISTORY_TOO_LARGE','Финансовую историю клиента нужно уточнить');
 const ids=new Set();for(const row of rows){fail(validId(row.recordID)&&!ids.has(row.recordID));ids.add(row.recordID);}
 return rows;
};

/** Reopen the exact visit debt by reversing a whole local receipt, never its sale. */
export async function reverseVisitPayment(tx,actor,r,{guardPostingDate,accountBalance,refreshMetrics,refreshVisitPaymentState,visitSaleItemIds}){
 fail(Object.keys(r).every(key=>['networkId','mode','clientId','visitId','moneyMovementId','expectedRevision','expectedMovementRevision','reason'].includes(key)), 'PAYMENT_REVERSAL_REQUEST_INVALID','Отмена принимает только исходную оплату и её версии',422);
 fail(r.mode==='payment_reversal'&&r.networkId===actor.networkId&&r.networkId===tx.networkId&&validId(r.clientId)&&validId(r.visitId)&&validId(r.moneyMovementId)&&revision(r.expectedRevision)&&revision(r.expectedMovementRevision)&&typeof r.reason==='string'&&r.reason.trim().length>0,'PAYMENT_REVERSAL_REQUEST_INVALID','Укажите исходный визит, оплату, версии и причину отмены',422);
 const visit=await lockVisitClient(tx,actor,r.visitId,{clientId:r.clientId});
 fail(visit.revision===r.expectedRevision,'REVISION_CONFLICT','Визит изменён; обновите данные');
 requireBranch(actor,visit.branch_id);
 const client=await tx.get('clients',visit.client_id);requireRecord(actor,client);
 const original=await tx.get('money_movements',r.moneyMovementId,{lock:true});requireRecord(actor,original);
 fail(original.revision===r.expectedMovementRevision,'REVISION_CONFLICT','Оплата изменена; обновите данные');
 fail(original.state==='posted'&&original.kind==='receipt'&&!present(original.reverses_id)&&original.affects_client_balance!==false&&original.client_id===visit.client_id&&original.visit_id===visit.recordID&&original.cash_branch_id===visit.branch_id,'PAYMENT_REVERSAL_SCOPE_MISMATCH','Оплата не относится к этому визиту');
 fail(!['provider_connection_id','provider_payment_id','payment_intent_id'].some(key=>present(original[key])),'EXTERNAL_PAYMENT_REVERSAL_FORBIDDEN','Отмена платежа провайдера требует отдельного подтверждения');
 const amount=positive(original.amount_minor),at=new Date().toISOString();
 fail(Number.isFinite(Date.parse(original.occurred_at))&&Date.parse(original.occurred_at)<=Date.parse(at));
 await guardPostingDate(tx,at);
 const account=await tx.get('cash_accounts',original.cash_account_id,{lock:true});requireRecord(actor,account);
 const category=await tx.get('finance_categories',original.category_id);requireRecord(actor,category);
 const network=await tx.get('networks',tx.networkId);
 fail(account.active===true&&['cash','acquiring'].includes(account.kind)&&account.branch_id===visit.branch_id&&account.currency===network.base_currency,'PAYMENT_REVERSAL_ACCOUNT_INVALID','Исходная касса недоступна для отмены');
 fail(category.kind==='income'&&category.active===true,'PAYMENT_REVERSAL_CATEGORY_INVALID','Исходная статья оплаты недоступна');
 const priorMovements=await complete(tx,'money_movements',{reverses_id:original.recordID});
 fail(priorMovements.length===0,'PAYMENT_ALREADY_REVERSED','Оплата уже отменена или требует сверки');
 const allocations=await complete(tx,'payment_allocations',{money_movement_id:original.recordID});
 fail(allocations.length>0&&allocations.every(row=>row.network_id===tx.networkId&&row.money_movement_id===original.recordID&&!present(row.reverses_id)),'PAYMENT_ALLOCATION_HISTORY_INVALID','Исходные зачёты оплаты уже изменены');
 fail(allocations.reduce((sum,row)=>sum+positive(row.amount_minor),0n)===amount,'PAYMENT_ALLOCATION_TOTAL_MISMATCH','Исходная оплата распределена не полностью');
 const closure=await visitSaleItemIds(tx,visit.recordID);
 fail(closure instanceof Set&&closure.size>0,'PAYMENT_REVERSAL_SCOPE_MISMATCH','Не найдены продажи текущего визита');
 const targets=new Map();
 for(const allocation of allocations){
  fail((await complete(tx,'payment_allocations',{reverses_id:allocation.recordID})).length===0,'PAYMENT_ALLOCATION_ALREADY_REVERSED','Зачёт оплаты уже отменён или требует сверки');
  let target=targets.get(allocation.receivable_id);
  if(!target){
   const due=await tx.get('receivables',allocation.receivable_id,{lock:true});requireRecord(actor,due);
   fail(due.client_id===visit.client_id&&due.origin_branch_id===visit.branch_id&&closure.has(due.sale_item_id),'PAYMENT_REVERSAL_SCOPE_MISMATCH','Зачёт относится к другому визиту');
   const item=await tx.get('sale_items',due.sale_item_id);requireRecord(actor,item);
   const sale=await tx.get('sales',item.sale_id);requireRecord(actor,sale);
   fail(sale.state==='posted'&&sale.client_id===visit.client_id&&sale.branch_id===visit.branch_id&&(!present(sale.visit_id)||sale.visit_id===visit.recordID)&&(!present(original.sale_id)||original.sale_id===sale.recordID),'PAYMENT_REVERSAL_SCOPE_MISMATCH','Продажа не относится к текущему визиту');
   const state=certificateReceivableState(due);
   fail(state.outstanding_minor===String(due.outstanding_minor)&&state.state===due.state,'PAYMENT_RECEIVABLE_HISTORY_INVALID','Остаток обязательства требует сверки');
   const history=await complete(tx,'payment_allocations',{receivable_id:due.recordID}),byId=new Map(history.map(row=>[row.recordID,row]));let net=0n;
   for(const row of history){
    fail(row.network_id===tx.networkId&&row.receivable_id===due.recordID,'PAYMENT_ALLOCATION_HISTORY_INVALID');
    const value=positive(row.amount_minor);
    if(present(row.reverses_id)){
     const source=byId.get(row.reverses_id);
     fail(source&&!present(source.reverses_id)&&source.money_movement_id===row.money_movement_id,'PAYMENT_ALLOCATION_HISTORY_INVALID');
     // Several bounded original-sale refunds may legitimately reverse one allocation.
     const total=history.filter(entry=>entry.reverses_id===source.recordID).reduce((sum,entry)=>sum+positive(entry.amount_minor),0n);
     fail(total<=positive(source.amount_minor),'PAYMENT_ALLOCATION_HISTORY_INVALID');
     net-=value;
    }else net+=value;
   }
   fail(net===integer(due.allocated_minor??0),'PAYMENT_RECEIVABLE_HISTORY_INVALID','Зачёты не равны остатку обязательства');
   target={due,amount:0n};targets.set(due.recordID,target);
  }
  target.amount+=positive(allocation.amount_minor);
 }
 for(const {due,amount:part}of targets.values())fail(integer(due.allocated_minor??0)>=part,'PAYMENT_REVERSAL_EXCESS','Отмена превышает зачтённую оплату');
 await tx.lock(`cash:${account.recordID}`);
 fail(await accountBalance(tx,account)>=amount,'INSUFFICIENT_CASH','В исходной кассе недостаточно средств');
 const movement=await tx.create('money_movements',{kind:'refund',cash_account_id:original.cash_account_id,cash_branch_id:original.cash_branch_id,client_id:original.client_id,sale_id:original.sale_id,visit_id:original.visit_id,category_id:original.category_id,amount_minor:amount.toString(),occurred_at:at,posted_at:at,state:'posted',reverses_id:original.recordID,operation_id:tx.operationId});
 const reversals=[];
 for(const allocation of allocations)reversals.push(await tx.create('payment_allocations',{money_movement_id:original.recordID,receivable_id:allocation.receivable_id,amount_minor:allocation.amount_minor,allocated_at:at,reverses_id:allocation.recordID,operation_id:tx.operationId}));
 const receivables=[];
 for(const {due,amount:part}of targets.values())receivables.push(await tx.update('receivables',due.recordID,certificateReceivableState(due,{allocated:integer(due.allocated_minor??0)-part}),{expectedRevision:due.revision,audit:true}));
 await tx.audit('money_movements',movement.recordID,'payment_reversal',null,{originalMovementId:original.recordID,visitId:visit.recordID,amountMinor:amount.toString(),allocationIds:reversals.map(row=>row.recordID)},r.reason.trim());
 await refreshMetrics(tx,actor,{clientId:visit.client_id});
 const updatedVisit=await refreshVisitPaymentState(tx,visit.recordID);
 return{movement,originalMovementId:original.recordID,allocations:reversals,receivables,visit:updatedVisit};
}
