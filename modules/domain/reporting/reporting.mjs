import {readBonusAllocations} from '../visits/visit-bonuses.mjs';
import {frozenCertificateCommission} from '../payroll/certificate-payroll-adjustment.mjs';
import {certificatePriorOriginCapacity} from '../payroll/certificate-payroll-origin-capacity.mjs';
import {frozenCertificateOriginCommission} from '../payroll/certificate-payroll-origin-commission.mjs';
import {buildCertificateRecognition} from '../finance/certificate-recognition.mjs';
import {sourceOpeningProduct,sourceOpeningUnit,sourceOpeningFacts,sourceOpeningCoverage,openingQuantity} from '../imports/source-opening-product.mjs';
import {allBranches} from '../access/access-policy.mjs';
import {requireThat,DomainError} from '../errors.mjs';
import {integer,roundDivide,allocate,evaluateFormula,stable} from '../math.mjs';
import {digest,identifier,decode} from '../store.mjs';
import {scanReportRows,readReportRows,loadClientReportBatch} from './report-source.mjs';
import {ReportSpool,REPORT_RESPONSE_LIMIT,insertReportRows} from './report-storage.mjs';
import {reportClientBatches,reportExpenseBatches,unassignedReportMoney} from './report-candidates.mjs';
import {aggregateAnalytics} from './analytics-query.mjs';
import {reconcileReportGroups} from './report-reconciliation.mjs';
import {requireBranch,requireRecord,filterRecords,localDateInZone} from '../access/auth.mjs';
import {sourceLocalToInstant} from '../imports/source-visit-plan.mjs';
import {motivationSchemeGraph,requireMotivationSchemeIntegrity} from '../operations/policies.mjs';
import {requireOperationPermission} from '../access/operation-permissions.mjs';
import {affectsClientBalance,requireClientBalanceAllocation,CLIENT_BALANCE_ALLOCATION_ERROR} from '../finance/client-balance.mjs';
import {buildCrmYclientsPayroll} from '../payroll/payroll-crm-facts.mjs';
import {loadPayrollBonusBases} from '../payroll/payroll-bonus-basis.mjs';
import {loadPayrollBonusAllocations} from '../payroll/payroll-payment-proof.mjs';
import {isPayrollSourceTotalsSnapshot} from '../payroll/payroll-source-scope.mjs';
import {PAID_SOURCE_FORMAT,isPaidSourceFormat,paidSourceLines} from '../payroll/payroll-source-paid-read.mjs';

const now=()=>new Date().toISOString();
const sum=(rows,key='amount_minor')=>rows.reduce((s,r)=>s+integer(r[key]??'0'),0n);
const byId=rows=>new Map(rows.map(r=>[r.recordID,r]));
const date=s=>{requireThat(/^\d{4}-\d{2}-\d{2}$/.test(String(s))&&!Number.isNaN(Date.parse(s))&&new Date(s).toISOString().slice(0,10)===s,'INVALID_PERIOD','Укажите существующую дату YYYY-MM-DD');return s;};
const dayCount=(a,b)=>BigInt(Math.round((Date.parse(b)-Date.parse(a))/86400000)+1);
const q=value=>{const s=String(value??'');requireThat(/^\d+(\.\d{1,4})?$/.test(s),'INVALID_QUANTITY','Количество должно быть неотрицательным с точностью до 4 знаков');const[a,b='']=s.split('.');return BigInt(a)*10000n+BigInt(b.padEnd(4,'0'));};
const qs=n=>`${n/10000n}.${String(n%10000n).padStart(4,'0')}`;
const signedAllocate=(total,weights)=>allocate(total<0n?-total:total,weights).map(n=>total<0n?-n:n);
function apportion(total,weights){const denominator=weights.reduce((a,b)=>a+b,0n);requireThat(denominator>0n&&weights.every(w=>w>=0n),'INVALID_ALLOCATION','Некорректные доли');const parts=weights.map((w,i)=>({i,value:total*w/denominator,remainder:total*w%denominator}));let left=total-parts.reduce((s,p)=>s+p.value,0n);for(const part of [...parts].sort((a,b)=>a.remainder===b.remainder?a.i-b.i:a.remainder>b.remainder?-1:1)){if(!left)break;part.value++;left--;}return parts.map(p=>p.value);}
const unsupported=(condition,message)=>requireThat(condition,'UNSUPPORTED_REPORTING_RULE',message,422);
const policySnapshot=p=>stable(p);
function period(r){const from=date(r.periodFrom),to=date(r.periodTo);requireThat(from<=to,'INVALID_PERIOD','Начало периода позже окончания');return{from,to,start:from+'T00:00:00.000Z',end:new Date(Date.parse(to)+86400000).toISOString()};}
function inPeriod(timestamp,p){const t=Date.parse(timestamp);requireThat(Number.isFinite(t),'INVALID_FACT_DATE','У факта отсутствует корректная дата');return t>=Date.parse(p.start)&&t<Date.parse(p.end);}
function allowedBranches(actor,r){if(r.branchIds!==undefined){requireThat(Array.isArray(r.branchIds)&&r.branchIds.length,'BRANCH_REQUIRED','Укажите непустой список филиалов');for(const id of r.branchIds)requireBranch(actor,id);return [...new Set(r.branchIds.map(String))].sort();}return allBranches(actor)?null:[...new Set(actor.branches)].sort();}
function visible(row,branches){const ids=[row.branch_id,row.origin_branch_id,row.cash_branch_id].filter(Boolean);return !branches||ids.length>0&&ids.every(id=>branches.includes(String(id)));}
async function rows(tx,handle,options={}){return tx.query?readReportRows(tx,handle,options):tx.list(handle,{limit:Number.MAX_SAFE_INTEGER,...options});}
async function snapshot(tx,handles){const result={};for(const handle of handles)result[handle]=await rows(tx,handle);return result;}
async function reportPolicy(tx,handle,id,p,{allowDraft=false}={}){requireThat(id,'POLICY_REQUIRED','Выберите конкретную версию правил');const value=await tx.get(handle,String(id));requireThat(allowDraft?['published','draft'].includes(value.publication_state):value.publication_state==='published','POLICY_NOT_PUBLISHED','Правила не опубликованы',409);if(!allowDraft){requireThat(value.effective_from&&Date.parse(value.effective_from)<Date.parse(p.end)&&(!value.effective_to||Date.parse(value.effective_to)>Date.parse(p.start)),'POLICY_OUTSIDE_PERIOD','Версия правил не действует в указанном периоде',409);}return value;}
function scopeOf(r,branches,extra={}){return stable({branchIds:branches,...extra});}
async function priorActive(tx,kind,p,series){const runs=await rows(tx,'calculation_runs',{where:{kind,state:'succeeded',period_from:p.from,period_to:p.to}});const candidates=runs.filter(x=>x.kind===kind&&x.state==='succeeded'&&x.activated_at&&x.period_from===p.from&&x.period_to===p.to&&x.scope_json?.series===series);const superseded=new Set(candidates.map(x=>x.supersedes_id).filter(Boolean));const active=candidates.filter(x=>!superseded.has(x.recordID));requireThat(active.length<=1,'AMBIGUOUS_ACTIVE_RUN','Несколько активных расчётов одного периода',409);return active[0];}
async function calculationRun(tx,actor,kind,p,scope,policies,source,summary,{activate=false}={}){const series=digest({kind,scope});const previous=activate?await priorActive(tx,kind,p,series):null;return tx.create('calculation_runs',{kind,state:'succeeded',period_from:p.from,period_to:p.to,scope_json:{...scope,series},policy_versions_json:stable(policies),source_watermark:digest(source),started_at:now(),finished_at:now(),result_summary_json:stable(summary),supersedes_id:previous?.recordID,activated_at:activate?now():undefined,approved_by:activate?actor.id:undefined});}
function mode(r){requireThat(['preview','activate'].includes(r.mode),'REPORT_MODE_REQUIRED','Выберите preview или activate');return r.mode;}

const ACCOUNTING_SOURCES=['certificate_allocations','sales','sale_items','service_deliveries','refunds','refund_items','money_movements','payment_allocations','receivables','expenses','client_products','client_product_units','product_movements','source_package_snapshots','import_runs'];
function checkAccountingPolicy(policy){
 unsupported(['sale_posted','service_delivered','payment_received'].includes(policy.recognition_basis),'Выберите событие признания выручки');
 unsupported(policy.rounding_json?.mode==='half_up','Укажите округление half_up');
 unsupported(policy.refund_rules_json?.method==='original','Возврат должен сторнировать исходное основание (method: original)');
 unsupported(['incurred','payment'].includes(policy.expense_recognition_json?.basis),'Укажите расход incurred или payment');
 unsupported(['sale','service','cash'].includes(policy.branch_recognition_json?.revenue),'Укажите филиал признания выручки');
 unsupported(['expense','cash'].includes(policy.branch_recognition_json?.expense),'Укажите филиал признания расхода');
 unsupported(policy.closed_period_rules_json?.mode==='forbid','Закрытые периоды требуют режима forbid');
 unsupported(['no_auto_income','recognize_remainder'].includes(policy.expiry_treatment),'Укажите порядок учёта истечения');
 unsupported(['fixed_weights','relative_prices'].includes(policy.package_allocation),'Укажите распределение пакета');
}
function revenueBranch(policy,sale,delivery,movement){const basis=policy.branch_recognition_json.revenue;if(basis==='sale'){requireThat(sale?.branch_id,'RECOGNITION_BRANCH_MISSING','Нет филиала продажи');return sale.branch_id;}if(basis==='service'){requireThat(delivery?.branch_id,'RECOGNITION_BRANCH_MISSING','Для филиала оказания требуется факт услуги');return delivery.branch_id;}requireThat(movement?.cash_branch_id,'RECOGNITION_BRANCH_MISSING','Для кассового филиала требуется движение денег');return movement.cash_branch_id;}
function itemUnits(item,policy,data){
 if(item.kind==='service'||item.kind==='retail')return[{service_id:item.service_id,quantity:item.quantity,amount:integer(item.final_amount_minor)}];
 const product=data.client_products.find(p=>p.sale_item_id===item.recordID);
 const issued=product&&data.client_product_units.filter(u=>u.client_product_id===product.recordID);
 if(issued?.length&&issued.every(u=>u.allocated_revenue_minor!==undefined)){
  requireThat(sum(issued,'allocated_revenue_minor')===integer(item.final_amount_minor),'PACKAGE_ALLOCATION_MISMATCH','Стоимость единиц не равна цене пакета');
  return issued.map(u=>({service_id:u.service_id,quantity:u.issued_quantity,amount:integer(u.allocated_revenue_minor),unit_id:u.recordID,money:u.unit_kind==='money'}));
 }
 const units=item.configuration_snapshot_json?.units;
 requireThat(Array.isArray(units)&&units.length,'PACKAGE_SNAPSHOT_REQUIRED','Нет зафиксированного распределения стоимости пакета',409,{saleItemId:item.recordID});
 const weights=units.map(u=>policy.package_allocation==='fixed_weights'?integer(u.weight_bps??u.allocation_weight):integer(u.price_minor)*q(u.quantity));
 if(policy.package_allocation==='fixed_weights')requireThat(weights.reduce((a,b)=>a+b,0n)===10000n,'INVALID_PACKAGE_WEIGHTS','Сумма весов пакета должна быть 10000');
 const amounts=allocate(integer(item.final_amount_minor),weights);
 return units.map((u,i)=>({...u,amount:amounts[i]}));
}

export function buildAccountingPlan(data,policy,p,branches){
 checkAccountingPolicy(policy);
 const certificate=buildCertificateRecognition(data,policy);const opening=sourceOpeningFacts(data),coverageIssues=[...sourceOpeningCoverage(data,p,branches),...certificate.coverageIssues];
 const sales=byId(data.sales.filter(s=>s.state==='posted')),items=byId(data.sale_items),deliveries=byId(data.service_deliveries),receivables=byId(data.receivables),money=byId(data.money_movements.filter(m=>m.state==='posted')),refunds=byId(data.refunds.filter(f=>f.state==='posted'));
 const all=[],amountByDelivery=new Map();
 const add=x=>{requireThat(x.branch_id||branches===null,'BRANCH_REQUIRED','У расчётного факта не определён филиал');all.push({...x,amount_minor:integer(x.amount_minor).toString()});};
 const ordinary=(entity,record,sale,item,amount,at,branch,extra={})=>({key:`${entity}:${record.recordID}`,kind:'revenue',source_entity:entity,source_record_id:record.recordID,sale_item_id:item?.recordID,client_id:sale?.client_id,branch_id:branch,amount_minor:String(amount),recognized_at:at,...extra});
 if(policy.recognition_basis==='sale_posted'){
  for(const item of data.sale_items){if(certificate.affected.has(item.recordID))continue;const sale=sales.get(item.sale_id);if(!sale)continue;add(ordinary('sale_items',item,sale,item,item.final_amount_minor,sale.sold_at,revenueBranch(policy,sale)));}
  const refunded=new Map();for(const item of data.refund_items){const refund=refunds.get(item.refund_id),original=items.get(item.sale_item_id),sale=original&&sales.get(original.sale_id);if(!refund||certificate.affected.has(item.sale_item_id))continue;requireThat(original&&sale,'REFUND_SOURCE_MISSING','Нет исходной продажи возврата');const amount=integer(item.refund_minor)+integer(item.cancel_obligation_minor)+integer(item.certificate_restored_minor??0)+integer(item.bonus_restored_minor??0);refunded.set(original.recordID,(refunded.get(original.recordID)??0n)+amount);requireThat(refunded.get(original.recordID)<=integer(original.final_amount_minor),'REFUND_EXCEEDS_SALE','Возвраты превышают стоимость позиции');add(ordinary('refund_items',item,sale,original,-amount,refund.approved_at??refund.requested_at,revenueBranch(policy,sale),{kind:'reversal',reverse_key:`sale_items:${original.recordID}`}));}
 }else if(policy.recognition_basis==='service_delivered'){
  for(const item of data.sale_items.filter(i=>i.kind==='retail'&&!certificate.affected.has(i.recordID))){const sale=sales.get(item.sale_id);if(!sale||!inPeriod(sale.sold_at,p)||!visible(sale,branches))continue;unsupported(policy.sold_metric_rule_json?.retail_recognition==='sale_posted','Для товара при учёте по оказанию явно задайте sold_metric_rule_json.retail_recognition=sale_posted');add(ordinary('sale_items',item,sale,item,item.final_amount_minor,sale.sold_at,revenueBranch(policy,sale)));}
  const refundedRetail=new Map();for(const item of data.refund_items){const refund=refunds.get(item.refund_id),original=items.get(item.sale_item_id),sale=original&&sales.get(original.sale_id);if(!refund||certificate.affected.has(item.sale_item_id))continue;requireThat(original&&sale,'REFUND_SOURCE_MISSING','Нет исходной продажи возврата');if(original.kind!=='retail')continue;const amount=integer(item.refund_minor)+integer(item.cancel_obligation_minor)+integer(item.certificate_restored_minor??0)+integer(item.bonus_restored_minor??0);refundedRetail.set(original.recordID,(refundedRetail.get(original.recordID)??0n)+amount);requireThat(refundedRetail.get(original.recordID)<=integer(original.final_amount_minor),'REFUND_EXCEEDS_SALE','Возвраты превышают стоимость товара');const at=refund.approved_at??refund.requested_at;if(!inPeriod(at,p)||!visible(sale,branches))continue;unsupported(policy.sold_metric_rule_json?.retail_recognition==='sale_posted','Для возврата товара при учёте по оказанию задайте retail_recognition=sale_posted');add(ordinary('refund_items',item,sale,original,-amount,at,revenueBranch(policy,sale),{kind:'reversal',reverse_key:`sale_items:${original.recordID}`}));}
  const productDeliveryIds=new Set(data.product_movements.filter(m=>m.kind==='consume').map(m=>m.service_delivery_id));
  const sorted=[...data.service_deliveries].filter(d=>!certificate.affected.has(d.sale_item_id)&&!productDeliveryIds.has(d.recordID)&&!productDeliveryIds.has(d.reverses_id)).sort((a,b)=>Date.parse(a.occurred_at)-Date.parse(b.occurred_at)||a.recordID.localeCompare(b.recordID));
  const cumulative=new Map(),recognizedValue=new Map();
  for(const delivery of sorted){const item=items.get(delivery.sale_item_id),sale=item&&sales.get(item.sale_id);requireThat(item&&sale,'DELIVERY_SALE_REQUIRED','Оказание должно иметь исходную проданную позицию',409,{deliveryId:delivery.recordID});
   if(delivery.reverses_id){const original=deliveries.get(delivery.reverses_id),amount=amountByDelivery.get(delivery.reverses_id);requireThat(original&&amount!==undefined&&original.sale_item_id===delivery.sale_item_id&&q(original.quantity)===q(delivery.quantity),'INVALID_DELIVERY_REVERSAL','Сторно должно полностью повторять исходное оказание');requireThat(!all.some(x=>x.reverse_key===`service_deliveries:${delivery.reverses_id}`),'DUPLICATE_DELIVERY_REVERSAL','Оказание уже сторнировано');const key=`${item.recordID}:${original.service_id}`;cumulative.set(key,(cumulative.get(key)??0n)-q(original.quantity));recognizedValue.set(key,(recognizedValue.get(key)??0n)-amount);add(ordinary('service_deliveries',delivery,sale,item,-amount,delivery.occurred_at,revenueBranch(policy,sale,delivery),{kind:'reversal',reverse_key:`service_deliveries:${original.recordID}`}));continue;}
   const parts=itemUnits(item,policy,data).filter(u=>u.service_id===delivery.service_id&&!u.money);requireThat(parts.length===1,'DELIVERY_ALLOCATION_MISSING','Для оказания требуется единственная зафиксированная стоимость услуги в пакете');const part=parts[0],total=q(part.quantity),key=`${item.recordID}:${delivery.service_id}`,before=cumulative.get(key)??0n,after=before+q(delivery.quantity);requireThat(total>0n&&after<=total,'DELIVERY_EXCEEDS_SOLD','Оказано больше проданного количества');const amount=roundDivide(part.amount*after,total)-(recognizedValue.get(key)??0n);cumulative.set(key,after);recognizedValue.set(key,(recognizedValue.get(key)??0n)+amount);amountByDelivery.set(delivery.recordID,amount);add(ordinary('service_deliveries',delivery,sale,item,amount,delivery.occurred_at,revenueBranch(policy,sale,delivery)));
  }
 }else{
  const allocations=byId(data.payment_allocations);for(const allocation of data.payment_allocations){const movement=money.get(allocation.money_movement_id),due=receivables.get(allocation.receivable_id),item=due&&items.get(due.sale_item_id),sale=item&&sales.get(item.sale_id);requireThat(movement&&due&&item&&sale,'PAYMENT_ALLOCATION_SOURCE_MISSING','Нет полного основания зачёта оплаты');requireClientBalanceAllocation(movement);if(allocation.reverses_id){const original=allocations.get(allocation.reverses_id);requireThat(original&&original.receivable_id===allocation.receivable_id,'INVALID_ALLOCATION_REVERSAL','Сторно зачёта не соответствует обязательству');}else requireThat(movement.kind==='receipt','RECEIPT_REQUIRED','Зачёт выручки должен опираться на поступление');const sign=allocation.reverses_id?-1n:1n;add(ordinary('payment_allocations',allocation,sale,item,sign*integer(allocation.amount_minor),allocation.allocated_at,revenueBranch(policy,sale,null,movement),allocation.reverses_id?{kind:'reversal',reverse_key:`payment_allocations:${allocation.reverses_id}`}:{ }));}
 }
 if(policy.expiry_treatment==='recognize_remainder')unsupported(policy.recognition_basis==='service_delivered','Признание остатка при истечении поддерживается только для учёта по оказанию');
 if(policy.recognition_basis==='service_delivered'){
  const movementAmounts=new Map(),unitUsed=new Map(),unitUsedValue=new Map(),movements=byId(data.product_movements),restored=new Set();
  for(const move of [...data.product_movements].sort((a,b)=>Date.parse(a.occurred_at)-Date.parse(b.occurred_at)||a.recordID.localeCompare(b.recordID))){
   if(move.kind==='issue'||certificate.productMovementIds.has(move.recordID))continue;
   if(opening.units.has(move.unit_id))continue;
   const unit=data.client_product_units.find(u=>u.recordID===move.unit_id),product=unit&&data.client_products.find(x=>x.recordID===unit.client_product_id),item=product&&items.get(product.sale_item_id),sale=item&&sales.get(item.sale_id);
   requireThat(unit&&item&&sale&&unit.allocated_revenue_minor!==undefined,'PRODUCT_ACCOUNTING_SOURCE_MISSING','Нет зафиксированной стоимости продукта');
   const original=move.reverses_id&&movements.get(move.reverses_id),delivery=deliveries.get(move.service_delivery_id??original?.service_delivery_id);
   const total=unit.unit_kind==='money'?integer(unit.issued_minor):q(unit.issued_quantity),delta=unit.unit_kind==='money'?integer(move.amount_minor):q(move.quantity),before=unitUsed.get(unit.recordID)??0n;
   requireThat(total>0n,'PRODUCT_ACCOUNTING_SOURCE_MISSING','Нулевой объём выданной единицы');
   if(move.kind==='restore'){
    requireThat(original&&original.kind==='consume'&&original.unit_id===move.unit_id&&!restored.has(original.recordID)&&movementAmounts.has(original.recordID),'INVALID_PRODUCT_REVERSAL','Восстановление должно ссылаться на единственное исходное списание');
    requireThat(delta===(unit.unit_kind==='money'?integer(original.amount_minor):q(original.quantity))&&before>=delta,'INVALID_PRODUCT_REVERSAL','Количество восстановления не совпадает с исходным списанием');
    restored.add(original.recordID);unitUsed.set(unit.recordID,before-delta);unitUsedValue.set(unit.recordID,(unitUsedValue.get(unit.recordID)??0n)-movementAmounts.get(original.recordID));add(ordinary('product_movements',move,sale,item,-movementAmounts.get(original.recordID),move.occurred_at,revenueBranch(policy,sale,delivery),{kind:'reversal',reverse_key:`product_movements:${original.recordID}`}));continue;
   }
   requireThat(['consume','cancel','expire'].includes(move.kind),'INVALID_PRODUCT_MOVEMENT','Неизвестное движение продукта');const after=before+delta;requireThat(delta>=0n&&after<=total,'PRODUCT_QUANTITY_EXCESS','Движения превышают выданный объём');
   const amount=roundDivide(integer(unit.allocated_revenue_minor)*after,total)-(unitUsedValue.get(unit.recordID)??0n);unitUsed.set(unit.recordID,after);unitUsedValue.set(unit.recordID,(unitUsedValue.get(unit.recordID)??0n)+amount);movementAmounts.set(move.recordID,amount);
   if(move.kind==='consume'){requireThat(delivery,'DELIVERY_REQUIRED','Списание продукта должно иметь факт оказания');add(ordinary('product_movements',move,sale,item,amount,delivery.occurred_at,revenueBranch(policy,sale,delivery)));}
   else if(move.kind==='expire'&&policy.expiry_treatment==='recognize_remainder')add(ordinary('product_movements',move,sale,item,amount,move.occurred_at,revenueBranch(policy,sale)));
  }
 }
 for(const entry of certificate.entries)add(entry);
 for(const expense of data.expenses.filter(e=>e.state==='posted')){
  if(policy.expense_recognition_json.basis==='incurred'){unsupported(policy.branch_recognition_json.expense==='expense','Для начисленного расхода нужен филиал expense');add({key:`expenses:${expense.recordID}`,kind:'expense',source_entity:'expenses',source_record_id:expense.recordID,branch_id:expense.branch_id,amount_minor:expense.amount_minor,recognized_at:expense.incurred_at});}
  else for(const movement of data.money_movements.filter(m=>m.state==='posted'&&m.kind==='expense'&&m.expense_id===expense.recordID)){const branch=policy.branch_recognition_json.expense==='expense'?expense.branch_id:movement.cash_branch_id;add({key:`money_movements:${movement.recordID}`,kind:movement.reverses_id?'reversal':'expense',source_entity:'money_movements',source_record_id:movement.recordID,branch_id:branch,amount_minor:(movement.reverses_id?-1n:1n)*integer(movement.amount_minor),recognized_at:movement.occurred_at,reverse_key:movement.reverses_id?`money_movements:${movement.reverses_id}`:undefined});}
 }
 const entries=all.filter(x=>inPeriod(x.recognized_at,p)&&visible(x,branches));
 requireThat(new Set(entries.map(x=>x.key)).size===entries.length,'DUPLICATE_ACCOUNTING_FACT','Один факт попал в расчёт дважды');
 return{entries,coverageIssues,totalsMeaning:'proven_financial_basis_only',totals:{revenue_minor:sum(entries.filter(x=>x.kind==='revenue'||(x.kind==='reversal'&&!['money_movements','expenses'].includes(x.source_entity)))).toString(),expense_minor:sum(entries.filter(x=>x.kind==='expense'||(x.kind==='reversal'&&['money_movements','expenses'].includes(x.source_entity)))).toString()},source:stable(data)};
}

