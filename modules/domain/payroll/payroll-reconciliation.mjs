import {readYclientsPayrollPreview} from './payroll-source-preview.mjs';
import {previewCrmPayrollForReconciliation} from '../reporting/reporting.mjs';
import {readPolicy, requireBranch, requireRecord} from '../access/auth.mjs';
import {DomainError, requireThat} from '../errors.mjs';

const issue = error => ({code: error.code, message: error.message});
const date = value => {
  requireThat(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && value.slice(0,4) !== '0000' && Number.isFinite(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0,10) === value, 'INVALID_DATE_RANGE', 'Укажите календарную дату', 422);
  return value;
};
const id = value => {
  requireThat(typeof value === 'string' && /^\d{1,20}$/.test(value) && BigInt(value) > 0n && BigInt(value) <= 9223372036854775807n, 'INVALID_ID', 'Неверный идентификатор', 422);
  return BigInt(value).toString();
};
const failed = error => {
  if (!(error instanceof DomainError) || error.status === 403) throw error;
  return {rows: [], issues: [issue(error)], coverage: {complete: false}, failed: true};
};
const emptySide = (result, range) => ({state: result.failed ? 'error' : 'missing', amountMinor: null, dateFrom: range.dateFrom, dateTo: range.dateTo, coverage: {complete: false}, issues: result.issues});

/** Both inputs are projections, never accruals or payments. */
export function combinePayrollReconciliation(source, crm, range) {
  const rows = new Map();
  const entry = row => {
    const key = JSON.stringify([row.employeeId,row.branchId]);
    if (!rows.has(key)) rows.set(key, {employeeId: row.employeeId, employeeName: row.employeeName, branchId: row.branchId,
      source: emptySide(source, range), crm: emptySide(crm, range), differenceMinor: null});
    return rows.get(key);
  };
  for (const row of source.rows) {
    const validAmount = typeof row.sourceMinor === 'string' && /^-?\d+$/.test(row.sourceMinor);
    const metadataValid = Array.isArray(row.issues) && ['source','preview'].includes(row.state);
    const issues = metadataValid ? row.issues : [{code:'SOURCE_COVERAGE_INVALID',message:'Не подтверждены состояние и полнота исходных данных.'}];
    const complete = validAmount && source.coverage?.complete === true && metadataValid && issues.length === 0 && (row.partialPeriod === undefined || row.partialPeriod === false) && (row.calculationDateFrom === undefined || row.calculationDateFrom === range.dateFrom) && (row.calculationDateTo === undefined || row.calculationDateTo === range.dateTo);
    entry(row).source = {state: complete ? 'available' : 'incomplete',
      amountMinor: validAmount ? row.sourceMinor : null, dateFrom: row.calculationDateFrom ?? range.dateFrom, dateTo: row.calculationDateTo ?? range.dateTo,
      coverage: {complete}, issues};
  }
  for (const row of crm.rows) {
    const complete = row.coverage?.complete === true;
    entry(row).crm = {state: complete ? 'available' : 'incomplete', amountMinor: row.amountMinor, dateFrom: range.dateFrom, dateTo: range.dateTo, coverage: {complete}, issues: complete ? [] : [{code:'CRM_ASSIGNMENT_COVERAGE_INCOMPLETE',message:'Назначения сотрудника не подтверждают весь период работы в филиале.'}]};
  }
  const result = [...rows.values()];
  for (const row of result) if (row.source.state === 'available' && row.crm.state === 'available' && row.source.dateFrom === row.crm.dateFrom && row.source.dateTo === row.crm.dateTo)
    row.differenceMinor = (BigInt(row.crm.amountMinor) - BigInt(row.source.amountMinor)).toString();
  result.sort((a,b) => a.employeeName.localeCompare(b.employeeName,'ru') || a.branchId.localeCompare(b.branchId));
  const sideTotal = (side, input) => {
    const complete = input.coverage?.complete === true && result.every(row => row[side].state === 'available');
    return {state: input.failed ? 'error' : !input.rows.length ? (input.issues.length ? 'incomplete' : 'missing') : complete ? 'available' : 'incomplete',
      amountMinor: result.some(row => row[side].amountMinor !== null) ? result.reduce((sum,row) => sum + (row[side].amountMinor === null ? 0n : BigInt(row[side].amountMinor)),0n).toString() : null,
      coverage: {complete, availableRows: result.filter(row => row[side].amountMinor !== null).length, totalRows: result.length}, issues: input.issues};
  };
  return {dateFrom: range.dateFrom, dateTo: range.dateTo, rows: result, source: sideTotal('source',source), crm: sideTotal('crm',crm), capturedAt: new Date().toISOString()};
}

