import {requireThat,DomainError} from '../errors.mjs';
import {calculateYclientsPayroll} from './payroll-yclients-calculator.mjs';
import {payrollSourceServiceMapping} from './payroll-source-service-mapping.mjs';
import {payrollPreviewFactsHash,payrollPreviewSettingsHash} from './payroll-source-preview.mjs';

import {API_PAID_SOURCE_FORMAT} from './payroll-source-api-paid-proof.mjs';
import {API_PACKAGE_SOURCE_FORMAT} from './payroll-source-api-package-proof.mjs';
import {payrollAssignmentCorrection} from './payroll-assignment-source.mjs';
import {paidProofsConflict} from './payroll-source-paid-identity.mjs';

export const PAID_SOURCE_FORMAT='epilaniya.yclients-paid-service-facts.v1';
export const MULTI_SOURCE_FORMAT='epilaniya.yclients-paid-multi-service-facts.v1';
export const PACKAGE_SOURCE_FORMAT='epilaniya.yclients-prepaid-package-service-facts.v1';
export const isPaidSourceFormat=value=>[PAID_SOURCE_FORMAT,PACKAGE_SOURCE_FORMAT,MULTI_SOURCE_FORMAT,API_PAID_SOURCE_FORMAT,API_PACKAGE_SOURCE_FORMAT].includes(value);
const hash=value=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value);
const issue=(code,message,assignment)=>({code,message,employeeId:assignment.employee_id,branchId:assignment.branch_id});
const day=(at,timezone)=>{const parts=new Intl.DateTimeFormat('en-CA',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date(at));const get=type=>parts.find(x=>x.type===type).value;return `${get('year')}-${get('month')}-${get('day')}`;};
/** Read-only source contribution; it is never a payout or a saved payroll run. */
function paidSourceSingleLines(data,{assignment,scheme,from,to,timezone,rule,selectedSnapshot}) {
  const snapshots=(data.payroll_source_snapshots??[]).filter(s=>(!selectedSnapshot || s===selectedSnapshot) && isPaidSourceFormat(s.source_format) && ['source','verified'].includes(s.status) && s.branch_id===assignment.branch_id && s.source_tenant===assignment.source_tenant && s.period_from>=from && s.period_to<=to && s.coverage_json?.paidServiceProof?.sourceEmployeeId===assignment.source_employee_id);
  const lines=[],issues=[];
  for(const snapshot of snapshots) try {
    const proof=snapshot.coverage_json.paidServiceProof,isPackage=[PACKAGE_SOURCE_FORMAT,API_PACKAGE_SOURCE_FORMAT].includes(snapshot.source_format),all=(data.payroll_source_facts??[]).filter(f=>f.snapshot_id===snapshot.recordID),fact=all[0],input=fact?.source_json;
    const fail=(value,message)=>requireThat(value,'PAYROLL_PAID_SOURCE_INVALID',message,409);
    fail(snapshot.network_id===assignment.network_id && snapshot.timezone===timezone && snapshot.period_from===snapshot.period_to && proof.workDate===snapshot.period_from && all.length===1 && fact.network_id===assignment.network_id && fact.branch_id===assignment.branch_id && fact.employee_id===assignment.employee_id && fact.source_employee_id===assignment.source_employee_id && fact.fact_kind==='service' && fact.work_date===proof.workDate,'Исходный факт не соответствует сотруднику, филиалу или дате.');
    fail(proof.sourceTenant===assignment.source_tenant && proof.quantity==='1' && fact.quantity==='1' && fact.amount_minor===proof.finalMinor && fact.source_key===`yclients:${proof.sourceTenant}:${proof.sourceRecordId}:service:${proof.sourceServiceId}` && input?.sourceKey===fact.source_key && input.sourceTenant===proof.sourceTenant && input.employeeId===assignment.employee_id && input.kind==='service' && input.workDate===proof.workDate && input.sourceItemId===proof.sourceServiceId && input.grossMinor===proof.grossMinor && input.discountMinor===proof.discountMinor && input.quantity==='1' && input.attended===true,'Исходная услуга не совпадает с подтверждённой оплатой.');
    const fromApi=hash(proof.apiSha256);
    const allowed=['sourceKey','sourceTenant','employeeId','workDate','kind','sourceCategoryId','sourceItemId','quantity','attended','grossMinor','discountMinor','paidEvidenceFiles',...(isPackage?['retailGrossMinor','packageRevaluationMinor','packageMinor']:['evidence'])];
    if(isPackage)fail(proof.kind==='package' && input.retailGrossMinor===proof.retailGrossMinor && input.packageRevaluationMinor===proof.packageRevaluationMinor && input.packageMinor===proof.packageMinor && input.grossMinor===proof.packageMinor && input.discountMinor==='0' &&
      (fromApi ? proof.apiSha256===snapshot.source_hash : proof.files && ['purchaseRecordSha256','cardSha256','ledgerSha256','recalculationLedgerSha256','cashJournalSha256'].every(key=>hash(proof.files[key]))),'Данные списания абонемента изменились.');
    fail(Object.keys(input).every(key=>allowed.includes(key)) && hash(snapshot.coverage_json.factsHash) && payrollPreviewFactsHash(all)===snapshot.coverage_json.factsHash && (fromApi ? proof.apiSha256===snapshot.source_hash && typeof input.paidEvidenceFiles?.apiFileId==='string' : proof.files && ['recordSha256','operationSha256','historySha256'].every(key=>hash(proof.files[key]))),'Исходный снимок или входы расчёта изменились.');
    const allPaid=(data.payroll_source_snapshots??[]).filter(s=>isPaidSourceFormat(s.source_format) &&
      ['source','verified'].includes(s.status) && paidProofsConflict(s.coverage_json?.paidServiceProof,proof));
    fail(allPaid.length===1,'Исходная запись или оплата повторяется.');
    const aliases=[payrollSourceServiceMapping({aliases:data.external_ids??[],offers:data.service_offers??[],network:assignment.network_id,branch:assignment.branch_id,tenant:snapshot.source_tenant,sourceServiceId:proof.sourceServiceId})];
    const itemCategories=[...new Set(rule.rule_json.services.exceptions.filter(entry=>entry.itemId===proof.sourceServiceId).map(entry=>entry.categoryId))];
    requireThat(itemCategories.length<=1,'PAYROLL_SOURCE_CATEGORY_AMBIGUOUS','Исходная услуга имеет конкурирующие категории',409);
    const categoryAliases=(data.external_ids??[]).filter(a=>a.source_system==='yclients'&&a.source_tenant===snapshot.source_tenant&&a.entity_kind==='payroll_service_categories'&&a.target_module==='services'&&a.target_record_id===aliases[0].target_record_id);
    requireThat(categoryAliases.length<=1,'PAYROLL_SOURCE_CATEGORY_AMBIGUOUS','Для исходной услуги найдено несколько категорий',409);
    let categoryId;
    if(categoryAliases.length){const category=categoryAliases[0],parts=category.external_id?.split(':');requireThat(category.network_id===assignment.network_id&&parts?.length===2&&parts[0]===proof.sourceServiceId&&/^\d+$/.test(parts[1])&&parts[1]!=='0','PAYROLL_SOURCE_CATEGORY_REQUIRED','Сопоставление категории не соответствует услуге',409);requireThat((data.external_ids??[]).filter(a=>a.source_system==='yclients'&&a.source_tenant===snapshot.source_tenant&&a.entity_kind==='payroll_service_categories'&&a.external_id===category.external_id).length===1,'PAYROLL_SOURCE_CATEGORY_AMBIGUOUS','Исходная категория сопоставлена с несколькими услугами',409);categoryId=parts[1];}
    requireThat(!categoryId||!itemCategories.length||categoryId===itemCategories[0],'PAYROLL_SOURCE_CATEGORY_CONFLICT','Каталог и исключение указывают разные категории',409);
    requireThat(categoryId||itemCategories.length===1||rule.rule_json.services.exceptions.length===0,'PAYROLL_SOURCE_CATEGORY_REQUIRED','Для исключений нужна подтверждённая категория',409);
    const assignments=(data.employee_motivation??[]).filter(a=>a.branch_id===assignment.branch_id && a.employee_id===assignment.employee_id && a.valid_from<=proof.workDate && (!a.valid_to || a.valid_to>=proof.workDate));
    const schemes=(data.motivation_schemes??[]).filter(s=>assignments.some(a=>a.scheme_id===s.recordID));
    const links=(data.payroll_scheme_rules??[]).filter(l=>schemes.some(s=>s.recordID===l.scheme_id));
    const rules=(data.payroll_rules??[]).filter(r=>links.some(l=>l.rule_id===r.recordID));
    const binding=snapshot.coverage_json.paidAssignmentBinding;
    const settingsHash=binding?.settingsHash??snapshot.coverage_json.settingsHash;
    fail(!binding || (binding.assignmentId===assignment.recordID &&
      binding.operationId===payrollAssignmentCorrection(assignment)?.operationId && binding.previousSettingsHash===snapshot.coverage_json.settingsHash),
    'Перепривязка исходного снимка не соответствует подтверждённому назначению.');
    fail(assignments.length===1 && assignments[0].recordID===assignment.recordID && schemes.length===1 && schemes[0].recordID===scheme.recordID && hash(settingsHash) && payrollPreviewSettingsHash({assignments,schemes,links,rules})===settingsHash,'Версия правила или назначения изменилась.');
    const visitMappings=(data.external_ids??[]).filter(a=>a.source_system==='yclients' && a.source_tenant===snapshot.source_tenant && a.entity_kind==='visits' && a.external_id===proof.sourceRecordId);
    fail(visitMappings.length<=1 && visitMappings.every(a=>a.network_id===assignment.network_id && a.target_module==='visits'),'Сопоставление исходного визита неоднозначно.');
    if((data.payroll_paid_imported_deliveries??[]).some(entry=>entry.aliases.length===1 ? (entry.aliases[0].tenant===snapshot.source_tenant && entry.aliases[0].id===proof.sourceRecordId) : entry.aliases.length>1 || !entry.originalBranchId || !entry.originalTenant || (entry.originalBranchId===assignment.branch_id || entry.originalTenant===snapshot.source_tenant))){
      issues.push(issue('PAYROLL_PAID_SOURCE_POSSIBLE_DUPLICATE','Есть историческое оказание CRM без однозначной связи с исходной записью; требуется сверка.',assignment));continue;
    }
    if(visitMappings.length) {
      const target=visitMappings[0].target_record_id,visit=(data.visits??[]).find(row=>row.recordID===target);
      if(!visit || (data.service_deliveries??[]).some(delivery=>!delivery.reverses_id && delivery.visit_id===target)) {
        issues.push(issue('PAYROLL_PAID_SOURCE_POSSIBLE_DUPLICATE','Исходный визит связан с CRM; требуется проверка оказания.',assignment));continue;
      }
    }
    const overlaps=(data.service_deliveries??[]).some(delivery=>!delivery.reverses_id && delivery.network_id===assignment.network_id && delivery.branch_id===assignment.branch_id && delivery.employee_id===assignment.employee_id && delivery.service_id===aliases[0].target_record_id && (data.visits??[]).some(visit=>visit.recordID===delivery.visit_id && visit.starts_at && day(visit.starts_at,timezone)===proof.workDate));
    if(overlaps){issues.push(issue('PAYROLL_PAID_SOURCE_POSSIBLE_DUPLICATE','Исходная услуга совпадает с оказанием CRM; требуется точная сверка.',assignment));continue;}
    const calcInput={...Object.fromEntries(Object.entries(input).filter(([key])=>!['paidEvidenceFiles','evidence','discountMinor','sourceCategoryId'].includes(key))),sourceCategoryId:categoryId??itemCategories[0]??'crm:unmapped-category',discountMode:'combined_manual_and_promotion',combinedDiscountMinor:proof.discountMinor};
    const calc=calculateYclientsPayroll({rule:rule.rule_json,facts:[calcInput],employeeId:assignment.employee_id,dateFrom:proof.workDate,dateTo:proof.workDate,coverage:{verified:true,complete:true,sourceTenant:snapshot.source_tenant,employeeId:assignment.employee_id,dateFrom:proof.workDate,dateTo:proof.workDate}});
    if(!calc.complete || calc.totalMinor===null){issues.push(...calc.issues.map(problem=>issue(problem.code,problem.message,assignment)));continue;}
    for(const result of calc.lines)lines.push({employee_id:assignment.employee_id,branch_id:assignment.branch_id,source_entity:'payroll_source_facts',source_record_id:fact.recordID,base_minor:result.baseMinor,amount_minor:result.amountMinor,parameters_snapshot_json:{calculationMode:'yclients_v1',workDate:proof.workDate,sourceProvenance:isPackage?'yclients_prepaid_package':'yclients_paid_visit',
      priceAfterDiscountMinor:isPackage?proof.retailGrossMinor:proof.finalMinor,
      paymentCoverage:isPackage?{packageMinor:proof.packageMinor}:{moneyMinor:proof.finalMinor},
      scheme,assignment,sources:[{entity:'payroll_source_snapshots',id:snapshot.recordID},{entity:'payroll_source_facts',id:fact.recordID}],calculation:result}});
    issues.push(issue('PAYROLL_SOURCE_COVERAGE_PARTIAL',`Визит и оплата сверены с исходными событиями; история возвратов заявлена импортёром по ${day(proof.checkedAsOf,timezone)}. Полнота периода не подтверждена.`,assignment));
  } catch(error) {if(!(error instanceof DomainError) || error.status===403)throw error;issues.push(issue(error.code,error.message,assignment));}
  return {lines,issues};
}