async function accountingContext(tx,actor,r,{allowDraft=false,policyOverride}={}){
 const p=period(r),branches=allowedBranches(actor,r),policy=await reportPolicy(tx,'accounting_policies',policyOverride??r.policyId,p,{allowDraft});checkAccountingPolicy(policy);
 if(!tx.query){const data=await snapshot(tx,ACCOUNTING_SOURCES);return{p,branches,policy,plan:buildAccountingPlan(data,policy,p,branches)};}
 const entryStore=await ReportSpool.create(tx),totals={revenue_minor:'0',expense_minor:'0'},coverageIssues=[];let coverageCount=0;
 const collect=async data=>{const part=buildAccountingPlan(data,policy,p,branches);await entryStore.add(part.entries);const coverage=await entryStore.add(part.coverageIssues,{category:'issue',key:x=>`${x.code}/${x.entity}/${x.id}`});coverageCount+=coverage.count;coverageIssues.push(...coverage.sample.slice(0,Math.max(0,REPORT_RESPONSE_LIMIT-coverageIssues.length)));entryStore.source(part.source);for(const key of Object.keys(totals))totals[key]=(integer(totals[key])+integer(part.totals[key])).toString();};
 const empty=()=>Object.fromEntries(ACCOUNTING_SOURCES.map(handle=>[handle,[]]));
 for await(const clientIds of reportClientBatches(tx,p))await collect({...empty(),...await loadClientReportBatch(tx,ACCOUNTING_SOURCES.filter(h=>h!=='expenses'),clientIds)});
 for await(const data of reportExpenseBatches(tx,p))await collect({...empty(),...data});
 return{p,branches,policy,plan:{entryStore,totals,coverageCount,coverageIssues,totalsMeaning:'proven_financial_basis_only',source:entryStore.watermark()}};
}
async function persistAccounting(tx,actor,r,context){
 const{p,branches,policy,plan}=context,store=plan.entryStore,mapping=new Map();
 const coverageCount=plan.coverageCount??plan.coverageIssues?.length??0,coverageIssues=plan.coverageIssues??[];
 requireThat(mode(r)!=='activate'||coverageCount===0,'SOURCE_PRODUCT_FINANCIAL_COVERAGE_REQUIRED','Нельзя активировать финансовый расчёт с неподтверждённым основанием исходных списаний',409,{coverageCount,coverageIssues:coverageIssues.slice(0,REPORT_RESPONSE_LIMIT)});
 const count=store?.count??plan.entries.length;
 const run=await calculationRun(tx,actor,'accounting',p,scopeOf(r,branches,{policyKey:policy.policy_key}),{[policy.recordID]:policySnapshot(policy)},plan.source,{totals:plan.totals,entry_count:count,totalsMeaning:plan.totalsMeaning,coverageCount,coverageIssues:coverageIssues.slice(0,REPORT_RESPONSE_LIMIT),coverageIssuesTruncated:coverageCount>coverageIssues.length,...(store?{issue_storage:'epilaniya_report_trace'}:{})},{activate:mode(r)==='activate'});
 const output=[];
 const memoryBatches=async function*(){for(const reverse of [false,true]){const ordered=plan.entries.filter(entry=>Boolean(entry.reverse_key)===reverse);for(let offset=0;offset<ordered.length;offset+=500)yield ordered.slice(offset,offset+500);}};
 for await(const batch of store?store.batches():memoryBatches()){
  const originals=store?await store.originals(batch.map(entry=>entry.reverse_key).filter(Boolean)):mapping;
  const values=[];
  for(const entry of batch){const{key,reverse_key,...fields}=entry;let reverseId=reverse_key?originals.get(reverse_key):undefined;
   if(reverse_key&&!reverseId){const split=reverse_key.indexOf(':'),old=await rows(tx,'accounting_entries',{where:{source_entity:reverse_key.slice(0,split),source_record_id:reverse_key.slice(split+1),accounting_policy_id:policy.recordID}});requireThat(old.length,'ORIGINAL_ACCOUNTING_REQUIRED','Сначала рассчитайте период исходного факта возврата',409,{source:reverse_key});reverseId=old.at(-1).recordID;}
   values.push({...fields,accounting_policy_id:policy.recordID,calculation_run_id:run.recordID,reverses_id:reverseId,dedupe_key:`${run.recordID}/${key}`});
  }
  // The in-memory test adapter retains sequential creation; production uses the
  // same validators with references resolved once per immutable output batch.
  const created=store?await insertReportRows(tx,'accounting_entries',values):await Promise.all(values.map(value=>tx.create('accounting_entries',value)));
  if(store)await store.rememberBatch(created.map((row,index)=>({key:batch[index].key,id:row.recordID})));
  else created.forEach((row,index)=>mapping.set(batch[index].key,row.recordID));
  output.push(...created.slice(0,Math.max(0,REPORT_RESPONSE_LIMIT-output.length)));
 }
 if(store)await store.saveIssues(tx.networkId,run.recordID);
 return{run,entries:output,entryCount:count,entriesTruncated:count>output.length,totals:plan.totals,totalsMeaning:plan.totalsMeaning,coverageCount,coverageIssues:coverageIssues.slice(0,REPORT_RESPONSE_LIMIT),coverageIssuesTruncated:coverageCount>coverageIssues.length};
}
export async function accounting(tx,actor,r){mode(r);await tx.lock(`reporting:${tx.networkId}`);return persistAccounting(tx,actor,r,await accountingContext(tx,actor,r));}

const ATTRIBUTION_SOURCES=['certificate_allocations','clients','channels','touchpoints','sales','sale_items','refunds','refund_items','money_movements','receivables','payment_allocations','accounting_entries','calculation_runs','visits','lifecycle_states','service_deliveries','product_movements','client_product_units','client_products','source_package_snapshots','import_runs'];
function checkAttributionPolicy(policy,channels){
 unsupported(['first_client_source','sale_source','weighted_touches'].includes(policy.method),'Неизвестная модель источников');
 unsupported(['keep_direct','last_known_nondirect'].includes(policy.direct_treatment),'Укажите правило прямых обращений');
 unsupported(policy.refund_treatment_json?.method==='original','Возврат должен сохранять источники исходной продажи');
 const purposes=policy.eligible_touchpoints_json?.purposes;
 requireThat(Array.isArray(purposes)&&purposes.length&&purposes.every(p=>['acquisition','reactivation','service'].includes(p)),'TOUCHPOINT_RULE_REQUIRED','Задайте допустимые назначения касаний');
 const unknown=channels.find(c=>c.recordID===String(policy.unknown_treatment_json?.channel_id));
 requireThat(unknown?.is_unknown===true,'UNKNOWN_CHANNEL_REQUIRED','Укажите существующий канал с признаком «Неизвестно»');
 if(policy.method==='weighted_touches'||policy.direct_treatment==='last_known_nondirect')requireThat(policy.lookback_days!==undefined&&integer(policy.lookback_days)>=0n,'LOOKBACK_REQUIRED','Задайте неотрицательный период касаний');
 if(policy.method==='weighted_touches')unsupported(['equal','position','explicit'].includes(policy.weights_json?.mode),'Укажите equal, position или explicit для весов касаний');
 return unknown.recordID;
}
export function attributionWeights(policy,{client,sale,sourceAnchor,occurredAt,touchpoints,channels}){
 const unknown=checkAttributionPolicy(policy,channels),channelMap=byId(channels),anchor=sourceAnchor?.occurredAt??sale?.sold_at??occurredAt;
 const earliest=policy.lookback_days===undefined?-Infinity:Date.parse(anchor)-Number(integer(policy.lookback_days))*86400000;
 let touches=touchpoints.filter(t=>t.client_id===client?.recordID&&policy.eligible_touchpoints_json.purposes.includes(t.purpose)&&Date.parse(t.occurred_at)<=Date.parse(anchor)&&Date.parse(t.occurred_at)>=earliest).sort((a,b)=>Date.parse(a.occurred_at)-Date.parse(b.occurred_at)||a.recordID.localeCompare(b.recordID));
 let selected;
 if(policy.method==='first_client_source')selected=client?.first_source_id;
 if(policy.method==='sale_source')selected=sourceAnchor?.sourceChannelId??sale?.source_id;
 if(policy.method!=='weighted_touches'){
  if(selected&&policy.direct_treatment==='last_known_nondirect'&&channelMap.get(selected)?.is_direct)selected=[...touches].reverse().find(t=>!channelMap.get(t.channel_id)?.is_direct&&!channelMap.get(t.channel_id)?.is_unknown)?.channel_id??selected;
  requireThat(!selected||channelMap.has(selected),'SOURCE_CHANNEL_MISSING','Исходный канал больше не существует');
  return[{channel_id:selected??unknown,weight_bps:'10000',touchpoint_ids:[]}];
 }
 if(policy.direct_treatment==='last_known_nondirect'&&touches.some(t=>channelMap.has(t.channel_id)&&!channelMap.get(t.channel_id).is_direct&&!channelMap.get(t.channel_id).is_unknown))touches=touches.filter(t=>!channelMap.get(t.channel_id)?.is_direct&&!channelMap.get(t.channel_id)?.is_unknown);
 if(!touches.length)return[{channel_id:unknown,weight_bps:'10000',touchpoint_ids:[]}];
 for(const t of touches)requireThat(channelMap.has(t.channel_id),'SOURCE_CHANNEL_MISSING','Канал касания не существует');
 let weights;
 if(policy.weights_json.mode==='equal')weights=allocate(10000n,touches.map(()=>1n));
 else if(policy.weights_json.mode==='position'){
  const first=integer(policy.weights_json.first_bps),last=integer(policy.weights_json.last_bps);requireThat(first>=0n&&last>=0n&&first+last<=10000n,'INVALID_ATTRIBUTION_WEIGHTS','Некорректные доли первого и последнего касания');
  if(touches.length===1)weights=[10000n];else if(touches.length===2)weights=allocate(10000n,[first,last]);else weights=[first,...allocate(10000n-first-last,touches.slice(1,-1).map(()=>1n)),last];
 }else{
  const configured=policy.weights_json.touchpoint_weights;requireThat(Array.isArray(configured)&&configured.length===touches.length&&new Set(configured.map(x=>String(x.touchpoint_id))).size===touches.length,'INVALID_ATTRIBUTION_WEIGHTS','Явные веса должны покрывать каждое касание ровно один раз');
  const map=new Map(configured.map(x=>[String(x.touchpoint_id),integer(x.weight_bps)]));weights=touches.map(t=>{requireThat(map.has(t.recordID),'INVALID_ATTRIBUTION_WEIGHTS','Не найден вес касания');return map.get(t.recordID);});requireThat(weights.every(x=>x>=0n)&&weights.reduce((a,b)=>a+b,0n)===10000n,'INVALID_ATTRIBUTION_WEIGHTS','Сумма весов должна быть 10000');
 }
 const grouped=new Map();touches.forEach((t,i)=>{const g=grouped.get(t.channel_id)??{channel_id:t.channel_id,weight:0n,touchpoint_ids:[]};g.weight+=weights[i];g.touchpoint_ids.push(t.recordID);grouped.set(t.channel_id,g);});return[...grouped.values()].map(g=>({channel_id:g.channel_id,weight_bps:g.weight.toString(),touchpoint_ids:g.touchpoint_ids}));
}
function deliveryItemId(data,delivery){if(delivery?.sale_item_id)return delivery.sale_item_id;const move=data.product_movements.find(m=>m.service_delivery_id===delivery?.recordID&&m.kind==='consume'),unit=move&&data.client_product_units.find(u=>u.recordID===move.unit_id),product=unit&&data.client_products.find(p=>p.recordID===unit.client_product_id);return product?.sale_item_id;}
function saleForAccounting(data,entry){const items=byId([...(data.sale_items??[]),...(data.certificate_dependencies?.sale_items??[])]),sales=byId([...(data.sales??[]),...(data.certificate_dependencies?.sales??[])]);if(entry.certificate_origin_sale_id)return sales.get(entry.certificate_origin_sale_id);if(entry.source_entity==='certificate_recognition'&&entry.certificate_component?.startsWith('coverage/'))return null;let item=items.get(entry.sale_item_id);if(!item&&entry.source_entity==='sale_items')item=items.get(entry.source_record_id);return item&&sales.get(item.sale_id);}
function makeAttributionFacts(data,r,p,branches){
 const sales=byId(data.sales.filter(s=>s.state==='posted')),items=byId(data.sale_items),clients=byId([...(data.clients??[]),...(data.certificate_dependencies?.clients??[])]),refunds=byId(data.refunds.filter(f=>f.state==='posted')),receivables=byId(data.receivables),facts=[];
 if(['cash','debt'].includes(r.basis)){const movements=byId(data.money_movements);for(const allocation of data.payment_allocations){const movement=movements.get(allocation.money_movement_id);if(movement)requireClientBalanceAllocation(movement);}}
 const add=(source,record,amount,occurredAt,sale,clientId,branchId)=>{if(inPeriod(occurredAt,p)&&visible({branch_id:branchId},branches))facts.push({source_entity:source,source_record_id:record.recordID,amount:integer(amount),occurred_at:occurredAt,sale,client:clients.get(clientId??sale?.client_id),branch_id:branchId??sale?.branch_id,sourceAnchor:record.certificate_source_anchor_json});};
 if(r.basis==='sales'){
  for(const sale of sales.values())add('sales',sale,sale.total_minor,sale.sold_at,sale,sale.client_id,sale.branch_id);
  for(const refund of refunds.values()){const sale=sales.get(refund.sale_id);requireThat(sale,'REFUND_SOURCE_MISSING','Не найдена исходная продажа');add('refunds',refund,-integer(refund.refund_minor)-integer(refund.cancel_obligation_minor)-integer(refund.certificate_restored_minor??0)-integer(refund.bonus_restored_minor??0),refund.approved_at??refund.requested_at,sale,refund.client_id,refund.branch_id);}
 }else if(r.basis==='cash'){
  for(const movement of data.money_movements.filter(m=>m.state==='posted'&&['receipt','refund'].includes(m.kind))){
   if(!affectsClientBalance(movement)){add('money_movements',movement,(movement.kind==='receipt'?1n:-1n)*integer(movement.amount_minor),movement.occurred_at,null,movement.client_id,movement.cash_branch_id);continue;}
   if(movement.kind==='refund'){const refund=[...refunds.values()].find(f=>f.money_movement_id===movement.recordID),sale=sales.get(movement.sale_id??refund?.sale_id);requireThat(sale,'REFUND_SOURCE_MISSING','Возврат денег должен иметь исходную продажу');add('money_movements',movement,-integer(movement.amount_minor),movement.occurred_at,sale,movement.client_id,movement.cash_branch_id);continue;}
   const parts=new Map();for(const allocation of data.payment_allocations.filter(a=>a.money_movement_id===movement.recordID&&!a.reverses_id&&Date.parse(a.allocated_at)<Date.parse(p.end))){const due=receivables.get(allocation.receivable_id),item=due&&items.get(due.sale_item_id),sale=item&&sales.get(item.sale_id);requireThat(sale,'PAYMENT_ALLOCATION_SOURCE_MISSING','У зачёта нет продажи');const part=parts.get(sale.recordID)??{sale,amount:0n};part.amount+=integer(allocation.amount_minor);parts.set(sale.recordID,part);}
   const allocated=[...parts.values()].reduce((s,x)=>s+x.amount,0n),total=integer(movement.amount_minor);requireThat(allocated<=total,'OVERALLOCATED_PAYMENT','Зачёты превышают исходное поступление');for(const part of parts.values())add('money_movements',movement,part.amount,movement.occurred_at,part.sale,movement.client_id,movement.cash_branch_id);if(allocated<total)add('money_movements',movement,total-allocated,movement.occurred_at,null,movement.client_id,movement.cash_branch_id);
  }
 }else if(r.basis==='debt'){
  for(const item of data.sale_items){const sale=sales.get(item.sale_id);if(!sale||Date.parse(sale.sold_at)>=Date.parse(p.end))continue;const dues=data.receivables.filter(d=>d.sale_item_id===item.recordID),dueIds=new Set(dues.map(d=>d.recordID));const allocations=data.payment_allocations.filter(a=>dueIds.has(a.receivable_id)&&Date.parse(a.allocated_at)<Date.parse(p.end));const paid=allocations.reduce((s,a)=>s+(a.reverses_id?-1n:1n)*integer(a.amount_minor),0n);const cancelled=data.refund_items.filter(f=>f.sale_item_id===item.recordID&&refunds.has(f.refund_id)&&Date.parse(refunds.get(f.refund_id).approved_at??refunds.get(f.refund_id).requested_at)<Date.parse(p.end)).reduce((s,f)=>s+integer(f.refund_minor)+integer(f.cancel_obligation_minor)+integer(f.certificate_restored_minor??0)+integer(f.bonus_restored_minor??0),0n);const covered=(data.certificate_allocations??[]).filter(a=>dueIds.has(a.receivable_id)&&Date.parse(a.allocated_at)<Date.parse(p.end)).reduce((n,a)=>n+(a.reverses_id?-1n:1n)*integer(a.amount_minor),0n);const bonus=(data.bonus_allocations??[]).filter(a=>dueIds.has(a.receivable_id)&&Date.parse(a.effective_at)<Date.parse(p.end)).reduce((n,a)=>n+(a.reverses_id?-1n:1n)*integer(a.amount_minor),0n);const debt=sum(dues,'amount_minor')-paid-covered-bonus-cancelled;requireThat(debt>=0n,'NEGATIVE_RECEIVABLE','Исторический остаток обязательства отрицателен');add('sale_items',item,debt,new Date(Date.parse(p.end)-1).toISOString(),sale,sale.client_id,sale.branch_id);}
 }else if(r.basis==='revenue'){
  requireThat(r.accountingRunId,'ACCOUNTING_RUN_REQUIRED','Выберите активный расчёт выручки');const run=data.calculation_runs.find(x=>x.recordID===String(r.accountingRunId));requireThat(run?.kind==='accounting'&&run.state==='succeeded'&&run.activated_at&&!data.calculation_runs.some(x=>x.supersedes_id===run.recordID&&x.activated_at),'ACCOUNTING_RUN_NOT_ACTIVE','Расчёт выручки не активен',409);requireThat(run.period_from===p.from&&run.period_to===p.to,'REPORT_PERIOD_MISMATCH','Периоды учёта и атрибуции различаются');
  for(const entry of data.accounting_entries.filter(e=>e.calculation_run_id===run.recordID&&(e.kind==='revenue'||(e.kind==='reversal'&&e.client_id)))){const sale=saleForAccounting(data,entry);const anchor=entry.certificate_source_anchor_json;requireThat(sale||anchor&&typeof anchor.originalBuyerClientId==='string'&&typeof anchor.sourceChannelId==='string'&&/^[a-f0-9]{64}$/.test(anchor.proofSHA256??'')&&Number.isFinite(Date.parse(anchor.occurredAt)),'ACCOUNTING_SALE_REQUIRED','Начисление должно иметь исходную продажу или доказанную исходную атрибуцию');add('accounting_entries',entry,entry.amount_minor,entry.recognized_at,sale,anchor?.originalBuyerClientId??entry.client_id,entry.branch_id);}
 }else unsupported(false,'Выберите основу sales, cash, revenue или debt');
 return facts;
}
export function buildAttributionPlan(data,policies,r,p,branches){
 const facts=makeAttributionFacts(data,r,p,branches),entries=[],trace=[];
 const attendedStates=new Set(data.lifecycle_states.filter(s=>s.entity_kind==='visit'&&s.counts_as_attended).map(s=>s.recordID));
 for(const policy of policies){checkAttributionPolicy(policy,data.channels);const grouped=new Map();for(const fact of facts){
   const weights=attributionWeights(policy,{client:fact.client,sale:fact.sale,sourceAnchor:fact.sourceAnchor,occurredAt:fact.occurred_at,touchpoints:[...data.touchpoints,...(data.certificate_dependencies?.touchpoints??[])],channels:data.channels}),amounts=signedAllocate(fact.amount,weights.map(w=>integer(w.weight_bps)));
   const key=`${fact.source_entity}:${fact.source_record_id}`,group=grouped.get(key)??{fact,total:0n,channels:new Map(),sales:new Set(),touchpoints:new Set()};group.total+=fact.amount;if(fact.sale)group.sales.add(fact.sale.recordID);
   weights.forEach((w,i)=>{const channel=group.channels.get(w.channel_id)??{amount:0n,weight:0n,weighted:0n};channel.amount+=amounts[i];channel.weight+=integer(w.weight_bps);channel.weighted+=integer(w.weight_bps)*(fact.amount<0n?-fact.amount:fact.amount);group.channels.set(w.channel_id,channel);w.touchpoint_ids.forEach(id=>group.touchpoints.add(id));});grouped.set(key,group);
  }
  for(const [key,g] of grouped){const list=[...g.channels],weights=apportion(10000n,list.map(([,v])=>g.total===0n?v.weight:v.weighted));const clientSales=data.sales.filter(s=>s.state==='posted'&&s.client_id===g.fact.client?.recordID).sort((a,b)=>Date.parse(a.sold_at)-Date.parse(b.sold_at)||a.recordID.localeCompare(b.recordID));const clientVisits=data.visits.filter(v=>v.client_id===g.fact.client?.recordID&&attendedStates.has(v.state_id)&&Date.parse(v.starts_at)<=Date.parse(g.fact.sourceAnchor?.occurredAt??g.fact.sale?.sold_at??g.fact.occurred_at));
   list.forEach(([channel_id,value],i)=>entries.push({policy_id:policy.recordID,source_entity:g.fact.source_entity,source_record_id:g.fact.source_record_id,client_id:g.fact.client?.recordID,channel_id,weight_bps:weights[i].toString(),amount_minor:value.amount.toString(),branch_id:g.fact.branch_id,occurred_at:g.fact.occurred_at,visit_ordinal:String(clientVisits.length),is_repeat_sale:g.sales.size>0&&[...g.sales].every(s=>clientSales[0]?.recordID!==s)}));trace.push({policy_id:policy.recordID,fact:key,source_sales:[...g.sales],source_touchpoints:[...g.touchpoints],amount_minor:g.total.toString()});
  }
 }
 const totals=Object.fromEntries(policies.map(policy=>[policy.recordID,sum(entries.filter(e=>e.policy_id===policy.recordID)).toString()]));for(const total of Object.values(totals))requireThat(integer(total)===facts.reduce((s,f)=>s+f.amount,0n),'ATTRIBUTION_TOTAL_MISMATCH','Сумма источников не совпала с исходными фактами');return{entries,totals,trace,source:stable({...data,calculation_runs:data.calculation_runs.filter(x=>x.recordID===String(r.accountingRunId??'')),accounting_entries:data.accounting_entries.filter(x=>x.calculation_run_id===String(r.accountingRunId??''))})};
}
async function attributionContext(tx,actor,r,{allowDraft=false,policyOverrides}={}){
 const p=period(r),branches=allowedBranches(actor,r),ids=policyOverrides??r.policyIds;
 requireThat(Array.isArray(ids)&&ids.length&&new Set(ids.map(String)).size===ids.length,'ATTRIBUTION_POLICIES_REQUIRED','Выберите разные версии моделей');
 const policies=[];for(const id of ids)policies.push(await reportPolicy(tx,'attribution_policies',id,p,{allowDraft}));
 if(!tx.query){const data=await snapshot(tx,ATTRIBUTION_SOURCES);return{p,branches,policies,plan:buildAttributionPlan(data,policies,r,p,branches)};}
 const shared={channels:await rows(tx,'channels'),lifecycle_states:await rows(tx,'lifecycle_states'),calculation_runs:[]};
 if(r.accountingRunId){const run=await tx.get('calculation_runs',r.accountingRunId);requireRecord(actor,run);shared.calculation_runs=[run,...await rows(tx,'calculation_runs',{where:{supersedes_id:run.recordID}})];}
 // Validate even an empty period and freeze reference data once per calculation.
 const empty=Object.fromEntries(ATTRIBUTION_SOURCES.map(handle=>[handle,[]]));
 buildAttributionPlan({...empty,...shared},policies,r,p,branches);
 const entryStore=await ReportSpool.create(tx),totals=Object.fromEntries(policies.map(policy=>[policy.recordID,'0']));entryStore.source(shared);
 const handles=ATTRIBUTION_SOURCES.filter(handle=>!Object.hasOwn(shared,handle)&&handle!=='accounting_entries');
 for await(const clientIds of reportClientBatches(tx,p,{debt:r.basis==='debt',accountingRunId:r.accountingRunId})){
  const data={...shared,accounting_entries:[],...await loadClientReportBatch(tx,handles,clientIds)};
  if(r.basis==='debt')data.bonus_allocations=await readBonusAllocations(tx,{receivableIds:data.receivables.map(row=>row.recordID)});
  if(r.accountingRunId)data.accounting_entries=(await loadClientReportBatch(tx,['accounting_entries'],clientIds,{whereByHandle:{accounting_entries:{calculation_run_id:String(r.accountingRunId)}}})).accounting_entries;
  const part=buildAttributionPlan(data,policies,r,p,branches);
  await entryStore.add(part.entries,{key:row=>`${row.policy_id}/${row.source_entity}/${row.source_record_id}/${row.channel_id}`});
  await entryStore.add(part.trace,{category:'trace',key:row=>`${row.policy_id}/${row.fact}`});
  entryStore.source(part.source);
  for(const key of Object.keys(totals))totals[key]=(integer(totals[key])+integer(part.totals[key])).toString();
 }
 if(r.basis==='cash')for await(const movements of unassignedReportMoney(tx,p)){
  const data={...empty,...shared,money_movements:movements,payment_allocations:await rows(tx,'payment_allocations',{where:{money_movement_id:movements.map(move=>move.recordID)}})};
  const part=buildAttributionPlan(data,policies,r,p,branches);
  await entryStore.add(part.entries,{key:row=>`${row.policy_id}/${row.source_entity}/${row.source_record_id}/${row.channel_id}`});await entryStore.add(part.trace,{category:'trace',key:row=>`${row.policy_id}/${row.fact}`});entryStore.source(part.source);
  for(const key of Object.keys(totals))totals[key]=(integer(totals[key])+integer(part.totals[key])).toString();
 }
 return{p,branches,policies,plan:{entryStore,totals,source:entryStore.watermark()}};
}
async function persistAttribution(tx,actor,r,context){
 const{p,branches,policies,plan}=context,store=plan.entryStore,count=store?.count??plan.entries.length;
 const run=await calculationRun(tx,actor,'attribution',p,scopeOf(r,branches,{basis:r.basis,policyKeys:policies.map(p=>p.policy_key).sort(),accountingRunId:r.accountingRunId??null}),Object.fromEntries(policies.map(p=>[p.recordID,policySnapshot(p)])),plan.source,{totals:plan.totals,...(store?{trace_storage:'epilaniya_report_trace',trace_count:store.traceCount}:{trace:plan.trace}),entry_count:count},{activate:mode(r)==='activate'});
 const entries=[];if(store){for await(const batch of store.batches()){const created=await insertReportRows(tx,'attribution_entries',batch.map(entry=>({...entry,calculation_run_id:run.recordID})));entries.push(...created.slice(0,Math.max(0,REPORT_RESPONSE_LIMIT-entries.length)));}}else for(const entry of plan.entries)entries.push(await tx.create('attribution_entries',{...entry,calculation_run_id:run.recordID}));
 if(store)await store.saveTrace(tx.networkId,run.recordID);
 return{run,entries,entryCount:count,entriesTruncated:count>entries.length,totals:plan.totals};
}
export async function attribution(tx,actor,r){mode(r);await tx.lock(`reporting:${tx.networkId}`);return persistAttribution(tx,actor,r,await attributionContext(tx,actor,r));}

