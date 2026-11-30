import {createHash} from 'node:crypto';
import {requirePayrollVisitPayment,requirePayrollProductPayment} from './payroll-payment-proof.mjs';
import {DomainError} from '../errors.mjs';
import {requireThat} from '../errors.mjs';
import {integer,quantity,nonnegativeQuantity,linePrice,roundDivide,stable} from '../math.mjs';
import {sourceLocalToInstant} from '../imports/source-visit-plan.mjs';
import {calculateYclientsPayroll,validateYclientsPayrollRule} from './payroll-yclients-calculator.mjs';
import {importedPayrollAssignment,payrollAssignmentCorrection} from './payroll-assignment-source.mjs';
import {payrollBonusBasisOnDay} from './payroll-bonus-basis.mjs';

const hash=value=>createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');
const rows=(data,handle)=>data[handle]??[];
const fail=(ok,code,message,details={})=>requireThat(ok,code,message,409,details);
const date=value=>{fail(typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString().slice(0,10)===value,'INVALID_PAYROLL_DATE','Нужна действительная локальная дата');return value;};
function day(at,timezone){
 fail(typeof at==='string'&&Number.isFinite(Date.parse(at)),'PAYROLL_FACT_DATE_REQUIRED','Нет даты исходного факта');
 const parts=new Intl.DateTimeFormat('en-CA',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date(at));
 const get=type=>parts.find(part=>part.type===type).value;return `${get('year')}-${get('month')}-${get('day')}`;
}
const ref=(entity,row,extra={})=>({entity,id:row.recordID,...extra});
const sortRecords=values=>[...values].sort((a,b)=>a.recordID.localeCompare(b.recordID,'en',{numeric:true}));

/** Verify the immutable graph emitted by the settings importer, not its claimed hash alone. */
function importedGraph(data,assignment,scheme,scope,get,alias){
 fail(scheme.publication_state==='published'&&scheme.calculation_mode==='yclients_v1','SOURCE_SCHEME_NOT_ELIGIBLE','Нужна опубликованная схема YCLIENTS');
 const source=scheme.source_scheme_json;
 fail(source&&source.sourceTenant===scope.tenant&&source.sourceSchemeId===scheme.source_scheme_id&&Array.isArray(source.conditionalRules)&&source.conditionalRules.length===0,'SOURCE_SCHEME_GRAPH_NOT_SUPPORTED','Условная схема пока не поддержана');
 const links=rows(data,'payroll_scheme_rules').filter(row=>row.scheme_id===scheme.recordID);
 fail(links.length===1&&!links[0].criterion_id&&links[0].sort_order==='0','SOURCE_SCHEME_GRAPH_NOT_SUPPORTED','Нужно одно стандартное правило без критерия');
 const link=scope.row(links[0]);fail(link.branch_id===scope.branch,'SOURCE_RULE_IDENTITY_MISMATCH','Правило относится к другому филиалу');
 const rule=scope.row(get('payroll_rules',link.rule_id));
 fail(rule.publication_state==='published'&&rule.branch_id===scope.branch&&rule.source_tenant===scope.tenant&&rule.source_rule_id===source.standardRuleId&&rule.rule_json?.sourceTenant===scope.tenant&&rule.rule_json?.sourceRuleId===rule.source_rule_id,'SOURCE_RULE_IDENTITY_MISMATCH','Исходное правило не совпадает со схемой');
 validateYclientsPayrollRule(rule.rule_json);
 fail(scheme.effective_from===source.capturedAt&&rule.effective_from===source.capturedAt,'SOURCE_SETTINGS_CAPTURE_MISMATCH','Версии схемы и правила получены из разных срезов');
 const rawRule={sourceTenant:rule.source_tenant,sourceRuleId:rule.source_rule_id,name:rule.name,ruleJson:rule.rule_json,sourceHash:rule.source_hash};
 fail(rule.content_hash===hash({kind:'rule',source:rawRule,effective_from:rule.effective_from}),'SOURCE_RULE_CHANGED','Содержание опубликованного правила изменилось');
 const rawScheme=structuredClone(source);for(const key of ['capturedAt','sourcePacketHash','originalRateVersionUnknown'])delete rawScheme[key];
 fail(scheme.source_hash===hash(rawScheme),'SOURCE_SCHEME_CHANGED','Исходная схема изменилась');
 const assigned=sortRecords(rows(data,'employee_motivation').filter(row=>row.scheme_id===scheme.recordID));
 fail(assigned.some(row=>row.recordID===assignment.recordID&&hash(row)===hash(assignment)),'SOURCE_ASSIGNMENT_IDENTITY_MISMATCH','Назначение отсутствует в графе схемы');
 const originalAssignments=assigned.map(importedPayrollAssignment).filter(Boolean).map(row=>{
  scope.row(row);fail(row.branch_id===scope.branch&&row.source_tenant===scope.tenant&&row.source_assignment_key&&row.source_employee_id,'SOURCE_ASSIGNMENT_IDENTITY_MISMATCH','Нет точного исходного назначения');
  fail(!row.individual_parameters_json||Object.keys(row.individual_parameters_json).length===0,'SOURCE_INDIVIDUAL_PARAMETERS_UNSUPPORTED','Индивидуальные параметры требуют отдельного расчёта');
  const result={sourceTenant:scope.tenant,sourceSchemeId:scheme.source_scheme_id,sourceEmployeeId:row.source_employee_id,employeeId:row.employee_id,validFrom:row.valid_from,sourceAssignmentKey:row.source_assignment_key};
  if(row.valid_to!==null&&row.valid_to!==undefined)result.validTo=row.valid_to;return result;
 });
 const graph=assignments=>({format:'payrollgraph.v1',source_scheme:source,assignments,links:[{sourceRuleId:rule.source_rule_id,sourceCriterionId:null,sortOrder:0,ruleHash:rule.content_hash,criterionHash:null,source:{kind:'standard'}}]});
 // Source JSON distinguishes an omitted optional date from an explicit null.
 // Recover either representation per assignment, with a bounded search.
 const nullable=originalAssignments.map((row,index)=>row.validTo===undefined?index:-1).filter(index=>index>=0);
 let proven=hash(graph(originalAssignments))===scheme.content_hash;
 if(!proven){
  const explicit=originalAssignments.map(row=>({...row,validTo:row.validTo??null}));proven=hash(graph(explicit))===scheme.content_hash;
 }
 if(!proven&&nullable.length<=10)for(let mask=1;mask<(1<<nullable.length)&&!proven;mask++){
  const candidate=structuredClone(originalAssignments);nullable.forEach((index,bit)=>{if(mask&(1<<bit))candidate[index].validTo=null;});proven=hash(graph(candidate))===scheme.content_hash;
 }
 fail(proven,'SOURCE_GRAPH_PROOF_REQUIRED','Не удалось воспроизвести неизменяемый граф исходной схемы');
 const original=importedPayrollAssignment(assignment);
 if(original||payrollAssignmentCorrection(assignment))alias('employees',assignment.employee_id,assignment.source_employee_id);
 alias('branches',scope.branch,scope.tenant);
 return rule;
}

