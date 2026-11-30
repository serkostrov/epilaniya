import {requireThat} from '../errors.mjs';
import {digest} from '../store.mjs';
import {validatePayrollDailyControls} from './payroll-source-daily.mjs';

const object = value => value && typeof value === 'object' && !Array.isArray(value);
const id = value => typeof value === 'string' && /^\d{1,20}$/.test(value) && BigInt(value) > 0n && BigInt(value) <= 9223372036854775807n;
const pick = (row, fields) => Object.fromEntries(fields.map(field => [field,row[field] ?? null]));
const snapshotFields = ['recordID','revision','network_id','branch_id','source_tenant','period_from','period_to','timezone','captured_at','source_hash','source_attachment','coverage_json','status','source_format'];
const factFields = ['recordID','network_id','snapshot_id','branch_id','employee_id','source_employee_id','work_date','fact_kind','source_key','source_json','amount_minor','quantity'];

/** Entire frozen baseline, including controls for employees outside the requested scope. */
export function payrollEmployeeBaselineHash(snapshot, facts) {
  return digest({format:'payroll-employee-baseline.v1',snapshot:pick(snapshot,snapshotFields),facts:[...facts].sort((a,b)=>String(a.recordID).localeCompare(String(b.recordID))).map(row=>pick(row,factFields))});
}

export function payrollEmployeeScope(coverage, facts) {
  if (!object(coverage) || !Object.hasOwn(coverage,'scope')) return null;
  const scope = coverage.scope;
  requireThat(object(scope) && scope.format === 'payroll-employee-scope.v1' && scope.kind === 'employee' && id(scope.employeeId) && id(scope.sourceEmployeeId) && id(scope.baseSnapshotId) && Number.isInteger(scope.baseSnapshotRevision) && scope.baseSnapshotRevision > 0 && /^[a-f0-9]{64}$/.test(scope.baseSnapshotHash ?? '') && Object.keys(scope).every(key=>['format','kind','employeeId','sourceEmployeeId','baseSnapshotId','baseSnapshotRevision','baseSnapshotHash'].includes(key)),
    'PAYROLL_EMPLOYEE_SCOPE_INVALID','Нужна точная область сотрудника и замороженная версия базового снимка',409);
  requireThat(Array.isArray(coverage.employeeControls) && coverage.employeeControls.length === 1 && coverage.employeeControls[0]?.employeeId === scope.employeeId && coverage.employeeControls[0]?.sourceEmployeeId === scope.sourceEmployeeId,
    'PAYROLL_EMPLOYEE_SCOPE_CONTAMINATION','Область сотрудника должна содержать единственный контроль того же сотрудника',409);
  if (facts) requireThat(facts.every(row=>(row.employee_id ?? row.employeeId) === scope.employeeId && (row.source_employee_id ?? row.sourceEmployeeId) === scope.sourceEmployeeId),
    'PAYROLL_EMPLOYEE_SCOPE_CONTAMINATION','В область сотрудника попали факты другого сотрудника',409);
  return scope;
}

export function validatePayrollEmployeeBaseline(scope, snapshot, facts, target) {
  requireThat(snapshot && snapshot.recordID === scope.baseSnapshotId && snapshot.network_id === target.network_id && snapshot.branch_id === target.branch_id && snapshot.source_tenant === target.source_tenant && snapshot.status === 'source' && !payrollEmployeeScope(snapshot.coverage_json) && snapshot.period_from <= target.period_from && snapshot.period_to >= target.period_to && snapshot.coverage_json?.employeeControls?.filter(row=>row.employeeId === scope.employeeId).length === 1 && snapshot.coverage_json.employeeControls.find(row=>row.employeeId === scope.employeeId).sourceEmployeeId === scope.sourceEmployeeId,
    'PAYROLL_EMPLOYEE_BASELINE_SCOPE','Базовый исходный снимок не соответствует сети, филиалу, сотруднику или периоду',409);
  requireThat(snapshot.revision === scope.baseSnapshotRevision && payrollEmployeeBaselineHash(snapshot,facts) === scope.baseSnapshotHash,
    'PAYROLL_EMPLOYEE_BASELINE_CHANGED','Замороженный базовый снимок или его факты изменились',409);
}

