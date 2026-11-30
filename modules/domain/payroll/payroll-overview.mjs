import {readPolicy, requireBranch, requireRecord} from '../access/auth.mjs';
import {allBranches} from '../access/access-policy.mjs';
import {DomainError, requireThat} from '../errors.mjs';
import {decodeValue, identifier} from '../store.mjs';
import {payrollAdjustmentDay} from './payroll-adjustment-date.mjs';

const batchSize = 256;
const id = value => {
  requireThat(typeof value === 'string' && /^\d{1,20}$/.test(value) && BigInt(value) > 0n && BigInt(value) <= 9223372036854775807n, 'INVALID_ID', 'Неверный идентификатор', 422);
  return BigInt(value).toString();
};
const amount = value => {
  requireThat(typeof value === 'string' && /^-?\d+$/.test(value), 'INVALID_PAYROLL_MONEY', 'Некорректная сумма зарплаты', 409);
  return BigInt(value);
};
const date = value => {
  requireThat(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number(value.slice(0, 4)) > 0, 'INVALID_DATE_RANGE', 'Укажите календарную дату YYYY-MM-DD', 422);
  const parsed = new Date(`${value}T00:00:00Z`);
  requireThat(Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value, 'INVALID_DATE_RANGE', 'Некорректная календарная дата', 422);
  return value;
};
function decodeRow(module, raw) {
  return {recordID: String(raw.id), module: module.definition.handle,
    ...Object.fromEntries(module.definition.fields.map(field => [field.name, decodeValue(field, raw.values?.[field.name])]))};
}
/** Internal joins remain network scoped; only the final salary projection is public. */
export async function* payrollReadRecords(tx, handle, where = {}) {
  const module = tx.module(handle);
  let cursor = '0';
  for (;;) {
    const args = [String(module.moduleID), String(tx.registry.namespaceID), tx.networkId, cursor];
    const clauses = ['rel_module=$1', 'rel_namespace=$2', 'deleted_at IS NULL', '"values"->\'network_id\'->>0=$3', 'id>$4::bigint'];
    for (const [field, value] of Object.entries(where)) {
      requireThat(module.definition.fields.some(item => item.name === field), 'UNKNOWN_FIELD', 'Поле источника зарплаты не определено', 500);
      args.push(value); clauses.push(`"values"->'${field}'->>0=$${args.length}`);
    }
    args.push(batchSize);
    const page = (await tx.query(`SELECT * FROM ${identifier(module.table)} WHERE ${clauses.join(' AND ')} ORDER BY id ASC LIMIT $${args.length}`, args)).rows;
    for (const raw of page) {
      requireThat(/^\d+$/.test(String(raw.id)) && BigInt(raw.id) > BigInt(cursor), 'INVALID_PAYROLL_PAGE', 'Нарушен порядок чтения зарплаты', 409);
      cursor = String(raw.id);
      const row = decodeRow(module, raw);
      requireThat(row.network_id === tx.networkId, 'NETWORK_FORBIDDEN', 'Источник принадлежит другой сети', 403);
      yield row;
    }
    if (page.length < batchSize) return;
  }
}
const records = payrollReadRecords;
const permittedBranch = (actor, branchId) => allBranches(actor) || actor.branches.includes(branchId);
const issue = (code, message) => ({code, message});
function serialized(row) {
  return {employeeId: row.employeeId, employeeName: row.employeeName, branchId: row.branchId,
    ...(row.periodId ? {periodId: row.periodId, runId: row.runId, state: row.state} : {}),
    accruedMinor: row.accrued.toString(), adjustmentsMinor: row.adjustments.toString(), paidMinor: row.paid.toString(),
    remainingMinor: (row.accrued + row.adjustments - row.paid).toString(), payoutReady:row.payoutReady===true};
}