/** A multi-service document is all-or-nothing, including read-time integrity. */
export function paidSourceLines(data,options) {
 const {assignment,from,to}=options,lines=[],issues=[];
 const snapshots=(data.payroll_source_snapshots??[]).filter(s=>isPaidSourceFormat(s.source_format)&&['source','verified'].includes(s.status)&&s.branch_id===assignment.branch_id&&s.source_tenant===assignment.source_tenant&&s.period_from>=from&&s.period_to<=to&&s.coverage_json?.paidServiceProof?.sourceEmployeeId===assignment.source_employee_id);
 for(const snapshot of snapshots){
  const apiPackage=snapshot.source_format===API_PACKAGE_SOURCE_FORMAT;
  if(![MULTI_SOURCE_FORMAT,API_PAID_SOURCE_FORMAT,API_PACKAGE_SOURCE_FORMAT].includes(snapshot.source_format)){const result=paidSourceSingleLines(data,{...options,selectedSnapshot:snapshot});lines.push(...result.lines);issues.push(...result.issues);continue;}
  const root=snapshot.coverage_json.paidServiceProof,facts=(data.payroll_source_facts??[]).filter(f=>f.snapshot_id===snapshot.recordID),services=root?.services;
  const key=apiPackage?'useId':'operationId';
  const keys=apiPackage?root.useIds:root.operationIds;
  const valid=root.kind==='multi' && Array.isArray(services) &&
    services.length>=(snapshot.source_format===MULTI_SOURCE_FORMAT?2:1) && services.length===facts.length &&
    Array.isArray(keys) && keys.length===services.length && new Set(keys).size===services.length &&
    new Set(services.map(s=>s[key])).size===services.length && new Set(services.map(s=>s.sourceServiceId)).size===services.length &&
    services.every(s=>s.sourceTenant===root.sourceTenant && s.sourceRecordId===root.sourceRecordId &&
      s.sourceVisitId===root.sourceVisitId && s.sourceEmployeeId===root.sourceEmployeeId && s.workDate===root.workDate &&
      (apiPackage ? s.kind==='package' && s.apiSha256===snapshot.source_hash : s.documentId===root.documentId) &&
      s.checkedAsOf===root.checkedAsOf && keys.includes(s[key]) &&
      facts.filter(f=>f.source_key===`yclients:${root.sourceTenant}:${root.sourceRecordId}:service:${s.sourceServiceId}`).length===1) &&
    hash(snapshot.coverage_json.factsHash) && payrollPreviewFactsHash(facts)===snapshot.coverage_json.factsHash;
  if(!valid){issues.push(issue('PAYROLL_PAID_SOURCE_INVALID','Состав документа или его факты изменились.',assignment));continue;}
  const pending=[],problems=[];
  for(const service of services){const fact=facts.find(f=>f.source_key===`yclients:${root.sourceTenant}:${root.sourceRecordId}:service:${service.sourceServiceId}`),virtual={...snapshot,source_format:apiPackage?API_PACKAGE_SOURCE_FORMAT:PAID_SOURCE_FORMAT,coverage_json:{...snapshot.coverage_json,paidServiceProof:service,factsHash:payrollPreviewFactsHash([fact])}};
   const view={...data,payroll_source_snapshots:(data.payroll_source_snapshots??[]).map(s=>s===snapshot?virtual:s),payroll_source_facts:[...(data.payroll_source_facts??[]).filter(f=>f.snapshot_id!==snapshot.recordID),fact]};
   const result=paidSourceSingleLines(view,{...options,selectedSnapshot:virtual});pending.push(...result.lines);problems.push(...result.issues);
  }
  const errors=problems.filter(problem=>problem.code!=='PAYROLL_SOURCE_COVERAGE_PARTIAL');
  if(errors.length){issues.push(...errors);continue;}
  lines.push(...pending);if(problems.length)issues.push(problems[0]);
 }
 return {lines,issues};
}