export async function analytics(tx,actor,r){
 const p=period(r),branches=allowedBranches(actor,r);await tx.lock(`reporting:${tx.networkId}`);
 requireThat(Array.isArray(r.metricIds)&&r.metricIds.length&&r.attributionRunId&&r.policyId,'ANALYTICS_INPUT_REQUIRED','Выберите метрики, расчёт и одну модель источников');
 const inputRun=await tx.get('calculation_runs',r.attributionRunId);requireRecord(actor,inputRun);
 const runs=await rows(tx,'calculation_runs',{where:{supersedes_id:inputRun.recordID}});requireThat(inputRun.kind==='attribution'&&inputRun.state==='succeeded'&&inputRun.activated_at&&!runs.some(x=>x.supersedes_id===inputRun.recordID&&x.activated_at),'ATTRIBUTION_RUN_NOT_ACTIVE','Расчёт атрибуции не активен',409);
 requireThat(inputRun.period_from===p.from&&inputRun.period_to===p.to,'REPORT_PERIOD_MISMATCH','Периоды аналитики и атрибуции различаются');
 requireThat(inputRun.policy_versions_json?.[String(r.policyId)],'ATTRIBUTION_MODEL_MISMATCH','Выбранной модели нет в расчёте');
 const policy=inputRun.policy_versions_json[String(r.policyId)];
 const metrics=[];for(const id of r.metricIds){const metric=await tx.get('analytics_metrics',id);requireThat(metric.active,'METRIC_DISABLED','Метрика отключена');requireThat(metric.basis===inputRun.scope_json.basis,'METRIC_BASIS_MISMATCH','Метрика и атрибуция используют разные финансовые основания');const expectedDate={sales:'sale_date',cash:'cash_date',revenue:'accrual_date',debt:'sale_date'}[metric.basis];unsupported(metric.period_basis===expectedDate,`Для ${metric.basis} поддержана дата ${expectedDate}`);unsupported(Array.isArray(metric.dimensions_json)&&metric.dimensions_json[0]==='channel'&&metric.dimensions_json.length<=2&&(!metric.dimensions_json[1]||metric.dimensions_json[1]==='branch'),'Поддержаны измерения channel и channel/branch');unsupported(metric.zero_denominator_json?.value===null,'Нулевой знаменатель должен давать null');unsupported(['required','optional'].includes(metric.required_data_json?.cost),'Укажите required или optional для данных затрат');requireThat(Array.isArray(metric.required_data_json.fields),'REQUIRED_METRIC_DATA','Задайте список обязательных переменных метрики');metrics.push(metric);}
 if(tx.query){
  const results=[],sources=[];
  for(const metric of metrics){
   const aggregate=await aggregateAnalytics(tx,{period:p,branches,runId:inputRun.recordID,policyId:r.policyId,policy,metric});sources.push({metricId:metric.recordID,...aggregate.source});
   const output=aggregate.groups.map(group=>{
    const variables=Object.fromEntries(['amount_minor','expenses_minor','leads','attended','clients','sales_count','repeat_sales_count'].map(key=>[key,group[key]]));
    for(const field of metric.required_data_json.fields)requireThat(Object.hasOwn(variables,field),'UNKNOWN_VARIABLE',`Неизвестная обязательная переменная ${field}`);
    let value=null,reason=null;if(metric.required_data_json.cost==='required'&&group.expense_count==='0')reason='MISSING_COST_DATA';else{try{value=evaluateFormula(metric.formula_json,variables).toString();}catch(error){if(error instanceof DomainError&&error.code==='DIVISION_BY_ZERO')reason='ZERO_DENOMINATOR';else throw error;}}
    const counts={facts:group.fact_count,expenses:group.expense_count,leads:group.leads,visits:group.attended};
    return{channel_id:group.channel_id,branch_id:group.branch_id??undefined,value,reason,variables,details:{facts:group.facts,expense_ids:group.expense_ids,lead_ids:group.lead_ids,visit_ids:group.visit_ids},detailCounts:counts,detailsTruncated:Object.values(counts).some(count=>BigInt(count)>100n),formula:metric.formula_json};
   });
   results.push({metric_id:metric.recordID,code:metric.code,policy_id:String(r.policyId),basis:metric.basis,rows:output,total_minor:sum(output.map(row=>row.variables)).toString()});
  }
  const run=await calculationRun(tx,actor,'analytics',p,scopeOf(r,branches,{metricIds:r.metricIds.map(String).sort(),attributionRunId:inputRun.recordID,policyId:String(r.policyId)}),{metrics,attribution:inputRun.policy_versions_json},{sources,inputRun,metrics},{reports:results,data_as_of:now()},{activate:true});
  return{run,reports:results};
 }
 const source=await snapshot(tx,['attribution_entries','expenses','leads','visits','lifecycle_states','channels']);
 const entries=source.attribution_entries.filter(x=>x.calculation_run_id===inputRun.recordID&&x.policy_id===String(r.policyId)&&visible(x,branches));
 const attended=new Set(source.lifecycle_states.filter(s=>s.entity_kind==='visit'&&s.counts_as_attended).map(s=>s.recordID)),results=[];
 for(const metric of metrics){const splitBranch=metric.dimensions_json.includes('branch'),groups=new Map(),group=(channel,branch)=>{const key=`${channel}/${splitBranch?branch??'unassigned':'all'}`;if(!groups.has(key))groups.set(key,{channel_id:channel,branch_id:splitBranch?branch:undefined,amount:0n,expenses:0n,expenseIds:[],factIds:[],clientIds:new Set(),saleIds:new Set(),repeatIds:new Set(),leadIds:new Set(),visitIds:new Set()});return groups.get(key);};
  for(const entry of entries){const g=group(entry.channel_id,entry.branch_id);g.amount+=integer(entry.amount_minor);g.factIds.push({entity:entry.source_entity,id:entry.source_record_id});if(entry.client_id)g.clientIds.add(entry.client_id);if(entry.source_entity==='sales'){g.saleIds.add(entry.source_record_id);if(entry.is_repeat_sale)g.repeatIds.add(entry.source_record_id);}}
  for(const expense of source.expenses.filter(e=>e.state==='posted'&&inPeriod(e.incurred_at,p)&&visible(e,branches))){if(metric.required_data_json.expense_category_ids&&!metric.required_data_json.expense_category_ids.includes(expense.category_id))continue;const g=group(expense.channel_id??policy.unknown_treatment_json.channel_id,expense.branch_id);g.expenses+=integer(expense.amount_minor);g.expenseIds.push(expense.recordID);}
  for(const lead of source.leads.filter(e=>inPeriod(e.createdAt??e.created_at,p)&&visible(e,branches))){const g=group(lead.source_id??policy.unknown_treatment_json.channel_id,lead.branch_id);g.leadIds.add(lead.recordID);}
  for(const visit of source.visits.filter(v=>attended.has(v.state_id)&&inPeriod(v.starts_at,p)&&visible(v,branches))){const g=group(visit.source_id??policy.unknown_treatment_json.channel_id,visit.branch_id);g.visitIds.add(visit.recordID);}
  const output=[];for(const g of groups.values()){
   const variables={amount_minor:g.amount.toString(),expenses_minor:g.expenses.toString(),leads:String(g.leadIds.size),attended:String(g.visitIds.size),clients:String(g.clientIds.size),sales_count:String(g.saleIds.size),repeat_sales_count:String(g.repeatIds.size)};
   for(const field of metric.required_data_json.fields)requireThat(Object.hasOwn(variables,field),'UNKNOWN_VARIABLE',`Неизвестная обязательная переменная ${field}`);
   let value=null,reason=null;if(metric.required_data_json.cost==='required'&&!g.expenseIds.length)reason='MISSING_COST_DATA';else{try{value=evaluateFormula(metric.formula_json,variables).toString();}catch(e){if(e instanceof DomainError&&e.code==='DIVISION_BY_ZERO')reason='ZERO_DENOMINATOR';else throw e;}}
   output.push({channel_id:g.channel_id,branch_id:g.branch_id,value,reason,variables,details:{facts:g.factIds,expense_ids:g.expenseIds,lead_ids:[...g.leadIds],visit_ids:[...g.visitIds]},formula:metric.formula_json});
  }
  requireThat(output.reduce((s,x)=>s+integer(x.variables.amount_minor),0n)===sum(entries),'ANALYTICS_TOTAL_MISMATCH','Сумма каналов не совпала с моделью');results.push({metric_id:metric.recordID,code:metric.code,policy_id:String(r.policyId),basis:metric.basis,rows:output,total_minor:sum(entries).toString()});
 }
 const sourceSlice={...source,attribution_entries:entries,inputRun,metrics};const run=await calculationRun(tx,actor,'analytics',p,scopeOf(r,branches,{metricIds:r.metricIds.map(String).sort(),attributionRunId:inputRun.recordID,policyId:String(r.policyId)}),{metrics,attribution:inputRun.policy_versions_json},sourceSlice,{reports:results,data_as_of:now()},{activate:true});return{run,reports:results};
}