/** Replay the established cumulative minor-unit valuation of one issued product unit. */
function consumptionValues(data,unit,scope){
 const total=unit.unit_kind==='money'?integer(unit.issued_minor):quantity(unit.issued_quantity),allocated=integer(unit.allocated_revenue_minor);
 fail(total>0n&&allocated>=0n,'PRODUCT_ACCOUNTING_SOURCE_MISSING','Нет зафиксированной стоимости единицы продукта');
 let used=0n,value=0n;const amounts=new Map(),originals=new Map(),restored=new Set();
 const movements=rows(data,'product_movements').filter(row=>row.unit_id===unit.recordID).sort((a,b)=>Date.parse(a.occurred_at)-Date.parse(b.occurred_at)||a.recordID.localeCompare(b.recordID,'en',{numeric:true}));
 for(const movement of movements){
  scope.row(movement);fail(Number.isFinite(Date.parse(movement.occurred_at)),'PAYROLL_FACT_DATE_REQUIRED','Нет даты движения продукта');
  if(movement.kind==='issue')continue;
  const delta=unit.unit_kind==='money'?integer(movement.amount_minor):nonnegativeQuantity(movement.quantity);
  if(movement.kind==='restore'){
   const original=originals.get(movement.reverses_id);fail(original&&!restored.has(original.recordID)&&delta===(unit.unit_kind==='money'?integer(original.amount_minor):quantity(original.quantity))&&used>=delta,'INVALID_PRODUCT_REVERSAL','Неверное или повторное восстановление продукта');
   const originalValue=amounts.get(original.recordID);used-=delta;value-=originalValue;amounts.set(movement.recordID,-originalValue);restored.add(original.recordID);continue;
  }
  fail(['consume','cancel','expire'].includes(movement.kind)&&delta>=0n&&used+delta<=total,'PRODUCT_QUANTITY_EXCESS','Движения превышают выданный объём');
  fail(movement.kind!=='consume'||delta>0n,'INVALID_QUANTITY','Списание продукта должно иметь положительное количество');
  const next=roundDivide(allocated*(used+delta),total),amount=next-value;used+=delta;value=next;amounts.set(movement.recordID,amount);if(movement.kind==='consume')originals.set(movement.recordID,movement);
 }
 return amounts;
}

