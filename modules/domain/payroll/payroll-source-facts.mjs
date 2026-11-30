import {DomainError, requireThat} from '../errors.mjs';
import {digest} from '../store.mjs';
import {integer} from '../math.mjs';
import {payrollPreviewFactHash, payrollPreviewFactsHash, payrollPreviewSettingsHash, readYclientsPayrollPreview} from './payroll-source-preview.mjs';
import {payrollEmployeeScope, validatePayrollEmployeeBaseline, isPayrollSourceTotalsSnapshot} from './payroll-source-scope.mjs';
import {validatePayrollSourceGaps} from './payroll-source-gaps.mjs';
import {validatePayrollDailyControls} from './payroll-source-daily.mjs';
import {validateSourcePaidServiceEvidence} from './payroll-source-paid-proof.mjs';
import {validateSourcePaidMultiServiceEvidence} from './payroll-source-paid-multi-proof.mjs';
import {API_PAID_SOURCE_FORMAT,validateSourceApiPaidServiceEvidence} from './payroll-source-api-paid-proof.mjs';
import {validateSourcePackageEvidence} from './payroll-source-package-proof.mjs';
import {API_PACKAGE_SOURCE_FORMAT,validateSourceApiPackageEvidence} from './payroll-source-api-package-proof.mjs';
import {paidProofsConflict} from './payroll-source-paid-identity.mjs';
import {sourceLocalToInstant} from '../imports/source-visit-plan.mjs';
import {payrollSourceServiceMapping} from './payroll-source-service-mapping.mjs';

export const PAYROLL_FACTS_PROFILE = 'yclients-payroll-facts-v1';
export const PAYROLL_FACTS_FORMAT = 'epilaniya.yclients-payroll-facts.v1';
export const PAYROLL_MULTI_FACTS_FORMAT = 'epilaniya.yclients-paid-multi-service-facts.v1';
export const PAYROLL_PAID_FACTS_FORMAT = 'epilaniya.yclients-paid-service-facts.v1';
export const PAYROLL_PACKAGE_FACTS_FORMAT = 'epilaniya.yclients-prepaid-package-service-facts.v1';
const paidFormats=[PAYROLL_PAID_FACTS_FORMAT,PAYROLL_PACKAGE_FACTS_FORMAT,PAYROLL_MULTI_FACTS_FORMAT,API_PAID_SOURCE_FORMAT,API_PACKAGE_SOURCE_FORMAT];
const HASH = /^[a-f0-9]{64}$/, LIMIT = 1000, SCAN_LIMIT = 10000;
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && value.trim().length > 0;
const id = value => typeof value === 'string' && /^\d{1,20}$/.test(value) && BigInt(value) > 0n && BigInt(value) <= 9223372036854775807n;
const date = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number(value.slice(0,4)) > 0 && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0,10) === value;
const instant = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) && date(value.slice(0,10)) && Number.isFinite(Date.parse(value));
const equal = (a,b) => digest(a) === digest(b);
const snapshotFields = ['branch_id','source_tenant','period_from','period_to','timezone','captured_at','source_hash','coverage_json','status','source_format'];
const factFields = ['branch_id','employee_id','source_employee_id','work_date','fact_kind','source_key','source_json','amount_minor','quantity'];
const projection = (row, keys) => Object.fromEntries(keys.map(key => [key, row[key] ?? null]));
function comparableSnapshot(row) {
  const value = projection(row,snapshotFields);
  if (object(value.coverage_json)) { value.coverage_json = {...value.coverage_json}; delete value.coverage_json.fileEvidence; }
  return value;
}