const CRM_PAYROLL_SHARED=['payroll_rules','payroll_scheme_rules','payroll_criteria','external_ids','retail_items','product_templates','service_offers','payroll_source_snapshots'];
const PAYROLL_SOURCES=['certificate_allocations','employees','employee_motivation','motivation_schemes','motivation_components','employee_targets','attendance_records','work_intervals','branches','services','sales','sale_items','refunds','refund_items','money_movements','payment_allocations','receivables','visits','lifecycle_states','service_deliveries','accounting_entries','calculation_runs','clients','channels','touchpoints','client_products','client_product_units','product_movements','source_package_snapshots','import_runs','visit_items',...CRM_PAYROLL_SHARED];
const PAYROLL_ALIAS_KINDS=['branches','employees','services','service_offers','retail_items','payroll_service_categories','payroll_goods_categories','visits','legacy_visits'];
async function payrollSnapshot(tx,handles){
 const result=await snapshot(tx,handles.filter(handle=>handle!=='external_ids'));
 if(handles.includes('payroll_source_snapshots')){
  result.payroll_source_facts=[];
  const snapshotIds=result.payroll_source_snapshots.filter(source=>isPayrollSourceTotalsSnapshot(source)||isPaidSourceFormat(source.source_format)).map(source=>source.recordID);
  const batchSize=tx.query?250:1;
  for(let offset=0;offset<snapshotIds.length;offset+=batchSize){
   const ids=snapshotIds.slice(offset,offset+batchSize), set=new Set(ids);
   const facts=await rows(tx,'payroll_source_facts',{where:{snapshot_id:tx.query?ids:ids[0]}});
   requireThat(facts.every(fact=>fact.network_id===tx.networkId&&set.has(fact.snapshot_id)),'NETWORK_FORBIDDEN','Исходный факт относится к другой сети или снимку',403);
   result.payroll_source_facts.push(...facts);
  }
 }
 if(handles.includes('external_ids'))result.external_ids=tx.query
  ?await rows(tx,'external_ids',{where:{source_system:'yclients',entity_kind:PAYROLL_ALIAS_KINDS}})
  :(await rows(tx,'external_ids')).filter(row=>row.source_system==='yclients'&&PAYROLL_ALIAS_KINDS.includes(row.entity_kind));
 // A WF-37 visit can have a synthetic external key. Inspect imported deliveries
 // network-wide: employee, branch and date may have changed since import.
 if(handles.includes('payroll_source_snapshots') && result.payroll_source_snapshots.some(s=>isPaidSourceFormat(s.source_format) && ['source','verified'].includes(s.status))){
  const visits=result.visits??await rows(tx,'visits'),deliveries=result.service_deliveries??await rows(tx,'service_deliveries');
  const delivered=new Set(deliveries.filter(d=>!d.reverses_id).map(d=>d.visit_id));
  const imported=visits.filter(v=>v.source_legacy_visit_id&&delivered.has(v.recordID));
  const archiveIds=[...new Set(imported.map(v=>v.source_legacy_visit_id))];
  const archives=[];for(const id of archiveIds){const archive=await tx.get('legacy_visits',id,{optional:true});if(archive)archives.push(archive);}
  const runs=imported.length?(result.import_runs??await rows(tx,'import_runs')):[];
  const validHash=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
  result.payroll_paid_imported_deliveries=imported.map(v=>{
   const found=archives.filter(a=>a.recordID===v.source_legacy_visit_id),archive=found[0];
   const originals=result.external_ids.filter(a=>a.source_system==='yclients'&&a.external_id===archive?.source_key&&['visits','legacy_visits'].includes(a.entity_kind));
   const original=originals.filter(a=>a.entity_kind==='legacy_visits'&&a.target_module==='legacy_visits'&&a.target_record_id===archive?.recordID);
   const native=originals.filter(a=>a.entity_kind==='visits'&&a.target_module==='visits'&&a.target_record_id===v.recordID);
   const verifiedRun=a=>runs.some(run=>run.recordID===a.import_run_id&&run.network_id===tx.networkId&&run.state==='succeeded'&&run.mode==='apply'&&run.approved_by&&run.source_system==='yclients'&&Array.isArray(run.source_files)&&run.source_files.length>0&&Object.values(run.source_checksums_json??{}).includes(archive?.source_file_sha256));
   const proven=found.length===1&&v.origin==='import'&&archive.network_id===tx.networkId&&v.network_id===tx.networkId&&archive.visit_id===v.recordID&&validHash(archive.source_key)&&validHash(archive.source_file_sha256)&&validHash(archive.content_hash)&&v.source_key===archive.source_key&&v.source_file_sha256===archive.source_file_sha256&&v.source_content_hash===archive.content_hash&&original.length===1&&native.length===1&&originals.length===2&&original[0].source_tenant===native[0].source_tenant&&verifiedRun(original[0])&&verifiedRun(native[0])&&result.external_ids.filter(a=>a.source_system==='yclients'&&a.entity_kind==='branches'&&a.external_id===original[0].source_tenant&&a.target_module==='branches'&&a.target_record_id===archive.branch_id).length===1;
   return{originalBranchId:proven?archive.branch_id:null,originalTenant:proven?original[0].source_tenant:null,aliases:result.external_ids.filter(a=>a.entity_kind==='visits'&&a.target_module==='visits'&&a.target_record_id===v.recordID&&/^\d+$/.test(a.external_id??'')).map(a=>({tenant:a.source_tenant,id:a.external_id}))};
  });
 }
 return result;
}
function serviceCommissionOptions(component){
 const eligibility=component.eligibility_json??{},attended=eligibility.attended_service_only,rates=eligibility.service_category_rates_bps;
 if(attended===undefined&&rates===undefined)return null;
 unsupported(component.basis==='recognized_revenue'&&component.calculation==='percentage'&&component.credit_employee_rule_json?.role==='performer','Ставки категорий и условие явки доступны только для процента исполнителя по признанной выручке');
 unsupported(attended===undefined||attended===true,'attended_service_only допускает только true');
 unsupported(rates===undefined||rates&&typeof rates==='object'&&!Array.isArray(rates),'service_category_rates_bps должен быть объектом');
 for(const[category,rate]of Object.entries(rates??{})){unsupported(category.trim()===category&&category.length>0,'Категория услуги должна быть непустой');const bps=integer(rate,'service_category_rate_bps');unsupported(bps>=0n&&bps<=10000n,'Процент категории должен быть от 0 до 10000');}
 return{attended:attended===true,rates:rates??{}};
}
function checkScheme(scheme,allowDraft){
 requireThat(allowDraft?['draft','published'].includes(scheme.publication_state):scheme.publication_state==='published','SCHEME_NOT_PUBLISHED','Нет опубликованной схемы мотивации',409);
 unsupported(scheme.currency==='RUB'&&scheme.rounding_json?.mode==='half_up','Схема должна задавать RUB и округление half_up');
 unsupported(scheme.refund_adjustment_json?.method==='original_period','Поддержан пересчёт возвратов original_period; закрытый период требует отдельного документа корректировки');
 for(const example of scheme.test_cases_json??[])requireThat(evaluateFormula(example.expression,example.variables).toString()===String(example.expected),'FORMULA_TEST_FAILED','Контрольный пример схемы не прошёл');
}
function localDay(timestamp,timezone){requireThat(timezone,'BRANCH_TIMEZONE_REQUIRED','Для полноты табеля нужен часовой пояс филиала');return localDateInZone(timezone,new Date(timestamp));}
function payrollPeriod(data,record,branches){
 const selected=branches?branches.map(id=>data.branches.find(b=>b.recordID===id)):data.branches;
 requireThat(selected.length&&selected.every(b=>b?.timezone),'BRANCH_TIMEZONE_REQUIRED','Для зарплатного периода укажите часовой пояс каждого выбранного филиала',409);
 const zones=new Set(selected.map(b=>b.timezone));
 requireThat(zones.size===1,'PAYROLL_TIMEZONE_MISMATCH','Один зарплатный расчёт не может объединять филиалы с разными часовыми поясами; выберите филиалы одной зоны',409);
 return payrollCivilPeriod(record.period_from,record.period_to,selected[0].timezone);
}
function payrollCivilPeriod(from,to,timezone){
 const p=period({periodFrom:from,periodTo:to}),next=new Date(Date.parse(to)+86400000).toISOString().slice(0,10);
 return{...p,timezone,start:sourceLocalToInstant(`${from}T00:00:00`,timezone),end:sourceLocalToInstant(`${next}T00:00:00`,timezone)};
}
function payrollAssignments(data,p,employeeIds,branches,coversNetwork){return data.employee_motivation.filter(a=>(!employeeIds||employeeIds.includes(a.employee_id))&&(coversNetwork||a.branch_id&&branches.includes(a.branch_id))&&a.valid_from<=p.to&&(!a.valid_to||a.valid_to>=p.from));}
function assignmentCoversDay(assignment,employee,day,branchId){return(!assignment.branch_id||assignment.branch_id===branchId)&&assignment.valid_from<=day&&(!assignment.valid_to||assignment.valid_to>=day)&&(!employee?.hired_on||employee.hired_on<=day)&&(!employee?.left_on||employee.left_on>=day);}
function completePayrollAssignments(employees,assignments,p){
 return employees.every(employee=>{
  let cursor=[p.from,employee.hired_on??p.from].sort().at(-1),end=[p.to,employee.left_on??p.to].sort()[0];
  const spans=assignments.filter(a=>a.employee_id===employee.recordID).sort((a,b)=>a.valid_from.localeCompare(b.valid_from));
  for(const a of spans){if(a.valid_from>cursor)break;if((a.valid_to??end)<cursor)continue;cursor=new Date(Date.parse(a.valid_to??end)+86400000).toISOString().slice(0,10);if(cursor>end)return true;}
  return cursor>end;
 });
}
function reconciliationAssignmentCoverage(lines,employees,assignments,p){
 const validDate=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(`${value}T00:00:00Z`))&&new Date(`${value}T00:00:00Z`).toISOString().slice(0,10)===value;
 return [...new Map(lines.map(line=>[JSON.stringify([line.employee_id,line.branch_id]),line])).values()].map(line=>{
  const employee=employees.find(e=>e.recordID===line.employee_id),spans=assignments.filter(a=>a.employee_id===line.employee_id&&(!a.branch_id||a.branch_id===line.branch_id));
  const valid=employee&&line.branch_id&&(!employee.hired_on||validDate(employee.hired_on))&&(!employee.left_on||validDate(employee.left_on))&&(!employee.hired_on||!employee.left_on||employee.hired_on<=employee.left_on)&&spans.length>0&&spans.every(a=>validDate(a.valid_from)&&(!a.valid_to||validDate(a.valid_to)&&a.valid_from<=a.valid_to));
  return {employeeId:line.employee_id,branchId:line.branch_id,complete:!!valid&&completePayrollAssignments([employee],spans,p)};
 });
}
// Validate observed fact days before slicing inputs by assignment. Otherwise a
// hole disappears from every segment and silently becomes a zero accrual.
function requirePayrollFactAssignments(data,p,assignments,employeeIds,branches,request,{collectIssues=false}={}){
 const employees=byId(data.employees),sales=byId(data.sales.filter(s=>s.state==='posted')),items=byId(data.sale_items),deliveries=byId(data.service_deliveries),refunds=byId(data.refunds.filter(f=>f.state==='posted')),dues=byId(data.receivables),money=byId(data.money_movements.filter(m=>m.state==='posted'));
 let completeEmployees=true;const issues=[],seen=new Set();
 const check=(employeeId,branchId,day,entity,id)=>{
  if(!employeeId||branches&&!branches.includes(branchId)||day<p.from||day>p.to)return;
  if(employeeIds&&!employeeIds.includes(employeeId)){completeEmployees=false;return;}
  if(!assignments.some(a=>a.employee_id===employeeId&&assignmentCoversDay(a,employees.get(employeeId),day,branchId))){
   if(!collectIssues)requireThat(false,'MOTIVATION_ASSIGNMENT_REQUIRED','На день зарплатного факта нет назначения схемы сотруднику',409,{employeeId,branchId,day,entity,recordId:id});
   completeEmployees=false;const key=JSON.stringify([employeeId,branchId,day]);if(!seen.has(key)){seen.add(key);issues.push({code:'MOTIVATION_ASSIGNMENT_REQUIRED',message:`Нет назначения схемы на ${day}.`,employeeId,branchId,day});}
  }
 };
 const instant=(employeeId,branchId,at,entity,id)=>{if(at&&inPeriod(at,p))check(employeeId,branchId,localDay(at,p.timezone),entity,id);};
 for(const a of data.attendance_records)check(a.employee_id,a.branch_id,a.work_date,'attendance_records',a.recordID);
 for(const s of sales.values())instant(s.seller_id,s.branch_id,s.sold_at,'sales',s.recordID);
 for(const d of deliveries.values()){const visit=collectIssues&&!d.reverses_id?(data.visits??[]).find(v=>v.recordID===d.visit_id):null;instant(d.employee_id,d.branch_id,visit?.starts_at??d.occurred_at,'service_deliveries',d.recordID);}
 if(collectIssues)for(const restore of data.product_movements.filter(m=>m.kind==='restore')){const original=data.product_movements.find(m=>m.recordID===restore.reverses_id);if(restore.certificate_allocation_id||original?.certificate_allocation_id)continue;const delivery=deliveries.get(original?.service_delivery_id);if(delivery)instant(delivery.employee_id,delivery.branch_id,restore.occurred_at,'product_movements',restore.recordID);}
 const attended=new Set(data.lifecycle_states.filter(s=>s.entity_kind==='visit'&&s.counts_as_attended).map(s=>s.recordID));
 for(const v of data.visits.filter(v=>attended.has(v.state_id))){
  instant(v.employee_id,v.branch_id,v.starts_at,'visits',v.recordID);
  for(const sellerId of new Set([...sales.values()].filter(s=>s.visit_id===v.recordID).map(s=>s.seller_id)))instant(sellerId,v.branch_id,v.starts_at,'visits',v.recordID);
 }
 for(const f of refunds.values()){const s=sales.get(f.sale_id);instant(s?.seller_id,f.branch_id,f.approved_at??f.requested_at,'refunds',f.recordID);}
 for(const m of money.values()){const s=sales.get(m.sale_id);instant(s?.seller_id,m.cash_branch_id,m.occurred_at,'money_movements',m.recordID);}
 for(const a of data.payment_allocations){const due=dues.get(a.receivable_id),s=sales.get(items.get(due?.sale_item_id)?.sale_id),m=money.get(a.money_movement_id);if(m)instant(s?.seller_id,m.cash_branch_id,m.occurred_at,'money_movements',m.recordID);}
 for(const e of data.accounting_entries.filter(e=>e.calculation_run_id===String(request.accountingRunId??''))){
  const s=saleForAccounting(data,e),movement=e.source_entity==='product_movements'&&data.product_movements.find(m=>m.recordID===e.source_record_id),original=movement?.reverses_id&&data.product_movements.find(m=>m.recordID===movement.reverses_id);
  const d=deliveries.get(e.certificate_service_delivery_id??(e.source_entity==='service_deliveries'?e.source_record_id:movement?.service_delivery_id??original?.service_delivery_id));
  instant(e.certificate_seller_id??s?.seller_id,e.branch_id,e.recognized_at,'accounting_entries',e.recordID);
  instant(d?.employee_id,e.branch_id,e.recognized_at,'accounting_entries',e.recordID);
 }
 if(collectIssues){const snapshots=byId(data.payroll_source_snapshots??[]);for(const fact of data.payroll_source_facts??[]){const source=snapshots.get(fact.snapshot_id);if(source&&['source','verified'].includes(source.status)&&isPaidSourceFormat(source.source_format)&&source.branch_id===fact.branch_id&&source.network_id===fact.network_id)check(fact.employee_id,fact.branch_id,fact.work_date,'payroll_source_facts',fact.recordID);}}
 return{completeEmployees,issues};
}
function uniquePayrollIssues(issues){const seen=new Set();return issues.filter(issue=>{const key=JSON.stringify([issue.code,issue.employeeId??null,issue.branchId??null,issue.workDate??issue.day??null,issue.message]);if(seen.has(key))return false;seen.add(key);return true;});}
function missingAssignmentCoverage(issues,missingIds,branches,scoped){
 const absent=missingIds.filter(id=>!issues.some(issue=>issue.code==='MOTIVATION_ASSIGNMENT_REQUIRED'&&issue.employeeId===id));
 if(!absent.length)return;
 if(scoped&&branches?.length===1){for(const employeeId of absent)issues.push({code:'MOTIVATION_ASSIGNMENT_REQUIRED',message:'Нет назначения схемы на выбранный период.',employeeId,branchId:branches[0]});}
 else issues.push({code:'PAYROLL_ASSIGNMENT_COVERAGE_INCOMPLETE',message:'Для части сотрудников не подтверждено назначение схемы.'});
}
function assignmentPeriodCoverage(issues,employees,assignments,memberships,p,branches,employeeIds,coversNetwork){
 const eligible=employees.filter(e=>(e.status==='active'||e.left_on&&e.left_on>=p.from)&&(!e.hired_on||e.hired_on<=p.to)&&(!employeeIds||employeeIds.includes(e.recordID)));
 for(const employee of eligible){
  const membershipsForEmployee=memberships.filter(m=>m.employee_id===employee.recordID&&m.active!==false&&(!branches||branches.includes(m.branch_id))&&(!m.valid_from||m.valid_from<=p.to)&&(!m.valid_to||m.valid_to>=p.from));
  const relevant=new Set([...membershipsForEmployee.map(m=>m.branch_id),...assignments.filter(a=>a.employee_id===employee.recordID&&a.branch_id).map(a=>a.branch_id)]);
  if(!relevant.size){const spans=assignments.filter(a=>a.employee_id===employee.recordID);if(coversNetwork&&(!spans.length||!completePayrollAssignments([employee],spans,p)))missingAssignmentCoverage(issues,[employee.recordID],branches,false);continue;}
  for(const branchId of relevant){
   const membership=membershipsForEmployee.find(m=>m.branch_id===branchId),from=[p.from,employee.hired_on??p.from,membership?.valid_from??p.from].sort().at(-1),to=[p.to,employee.left_on??p.to,membership?.valid_to??p.to].sort()[0];if(from>to)continue;
   const spans=assignments.filter(a=>a.employee_id===employee.recordID&&(!a.branch_id||a.branch_id===branchId)).sort((a,b)=>a.valid_from.localeCompare(b.valid_from));let cursor=from;
   for(const a of spans){if(a.valid_from>cursor)break;if((a.valid_to??to)<cursor)continue;cursor=new Date(Date.parse(a.valid_to??to)+86400000).toISOString().slice(0,10);if(cursor>to)break;}
   if(cursor<=to&&!issues.some(i=>i.code==='MOTIVATION_ASSIGNMENT_REQUIRED'&&i.employeeId===employee.recordID&&i.branchId===branchId&&i.day===cursor))issues.push({code:'MOTIVATION_ASSIGNMENT_REQUIRED',message:`Нет назначения схемы на ${cursor}.`,employeeId:employee.recordID,branchId,day:cursor,coverageOnly:true});
  }
 }
}
function formulaVariables(expression,found=new Set()){if(expression&&typeof expression==='object'){if(expression.var)found.add(expression.var);for(const child of expression.args??[])formulaVariables(child,found);}return found;}
function validateComponent(component){
 unsupported(['fixed','hours','shifts','visits','package_sales','paid_sales','recognized_revenue','target_bonus'].includes(component.basis),'Неизвестное основание начисления');
 unsupported(['fixed_amount','rate_times_quantity','percentage','threshold','expression'].includes(component.calculation),'Неизвестный способ расчёта компонента');
 unsupported(['none','calendar_days'].includes(component.eligibility_json?.proration),'Укажите proration none или calendar_days');
 unsupported(['seller','performer'].includes(component.credit_employee_rule_json?.role),'Укажите исполнителя или продавца для начисления');
 if(component.calculation==='fixed_amount'||component.calculation==='rate_times_quantity')requireThat(component.rate_minor!==undefined&&integer(component.rate_minor)>=0n,'COMPONENT_RATE_REQUIRED','Не задана неотрицательная ставка');
 if(component.calculation==='percentage')requireThat(component.rate_bps!==undefined&&integer(component.rate_bps)>=0n&&integer(component.rate_bps)<=10000n,'COMPONENT_RATE_REQUIRED','Не задан процент 0–10000');
 if(component.floor_minor!==undefined&&component.cap_minor!==undefined)requireThat(integer(component.floor_minor)<=integer(component.cap_minor),'INVALID_COMPONENT_LIMITS','Минимум начисления выше максимума');
 serviceCommissionOptions(component);
}
export function calculatePayrollComponent(component,variables){
 validateComponent(component);let amount;
 if(component.calculation==='fixed_amount')amount=integer(component.rate_minor);
 else if(component.calculation==='rate_times_quantity'){unsupported(!['paid_sales','recognized_revenue'].includes(component.basis),'Ставка на количество требует часов, смен, визитов или продуктов');amount=roundDivide(integer(component.rate_minor)*integer(variables.quantity_scaled),10000n);}
 else if(component.calculation==='percentage'){unsupported(['package_sales','paid_sales','recognized_revenue','target_bonus'].includes(component.basis),'Процент требует денежного основания');amount=roundDivide(integer(variables.base_minor)*integer(component.rate_bps),10000n);}
 else if(component.calculation==='expression')amount=evaluateFormula(component.expression_json,variables);
 else{
  const config=component.thresholds_json;requireThat(config&&['base_minor','quantity_scaled','achievement_bps'].includes(config.variable)&&Array.isArray(config.tiers)&&config.tiers.length,'THRESHOLDS_REQUIRED','Задайте переменную и пороги начисления');
  const tiers=config.tiers.map(t=>{const from=integer(t.from);requireThat(from>=0n&&((t.amount_minor!==undefined)!==(t.rate_bps!==undefined)),'INVALID_THRESHOLD','Порог задаёт ровно сумму либо процент');if(t.rate_bps!==undefined)requireThat(integer(t.rate_bps)>=0n&&integer(t.rate_bps)<=10000n,'INVALID_THRESHOLD','Некорректный процент порога');return{...t,from};}).sort((a,b)=>a.from<b.from?-1:a.from>b.from?1:0);
  requireThat(new Set(tiers.map(t=>t.from.toString())).size===tiers.length,'INVALID_THRESHOLD','Пороги повторяются');const tier=tiers.filter(t=>integer(variables[config.variable])>=t.from).at(-1);amount=!tier?0n:tier.amount_minor!==undefined?integer(tier.amount_minor):roundDivide(integer(variables.base_minor)*integer(tier.rate_bps),10000n);
 }
 if(component.basis==='fixed'&&component.eligibility_json.proration==='calendar_days')amount=roundDivide(amount*integer(variables.active_days),integer(variables.period_days));
 if(component.floor_minor!==undefined&&amount<integer(component.floor_minor))amount=integer(component.floor_minor);
 if(component.cap_minor!==undefined&&amount>integer(component.cap_minor))amount=integer(component.cap_minor);
 return integer(amount,'payroll_amount');
}
function serviceCommissionDelivery(data,entry,deliveries,movements){
 let delivery;
 if(entry.source_entity==='certificate_recognition'){if(!entry.certificate_service_delivery_id)return null;delivery=deliveries.get(entry.certificate_service_delivery_id);}
 else if(entry.source_entity==='service_deliveries'){
  const source=deliveries.get(entry.source_record_id);
  requireThat(source,'PAYROLL_DELIVERY_REQUIRED','Не найден исходный факт оказания для зарплаты');
  requireThat(Boolean(source.reverses_id)===(entry.kind==='reversal'),'PAYROLL_DELIVERY_SOURCE_MISMATCH','Сторно выручки должно ссылаться на сторно оказания');
  delivery=source.reverses_id?deliveries.get(source.reverses_id):source;
 }else if(entry.source_entity==='product_movements'){
  const source=movements.get(entry.source_record_id);
  requireThat(source,'PAYROLL_PRODUCT_MOVEMENT_REQUIRED','Не найдено исходное списание абонемента для зарплаты');
  if(!['consume','restore'].includes(source.kind))return null;
  requireThat((source.kind==='restore')===(entry.kind==='reversal'),'PAYROLL_PRODUCT_MOVEMENT_MISMATCH','Сторно выручки должно ссылаться на восстановление списания');
  const original=source.kind==='restore'?movements.get(source.reverses_id):source;
  requireThat(original?.kind==='consume','PAYROLL_PRODUCT_MOVEMENT_REQUIRED','Сторно должно ссылаться на исходное списание абонемента');
  delivery=deliveries.get(original.service_delivery_id);
 }else return null;
 requireThat(delivery&&!delivery.reverses_id,'PAYROLL_DELIVERY_REQUIRED','У строки выручки нет исходного факта оказания');
 const visit=data.visits.find(v=>v.recordID===delivery.visit_id),service=data.services.find(s=>s.recordID===delivery.service_id);
 requireThat(visit&&service,'PAYROLL_SERVICE_SOURCE_REQUIRED','У оказания нет визита или услуги для расчёта зарплаты');
 return{delivery,visit,service};
}
const branchesForPayroll=assignment=>assignment.branch_id?[assignment.branch_id]:null;
function payrollFacts(data,assignment,component,segment,request){
 const role=component.credit_employee_rule_json.role,employeeId=assignment.employee_id,branch=assignment.branch_id;
 const match=(row,time,credited)=>credited===employeeId&&(!branch||row.branch_id===branch||row.cash_branch_id===branch)&&inPeriod(time,segment);
 const rawBasis=component.basis==='target_bonus'?component.eligibility_json.target_metric:component.basis;
 const result={quantity:0n,amount:0n,sources:[],attendance:[],targets:[],commission_breakdown:[]};
 const push=(entity,row,amount=0n,quantity=0n)=>{result.amount+=amount;result.quantity+=quantity;result.sources.push({entity,id:row.recordID,amount_minor:amount.toString(),quantity_scaled:quantity.toString()});};
 if(rawBasis==='fixed')return result;
 if(['hours','shifts'].includes(rawBasis)){
  const attendance=data.attendance_records.filter(a=>a.employee_id===employeeId&&(!branch||a.branch_id===branch)&&a.work_date>=segment.from&&a.work_date<=segment.to);
  requireThat(attendance.length,'ATTENDANCE_REQUIRED','Отсутствует фактический табель сотрудника',409,{employeeId});for(const a of attendance)requireThat(a.approved_by,'ATTENDANCE_NOT_APPROVED','Табель не утверждён',409,{attendanceId:a.recordID});
  const seen=new Set();for(const a of attendance){const key=`${a.branch_id}/${a.work_date}`;requireThat(!seen.has(key),'DUPLICATE_ATTENDANCE','Повтор даты табеля');seen.add(key);push('attendance_records',a,0n,q(a[rawBasis]));}
  for(const interval of data.work_intervals.filter(w=>w.employee_id===employeeId&&w.kind==='work'&&(!branch||w.branch_id===branch))){unsupported(!interval.recurrence_json||Object.keys(interval.recurrence_json).length===0,'Для проверки табеля материализуйте повторяющийся график');const timezone=data.branches.find(b=>b.recordID===interval.branch_id)?.timezone,from=localDay(interval.starts_at,timezone),to=localDay(new Date(Date.parse(interval.ends_at)-1).toISOString(),timezone);for(let day=from;day<=to;day=new Date(Date.parse(day)+86400000).toISOString().slice(0,10))if(day>=segment.from&&day<=segment.to)requireThat(seen.has(`${interval.branch_id}/${day}`),'ATTENDANCE_INCOMPLETE','Нет утверждённого табеля на день графика',409,{employeeId,branchId:interval.branch_id,day});}
  result.attendance=attendance;return result;
 }
 const sales=byId(data.sales.filter(s=>s.state==='posted')),items=byId(data.sale_items),deliveries=byId(data.service_deliveries),refunds=byId(data.refunds.filter(f=>f.state==='posted'));
 if(rawBasis==='visits'){
  const attended=new Set(data.lifecycle_states.filter(s=>s.entity_kind==='visit'&&s.counts_as_attended).map(s=>s.recordID));for(const visit of data.visits.filter(v=>attended.has(v.state_id))){let credited=visit.employee_id;if(role==='seller'){const owners=[...new Set([...sales.values()].filter(s=>s.visit_id===visit.recordID).map(s=>s.seller_id))];requireThat(owners.length===1,'VISIT_SELLER_AMBIGUOUS','Для начисления продавцу у визита нужен один продавец');credited=owners[0];}if(match(visit,visit.starts_at,credited))push('visits',visit,0n,10000n);}return result;
 }
 if(rawBasis==='package_sales'||rawBasis==='sales'){
  unsupported(role==='seller','Продажи начисляются продавцу; для исполнителя используйте выручку по оказанию');
  for(const item of data.sale_items){const sale=sales.get(item.sale_id);if(sale&&(rawBasis!=='package_sales'||item.kind==='package')&&match(sale,sale.sold_at,sale.seller_id))push('sale_items',item,integer(item.final_amount_minor),q(item.quantity));}
  for(const item of data.refund_items){const refund=refunds.get(item.refund_id),original=items.get(item.sale_item_id),sale=original&&sales.get(original.sale_id);if(!refund||!sale||(rawBasis==='package_sales'&&original.kind!=='package')||!match(refund,refund.approved_at??refund.requested_at,sale.seller_id))continue;const refundAmount=integer(item.refund_minor)+integer(item.cancel_obligation_minor)+integer(item.certificate_restored_minor??0)+integer(item.bonus_restored_minor??0);if(!inPeriod(sale.sold_at,segment)){requireThat(coversPriorReturn(request,rawBasis,employeeId,'refund_items',item,refundAmount),'PAYROLL_PRIOR_PERIOD_ADJUSTMENT_REQUIRED','Возврат относится к другой версии назначения или периоду; нужен отдельный документ корректировки исходного начисления',409);continue;}let refundQuantity=q(item.quantity);if(rawBasis==='package_sales'&&['rate_times_quantity','threshold','expression'].includes(component.calculation)){const rule=component.eligibility_json.refund_quantity;unsupported(['refund_quantity','proportional_value'].includes(rule),'Для количественного начисления пакетов выберите refund_quantity или proportional_value');if(rule==='proportional_value')refundQuantity=roundDivide(q(original.quantity)*refundAmount,integer(original.final_amount_minor));}push('refund_items',item,-refundAmount,-refundQuantity);}
  return result;
 }
 if(rawBasis==='paid_sales'){
  unsupported(role==='seller','Оплаты начисляются продавцу; для исполнителя используйте выручку по оказанию');const facts=makeAttributionFacts(data,{basis:'cash'},segment,branch?[branch]:null);for(const fact of facts)if(fact.sale?.seller_id===employeeId){if(fact.amount<0n&&!inPeriod(fact.sale.sold_at,segment)){requireThat(coversPriorReturn(request,rawBasis,employeeId,'money_movements',{recordID:fact.source_record_id},-fact.amount),'PAYROLL_PRIOR_PERIOD_ADJUSTMENT_REQUIRED','Возврат прошлой продажи требует отдельной корректировки исходного начисления',409);continue;}push('money_movements',{recordID:fact.source_record_id},fact.amount);}return result;
 }
 if(rawBasis==='recognized_revenue'){
  const coverage=sourceOpeningCoverage(data,segment,branchesForPayroll(assignment),{employeeId:role==='performer'?employeeId:undefined,branchId:branch});
  requireThat(coverage.length===0,'SOURCE_PRODUCT_FINANCIAL_COVERAGE_REQUIRED','Нельзя начислять зарплату по выручке с неподтверждённым основанием исходных списаний',409,{employeeId,coverageCount:coverage.length,coverageIssues:coverage.slice(0,REPORT_RESPONSE_LIMIT)});
  const commissionOptions=serviceCommissionOptions(component),movements=commissionOptions?byId(data.product_movements):null,attended=commissionOptions?.attended?new Set(data.lifecycle_states.filter(s=>s.entity_kind==='visit'&&s.counts_as_attended).map(s=>s.recordID)):null;
  requireThat(request.accountingRunId,'ACCOUNTING_RUN_REQUIRED','Для начисления по выручке выберите активный расчёт');const run=data.calculation_runs.find(x=>x.recordID===String(request.accountingRunId));requireThat(run?.kind==='accounting'&&run.activated_at&&run.state==='succeeded'&&!data.calculation_runs.some(x=>x.supersedes_id===run.recordID&&x.activated_at),'ACCOUNTING_RUN_NOT_ACTIVE','Расчёт выручки не активен',409);
  requireThat(!(run.result_summary_json?.coverageCount>0),'SOURCE_PRODUCT_FINANCIAL_COVERAGE_REQUIRED','Выбранный расчёт выручки не имеет полного финансового покрытия',409);
  requireThat(run.period_from<=segment.from&&run.period_to>=segment.to,'ACCOUNTING_PERIOD_MISMATCH','Расчёт выручки не покрывает даты назначения сотрудника',409);
  for(const entry of data.accounting_entries.filter(e=>e.calculation_run_id===run.recordID&&(e.kind==='revenue'||(e.kind==='reversal'&&e.client_id)))){
   const sale=saleForAccounting(data,entry);let credited=entry.certificate_seller_id??sale?.seller_id,serviceFact=null;
   if(role==='performer'){if(entry.source_entity==='certificate_recognition'&&!entry.certificate_service_delivery_id)continue;
    if(commissionOptions){serviceFact=serviceCommissionDelivery(data,entry,deliveries,movements);if(!serviceFact)continue;if(attended&&!attended.has(serviceFact.visit.state_id))continue;credited=serviceFact.delivery.employee_id;}
    else{let delivery=entry.source_entity==='certificate_recognition'?deliveries.get(entry.certificate_service_delivery_id):entry.source_entity==='service_deliveries'?deliveries.get(entry.source_record_id):null;if(entry.source_entity==='product_movements'){const movement=data.product_movements.find(m=>m.recordID===entry.source_record_id),original=movement?.reverses_id&&data.product_movements.find(m=>m.recordID===movement.reverses_id);delivery=deliveries.get(movement?.service_delivery_id??original?.service_delivery_id);}requireThat(delivery,'REVENUE_PERFORMER_MISSING','Для выручки исполнителя требуется исходное оказание');credited=delivery.employee_id;}
   }
   if(!match(entry,entry.recognized_at,credited))continue;
   if(entry.kind==='reversal'){const original=data.accounting_entries.find(e=>e.recordID===entry.reverses_id);requireThat(original&&original.kind==='revenue','PAYROLL_REVERSAL_SOURCE_REQUIRED','Для сторно начисления требуется исходная строка выручки',409);if(!inPeriod(original.recognized_at,segment)){requireThat(coversPriorReturn(request,rawBasis,employeeId,'accounting_entries',entry,-integer(entry.amount_minor)),'PAYROLL_PRIOR_PERIOD_ADJUSTMENT_REQUIRED','Сторно выручки относится к другой версии назначения или периоду; нужен отдельный документ корректировки исходного начисления',409);continue;}}
   const base=integer(entry.amount_minor);push('accounting_entries',entry,base);
   if(commissionOptions){const category=serviceFact.service.category??null,rate=Object.hasOwn(commissionOptions.rates,category??'')?integer(commissionOptions.rates[category]):integer(component.rate_bps),amount=roundDivide(base*rate,10000n);result.commission_breakdown.push({accounting_entry_id:entry.recordID,source_entity:entry.source_entity,source_record_id:entry.source_record_id,service_delivery_id:serviceFact.delivery.recordID,visit_id:serviceFact.visit.recordID,service_id:serviceFact.service.recordID,category,rate_bps:rate.toString(),base_minor:base.toString(),amount_minor:amount.toString()});}
  }
  return result;
 }
 unsupported(false,'Неизвестная метрика плана сотрудника');
}