/** Pure native-fact adapter. No source snapshots, payment effects, settings or records are changed. */
export function buildCrmYclientsPayroll(data,{assignment,scheme,from,to,timezone,requirePaymentProof=false,collectUnconfirmed=false,servicePriceCommission=true,paymentAsOf}){
 const dependencies=data.certificate_dependencies??{};
 data={...data};for(const handle of ['client_products','client_product_units','product_movements','service_deliveries','visit_items']){
  const primary=rows(data,handle),ids=new Set(primary.map(row=>row.recordID));data[handle]=[...primary,...(dependencies[handle]??[]).filter(row=>!ids.has(row.recordID))];
 }
 date(from);date(to);fail(from<=to,'INVALID_PAYROLL_PERIOD','Начало периода позже окончания');
 fail(timezone,'BRANCH_TIMEZONE_REQUIRED','Нужен часовой пояс филиала');
 const network=assignment?.network_id,branch=assignment?.branch_id,tenant=scheme?.source_tenant,employee=assignment?.employee_id;
 fail(network&&branch&&tenant&&employee&&assignment.scheme_id===scheme?.recordID,'SOURCE_ASSIGNMENT_IDENTITY_MISMATCH','Назначение не соответствует исходной схеме');
 const scope={network,branch,tenant,row(row){fail(row&&row.network_id===network,'NETWORK_FORBIDDEN','Факт относится к другой сети');return row;}};
 scope.row(scheme);
 fail(!assignment.source_tenant||assignment.source_tenant===tenant,'SOURCE_TENANT_MISMATCH','Назначение относится к другому источнику');
 fail(assignment.valid_from<=from&&(!assignment.valid_to||assignment.valid_to>=to),'MOTIVATION_ASSIGNMENT_REQUIRED','Назначение не покрывает выбранные даты');
 const maps=new Map();
 const get=(handle,id)=>{
  if(!maps.has(handle)){const map=new Map();for(const row of rows(data,handle)){fail(!map.has(row.recordID),'DUPLICATE_PAYROLL_FACT','Повторён ID исходного факта',{entity:handle,id:row.recordID});map.set(row.recordID,row);}maps.set(handle,map);}
  return scope.row(maps.get(handle).get(id));
 };
 const alias=(handle,id,expected)=>{
  let matches=rows(data,'external_ids').filter(row=>row.source_system==='yclients'&&row.source_tenant===tenant&&row.target_module===handle&&row.target_record_id===id&&row.entity_kind===handle);
  if(matches.length===0&&['branches','services'].includes(handle)){
   matches=rows(data,'external_ids').filter(row=>row.source_system==='yclients'&&['epilaniya-catalog-20260925',...(handle==='services'?['624783']:[])].includes(row.source_tenant)&&row.target_module===handle&&row.target_record_id===id&&row.entity_kind===handle&&(!expected||row.external_id===expected));
   if(handle==='services'&&matches.length===1){
    const offers=rows(data,'external_ids').filter(row=>row.source_system==='yclients'&&row.source_tenant===matches[0].source_tenant&&row.entity_kind==='service_offers'&&row.target_module==='service_offers'&&row.external_id===`${tenant}:${matches[0].external_id}`);
    fail(offers.length===1,'PAYROLL_SOURCE_MAPPING_REQUIRED','Глобальному каталогу нужно точное сопоставление предложения филиала');scope.row(offers[0]);
    const offer=get('service_offers',offers[0].target_record_id);fail(offer.branch_id===branch&&offer.service_id===id,'SOURCE_TENANT_MISMATCH','Предложение каталога относится к другому филиалу');
   }
  }
  fail(matches.length===1,'PAYROLL_SOURCE_MAPPING_REQUIRED','Нужно единственное точное исходное сопоставление',{entity:handle,id});scope.row(matches[0]);
  fail(rows(data,'external_ids').filter(row=>row.source_system==='yclients'&&row.source_tenant===matches[0].source_tenant&&row.entity_kind===handle&&row.external_id===matches[0].external_id).length===1,'PAYROLL_SOURCE_MAPPING_REQUIRED','Исходная позиция сопоставлена с несколькими записями');
  fail(matches[0].external_id&&(!expected||matches[0].external_id===expected),'SOURCE_IDENTITY_MISMATCH','Исходный ID не совпадает с назначением');return matches[0];
 };
 const rule=importedGraph(data,assignment,scheme,scope,get,alias),ruleJson=rule.rule_json;
 const start=sourceLocalToInstant(`${from}T00:00:00`,timezone),last=sourceLocalToInstant(`${to}T23:59:59`,timezone);
 for(const policy of [scheme,rule])fail(policy.effective_from&&Date.parse(policy.effective_from)<=Date.parse(start)&&(!policy.effective_to||Date.parse(policy.effective_to)>Date.parse(last)),'SCHEME_PERIOD_MISMATCH','Версия правил не покрывает фактические даты начисления');
 const branchRecord=get('branches',branch);fail(branchRecord.timezone===timezone,'PAYROLL_TIMEZONE_MISMATCH','Часовой пояс не совпадает с филиалом');
 const selected=workDate=>workDate>=from&&workDate<=to;
 const catalogIdentity=(handle,id,part)=>{
  const item=get(handle,id),mapping=alias(handle,id),exceptions=ruleJson[part].exceptions;
  const categories=[...new Set(exceptions.filter(entry=>entry.itemId===mapping.external_id).map(entry=>entry.categoryId))];
  fail(categories.length<=1,'PAYROLL_SOURCE_CATEGORY_AMBIGUOUS','Исходная позиция имеет конкурирующие категории');
  const categoryKind=part==='services'?'payroll_service_categories':'payroll_goods_categories';
  const categoryAliases=rows(data,'external_ids').filter(row=>row.source_system==='yclients'&&row.source_tenant===tenant&&row.entity_kind===categoryKind&&row.target_module===handle&&row.target_record_id===id);
  fail(categoryAliases.length<=1,'PAYROLL_SOURCE_CATEGORY_AMBIGUOUS','Для исходной позиции найдено несколько категорий');
  let categoryMapping=null,categoryId;
  if(categoryAliases.length){
   categoryMapping=scope.row(categoryAliases[0]);const identity=categoryMapping.external_id?.split(':');
   fail(identity?.length===2&&identity[0]===mapping.external_id&&/^\d+$/.test(identity[1])&&identity[1]!=='0','PAYROLL_SOURCE_CATEGORY_REQUIRED','Сопоставление категории не соответствует исходной позиции');categoryId=identity[1];
   fail(rows(data,'external_ids').filter(row=>row.source_system==='yclients'&&row.source_tenant===tenant&&row.entity_kind===categoryKind&&row.external_id===categoryMapping.external_id).length===1,'PAYROLL_SOURCE_CATEGORY_AMBIGUOUS','Исходная категория сопоставлена с несколькими записями');
  }
  if(part==='goods'&&(item.source_category_tenant||item.source_category_id)){
   fail(item.source_category_tenant===tenant&&/^[1-9][0-9]*$/.test(item.source_category_id??''),'PAYROLL_SOURCE_CATEGORY_REQUIRED','Категория товара не подтверждена для исходного филиала');
   fail(!categoryId||categoryId===item.source_category_id,'PAYROLL_SOURCE_CATEGORY_CONFLICT','Исходная категория товара и сопоставление расходятся');
   categoryId=item.source_category_id;
  }
  fail(!categoryId||categories.length===0||categories[0]===categoryId,'PAYROLL_SOURCE_CATEGORY_CONFLICT','Каталог и исключение правила указывают разные категории');
  fail(categoryId||categories.length===1||exceptions.length===0,'PAYROLL_SOURCE_CATEGORY_REQUIRED','Для исключений нужна подтверждённая исходная категория');
  return {item,mapping,categoryMapping,sourceItemId:mapping.external_id,sourceCategoryId:categoryId??categories[0]??'crm:unmapped-category'};
 };
 const lines=[],issues=[],originalLines=new Map(),reversed=new Set(),factKeys=new Set();
 const baseFact=(sourceKey,workDate,kind)=>({sourceKey,sourceTenant:tenant,employeeId:employee,workDate,kind});
 const calculate=(fact,sources,serviceDetails)=>{
  fail(!factKeys.has(fact.sourceKey),'DUPLICATE_PAYROLL_FACT','Один факт попал в начисление дважды');factKeys.add(fact.sourceKey);
  const result=calculateYclientsPayroll({rule:ruleJson,facts:[fact],servicePriceCommission,employeeId:employee,dateFrom:from,dateTo:to,coverage:{verified:true,complete:true,sourceTenant:tenant,employeeId:employee,dateFrom:from,dateTo:to}});
  const issue=result.issues[0];fail(result.complete,issue?.code??'PAYROLL_CALCULATION_INCOMPLETE',issue?.message??'Расчёт не завершён');
  const calculation=result.lines[0];if(!calculation)return null;
  const baseQuantity=fact.kind==='attendance'?(ruleJson.salary.unit==='hour'?fact.hours:fact.shifts):fact.quantity;
  const line={employee_id:employee,branch_id:branch,source_entity:sources[0].entity,source_record_id:sources[0].id,base_quantity:baseQuantity,base_minor:calculation.baseMinor,amount_minor:calculation.amountMinor,
   parameters_snapshot_json:structuredClone({calculationMode:'yclients_v1',...(servicePriceCommission?{servicePriceCommission:true}:{}),...(servicePriceCommission||serviceDetails?.bonusCommissionPolicy?serviceDetails:{}),workDate:fact.workDate,rule,scheme,assignment,sources,fact,calculation,absentMechanisms:['native_cashback','native_promotion_discount']})};
  lines.push(line);originalLines.set(fact.sourceKey,line);return line;
 };
 const reverse=(key,workDate,sources,originalKey,originalDay,ratio)=>{
  fail(selected(originalDay),'PAYROLL_PRIOR_PERIOD_ADJUSTMENT_REQUIRED','Сторно требует отдельной корректировки исходного периода');
  fail(!reversed.has(key),'DUPLICATE_PAYROLL_REVERSAL','Повторено сторно начисления');reversed.add(key);
  const original=originalLines.get(originalKey);if(!original)return;
  const numerator=ratio?.numerator??1n,denominator=ratio?.denominator??1n;
  const amount=ratio?ratio.amount:integer(original.amount_minor),base=ratio?.baseAmount??roundDivide(integer(original.base_minor)*numerator,denominator);
  lines.push({...structuredClone(original),source_entity:sources[0].entity,source_record_id:sources[0].id,base_quantity:undefined,base_minor:(-base).toString(),amount_minor:(-amount).toString(),parameters_snapshot_json:{...structuredClone(original.parameters_snapshot_json),workDate,sources:[...sources,...original.parameters_snapshot_json.sources],reversal:{originalSourceKey:originalKey,originalCalculation:original.parameters_snapshot_json.calculation,...(ratio?.evidence??{})},calculation:{...original.parameters_snapshot_json.calculation,sourceKey:key,workDate,baseMinor:(-base).toString(),amountMinor:(-amount).toString()}}});
 };
 const productMemo=new Map();
 const positiveReward=reward=>integer(reward.type==='percentage'?reward.rateBps:reward.amountMinor)>0n;
 const goodsMayRewardProduct=positiveReward(ruleJson.goods.defaultReward)||ruleJson.goods.exceptions.some(entry=>positiveReward(entry.reward));
 if(goodsMayRewardProduct)for(const item of rows(data,'sale_items').filter(row=>['package','certificate'].includes(row.kind))){
  const sale=get('sales',item.sale_id);if(sale.state!=='posted'||sale.seller_id!==employee||sale.branch_id!==branch||!selected(day(sale.sold_at,timezone)))continue;scope.row(item);
  // Loyalty product template IDs belong to a different namespace from source goods IDs.
  // No verified loyalty-product -> source-goods mapping is implemented yet.
  fail(false,'PAYROLL_PRODUCT_GOODS_MAPPING_REQUIRED','Для начисления продавцу продукта нужно подтверждённое сопоставление с исходным товаром',{entity:'sale_items',id:item.recordID});
 }
 for(const delivery of sortRecords(rows(data,'service_deliveries').filter(row=>!row.reverses_id&&row.employee_id===employee&&row.branch_id===branch))){
  scope.row(delivery);const visit=get('visits',delivery.visit_id),workDate=day(visit.starts_at,timezone);if(!selected(workDate))continue;
  try {
  fail(rows(data,'service_deliveries').filter(row=>!row.reverses_id&&row.visit_item_id===delivery.visit_item_id).length===1,'DUPLICATE_PAYROLL_FACT','Позиция визита имеет несколько исходных оказаний');
  if (requirePaymentProof) fail(rows(data,'visit_items').some(row=>row.recordID===delivery.visit_item_id) && rows(data,'services').some(row=>row.recordID===delivery.service_id), 'PAYROLL_VISIT_PAYMENT_UNCONFIRMED','Не подтверждена позиция или услуга оказания.');
  const item=get('visit_items',delivery.visit_item_id),service=get('services',delivery.service_id);
  fail(visit.employee_id===employee&&visit.branch_id===branch&&visit.client_id===delivery.client_id&&item.visit_id===visit.recordID&&item.service_id===service.recordID&&quantity(item.quantity)===quantity(delivery.quantity),'PAYROLL_DELIVERY_SOURCE_MISMATCH','Факт оказания не соответствует визиту');
  const identity=catalogIdentity('services',service.recordID,'services'),price=linePrice(item.base_unit_price_minor,item.quantity,item.discount_bps);
  fail(price.final===integer(item.final_amount_minor),'PAYROLL_PRICE_MISMATCH','Стоимость услуги не соответствует зафиксированной скидке');
  const fact={...baseFact(`service_deliveries:${delivery.recordID}`,workDate,'service'),sourceItemId:identity.sourceItemId,sourceCategoryId:identity.sourceCategoryId,attended:true,quantity:item.quantity,grossMinor:price.gross.toString(),discountMinor:price.discount.toString(),promotionDiscountMinor:'0',cashbackMinor:'0',certificateMinor:'0',packageMinor:'0'};
  const sources=[ref('service_deliveries',delivery),ref('visit_items',item),ref('visits',visit),ref('services',service),ref('external_ids',identity.mapping)];
  if(identity.categoryMapping)sources.push(ref('external_ids',identity.categoryMapping));
  const saleItemId=item.sale_item_id ?? delivery.sale_item_id;
  if(delivery.sale_item_id||item.sale_item_id){
   fail(item.sale_item_id && (!delivery.sale_item_id || delivery.sale_item_id===item.sale_item_id),'PAYROLL_DELIVERY_SOURCE_MISMATCH','Оказание и визит относятся к разным продажам');
   if (requirePaymentProof) {const sold=rows(data,'sale_items').find(row=>row.recordID===saleItemId);fail(sold && rows(data,'sales').some(row=>row.recordID===sold.sale_id),'PAYROLL_VISIT_PAYMENT_UNCONFIRMED','Не подтверждена связь с продажей оказания.');}
   const soldItem=get('sale_items',saleItemId),sale=get('sales',soldItem.sale_id);
   fail(soldItem.kind==='service'&&soldItem.service_id===service.recordID&&sale.state==='posted'&&sale.client_id===delivery.client_id&&sale.branch_id===branch&&(!delivery.sale_item_id?sale.visit_id===visit.recordID:!sale.visit_id||sale.visit_id===visit.recordID),'PAYROLL_DELIVERY_SOURCE_MISMATCH','Нет исходной продажи оказанной услуги');
   fail(quantity(soldItem.quantity)===quantity(delivery.quantity)&&rows(data,'service_deliveries').filter(row=>!row.reverses_id&&(row.sale_item_id===soldItem.recordID||row.visit_item_id===item.recordID)).length===1&&rows(data,'visit_items').filter(row=>row.sale_item_id===soldItem.recordID).length===1,'PAYROLL_SOLD_ITEM_RECONCILIATION_REQUIRED','Проданная позиция неоднозначно связана с оказанием');
   sources.push(ref('sale_items',soldItem),ref('sales',sale));
  }
  const dues=rows(data,'receivables').filter(row=>saleItemId&&row.sale_item_id===saleItemId),dueIds=new Set(dues.map(row=>row.recordID));
  const allocations=rows(data,'certificate_allocations').filter(row=>dueIds.has(row.receivable_id)),allocationMap=new Map(allocations.map(row=>[row.recordID,row])),modernMoves=new Set(),modernUnits=new Set();
  fail(allocationMap.size===allocations.length,'PAYROLL_CERTIFICATE_RECONCILIATION_REQUIRED','Повторено распределение сертификата');
  let coverage=0n,dueTotal=0n;
  for(const due of dues){
   scope.row(due);fail(due.client_id===delivery.client_id&&due.origin_branch_id===branch,'PAYROLL_CERTIFICATE_RECONCILIATION_REQUIRED','Обязательство относится к другому клиенту или филиалу');
   const dueAmount=integer(due.amount_minor),cancelled=integer(due.cancelled_minor??0),paid=integer(due.allocated_minor??0);dueTotal+=dueAmount;
   fail(dueAmount>0n&&cancelled>=0n&&paid>=0n,'PAYROLL_CERTIFICATE_RECONCILIATION_REQUIRED','Недопустимая сумма обязательства');
   let net=0n;
   for(const allocation of allocations.filter(row=>row.receivable_id===due.recordID)){
    scope.row(allocation);const move=get('product_movements',allocation.product_movement_id),unit=get('client_product_units',allocation.unit_id),product=get('client_products',unit.client_product_id),amount=integer(allocation.amount_minor);
    if (requirePaymentProof) fail(product.client_id===due.client_id,'PAYROLL_VISIT_PAYMENT_UNCONFIRMED','Владелец сертификата требует отдельного подтверждения.');
    fail(amount>0n&&allocation.client_id===due.client_id&&allocation.branch_id===branch&&unit.unit_kind==='money'&&product.kind==='certificate'&&move.unit_id===unit.recordID&&move.certificate_allocation_id===allocation.recordID&&move.kind===(allocation.reverses_id?'restore':'consume')&&integer(move.amount_minor)===amount&&allocation.operation_id&&move.operation_id===allocation.operation_id&&(!move.service_delivery_id||move.service_delivery_id===delivery.recordID)&&!modernMoves.has(move.recordID),'PAYROLL_CERTIFICATE_RECONCILIATION_REQUIRED','Нарушена связь распределения и движения сертификата');
    if(allocation.reverses_id){const original=allocationMap.get(allocation.reverses_id);fail(original&&!original.reverses_id&&original.unit_id===allocation.unit_id&&original.receivable_id===due.recordID&&move.reverses_id===original.product_movement_id,'PAYROLL_CERTIFICATE_RECONCILIATION_REQUIRED','Неверное восстановление сертификата');}
    else{const restored=allocations.filter(row=>row.reverses_id===allocation.recordID).reduce((sum,row)=>sum+integer(row.amount_minor),0n);fail(restored<=amount,'PAYROLL_CERTIFICATE_RECONCILIATION_REQUIRED','Восстановление превышает списание сертификата');}
    modernMoves.add(move.recordID);modernUnits.add(unit.recordID);net+=allocation.reverses_id?-amount:amount;
    sources.push(ref('certificate_allocations',allocation),ref('product_movements',move),ref('client_product_units',unit),ref('client_products',product));
   }
   fail(net>=0n&&net===integer(due.certificate_covered_minor??0)&&net+cancelled+paid<=dueAmount,'PAYROLL_CERTIFICATE_RECONCILIATION_REQUIRED','Покрытие сертификатом не совпадает с обязательством');coverage+=net;sources.push(ref('receivables',due));
  }
  const soldFinal=saleItemId?integer(get('sale_items',saleItemId).final_amount_minor):0n;
  fail(dueTotal<=soldFinal&&coverage<=integer(item.final_amount_minor),'PAYROLL_CERTIFICATE_RECONCILIATION_REQUIRED','Обязательства превышают стоимость услуги');fact.certificateMinor=coverage.toString();
  const consumes=rows(data,'product_movements').filter(row=>row.kind==='consume'&&row.service_delivery_id===delivery.recordID);
  const legacyConsumes=consumes.filter(row=>!modernMoves.has(row.recordID));
  fail(!allocations.length||legacyConsumes.length===0,'PAYROLL_CERTIFICATE_RECONCILIATION_REQUIRED','Обнаружены разные старое и новое списания');
  if(item.client_product_unit_id&&allocations.length)fail(modernUnits.has(item.client_product_unit_id),'PAYROLL_CERTIFICATE_RECONCILIATION_REQUIRED','Продукт визита не совпадает с сертификатом');
  if(legacyConsumes.length||item.client_product_unit_id&&!allocations.length){
   fail(legacyConsumes.length===1,'PAYROLL_PRODUCT_MOVEMENT_REQUIRED','Нужно единственное списание продукта для оказания');
   const consume=scope.row(legacyConsumes[0]),unit=get('client_product_units',consume.unit_id),product=get('client_products',unit.client_product_id);
   fail(item.client_product_unit_id===unit.recordID&&product.client_id===delivery.client_id,'PAYROLL_PRODUCT_MOVEMENT_MISMATCH','Списан другой продукт клиента');
   if (requirePaymentProof) fail(product.sale_item_id && rows(data,'sale_items').some(row=>row.recordID===product.sale_item_id),'PAYROLL_VISIT_PAYMENT_UNCONFIRMED','Для исходного продукта не подтверждены продажа и оплата.');
   const saleItem=get('sale_items',product.sale_item_id),sale=get('sales',saleItem.sale_id);
   fail(sale.state==='posted'&&sale.client_id===delivery.client_id&&['package','certificate'].includes(saleItem.kind),'PRODUCT_ACCOUNTING_SOURCE_MISSING','Нет исходной продажи продукта');
   if (requirePaymentProof) requirePayrollProductPayment(data,{sold:saleItem,sale,network,client:delivery.client_id,asOf:paymentAsOf});
   const units=rows(data,'client_product_units').filter(row=>row.client_product_id===product.recordID);units.forEach(scope.row);
   fail(units.reduce((sum,row)=>sum+integer(row.allocated_revenue_minor),0n)===integer(saleItem.final_amount_minor),'PACKAGE_ALLOCATION_MISMATCH','Стоимость единиц не равна цене продукта');
   if(!productMemo.has(unit.recordID))productMemo.set(unit.recordID,consumptionValues(data,unit,scope));
   const value=productMemo.get(unit.recordID).get(consume.recordID);fail(value!==undefined,'PRODUCT_ACCOUNTING_SOURCE_MISSING','Не найдена стоимость списания');
   if(unit.unit_kind==='procedure'){
    fail(unit.service_id===service.recordID&&quantity(consume.quantity)===quantity(delivery.quantity),'PAYROLL_PRODUCT_MOVEMENT_MISMATCH','Списание не соответствует оказанной процедуре');
    fail(price.discount===0n,'PAYROLL_PACKAGE_DISCOUNT_UNSUPPORTED','Скидка процедуры по абонементу требует подтверждённой базы');
    fail(price.gross>=value,'PACKAGE_VALUATION_MISMATCH','Стоимость процедуры пакета выше обычной стоимости');
    Object.assign(fact,{grossMinor:value.toString(),retailGrossMinor:price.gross.toString(),packageRevaluationMinor:(price.gross-value).toString(),packageMinor:value.toString()});
   }else{
    fail(unit.unit_kind==='money'&&integer(consume.amount_minor)===integer(item.final_amount_minor),'PAYROLL_PRODUCT_MOVEMENT_MISMATCH','Списание сертификата не соответствует стоимости услуги');
    fact.certificateMinor=integer(consume.amount_minor).toString();
   }
   sources.push(ref('product_movements',consume),ref('client_product_units',unit),ref('client_products',product),ref('sale_items',saleItem),ref('sales',sale),...rows(data,'product_movements').filter(row=>row.unit_id===unit.recordID).map(row=>ref('product_movements',row)));
  }
  // Ordinary services require full settlement. Legacy products verify their original sale above.
  let paymentCoverage, bonusCommissionPolicy;
  if (requirePaymentProof && !legacyConsumes.length) {
   const {sources:paymentSources,...coverage}=requirePayrollVisitPayment(data,{delivery,item,network,branch,client:delivery.client_id,asOf:paymentAsOf});
   paymentCoverage=coverage;
   if (coverage.bonusMinor) {
    bonusCommissionPolicy=payrollBonusBasisOnDay(rows(data,'payroll_bonus_basis'),{branchId:branch,schemeId:scheme.recordID,workDate});
    fail(bonusCommissionPolicy,'PAYROLL_BONUS_BASIS_REQUIRED','Для услуги, оплаченной бонусами, выберите базу расчёта зарплаты.');
    fact.bonusServiceBaseMinor=bonusCommissionPolicy.basis==='paid_money' ? coverage.moneyMinor : price.final.toString();
   }
   if(servicePriceCommission || coverage.bonusMinor) sources.push(...paymentSources);
  } else if (requirePaymentProof) {
   paymentCoverage={certificateMinor:fact.certificateMinor,packageMinor:fact.packageMinor};
  }
  // Native commands have no cost/VAT accounting inputs. Active deductions stay missing and fail in the calculator.
  calculate(fact,sources,{priceAfterDiscountMinor:price.final.toString(),paymentCoverage,
   ...(bonusCommissionPolicy ? {bonusCommissionPolicy} : {})});
  } catch (error) {
   if (!collectUnconfirmed || !(error instanceof DomainError) || !['PAYROLL_VISIT_PAYMENT_UNCONFIRMED','PAYROLL_BONUS_SETTLEMENT_UNCONFIRMED','PAYROLL_BONUS_BASIS_REQUIRED','PAYROLL_DELIVERY_SOURCE_MISMATCH','PAYROLL_PRICE_MISMATCH','PAYROLL_SOURCE_MAPPING_REQUIRED','PAYROLL_SOURCE_CATEGORY_REQUIRED','PAYROLL_SOLD_ITEM_RECONCILIATION_REQUIRED','INVALID_QUANTITY','INVALID_INTEGER','INVALID_PRICE'].includes(error.code)) throw error;
   issues.push({code:error.code,message:error.message,employeeId:employee,branchId:branch,workDate});
  }
 }
 const serviceReversalOriginals=new Set();
 for(const reversal of sortRecords(rows(data,'service_deliveries').filter(row=>row.reverses_id&&row.employee_id===employee&&row.branch_id===branch))){
  scope.row(reversal);const workDate=day(reversal.occurred_at,timezone);if(!selected(workDate))continue;
  const original=get('service_deliveries',reversal.reverses_id),visit=get('visits',original.visit_id);
  fail(!original.reverses_id&&['employee_id','branch_id','visit_id','visit_item_id','service_id','client_id','sale_item_id'].every(key=>(original[key]??null)===(reversal[key]??null))&&quantity(original.quantity)===quantity(reversal.quantity),'INVALID_DELIVERY_REVERSAL','Сторно не повторяет исходное оказание');
  fail(!serviceReversalOriginals.has(original.recordID),'DUPLICATE_PAYROLL_REVERSAL','Оказание сторнировано дважды');serviceReversalOriginals.add(original.recordID);
  reverse(`service_reversal:${original.recordID}`,workDate,[ref('service_deliveries',reversal)],`service_deliveries:${original.recordID}`,day(visit.starts_at,timezone));
 }
 for(const restore of sortRecords(rows(data,'product_movements').filter(row=>row.kind==='restore'))){
  const original=rows(data,'product_movements').find(row=>row.recordID===restore.reverses_id);
  if(restore.certificate_allocation_id||original?.certificate_allocation_id)continue;
  const delivery=original&&rows(data,'service_deliveries').find(row=>row.recordID===original.service_delivery_id);
  if(!delivery||delivery.employee_id!==employee||delivery.branch_id!==branch)continue;
  scope.row(restore);const workDate=day(restore.occurred_at,timezone);if(!selected(workDate))continue;
  scope.row(original);fail(original.kind==='consume'&&!original.reverses_id&&restore.unit_id===original.unit_id,'INVALID_PRODUCT_REVERSAL','Восстановление должно относиться к исходной списанной единице');
  const unit=get('client_product_units',original.unit_id);consumptionValues(data,unit,scope);
  reverse(`service_reversal:${delivery.recordID}`,workDate,[ref('product_movements',restore)],`service_deliveries:${delivery.recordID}`,day(get('visits',delivery.visit_id).starts_at,timezone));
 }
 for(const item of sortRecords(rows(data,'sale_items').filter(row=>row.kind==='retail'))){
  const sale=get('sales',item.sale_id);if(sale.state!=='posted'||sale.seller_id!==employee||sale.branch_id!==branch)continue;
  const workDate=day(sale.sold_at,timezone);if(!selected(workDate))continue;scope.row(item);
  const identity=catalogIdentity('retail_items',item.retail_item_id,'goods'),price=linePrice(item.base_unit_price_minor,item.quantity,item.discount_bps);
  fail(price.final===integer(item.final_amount_minor)&&price.discount===integer(item.discount_minor),'PAYROLL_PRICE_MISMATCH','Стоимость товара не соответствует зафиксированной скидке');
  calculate({...baseFact(`sale_items:${item.recordID}`,workDate,'goods'),sourceItemId:identity.sourceItemId,sourceCategoryId:identity.sourceCategoryId,quantity:item.quantity,grossMinor:price.gross.toString(),discountMinor:price.discount.toString(),promotionDiscountMinor:'0',cashbackMinor:'0',certificateMinor:'0',packageMinor:'0'},[ref('sale_items',item),ref('sales',sale),ref('retail_items',identity.item),ref('external_ids',identity.mapping),...(identity.categoryMapping?[ref('external_ids',identity.categoryMapping)]:[])]);
 }
 const refunded=new Map(),refundOrder=[...rows(data,'refund_items')].sort((a,b)=>{
  const left=rows(data,'refunds').find(row=>row.recordID===a.refund_id),right=rows(data,'refunds').find(row=>row.recordID===b.refund_id);
  return Date.parse(left?.approved_at??left?.requested_at)-Date.parse(right?.approved_at??right?.requested_at)||a.recordID.localeCompare(b.recordID,'en',{numeric:true});
 });
 for(const line of refundOrder){
  const item=get('sale_items',line.sale_item_id);if(item.kind!=='retail')continue;const sale=get('sales',item.sale_id),refund=get('refunds',line.refund_id);
  if(refund.state!=='posted'||sale.seller_id!==employee||sale.branch_id!==branch)continue;
  const workDate=day(refund.approved_at??refund.requested_at,timezone);if(!selected(workDate))continue;scope.row(line);
  fail(refund.sale_id===sale.recordID&&refund.branch_id===branch,'PAYROLL_REFUND_SOURCE_MISMATCH','Возврат не соответствует продаже');
  const prior=refunded.get(item.recordID)??{quantity:0n,financial:0n},before=prior.quantity,delta=quantity(line.quantity),after=before+delta,total=quantity(item.quantity),original=originalLines.get(`sale_items:${item.recordID}`);
  fail(delta>0n&&after<=total,'REFUND_QUANTITY_EXCESS','Возвраты превышают исходное количество');
  const cash=integer(line.refund_minor),cancel=integer(line.cancel_obligation_minor),bonus=integer(line.bonus_restored_minor??0),financial=cash+cancel+bonus,originalFinal=integer(item.final_amount_minor);
  fail(cash>=0n&&cancel>=0n&&bonus>=0n&&financial>0n&&prior.financial+financial<=originalFinal,'PAYROLL_REFUND_AMOUNT_MISMATCH','Возврат не имеет допустимого денежного основания');
  const expected=after===total?originalFinal-prior.financial:roundDivide(originalFinal*delta,total);
  fail(financial===expected,'PAYROLL_REFUND_AMOUNT_MISMATCH','Сумма возврата не соответствует исходной цене, скидке и количеству');
  const amount=original?roundDivide(integer(original.amount_minor)*after,total)-roundDivide(integer(original.amount_minor)*before,total):0n;
  const baseAmount=original?roundDivide(integer(original.base_minor)*after,total)-roundDivide(integer(original.base_minor)*before,total):0n;
  refunded.set(item.recordID,{quantity:after,financial:prior.financial+financial});
  reverse(`refund_items:${line.recordID}`,workDate,[ref('refund_items',line),ref('refunds',refund)],`sale_items:${item.recordID}`,day(sale.sold_at,timezone),{numerator:delta,denominator:total,amount,baseAmount,evidence:{returnedQuantityScaled:delta.toString(),returnedBeforeQuantityScaled:before.toString(),originalQuantityScaled:total.toString(),financialAmountMinor:financial.toString(),financialReturnedBeforeMinor:prior.financial.toString(),originalFinalMinor:originalFinal.toString()}});
 }
 if(integer(ruleJson.salary.fixedMinor)>0n){
  const seen=new Set();
  for(const attendance of rows(data,'attendance_records').filter(row=>row.employee_id===employee&&row.branch_id===branch&&selected(row.work_date))){
   scope.row(attendance);date(attendance.work_date);fail(attendance.approved_by,'ATTENDANCE_NOT_APPROVED','Фактический табель не утверждён');fail(!seen.has(attendance.work_date),'DUPLICATE_ATTENDANCE','Повторён день табеля');seen.add(attendance.work_date);
   calculate({...baseFact(`attendance_records:${attendance.recordID}`,attendance.work_date,'attendance'),hours:attendance.hours,shifts:attendance.shifts},[ref('attendance_records',attendance)]);
  }
  fail(seen.size>0,'ATTENDANCE_REQUIRED','Нет утверждённого фактического табеля');
  for(const interval of rows(data,'work_intervals').filter(row=>row.employee_id===employee&&row.branch_id===branch&&row.kind==='work')){
   scope.row(interval);fail(!interval.recurrence_json||Object.keys(interval.recurrence_json).length===0,'ATTENDANCE_INCOMPLETE','Для проверки табеля материализуйте повторяющийся график');
   const first=day(interval.starts_at,timezone),last=day(new Date(Date.parse(interval.ends_at)-1).toISOString(),timezone);
   for(let workDate=first;workDate<=last;workDate=new Date(Date.parse(workDate)+86400000).toISOString().slice(0,10))if(selected(workDate))fail(seen.has(workDate),'ATTENDANCE_INCOMPLETE','Нет утверждённого табеля на день графика',{workDate});
  }
 }
 if (requirePaymentProof) for (const visit of rows(data,'visits').filter(row => row.source_legacy_visit_id && row.employee_id === employee && row.branch_id === branch)) {
  scope.row(visit); const workDate=day(visit.starts_at,timezone); if (!selected(workDate)) continue;
  const state=rows(data,'lifecycle_states').find(row=>row.recordID===visit.state_id);
  const items=rows(data,'visit_items').filter(item=>item.visit_id===visit.recordID);
  const delivered=rows(data,'service_deliveries').filter(row=>!row.reverses_id && row.visit_id===visit.recordID);
  if (state?.counts_as_attended === true && (!items.length || items.some(item=>!delivered.some(delivery=>delivery.visit_item_id===item.recordID)))) {
   const issue={code:'PAYROLL_IMPORTED_DELIVERY_UNCONFIRMED',message:'Для исторического визита не подтверждено оказание и его оплата.',employeeId:employee,branchId:branch,workDate};
   if (!collectUnconfirmed) fail(false,issue.code,issue.message);
   issues.push(issue);
  }
 }
 if(lines.length===0 && issues.length===0)lines.push({employee_id:employee,branch_id:branch,source_entity:'employee_motivation',source_record_id:assignment.recordID,base_minor:'0',amount_minor:'0',parameters_snapshot_json:structuredClone({calculationMode:'yclients_v1',workDate:from,noFact:true,rule,scheme,assignment,sources:[ref('employee_motivation',assignment)],calculation:{amountMinor:'0',ruleSourceId:rule.source_rule_id}})});
 lines.sort((a,b)=>a.parameters_snapshot_json.workDate.localeCompare(b.parameters_snapshot_json.workDate)||a.source_entity.localeCompare(b.source_entity)||a.source_record_id.localeCompare(b.source_record_id,'en',{numeric:true}));
 return {lines,issues,total_minor:integer(lines.reduce((sum,line)=>sum+integer(line.amount_minor),0n).toString()).toString(),policies:{[scheme.recordID]:structuredClone({scheme,rule,assignment})}};
}
