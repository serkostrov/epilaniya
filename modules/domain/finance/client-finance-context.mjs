import {requireThat} from '../errors.mjs';
import {requireBranch,requireRecord} from '../access/auth.mjs';
import {readRecord,readRecords} from '../read-query.mjs';
import {selectPolicy} from '../operations/policies.mjs';
import {integer,sumMoney} from '../math.mjs';
import {readClientCreditAmount} from './client-credit.mjs';
import {scopedRows} from '../visits/visit-payment-context.mjs';

export function parseClientFinanceQuery(params){
 const keys=[...params.keys()];
 requireThat(keys.length===2&&new Set(keys).size===2&&keys.includes('networkId')&&keys.includes('branchId')&&/^[1-9]\d{0,18}$/.test(params.get('branchId')??''),'INVALID_QUERY','Передайте networkId и branchId',422);
}

export async function readClientFinanceContext(tx,actor,clientId,branchId,{read=readRecord,readPage=readRecords,policy=selectPolicy}={}){
 requireThat((actor.allowedActions??[]).includes('WF-09'),'ROLE_FORBIDDEN','Нет доступа к счёту клиента',403);
 requireBranch(actor,branchId);
 const [client,branch]=await Promise.all([read(tx,actor,'clients',clientId),read(tx,actor,'branches',branchId)]);
 requireRecord(actor,client);requireRecord(actor,branch);
 const selected=await policy(tx,'sales_policies',{branchId});
 const [eligibleCreditMinor,sales,debts]=await Promise.all([
  readClientCreditAmount(tx,clientId,branchId,selected.repayment_branch_mode),
  scopedRows(tx,actor,'sales',{'filter.client_id':clientId,'filter.branch_id':branchId,'filter.state':'posted'},readPage),
  scopedRows(tx,actor,'receivables',{'filter.client_id':clientId,'filter.origin_branch_id':branchId},readPage),
 ]);
 const itemSales=new Map();
 for(const sale of sales){
  requireThat(sale.client_id===clientId&&sale.branch_id===branchId,'READ_SCOPE_MISMATCH','Продажа не относится к выбранному счёту',409);requireRecord(actor,sale);
  for(const item of await scopedRows(tx,actor,'sale_items',{'filter.sale_id':sale.recordID},readPage)){
   requireThat(item.sale_id===sale.recordID&&!itemSales.has(item.recordID),'READ_SCOPE_MISMATCH','Связь продажи изменилась',409);itemSales.set(item.recordID,sale.recordID);
  }
 }
 const receivables=debts.filter(row=>integer(row.outstanding_minor)>0n).map(row=>{
  requireRecord(actor,row);requireThat(row.client_id===clientId&&row.origin_branch_id===branchId,'READ_SCOPE_MISMATCH','Долг не относится к выбранному счёту',409);
  const saleId=itemSales.get(row.sale_item_id);requireThat(saleId,'FINANCE_RECONCILIATION_REQUIRED','Не найдена продажа для долга клиента',409);
  return{...row,sale_id:saleId};
 });
 return{actorId:actor.id,networkId:actor.networkId,clientId,branchId,eligibleCreditMinor,outstandingMinor:sumMoney(receivables,'outstanding_minor').toString(),receivables,sales};
}