const reconciliationRead = Symbol('reconciliationRead');
const payrollReadOnly = Symbol('payrollReadOnly');
export function buildPayrollPlan(data,periodRecord,request,branches,{schemeOverride,allowDraft=false, [reconciliationRead]: comparison=false, [payrollReadOnly]: readOnly=false,paymentAsOf,servicePriceCommission=!comparison}={}){
 const p=payrollPeriod(data,periodRecord,branches),employees=byId(data.employees),schemes=byId(data.motivation_schemes),componentsById=byId(data.motivation_components),lines=[],issues=[],usedPolicies={};
 const coversNetwork=!branches||data.branches.filter(b=>b.active!==false).every(b=>branches.includes(b.recordID));
 const employeeIds=request.employeeIds?.map(String);requireThat(!employeeIds||employeeIds.length&&new Set(employeeIds).size===employeeIds.length,'EMPLOYEES_REQUIRED','Список сотрудников пуст или содержит повторы');
 const assignments=payrollAssignments(data,p,employeeIds,branches,coversNetwork);
 const factCoverage=requirePayrollFactAssignments(data,p,assignments,employeeIds,branches,request,{collectIssues:readOnly});
 const unattendedSource=(data.visits??[]).some(visit=>!employeeIds && !visit.employee_id && visit.source_legacy_visit_id && (!branches||branches.includes(visit.branch_id)) && visit.starts_at && inPeriod(visit.starts_at,p) && data.lifecycle_states.some(state=>state.recordID===visit.state_id && state.counts_as_attended===true));
 if(unattendedSource) {const problem={code:'PAYROLL_IMPORTED_EMPLOYEE_UNCONFIRMED',message:'Для части исторических визитов не подтверждён сотрудник.'};if(readOnly)issues.push(problem);else if(!comparison)requireThat(false,problem.code,problem.message,409);}
 if(readOnly)issues.push(...factCoverage.issues);
 if(!readOnly){requireThat(assignments.length,'MOTIVATION_ASSIGNMENT_REQUIRED','Нет назначений схем мотивации для расчёта',409);
 if(employeeIds)for(const id of employeeIds)requireThat(assignments.some(a=>a.employee_id===id),'MOTIVATION_ASSIGNMENT_REQUIRED','Сотруднику не назначена схема',409,{employeeId:id});}
 const activeEmployees=data.employees.filter(e=>(e.status==='active'||e.left_on&&e.left_on>=p.from)&&(!e.hired_on||e.hired_on<=p.to));
 if(!employeeIds&&coversNetwork&&!readOnly)for(const employee of activeEmployees)requireThat(assignments.some(a=>a.employee_id===employee.recordID),'MOTIVATION_ASSIGNMENT_REQUIRED','В полном расчёте нет назначения для сотрудника',409,{employeeId:employee.recordID});
 if(readOnly){assignmentPeriodCoverage(issues,activeEmployees,assignments,data.employee_branches??[],p,branches,employeeIds,coversNetwork);if(!assignments.length&&!issues.length)issues.push({code:'PAYROLL_ASSIGNMENT_COVERAGE_INCOMPLETE',message:'Не подтверждены назначения схем для выбранной области.'});}
 for(let i=0;i<assignments.length;i++)for(let j=0;j<i;j++){const a=assignments[i],b=assignments[j];if(a.employee_id===b.employee_id&&(!a.branch_id||!b.branch_id||a.branch_id===b.branch_id))requireThat(a.valid_from>(b.valid_to??'9999-12-31')||b.valid_from>(a.valid_to??'9999-12-31'),'MOTIVATION_ASSIGNMENT_OVERLAP','Назначения схем сотрудника пересекаются',409);}
 for(const assignment of assignments){
  const employee=employees.get(assignment.employee_id);requireThat(employee,'EMPLOYEE_NOT_FOUND','Сотрудник назначения не найден');const original=schemes.get(assignment.scheme_id),scheme=schemeOverride&&assignment.scheme_id===request.oldPolicyId?schemes.get(String(schemeOverride)):original;requireThat(scheme,'SCHEME_NOT_FOUND','Схема назначения не найдена');
  const from=[p.from,assignment.valid_from,employee.hired_on??p.from].sort().at(-1),to=[p.to,assignment.valid_to??p.to,employee.left_on??p.to].sort()[0];requireThat(from<=to,'ASSIGNMENT_OUTSIDE_EMPLOYMENT','Назначение не пересекается с работой сотрудника');
  if(scheme.calculation_mode==='yclients_v1'){
   requireThat(comparison || !(data.payroll_source_snapshots??[]).some(s=>['source','verified'].includes(s.status)&&s.branch_id===assignment.branch_id&&s.period_from<=to&&s.period_to>=from&&(s.coverage_json?.employeeControls?.some(c=>c.employeeId===assignment.employee_id)||(isPaidSourceFormat(s.source_format)&&s.coverage_json?.paidServiceProof?.sourceEmployeeId===assignment.source_employee_id))&&!(isPayrollSourceTotalsSnapshot(s)&&Array.isArray(data.payroll_source_facts)&&!data.payroll_source_facts.some(f=>f.snapshot_id===s.recordID))&&!(readOnly && isPaidSourceFormat(s.source_format))), 'PAYROLL_SOURCE_OVERLAP','Выбранные даты уже представлены перенесённой зарплатой YCLIENTS; выберите период новых операций CRM',409);
   const plan=buildCrmYclientsPayroll(data,{assignment,scheme,from,to,timezone:p.timezone,requirePaymentProof:true,collectUnconfirmed:readOnly,servicePriceCommission,paymentAsOf});lines.push(...plan.lines);issues.push(...(plan.issues??[]));
   if(readOnly) {const source=paidSourceLines(data,{assignment,scheme,from,to,timezone:p.timezone,rule:plan.policies[scheme.recordID].rule});lines.push(...source.lines);issues.push(...source.issues);}
   if((data.payroll_source_snapshots??[]).some(s=>s.branch_id===assignment.branch_id && s.period_from<=to && s.period_to>=from && isPayrollSourceTotalsSnapshot(s) && s.coverage_json?.employeeControls?.some(c=>c.employeeId===assignment.employee_id))) {
    const issue={code:'PAYROLL_HISTORY_COVERAGE_UNCONFIRMED',message:'Исторический отчёт не подтверждает полноту связей визитов и оплаты; доступны только проверенные начисления.',employeeId:assignment.employee_id,branchId:assignment.branch_id};
    if(readOnly) issues.push(issue);
    else if(!comparison) requireThat(false,issue.code,issue.message,409);
   }
   Object.assign(usedPolicies,plan.policies);continue;
  }
  checkScheme(scheme,allowDraft&&scheme.recordID===String(schemeOverride));
  if(!(allowDraft&&scheme.recordID===String(schemeOverride)))requireThat(scheme.effective_from&&scheme.effective_from.slice(0,10)<=from&&(!scheme.effective_to||scheme.effective_to.slice(0,10)>to),'SCHEME_PERIOD_MISMATCH','Версия схемы не покрывает даты назначения',409);
  const graph=scheme.publication_state==='published'?requireMotivationSchemeIntegrity(scheme,data.motivation_components):motivationSchemeGraph(scheme,data.motivation_components);
  const segment=payrollCivilPeriod(from,to,p.timezone),components=graph.components.map(c=>componentsById.get(c.recordID));usedPolicies[scheme.recordID]=policySnapshot(scheme);
  for(const component of components){validateComponent(component);const facts=payrollFacts(data,assignment,component,segment,request);const variables={base_minor:facts.amount.toString(),quantity_scaled:facts.quantity.toString(),active_days:dayCount(from,to).toString(),period_days:dayCount(p.from,p.to).toString()};
   const needed=formulaVariables(component.expression_json);if(component.thresholds_json?.variable)needed.add(component.thresholds_json.variable);
   for(const[name,basis]of [['hours_scaled','hours'],['shifts_scaled','shifts'],['visits','visits']])if(needed.has(name)||component.basis===basis){const extra=component.basis===basis?facts:payrollFacts(data,assignment,{...component,basis},segment,request);variables[name]=(basis==='visits'?extra.quantity/10000n:extra.quantity).toString();if(extra!==facts){facts.sources.push(...extra.sources);facts.attendance.push(...extra.attendance);}}
   if(component.basis==='target_bonus'){const metric=component.eligibility_json.target_metric;const targets=data.employee_targets.filter(t=>t.employee_id===assignment.employee_id&&t.branch_id===assignment.branch_id&&t.metric_code===metric&&t.period_from===p.from&&t.period_to===p.to);requireThat(targets.length===1&&targets[0].approved_by,'TARGET_NOT_APPROVED','Нужен единственный утверждённый план на весь период',409);const target=targets[0];facts.targets=[target];if(['visits','package_sales'].includes(metric)){const targetQuantity=q(target.target_quantity);requireThat(targetQuantity>0n,'TARGET_ZERO','План должен быть положительным');variables.target_quantity_scaled=targetQuantity.toString();variables.achievement_bps=roundDivide(facts.quantity*10000n,targetQuantity).toString();}else{const targetAmount=integer(target.target_minor);requireThat(targetAmount>0n,'TARGET_ZERO','План должен быть положительным');variables.target_minor=targetAmount.toString();variables.achievement_bps=roundDivide(facts.amount*10000n,targetAmount).toString();}}
   const individual=assignment.individual_parameters_json?.variables??{};requireThat(typeof individual==='object'&&!Array.isArray(individual),'INVALID_INDIVIDUAL_PARAMETERS','Индивидуальные параметры должны быть объектом');const reserved=new Set(['base_minor','quantity_scaled','hours_scaled','shifts_scaled','visits','target_minor','target_quantity_scaled','achievement_bps','active_days','period_days']);for(const[key,value]of Object.entries(individual)){requireThat(!reserved.has(key),'RESERVED_PAYROLL_VARIABLE','Системную переменную нельзя переопределить');variables[key]=integer(value,key).toString();}
   const commissionOptions=serviceCommissionOptions(component);let amount;if(commissionOptions){amount=facts.commission_breakdown.reduce((total,line)=>total+integer(line.amount_minor),0n);if(component.floor_minor!==undefined&&amount<integer(component.floor_minor))amount=integer(component.floor_minor);if(component.cap_minor!==undefined&&amount>integer(component.cap_minor))amount=integer(component.cap_minor);amount=integer(amount,'payroll_amount');}else amount=calculatePayrollComponent(component,variables);
   lines.push({employee_id:assignment.employee_id,branch_id:assignment.branch_id,component_id:component.recordID,source_entity:'employee_motivation',source_record_id:assignment.recordID,base_quantity:facts.quantity>=0n?qs(facts.quantity):undefined,base_minor:facts.amount.toString(),parameters_snapshot_json:stable({component,scheme,assignment,variables,sources:facts.sources,attendance:facts.attendance,targets:facts.targets,...(commissionOptions?{commission_breakdown:facts.commission_breakdown}:{}),segment:{from,to}}),amount_minor:amount.toString()});
  }
 }
 const source=stable({...data,motivation_schemes:data.motivation_schemes.map(policyContent),calculation_runs:data.calculation_runs.filter(x=>x.recordID===String(request.accountingRunId??'')),accounting_entries:data.accounting_entries.filter(x=>x.calculation_run_id===String(request.accountingRunId??''))});
 return{lines,total_minor:sum(lines).toString(),source,policies:usedPolicies,...(readOnly?{issues:uniquePayrollIssues(issues)}:{}),...(comparison?{reconciliationCoverage:reconciliationAssignmentCoverage(lines,data.employees,assignments,p)}:{}),scope:{employeeIds:employeeIds??null,branchIds:branches,completeNetwork:coversNetwork&&factCoverage.completeEmployees&&(!readOnly||!issues.length)&&(!employeeIds||activeEmployees.every(e=>employeeIds.includes(e.recordID)))&&completePayrollAssignments(activeEmployees,assignments,p),accountingRunId:request.accountingRunId??null,schemeOverride:schemeOverride??null,oldPolicyId:schemeOverride?String(request.oldPolicyId):null}};
}
const PAYROLL_LINE_FIELDS=['employee_id','branch_id','component_id','source_entity','source_record_id','base_quantity','base_minor','parameters_snapshot_json','amount_minor','adjusts_line_id'];
const payrollLineFields=line=>Object.fromEntries(PAYROLL_LINE_FIELDS.filter(key=>line[key]!==undefined).map(key=>[key,line[key]]));
const payrollLineSignatures=lines=>lines.map(line=>digest(payrollLineFields(line))).sort();
const adjustmentSourceKey=(entity,record)=>entity==='accounting_entries'?`${entity}:${record.accounting_policy_id??''}:${record.source_entity}:${record.source_record_id}`:`${entity}:${record.recordID}`;
function coversPriorReturn(request,basis,employeeId,entity,record,amount){
 const key=adjustmentSourceKey(entity,record),contributions=new Map();
 for(const adjustment of request.priorAdjustmentSources??[])if(adjustment.basis===basis&&adjustment.employee_id===employeeId&&adjustment.source_key===key)for(const part of adjustment.contributions)contributions.set(part.key,integer(part.amount_minor)>integer(contributions.get(part.key)??'0')?part.amount_minor:contributions.get(part.key));
 return contributions.size>0&&[...contributions.values()].reduce((n,value)=>n+integer(value),0n)===amount;
}
async function adjustmentLedger(tx){
 const periods=await rows(tx,'payroll_periods'),periodByRun=new Map(periods.filter(p=>p.active_run_id&&['open','calculated','closed'].includes(p.state)).map(p=>[p.active_run_id,p]));
 let lines;
 if(tx.query){const m=tx.module('payroll_lines');lines=(await tx.query(`SELECT r.* FROM ${identifier(m.table)} r WHERE r.rel_module=$1 AND r.rel_namespace=$2 AND r.deleted_at IS NULL AND r."values"->'network_id'->>0=$3 AND r."values"->'payroll_run_id'->>0=ANY($4::text[]) AND r."values"->'adjusts_line_id'->>0 IS NOT NULL ORDER BY r.id`,[m.moduleID,tx.registry.namespaceID,tx.networkId,[...periodByRun.keys()]])).rows.map(row=>decode('payroll_lines',row));}
 else lines=await rows(tx,'payroll_lines');
 return{periods,lines,active:lines.filter(line=>line.adjusts_line_id&&periodByRun.has(line.payroll_run_id)).map(line=>({line,period:periodByRun.get(line.payroll_run_id)}))};
}
async function priorAdjustmentInputs(tx,actor,current,r,{newDocument=false}={}){
 requireThat(r.priorLineId&&r.sourceRecordId&&['refund_items','money_movements','accounting_entries'].includes(r.sourceEntity),'PAYROLL_ADJUSTMENT_SOURCE_REQUIRED','Укажите исходную строку начисления и конкретный возврат');
 const line=await tx.get('payroll_lines',String(r.priorLineId));requireRecord(actor,line);requireThat(!line.adjusts_line_id,'PAYROLL_ADJUSTMENT_CHAIN_FORBIDDEN','Корректировка ссылается непосредственно на исходное начисление');
 const priorRun=await tx.get('payroll_runs',line.payroll_run_id),priorPeriod=await tx.get('payroll_periods',priorRun.period_id);requireRecord(actor,priorPeriod);
 requireThat(priorPeriod.state==='closed'&&priorPeriod.active_run_id===priorRun.recordID&&priorRun.state==='succeeded','PAYROLL_PRIOR_PERIOD_NOT_CLOSED','Исходная строка должна входить в утверждённый расчёт закрытого периода',409);
 requireThat(priorPeriod.period_to<current.period_from,'PAYROLL_ADJUSTMENT_PERIOD_ORDER','Корректировка должна находиться в более позднем периоде');
 const frozen=line.parameters_snapshot_json,{component,scheme,assignment,variables,sources}=frozen??{};
 requireThat(component&&scheme&&assignment&&variables&&Array.isArray(sources)&&component.recordID===line.component_id&&assignment.employee_id===line.employee_id,'PAYROLL_PRIOR_SNAPSHOT_REQUIRED','В исходном начислении нет полного снимка правил и фактов');
 checkScheme(scheme,false);validateComponent(component);
 const source=await tx.get(r.sourceEntity,String(r.sourceRecordId));requireRecord(actor,source);const certificateCommission=!!serviceCommissionOptions(component)&&source.source_entity==='certificate_recognition'&&component.basis==='recognized_revenue';
 unsupported(!serviceCommissionOptions(component)||certificateCommission,'Корректировка закрытого периода по явке или ставкам категорий услуг пока не поддерживается');
 unsupported(component.calculation==='percentage'&&['package_sales','paid_sales','recognized_revenue'].includes(component.basis),'Корректировка закрытого периода поддерживает процент по пакетам, оплатам и признанной выручке');
 const originalBase=integer(line.base_minor),originalAmount=integer(line.amount_minor);
 requireThat(originalBase>0n&&originalAmount>0n&&integer(variables.base_minor)===originalBase&&(certificateCommission?frozenCertificateCommission(frozen):calculatePayrollComponent(component,variables))===originalAmount,'PAYROLL_PRIOR_LINE_MISMATCH','Исходное начисление не воспроизводится по замороженным параметрам');
 const positive=new Map();for(const fact of sources)if(integer(fact.amount_minor??'0')>0n){const key=`${fact.entity}:${fact.id}`;positive.set(key,(positive.get(key)??0n)+integer(fact.amount_minor));}
 let certificateOriginProof,commissionProof;
 if(certificateCommission){const proof=await certificatePriorOriginCapacity(tx,actor,{frozen,priorRun,source});positive.clear();for(const[key,amount]of proof.capacity)positive.set(key,amount);certificateOriginProof=proof.evidence;commissionProof=proof.commissionProof;requireThat(frozenCertificateOriginCommission(frozen,commissionProof)===originalAmount,'PAYROLL_PRIOR_LINE_MISMATCH','Исходное начисление не воспроизводится по замороженным параметрам');}
 const contributions=new Map(),evidence={line,priorRun,priorPeriod,source,...(certificateOriginProof?{certificateOriginProof}:{})};let occurredAt;
 const contribute=(key,amount)=>{if(positive.has(key)){requireThat(amount>0n,'PAYROLL_ADJUSTMENT_AMOUNT_REQUIRED','Возврат должен иметь положительную исходную сумму');contributions.set(key,(contributions.get(key)??0n)+amount);}};
 if(component.basis==='package_sales'){
  requireThat(r.sourceEntity==='refund_items','PAYROLL_ADJUSTMENT_SOURCE_MISMATCH','Процент по пакетам корректируется позицией возврата');
  const refund=await tx.get('refunds',source.refund_id),item=await tx.get('sale_items',source.sale_item_id),sale=await tx.get('sales',item.sale_id);requireRecord(actor,refund);requireRecord(actor,sale);
  requireThat(refund.state==='posted'&&item.kind==='package'&&refund.sale_id===sale.recordID&&sale.seller_id===line.employee_id,'PAYROLL_ADJUSTMENT_SOURCE_MISMATCH','Возврат не соответствует исходной продаже пакета сотрудником');
  occurredAt=refund.approved_at??refund.requested_at;contribute(`sale_items:${item.recordID}`,integer(source.refund_minor)+integer(source.cancel_obligation_minor));Object.assign(evidence,{refund,item,sale});
 }else if(component.basis==='paid_sales'){
  requireThat(r.sourceEntity==='money_movements'&&source.state==='posted'&&source.kind==='refund','PAYROLL_ADJUSTMENT_SOURCE_MISMATCH','Процент по оплатам корректируется проведённым возвратом денег');
  requireThat(affectsClientBalance(source),'PAYROLL_ADJUSTMENT_SOURCE_MISMATCH','Кассовый факт без подтверждённой связи с оплатой продажи не корректирует комиссию');
  const refunds=(await rows(tx,'refunds',{where:{state:'posted',money_movement_id:source.recordID}})).filter(f=>f.state==='posted'&&f.money_movement_id===source.recordID);requireThat(refunds.length===1,'PAYROLL_ADJUSTMENT_REFUND_REQUIRED','Возврат денег должен иметь единственный документ возврата');const refund=refunds[0],sale=await tx.get('sales',refund.sale_id);requireRecord(actor,refund);requireRecord(actor,sale);
  requireThat(refund.operation_id&&sale.seller_id===line.employee_id&&source.sale_id===sale.recordID,'PAYROLL_ADJUSTMENT_SOURCE_MISMATCH','Возврат не соответствует исходной оплаченной продаже сотрудника');
  const reversalRows=await rows(tx,'payment_allocations',{where:{operation_id:refund.operation_id}}),reversals=reversalRows.filter(a=>a.reverses_id&&a.operation_id===refund.operation_id),allocations=reversals.length?await rows(tx,'payment_allocations',{ids:[...new Set(reversals.map(a=>a.reverses_id))]}):[],proof=[];
  requireThat(sum(reversals)===integer(source.amount_minor),'PAYROLL_ADJUSTMENT_ALLOCATION_MISMATCH','Возврат не сошёлся со сторно исходных зачётов');
  for(const reversal of reversals){const original=allocations.find(a=>a.recordID===reversal.reverses_id),due=await tx.get('receivables',reversal.receivable_id),item=await tx.get('sale_items',due.sale_item_id),receipt=await tx.get('money_movements',reversal.money_movement_id);
   requireThat(original&&!original.reverses_id&&original.money_movement_id===receipt.recordID&&original.receivable_id===due.recordID&&item.sale_id===sale.recordID&&receipt.state==='posted'&&receipt.kind==='receipt','PAYROLL_ADJUSTMENT_ALLOCATION_MISMATCH','Нет подтверждённой связи возврата с исходным поступлением');
   requireClientBalanceAllocation(receipt);
   contribute(`money_movements:${receipt.recordID}`,integer(reversal.amount_minor));proof.push({reversal,original,due:{recordID:due.recordID,sale_item_id:due.sale_item_id},item,receipt});
  }
  occurredAt=source.occurred_at;Object.assign(evidence,{refund,sale,allocations:proof});
 }else{
  requireThat(r.sourceEntity==='accounting_entries'&&source.kind==='reversal'&&integer(source.amount_minor)<0n&&source.reverses_id,'PAYROLL_ADJUSTMENT_SOURCE_MISMATCH','Процент по выручке корректируется отрицательной строкой сторно');
  const original=await tx.get('accounting_entries',source.reverses_id),run=await tx.get('calculation_runs',source.calculation_run_id);requireRecord(actor,original);requireRecord(actor,run);
  requireThat(original.kind==='revenue'&&original.accounting_policy_id===source.accounting_policy_id&&run.kind==='accounting'&&run.state==='succeeded'&&run.activated_at,'PAYROLL_ADJUSTMENT_REVENUE_SOURCE_REQUIRED','Нет подтверждённого расчёта и исходной строки выручки');
  if(newDocument)requireThat(!(await rows(tx,'calculation_runs',{where:{supersedes_id:run.recordID}})).some(candidate=>candidate.supersedes_id===run.recordID&&candidate.activated_at),'ACCOUNTING_RUN_NOT_ACTIVE','Выберите сторно из текущего активного расчёта выручки',409);
  contribute(`accounting_entries:${original.recordID}`,-integer(source.amount_minor));occurredAt=source.recognized_at;Object.assign(evidence,{original,accountingRun:run});
 }
 const currentPeriod=period({periodFrom:current.period_from,periodTo:current.period_to}),previous=period({periodFrom:priorPeriod.period_from,periodTo:priorPeriod.period_to});
 requireThat(Date.parse(occurredAt)>=Date.parse(previous.end)&&Date.parse(occurredAt)<Date.parse(currentPeriod.end),'PAYROLL_ADJUSTMENT_SOURCE_DATE','Возврат должен быть после закрытого исходного периода и не позже текущего периода');
 requireThat(contributions.size>0,'PAYROLL_ADJUSTMENT_UNRELATED_SOURCE','Выбранный возврат не связан с фактами исходного начисления');
 for(const[key,amount]of contributions)requireThat(amount<=positive.get(key),'PAYROLL_ADJUSTMENT_SOURCE_EXCESS','Возврат превышает соответствующее основание исходного начисления');
 const amount=[...contributions.values()].reduce((n,value)=>n+value,0n);requireThat(amount<=originalBase,'PAYROLL_ADJUSTMENT_BASE_EXCESS','Возврат превышает базу исходного начисления');
 return{line,priorRun,priorPeriod,frozen,component,scheme,certificateCommission,...(certificateCommission?{commissionProof}:{}),originalBase,originalAmount,amount,sourceKey:adjustmentSourceKey(r.sourceEntity,source),contributions:[...contributions].map(([key,value])=>({key,amount_minor:value.toString(),original_minor:positive.get(key).toString()})),evidence:stable(evidence)};
}
function verifyAdjustmentChain(input,entries){
 const seen=new Set(),used=new Map();let base=0n,commission=0n;
 for(const entry of [...entries].sort((a,b)=>{const aa=integer(a.parameters_snapshot_json.adjustment.returned_before_minor),bb=integer(b.parameters_snapshot_json.adjustment.returned_before_minor);return aa<bb?-1:aa>bb?1:0;})){
  const frozen=entry.parameters_snapshot_json.adjustment;requireThat(frozen?.version===1&&frozen.prior_line_id===input.line.recordID,'PAYROLL_ADJUSTMENT_SNAPSHOT_REQUIRED','У корректировки нет исходного снимка');
  requireThat(!seen.has(frozen.source_key),'PAYROLL_ADJUSTMENT_DUPLICATE','Один возврат уже учтён для этой строки начисления',409);seen.add(frozen.source_key);
  requireThat(integer(frozen.returned_before_minor)===base,'PAYROLL_ADJUSTMENT_CHAIN_MISMATCH','Последовательность корректировок исходного начисления нарушена');
  const amount=integer(frozen.returned_minor),nextUsed=new Map(used);for(const p of frozen.contributions)nextUsed.set(p.key,(nextUsed.get(p.key)??0n)+integer(p.amount_minor));const before=input.certificateCommission?frozenCertificateOriginCommission(input.frozen,input.commissionProof,used):calculatePayrollComponent(input.component,{...input.frozen.variables,base_minor:(input.originalBase-base).toString()}),after=input.certificateCommission?frozenCertificateOriginCommission(input.frozen,input.commissionProof,nextUsed):calculatePayrollComponent(input.component,{...input.frozen.variables,base_minor:(input.originalBase-base-amount).toString()});
  requireThat(amount>0n&&base+amount<=input.originalBase&&integer(entry.amount_minor)===after-before&&integer(entry.base_minor)===-amount,'PAYROLL_ADJUSTMENT_AMOUNT_MISMATCH','Сумма корректировки не воспроизводится по исходной ставке');
  for(const part of frozen.contributions){const total=(used.get(part.key)??0n)+integer(part.amount_minor);requireThat(total<=integer(part.original_minor),'PAYROLL_ADJUSTMENT_SOURCE_EXCESS','Накопленные возвраты превышают исходное основание');used.set(part.key,total);}
  requireThat(frozen.contributions.reduce((n,part)=>n+integer(part.amount_minor),0n)===amount,'PAYROLL_ADJUSTMENT_AMOUNT_MISMATCH','Основания не сошлись с суммой корректировки');base+=amount;commission+=integer(entry.amount_minor);
 }
 requireThat(commission<=0n&&-commission<=input.originalAmount,'PAYROLL_ADJUSTMENT_COMMISSION_EXCESS','Корректировки превышают исходное начисление');return{base,commission,seen,used};
}
async function validateCurrentAdjustments(tx,actor,record,ledger){
 const selected=ledger.active.filter(entry=>entry.period.recordID===record.recordID),validated=[];
 for(const{line}of selected){const frozen=line.parameters_snapshot_json?.adjustment;requireThat(frozen?.request&&frozen.reason?.trim()&&frozen.confirmed_by,'PAYROLL_ADJUSTMENT_SNAPSHOT_REQUIRED','Нет подтверждённого основания корректировки');
  const input=await priorAdjustmentInputs(tx,actor,record,frozen.request);requireThat(digest(input.evidence)===frozen.source_hash&&input.sourceKey===frozen.source_key&&input.amount.toString()===frozen.returned_minor&&digest(input.contributions)===digest(frozen.contributions),'PAYROLL_ADJUSTMENT_SOURCE_CHANGED','Исходные факты корректировки изменились; требуется проверка',409);
  requireThat(line.employee_id===input.line.employee_id&&line.component_id===input.line.component_id&&line.branch_id===input.line.branch_id&&['component','scheme','assignment','variables'].every(key=>digest(line.parameters_snapshot_json[key])===digest(input.frozen[key])),'PAYROLL_ADJUSTMENT_SNAPSHOT_MISMATCH','Корректировка изменила исходные параметры начисления');
  verifyAdjustmentChain(input,ledger.active.filter(entry=>entry.line.adjusts_line_id===input.line.recordID).map(entry=>entry.line));validated.push({line:payrollLineFields(line),evidence:input.evidence});
 }
 return validated;
}
function attachAdjustments(plan,validated){
 if(!validated.length)return plan;
 const lines=[...plan.lines.filter(line=>!line.adjusts_line_id),...validated.map(entry=>entry.line)],policies={...plan.policies};
 for(const entry of validated){const scheme=entry.line.parameters_snapshot_json.scheme;policies[scheme.recordID]=scheme;}
 return{...plan,lines,total_minor:sum(lines).toString(),policies,source:{regular:plan.source?.adjustment_documents?plan.source.regular:plan.source,adjustment_documents:validated.map(entry=>({line:entry.line,evidence:entry.evidence}))}};
}
function emptyAdjustmentPlan(record){return{lines:[],total_minor:'0',policies:{},source:{period_id:record.recordID,period_from:record.period_from,period_to:record.period_to,mode:'adjustments_only'},scope:{employeeIds:null,branchIds:null,completeNetwork:false,accountingRunId:null,schemeOverride:null,oldPolicyId:null,adjustmentsOnly:true}};}
function savedPayrollRequest(record,run){const scope=run.policy_versions_json.scope;return{periodId:record.recordID,employeeIds:scope.employeeIds??undefined,branchIds:scope.branchIds??undefined,accountingRunId:scope.accountingRunId??undefined,oldPolicyId:scope.oldPolicyId??undefined};}
async function adjustPriorPayroll(tx,actor,r){
 requireOperationPermission(actor,'payroll_adjust_prior');requireThat(r.confirm===true&&typeof r.reason==='string'&&r.reason.trim().length>0,'PAYROLL_ADJUSTMENT_CONFIRMATION_REQUIRED','Для отдельной корректировки укажите причину и confirm:true');
 const record=await tx.get('payroll_periods',String(r.periodId),{lock:true});requireRecord(actor,record);requireThat(['open','calculated'].includes(record.state),'PAYROLL_PERIOD_CLOSED','Корректировка создаётся в открытом периоде',409);
 const ledger=await adjustmentLedger(tx),input=await priorAdjustmentInputs(tx,actor,record,r,{newDocument:true}),existing=ledger.active.filter(entry=>entry.line.adjusts_line_id===input.line.recordID).map(entry=>entry.line),chain=verifyAdjustmentChain(input,existing);
 requireThat(!chain.seen.has(input.sourceKey),'PAYROLL_ADJUSTMENT_DUPLICATE','Этот возврат уже учтён для исходного начисления',409);
 requireThat(chain.base+input.amount<=input.originalBase,'PAYROLL_ADJUSTMENT_BASE_EXCESS','Накопленные возвраты превышают исходную базу');for(const part of input.contributions)requireThat((chain.used.get(part.key)??0n)+integer(part.amount_minor)<=integer(part.original_minor),'PAYROLL_ADJUSTMENT_SOURCE_EXCESS','Накопленные возвраты превышают исходное основание');

 const nextUsed=new Map(chain.used);for(const p of input.contributions)nextUsed.set(p.key,(nextUsed.get(p.key)??0n)+integer(p.amount_minor));const before=input.certificateCommission?frozenCertificateOriginCommission(input.frozen,input.commissionProof,chain.used):calculatePayrollComponent(input.component,{...input.frozen.variables,base_minor:(input.originalBase-chain.base).toString()}),after=input.certificateCommission?frozenCertificateOriginCommission(input.frozen,input.commissionProof,nextUsed):calculatePayrollComponent(input.component,{...input.frozen.variables,base_minor:(input.originalBase-chain.base-input.amount).toString()}),amount=after-before;
 requireThat(amount<=0n&&-chain.commission-amount<=input.originalAmount,'PAYROLL_ADJUSTMENT_COMMISSION_EXCESS','Корректировка превышает исходное начисление');
 const request={priorLineId:input.line.recordID,sourceEntity:r.sourceEntity,sourceRecordId:String(r.sourceRecordId)},adjustment={version:1,prior_line_id:input.line.recordID,prior_run_id:input.priorRun.recordID,prior_period_id:input.priorPeriod.recordID,request,reason:r.reason.trim(),confirmed_by:actor.id,confirmed_at:now(),basis:input.component.basis,employee_id:input.line.employee_id,source_key:input.sourceKey,source_hash:digest(input.evidence),returned_before_minor:chain.base.toString(),returned_minor:input.amount.toString(),contributions:input.contributions,commission_before_minor:before.toString(),commission_after_minor:after.toString()};
 const line={employee_id:input.line.employee_id,branch_id:input.line.branch_id,component_id:input.line.component_id,source_entity:r.sourceEntity,source_record_id:String(r.sourceRecordId),base_minor:(-input.amount).toString(),parameters_snapshot_json:stable({...input.frozen,adjustment,sources:[...input.frozen.sources,{entity:r.sourceEntity,id:String(r.sourceRecordId),amount_minor:(-input.amount).toString()}]}),amount_minor:amount.toString(),adjusts_line_id:input.line.recordID};
 const added={line,evidence:input.evidence};let context;if(record.active_run_id){const active=await tx.get('payroll_runs',record.active_run_id),scope=active.policy_versions_json.scope;context=await payrollContext(tx,actor,savedPayrollRequest(record,active),{schemeOverride:scope.schemeOverride??undefined,adjustmentsOnly:scope.adjustmentsOnly===true,additionalAdjustments:[added]});}else context={record,branches:allowedBranches(actor,r),plan:attachAdjustments(emptyAdjustmentPlan(record),[added])};return persistPayroll(tx,actor,r,context);
}

