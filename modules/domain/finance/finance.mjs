import {isPackageSourceProtectedMovement} from './package-source-refresh-v2.mjs';
import {reverseVisitPayment} from '../visits/visit-payment-reversal.mjs';
import {certificateReceivableState,settleCertificate,restoreCertificateAllocation} from './certificate-settlement.mjs';
import {issuePrivateCertificate} from './certificate-private-receiver.mjs';
import {lockVisitClient} from '../visits/visit-client-lock.mjs';
import {sourceOpeningServiceAllowed,verifySourceOpeningProduct} from '../imports/source-opening-product.mjs';
import {requireThat} from '../errors.mjs';
import {localDateInZone,requireBranch,requireRecord} from '../access/auth.mjs';
import {requireOperationPermission} from '../access/operation-permissions.mjs';
import {selectPolicy} from '../operations/policies.mjs';
import {integer,positive,quantity,nonnegativeQuantity,quantityString,linePrice,allocate,sumMoney,roundDivide} from '../math.mjs';
import {timestamp,balances,refreshMetrics} from '../crm/clients.mjs';
import {payoutPayroll} from '../payroll/payroll-payout.mjs';
import {cashBalance} from './cash-balance.mjs';
import {affectsClientBalance,requireClientBalanceAllocation} from './client-balance.mjs';
import {visitLinePrice} from '../visits/visit-price.mjs';
import {guardPostingDate} from './financial-posting-date.mjs';
import {readBonusAllocations,refreshVisitBonusAccrual,restoreBonusAllocations,settleVisitBonus,validateVisitBonus} from '../visits/visit-bonuses.mjs';
export {guardPostingDate};
export async function guardNewSale(tx,{clientId,branchId,policyId}){
 await tx.lock(`client:${tx.networkId}:${clientId}`);const client=await tx.get('clients',clientId);requireThat(client.active&&!client.merged_into_id,'CLIENT_INACTIVE','Клиент неактивен');
 const policy=await selectPolicy(tx,'sales_policies',{id:policyId,branchId});const b=await balances(tx,clientId);
 if(policy.block_new_sale_on_network_debt)requireThat((policy.debt_basis==='overdue_only'?b.overdue:b.outstanding)<=integer(policy.debt_threshold_minor),'NETWORK_DEBT','Новая продажа запрещена из-за долга по сети',409,{basis:policy.debt_basis,outstandingMinor:b.outstanding.toString(),overdueMinor:b.overdue.toString()});
 return policy;
}
export const accountBalance=cashBalance;
export async function resolveSaleSource(tx,{sourceId,lead,client}){
 const knownSourceId=sourceId??lead?.source_id??client.first_source_id;
 const unknownSources=knownSourceId?[]:await tx.list('channels',{where:{is_unknown:'true',active:'true'}});
 requireThat(knownSourceId||unknownSources.length===1,'UNKNOWN_SOURCE_NOT_CONFIGURED','Не настроен источник для продажи без указанного канала',409);
 const source=knownSourceId?await tx.get('channels',knownSourceId):unknownSources[0];
 requireThat(source.active,'SOURCE_INACTIVE','Источник продажи отключён');
 return source;
}
async function category(tx,id,kind){const record=await tx.get('finance_categories',id);requireThat(record.active&&record.kind===kind,'INVALID_FINANCE_CATEGORY','Статья не подходит для операции');return record;}
async function cashAccount(tx,actor,id){const account=await tx.get('cash_accounts',id,{lock:'share'});requireThat(account.active,'ACCOUNT_DISABLED','Касса отключена');requireBranch(actor,account.branch_id);const network=await tx.get('networks',tx.networkId);requireThat(account.currency===network.base_currency,'CURRENCY_MISMATCH','Валюта кассы отличается от валюты сети');return account;}
async function receivableState(tx,r,options={}){return tx.update('receivables',r.recordID,certificateReceivableState(r,options));}
export async function allocateExistingCredit(tx,clientId,obligations,policy,{amountMinor}={}){
 let budget=amountMinor===undefined?null:positive(amountMinor);
 const movements=await tx.list('money_movements',{where:{client_id:clientId,state:'posted'},limit:100000});
 const receipts=movements.filter(m=>m.kind==='receipt'&&affectsClientBalance(m)).sort((a,b)=>a.occurred_at.localeCompare(b.occurred_at)||a.recordID.localeCompare(b.recordID));
 const allocations=await tx.list('payment_allocations',{limit:100000}),movementById=new Map(movements.map(m=>[m.recordID,m]));
 for(const allocation of allocations){const movement=movementById.get(allocation.money_movement_id);if(movement)requireClientBalanceAllocation(movement);}
 const refundOperations=new Set(movements.filter(m=>m.kind==='refund'&&affectsClientBalance(m)).map(m=>m.operation_id));
 const created=[];const targets=[...obligations].sort((a,b)=>{for(const key of [...policy.allocation_order_json,'recordID']){const d=String(a[key]).localeCompare(String(b[key]),'en',{numeric:true});if(d)return d;}return 0;});
 for(const receipt of receipts){const entries=allocations.filter(a=>a.money_movement_id===receipt.recordID);const net=entries.reduce((s,a)=>s+(a.reverses_id?-1n:1n)*integer(a.amount_minor),0n);const returned=entries.filter(a=>a.reverses_id&&refundOperations.has(a.operation_id)).reduce((s,a)=>s+integer(a.amount_minor),0n);let available=integer(receipt.amount_minor)-net-returned;requireThat(available>=0n,'CREDIT_RECONCILIATION_REQUIRED','Свободный аванс не сошёлся с исходным платежом');
  for(let i=0;i<targets.length&&available>0n&&(budget===null||budget>0n);i++){const target=targets[i];if(policy.repayment_branch_mode==='origin_branch'&&receipt.cash_branch_id!==target.origin_branch_id)continue;const outstanding=integer(target.outstanding_minor);if(!outstanding)continue;let amount=outstanding<available?outstanding:available;if(budget!==null&&amount>budget)amount=budget;created.push(await tx.create('payment_allocations',{money_movement_id:receipt.recordID,receivable_id:target.recordID,amount_minor:amount.toString(),allocated_at:timestamp(),operation_id:tx.operationId}));targets[i]=await receivableState(tx,target,{allocated:integer(target.allocated_minor??0)+amount});available-=amount;if(budget!==null)budget-=amount;
  }
 }
 requireThat(budget===null||budget===0n,'INSUFFICIENT_CLIENT_CREDIT','Недостаточно доступного аванса для оплаты',409);
 return{allocations:created,receivables:targets};
}
export async function visitSaleItemIds(tx,visitId){
 const sales=await tx.list('sales',{where:{visit_id:visitId},limit:100000});
 const ids=new Set((await tx.list('visit_items',{where:{visit_id:visitId},limit:100000})).map(item=>item.sale_item_id).filter(Boolean));
 for(const sale of sales)for(const item of await tx.list('sale_items',{where:{sale_id:sale.recordID},limit:100000}))ids.add(item.recordID);
 return ids;
}
const unpostedVisitLine=line=>(line.service_id||line.retail_item_id)&&!line.sale_item_id&&!line.client_product_unit_id;
async function requireVisitFullySettled(tx,r){
 const ids=await visitSaleItemIds(tx,r.visitId);
 const obligations=(await tx.list('receivables',{where:{client_id:r.clientId},limit:100000})).filter(row=>ids.has(row.sale_item_id));
 const lines=await tx.list('visit_items',{where:{visit_id:r.visitId},limit:100000});
 requireThat(!lines.some(unpostedVisitLine)&&obligations.every(row=>integer(row.outstanding_minor)===0n),'VISIT_SETTLEMENT_CHANGED','Сумма к оплате изменилась; обновите визит',409);
}
export async function refreshVisitPaymentState(tx,visitId){
 const visit=await tx.get('visits',visitId,{lock:true}),ids=await visitSaleItemIds(tx,visitId);
 const obligations=(await tx.list('receivables',{where:{client_id:visit.client_id},limit:100000})).filter(row=>ids.has(row.sale_item_id));
 const lines=await tx.list('visit_items',{where:{visit_id:visitId},limit:100000});
 const unposted=lines.some(unpostedVisitLine);
 const paid=obligations.some(row=>integer(row.allocated_minor??0)+integer(row.certificate_covered_minor??0)+integer(row.bonus_covered_minor??0)>0n);
 const settled=obligations.length>0&&!unposted&&obligations.every(row=>integer(row.outstanding_minor)===0n);
 const state=settled?'paid':paid?'partial':'unpaid';
 return tx.update('visits',visitId,{payment_state:state},{expectedRevision:visit.revision,audit:true});
}
export async function postSale(tx,actor,r){
 if(r.bonus!==undefined){
  validateVisitBonus(r.bonus);
  requireThat(!r.visitId||Number.isSafeInteger(r.expectedRevision)&&r.expectedRevision>0,
   'VISIT_BONUS_CONTEXT_REQUIRED','Обновите данные визита перед оплатой бонусами');
 }
 if(r.requireFullSettlement!==undefined)requireThat(r.requireFullSettlement===true&&r.visitId,'VISIT_REQUIRED','Быстрая оплата должна относиться к визиту',422);
 if(r.visitId){const visit=await lockVisitClient(tx,actor,r.visitId,{clientId:r.clientId,mismatchCode:'VISIT_SALE_MISMATCH'});if(r.expectedRevision!==undefined)requireThat(Number(r.expectedRevision)===visit.revision,'REVISION_CONFLICT','Визит изменён; обновите данные',409);}
 const soldAt=r.soldAt??timestamp();
 requireBranch(actor,r.branchId);await guardPostingDate(tx,soldAt,r.branchId);
 const policy=await guardNewSale(tx,{clientId:r.clientId,branchId:r.branchId,policyId:r.salesPolicyId});const accounting=await selectPolicy(tx,'accounting_policies',{id:r.accountingPolicyId,branchId:r.branchId});
 const seller=await tx.get('employees',r.sellerId);requireThat(seller.status==='active','SELLER_INACTIVE','Продавец не работает');
 const branch=await tx.get('branches',r.branchId);
 const soldDay=localDateInZone(branch.timezone,new Date(soldAt));
 const assignments=await tx.list('employee_branches',{where:{employee_id:seller.recordID,branch_id:r.branchId,active:'true'}});requireThat(assignments.some(x=>x.valid_from<=soldDay&&(!x.valid_to||x.valid_to>=soldDay)),'SELLER_BRANCH_FORBIDDEN','Продавец не назначен в филиал');
 if(r.visitId){const visit=await tx.get('visits',r.visitId);requireThat(visit.client_id===r.clientId&&visit.branch_id===r.branchId,'VISIT_SALE_MISMATCH','Визит относится к другому клиенту или филиалу');}
 const lead=r.leadId?await tx.get('leads',r.leadId):null;
 if(lead)requireThat(lead.client_id===r.clientId,'LEAD_CLIENT_MISMATCH','Заявка относится к другому клиенту');
 requireThat(Array.isArray(r.items)&&r.items.length&&r.items.length<=100,'ITEMS_REQUIRED','Добавьте позиции продажи');const client=await tx.get('clients',r.clientId);
 const source=await resolveSaleSource(tx,{sourceId:r.sourceId,lead,client});
 const prepared=[];
 for(const [i,line]of r.items.entries()){
   let product,service,retail,base,title,snapshot,kind=line.kind;
   if(kind==='service'){service=await tx.get('services',line.serviceId);const offers=await tx.list('service_offers',{where:{service_id:service.recordID,branch_id:r.branchId,active:'true'}});requireThat(service.active&&offers.length===1,'SERVICE_NOT_OFFERED','Услуга недоступна в филиале');base=offers[0].price_minor??service.base_price_minor;title=service.name;snapshot={service,offer:offers[0]};}
   else if(kind==='retail'){retail=await tx.get('retail_items',line.retailItemId);requireThat(retail.active&&(!retail.branch_ids?.length||retail.branch_ids.includes(r.branchId)),'ITEM_UNAVAILABLE','Товар недоступен в филиале');base=retail.price_minor;title=retail.name;snapshot={retail};}
   else{requireThat(['package','certificate'].includes(kind),'INVALID_ITEM_KIND','Неизвестный тип позиции');product=await tx.get('product_templates',line.productTemplateId);requireThat(product.active&&product.kind===kind&&(!product.branch_ids?.length||product.branch_ids.includes(r.branchId)),'PRODUCT_UNAVAILABLE','Продукт недоступен');requireThat(quantity(line.quantity??'1')===10000n,'PRODUCT_QUANTITY_ONE','Один абонемент или сертификат задаётся отдельной позицией');const units=await tx.list('product_template_items',{where:{template_id:product.recordID}});if(kind==='package')requireThat(units.length>0,'PRODUCT_EMPTY','Абонемент не содержит процедур');base=product.price_minor;title=product.name;snapshot={template:product,items:units};}
   const linked=line.visitItemId?await tx.get('visit_items',line.visitItemId,{lock:true}):null;
   if(linked){requireThat(r.visitId&&linked.visit_id===r.visitId&&!linked.sale_item_id&&!linked.client_product_unit_id&&(line.kind==='service'&&linked.service_id===line.serviceId||line.kind==='retail'&&linked.retail_item_id===line.retailItemId)&&quantity(linked.quantity??'1')===quantity(line.quantity??'1'),'VISIT_SALE_MISMATCH','Позиция продажи не соответствует неоплаченной услуге визита');if(line.unitPriceMinor===undefined)base=linked.base_unit_price_minor;}
   const qty=String(line.quantity??'1'),discount=String(line.discountBps??linked?.discount_bps??client.personal_discount_bps??0);if(line.unitPriceMinor!==undefined){requireOperationPermission(actor,'manual_price');requireThat(r.reason,'REASON_REQUIRED','Укажите причину изменения цены');base=String(line.unitPriceMinor);}
   const price=visitLinePrice(linked,line,base,qty,discount);if(price.snapshotPreserved)snapshot={...snapshot,visitPricingSnapshot:{visitItemId:linked.recordID,finalAmountMinor:price.final.toString(),discountBpsExact:linePrice(base,qty,price.discountBps).final===price.final}};prepared.push({line,product,snapshot,data:{line_number:String(i+1),kind,service_id:service?.recordID,product_template_id:product?.recordID,retail_item_id:retail?.recordID,title_snapshot:title,quantity:qty,base_unit_price_minor:base,discount_bps:price.discountBps,discount_minor:price.discount.toString(),final_amount_minor:price.final.toString(),configuration_snapshot_json:snapshot}});
 }
 const total=prepared.reduce((a,p)=>a+integer(p.data.final_amount_minor),0n);requireThat(total>0n,'SALE_AMOUNT_REQUIRED','Сумма продажи должна быть положительной');
 const schedule=r.installments??[{dueAt:soldAt,amountMinor:total.toString()}];requireThat(schedule.length>0&&schedule.length<=120&&schedule.every(x=>!Number.isNaN(Date.parse(x.dueAt))&&positive(x.amountMinor)>0n),'INVALID_INSTALLMENTS','Неверный график рассрочки');requireThat(schedule.reduce((a,x)=>a+integer(x.amountMinor),0n)===total,'INSTALLMENT_TOTAL_MISMATCH','Сумма графика не равна продаже');
 if(schedule.length>1){const rules=policy.installment_rules_json;requireThat(rules?.enabled===true,'INSTALLMENTS_DISABLED','Рассрочка не разрешена правилами');requireThat(schedule.length<=Number(rules.maxInstallments),'TOO_MANY_INSTALLMENTS','Превышено число платежей');requireThat(prepared.every(p=>!p.product||p.product.installments_allowed),'PRODUCT_INSTALLMENT_FORBIDDEN','Продукт не продаётся в рассрочку');if(rules.minimumInitialBps!==undefined)requireThat(integer(schedule[0].amountMinor)*10000n>=total*integer(rules.minimumInitialBps),'INITIAL_PAYMENT_TOO_SMALL','Недостаточный первый взнос');}
 const sale=await tx.create('sales',{number:r.number??`E-${tx.operationId}`,client_id:r.clientId,branch_id:r.branchId,visit_id:r.visitId,lead_id:r.leadId,seller_id:seller.recordID,source_id:source.recordID,state:'posted',sold_at:soldAt,total_minor:total.toString(),sales_policy_id:policy.recordID,accounting_policy_id:accounting.recordID,operation_id:tx.operationId,note:r.note});
 const plan=schedule.length>1?await tx.create('installment_plans',{sale_id:sale.recordID,client_id:r.clientId,start_on:soldAt.slice(0,10),total_minor:total.toString(),terms_snapshot_json:{policyId:policy.recordID,rules:policy.installment_rules_json,schedule},schedule_version:'1',state:'posted',operation_id:tx.operationId}):null;
 const items=[],receivables=[],products=[];const installmentRemainders=schedule.map(x=>integer(x.amountMinor));
 for(const [i,p]of prepared.entries()){
  const item=await tx.create('sale_items',{...p.data,sale_id:sale.recordID});items.push(item);
  let rowAmounts;if(i===prepared.length-1)rowAmounts=[...installmentRemainders];else rowAmounts=allocate(integer(item.final_amount_minor),installmentRemainders);
  for(const [j,amount]of rowAmounts.entries()){installmentRemainders[j]-=amount;if(amount===0n)continue;receivables.push(await tx.create('receivables',{client_id:r.clientId,sale_item_id:item.recordID,origin_branch_id:r.branchId,installment_plan_id:plan?.recordID,sequence:String(j+1),due_at:new Date(schedule[j].dueAt).toISOString(),amount_minor:amount.toString(),cancelled_minor:'0',allocated_minor:'0',certificate_covered_minor:'0',outstanding_minor:amount.toString(),state:'open',operation_id:tx.operationId}));}
  if(p.line.visitItemId){const visitItem=await tx.get('visit_items',p.line.visitItemId,{lock:true}),visit=await tx.get('visits',visitItem.visit_id);requireThat(!visitItem.sale_item_id&&visit.client_id===r.clientId&&visit.branch_id===r.branchId&&(item.kind==='service'&&visitItem.service_id===item.service_id||item.kind==='retail'&&visitItem.retail_item_id===item.retail_item_id),'VISIT_SALE_MISMATCH','Позиция визита не соответствует продаже');await tx.update('visit_items',visitItem.recordID,{sale_item_id:item.recordID});}
  if(p.product){const product=await tx.create('client_products',{client_id:r.clientId,sale_item_id:item.recordID,template_id:p.product.recordID,kind:p.product.kind,name_snapshot:p.product.name,code:p.product.kind==='certificate'?null:p.line.productCode??`P-${item.recordID}`,issued_at:soldAt,expires_at:p.product.validity_days?new Date(Date.parse(soldAt)+Number(p.product.validity_days)*86400000).toISOString():null,allowed_branch_ids:p.product.branch_ids??[],configuration_snapshot_json:p.snapshot,state:'active',operation_id:tx.operationId});products.push(product);
   if(p.product.kind==='certificate'){requireThat(p.product.certificate_rules_json,'CERTIFICATE_RULES_UNVERIFIED','Правила сертификата не подтверждены',409);const safe=await issuePrivateCertificate(tx,{...product,considerationMinor:item.final_amount_minor,sellerId:seller.recordID},p.product,tx.operationId,tx.certificateRuntime);await tx.update('client_products',product.recordID,{configuration_snapshot_json:{certificate:safe}});const amount=positive(safe.rules.nominalMinor);const unit=await tx.create('client_product_units',{client_product_id:product.recordID,unit_kind:'money',issued_minor:amount.toString(),remaining_minor:amount.toString(),allocated_revenue_minor:item.final_amount_minor});await tx.create('product_movements',{unit_id:unit.recordID,kind:'issue',amount_minor:amount.toString(),occurred_at:soldAt,operation_id:tx.operationId});}
   else{const weights=[];for(const u of p.snapshot.items){if(accounting.package_allocation==='fixed_weights')weights.push(integer(u.allocation_weight??0));else{const svc=await tx.get('services',u.service_id);weights.push(linePrice(svc.base_price_minor,u.quantity).gross);}}const parts=allocate(integer(item.final_amount_minor),weights);for(const[j,u]of p.snapshot.items.entries()){const unit=await tx.create('client_product_units',{client_product_id:product.recordID,unit_kind:'procedure',service_id:u.service_id,issued_quantity:u.quantity,remaining_quantity:u.quantity,allocated_revenue_minor:parts[j].toString()});await tx.create('product_movements',{unit_id:unit.recordID,kind:'issue',quantity:u.quantity,occurred_at:soldAt,operation_id:tx.operationId});}}
  }
 }
 let certificate;
 if(r.certificateIntentId){const mapped=[];for(const a of tx.certificateIntent.allocations){const item=items[a.lineNumber-1],matches=item&&receivables.filter(d=>d.sale_item_id===item.recordID&&d.sequence===String(a.sequence));requireThat(matches?.length===1,'CERTIFICATE_SELECTOR_INVALID','Позиция покрытия не найдена',409);const due=matches[0];requireThat(due.network_id===tx.networkId&&due.client_id===r.clientId&&due.origin_branch_id===r.branchId&&integer(a.amountMinor)<=integer(due.outstanding_minor),'CERTIFICATE_SELECTOR_INVALID','Позиция покрытия недоступна',409);mapped.push({receivableId:due.recordID,amountMinor:a.amountMinor,expectedRevision:due.revision});}tx.certificateIntent={...tx.certificateIntent,allocations:mapped};certificate=await settleCertificate(tx,actor,{...r,saleId:sale.recordID,occurredAt:soldAt},{guardPostingDate});}
 const bonus=r.bonus?await settleVisitBonus(tx,actor,r.visitId?await tx.get('visits',r.visitId):{network_id:tx.networkId,client_id:r.clientId,branch_id:r.branchId},r.bonus,
  {saleId:sale.recordID,guardPostingDate}):null;
 const currentForCredit=[];for(const d of receivables)currentForCredit.push(await tx.get('receivables',d.recordID));
 const credit=await allocateExistingCredit(tx,r.clientId,currentForCredit,policy);
 if(r.visitId&&r.payment){const current=[];for(const record of receivables)current.push(await tx.get('receivables',record.recordID));const outstanding=current.reduce((sum,row)=>sum+integer(row.outstanding_minor),0n);requireThat(integer(r.payment.amountMinor)<=outstanding,'VISIT_PAYMENT_EXCESS','Оплата превышает остаток визита с учётом аванса',409,{outstandingMinor:outstanding.toString()});}
 const payment=r.payment?await postPayment(tx,actor,{...r.payment,clientId:r.clientId,saleId:sale.recordID,visitId:r.visitId??r.payment.visitId,...(r.requireFullSettlement?{requireFullSettlement:true}:{})}):null;await refreshMetrics(tx,actor,{clientId:r.clientId});const currentReceivables=[];for(const record of receivables)currentReceivables.push(await tx.get('receivables',record.recordID));if(r.requireFullSettlement)await requireVisitFullySettled(tx,r);if(r.visitId&&!payment)await refreshVisitPaymentState(tx,r.visitId);return{sale,items,receivables:currentReceivables,products,payment,certificate,...(bonus?{bonus}:{}),existingCreditAllocations:credit.allocations};
}
// A deposit payment reuses existing posted receipts. It must never create a
// cash movement or reinterpret an imported source account as available money.
export async function applyExistingCredit(tx,actor,r){
 requireThat(r.branchId&&r.saleId&&Number.isSafeInteger(r.expectedSaleRevision)&&r.expectedSaleRevision>0,'CREDIT_TARGET_REQUIRED','Выберите продажу и обновите её данные',422);
 requireThat(!['cashAccountId','categoryId','allocations','certificateIntentId','certificateTarget','connectionId','providerPaymentId','paymentIntentId','occurredAt'].some(key=>r[key]!==undefined),'CREDIT_REQUEST_INVALID','Зачёт аванса не создаёт новый платёж',422);
 requireBranch(actor,r.branchId);await guardPostingDate(tx,timestamp(),r.branchId);
 if(r.visitId){const visit=await lockVisitClient(tx,actor,r.visitId,{clientId:r.clientId,mismatchCode:'VISIT_PAYMENT_MISMATCH'});if(r.expectedRevision!==undefined)requireThat(Number.isSafeInteger(r.expectedRevision)&&r.expectedRevision===visit.revision,'REVISION_CONFLICT','Визит изменён; обновите данные',409);}
 await tx.lock(`client:${tx.networkId}:${r.clientId}`);const client=await tx.get('clients',r.clientId);requireRecord(actor,client);
 requireThat(client.active&&!client.merged_into_id,'CLIENT_INACTIVE','Клиент неактивен');
 const sale=await tx.get('sales',r.saleId,{lock:true});requireRecord(actor,sale);
 requireThat(sale.client_id===r.clientId&&sale.branch_id===r.branchId&&sale.state==='posted','CLIENT_SALE_MISMATCH','Продажа не относится к выбранному клиенту или филиалу',409);
 requireThat(sale.revision===r.expectedSaleRevision,'REVISION_CONFLICT','Продажа изменилась; обновите данные',409);
 if(r.visitId)requireThat(sale.visit_id===r.visitId,'SALE_VISIT_MISMATCH','Продажа не связана с указанным визитом',409);
 const policy=await selectPolicy(tx,'sales_policies',{id:r.policyId,branchId:r.branchId});
 requireThat(['any_branch','origin_branch'].includes(policy.repayment_branch_mode),'INVALID_POLICY','Не задано правило зачёта аванса',409);
 const items=await tx.list('sale_items',{where:{sale_id:sale.recordID},limit:100000});
 const ids=new Set(items.map(item=>item.recordID));
 const obligations=(await tx.list('receivables',{where:{client_id:r.clientId},limit:100000})).filter(row=>ids.has(row.sale_item_id)&&integer(row.outstanding_minor)>0n);
 for(const row of obligations){requireRecord(actor,row);requireThat(row.origin_branch_id===r.branchId,'CLIENT_SALE_MISMATCH','Обязательство не относится к филиалу продажи',409);}
 const amount=positive(r.amountMinor);requireThat(amount<=sumMoney(obligations,'outstanding_minor'),'ALLOCATION_EXCESS','Сумма превышает остаток долга продажи',409);
 const applied=await allocateExistingCredit(tx,r.clientId,obligations,policy,{amountMinor:amount.toString()});
 await refreshMetrics(tx,actor,{clientId:r.clientId});if(sale.visit_id)await refreshVisitPaymentState(tx,sale.visit_id);
 const updatedSale=await tx.update('sales',sale.recordID,{state:sale.state},{expectedRevision:r.expectedSaleRevision,audit:true});
 return{sale:updatedSale,allocations:applied.allocations,receivables:applied.receivables,allocatedMinor:amount.toString()};
}
export async function postPayment(tx,actor,r){
 if(r.mode==='bonus'){
  requireThat(Object.keys(r).every(key=>['networkId','mode','clientId','visitId','branchId','expectedRevision','bonus'].includes(key))&&
   r.visitId&&r.clientId&&r.branchId&&Number.isSafeInteger(r.expectedRevision)&&r.expectedRevision>0,
   'VISIT_BONUS_CONTEXT_REQUIRED','Обновите данные визита перед оплатой бонусами');
  const visit=await lockVisitClient(tx,actor,r.visitId,{clientId:r.clientId});
  requireThat(visit.revision===r.expectedRevision,'REVISION_CONFLICT','Визит изменён, обновите данные',409);
  requireThat(visit.branch_id===r.branchId,'VISIT_PAYMENT_MISMATCH','Визит относится к другому филиалу',409);
  const bonus=await settleVisitBonus(tx,actor,visit,r.bonus,{guardPostingDate});
  await refreshMetrics(tx,actor,{clientId:visit.client_id});
  await refreshVisitPaymentState(tx,visit.recordID);
  return {bonus};
 }
 requireThat(r.bonus===undefined,'VISIT_BONUS_INVALID','Выберите оплату бонусами');
 if(r.requireFullSettlement!==undefined)requireThat(r.requireFullSettlement===true&&['cash',undefined].includes(r.mode),'INVALID_MODE','Полное погашение доступно только для быстрой оплаты визита',422);
 if(r.mode==='payment_reversal'){
  const result=await reverseVisitPayment(tx,actor,r,{guardPostingDate:async(tx,date)=>guardPostingDate(tx,date,(await tx.get('money_movements',r.moneyMovementId)).cash_branch_id),accountBalance,refreshMetrics,refreshVisitPaymentState,visitSaleItemIds});
  if(result.visit)await refreshVisitBonusAccrual(tx,actor,result.visit);
  return result;
 }
 if(r.mode==='existing_credit')return applyExistingCredit(tx,actor,r);
 if(r.mode==='certificate'){const certificate=await settleCertificate(tx,actor,r,{guardPostingDate});await refreshMetrics(tx,actor,{clientId:r.clientId});if(r.visitId)await refreshVisitPaymentState(tx,r.visitId);return{certificate};}
 if(r.visitId){const visit=await lockVisitClient(tx,actor,r.visitId,{clientId:r.clientId,mismatchCode:'VISIT_PAYMENT_MISMATCH'});if(r.expectedRevision!==undefined)requireThat(Number.isSafeInteger(r.expectedRevision)&&r.expectedRevision===visit.revision,'REVISION_CONFLICT','Визит изменён; обновите данные',409);}
 await tx.lock(`client:${tx.networkId}:${r.clientId}`);await tx.get('clients',r.clientId);const account=await cashAccount(tx,actor,r.cashAccountId);await guardPostingDate(tx,r.occurredAt??timestamp(),account.branch_id);await category(tx,r.categoryId,'income');const amount=positive(r.amountMinor);const policy=await selectPolicy(tx,'sales_policies',{id:r.policyId,branchId:account.branch_id});
 const sale=r.saleId?await tx.get('sales',r.saleId):null;
 if(sale)requireThat(sale.client_id===r.clientId,'CLIENT_SALE_MISMATCH','Продажа относится к другому клиенту');
 if(r.visitId){
  const visit=await tx.get('visits',r.visitId);requireRecord(actor,visit);
  requireThat(visit.client_id===r.clientId&&visit.branch_id===account.branch_id,'VISIT_PAYMENT_MISMATCH','Визит относится к другому клиенту или филиалу');
  if(sale)requireThat(sale.visit_id===visit.recordID,'SALE_VISIT_MISMATCH','Продажа не связана с указанным визитом');
 }
 if(r.providerPaymentId){requireThat(r.connectionId,'CONNECTION_REQUIRED','Для платежа нужен провайдер');await tx.lock(`provider-payment:${tx.networkId}:${r.connectionId}:${r.providerPaymentId}`);const existing=await tx.list('money_movements',{where:{provider_connection_id:r.connectionId,provider_payment_id:r.providerPaymentId}});requireThat(!existing.length,'PROVIDER_PAYMENT_EXISTS','Платёж уже проведён',409);}
 let obligations=(await tx.list('receivables',{where:{client_id:r.clientId},limit:100000})).filter(x=>integer(x.outstanding_minor)>0n);
 let wholeVisitOutstanding=null;
 if(r.visitId&&r.requireFullSettlement!==undefined){const ids=await visitSaleItemIds(tx,r.visitId);wholeVisitOutstanding=sumMoney(obligations.filter(row=>ids.has(row.sale_item_id)),'outstanding_minor');}
 if(policy.repayment_branch_mode==='origin_branch')obligations=obligations.filter(x=>x.origin_branch_id===account.branch_id);
 if(r.saleId){const ids=new Set((await tx.list('sale_items',{where:{sale_id:r.saleId}})).map(x=>x.recordID));obligations=obligations.filter(x=>ids.has(x.sale_item_id));}
 if(r.visitId){const ids=await visitSaleItemIds(tx,r.visitId);obligations=obligations.filter(row=>ids.has(row.sale_item_id));}
 const order=policy.allocation_order_json;requireThat(Array.isArray(order),'ALLOCATION_POLICY_REQUIRED','Не настроен порядок зачёта');obligations.sort((a,b)=>{for(const key of [...order,'recordID']){const diff=String(a[key]).localeCompare(String(b[key]),'en',{numeric:true});if(diff)return diff;}return 0;});
 const plans=[];let remaining=amount;
 if(r.allocations){for(const p of r.allocations){const target=obligations.find(x=>x.recordID===String(p.receivableId));requireThat(target,'ALLOCATION_FORBIDDEN','Обязательство недоступно для зачёта',403);const value=positive(p.amountMinor);requireThat(!plans.some(x=>x.target.recordID===target.recordID)&&value<=integer(target.outstanding_minor),'ALLOCATION_EXCESS','Зачёт превышает остаток');plans.push({target,value});remaining-=value;}requireThat(remaining>=0n,'ALLOCATION_EXCESS','Зачёты превышают платёж');}
 else for(const target of obligations){if(!remaining)break;const value=remaining<integer(target.outstanding_minor)?remaining:integer(target.outstanding_minor);plans.push({target,value});remaining-=value;}
 if(r.requireFullSettlement!==undefined)requireThat(r.requireFullSettlement===true&&r.visitId&&amount===wholeVisitOutstanding&&amount===sumMoney(obligations,'outstanding_minor'),'VISIT_SETTLEMENT_CHANGED','Сумма к оплате изменилась; обновите визит',409);
 if(r.visitId)requireThat(remaining===0n,'VISIT_PAYMENT_EXCESS','Оплата превышает выбранные обязательства визита',409);
 if(remaining>0n&&policy.allow_new_advance_with_debt===false){const b=await balances(tx,r.clientId);requireThat(b.outstanding-plans.reduce((a,p)=>a+p.value,0n)===0n,'ADVANCE_WITH_DEBT_FORBIDDEN','Нельзя создать аванс, оставив долг');}
 const movement=await tx.create('money_movements',{kind:'receipt',cash_account_id:account.recordID,cash_branch_id:account.branch_id,client_id:r.clientId,sale_id:r.saleId,visit_id:r.visitId,category_id:r.categoryId,amount_minor:amount.toString(),occurred_at:r.occurredAt??timestamp(),posted_at:timestamp(),state:'posted',provider_connection_id:r.connectionId,provider_payment_id:r.providerPaymentId,payment_intent_id:r.paymentIntentId,operation_id:tx.operationId});
 const allocations=[];for(const {target,value}of plans){allocations.push(await tx.create('payment_allocations',{money_movement_id:movement.recordID,receivable_id:target.recordID,amount_minor:value.toString(),allocated_at:timestamp(),operation_id:tx.operationId}));await receivableState(tx,target,{allocated:integer(target.allocated_minor??0)+value});}
 if(r.requireFullSettlement)await requireVisitFullySettled(tx,r);
 await refreshMetrics(tx,actor,{clientId:r.clientId});if(r.visitId){const visit=await refreshVisitPaymentState(tx,r.visitId);await refreshVisitBonusAccrual(tx,actor,visit);}return{movement,allocations,unallocatedMinor:remaining.toString()};
}
async function ordinaryServiceRefund(tx,actor,sale,item,requested,priorQty,priorAmount,allowDelivered){
 const sold=quantity(item.quantity),total=integer(item.final_amount_minor),history=(await tx.list('service_deliveries',{where:{sale_item_id:item.recordID},limit:100000})).sort((a,b)=>Date.parse(a.occurred_at)-Date.parse(b.occurred_at)||a.recordID.localeCompare(b.recordID));
 const active=new Map(),originalAmounts=new Map(),reversed=new Set();let delivered=0n,recognized=0n;
 for(const fact of history){requireThat(fact.client_id===sale.client_id&&fact.service_id===item.service_id&&Number.isFinite(Date.parse(fact.occurred_at))&&Date.parse(fact.occurred_at)<=Date.now()+1000,'SERVICE_DELIVERY_HISTORY_INVALID','Факт оказания не соответствует исходной продаже услуги');const qty=quantity(fact.quantity);
  if(fact.reverses_id){const original=active.get(fact.reverses_id);requireThat(original&&!reversed.has(original.recordID)&&quantity(original.quantity)===qty&&['visit_id','visit_item_id','branch_id','employee_id','service_id','client_id'].every(key=>original[key]===fact[key]),'SERVICE_DELIVERY_HISTORY_INVALID','Сторно должно однократно и полностью повторять исходное оказание');delivered-=qty;recognized-=originalAmounts.get(original.recordID);active.delete(original.recordID);reversed.add(original.recordID);}
  else{requireThat(delivered+qty<=sold,'SERVICE_DELIVERY_QUANTITY_EXCESS','Оказано больше проданного количества услуги');const amount=roundDivide(total*(delivered+qty),sold)-recognized;requireThat(amount>=0n,'SERVICE_REVENUE_RECONCILIATION_REQUIRED','Округление фактов оказания требует сверки');delivered+=qty;recognized+=amount;active.set(fact.recordID,fact);originalAmounts.set(fact.recordID,amount);}
 }
 const available=sold-priorQty-delivered,remaining=total-priorAmount;requireThat(available>=0n&&remaining>=recognized,'SERVICE_QUANTITY_RECONCILIATION_REQUIRED','Возвраты и оказания превышают проданный остаток услуги');
 if(requested<=available){const retained=available===requested?recognized:roundDivide(total*(sold-priorQty-requested),sold),value=remaining-retained;requireThat(retained>=recognized&&value>0n,'SERVICE_REVENUE_RECONCILIATION_REQUIRED','Остаток стоимости услуги требует сверки');return{value,reverseDeliveries:[]};}
 requireThat(allowDelivered===true,'SERVICE_ALREADY_DELIVERED','Возвращать уже оказанную часть услуги не разрешено правилами',409,{unconsumedQuantity:quantityString(available)});
 requireThat(requested-available===delivered,'SERVICE_REFUND_DELIVERY_SELECTION_REQUIRED','Частичный возврат оказанной услуги требует явного выбора исходных фактов; текущая команда поддерживает полный возврат оставшейся позиции',409,{unconsumedQuantity:quantityString(available),deliveredQuantity:quantityString(delivered)});
 for(const fact of active.values())requireRecord(actor,fact);return{value:remaining,reverseDeliveries:[...active.values()]};
}

