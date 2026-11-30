import {hasRole, requireBranch, requireRecord} from '../access/auth.mjs';
import {requireThat} from '../errors.mjs';
import {payrollReadRecords, readPayrollOverview} from './payroll-overview.mjs';
import {readCurrentPayrollPreview} from './payroll-crm-preview.mjs';

// Authority is limited to this projection. It grants no generic module reads,
// native permissions or commands and is never persisted onto the actor/role.
function personalPolicy(actor, handle) {
  requireThat(!actor.superuser && hasRole(actor, 'master') && actor.employeeId &&
    actor.access?.ownEmployeeOnly === true && actor.access?.allEmployees !== true,
  'ROLE_FORBIDDEN', 'Нет доступа к личной зарплате', 403);
  requireThat(['employees', 'payroll_lines', 'payroll_periods'].includes(handle), 'ROLE_FORBIDDEN', 'Нет доступа к этому разделу', 403);
  return {ownEmployeeOnly: true, unrestrictedBranches: false};
}
const validDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  value.slice(0, 4) !== '0000' && Number.isFinite(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
const amount = value => typeof value === 'string' && /^-?\d+$/.test(value) ? value : null;
const fields = ['accruedMinor', 'adjustmentsMinor', 'paidMinor', 'remainingMinor', 'sourceMinor', 'differenceMinor'];
const personalIssueMessages = {
  MOTIVATION_ASSIGNMENT_REQUIRED:'Для части дней не подтверждено назначение схемы зарплаты.',
  PAYROLL_ASSIGNMENT_COVERAGE_INCOMPLETE:'Назначение схемы зарплаты подтверждено не полностью.',
  PAYROLL_VISIT_PAYMENT_UNCONFIRMED:'Оплата оказанного визита не подтверждена.',
  PAYROLL_IMPORTED_DELIVERY_UNCONFIRMED:'Для исторического визита не подтверждено оказание и его оплата.',
  PAYROLL_HISTORY_COVERAGE_UNCONFIRMED:'Исторические визиты и оплаты подтверждены не полностью.',
  PAYROLL_SOURCE_COVERAGE_PARTIAL:'Исторические визиты и последующие возвраты подтверждены не полностью.',
  PAYROLL_PAID_SOURCE_POSSIBLE_DUPLICATE:'Историческая услуга требует сверки с оказанием CRM.',
  PAYROLL_PAID_SOURCE_INVALID:'Историческая услуга не прошла проверку.',
  INVALID_QUANTITY:'Не подтверждено количество услуги.',
  INVALID_INTEGER:'Не подтверждена сумма или скидка услуги.',
  INVALID_PRICE:'Не подтверждена цена услуги.',
};
const personalIssues = values => (Array.isArray(values) ? values : []).filter(value=>Object.hasOwn(personalIssueMessages,value.code)).map(value=>({code:value.code,message:personalIssueMessages[value.code]}));

/** Read only the signed-in master's salary; query never accepts an employee ID. */
export async function readMyPayroll(tx, actor, query = {}) {
  personalPolicy(actor, 'employees');
  requireThat(query.networkId === actor.networkId && tx.networkId === actor.networkId, 'NETWORK_FORBIDDEN', 'Нет доступа к сети', 403);
  const allowed = ['networkId', 'branchId', 'dateFrom', 'dateTo', 'view'];
  requireThat(Object.keys(query).every(key => allowed.includes(key)), 'UNKNOWN_QUERY_PARAMETER', 'Неизвестный параметр запроса', 422);
  if (query.branchId) {
    requireThat(/^\d{1,20}$/.test(query.branchId), 'INVALID_ID', 'Неверный филиал', 422);
    requireBranch(actor, query.branchId);
  }
  const view = query.view ?? 'period';
  requireThat(['day', 'period'].includes(view), 'INVALID_DATE_RANGE', 'Неверный период расчёта', 422);
  const explicitDates = query.dateFrom !== undefined || query.dateTo !== undefined;
  requireThat(!explicitDates || validDate(query.dateFrom) && validDate(query.dateTo) && query.dateFrom <= query.dateTo &&
    (view !== 'day' || query.dateFrom === query.dateTo), 'INVALID_DATE_RANGE', 'Укажите действительный период', 422);
  requireThat(view !== 'day' || explicitDates, 'INVALID_DATE_RANGE', 'Укажите день', 422);
  const employee = await tx.get('employees', actor.employeeId);
  requireRecord(actor, employee);
  const personalActor = {...actor, access: {...actor.access, allBranches: false}};
  const ranges = new Map();
  for await (const snapshot of payrollReadRecords(tx, 'payroll_source_snapshots')) {
    if (!['source', 'verified'].includes(snapshot.status) || !actor.branches.includes(snapshot.branch_id) ||
      query.branchId && snapshot.branch_id !== query.branchId) continue;
    if (!snapshot.coverage_json?.employeeControls?.some(control => control.employeeId === actor.employeeId)) continue;
    if (validDate(snapshot.period_from) && validDate(snapshot.period_to) && snapshot.period_from <= snapshot.period_to)
      ranges.set(`${snapshot.period_from}/${snapshot.period_to}`, {dateFrom: snapshot.period_from, dateTo: snapshot.period_to});
  }
  // A date in the picker must belong to this employee's current, visible run.
  // Run metadata alone must never reveal another employee's payroll periods.
  const selectedBranches = query.branchId ? [query.branchId] : actor.branches;
  for await (const period of payrollReadRecords(tx, 'payroll_periods')) {
    if (!['calculated', 'closed'].includes(period.state) || !period.active_run_id ||
      !validDate(period.period_from) || !validDate(period.period_to) || period.period_from > period.period_to) continue;
    const run = await tx.get('payroll_runs', period.active_run_id);
    if (!run || run.network_id !== actor.networkId || run.period_id !== period.recordID || run.state !== 'succeeded') continue;
    const scope = run.policy_versions_json?.scope;
    if (!scope || (scope.completeNetwork !== true &&
      (!Array.isArray(scope.branchIds) || !selectedBranches.every(branch => scope.branchIds.includes(branch)) ||
        (Array.isArray(scope.employeeIds) && !scope.employeeIds.includes(actor.employeeId))))) continue;
    let ownVisibleLine = false;
    for await (const line of payrollReadRecords(tx, 'payroll_lines', {payroll_run_id: run.recordID, employee_id: actor.employeeId})) {
      if (!actor.branches.includes(line.branch_id) || query.branchId && line.branch_id !== query.branchId) continue;
      requireRecord(personalActor, line);
      ownVisibleLine = true;
      break;
    }
    if (!ownVisibleLine) continue;
    requireRecord(personalActor, period); requireRecord(personalActor, run);
    ranges.set(`${period.period_from}/${period.period_to}`, {dateFrom: period.period_from, dateTo: period.period_to});
  }
  const periods = [...ranges.values()].sort((a, b) => b.dateTo.localeCompare(a.dateTo) || b.dateFrom.localeCompare(a.dateFrom));
  const dateFrom = query.dateFrom ?? periods[0]?.dateFrom ?? null;
  const dateTo = query.dateTo ?? periods[0]?.dateTo ?? null;
  const overview = dateFrom ? await readPayrollOverview(tx, personalActor,
    {networkId: actor.networkId, branchId: query.branchId, employeeId: actor.employeeId, dateFrom, dateTo, view},
    {authorizeRead: personalPolicy, calculateSourceOverview: (tx, actor, query) => readCurrentPayrollPreview(tx, actor, query, {authorizeRead: personalPolicy})}) :
    {rows: [], totals: null, issues: [], coverage: {complete: false}, capturedAt: new Date().toISOString()};
  // Do not expose imported free text, settings hashes, rules, source IDs, or
  // branch-wide diagnostic details through the personal endpoint.
  const rows = overview.rows.filter(row => row.employeeId === actor.employeeId && actor.branches.includes(row.branchId)).map(row => ({
    employeeId: actor.employeeId, employeeName: String(employee.full_name ?? ''), branchId: row.branchId,
    state: row.state, ...Object.fromEntries(fields.map(field => [field, amount(row[field])])),
    ...(['crm','yclients_paid','mixed'].includes(row.calculationProvenance) ? {calculationProvenance:row.calculationProvenance} : {}),
    issues:personalIssues(row.issues),
    ...(validDate(row.segmentDateFrom) && validDate(row.segmentDateTo) && ['ledger','preview','yclients'].includes(row.segmentProvenance) ? {segmentDateFrom:row.segmentDateFrom,segmentDateTo:row.segmentDateTo,segmentProvenance:row.segmentProvenance} : {}),
    ...(validDate(row.calculationDateFrom) ? {calculationDateFrom: row.calculationDateFrom, calculationDateTo: row.calculationDateTo, partialPeriod: true} : {}),
  }));
  const totals = overview.totals && rows.length ? Object.fromEntries(fields.slice(0, 4).map(field => [field,
    rows.every(row => row[field] !== null) ? rows.reduce((sum, row) => sum + BigInt(row[field]), 0n).toString() : null])) : null;
  return {employeeName: String(employee.full_name ?? ''), dateFrom, dateTo, periods,
    overview: {rows, totals,
      issues: personalIssues(overview.issues), coverage: {complete: overview.coverage.complete, segmented: overview.coverage.segmented === true,
        calculationComplete: overview.coverage.calculationComplete, payoutReady: false,
        sourceCapturedAsOf: (overview.coverage.sourceCapturedAsOf ?? []).filter(value => typeof value === 'string' && Number.isFinite(Date.parse(value))).map(value => new Date(value).toISOString())}, capturedAt: overview.capturedAt}};
}