async function partitionedPayrollPlan(tx,actor,record,request,branches,options){
 const shared=await payrollSnapshot(tx,['employees','employee_motivation','motivation_schemes','motivation_components','branches','lifecycle_states','services',...CRM_PAYROLL_SHARED]);
 const revision=options.assignmentRevision;
 if(revision){
  const assignments=new Map(revision.assignments.map(row=>[row.recordID,row]));
  shared.employee_motivation=[...shared.employee_motivation.filter(row=>!assignments.has(row.recordID)),...assignments.values()];
  const snapshots=new Map(revision.snapshots.map(row=>[row.recordID,row]));
  shared.payroll_source_snapshots=shared.payroll_source_snapshots.map(row=>snapshots.get(row.recordID)??row);
 }
 const p=payrollPeriod(shared,record,branches);
 const coversNetwork=!branches||shared.branches.filter(b=>b.active!==false).every(b=>branches.includes(b.recordID));
 const employeeIds=request.employeeIds?.map(String);requireThat(!employeeIds||employeeIds.length&&new Set(employeeIds).size===employeeIds.length,'EMPLOYEES_REQUIRED','Список сотрудников пуст или содержит повторы');
 const assignments=payrollAssignments(shared,p,employeeIds,branches,coversNetwork);
 const readOnly=options[payrollReadOnly]===true;
 if(readOnly)shared.employee_branches=await rows(tx,'employee_branches',branches?{where:{branch_id:branches}}:{});
 if(!readOnly){requireThat(assignments.length,'MOTIVATION_ASSIGNMENT_REQUIRED','Нет назначений схем мотивации для расчёта',409);
 if(employeeIds)for(const id of employeeIds)requireThat(assignments.some(a=>a.employee_id===id),'MOTIVATION_ASSIGNMENT_REQUIRED','Сотруднику не назначена схема',409,{employeeId:id});}
 // Persisted, reconciliation and unfiltered plans must discover facts for
 // employees without assignments. A scoped preview has no network coverage.
 const scopedReadOnly=options[payrollReadOnly]===true && options[reconciliationRead]!==true && !!employeeIds;
 const selected=scopedReadOnly?[...employeeIds].sort():[...new Set([...shared.employees.map(e=>e.recordID),...assignments.map(a=>a.employee_id)])].sort();
 const active=shared.employees.filter(e=>(e.status==='active'||e.left_on&&e.left_on>=p.from)&&(!e.hired_on||e.hired_on<=p.to));
 if(!employeeIds&&coversNetwork&&!readOnly)for(const employee of active)requireThat(assignments.some(a=>a.employee_id===employee.recordID),'MOTIVATION_ASSIGNMENT_REQUIRED','В полном расчёте нет назначения для сотрудника',409,{employeeId:employee.recordID});
 const fingerprint=options[reconciliationRead]||options.assignmentPreflight?new ReportSpool(tx,'payroll_fingerprint'):await ReportSpool.create(tx);fingerprint.source({...shared,motivation_schemes:shared.motivation_schemes.map(policyContent)});
 const bonusBases=await loadPayrollBonusBases(tx,[...new Set(assignments.map(assignment=>assignment.scheme_id))],p.to);
 if (bonusBases.length) shared.payroll_bonus_basis=bonusBases;
 const lines=[],issues=[],policies={};let completeEmployees=true;
 if(!employeeIds) {
  const unassigned=(await rows(tx,'visits',{where:{employee_id:null}})).some(visit=>visit.source_legacy_visit_id && (!branches||branches.includes(visit.branch_id)) && visit.starts_at && inPeriod(visit.starts_at,p) && shared.lifecycle_states.some(state=>state.recordID===visit.state_id && state.counts_as_attended===true));
  if(unassigned) {const problem={code:'PAYROLL_IMPORTED_EMPLOYEE_UNCONFIRMED',message:'Для части исторических визитов не подтверждён сотрудник.'};if(options[payrollReadOnly])issues.push(problem);else if(!options[reconciliationRead])requireThat(false,problem.code,problem.message,409);}
 }
 const handles=['certificate_allocations','sales','sale_items','refunds','refund_items','money_movements','payment_allocations','receivables','visits','visit_items','service_deliveries','accounting_entries','client_products','client_product_units','product_movements','source_package_snapshots','import_runs'];
 const sharedCandidates=options[payrollReadOnly]===true&&!employeeIds&&!options[reconciliationRead]?{}:null;
 // Reuse only an identical client batch inside this repeatable-read preview.
 // Each value includes the full cross-client certificate and import closure;
 // partial overlaps must still go through the original loader. Bound retained
 // data so an unusually large history cannot turn a preview into a network cache.
 const historyCache=sharedCandidates&&tx.isolation==='repeatable read'?new Map():null;
 let historyCacheBytes=0;
 const history=async clientIds=>{
  const key=JSON.stringify(clientIds),cached=historyCache?.get(key);
  if(cached){historyCache.delete(key);historyCache.set(key,cached);return structuredClone(cached.value);}
  const part=await loadClientReportBatch(tx,handles.filter(h=>h!=='accounting_entries'||request.accountingRunId),clientIds);
  const bonusAllocations=await loadPayrollBonusAllocations(tx,part.receivables.map(row=>row.recordID));
  if (bonusAllocations.length) part.bonus_allocations=bonusAllocations;
  if(historyCache){const bytes=Buffer.byteLength(JSON.stringify(part));if(bytes<=1024*1024){while(historyCache.size>=16||historyCacheBytes+bytes>8*1024*1024){const oldest=historyCache.keys().next().value;historyCacheBytes-=historyCache.get(oldest).bytes;historyCache.delete(oldest);}historyCache.set(key,{bytes,value:structuredClone(part)});historyCacheBytes+=bytes;}}
  return part;
 };
 for(const employeeId of selected){
  const data={...Object.fromEntries(PAYROLL_SOURCES.map(handle=>[handle,[]])),...shared};
  for(const handle of ['employee_targets','attendance_records','work_intervals'])data[handle]=await rows(tx,handle,{where:{employee_id:employeeId}});
  if(request.accountingRunId){const run=await tx.get('calculation_runs',request.accountingRunId);requireRecord(actor,run);data.calculation_runs=[run,...await rows(tx,'calculation_runs',{where:{supersedes_id:run.recordID}})];}
  for await(const clientIds of reportClientBatches(tx,p,{accountingRunId:request.accountingRunId,employeeId,readOnly:options[reconciliationRead]===true||options.assignmentPreflight===true,sharedCandidates})){
   const part=await history(clientIds);
   for(const handle of Object.keys(part)){
    if(handle==='certificate_dependencies'){
     data.certificate_dependencies??={};
     for(const [dependency,records]of Object.entries(part[handle]))data.certificate_dependencies[dependency]=[...(data.certificate_dependencies[dependency]??[]),...records].filter((row,i,all)=>all.findIndex(r=>r.recordID===row.recordID)===i);
    }else if(handle==='import_runs'){for(const row of part[handle]){const prior=data[handle].find(v=>v.recordID===row.recordID);requireThat(!prior||digest(prior)===digest(row),'REPORT_SOURCE_CONFLICT','Противоречивые основания импорта',409);if(!prior)data[handle].push(row);}}else (data[handle]??=[]).push(...part[handle]);
   }
  }
  // Client batches omit imported visits whose client has not been matched.
  // Read them separately so an unresolved attended visit cannot become zero.
  const unlinked=(await rows(tx,'visits',{where:{employee_id:employeeId}})).filter(visit=>!visit.client_id && visit.source_legacy_visit_id && visit.starts_at && inPeriod(visit.starts_at,p));
  const knownVisits=new Set(data.visits.map(visit=>visit.recordID));
  data.visits.push(...unlinked.filter(visit=>!knownVisits.has(visit.recordID)));
  const coverage=requirePayrollFactAssignments(data,p,assignments,employeeIds,branches,request,{collectIssues:readOnly});completeEmployees&&=coverage.completeEmployees;if(readOnly)issues.push(...coverage.issues);
  fingerprint.source({employeeId,attendance_records:data.attendance_records,work_intervals:data.work_intervals});
  if(employeeIds&&!employeeIds.includes(employeeId))continue;
  if(!assignments.some(a=>a.employee_id===employeeId))continue;
  const plan=buildPayrollPlan(data,record,{...request,employeeIds:[employeeId]},branches,options);
  lines.push(...plan.lines);issues.push(...(plan.issues??[]));Object.assign(policies,plan.policies);
  fingerprint.source({employeeId,source:plan.source});
 }
 if(readOnly){assignmentPeriodCoverage(issues,active,assignments,shared.employee_branches??[],p,branches,employeeIds,coversNetwork);if(!assignments.length&&!issues.length)issues.push({code:'PAYROLL_ASSIGNMENT_COVERAGE_INCOMPLETE',message:'Не подтверждены назначения схем для выбранной области.'});}
 fingerprint.source({completeEmployees});
 return{lines,total_minor:sum(lines).toString(),policies,source:fingerprint.watermark(),...(options[payrollReadOnly]?{issues:uniquePayrollIssues(issues)}:{}),...(options[reconciliationRead]?{reconciliationCoverage:reconciliationAssignmentCoverage(lines,shared.employees,assignments,p)}:{}),scope:{employeeIds:employeeIds??null,branchIds:branches,completeNetwork:!scopedReadOnly&&coversNetwork&&completeEmployees&&(!readOnly||!issues.length)&&(!employeeIds||active.every(e=>employeeIds.includes(e.recordID)))&&completePayrollAssignments(active,assignments,p),accountingRunId:request.accountingRunId??null,schemeOverride:options.schemeOverride??null,oldPolicyId:options.schemeOverride?String(request.oldPolicyId):null}};
}