const preservedFact = row => ({...projection(row,factFields.filter(key => key !== 'source_json')),sourceFactHash:payrollPreviewFactHash(row.source_json)});
// Existing captures use a native record/document prefix followed by row provenance.
// A different provenance key must not reintroduce an old native record on a later day.
function nativeSourceIdentity(fact) {
  const prefix = /^yclients:(\d+):(?:(\d+):|document:(\d+):)/.exec(fact.source_key);
  return prefix ? `${prefix[1]}:${prefix[2] ? 'record' : 'document'}:${prefix[2] ?? prefix[3]}` : null;
}
function verifiedEmployeeAppend(previous,oldFacts,nextFacts,target,scope,verified,comparisonVerified) {
  if (!scope || target.period_from !== previous.period_from || target.period_to <= previous.period_to ||
      target.timezone !== previous.timezone || !instant(previous.captured_at) || Date.parse(target.captured_at) <= Date.parse(previous.captured_at) ||
      previous.coverage_json?.verified !== true || previous.coverage_json?.complete !== true || previous.coverage_json?.comparisonVerified !== true ||
      previous.coverage_json.settingsHash !== target.coverage_json.settingsHash ||
      payrollPreviewFactsHash(oldFacts) !== previous.coverage_json.factsHash ||
      !verified || !comparisonVerified || target.coverage_json.complete !== true) return false;
  const capturedParts = new Intl.DateTimeFormat('en',{timeZone:target.timezone,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date(target.captured_at));
  const capturedDate = ['year','month','day'].map(type => capturedParts.find(part => part.type === type).value).join('-');
  if (target.period_to > capturedDate || oldFacts.some(fact => !object(fact.source_json))) return false;
  const oldByKey = new Map(oldFacts.map(fact => [fact.source_key,fact]));
  if (oldByKey.size !== oldFacts.length) return false;
  const nextByKey = new Map(nextFacts.map(fact => [fact.source_key,fact]));
  if (oldFacts.some(fact => !nextByKey.has(fact.source_key) || !equal(preservedFact(fact),preservedFact(nextByKey.get(fact.source_key))))) return false;
  const oldNativeIds = new Set(oldFacts.map(nativeSourceIdentity).filter(Boolean));
  return nextFacts.filter(fact => !oldByKey.has(fact.source_key)).every(fact =>
    fact.work_date > previous.period_to && !oldNativeIds.has(nativeSourceIdentity(fact)));
}

function packet(tx,actor,r) {
  requireThat(r.networkId === tx.networkId && actor.networkId === tx.networkId, 'NETWORK_FORBIDDEN', 'Нет доступа к сети', 403);
  requireThat(actor.allowedActions?.includes('WF-27'), 'ROLE_FORBIDDEN', 'Нет права импорта исходных фактов', 403);
  requireThat(['preview','apply'].includes(r.mode) && (r.profile ?? r.mappingVersion) === PAYROLL_FACTS_PROFILE && r.sourceSystem === 'yclients', 'PAYROLL_FACTS_REQUEST_INVALID', 'Укажите профиль исходных фактов YCLIENTS');
  const p = r.packet;
  requireThat(object(p) && [PAYROLL_FACTS_FORMAT,...paidFormats].includes(p.format) && instant(p.capturedAt) && HASH.test(p.sourceHash ?? '') && id(p.sourceTenant) && id(p.branchId) && date(p.periodFrom) && date(p.periodTo) && p.periodFrom <= p.periodTo && text(p.timezone) && object(p.coverage) && Array.isArray(p.facts) && p.facts.length <= LIMIT,
    'PAYROLL_FACTS_PACKET_INVALID', 'Нужен точный исходный пакет с датами, SHA-256, покрытием и не более 1000 фактов');
  requireThat(!Object.hasOwn(p.coverage,'paidServiceProof'),'PAYROLL_PAID_PROOF_FORBIDDEN','Подтверждение оплаты формируется сервером',422);
  if([PAYROLL_PAID_FACTS_FORMAT,PAYROLL_PACKAGE_FACTS_FORMAT].includes(p.format)) requireThat(p.periodFrom===p.periodTo && p.facts.length===1 && p.facts[0]?.kind==='service' && !p.supersedesSnapshotId && !Object.hasOwn(p.coverage,'scope') && p.coverage.sourceReportedTotalsOnly!==true,'PAYROLL_PAID_PACKET_INVALID','Нужна одна услуга за один день',422);
  if([PAYROLL_PAID_FACTS_FORMAT,PAYROLL_PACKAGE_FACTS_FORMAT].includes(p.format)) requireThat(Array.isArray(p.coverage.employeeControls) && p.coverage.employeeControls.length===1 && p.coverage.employeeControls[0]?.employeeId===p.facts[0].employeeId && p.coverage.employeeControls[0]?.sourceEmployeeId===p.facts[0].sourceEmployeeId,'PAYROLL_PAID_FACT_MISMATCH','Нужен точный контроль сотрудника исходного факта',422);
  if([PAYROLL_MULTI_FACTS_FORMAT,API_PAID_SOURCE_FORMAT,API_PACKAGE_SOURCE_FORMAT].includes(p.format)) requireThat(p.periodFrom===p.periodTo && p.facts.length>=(p.format===PAYROLL_MULTI_FACTS_FORMAT?2:1) && p.facts.length<=100 && p.facts.every(f=>f?.kind==='service' && f.employeeId===p.facts[0].employeeId && f.sourceEmployeeId===p.facts[0].sourceEmployeeId) && !p.supersedesSnapshotId && !Object.hasOwn(p.coverage,'scope') && p.coverage.sourceReportedTotalsOnly!==true && Array.isArray(p.coverage.employeeControls) && p.coverage.employeeControls.length===1 && p.coverage.employeeControls[0]?.employeeId===p.facts[0].employeeId && p.coverage.employeeControls[0]?.sourceEmployeeId===p.facts[0].sourceEmployeeId,'PAYROLL_PAID_PACKET_INVALID','Нужен полный документ услуг одного сотрудника за один день',422);
  try { new Intl.DateTimeFormat('en', {timeZone: p.timezone}); } catch { requireThat(false, 'PAYROLL_FACTS_TIMEZONE_INVALID', 'Неверный часовой пояс исходного филиала'); }
  if (p.supersedesSnapshotId !== undefined) requireThat(id(p.supersedesSnapshotId), 'PAYROLL_FACTS_REPLACEMENT_ID_INVALID', 'Нужно точное исходное ID заменяемого снимка');
  payrollEmployeeScope(p.coverage,p.facts);
  validatePayrollSourceGaps(p.coverage.sourceGaps);
  validatePayrollDailyControls(p.coverage,p.periodFrom,p.periodTo);
  if(p.coverage.sourceReportedTotalsOnly === true) {
    const controls=p.coverage.employeeControls;
    requireThat(!payrollEmployeeScope(p.coverage) && p.facts.length === 0 && p.coverage.complete === false && p.coverage.verified === false &&
      p.coverage.sourceTenant === p.sourceTenant && p.coverage.dateFrom === p.periodFrom && p.coverage.dateTo === p.periodTo &&
      Array.isArray(controls) && controls.length > 0 && controls.every(control=>object(control) && id(control.employeeId) && id(control.sourceEmployeeId) &&
        ((typeof control.totalMinor === 'string' && /^\d+$/.test(control.totalMinor)) || (control.totalMinor === null && control.comparisonUnavailableReason === 'historical_employee_excluded'))) &&
      new Set(controls.map(control=>control.employeeId)).size === controls.length && new Set(controls.map(control=>control.sourceEmployeeId)).size === controls.length,
      'PAYROLL_SOURCE_TOTALS_PACKET_INVALID','Агрегаты YCLIENTS должны содержать только точные контрольные суммы сотрудников без фактов и подтверждения расчёта');
    for(const control of controls)if(control.totalMinor !== null)integer(control.totalMinor);
  }
  requireThat(Array.isArray(r.sourceFileIds) && r.sourceFileIds.length > 0 && r.sourceFileIds.every(id) && new Set(r.sourceFileIds).size === r.sourceFileIds.length && object(r.checksums) && r.sourceFileIds.every(value => HASH.test(r.checksums[value] ?? '')),
    'IMPORT_CHECKSUM_REQUIRED', 'Нужны исходные файлы и их SHA-256');
  requireThat(r.sourceFileIds.some(value => r.checksums[value] === p.sourceHash), 'PAYROLL_FACTS_SOURCE_ATTACHMENT_REQUIRED', 'Исходная контрольная сумма должна соответствовать приложенному файлу');
  for (const fact of p.facts) {
    requireThat(object(fact) && id(fact.employeeId) && id(fact.sourceEmployeeId) && date(fact.workDate) && fact.workDate >= p.periodFrom && fact.workDate <= p.periodTo && ['service','goods','attendance','booking','branch_metric'].includes(fact.kind) && text(fact.sourceKey) && fact.sourceKey.length <= 500 && object(fact.sourceJson),
      'PAYROLL_FACTS_ROW_INVALID', 'Исходный факт должен сохранять точного сотрудника, дату, ключ и JSON');
    if (fact.amountMinor !== undefined && fact.amountMinor !== null) { requireThat(typeof fact.amountMinor === 'string' && /^-?\d+$/.test(fact.amountMinor), 'PAYROLL_FACTS_MONEY_INVALID', 'Сумма факта должна быть строкой целых копеек'); integer(fact.amountMinor); }
    if (fact.quantity !== undefined && fact.quantity !== null) requireThat(typeof fact.quantity === 'string' && /^-?\d+(?:\.\d{1,4})?$/.test(fact.quantity), 'PAYROLL_FACTS_QUANTITY_INVALID', 'Количество должно быть точной десятичной строкой');
  }
  requireThat(new Set(p.facts.map(fact => fact.sourceKey)).size === p.facts.length, 'PAYROLL_FACTS_DUPLICATE', 'Исходный факт повторён в пакете', 409);
  if (r.mode === 'apply') requireThat(r.confirm === true && HASH.test(r.previewHash ?? '') && text(r.backupReference), 'IMPORT_APPROVAL_REQUIRED', 'Нужен подтверждённый предпросмотр и резервная копия');
  return structuredClone(p);
}
async function defaultDependencies() {
  const [{verifyImportPacket}, {verifyPayrollBackup}, auth] = await Promise.all([import('../operations/operations.mjs'), import('./payroll-backup-verifier.mjs'), import('../access/auth.mjs')]);
  const {readPaidEvidenceFiles,readPackageEvidenceFiles,readMultiPaidEvidenceFiles,readApiPaidEvidenceFiles} = await import('./payroll-source-paid-files.mjs');
  return {verifyPacket: verifyImportPacket, verifyBackup: verifyPayrollBackup, requireRecord: auth.requireRecord, requireBranch: auth.requireBranch, preview: readYclientsPayrollPreview,readPaidEvidenceFiles,readPackageEvidenceFiles,readMultiPaidEvidenceFiles,readApiPaidEvidenceFiles};
}

/** The virtual source exists only for validation, never in the SQL transaction. */
function stagedRead(tx, snapshot, facts, baseline = null, baselineFacts = []) {
  const sourceModules = new Map(['payroll_source_snapshots','payroll_source_facts'].map(handle => [String(tx.module(handle).moduleID), handle]));
  const virtualSnapshotId = baseline?.recordID === '1' ? '2' : '1';
  const virtual = {payroll_source_snapshots: [...(baseline ? [baseline] : []),{recordID: virtualSnapshotId, ...snapshot, status: 'verified'}], payroll_source_facts: [...baselineFacts,...facts.map((fact,index) => ({recordID: String(index+1), ...fact, snapshot_id: virtualSnapshotId}))]};
  return {
    networkId: tx.networkId, registry: tx.registry,
    module: handle => tx.module(handle), get: (...args) => tx.get(...args),
    async query(sql,args) {
      const handle = sourceModules.get(String(args[0]));
      if (!handle || !sql.includes('ORDER BY id ASC')) return tx.query(sql,args);
      const filters = [...sql.matchAll(/"values"->'([a-z_]+)'->>0=\$(\d+)/g)].map(match => [match[1], args[Number(match[2])-1]]);
      const records = virtual[handle].filter(row => BigInt(row.recordID) > BigInt(args[3]) && filters.every(([field,value]) => row[field] === value)).sort((a,b)=>BigInt(a.recordID)<BigInt(b.recordID)?-1:1).slice(0,args.at(-1));
      const definition = tx.module(handle).definition;
      return {rows: records.map(row => ({id: row.recordID, values: Object.fromEntries(definition.fields.filter(field => row[field.name] !== null && row[field.name] !== undefined).map(field => [field.name, [field.logical_type === 'J' ? JSON.stringify(row[field.name]) : row[field.name]]]))}))};
    },
  };
}

/** The command engine owns the transaction/savepoint and durable operation key. */
export function createPayrollFactsImporter(provided) {
  return async function importFacts(tx,actor,r,{key}={}) {
    const p = packet(tx,actor,r), d = provided ?? await defaultDependencies();
    const employeeScope = payrollEmployeeScope(p.coverage,p.facts);
    requireThat(['verifyPacket','verifyBackup','requireRecord','requireBranch','preview'].every(key => typeof d[key] === 'function'), 'IMPORT_SOURCE_VERIFIER_NOT_CONFIGURED', 'Не подключена проверка исходных фактов', 503);
    const fileEvidence = await d.verifyPacket(tx,actor,r,{packet:p,privateImportRequired:true});
    await tx.lock(`payroll-source-settings:${tx.networkId}`);
    await tx.lock(`import:${tx.networkId}:yclients:${p.sourceTenant}`);
    const issues = [], state = [];
    let importReady = true;
    const issue = (code,message,blocking = false) => { issues.push({code,message}); if (blocking) importReady = false; };
    const visible = (handle,row) => {
      requireThat(row && row.network_id === tx.networkId, 'NETWORK_FORBIDDEN', 'Нет доступа к исходной записи сети', 403);
      d.requireRecord(actor,row);
      if (handle === 'employees' && !actor.superuser && !actor.access?.allEmployees) requireThat(row.recordID === actor.employeeId, 'EMPLOYEE_FORBIDDEN', 'Нет доступа к сотруднику', 403);
      state.push({module:handle,id:row.recordID,revision:row.revision ?? null,hash:digest(row)}); return row;
    };
    const get = async (handle,value) => { const row = await tx.get(handle,value,{optional:true,lock:r.mode === 'apply'}); return row ? visible(handle,row) : null; };
    const list = async (handle,where) => {
      const records = await tx.list(handle,{where,limit:SCAN_LIMIT+1});
      requireThat(records.length <= SCAN_LIMIT, 'PAYROLL_FACTS_SCAN_LIMIT', 'Область проверки слишком велика; требуется отдельный пакет', 503);
      const result = [];
      for (const row of records) result.push(visible(handle,r.mode === 'apply' ? await tx.get(handle,row.recordID,{lock:true}) : row));
      return result;
    };
    d.requireBranch(actor,p.branchId);
    const branch = await get('branches',p.branchId);
    const branchAliases = await list('external_ids',{source_system:'yclients',entity_kind:'branches',external_id:p.sourceTenant,target_module:'branches'});
    if (!branch || branch.active === false || branch.timezone !== p.timezone || branchAliases.length !== 1 || branchAliases[0].target_record_id !== p.branchId) issue('PAYROLL_FACTS_BRANCH_UNMAPPED','Нет точного сопоставления исходного филиала и часового пояса',true);
    const normalized = p.facts.map(fact => ({network_id:tx.networkId,branch_id:p.branchId,employee_id:fact.employeeId,source_employee_id:fact.sourceEmployeeId,work_date:fact.workDate,fact_kind:fact.kind,source_key:fact.sourceKey,source_json:fact.sourceJson,
      ...(fact.amountMinor !== undefined && fact.amountMinor !== null ? {amount_minor:fact.amountMinor} : {}), ...(fact.quantity !== undefined && fact.quantity !== null ? {quantity:fact.quantity} : {})}));
    const controls = Array.isArray(p.coverage.employeeControls) ? p.coverage.employeeControls : [];
    const identities = new Map();
    for (const identity of [...p.facts.map(fact => ({employeeId:fact.employeeId,sourceEmployeeId:fact.sourceEmployeeId})), ...controls]) {
      if (!object(identity) || !id(identity.employeeId) || !id(identity.sourceEmployeeId)) { issue('PAYROLL_FACTS_CONTROL_INVALID','Контроль не содержит точного сопоставления сотрудников',true); continue; }
      const previous = identities.get(identity.employeeId);
      if (previous && previous !== identity.sourceEmployeeId) issue('PAYROLL_FACTS_EMPLOYEE_AMBIGUOUS','Один сотрудник сопоставлен с конкурирующими исходными ID',true);
      identities.set(identity.employeeId,identity.sourceEmployeeId);
    }
    for (const [employeeId,sourceEmployeeId] of identities) {
      const employee = await get('employees',employeeId);
      const aliases = await list('external_ids',{source_system:'yclients',source_tenant:p.sourceTenant,entity_kind:'employees',external_id:sourceEmployeeId});
      if (!employee || aliases.length !== 1 || aliases[0].target_module !== 'employees' || aliases[0].target_record_id !== employeeId) issue('PAYROLL_FACTS_EMPLOYEE_UNMAPPED','Нет точного сопоставления исходного сотрудника',true);
      const memberships = await list('employee_branches',{employee_id:employeeId,branch_id:p.branchId});
      if (!memberships.some(row => row.active === true)) issue('PAYROLL_FACTS_EMPLOYEE_BRANCH_UNMAPPED','Сотрудник не назначен на исходный филиал',true);
    }
    const assignments = (await list('employee_motivation',{branch_id:p.branchId})).filter(row => identities.has(row.employee_id) && row.valid_from <= p.periodTo && (!row.valid_to || row.valid_to >= p.periodFrom));
    const schemes = [], links = [], rules = [], ruleIds = new Set();
    for (const schemeId of [...new Set(assignments.map(row => row.scheme_id))]) {
      const scheme = await get('motivation_schemes',schemeId);
      if (!scheme) { issue('PAYROLL_FACTS_SCHEME_MISSING','Не найдена схема исходного назначения'); continue; }
      schemes.push(scheme);
      for (const link of await list('payroll_scheme_rules',{scheme_id:schemeId})) {
        links.push(link);
        if (!ruleIds.has(link.rule_id)) {
          const rule = await get('payroll_rules',link.rule_id);
          if (!rule) issue('PAYROLL_FACTS_RULE_MISSING','Не найдено правило исходной схемы'); else rules.push(rule);
          ruleIds.add(link.rule_id);
        }
      }
    }
    if (!HASH.test(p.coverage.settingsHash ?? '') || payrollPreviewSettingsHash({assignments,schemes,links,rules}) !== p.coverage.settingsHash) issue('SOURCE_SETTINGS_CHANGED','Настройки не соответствуют проверенному исходному пакету');
    const computedFactsHash = payrollPreviewFactsHash(normalized);
    if (!HASH.test(p.coverage.factsHash ?? '') || computedFactsHash !== p.coverage.factsHash) issue('SOURCE_FACTS_CHANGED','Факты не соответствуют проверенному исходному пакету');
    const apiPackage=p.format===API_PACKAGE_SOURCE_FORMAT;
    const apiFormat=p.format===API_PAID_SOURCE_FORMAT||apiPackage;
    const packageFormat=p.format===PAYROLL_PACKAGE_FACTS_FORMAT||apiPackage;
    const multiFormat=p.format===PAYROLL_MULTI_FACTS_FORMAT||apiFormat;
    const paidFormat=paidFormats.includes(p.format);
    let paidProof=null;
    if(paidFormat) {
      const fact=p.facts[0],input=fact.sourceJson,refs=input.paidEvidenceFiles;
      const expected=apiFormat?['apiFileId']:multiFormat?['historyFileId','operationFileIds','recordFileId']:packageFormat?['cardFileId','cashJournalFileId','ledgerFileId','observationFileId','purchaseOperationFileId','purchaseRecordFileId','recalculationLedgerFileId','recordFileId']:['historyFileId','operationFileId','recordFileId'];
      requireThat(object(refs) && Object.keys(refs).sort().join(',')===expected.join(','),'PAYROLL_PAID_EVIDENCE_FILES_REQUIRED','Нужны отдельные приложенные доказательства',422);
      const files=expected.flatMap(name=>name==='operationFileIds'?(Array.isArray(refs[name])?refs[name]:[]):[refs[name]]);
      if(multiFormat&&!apiFormat) requireThat(Array.isArray(refs.operationFileIds)&&refs.operationFileIds.length===p.facts.length,'PAYROLL_PAID_EVIDENCE_FILES_REQUIRED','Нужен файл каждой операции',422);
      requireThat(files.every(file=>id(file) && r.sourceFileIds.includes(file) && HASH.test(r.checksums[file]??'')) && new Set(files).size===files.length,'PAYROLL_PAID_EVIDENCE_FILES_REQUIRED','Нужны разные приложенные файлы подтверждения',422);
      requireThat(p.sourceHash===r.checksums[apiFormat?refs.apiFileId:refs.recordFileId],'PAYROLL_PAID_EVIDENCE_FILES_REQUIRED','Хеш записи должен совпадать с исходным событием',409);
      const reader=apiFormat?d.readApiPaidEvidenceFiles:multiFormat?d.readMultiPaidEvidenceFiles:packageFormat?d.readPackageEvidenceFiles:d.readPaidEvidenceFiles;
      requireThat(typeof reader==='function','PAYROLL_PAID_EVIDENCE_FILES_REQUIRED','Не подключена проверка вложений',422);
      const evidence=await reader(tx,actor,r,refs);
      const raw=apiPackage?validateSourceApiPackageEvidence({...evidence,timezone:p.timezone}):apiFormat?validateSourceApiPaidServiceEvidence({...evidence,timezone:p.timezone}):multiFormat?validateSourcePaidMultiServiceEvidence({...evidence,timezone:p.timezone}):packageFormat?validateSourcePackageEvidence({...evidence,timezone:p.timezone}):validateSourcePaidServiceEvidence({...evidence,timezone:p.timezone});
      const proof=multiFormat?raw.services[0]:packageFormat?{...raw,kind:'package',quantity:'1',grossMinor:raw.packageMinor,finalMinor:raw.packageMinor,discountMinor:'0'}:raw;
      if(multiFormat) requireThat(raw.services.length===p.facts.length && p.facts.every(f=>equal(f.sourceJson.paidEvidenceFiles,refs)),'PAYROLL_PAID_FACT_MISMATCH','Документ должен содержать весь подтверждённый набор',409);
      const allowed=['sourceKey','sourceTenant','employeeId','workDate','kind','sourceCategoryId','sourceItemId','quantity','attended','grossMinor','discountMinor','paidEvidenceFiles',...(packageFormat?['retailGrossMinor','packageRevaluationMinor','packageMinor']:multiFormat?[]:['evidence'])];
      const proofs=multiFormat?raw.services:[proof];
      for(const current of proofs){
       const key=`yclients:${current.sourceTenant}:${current.sourceRecordId}:service:${current.sourceServiceId}`;
       const matched=p.facts.filter(f=>f.sourceKey===key);requireThat(matched.length===1,'PAYROLL_PAID_FACT_MISMATCH','Нет единственного факта исходной услуги',409);
       const candidate=matched[0],input=candidate.sourceJson;
       if(packageFormat||multiFormat) requireThat(input.sourceCategoryId===undefined || typeof input.sourceCategoryId==='string' && /^\d+$/.test(input.sourceCategoryId),'PAYROLL_PAID_FACT_MISMATCH','Категория должна быть исходным идентификатором',422);
       requireThat(Object.keys(input).every(key=>allowed.includes(key)) && current.sourceTenant===p.sourceTenant && current.sourceEmployeeId===candidate.sourceEmployeeId && current.workDate===p.periodFrom && current.quantity===candidate.quantity && current.finalMinor===candidate.amountMinor && input.sourceKey===key && input.sourceTenant===p.sourceTenant && input.employeeId===candidate.employeeId && input.workDate===candidate.workDate && input.kind==='service' && input.sourceItemId===current.sourceServiceId && input.quantity===current.quantity && input.attended===true && input.grossMinor===current.grossMinor && input.discountMinor===current.discountMinor && (!packageFormat || input.retailGrossMinor===current.retailGrossMinor && input.packageRevaluationMinor===current.packageRevaluationMinor && input.packageMinor===current.packageMinor), 'PAYROLL_PAID_FACT_MISMATCH','Данные услуги не совпадают с подтверждающими файлами',409);
       requireThat(Date.parse(current.checkedAsOf)<=Date.parse(p.capturedAt),'PAYROLL_PAID_FACT_MISMATCH','Срез истории новее пакета',409);
       const serviceAliases=[],offers=[];
       for(const tenant of [...new Set([p.sourceTenant,'epilaniya-catalog-20260925','624783'])]) {
        serviceAliases.push(...await list('external_ids',{source_system:'yclients',source_tenant:tenant,entity_kind:'services',external_id:current.sourceServiceId}));
        if(tenant!==p.sourceTenant) for(const alias of await list('external_ids',{source_system:'yclients',source_tenant:tenant,entity_kind:'service_offers',external_id:`${p.sourceTenant}:${current.sourceServiceId}`})) {serviceAliases.push(alias);if(alias.target_module==='service_offers'){const offer=await get('service_offers',alias.target_record_id);if(offer)offers.push(offer);}}
       }
       const mapping=payrollSourceServiceMapping({aliases:serviceAliases,offers,network:tx.networkId,branch:p.branchId,tenant:p.sourceTenant,sourceServiceId:current.sourceServiceId});
       requireThat(await get('services',mapping.target_record_id),'PAYROLL_PAID_SERVICE_UNMAPPED','Нет исходной услуги',409);
      }
      const start=Date.parse(sourceLocalToInstant(`${p.periodFrom}T00:00:00`,p.timezone));
      requireThat(issues.length===0 && assignments.length===1 && schemes.length===1 && links.length===1 && rules.length===1 && assignments[0].employee_id===fact.employeeId && assignments[0].source_employee_id===fact.sourceEmployeeId && assignments[0].valid_from<=p.periodFrom && (!assignments[0].valid_to || assignments[0].valid_to>=p.periodTo) && schemes[0].publication_state==='published' && schemes[0].calculation_mode==='yclients_v1' && rules[0].publication_state==='published' && schemes[0].source_tenant===p.sourceTenant && rules[0].source_tenant===p.sourceTenant && Number.isFinite(Date.parse(schemes[0].effective_from)) && Date.parse(schemes[0].effective_from)<=start && (!schemes[0].effective_to || Date.parse(schemes[0].effective_to)>start) && Number.isFinite(Date.parse(rules[0].effective_from)) && Date.parse(rules[0].effective_from)<=start && (!rules[0].effective_to || Date.parse(rules[0].effective_to)>start),
        'PAYROLL_PAID_SETTINGS_UNCONFIRMED','Историческая версия правил и назначение не подтверждены',409);
      requireThat(schemes[0].source_scheme_json?.sourceTenant===p.sourceTenant && schemes[0].source_scheme_json?.sourceSchemeId===schemes[0].source_scheme_id && schemes[0].source_scheme_json?.standardRuleId===rules[0].source_rule_id && schemes[0].source_scheme_json?.capturedAt===schemes[0].effective_from && rules[0].effective_from===schemes[0].effective_from && rules[0].rule_json?.sourceTenant===p.sourceTenant && rules[0].rule_json?.sourceRuleId===rules[0].source_rule_id && links[0].branch_id===p.branchId && links[0].sort_order==='0' && !links[0].criterion_id && Array.isArray(schemes[0].source_scheme_json?.conditionalRules) && schemes[0].source_scheme_json.conditionalRules.length===0 && [schemes[0].source_hash,schemes[0].content_hash,rules[0].source_hash,rules[0].content_hash].every(value=>HASH.test(value??'')),
        'PAYROLL_PAID_SETTINGS_UNCONFIRMED','Версия схемы и правило не образуют подтверждённую исходную конфигурацию',409);
      paidProof=apiFormat?{...raw,kind:'multi',...(apiPackage?{useIds:raw.services.map(item=>item.useId)}:{operationIds:raw.services.map(item=>item.operationId)}),services:raw.services.map(item=>({...item,apiSha256:r.checksums[refs.apiFileId]}))}:multiFormat?{...raw,kind:'multi',operationIds:raw.services.map(item=>item.operationId),services:raw.services.map(item=>({...item,files:{recordSha256:r.checksums[refs.recordFileId],operationSha256:r.checksums[refs.operationFileIds[evidence.operations.findIndex(op=>String(op.data?.id)===item.operationId)]],historySha256:r.checksums[refs.historyFileId]}}))}:{...proof,files:packageFormat?{recordSha256:r.checksums[refs.recordFileId],operationSha256:r.checksums[refs.purchaseOperationFileId],historySha256:r.checksums[refs.observationFileId],purchaseRecordSha256:r.checksums[refs.purchaseRecordFileId],cardSha256:r.checksums[refs.cardFileId],ledgerSha256:r.checksums[refs.ledgerFileId],recalculationLedgerSha256:r.checksums[refs.recalculationLedgerFileId],cashJournalSha256:r.checksums[refs.cashJournalFileId]}:{recordSha256:r.checksums[refs.recordFileId],operationSha256:r.checksums[refs.operationFileId],historySha256:r.checksums[refs.historyFileId]}};
    }
    const sourceGaps = validatePayrollSourceGaps(p.coverage.sourceGaps);
    const snapshotData = {network_id:tx.networkId,branch_id:p.branchId,source_tenant:p.sourceTenant,period_from:p.periodFrom,period_to:p.periodTo,timezone:p.timezone,captured_at:p.capturedAt,source_hash:p.sourceHash,
      source_attachment:paidFormat ? p.facts[0].sourceJson.paidEvidenceFiles[apiFormat?'apiFileId':'recordFileId'] : r.sourceFileIds.find(value => r.checksums[value] === p.sourceHash),source_format:p.format,coverage_json:{...p.coverage,...(p.coverage.sourceGaps === undefined ? {} : {sourceGaps}),complete:sourceGaps.length ? false : p.coverage.complete}};
    let baseline = null, baselineFacts = [];
    if (employeeScope) {
      baseline = await get('payroll_source_snapshots',employeeScope.baseSnapshotId);
      baselineFacts = baseline ? await list('payroll_source_facts',{snapshot_id:baseline.recordID}) : [];
      try { validatePayrollEmployeeBaseline(employeeScope,baseline,baselineFacts,snapshotData); }
      catch (error) { if (!(error instanceof DomainError) || error.status === 403) throw error; issue(error.code,error.message,true); }
    }
    let checked = null;
    if (importReady && !paidFormat) {
      try {
        checked = await d.preview(stagedRead(tx,snapshotData,normalized,baseline,baselineFacts),actor,{networkId:tx.networkId,branchId:p.branchId,employeeId:employeeScope?.employeeId ?? null,dateFrom:p.periodFrom,dateTo:p.periodTo,view:'period'});
        for (const problem of checked.issues ?? []) {
          // Source-gap context stays separately scoped; never flatten another
          // employee's reason into branch-wide importIssues.
          if (sourceGaps.some(gap => gap.code === problem.code && gap.message === problem.message)) continue;
          if (!issues.some(current => current.code === problem.code)) issue(problem.code,problem.message);
        }
      } catch (error) { if (!(error instanceof DomainError) || error.status === 403) throw error; issue(error.code,error.message); }
    }
    const verificationIssues = issues.filter(problem => !['PAYROLL_RECONCILIATION_MISMATCH','SETTLEMENTS_COVERAGE_REQUIRED'].includes(problem.code));
    const comparisonVerified = !!employeeScope && checked?.rows?.length === 1 && checked.rows[0].employeeId === employeeScope.employeeId && checked.rows[0].accruedMinor !== null && checked.rows[0].sourceMinor !== null && checked.rows[0].accruedMinor === checked.rows[0].sourceMinor && checked.rows[0].differenceMinor === '0';
    const verified = importReady && sourceGaps.length === 0 && checked?.coverage?.calculationComplete === true && verificationIssues.length === 0 && (!employeeScope || comparisonVerified);
    snapshotData.status = verified ? 'verified' : 'source';
    snapshotData.coverage_json = {...p.coverage,...(p.coverage.sourceGaps === undefined ? {} : {sourceGaps}),verified,complete:verified && p.coverage.complete === true,importIssues:issues,
      ...(employeeScope ? {comparisonVerified} : {}),claimedVerification:{verified:p.coverage.verified ?? null,complete:p.coverage.complete ?? null},fileEvidence:fileEvidence ?? null};
    if(paidFormat) snapshotData.coverage_json={...snapshotData.coverage_json,verified:false,complete:false,paidReady:false,paidServiceProof:paidProof};
    const existing = await list('payroll_source_snapshots',paidFormat?{}:{branch_id:p.branchId});
    const same = existing.filter(row => row.source_tenant === p.sourceTenant && row.source_hash === p.sourceHash);
    let repeat = null;
    if (same.length > 1) issue('PAYROLL_FACTS_DUPLICATE_SNAPSHOT','Есть конкурирующие снимки одного исходного файла',true);
    let replacement = null, replacementInfo = null;
    if (p.supersedesSnapshotId !== undefined) {
      replacement = await get('payroll_source_snapshots',p.supersedesSnapshotId);
      if (!replacement || replacement.branch_id !== p.branchId || replacement.source_tenant !== p.sourceTenant || replacement.period_from !== p.periodFrom ||
          (replacement.period_to !== p.periodTo && !(employeeScope && p.periodTo > replacement.period_to)) || !equal(payrollEmployeeScope(replacement.coverage_json),employeeScope))
        issue('PAYROLL_FACTS_REPLACEMENT_SCOPE','Заменяемый снимок должен совпадать по сети, филиалу, источнику, сотруднику и началу периода',true);
      else {
        if (!Number.isInteger(replacement.revision) || replacement.revision < 1) issue('PAYROLL_FACTS_REPLACEMENT_REVISION_REQUIRED','Нет точной версии исходного снимка для замены',true);
        const oldFacts = await list('payroll_source_facts',{snapshot_id:replacement.recordID});
        const oldFactsHash = payrollPreviewFactsHash(oldFacts);
        const saved = same.length === 1 ? same[0].coverage_json?.sourceReplacement : null;
        if (replacement.source_hash === p.sourceHash || same.some(row => row.recordID === replacement.recordID))
          issue('PAYROLL_FACTS_REPLACEMENT_LOOP','Нельзя заменять снимок им самим или возвращать его исходную версию',true);
        else if (saved && saved.previousSnapshotId === replacement.recordID && replacement.status === 'superseded') {
          replacementInfo = saved;
          const previousStatus = saved.previousStatus ?? 'source';
          if (!['source','verified'].includes(previousStatus) || replacement.revision !== saved.previousRevision + 1 || oldFactsHash !== saved.previousFactsHash || digest(comparableSnapshot({...replacement,status:previousStatus})) !== saved.previousSnapshotHash)
            issue('PAYROLL_FACTS_REPLACEMENT_HISTORY_CHANGED','Замороженный исходный снимок или его факты изменились',true);
          else if (previousStatus === 'verified' && !verifiedEmployeeAppend(replacement,oldFacts,normalized,snapshotData,employeeScope,verified,comparisonVerified))
            issue('PAYROLL_FACTS_REPLACEMENT_APPEND_INVALID','Проверенный расчёт можно только продлить с неизменными прежними фактами и сверенными новыми днями',true);
        } else if (saved) issue('PAYROLL_FACTS_REPLACEMENT_HISTORY_CHANGED','Повтор не соответствует сохранённой цепочке замены исходного снимка',true);
        else if (replacement.status === 'verified' && !verifiedEmployeeAppend(replacement,oldFacts,normalized,snapshotData,employeeScope,verified,comparisonVerified))
          issue('PAYROLL_FACTS_REPLACEMENT_APPEND_INVALID','Проверенный расчёт можно только продлить с неизменными прежними фактами и сверенными новыми днями',true);
        else if (!['source','verified'].includes(replacement.status) || (replacement.status === 'source' && replacement.period_to !== p.periodTo))
          issue('PAYROLL_FACTS_REPLACEMENT_NOT_SOURCE','Непроверенный снимок заменяется только за тот же период; проверенный расчёт допускает только точное продление',true);
        else replacementInfo = {previousSnapshotId:replacement.recordID,previousRevision:replacement.revision,previousStatus:replacement.status,previousSnapshotHash:digest(comparableSnapshot(replacement)),previousFactsHash:oldFactsHash,newSourceHash:p.sourceHash};
        // Use the actual shared reporting lock before inspecting immutable payroll references.
        await tx.lock(`reporting:${tx.networkId}`);
        const oldFactIds = new Set(oldFacts.map(fact => fact.recordID));
        const referencesOld = ref => ref && ((ref.entity === 'payroll_source_snapshots' && ref.id === replacement.recordID) || (ref.entity === 'payroll_source_facts' && oldFactIds.has(ref.id)));
        const lines = await list('payroll_lines',{}), runs = await list('payroll_runs',{});
        if (lines.some(line => referencesOld({entity:line.source_entity,id:line.source_record_id}) || (Array.isArray(line.parameters_snapshot_json?.sources) && line.parameters_snapshot_json.sources.some(referencesOld))) ||
            runs.some(run => Array.isArray(run.policy_versions_json?.source_refs) && run.policy_versions_json.source_refs.some(referencesOld)))
          issue('PAYROLL_FACTS_REPLACEMENT_PAYROLL_REFERENCE','Исходный снимок или его факты уже зафиксированы зарплатным расчётом',true);
      }
      if (replacementInfo) snapshotData.coverage_json.sourceReplacement = replacementInfo;
    }
    if (same.length === 1) {
      const prior = same[0], priorFacts = await list('payroll_source_facts',{snapshot_id:prior.recordID});
      if (!equal(comparableSnapshot(prior),comparableSnapshot(snapshotData)) || priorFacts.length !== normalized.length ||
        !equal(priorFacts.map(value => projection(value,factFields)).sort((a,b) => a.source_key.localeCompare(b.source_key)),normalized.map(value => projection(value,factFields)).sort((a,b) => a.source_key.localeCompare(b.source_key))))
        issue('PAYROLL_FACTS_SOURCE_CONFLICT','Сохранённый файл, диапазон или факты отличаются от исходного пакета',true);
      else repeat = prior;
    }
    if(paidFormat) for(const row of existing) {
      const proof=row.coverage_json?.paidServiceProof;
      if(!['source','verified'].includes(row.status) || row.recordID===repeat?.recordID || !proof)continue;
      if(paidProofsConflict(proof,paidProof))
        issue('PAYROLL_PAID_FACT_DUPLICATE','Исходная запись или операция уже сохранена в активном снимке',true);
    }
    const totalsOnly=isPayrollSourceTotalsSnapshot(snapshotData);
    const nestedTotals=async(row)=> {
      if(!totalsOnly || !isPayrollSourceTotalsSnapshot(row) || row.network_id !== snapshotData.network_id || row.branch_id !== snapshotData.branch_id || row.source_tenant !== snapshotData.source_tenant || row.timezone !== snapshotData.timezone ||
          row.period_from === snapshotData.period_from && row.period_to === snapshotData.period_to) return false;
      const nested=(row.period_from <= snapshotData.period_from && row.period_to >= snapshotData.period_to) || (row.period_from >= snapshotData.period_from && row.period_to <= snapshotData.period_to);
      return nested && (await list('payroll_source_facts',{snapshot_id:row.recordID})).length === 0;
    };
    let competing=false;
    for(const row of existing) {
      if(paidFormat && row.branch_id!==p.branchId)continue;
      const otherScope = payrollEmployeeScope(row.coverage_json);
      const overlaps=['source','verified'].includes(row.status) && row.recordID !== repeat?.recordID && row.recordID !== replacement?.recordID && row.period_from <= p.periodTo && row.period_to >= p.periodFrom && !(employeeScope && row.recordID === employeeScope.baseSnapshotId) && !(employeeScope && otherScope && employeeScope.employeeId !== otherScope.employeeId && employeeScope.baseSnapshotId === otherScope.baseSnapshotId);
      if(!overlaps || await nestedTotals(row))continue;
      if(paidFormat && row.source_tenant===p.sourceTenant && row.timezone===p.timezone && isPayrollSourceTotalsSnapshot(row) && (await list('payroll_source_facts',{snapshot_id:row.recordID})).length===0)continue;
      if(paidFormat && paidFormats.includes(row.source_format) && row.source_tenant===p.sourceTenant && row.timezone===p.timezone && row.status==='source' && row.coverage_json?.complete===false && row.coverage_json?.verified===false) {
        const old=row.coverage_json.paidServiceProof,oldFacts=await list('payroll_source_facts',{snapshot_id:row.recordID});
        if(old && old.sourceTenant===p.sourceTenant && id(old.sourceRecordId) && old.sourceRecordId!==paidProof.sourceRecordId && (old.kind==='multi'?Array.isArray(old.services)&&old.services.length===oldFacts.length&&old.services.every(item=>oldFacts.some(f=>f.source_key===`yclients:${p.sourceTenant}:${old.sourceRecordId}:service:${item.sourceServiceId}`)):oldFacts.length===1&&id(old.sourceServiceId)&&oldFacts[0].source_key===`yclients:${p.sourceTenant}:${old.sourceRecordId}:service:${old.sourceServiceId}`) && !paidProofsConflict(old,paidProof))continue;
      }
      // A control report contributes no primary facts or earnings. It can
      // be captured after separately verified payments have been imported.
      if(totalsOnly && paidFormats.includes(row.source_format) && row.source_tenant===p.sourceTenant &&
          row.timezone===p.timezone && row.status==='source' && row.coverage_json?.complete===false &&
          row.coverage_json?.verified===false && row.coverage_json?.paidServiceProof) continue;
      if(totalsOnly && otherScope) {
        const sourceBaseline=await get('payroll_source_snapshots',otherScope.baseSnapshotId);
        if(sourceBaseline && await nestedTotals(sourceBaseline)) {
          const sourceFacts=await list('payroll_source_facts',{snapshot_id:row.recordID});
          try {
            payrollEmployeeScope(row.coverage_json,sourceFacts);
            validatePayrollEmployeeBaseline(otherScope,sourceBaseline,[],row);
            continue;
          }catch(error){if(!(error instanceof DomainError)||error.status===403)throw error;issue(error.code,error.message,true);}
        }
      }
      competing=true;
    }
    if(competing)issue('PAYROLL_FACTS_COMPETING_SNAPSHOT','Даты уже покрыты другим активным исходным снимком; нужна точная явная замена',true);
    if (employeeScope) {
      // The same network mutex protects native payroll activation and source imports.
      // A saved period without an exact narrower run scope cannot be assumed disjoint.
      await tx.lock(`reporting:${tx.networkId}`);
      const periods = await list('payroll_periods',{}), runs = await list('payroll_runs',{}), lines = await list('payroll_lines',{});
      const overlapping = periods.filter(row=>row.period_from <= p.periodTo && row.period_to >= p.periodFrom);
      const references = run=> {
        const scope = run.policy_versions_json?.scope;
        if (!scope || scope.completeNetwork === true) return true;
        return (!Array.isArray(scope.branchIds) || scope.branchIds.includes(p.branchId)) && (!Array.isArray(scope.employeeIds) || scope.employeeIds.includes(employeeScope.employeeId));
      };
      const conflict = overlapping.some(period=> {
        const periodRuns = runs.filter(run=>run.period_id === period.recordID);
        return periodRuns.length === 0 || periodRuns.some(run=>references(run) || lines.some(line=>line.payroll_run_id === run.recordID && line.branch_id === p.branchId && line.employee_id === employeeScope.employeeId));
      });
      if (conflict) issue('PAYROLL_EMPLOYEE_NATIVE_PERIOD_EXISTS','Для сотрудника и периода уже существует нативный зарплатный расчёт или незавершённый период',true);
    }
    if (!importReady) { snapshotData.status = 'source'; snapshotData.coverage_json.verified = false; snapshotData.coverage_json.complete = false; }
    const scope = {actorId:actor.id,networkId:tx.networkId,branches:actor.branches,access:actor.access,allowedActions:actor.allowedActions};
    const previewHash = digest({profile:PAYROLL_FACTS_PROFILE,packet:p,fileEvidence:fileEvidence ?? null,sourceFileIds:r.sourceFileIds,checksums:r.checksums,backupReference:r.backupReference ?? null,scope,
      state:state.sort((a,b) => `${a.module}:${a.id}`.localeCompare(`${b.module}:${b.id}`)),snapshot:snapshotData,facts:normalized,replacement:replacementInfo});
    const result = {ready:importReady,applyReady:importReady && text(r.backupReference),verifiedReady:verified && importReady,payrollReady:false,payoutReady:false,previewHash,status:snapshotData.status,
      counts:{snapshots:1,facts:normalized.length,employees:identities.size},issues,inserted:0,skipped:repeat ? normalized.length + 1 : 0,settingsHash:p.coverage.settingsHash ?? null,factsHash:computedFactsHash,
      ...(replacementInfo ? {replacement:{...replacementInfo,newSnapshotId:repeat?.recordID ?? null}} : {})};
    if (r.mode === 'preview') return {snapshot:repeat,...result};
    requireThat(r.previewHash === previewHash, 'IMPORT_PREVIEW_CHANGED', 'Данные, файлы, права или настройки изменились после предпросмотра', 409);
    requireThat(importReady, 'IMPORT_HAS_ISSUES', 'Исправьте сопоставления и конфликты до сохранения источника', 422,{issues});
    requireThat(tx.operationId, 'OPERATION_REQUIRED', 'Импорт выполняется внутри канонической бизнес-операции', 409);
    await d.verifyBackup(r.backupReference,{tx,actorId:actor.id,networkId:tx.networkId,operationKey:key,request:r,attachmentHashes:fileEvidence?.files?.map(file=>file.sha256)});
    if (repeat) return {snapshot:repeat,...result};
    if (replacementInfo) await tx.update('payroll_source_snapshots',replacement.recordID,{status:'superseded'},{expectedRevision:replacement.revision,audit:true});
    const snapshot = await tx.create('payroll_source_snapshots',snapshotData,{audit:true});
    for (const fact of normalized) await tx.create('payroll_source_facts',{...fact,snapshot_id:snapshot.recordID},{audit:true});
    return {snapshot,...result,...(replacementInfo ? {replacement:{...replacementInfo,newSnapshotId:snapshot.recordID}} : {}),inserted:normalized.length + 1};
  };
}
export const importPayrollFacts = createPayrollFactsImporter();