/** Exact/narrowest covering baseline wins; crossing or equal ranges remain ambiguous. */
export function selectPayrollSourceBaseline(snapshots,branchId,dateFrom,dateTo) {
  const candidates=snapshots.filter(row=>row.branch_id === branchId && ['source','verified'].includes(row.status) && !payrollEmployeeScope(row.coverage_json) && row.period_from <= dateFrom && row.period_to >= dateTo);
  requireThat(candidates.length <= 1 || candidates.every(row=>isPayrollSourceTotalsSnapshot(row) && row.network_id === candidates[0].network_id && row.source_tenant === candidates[0].source_tenant && row.timezone === candidates[0].timezone),'SOURCE_SNAPSHOT_AMBIGUOUS','Есть конкурирующие снимки исходного периода',409);
  // Exact historical reports retain authority; arbitrary slices prefer daily detail.
  const detailed=candidates.filter(row=>validatePayrollDailyControls(row.coverage_json,row.period_from,row.period_to));
  const exact=candidates.filter(row=>row.period_from===dateFrom && row.period_to===dateTo);
  const eligible=exact.length?exact:detailed.length?detailed:candidates;
  const minimal=eligible.filter(row=>!eligible.some(other=>other !== row && other.period_from >= row.period_from && other.period_to <= row.period_to && (other.period_from !== row.period_from || other.period_to !== row.period_to)));
  requireThat(minimal.length === 1,minimal.length ? 'SOURCE_SNAPSHOT_AMBIGUOUS' : 'SOURCE_SNAPSHOT_MISSING',minimal.length ? 'Есть конкурирующие снимки исходного периода' : 'Нет исходного снимка выбранного периода',409);
  return minimal[0];
}

/** Aggregate observations are source controls; empty facts never mean zero salary. */
export function isPayrollSourceTotalsSnapshot(snapshot) {
  const coverage=snapshot?.coverage_json;
  return snapshot?.status === 'source' && !payrollEmployeeScope(coverage) && coverage?.sourceReportedTotalsOnly === true && coverage.complete === false && coverage.verified === false && coverage.factsHash === digest({format:'payroll-preview-facts.v1',facts:[]});
}

/** Scope replaces only its explicitly named baseline control, never another source. */
export function resolvePayrollEmployeeSources(snapshots, branchId, employeeId, dateFrom, dateTo) {
  const active = snapshots.filter(row=>row.branch_id === branchId && ['source','verified'].includes(row.status));
  const baseline = selectPayrollSourceBaseline(active,branchId,dateFrom,dateTo);
  const controls = baseline.coverage_json?.employeeControls;
  requireThat(Array.isArray(controls) && controls.length > 0,'SOURCE_EMPLOYEE_CONTROLS_REQUIRED','Не сохранены отдельные контрольные итоги сотрудников',409);
  const selected = controls.filter(row=>!employeeId || row.employeeId === employeeId);
  requireThat(!employeeId || selected.length === 1,'SOURCE_EMPLOYEE_CONTROL_MISSING','Для сотрудника отсутствует исходный контрольный итог',409);
  const units = new Map();
  for (const control of selected) {
    // Never replace a partially overlapping employee revision with the older
    // branch baseline. Its uncovered portion needs a separate proven slice.
    const overlapping = active.filter(row => {
      const scope = payrollEmployeeScope(row.coverage_json);
      return scope && scope.baseSnapshotId === baseline.recordID && scope.employeeId === control.employeeId && row.period_from <= dateTo && row.period_to >= dateFrom;
    });
    requireThat(overlapping.every(row => (row.period_from <= dateFrom && row.period_to >= dateTo) ||
      (row.period_from === dateFrom && row.period_to < dateTo)), 'SOURCE_EMPLOYEE_SCOPE_BOUNDARY',
      'Область сотрудника покрывает только часть выбранного интервала; требуется отдельный подтверждённый срез.',409);
    const candidates = active.filter(row=> {
      const scope = payrollEmployeeScope(row.coverage_json);
      return scope && scope.baseSnapshotId === baseline.recordID && scope.employeeId === control.employeeId && ((row.period_from <= dateFrom && row.period_to >= dateTo) || (row.period_from === dateFrom && row.period_to < dateTo));
    });
    requireThat(candidates.length <= 1,'SOURCE_SNAPSHOT_AMBIGUOUS','Есть конкурирующие снимки сотрудника',409);
    const source = candidates[0] ?? baseline;
    const scope = payrollEmployeeScope(source.coverage_json);
    requireThat(!scope || scope.baseSnapshotId === baseline.recordID,'PAYROLL_EMPLOYEE_BASELINE_SCOPE','Снимок сотрудника связан с другим базовым периодом',409);
    if (!units.has(source.recordID)) units.set(source.recordID,{snapshot:source,employeeIds:new Set(),partial:!!scope && source.period_to < dateTo});
    units.get(source.recordID).employeeIds.add(control.employeeId);
  }
  return [...units.values()];
}