export async function readPayrollReconciliation(tx, actor, query = {}, {authorizeRead = readPolicy, readSource = readYclientsPayrollPreview, readCrm = previewCrmPayrollForReconciliation, readProjection} = {}) {
  const networkId = id(query.networkId ?? actor.networkId);
  requireThat(networkId === actor.networkId && networkId === tx.networkId, 'NETWORK_FORBIDDEN', 'Нет доступа к сети', 403);
  const policy = authorizeRead(actor,'employees'); authorizeRead(actor,'payroll_lines'); authorizeRead(actor,'payroll_periods');
  const dateFrom = date(query.dateFrom), dateTo = date(query.dateTo);
  requireThat(dateFrom <= dateTo && ['day','period','settlements'].includes(query.view) && (query.view !== 'day' || dateFrom === dateTo), 'INVALID_DATE_RANGE', 'Неверный период расчёта', 422);
  const branchId = query.branchId ? id(query.branchId) : null;
  if (branchId) requireBranch(actor, branchId);
  let employeeId = query.employeeId ? id(query.employeeId) : null;
  if (policy.ownEmployeeOnly) {
    requireThat(actor.employeeId && (!employeeId || employeeId === actor.employeeId), 'EMPLOYEE_FORBIDDEN', 'Нет доступа к зарплате другого сотрудника', 403);
    employeeId = actor.employeeId;
  }
  if (employeeId) requireRecord(actor,await tx.get('employees',employeeId));
  const scoped = {networkId,branchId,employeeId,dateFrom,dateTo,view:query.view};
  let source, crm;
  try { source = await readSource(tx,actor,scoped,{authorizeRead}); } catch (error) { source = failed(error); }
  try {
    const projected = await readProjection?.(tx,actor,scoped);
    if (projected) {
      crm = {...projected, rows:projected.rows.map(row=>({
        ...row, amountMinor:row.accruedMinor,
        coverage:{complete:projected.coverage.complete && !row.issues?.length},
      }))};
      return combinePayrollReconciliation(source,crm,{dateFrom,dateTo});
    }
    const plan = await readCrm(tx,actor,{periodFrom:dateFrom,periodTo:dateTo,...(branchId ? {branchIds:[branchId]} : {}),...(employeeId ? {employeeIds:[employeeId]} : {})});
    const grouped = new Map(), names = new Map();
    for (const line of plan.lines) {
      requireRecord(actor,{...line,network_id:tx.networkId});
      if (!names.has(line.employee_id)) { const employee = await tx.get('employees',line.employee_id); requireRecord(actor,employee); names.set(line.employee_id,employee.full_name ?? ''); }
      const key = JSON.stringify([line.employee_id,line.branch_id]);
      if (!grouped.has(key)) grouped.set(key,{employeeId:line.employee_id,employeeName:names.get(line.employee_id),branchId:line.branch_id,amountMinor:'0'});
      const row = grouped.get(key); row.amountMinor = (BigInt(row.amountMinor) + BigInt(line.amount_minor)).toString();
    }
    const proofs = Array.isArray(plan.reconciliationCoverage) ? plan.reconciliationCoverage : [];
    for (const row of grouped.values()) {
      const matches = proofs.filter(proof => proof?.employeeId === row.employeeId && proof?.branchId === row.branchId);
      row.coverage = {complete: matches.length === 1 && matches[0].complete === true};
    }
    crm = {rows:[...grouped.values()],issues:[],coverage:{complete:[...grouped.values()].every(row => row.coverage.complete)}};
  } catch (error) { crm = failed(error); }
  return combinePayrollReconciliation(source,crm,{dateFrom,dateTo});
}