async function payrollContext(tx,actor,r,options={}){
 let record;if(r.periodId){record=await tx.get('payroll_periods',r.periodId,{lock:true});requireRecord(actor,record);}else{const p=period(r),periods=await rows(tx,'payroll_periods'),existing=periods.filter(x=>x.period_from===p.from&&x.period_to===p.to);requireThat(existing.length<=1,'PAYROLL_PERIOD_DUPLICATE','Повтор зарплатного периода');if(!existing.length)requireThat(!periods.some(x=>x.period_from<=p.to&&x.period_to>=p.from),'PAYROLL_PERIOD_OVERLAP','Зарплатный период пересекается с существующим',409);record=existing[0]??{period_from:p.from,period_to:p.to,state:'open'};}
 requireThat(['open','calculated'].includes(record.state),'PAYROLL_PERIOD_CLOSED','Утверждённый или закрытый период неизменяем',409);
 const branches=allowedBranches(actor,r),ledger=await adjustmentLedger(tx),validated=[...await validateCurrentAdjustments(tx,actor,record,ledger),...options.additionalAdjustments??[]];for(const entry of validated){requireRecord(actor,entry.evidence.line);requireThat((!branches||!entry.line.branch_id||branches.includes(entry.line.branch_id))&&(!r.employeeIds||r.employeeIds.map(String).includes(entry.line.employee_id)),'PAYROLL_ADJUSTMENT_SCOPE_MISMATCH','Состав расчёта должен сохранять уже принятые корректировки');}
 const request={...r,priorAdjustmentSources:validated.map(entry=>entry.line.parameters_snapshot_json.adjustment)};
 const regular=options.adjustmentsOnly?emptyAdjustmentPlan(record):tx.query?await partitionedPayrollPlan(tx,actor,record,request,branches,options):buildPayrollPlan(await payrollSnapshot(tx,PAYROLL_SOURCES),record,request,branches,options);
 const plan=attachAdjustments(regular,validated);return{record,branches,plan:{...plan,scope:{...plan.scope,servicePriceCommission:options.servicePriceCommission!==false}}};
}
/** Read-only plan, using the same fact joins, rule checks and civil dates as WF-22.
 * SQL spools are transaction-local; no period, run or financial row is created. */
export async function previewCrmPayroll(tx,actor,r,{paymentAsOf,assignmentRevision,assignmentPreflight=false}={}){
 const record={period_from:date(r.periodFrom),period_to:date(r.periodTo),state:'open'};
 requireThat(record.period_from<=record.period_to,'INVALID_PERIOD','Начало периода позже окончания');
 const branches=allowedBranches(actor,r);
 const options={[payrollReadOnly]:true,paymentAsOf,assignmentRevision,assignmentPreflight};
 return tx.query?partitionedPayrollPlan(tx,actor,record,r,branches,options):buildPayrollPlan(await payrollSnapshot(tx,[...PAYROLL_SOURCES,'employee_branches']),record,r,branches,options);
}
/** Internal read-only comparison. The capability cannot be supplied by a request. */
export async function previewCrmPayrollForReconciliation(tx,actor,r){
 const record={period_from:date(r.periodFrom),period_to:date(r.periodTo),state:'open'};
 requireThat(record.period_from<=record.period_to,'INVALID_PERIOD','Начало периода позже окончания');
 const branches=allowedBranches(actor,r),options={[reconciliationRead]:true};
 return tx.query?partitionedPayrollPlan(tx,actor,record,r,branches,options):buildPayrollPlan(await payrollSnapshot(tx,PAYROLL_SOURCES),record,r,branches,options);
}
async function persistPayroll(tx,actor,r,context){let{record,plan}=context;if(!record.recordID)record=await tx.create('payroll_periods',{period_from:record.period_from,period_to:record.period_to,state:'open'});const run=await tx.create('payroll_runs',{period_id:record.recordID,state:'succeeded',policy_versions_json:stable({schemes:plan.policies,scope:{...plan.scope,dailyLines:plan.lines.length>0&&plan.lines.every(line=>line.parameters_snapshot_json.calculationMode==='yclients_v1'&&line.parameters_snapshot_json.workDate)},source_refs:plan.lines.flatMap(l=>l.parameters_snapshot_json.sources)}),source_watermark:digest(plan.source),started_at:now(),finished_at:now(),total_minor:plan.total_minor,supersedes_id:record.active_run_id});const lines=[];for(const line of plan.lines)lines.push(await tx.create('payroll_lines',{...line,payroll_run_id:run.recordID}));record=await tx.update('payroll_periods',record.recordID,{state:'calculated',active_run_id:run.recordID},{audit:true});return{period:record,run,lines,total_minor:plan.total_minor};}
export async function payroll(tx,actor,r){
 await tx.lock(`reporting:${tx.networkId}`);
 if(r.mode==='adjust_prior')return adjustPriorPayroll(tx,actor,r);
 if(r.mode==='record_attendance'){
  requireOperationPermission(actor,'payroll_attendance');requireBranch(actor,r.branchId);const employee=await tx.get('employees',r.employeeId);requireRecord(actor,employee);const workDate=date(r.workDate);requireThat(q(r.hours)<=240000n&&q(r.shifts)<=10000n,'INVALID_ATTENDANCE','В одном дне не более 24 часов и одной смены');requireThat(r.source&&typeof r.source==='object'&&!Array.isArray(r.source),'ATTENDANCE_SOURCE_REQUIRED','Укажите источник фактического табеля');
  const periods=await rows(tx,'payroll_periods');requireThat(!periods.some(p=>['approved','closed'].includes(p.state)&&p.period_from<=workDate&&p.period_to>=workDate),'PAYROLL_PERIOD_CLOSED','Табель закрытого периода неизменяем',409);if(r.approve)requireOperationPermission(actor,'payroll_approve_attendance');
  const current=(await rows(tx,'attendance_records',{where:{employee_id:String(r.employeeId),branch_id:String(r.branchId),work_date:workDate}})).filter(a=>a.employee_id===String(r.employeeId)&&a.branch_id===String(r.branchId)&&a.work_date===workDate);requireThat(current.length<=1,'DUPLICATE_ATTENDANCE','Табель содержит повтор дня');requireThat(!r.createOnly||current.length===0,'ATTENDANCE_ALREADY_EXISTS','Табель за этот день уже существует. Откройте запись и проверьте её перед изменением.',409);requireThat(!current.length||Number.isSafeInteger(r.expectedRevision),'ATTENDANCE_REVISION_REQUIRED','Откройте текущую запись табеля перед изменением',409);requireThat(current.length||r.expectedRevision===undefined,'REVISION_CONFLICT','Запись табеля больше не существует. Обновите список.',409);const values={employee_id:String(r.employeeId),branch_id:String(r.branchId),work_date:workDate,hours:qs(q(r.hours)),shifts:qs(q(r.shifts)),source_json:r.source,approved_by:r.approve?actor.id:null,operation_id:tx.operationId};const attendance=current.length?await tx.update('attendance_records',current[0].recordID,values,{expectedRevision:r.expectedRevision??null,audit:true}):await tx.create('attendance_records',values,{audit:true});return{attendance};
 }
 if(r.mode==='create_period'){requireOperationPermission(actor,'payroll_create_period');const p=period(r),existing=await rows(tx,'payroll_periods');requireThat(!existing.some(x=>x.period_from<=p.to&&x.period_to>=p.from),'PAYROLL_PERIOD_OVERLAP','Зарплатный период пересекается с существующим',409);return{period:await tx.create('payroll_periods',{period_from:p.from,period_to:p.to,state:'open'})};}
 requireThat(r.mode==='calculate','PAYROLL_MODE_REQUIRED','Выберите calculate, create_period, record_attendance или adjust_prior');return persistPayroll(tx,actor,r,await payrollContext(tx,actor,r));
}
export async function closePayroll(tx,actor,r){
 await tx.lock(`reporting:${tx.networkId}`);const record=await tx.get('payroll_periods',r.periodId,{lock:true});requireRecord(actor,record);requireThat(record.state==='calculated'&&record.active_run_id===String(r.runId),'PAYROLL_RUN_NOT_CURRENT','Выберите текущий предварительный расчёт',409);const run=await tx.get('payroll_runs',r.runId);requireThat(run.state==='succeeded'&&run.period_id===record.recordID,'PAYROLL_RUN_NOT_READY','Расчёт не завершён');
 const savedScope=run.policy_versions_json.scope,request=savedPayrollRequest(record,run);
 requireThat(savedScope.completeNetwork||r.confirmScope===true,'PAYROLL_PARTIAL_RUN','Для закрытия неполного состава явно подтвердите confirmScope после проверки списка сотрудников и филиалов',409);
 const rebuilt=await payrollContext(tx,actor,request,{schemeOverride:savedScope.schemeOverride??undefined,adjustmentsOnly:savedScope.adjustmentsOnly===true,servicePriceCommission:savedScope.servicePriceCommission===true});requireThat(digest(rebuilt.plan.source)===run.source_watermark&&rebuilt.plan.total_minor===run.total_minor,'PAYROLL_SOURCE_CHANGED','Исходные данные изменились; выполните новый расчёт',409);
 const lines=(await rows(tx,'payroll_lines',{where:{payroll_run_id:run.recordID}})).filter(l=>l.payroll_run_id===run.recordID);requireThat(lines.length===rebuilt.plan.lines.length&&sum(lines).toString()===run.total_minor&&digest(payrollLineSignatures(lines))===digest(payrollLineSignatures(rebuilt.plan.lines)),'PAYROLL_LINES_MISMATCH','Строки расчёта не сошлись с воспроизводимым расчётом');const closed=await tx.update('payroll_periods',record.recordID,{state:'closed',approved_by:actor.id,closed_at:now()},{audit:true});return{period:closed,run,total_minor:run.total_minor};
}