/** Read-only native accrual/payment ledger. Source calculations are an explicit adapter. */
export async function readPayrollOverview(tx, actor, query = {}, {calculateSourceOverview, authorizeRead = readPolicy, segmentMode = false} = {}) {
  const networkId = id(query.networkId ?? actor.networkId);
  requireThat(networkId === actor.networkId && networkId === tx.networkId, 'NETWORK_FORBIDDEN', 'Нет доступа к сети', 403);
  const employeePolicy = authorizeRead(actor, 'employees');
  authorizeRead(actor, 'payroll_lines'); authorizeRead(actor, 'payroll_periods');
  const dateFrom = date(query.dateFrom), dateTo = date(query.dateTo);
  requireThat(dateFrom <= dateTo && ['day', 'period', 'settlements'].includes(query.view) && (query.view !== 'day' || dateFrom === dateTo), 'INVALID_DATE_RANGE', 'Неверный период расчёта', 422);
  const branchId = query.branchId ? id(query.branchId) : null;
  if (branchId) requireBranch(actor, branchId);
  let employeeId = query.employeeId ? id(query.employeeId) : null;
  if (employeePolicy.ownEmployeeOnly) {
    requireThat(actor.employeeId && (!employeeId || employeeId === actor.employeeId), 'EMPLOYEE_FORBIDDEN', 'Нет доступа к зарплате другого сотрудника', 403);
    employeeId = actor.employeeId;
  }
  if (employeeId) requireRecord(actor, await tx.get('employees', employeeId));
  const scopedQuery = {networkId, branchId, employeeId, dateFrom, dateTo, view: query.view};
  // Separate proven ledger periods from gaps before asking the source adapter.
  // Every intersecting period reserves its dates, even if its run is invalid.
  if (!segmentMode && query.view === 'settlements' && calculateSourceOverview) {
    const ranges = [];
    for await (const period of records(tx, 'payroll_periods')) {
      const from = date(period.period_from), to = date(period.period_to);
      requireThat(from <= to, 'INVALID_DATE_RANGE', 'Неверный период расчёта', 409);
      if (to < dateFrom || from > dateTo) continue;
      requireRecord(actor, period);
      ranges.push({from: from < dateFrom ? dateFrom : from, to: to > dateTo ? dateTo : to});
    }
    ranges.sort((a,b) => a.from.localeCompare(b.from));
    const segments = []; let cursor = dateFrom, overlaps = false;
    const next = value => new Date(Date.parse(`${value}T00:00:00Z`) + 86400000).toISOString().slice(0,10);
    const previous = value => new Date(Date.parse(`${value}T00:00:00Z`) - 86400000).toISOString().slice(0,10);
    for (const range of ranges) {
      if (range.from < cursor) { overlaps = true; break; }
      if (range.from > cursor) segments.push({from:cursor,to:previous(range.from),ledger:false});
      segments.push({...range,ledger:true}); cursor = next(range.to);
    }
    if (ranges.length && cursor <= dateTo) segments.push({from:cursor,to:dateTo,ledger:false});
    if (!overlaps && segments.length > 1 && segments.some(segment => !segment.ledger)) {
      const rows = [], issues = [];
      for (const segment of segments) {
        const result = await readPayrollOverview(tx,actor,{...scopedQuery,dateFrom:segment.from,dateTo:segment.to},
          {authorizeRead,segmentMode:true,calculateSourceOverview:segment.ledger ? undefined : calculateSourceOverview});
        issues.push(...result.issues);
        for (const row of result.rows) rows.push({...row,segmentDateFrom:row.calculationDateFrom ?? segment.from,segmentDateTo:row.calculationDateTo ?? segment.to,
          segmentProvenance:segment.ledger ? 'ledger' : result.coverage.ruleState === 'source_current' ? 'yclients' : 'preview',payoutReady:false});
      }
      return {rows,totals:null,issues,coverage:{complete:false,segmented:true,calculationReady:false,closingReady:false,payoutReady:false},capturedAt:new Date().toISOString()};
    }
  }
  const resultRows = new Map(), issues = [], periods = [], names = new Map(), payoutBranches = new Map();
  let hasIntersectingPeriod = false;
  for await (const period of records(tx, 'payroll_periods')) {
    const from = date(period.period_from), to = date(period.period_to);
    if (to < dateFrom || from > dateTo) continue;
    hasIntersectingPeriod = true;
    requireRecord(actor, period);
    if (!period.active_run_id) { issues.push(issue('PAYROLL_RUN_MISSING', 'За выбранный период нет завершённого расчёта.')); continue; }
    const run = await tx.get('payroll_runs', period.active_run_id); requireRecord(actor, run);
    requireThat(run.period_id === period.recordID, 'PAYROLL_RUN_PERIOD_MISMATCH', 'Расчёт связан с другим периодом', 409);
    if (run.state !== 'succeeded') { issues.push(issue('PAYROLL_RUN_NOT_READY', 'Расчёт за выбранный период не завершён.')); continue; }
    const scope = run.policy_versions_json?.scope;
    const partialPeriod = from < dateFrom || to > dateTo;
    if (partialPeriod && scope?.dailyLines !== true) { issues.push(issue('PARTIAL_PAYROLL_PERIOD', 'Сохранённый расчёт охватывает более широкий период; начисления по дням не подтверждены.')); continue; }
    const selectedBranches = branchId ? [branchId] : allBranches(actor) ? null : actor.branches;
    const scopedEmployees = scope?.employeeIds;
    if (!scope || (scope.completeNetwork !== true && (!Array.isArray(scope.branchIds) || !selectedBranches || !selectedBranches.every(value => scope.branchIds.includes(value)) ||
      (Array.isArray(scopedEmployees) && (!employeeId || !scopedEmployees.includes(employeeId)))))) {
      issues.push(issue('PAYROLL_RUN_SCOPE_INCOMPLETE', 'Состав сохранённого расчёта не покрывает выбранных сотрудников и филиалы.')); continue;
    }
    periods.push({period, run, partialPeriod});
    let runTotal = 0n, count = 0;
    for await (const line of records(tx, 'payroll_lines', {payroll_run_id: run.recordID})) {
      runTotal += amount(line.amount_minor); count++;
      const payoutKey=JSON.stringify([period.recordID,line.employee_id]);
      const lineBranches=payoutBranches.get(payoutKey)??new Set();lineBranches.add(line.branch_id);payoutBranches.set(payoutKey,lineBranches);
      if (scope.dailyLines === true) {
        const snapshot = line.parameters_snapshot_json;
        const day = date(snapshot?.workDate);
        requireThat(snapshot.calculationMode === 'yclients_v1' && day >= from && day <= to,
          'PAYROLL_DAILY_LINE_INVALID', 'Дневная строка не соответствует сохранённому периоду', 409);
        if (!snapshot.noFact && (day < dateFrom || day > dateTo)) continue;
      }
      if ((employeeId && line.employee_id !== employeeId) || !permittedBranch(actor, line.branch_id) || (branchId && line.branch_id !== branchId)) continue;
      requireRecord(actor, line);
      const key = JSON.stringify([period.recordID, line.employee_id, line.branch_id]);
      let row = resultRows.get(key);
      if (!row) {
        if (!names.has(line.employee_id)) { const employee = await tx.get('employees', line.employee_id); requireRecord(actor, employee); names.set(line.employee_id, employee.full_name ?? ''); }
        row = {employeeId: line.employee_id, employeeName: names.get(line.employee_id), branchId: line.branch_id,
          periodId: period.recordID, runId: run.recordID, state: period.state, accrued: 0n, adjustments: 0n, paid: 0n};
        resultRows.set(key, row);
      }
      if (line.adjusts_line_id) row.adjustments += amount(line.amount_minor); else row.accrued += amount(line.amount_minor);
    }
    requireThat(count > 0 && runTotal === amount(run.total_minor), 'PAYROLL_LINES_MISMATCH', 'Строки начислений не совпадают с итогом расчёта', 409);
    for(const row of resultRows.values())if(row.periodId===period.recordID){const branches=payoutBranches.get(JSON.stringify([period.recordID,row.employeeId]));row.payoutReady=period.state==='closed'&&!partialPeriod&&branches?.size===1&&branches.has(row.branchId);}
    if (partialPeriod) continue; // Payments belong to the full period, not an inferred daily allocation.
    for await (const expense of records(tx, 'expenses', {payroll_run_id: run.recordID, state: 'posted'})) {
      if (employeeId && expense.employee_id !== employeeId) continue;
      const visibleEmployeeRows = [...resultRows.values()].filter(row => row.periodId === period.recordID && row.employeeId === expense.employee_id);
      if (!permittedBranch(actor, expense.branch_id)) {
        if (visibleEmployeeRows.length) issues.push(issue('PAYROLL_PAYOUT_SCOPE_INCOMPLETE', 'Не удалось подтвердить все выплаты выбранного сотрудника в доступной области.'));
        continue;
      }
      requireRecord(actor, expense);
      requireThat(expense.payroll_period_id === period.recordID, 'PAYROLL_PAYOUT_PERIOD_MISMATCH', 'Выплата связана с другим периодом', 409);
      const movements = [];
      for await (const movement of records(tx, 'money_movements', {expense_id: expense.recordID, state: 'posted'})) movements.push(movement);
      requireThat(movements.length === 1 && movements[0].kind === 'expense' && amount(movements[0].amount_minor) === amount(expense.amount_minor) && amount(expense.amount_minor) > 0n,
        'PAYROLL_PAYOUT_RECONCILIATION_REQUIRED', 'Расход зарплаты не совпадает с проведённым движением денег', 409);
      requireRecord(actor, movements[0]);
      requireThat(movements[0].cash_branch_id === expense.branch_id, 'PAYROLL_PAYOUT_RECONCILIATION_REQUIRED', 'Филиал движения денег не совпадает с расходом', 409);
      requireThat(period.state === 'closed', 'PAYROLL_PAYOUT_PERIOD_NOT_CLOSED', 'Выплата относится к незакрытому периоду', 409);
      requireThat((!expense.operation_id && !movements[0].operation_id) || expense.operation_id === movements[0].operation_id,
        'PAYROLL_PAYOUT_RECONCILIATION_REQUIRED', 'Расход и движение денег относятся к разным операциям', 409);
      const employeeRows = [...resultRows.values()].filter(row => row.periodId === period.recordID && row.employeeId === expense.employee_id);
      if (!employeeRows.length) { if (!branchId || branchId === expense.branch_id) issues.push(issue('PAYROLL_PAYOUT_ACCRUAL_MISSING', 'Не найдены подтверждённые начисления для выплаты.')); continue; }
      // The expense branch identifies the paying cash account, not an accrual allocation.
      const employeeBranches = new Set();
      for await (const line of records(tx, 'payroll_lines', {payroll_run_id: run.recordID, employee_id: expense.employee_id})) employeeBranches.add(line.branch_id);
      if (employeeBranches.size !== 1 || !employeeBranches.has(expense.branch_id)) {
        issues.push(issue('PAYROLL_PAYOUT_BRANCH_ALLOCATION_REQUIRED', 'Не подтверждено распределение выплаты по филиалам начисления.')); continue;
      }
      employeeRows[0].paid += amount(expense.amount_minor);
    }
  }
  if (periods.length) {
    const ordered = [...periods].sort((a, b) => a.period.period_from.localeCompare(b.period.period_from));
    let expected = dateFrom;
    for (const {period} of ordered) {
      const start = period.period_from < dateFrom ? dateFrom : period.period_from;
      const end = period.period_to > dateTo ? dateTo : period.period_to;
      if (start < expected) { issues.push(issue('PAYROLL_PERIOD_OVERLAP', 'Сохранённые периоды расчёта пересекаются.')); break; }
      if (start > expected) { issues.push(issue('PAYROLL_PERIOD_COVERAGE_INCOMPLETE', 'Для части выбранных дат нет подтверждённого расчёта.')); break; }
      expected = new Date(Date.parse(`${end}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
    }
    if (expected <= dateTo && !issues.some(value => ['PAYROLL_PERIOD_OVERLAP', 'PAYROLL_PERIOD_COVERAGE_INCOMPLETE'].includes(value.code))) issues.push(issue('PAYROLL_PERIOD_COVERAGE_INCOMPLETE', 'Для части выбранных дат нет подтверждённого расчёта.'));
  }
  let adjustmentsAvailable = true;
  const adjustmentTimezones = new Map();
  try { tx.module('payroll_adjustments'); } catch (error) { if (!(error instanceof DomainError) || error.code !== 'UNKNOWN_MODULE') throw error; adjustmentsAvailable = false; }
  if (!adjustmentsAvailable) issues.push(issue('PAYROLL_ADJUSTMENTS_NOT_CONFIGURED', 'Справочник подтверждённых корректировок не настроен.'));
  else for await (const adjustment of records(tx, 'payroll_adjustments', {state: 'confirmed'})) {
    if ((employeeId && adjustment.employee_id !== employeeId) || !permittedBranch(actor, adjustment.branch_id) || (branchId && adjustment.branch_id !== branchId)) continue;
    requireRecord(actor, adjustment);
    if (!adjustmentTimezones.has(adjustment.branch_id)) {
      const branch = await tx.get('branches', adjustment.branch_id);
      requireRecord(actor, branch);
      adjustmentTimezones.set(adjustment.branch_id, branch.timezone);
    }
    const day = payrollAdjustmentDay(adjustment.occurred_at, adjustmentTimezones.get(adjustment.branch_id));
    if (day < dateFrom || day > dateTo) continue;
    const matching = [...resultRows.values()].filter(row => row.employeeId === adjustment.employee_id && row.branchId === adjustment.branch_id && periods.some(entry => entry.period.recordID === row.periodId && entry.period.period_from <= day && entry.period.period_to >= day));
    if (matching.length !== 1) { issues.push(issue('PAYROLL_ADJUSTMENT_PERIOD_REQUIRED', 'Корректировка не сопоставлена с единственным расчётом периода.')); continue; }
    const row = matching[0], value = amount(adjustment.amount_minor);
    row.payoutReady=false;
    requireThat(['bonus', 'penalty', 'opening_balance', 'source_payment'].includes(adjustment.kind), 'INVALID_PAYROLL_ADJUSTMENT_KIND', 'Неизвестный вид корректировки', 409);
    if (adjustment.kind === 'bonus') { requireThat(value >= 0n, 'INVALID_PAYROLL_MONEY', 'Премия не может быть отрицательной', 409); row.adjustments += value; }
    if (adjustment.kind === 'penalty') row.adjustments -= value < 0n ? -value : value;
    if (['opening_balance', 'source_payment'].includes(adjustment.kind)) {
      requireThat(/^[a-f0-9]{64}$/.test(adjustment.source_hash ?? ''), 'PAYROLL_SOURCE_PROOF_REQUIRED', 'Не подтверждён источник остатка или выплаты', 409);
      if (adjustment.kind === 'opening_balance') row.adjustments += value;
      else { requireThat(value >= 0n, 'INVALID_PAYROLL_MONEY', 'Исходная выплата не может быть отрицательной', 409); row.paid += value; }
    }
  }
  if (periods.length === 0) {
    if (calculateSourceOverview && !hasIntersectingPeriod) {
      const source = await calculateSourceOverview(tx, actor, scopedQuery);
      return issues.length ? {...source, totals:source.totals ? {accruedMinor:source.totals.accruedMinor,adjustmentsMinor:null,paidMinor:null,remainingMinor:null} : null, issues:[...issues,...source.issues], coverage:{...source.coverage,complete:false,calculationReady:false,closingReady:false,payoutReady:false}} : source;
    }
    if (!hasIntersectingPeriod) issues.push(issue('SOURCE_PREVIEW_NOT_CONFIGURED', 'Полный проверенный источник для расчёта за выбранные даты не подключён.'));
  }
  const complete = periods.length > 0 && issues.length === 0;
  // An unresolved source cannot be represented as a confirmed zero or payable balance.
  if (!complete) return {rows: [], totals: null, issues, coverage: {complete: false}, capturedAt: new Date().toISOString()};
  const rows = [...resultRows.values()].map(serialized).sort((a, b) => a.employeeName.localeCompare(b.employeeName, 'ru') || a.branchId.localeCompare(b.branchId) || a.periodId.localeCompare(b.periodId));
  const totals = {accruedMinor: '0', adjustmentsMinor: '0', paidMinor: '0', remainingMinor: '0'};
  for (const row of rows) for (const field of Object.keys(totals)) totals[field] = (BigInt(totals[field]) + BigInt(row[field])).toString();
  const partial = periods.some(value => value.partialPeriod);
  if (partial) { for (const row of rows) { row.paidMinor = null; row.remainingMinor = null; } totals.paidMinor = null; totals.remainingMinor = null; }
  return {rows, totals, issues, coverage: {complete, calculationComplete: true, calculationReady: !partial && periods.length === 1 && ['open','calculated'].includes(periods[0].period.state),
    closingReady: !partial && periods.length === 1 && periods[0].period.state === 'calculated', payoutReady: rows.some(row=>row.payoutReady===true)}, capturedAt: new Date().toISOString()};
}