export async function refundSale(tx,actor,r){
 const sale=await tx.get('sales',r.saleId,{lock:true});requireRecord(actor,sale);requireBranch(actor,sale.branch_id);await guardPostingDate(tx,timestamp(),sale.branch_id);if(r.branchId&&r.branchId!==sale.branch_id){requireBranch(actor,r.branchId);await guardPostingDate(tx,timestamp(),r.branchId);}await tx.lock(`client:${tx.networkId}:${sale.client_id}`);requireThat(r.reason,'REASON_REQUIRED','Укажите причину возврата');
 const policy=await tx.get('accounting_policies',sale.accounting_policy_id);requireThat(policy.refund_rules_json?.allowUnconsumed===true,'REFUND_POLICY_REQUIRED','Правило возврата не разрешает возврат неиспользованного остатка');
 requireThat(Array.isArray(r.items)&&r.items.length>0,'REFUND_ITEMS_REQUIRED','Укажите позиции возврата');const prepared=[];let cashTotal=0n,cancelTotal=0n,certificateTotal=0n,bonusTotal=0n;
 const postedRefundIds=new Set((await tx.list('refunds',{where:{sale_id:sale.recordID,state:'posted'},limit:100000})).map(refund=>refund.recordID)),previous=(await tx.list('refund_items',{limit:100000})).filter(line=>postedRefundIds.has(line.refund_id));
 for(const line of r.items){requireThat(!prepared.some(x=>x.item.recordID===String(line.saleItemId)),'DUPLICATE_REFUND_LINE','Позиция повторяется');const item=await tx.get('sale_items',line.saleItemId);requireThat(item.sale_id===sale.recordID,'REFUND_SALE_MISMATCH','Позиция относится к другой продаже');
  const prior=previous.filter(x=>x.sale_item_id===item.recordID);const priorAmount=prior.reduce((a,x)=>a+integer(x.refund_minor)+integer(x.cancel_obligation_minor)+integer(x.certificate_restored_minor??0)+integer(x.bonus_restored_minor??0),0n);let value,qty=String(line.quantity??item.quantity),units=[],reverseDeliveries=[];
  if(['package','certificate'].includes(item.kind)){const products=await tx.list('client_products',{where:{sale_item_id:item.recordID}});requireThat(products.length===1,'PRODUCT_NOT_FOUND','Не найден выданный продукт');const product=products[0];units=await tx.list('client_product_units',{where:{client_product_id:product.recordID}});value=0n;for(const unit of units){const issued=unit.unit_kind==='procedure'?quantity(unit.issued_quantity):positive(unit.issued_minor);const remaining=unit.unit_kind==='procedure'?nonnegativeQuantity(unit.remaining_quantity):integer(unit.remaining_minor);value+=roundDivide(integer(unit.allocated_revenue_minor)*remaining,issued);}requireThat(value>0n,'NOTHING_TO_REFUND','Нет неиспользованного остатка');qty='1';}
  else{const requested=quantity(qty),sold=quantity(item.quantity),priorQty=prior.reduce((a,x)=>a+quantity(x.quantity),0n);requireThat(requested+priorQty<=sold,'REFUND_QUANTITY_EXCESS','Количество возвратов превышает проданное');if(item.kind==='service')({value,reverseDeliveries}=await ordinaryServiceRefund(tx,actor,sale,item,requested,priorQty,priorAmount,policy.refund_rules_json.allowDelivered));else value=requested+priorQty===sold?integer(item.final_amount_minor)-priorAmount:roundDivide(integer(item.final_amount_minor)*requested,sold);}
  for(const delivery of reverseDeliveries){requireBranch(actor,delivery.branch_id);await guardPostingDate(tx,timestamp(),delivery.branch_id);}
  requireThat(value>0n&&value+priorAmount<=integer(item.final_amount_minor),'REFUND_AMOUNT_EXCESS','Возврат превышает остаток стоимости');
  const obligations=await tx.list('receivables',{where:{sale_item_id:item.recordID}});const outstanding=sumMoney(obligations,'outstanding_minor');const cancel=value<outstanding?value:outstanding;let cash=value-cancel,certificate=0n,bonus=0n;const legs=line.refundLegs,bonusLegs=[];
  const bonusCovered=sumMoney(obligations,'bonus_covered_minor');
  if(sumMoney(obligations,'certificate_covered_minor')>0n||bonusCovered>0n||legs!==undefined){
   requireThat(Array.isArray(legs)&&(legs.length>0||value===cancel),'REFUND_LEGS_REQUIRED','Укажите исходные оплаты возврата',422);
   cash=0n;
   const seen=new Set();
   const bonusRows=bonusCovered>0n?await readBonusAllocations(tx,{receivableIds:obligations.map(row=>row.recordID)}):[];
   for(const leg of legs){
    requireThat(leg&&['cash','certificate','bonus'].includes(leg.kind)&&Object.keys(leg).sort().join(',')==='allocationId,amountMinor,kind',
     'REFUND_LEG_INVALID','Неверный источник возврата');
    const key=leg.kind+':'+leg.allocationId;
    requireThat(!seen.has(key),'DUPLICATE_REFUND_LEG','Источник возврата повторяется');seen.add(key);
    const amount=positive(leg.amountMinor);
    if(leg.kind==='bonus'){
     const original=bonusRows.find(row=>row.id===leg.allocationId&&!row.reverses_id);
     requireThat(original&&original.sale_id===sale.recordID&&original.sale_item_id===item.recordID&&
      original.client_id===sale.client_id&&original.branch_id===sale.branch_id,
      'REFUND_LEG_INVALID','Исходное списание бонусов не относится к позиции');
     const restores=bonusRows.filter(row=>row.reverses_id===original.id);
     requireThat(amount+sumMoney(restores,'amount_minor')<=positive(original.amount_minor),
      'REFUND_LEG_EXCESS','Возврат превышает исходное списание бонусов');
     bonus+=amount;bonusLegs.push({original,amount});continue;
    }
    const handle=leg.kind==='cash'?'payment_allocations':'certificate_allocations',original=await tx.get(handle,leg.allocationId);
    requireThat(!original.reverses_id&&obligations.some(d=>d.recordID===original.receivable_id),
     'REFUND_LEG_INVALID','Исходная оплата не относится к позиции');
    const previous=await tx.list(handle,{where:{reverses_id:original.recordID},limit:100000});
    requireThat(amount+sumMoney(previous,'amount_minor')<=positive(original.amount_minor),
     'REFUND_LEG_EXCESS','Возврат превышает исходный зачёт');
    if(leg.kind==='cash')cash+=amount;else certificate+=amount;
   }
   requireThat(cash+certificate+bonus===value-cancel,'REFUND_LEG_TOTAL_MISMATCH','Источники не равны оплаченной части возврата');
  }
  requireThat(cash<=sumMoney(obligations,'allocated_minor')&&certificate<=sumMoney(obligations,'certificate_covered_minor')&&bonus<=bonusCovered,
   'REFUND_NOT_PAID','Возврат превышает зачтённую оплату');
  prepared.push({item,qty,value,cancel,cash,certificate,bonus,bonusLegs,legs,obligations,units,reverseDeliveries});
  cashTotal+=cash;cancelTotal+=cancel;certificateTotal+=certificate;bonusTotal+=bonus;
 }
 const allocations=await tx.list('payment_allocations',{limit:100000}),refundedObligations=new Set(prepared.flatMap(p=>p.obligations.map(rr=>rr.recordID)));
 for(const a of allocations.filter(a=>refundedObligations.has(a.receivable_id)))requireClientBalanceAllocation(await tx.get('money_movements',a.money_movement_id));
 let movement,account;if(cashTotal>0n){account=await cashAccount(tx,actor,r.cashAccountId);await guardPostingDate(tx,timestamp(),account.branch_id);await category(tx,r.categoryId,'income');await tx.lock(`cash:${account.recordID}`);requireThat(await accountBalance(tx,account)>=cashTotal,'INSUFFICIENT_CASH','В кассе недостаточно средств');movement=await tx.create('money_movements',{kind:'refund',cash_account_id:account.recordID,cash_branch_id:account.branch_id,client_id:sale.client_id,sale_id:sale.recordID,category_id:r.categoryId,amount_minor:cashTotal.toString(),occurred_at:timestamp(),posted_at:timestamp(),state:'posted',operation_id:tx.operationId});}
 const refund=await tx.create('refunds',{client_id:sale.client_id,sale_id:sale.recordID,branch_id:r.branchId??sale.branch_id,state:'posted',reason:r.reason,requested_at:timestamp(),approved_by:actor.id,approved_at:timestamp(),refund_minor:cashTotal.toString(),cancel_obligation_minor:cancelTotal.toString(),certificate_restored_minor:certificateTotal.toString(),...(bonusTotal>0n?{bonus_restored_minor:bonusTotal.toString()}:{}),money_movement_id:movement?.recordID,accounting_policy_id:policy.recordID,operation_id:tx.operationId});
 for(const p of prepared){const line=await tx.create('refund_items',{refund_id:refund.recordID,sale_item_id:p.item.recordID,quantity:p.qty,refund_minor:p.cash.toString(),cancel_obligation_minor:p.cancel.toString(),certificate_restored_minor:p.certificate.toString(),...(p.bonus>0n?{bonus_restored_minor:p.bonus.toString()}:{}),product_units_to_cancel_json:p.units.map(u=>({unitId:u.recordID,quantity:u.remaining_quantity,amountMinor:u.remaining_minor}))});let cancellation=p.cancel,cash=p.cash;
  await restoreBonusAllocations(tx,actor,p.bonusLegs,line.recordID);
  for(const rr of p.obligations){const selectedCash=p.legs?.filter(l=>l.kind==='cash'&&allocations.some(a=>a.recordID===l.allocationId&&a.receivable_id===rr.recordID));let certificatePart=0n;for(const leg of p.legs?.filter(l=>l.kind==='certificate')??[]){const original=await tx.get('certificate_allocations',leg.allocationId);if(original.receivable_id===rr.recordID){certificatePart+=positive(leg.amountMinor);await restoreCertificateAllocation(tx,actor,{allocationId:leg.allocationId,amountMinor:leg.amountMinor,refundItemId:line.recordID},{guardPostingDate});}}const cancel=cancellation<integer(rr.outstanding_minor)?cancellation:integer(rr.outstanding_minor);cancellation-=cancel;const refundPart=p.legs?selectedCash.reduce((n,l)=>n+positive(l.amountMinor),0n):cash<integer(rr.allocated_minor)?cash:integer(rr.allocated_minor);cash-=refundPart;let toReverse=refundPart;
   for(const a of allocations.filter(a=>a.receivable_id===rr.recordID&&!a.reverses_id)){const reversed=allocations.filter(x=>x.reverses_id===a.recordID).reduce((s,x)=>s+integer(x.amount_minor),0n);const available=integer(a.amount_minor)-reversed;const selected=p.legs?selectedCash.find(l=>l.allocationId===a.recordID):null;const part=p.legs?(selected?positive(selected.amountMinor):0n):toReverse<available?toReverse:available;if(part>0n){const reversal=await tx.create('payment_allocations',{money_movement_id:a.money_movement_id,receivable_id:rr.recordID,amount_minor:part.toString(),allocated_at:timestamp(),reverses_id:a.recordID,operation_id:tx.operationId});allocations.push(reversal);toReverse-=part;}if(!toReverse)break;}
   requireThat(toReverse===0n,'ALLOCATION_RECONCILIATION_REQUIRED','Не найдены исходные зачёты');const bonusPart=p.bonusLegs.filter(leg=>leg.original.receivable_id===rr.recordID).reduce((sum,leg)=>sum+leg.amount,0n);const current=await tx.get('receivables',rr.recordID);await receivableState(tx,current,{cancelled:integer(rr.cancelled_minor??0)+cancel+refundPart+certificatePart+bonusPart,allocated:integer(rr.allocated_minor??0)-refundPart,bonus:integer(current.bonus_covered_minor??0)-bonusPart});
  }
  requireThat(cancellation===0n&&cash===0n,'REFUND_RECONCILIATION_REQUIRED','Возврат не сошёлся с обязательствами');
  for(const original of p.reverseDeliveries)await tx.create('service_deliveries',{visit_id:original.visit_id,visit_item_id:original.visit_item_id,sale_item_id:original.sale_item_id,client_id:original.client_id,branch_id:original.branch_id,employee_id:original.employee_id,service_id:original.service_id,quantity:original.quantity,occurred_at:timestamp(),reverses_id:original.recordID,operation_id:tx.operationId});
  for(const unit of p.units){await tx.create('product_movements',{unit_id:unit.recordID,kind:'cancel',quantity:unit.remaining_quantity,amount_minor:unit.remaining_minor,refund_item_id:line.recordID,occurred_at:timestamp(),operation_id:tx.operationId});await tx.update('client_product_units',unit.recordID,unit.unit_kind==='procedure'?{remaining_quantity:'0'}:{remaining_minor:'0'});await tx.update('client_products',unit.client_product_id,{state:'cancelled'});}
 }
 await refreshMetrics(tx,actor,{clientId:sale.client_id});if(sale.visit_id&&(cashTotal>0n||bonusTotal>0n)){const visit=await refreshVisitPaymentState(tx,sale.visit_id);await refreshVisitBonusAccrual(tx,actor,visit);}return{refund,movement};
}
export async function adjustProduct(tx,actor,r){
 if(r.mode==='restore'&&r.certificateAllocationId){const original=await tx.get('certificate_allocations',r.certificateAllocationId),unit=await tx.get('client_product_units',original.unit_id);requireThat(unit.client_product_id===r.productId&&original.product_movement_id===r.movementId,'RESTORE_SOURCE_REQUIRED','Не найден исходный зачёт');const reversal=await restoreCertificateAllocation(tx,actor,{allocationId:original.recordID,amountMinor:r.amountMinor},{guardPostingDate});await tx.audit('certificate_allocations',reversal.recordID,'restore',null,{originalAllocationId:original.recordID,amountMinor:r.amountMinor},r.reason);const due=await tx.get('receivables',original.receivable_id),item=await tx.get('sale_items',due.sale_item_id),sale=await tx.get('sales',item.sale_id);await refreshMetrics(tx,actor,{clientId:due.client_id});if(sale.visit_id)await refreshVisitPaymentState(tx,sale.visit_id);return{reversal};}
 const observedProduct=await tx.get('client_products',r.productId);requireRecord(actor,observedProduct);await tx.lock(`client:${tx.networkId}:${observedProduct.client_id}`);const product=await tx.get('client_products',r.productId,{lock:true});requireThat(product.client_id===observedProduct.client_id,'CONCURRENT_UPDATE','Владелец продукта изменился',409);requireRecord(actor,product);requireThat(r.reason,'REASON_REQUIRED','Укажите причину');const units=await tx.list('client_product_units',{where:{client_product_id:product.recordID}});const opening=await verifySourceOpeningProduct(tx,product);if(opening&&product.expires_at)requireThat(Number.isFinite(Date.parse(product.expires_at)),'PRODUCT_EXPIRY_INVALID','Срок исходного продукта недопустим',409);
 if(r.mode==='expire'){requireThat(!product.configuration_snapshot_json?.externalCertificateConsumptionV1,'EXTERNAL_CERTIFICATE_LIFECYCLE_RECONCILIATION_REQUIRED','Истечение исходного сертификата требует сверки',409);requireThat(product.expires_at&&Number.isFinite(Date.parse(product.expires_at))&&Date.parse(product.expires_at)<=Date.now(),'PRODUCT_NOT_EXPIRED','Срок продукта ещё не истёк');requireThat(product.state==='active'||product.state==='exhausted','PRODUCT_STATE_CONFLICT','Продукт уже закрыт');for(const unit of units){if(opening)await verifySourceOpeningProduct(tx,product,unit);await tx.create('product_movements',{unit_id:unit.recordID,kind:'expire',quantity:unit.remaining_quantity,amount_minor:unit.remaining_minor,occurred_at:timestamp(),operation_id:tx.operationId});await tx.update('client_product_units',unit.recordID,unit.unit_kind==='procedure'?{remaining_quantity:'0'}:{remaining_minor:'0'});}return{product:await tx.update('client_products',product.recordID,{state:'expired'},{audit:true})};}
 requireThat(r.mode==='restore','INVALID_MODE','Выберите истечение или восстановление');const movement=await tx.get('product_movements',r.movementId);requireThat(!isPackageSourceProtectedMovement(product,movement.recordID),'EXTERNAL_PACKAGE_RESTORE_RECONCILIATION_REQUIRED','Изменение исходного остатка YCLIENTS требует отдельной сверки',409);requireThat(product.configuration_snapshot_json?.externalCertificateConsumptionV1?.movementId!==movement.recordID,'EXTERNAL_CERTIFICATE_RESTORE_RECONCILIATION_REQUIRED','Исходное списание YCLIENTS требует отдельной сверки',409);requireThat(!movement.certificate_allocation_id,'CERTIFICATE_RESTORE_LEG_REQUIRED','Укажите исходный сертификатный зачёт и сумму');requireThat(movement.kind==='consume'&&units.some(u=>u.recordID===movement.unit_id),'RESTORE_SOURCE_REQUIRED','Можно восстановить конкретное списание этого продукта');requireThat(!(await tx.list('product_movements',{where:{reverses_id:movement.recordID}})).length,'ALREADY_RESTORED','Списание уже восстановлено');const unit=await tx.get('client_product_units',movement.unit_id,{lock:true});if(opening){const proof=await verifySourceOpeningProduct(tx,product,unit),delivery=movement.service_delivery_id&&await tx.get('service_deliveries',movement.service_delivery_id);requireThat(delivery&&delivery.network_id===product.network_id&&delivery.client_id===product.client_id&&delivery.sale_item_id==null&&sourceOpeningServiceAllowed(product,proof.pool,delivery.branch_id,delivery.service_id),'SOURCE_OPENING_INVALID','Исходное списание не подтверждено',409);}
 if(unit.unit_kind==='procedure'){const total=quantity(movement.quantity)+(Number(unit.remaining_quantity)===0?0n:quantity(unit.remaining_quantity));requireThat(total<=quantity(unit.issued_quantity),'PRODUCT_QUANTITY_EXCESS','Восстановление превышает выданное');await tx.update('client_product_units',unit.recordID,{remaining_quantity:quantityString(total)});}else{const total=integer(unit.remaining_minor)+integer(movement.amount_minor);requireThat(total<=integer(unit.issued_minor),'PRODUCT_AMOUNT_EXCESS','Восстановление превышает номинал');await tx.update('client_product_units',unit.recordID,{remaining_minor:total.toString()});}
 const reversal=await tx.create('product_movements',{unit_id:unit.recordID,kind:'restore',quantity:movement.quantity,amount_minor:movement.amount_minor,occurred_at:timestamp(),reverses_id:movement.recordID,operation_id:tx.operationId});const restoredState=opening?(product.state==='frozen'?'frozen':product.state==='expired'||product.expires_at&&Number.isFinite(Date.parse(product.expires_at))&&Date.parse(product.expires_at)<=Date.now()?'expired':product.state==='pending_source'?'pending_source':'active'):'active';return{product:await tx.update('client_products',product.recordID,{state:restoredState},{audit:true}),reversal};
}
export async function expenseOrTransfer(tx,actor,r){
 if(r.mode==='payroll_payout')return payoutPayroll(tx,actor,r);
 const account=await cashAccount(tx,actor,r.cashAccountId);await guardPostingDate(tx,r.occurredAt??timestamp(),account.branch_id);if(r.mode==='expense')await guardPostingDate(tx,r.incurredAt??timestamp(),account.branch_id);
 const amount=positive(r.amountMinor);await tx.lock(`cash:${account.recordID}`);requireThat(await accountBalance(tx,account)>=amount,'INSUFFICIENT_CASH','В кассе недостаточно средств');
 let expense,destination;const cat=await category(tx,r.categoryId,r.mode==='transfer'?'transfer':'expense');
 if(r.mode==='transfer'){destination=await cashAccount(tx,actor,r.destinationAccountId);requireThat(destination.recordID!==account.recordID&&destination.currency===account.currency,'TRANSFER_ACCOUNT_MISMATCH','Выберите другую кассу той же валюты');await guardPostingDate(tx,r.occurredAt??timestamp(),destination.branch_id);}
 else{requireThat(r.mode==='expense','INVALID_MODE','Выберите расход или перемещение');if(cat.requires_channel)requireThat(r.channelId,'CHANNEL_REQUIRED','Для статьи обязателен рекламный источник');expense=await tx.create('expenses',{branch_id:account.branch_id,category_id:cat.recordID,channel_id:r.channelId,amount_minor:amount.toString(),incurred_at:r.incurredAt??timestamp(),period_from:r.periodFrom,period_to:r.periodTo,state:'posted',allocation_json:r.allocation??{},note:r.note,operation_id:tx.operationId});}
 const movement=await tx.create('money_movements',{kind:r.mode==='transfer'?'transfer':'expense',cash_account_id:account.recordID,destination_account_id:destination?.recordID,cash_branch_id:account.branch_id,expense_id:expense?.recordID,category_id:cat.recordID,amount_minor:amount.toString(),occurred_at:r.occurredAt??timestamp(),posted_at:timestamp(),state:'posted',operation_id:tx.operationId});return{movement,expense};
}
export const financeHandlers={'WF-08':postSale,'WF-09':postPayment,'WF-10':adjustProduct,'WF-11':refundSale,'WF-30':expenseOrTransfer};