function reportTotals(context,family){if(family==='accounting')return context.plan.totals;if(family==='attribution')return context.plan.totals;return{total_minor:context.plan.total_minor};}
function difference(oldValue,newValue){const keys=[...new Set([...Object.keys(oldValue),...Object.keys(newValue)])];return Object.fromEntries(keys.map(key=>[key,{before:String(oldValue[key]??'0'),after:String(newValue[key]??'0'),delta:(integer(newValue[key]??'0')-integer(oldValue[key]??'0')).toString()}]));}
function policyContent(policy){const copy={...policy};for(const key of ['publication_state','published_at','published_by','content_hash','revision','updatedAt','createdAt'])delete copy[key];return stable(copy);}
async function policyComparison(tx,actor,r){
 requireThat(['accounting','attribution','payroll'].includes(r.family)&&r.oldPolicyId&&r.newPolicyId&&String(r.oldPolicyId)!==String(r.newPolicyId),'PREVIEW_POLICIES_REQUIRED','Выберите семейство и разные старую/новую версии');
 let oldContext,newContext;if(r.family==='accounting'){oldContext=await accountingContext(tx,actor,{...r,policyId:r.oldPolicyId});newContext=await accountingContext(tx,actor,{...r,policyId:r.newPolicyId},{allowDraft:true});}
 else if(r.family==='attribution'){oldContext=await attributionContext(tx,actor,{...r,policyIds:[r.oldPolicyId]});newContext=await attributionContext(tx,actor,{...r,policyIds:[r.newPolicyId]},{allowDraft:true});}
 else{oldContext=await payrollContext(tx,actor,r);newContext=await payrollContext(tx,actor,r,{schemeOverride:r.newPolicyId,allowDraft:true});requireThat(oldContext.plan.policies[String(r.oldPolicyId)]&&newContext.plan.policies[String(r.newPolicyId)],'PREVIEW_ASSIGNMENT_MISSING','Выбранная схема не участвует в назначениях');}
 const oldPolicy=r.family==='payroll'?oldContext.plan.policies[String(r.oldPolicyId)]:oldContext.policy??oldContext.policies[0],newPolicy=r.family==='payroll'?newContext.plan.policies[String(r.newPolicyId)]:newContext.policy??newContext.policies[0];
 requireThat(oldPolicy.policy_key===newPolicy.policy_key,'POLICY_SERIES_MISMATCH','Сравнивайте версии одной серии правил');
 const source=oldContext.plan.source;requireThat(digest(source)===digest(newContext.plan.source),'PREVIEW_SOURCE_MISMATCH','Версии рассчитаны по разным исходным данным');
 let before=reportTotals(oldContext,r.family),after=reportTotals(newContext,r.family);if(r.family==='attribution'){before={total_minor:before[String(r.oldPolicyId)]};after={total_minor:after[String(r.newPolicyId)]};}
 const dimension=r.family==='payroll'?'employee_id':r.family==='attribution'?'channel_id':'client_id';
 const grouped=lines=>{const values={};for(const line of lines){const key=`${line[dimension]??'unassigned'}/${line.branch_id??'network'}`;values[key]=(integer(values[key]??'0')+integer(line.amount_minor)).toString();}return values;};
 const oldGroups=oldContext.plan.entryStore?await oldContext.plan.entryStore.grouped(dimension):grouped(oldContext.plan.entries??oldContext.plan.lines),newGroups=newContext.plan.entryStore?await newContext.plan.entryStore.grouped(dimension):grouped(newContext.plan.entries??newContext.plan.lines);
 return{oldContext,newContext,oldPolicy,newPolicy,source,coverage:{before:oldContext.plan.coverageCount??oldContext.plan.coverageIssues?.length??0,after:newContext.plan.coverageCount??newContext.plan.coverageIssues?.length??0},diff:difference(before,after),breakdown:{dimension,rows:difference(oldGroups,newGroups)}};
}
export async function previewPolicy(tx,actor,r){
 await tx.lock(`reporting:${tx.networkId}`);
 if(r.mode==='preview'){
  const comparison=await policyComparison(tx,actor,r),p=r.family==='payroll'?period({periodFrom:comparison.oldContext.record.period_from,periodTo:comparison.oldContext.record.period_to}):comparison.oldContext.p;
  const request=stable({...r,mode:'preview'});delete request.operationKey;const coverageCount=comparison.newContext.plan.coverageCount??comparison.newContext.plan.coverageIssues?.length??0,coverageIssues=comparison.newContext.plan.coverageIssues??[];const result={difference:comparison.diff,breakdown:comparison.breakdown,old_policy:policyContent(comparison.oldPolicy),new_policy:policyContent(comparison.newPolicy),coverage:comparison.coverage,coverageCount,coverageIssues:coverageIssues.slice(0,REPORT_RESPONSE_LIMIT),coverageIssuesTruncated:coverageCount>coverageIssues.length,...(comparison.newContext.plan.entryStore?{issue_storage:'epilaniya_report_trace'}:{})};
  const run=await calculationRun(tx,actor,'policy_preview',p,{family:r.family,request,oldPolicyId:String(r.oldPolicyId),newPolicyId:String(r.newPolicyId),branchIds:comparison.oldContext.branches}, {[r.oldPolicyId]:comparison.oldPolicy,[r.newPolicyId]:comparison.newPolicy},comparison.source,result);if(r.family==='accounting'&&comparison.newContext.plan.entryStore)await comparison.newContext.plan.entryStore.saveIssues(tx.networkId,run.recordID);return{run,...result};
 }
 requireThat(r.mode==='activate'&&r.previewRunId&&r.expectedWatermark,'PREVIEW_APPROVAL_REQUIRED','Для применения укажите просмотренный расчёт и его watermark');
 const preview=await tx.get('calculation_runs',r.previewRunId,{lock:true});requireRecord(actor,preview);requireThat(preview.kind==='policy_preview'&&preview.state==='succeeded'&&preview.scope_json?.family,'INVALID_PREVIEW','Это не предварительный расчёт изменения правил');requireThat(!preview.activated_at,'PREVIEW_ALREADY_ACTIVATED','Этот предварительный расчёт уже применён',409);requireThat(preview.source_watermark===r.expectedWatermark,'PREVIEW_WATERMARK_MISMATCH','Подтверждён другой срез данных',409);
 const request=preview.scope_json.request,comparison=await policyComparison(tx,actor,request);requireThat(digest(comparison.source)===preview.source_watermark,'PREVIEW_SOURCE_CHANGED','Исходные данные изменились; повторите предпросмотр',409);requireThat(digest(policyContent(comparison.newPolicy))===digest(preview.result_summary_json.new_policy)&&digest(policyContent(comparison.oldPolicy))===digest(preview.result_summary_json.old_policy),'PREVIEW_POLICY_CHANGED','Правила изменились после предпросмотра',409);requireThat(comparison.newPolicy.publication_state==='published','POLICY_NOT_PUBLISHED','Перед применением опубликуйте выбранную новую версию',409);
 let result;if(request.family==='accounting')result=await persistAccounting(tx,actor,{...request,policyId:request.newPolicyId,mode:'activate'},comparison.newContext);else if(request.family==='attribution')result=await persistAttribution(tx,actor,{...request,policyIds:[request.newPolicyId],mode:'activate'},comparison.newContext);else result=await persistPayroll(tx,actor,request,comparison.newContext);
 await tx.update('calculation_runs',preview.recordID,{activated_at:now(),approved_by:actor.id,result_summary_json:{...preview.result_summary_json,activated_run_id:result.run.recordID}},{audit:true});return{previewRunId:preview.recordID,...result};
}

export function reconcileFacts(data,p,branches){
 const issues=[],cash=[],issue=(code,entity,row,details={})=>issues.push({code,entity,id:row.recordID,client_id:row.client_id,...details}),allocations=data.payment_allocations,movements=byId(data.money_movements.filter(m=>m.state==='posted'));
 for(const due of data.receivables.filter(d=>visible(d,branches))){const related=allocations.filter(a=>a.receivable_id===due.recordID),allocated=related.reduce((s,a)=>s+(a.reverses_id?-1n:1n)*integer(a.amount_minor),0n);if(allocated!==integer(due.allocated_minor??'0'))issue('RECEIVABLE_ALLOCATION_MISMATCH','receivables',due,{expected:allocated.toString(),actual:due.allocated_minor});const covered=(data.certificate_allocations??[]).filter(a=>a.receivable_id===due.recordID).reduce((n,a)=>n+(a.reverses_id?-1n:1n)*integer(a.amount_minor),0n);if(covered!==integer(due.certificate_covered_minor??0))issue('CERTIFICATE_COVERAGE_MISMATCH','receivables',due);const bonus=(data.bonus_allocations??[]).filter(a=>a.receivable_id===due.recordID).reduce((n,a)=>n+(a.reverses_id?-1n:1n)*integer(a.amount_minor),0n);if(bonus!==integer(due.bonus_covered_minor??0))issue('BONUS_COVERAGE_MISMATCH','receivables',due);const expected=integer(due.amount_minor)-integer(due.cancelled_minor??'0')-allocated-covered-bonus;if(expected<0n||expected!==integer(due.outstanding_minor??'0'))issue('RECEIVABLE_BALANCE_MISMATCH','receivables',due,{expected:expected.toString(),actual:due.outstanding_minor});}
 const certRows=data.certificate_allocations??[],certMap=byId([...certRows,...(data.certificate_dependencies?.certificate_allocations??[])]),certMoves=byId([...data.product_movements,...(data.certificate_dependencies?.product_movements??[])]),certDues=byId([...data.receivables,...(data.certificate_dependencies?.receivables??[])]),certUnits=byId([...data.client_product_units,...(data.certificate_dependencies?.client_product_units??[])]);
 for(const a of certRows){const m=certMoves.get(a.product_movement_id),d=certDues.get(a.receivable_id),u=certUnits.get(a.unit_id),original=a.reverses_id&&certMap.get(a.reverses_id);if(!m||!d||!u||u.unit_kind!=='money'||m.unit_id!==a.unit_id||m.certificate_allocation_id!==a.recordID||m.kind!==(a.reverses_id?'restore':'consume')||m.amount_minor!==a.amount_minor||m.operation_id!==a.operation_id||d.client_id!==a.client_id||d.origin_branch_id!==a.branch_id)issue('CERTIFICATE_ALLOCATION_CHAIN_MISMATCH','certificate_allocations',a);if(a.reverses_id&&(!original||original.reverses_id||original.unit_id!==a.unit_id||original.receivable_id!==a.receivable_id||m?.reverses_id!==original.product_movement_id))issue('CERTIFICATE_REVERSAL_SOURCE_MISMATCH','certificate_allocations',a);if(!a.reverses_id&&sum(certRows.filter(x=>x.reverses_id===a.recordID))>integer(a.amount_minor))issue('CERTIFICATE_OVER_REVERSED','certificate_allocations',a);}
 const allocationMap=byId(allocations);for(const a of allocations){const move=movements.get(a.money_movement_id);if(!move)issue('ALLOCATION_WITHOUT_POSTED_PAYMENT','payment_allocations',a);else if(!affectsClientBalance(move))issue(CLIENT_BALANCE_ALLOCATION_ERROR,'payment_allocations',a);if(a.reverses_id){const original=allocationMap.get(a.reverses_id);if(!original||original.receivable_id!==a.receivable_id||original.money_movement_id!==a.money_movement_id)issue('ALLOCATION_REVERSAL_SOURCE_MISMATCH','payment_allocations',a);}else{const reversed=sum(allocations.filter(x=>x.reverses_id===a.recordID));if(reversed>integer(a.amount_minor))issue('ALLOCATION_OVER_REVERSED','payment_allocations',a);}}
 for(const move of movements.values()){if(!visible(move,branches))continue;if(move.kind==='receipt'){const allocated=sum(allocations.filter(a=>a.money_movement_id===move.recordID&&!a.reverses_id));if(allocated>integer(move.amount_minor))issue('PAYMENT_OVERALLOCATED','money_movements',move,{allocated:allocated.toString(),amount:move.amount_minor});}}
 for(const sale of data.sales.filter(s=>s.state==='posted'&&visible(s,branches))){const total=sum(data.sale_items.filter(i=>i.sale_id===sale.recordID),'final_amount_minor');if(total!==integer(sale.total_minor))issue('SALE_ITEMS_TOTAL_MISMATCH','sales',sale,{expected:total.toString(),actual:sale.total_minor});}
 const opening=sourceOpeningFacts(data);
 issues.push(...sourceOpeningCoverage(data,p,branches));
 for(const unit of data.client_product_units){
  const product=data.client_products.find(p=>p.recordID===unit.client_product_id),proof=product&&sourceOpeningUnit(product,unit,data),saleItem=product&&data.sale_items.find(i=>i.recordID===product.sale_item_id),sale=saleItem&&data.sales.find(s=>s.recordID===saleItem.sale_id);
  if(sale&&!visible(sale,branches)||proof&&!visible(product,branches)&&!opening.facts.some(f=>f.unit.recordID===unit.recordID&&(!branches||branches.includes(f.branchId))))continue;
  let balance=0n;const history=data.product_movements.filter(m=>m.unit_id===unit.recordID),restored=new Set();
  const getValue=x=>unit.unit_kind==='money'?integer(x.amount_minor??'0'):q(x.quantity??'0');
  for(const move of history){
   const sign=['issue','restore'].includes(move.kind)?1n:-1n;balance+=sign*getValue(move);
   if(move.kind==='restore'){
    const original=data.product_movements.find(x=>x.recordID===move.reverses_id);
    if(!original||original.kind!=='consume'||original.unit_id!==move.unit_id||(move.certificate_allocation_id?getValue(move)>getValue(original):getValue(original)!==getValue(move)||restored.has(original.recordID)))issue('PRODUCT_RESTORE_SOURCE_MISMATCH','product_movements',move,{client_id:product?.client_id,branch_id:product?.branch_id});
    if(original)restored.add(original.recordID);
   }
  }
  if(proof){const initial=history.filter(m=>m.kind==='issue'&&!opening.externalMovements.has(m.recordID));if(initial.length!==1||getValue(initial[0])!==openingQuantity(proof.pool.opening_quantity)||initial[0].operation_id!==product.operation_id||initial[0].network_id!==product.network_id)issue('SOURCE_PRODUCT_OPENING_MISMATCH','client_product_units',unit,{client_id:product.client_id,branch_id:product.branch_id});}
  const current=unit.unit_kind==='money'?integer(unit.remaining_minor):q(unit.remaining_quantity),issued=unit.unit_kind==='money'?integer(unit.issued_minor):q(unit.issued_quantity);
  if(balance<0n||balance>issued||balance!==current)issue('PRODUCT_BALANCE_MISMATCH','client_product_units',unit,{client_id:product?.client_id,branch_id:product?.branch_id,expected:balance.toString(),actual:current.toString()});
 }
 for(const account of data.cash_accounts.filter(a=>visible(a,branches))){let balance=integer(account.opening_balance_minor??'0');const history=[...movements.values()].filter(m=>Date.parse(m.occurred_at)<Date.parse(p.end)&&(!account.opening_balance_at||Date.parse(m.occurred_at)>=Date.parse(account.opening_balance_at)));for(const m of history){const amount=integer(m.amount_minor);if(m.cash_account_id===account.recordID)balance+=(m.kind==='receipt'?1n:-1n)*amount;if(m.kind==='transfer'&&m.destination_account_id===account.recordID)balance+=amount;}cash.push({cash_account_id:account.recordID,balance_minor:balance.toString(),as_of:p.to});if(balance<0n)issue('NEGATIVE_CASH_BALANCE','cash_accounts',account,{balance_minor:balance.toString()});}
 const grouped=new Map();for(const entry of data.attribution_entries.filter(e=>visible(e,branches))){const key=`${entry.calculation_run_id}/${entry.policy_id}/${entry.source_entity}/${entry.source_record_id}`,g=grouped.get(key)??{weight:0n,amount:0n,entry};g.weight+=integer(entry.weight_bps);g.amount+=integer(entry.amount_minor);grouped.set(key,g);}for(const g of grouped.values()){if(g.weight!==10000n)issue('ATTRIBUTION_WEIGHTS_MISMATCH','attribution_entries',g.entry,{weight_bps:g.weight.toString()});const run=data.calculation_runs.find(r=>r.recordID===g.entry.calculation_run_id),trace=run?.result_summary_json?.trace?.find(t=>t.policy_id===g.entry.policy_id&&t.fact===`${g.entry.source_entity}:${g.entry.source_record_id}`);if(!trace||integer(trace.amount_minor)!==g.amount)issue('ATTRIBUTION_SOURCE_TOTAL_MISMATCH','attribution_entries',g.entry,{expected:trace?.amount_minor,actual:g.amount.toString()});}
 for(const event of data.integration_events.filter(e=>['unknown_effect','failed'].includes(e.state)))issue(event.state==='unknown_effect'?'INTEGRATION_UNKNOWN_EFFECT':'INTEGRATION_FAILED','integration_events',event,{error_code:event.error_code});
 return{ok:issues.length===0,issues,cash_balances:cash,checked_at:now()};
}
export async function scopedReconciliationIssues(tx,actor,branches,problems){
 if(!branches)return problems;
 // Global integrity scans may find records outside the client closure. Apply
 // the same branch visibility as record reads before exposing or acting on them.
 const scopedActor={...actor,superuser:false,branches,access:{...actor.access,allBranches:false,...(actor.superuser?{readableModules:[...new Set(problems.map(p=>p.entity))]}:{})}};
 const visibleKeys=new Set();
 for(const handle of new Set(problems.map(p=>p.entity))){
  if(!scopedActor.access.readableModules?.includes(handle))continue;
  const ids=[...new Set(problems.filter(p=>p.entity===handle).map(p=>p.id))];
  for(let offset=0;offset<ids.length;offset+=500){
   const records=await rows(tx,handle,{ids:ids.slice(offset,offset+500)});
   for(const record of filterRecords(scopedActor,handle,records))visibleKeys.add(`${handle}/${record.recordID}`);
  }
 }
 return problems.filter(p=>p.category==='coverage'?scopedActor.access.readableModules?.includes(p.entity)&&p.branch_id&&branches.includes(p.branch_id):visibleKeys.has(`${p.entity}/${p.id}`));
}
export async function reconcile(tx,actor,r){
 const p=period(r),branches=allowedBranches(actor,r);await tx.lock(`reporting:${tx.networkId}`);
 const handles=['certificate_allocations','money_movements','receivables','payment_allocations','sales','sale_items','client_product_units','client_products','product_movements','source_package_snapshots','import_runs','service_deliveries'];
 if(!tx.query){
  const data=await snapshot(tx,[...handles,'cash_accounts','attribution_entries','calculation_runs','integration_events']),report=reconcileFacts(data,p,branches);
  const run=await calculationRun(tx,actor,'policy_preview',p,{purpose:'reconciliation',branchIds:branches},{},data,report),tasks=[];
  for(const problem of report.issues.filter(x=>x.client_id&&x.category!=='coverage')){const key=`reconciliation:${problem.code}:${problem.entity}:${problem.id}`,prior=await tx.list('sales_tasks',{where:{dedupe_key:key}});if(prior.some(t=>!t.done_at))continue;tasks.push(await tx.create('sales_tasks',{client_id:problem.client_id,title:`Проверить расхождение: ${problem.code}`,assigned_to:actor.id,dedupe_key:key,due_at:now()}));}return{run,report,tasks};
 }
 const store=await ReportSpool.create(tx),issues=[],cash=[];let issueCount=0;
 const addIssues=async problems=>{const visible=await scopedReconciliationIssues(tx,actor,branches,problems);const added=await store.add(visible,{category:'issue',key:problem=>`${problem.code}/${problem.entity}/${problem.id}`});issueCount+=added.count;issues.push(...added.sample.slice(0,Math.max(0,REPORT_RESPONSE_LIMIT-issues.length)));};
 const clientBatch=async ids=>{const data={...await loadClientReportBatch(tx,handles,ids),cash_accounts:[],attribution_entries:[],calculation_runs:[],integration_events:[]};data.bonus_allocations=await readBonusAllocations(tx,{receivableIds:data.receivables.map(row=>row.recordID)});store.source(data);await addIssues(reconcileFacts(data,p,branches).issues);};
 let ids=[];for await(const client of scanReportRows(tx,'clients')){ids.push(client.recordID);if(ids.length===50){await clientBatch(ids);ids=[];}}if(ids.length)await clientBatch(ids);
 for await(const event of reconcileReportGroups(tx,p,branches)){if(event.cash)cash.push(event.cash);if(event.issue)await addIssues([event.issue]);store.source(event);}
 for await(const event of scanReportRows(tx,'integration_events',{where:{state:['unknown_effect','failed']}})){
  store.source({integration_event:event});await addIssues([{code:event.state==='unknown_effect'?'INTEGRATION_UNKNOWN_EFFECT':'INTEGRATION_FAILED',entity:'integration_events',id:event.recordID,...(event.client_id?{client_id:event.client_id}:{}),error_code:event.error_code}]);
 }
 const report={ok:issueCount===0,issues,issueCount,issuesTruncated:issueCount>issues.length,cash_balances:cash,checked_at:now(),issue_storage:'epilaniya_report_trace'};
 const run=await calculationRun(tx,actor,'policy_preview',p,{purpose:'reconciliation',branchIds:branches},{},store.watermark(),report);await store.saveIssues(tx.networkId,run.recordID);
 const tasks=[];let taskCount=0;
 for await(const problem of store.scan('issue')){if(!problem.client_id||problem.category==='coverage')continue;const key=`reconciliation:${problem.code}:${problem.entity}:${problem.id}`,prior=await tx.list('sales_tasks',{where:{dedupe_key:key}});if(prior.some(t=>!t.done_at))continue;const task=await tx.create('sales_tasks',{client_id:problem.client_id,title:`Проверить расхождение: ${problem.code}`,assigned_to:actor.id,dedupe_key:key,due_at:now()});taskCount++;if(tasks.length<REPORT_RESPONSE_LIMIT)tasks.push(task);}
 return{run,report,tasks,taskCount};
}

export const reportingHandlers={'WF-22':payroll,'WF-23':closePayroll,'WF-25':previewPolicy,'WF-28':reconcile,'WF-31':accounting,'WF-32':attribution,'WF-33':analytics};
