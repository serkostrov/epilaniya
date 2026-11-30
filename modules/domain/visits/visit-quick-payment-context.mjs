import {localDateInZone} from '../access/auth.mjs';
import {integer} from '../math.mjs';
import {visitSaleItemIds} from '../finance/finance.mjs';
import {scopedRows} from './visit-payment-context.mjs';

export async function visitQuickPaymentContext(tx,actor,visit,{readPage,canRead}) {
 const branch=await tx.get('branches',visit.branch_id),day=localDateInZone(branch.timezone,new Date());
 const lines=await scopedRows(tx,actor,'visit_items',{'filter.visit_id':visit.recordID},readPage);
 const ids=await visitSaleItemIds(tx,visit.recordID);
 const obligations=(await tx.list('receivables',{where:{client_id:visit.client_id},limit:100000})).filter(row=>ids.has(row.sale_item_id));
 const unsold=lines.filter(row=>!row.sale_item_id&&!row.client_product_unit_id);
 const hasSale=ids.size>0;
 const priced=hasSale?await Promise.all([...ids].map(id=>tx.get('sale_items',id))):unsold;
 const total=priced.reduce((n,line)=>n+integer(line.final_amount_minor??0),0n);
 const outstanding=obligations.reduce((n,row)=>n+integer(row.outstanding_minor),0n);
 let sellers=[],accounts=[],categories=[];
 if(canRead(actor,'employees')&&canRead(actor,'employee_branches')) {
  const assignments=await scopedRows(tx,actor,'employee_branches',{'filter.branch_id':visit.branch_id,'filter.active':'true'},readPage);
  const eligible=new Set(assignments.filter(row=>row.valid_from<=day&&(!row.valid_to||row.valid_to>=day)).map(row=>row.employee_id));
  sellers=(await scopedRows(tx,actor,'employees',{'filter.status':'active'},readPage)).filter(row=>eligible.has(row.recordID));
  sellers.sort((a,b)=>String(a.full_name).localeCompare(String(b.full_name),'ru')||a.recordID.localeCompare(b.recordID));
 }
 if(canRead(actor,'cash_accounts')) {
  const network=await tx.get('networks',tx.networkId);
  accounts=(await scopedRows(tx,actor,'cash_accounts',{'filter.branch_id':visit.branch_id,'filter.active':'true'},readPage)).filter(row=>row.currency===network.base_currency);
  accounts.sort((a,b)=>Number(b.name==='Основная касса')-Number(a.name==='Основная касса')||String(a.name).localeCompare(String(b.name),'ru')||a.recordID.localeCompare(b.recordID));
 }
 if(canRead(actor,'finance_categories'))categories=await scopedRows(tx,actor,'finance_categories',{'filter.active':'true','filter.kind':'income'},readPage);
 const category=categories.find(row=>row.name==='Оказание услуг')??categories.find(row=>['services','service_income'].includes(row.code))??null;
 const payments=[];
 if(canRead(actor,'money_movements')&&canRead(actor,'payment_allocations')) {
  const movements=await scopedRows(tx,actor,'money_movements',{'filter.client_id':visit.client_id,'filter.state':'posted'},readPage);
  const allocations=await tx.list('payment_allocations',{limit:100000});
  const reversalIds=new Set(movements.map(row=>row.reverses_id).filter(Boolean));
  for(const movement of movements) {
   if(movement.kind!=='receipt'||movement.affects_client_balance===false||reversalIds.has(movement.recordID))continue;
   const legs=allocations.filter(row=>row.money_movement_id===movement.recordID);
   if(movement.visit_id!==visit.recordID&&!legs.some(row=>obligations.some(due=>due.recordID===row.receivable_id)))continue;
   const account=accounts.find(row=>row.recordID===movement.cash_account_id);
   const directVisitLegs=legs.length>0&&legs.every(row=>!row.reverses_id&&integer(row.amount_minor)>0n&&obligations.some(due=>due.recordID===row.receivable_id&&due.client_id===visit.client_id&&due.origin_branch_id===visit.branch_id));
   const fullyAllocated=directVisitLegs&&legs.reduce((sum,row)=>sum+integer(row.amount_minor),0n)===integer(movement.amount_minor);
   const canReverse=movement.client_id===visit.client_id&&movement.visit_id===visit.recordID&&movement.cash_branch_id===visit.branch_id&&!!account&&['cash','acquiring'].includes(account.kind)&&!movement.provider_connection_id&&!movement.provider_payment_id&&!movement.payment_intent_id&&fullyAllocated;
   payments.push({movementId:movement.recordID,revision:movement.revision,amountMinor:String(movement.amount_minor),accountId:movement.cash_account_id,accountKind:['cash','acquiring','bank'].includes(account?.kind)?account.kind:'unknown',canReverse,...(!canReverse?{unavailableReason:'Связанный платёж требует отдельной корректировки'}:{})});
  }
 }
 return{totalMinor:total.toString(),outstandingMinor:outstanding.toString(),hasSale,mixedSale:hasSale&&unsold.length>0,eligibleSellers:sellers,quickAccounts:{cash:accounts.find(row=>row.kind==='cash')??null,card:accounts.find(row=>row.kind==='acquiring')??null},category,payments};
}
