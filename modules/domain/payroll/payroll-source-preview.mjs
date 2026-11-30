import {importedPayrollAssignment} from './payroll-assignment-source.mjs';
import {payrollEmployeeScope, validatePayrollEmployeeBaseline, resolvePayrollEmployeeSources, selectPayrollSourceBaseline, isPayrollSourceTotalsSnapshot} from './payroll-source-scope.mjs';
import {readPolicy, requireBranch, requireRecord} from '../access/auth.mjs';
import {allBranches} from '../access/access-policy.mjs';
import {DomainError, requireThat} from '../errors.mjs';
import {digest} from '../store.mjs';
import {payrollReadRecords} from './payroll-overview.mjs';
import {calculateYclientsPayroll, validateYclientsPayrollRule} from './payroll-yclients-calculator.mjs';
import {validatePayrollSourceGaps, payrollSourceGapIssues} from './payroll-source-gaps.mjs';
import {validatePayrollDailyControls, payrollDailySourceAmount} from './payroll-source-daily.mjs';

const HASH = /^[a-f0-9]{64}$/;
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && value.length > 0 && value.trim() === value;
const validId = value => text(value) && /^\d{1,20}$/.test(value) && BigInt(value) > 0n && BigInt(value) <= 9223372036854775807n;
function calendarDate(value) {
  requireThat(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number(value.slice(0, 4)) > 0 && Number.isFinite(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value,
    'INVALID_DATE_RANGE', 'Укажите действительную календарную дату', 422);
  return value;
}
function minor(value, signed = false) {
  requireThat(typeof value === 'string' && (signed ? /^-?\d+$/ : /^\d+$/).test(value), 'INVALID_SOURCE_CONTROL_MONEY', 'Исходная сумма должна быть строкой целых копеек', 422);
  return BigInt(value);
}
const pick = (row, fields) => Object.fromEntries(fields.map(field => [field, row[field] ?? null]));
const sorted = rows => [...rows].sort((a, b) => String(a.recordID).localeCompare(String(b.recordID)));

/** Freeze semantic graph inputs, rather than trusting claimed content hashes. */
export function payrollPreviewSettingsHash({assignments, schemes, links, rules}) {
  return digest({
    format: 'payroll-preview-settings.v1',
    assignments: sorted(assignments).map(row => pick(row, ['recordID', 'network_id', 'branch_id', 'employee_id', 'scheme_id', 'valid_from', 'valid_to', 'individual_parameters_json', 'source_tenant', 'source_employee_id', 'source_assignment_key'])),
    schemes: sorted(schemes).map(row => pick(row, ['recordID', 'network_id', 'source_tenant', 'source_scheme_id', 'source_scheme_json', 'source_hash', 'content_hash', 'version', 'publication_state', 'effective_from', 'effective_to', 'calculation_mode'])),
    links: sorted(links).map(row => pick(row, ['recordID', 'network_id', 'scheme_id', 'rule_id', 'criterion_id', 'sort_order', 'branch_id'])),
    rules: sorted(rules).map(row => pick(row, ['recordID', 'network_id', 'branch_id', 'source_tenant', 'source_rule_id', 'rule_json', 'source_hash', 'content_hash', 'version', 'publication_state', 'effective_from', 'effective_to'])),
  });
}
const factInput = sourceJson => Object.fromEntries(Object.entries(sourceJson).filter(([key]) => key !== 'evidence'));
export const payrollPreviewFactHash = sourceJson => digest(factInput(sourceJson));
/** IDs assigned during import and unused expected amounts are not calculation inputs. */
export function payrollPreviewFactsHash(facts) {
  return digest({format: 'payroll-preview-facts.v1', facts: [...facts].sort((a, b) => String(a.source_key).localeCompare(String(b.source_key))).map(row => pick(row,
    ['network_id', 'branch_id', 'employee_id', 'source_employee_id', 'work_date', 'fact_kind', 'source_key', 'source_json', 'amount_minor', 'quantity']))});
}
const collect = async (tx, handle, where = {}) => {
  const result = [];
  for await (const row of payrollReadRecords(tx, handle, where)) result.push(row);
  return result;
};
const nextDay = value => new Date(Date.parse(`${value}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
const previousDay = value => new Date(Date.parse(`${value}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
const report = (rows, totals, issues, complete, state = {}) => ({rows, totals, issues, coverage: {complete, calculationComplete: false, payoutReady: false, ruleState: 'source_current', ...state}, capturedAt: new Date().toISOString()});

async function snapshotGraph(tx, actor, snapshot, controls, query) {
  const employeeIds = new Set(controls.map(control => control.employeeId));
  const assignments = (await collect(tx, 'employee_motivation', {branch_id: snapshot.branch_id})).map(importedPayrollAssignment).filter(Boolean).filter(row => employeeIds.has(row.employee_id) && row.valid_from <= query.dateTo && (!row.valid_to || row.valid_to >= query.dateFrom));
  for (const row of assignments) {
    requireRecord(actor, row);
    requireThat(row.source_tenant === snapshot.source_tenant && text(row.source_assignment_key), 'SOURCE_ASSIGNMENT_IDENTITY_MISMATCH', 'Назначение не связано с точным исходным филиалом', 409);
    calendarDate(row.valid_from); if (row.valid_to) calendarDate(row.valid_to);
    requireThat(!row.valid_to || row.valid_from <= row.valid_to, 'SOURCE_ASSIGNMENT_DATE_INVALID', 'Даты исходного назначения нарушены', 409);
    requireThat(!row.individual_parameters_json || object(row.individual_parameters_json) && Object.keys(row.individual_parameters_json).length === 0,
      'SOURCE_INDIVIDUAL_PARAMETERS_UNSUPPORTED', 'Индивидуальные параметры требуют подтверждённого расчёта', 409);
  }
  const schemes = [], links = [], rules = [], uniqueRules = new Set();
  for (const schemeId of [...new Set(assignments.map(row => row.scheme_id))]) {
    const scheme = await tx.get('motivation_schemes', schemeId); requireRecord(actor, scheme);
    const source = scheme.source_scheme_json;
    requireThat(scheme.publication_state === 'published' && scheme.calculation_mode === 'yclients_v1' && scheme.source_tenant === snapshot.source_tenant && text(scheme.source_scheme_id) && object(source) && source.sourceTenant === scheme.source_tenant && source.sourceSchemeId === scheme.source_scheme_id,
      'SOURCE_SCHEME_NOT_ELIGIBLE', 'Нужна опубликованная схема того же исходного филиала', 409);
    requireThat(HASH.test(scheme.source_hash ?? '') && HASH.test(scheme.content_hash ?? '') && text(scheme.version), 'SOURCE_SCHEME_PROOF_REQUIRED', 'Не сохранена версия исходной схемы', 409);
    requireThat(Array.isArray(source.conditionalRules) && source.conditionalRules.length === 0, 'SOURCE_CONDITIONAL_RULES_UNSUPPORTED', 'Условная схема требует отдельного подтверждённого расчёта', 409);
    requireThat(typeof source.capturedAt === 'string' && Number.isFinite(Date.parse(source.capturedAt)) && source.capturedAt === scheme.effective_from && Date.parse(source.capturedAt) <= Date.parse(snapshot.captured_at),
      'SOURCE_SETTINGS_CAPTURE_MISMATCH', 'Версия настроек не соответствует моменту исходного среза', 409);
    const schemeLinks = await collect(tx, 'payroll_scheme_rules', {scheme_id: scheme.recordID});
    requireThat(schemeLinks.length === 1 && schemeLinks[0].sort_order === '0' && !schemeLinks[0].criterion_id && schemeLinks[0].branch_id === snapshot.branch_id,
      'SOURCE_SCHEME_GRAPH_NOT_SUPPORTED', 'Требуется единственное стандартное правило схемы без условного критерия', 409);
    const link = schemeLinks[0]; requireRecord(actor, link);
    const rule = await tx.get('payroll_rules', link.rule_id); requireRecord(actor, rule);
    requireThat(rule.branch_id === snapshot.branch_id && rule.source_tenant === snapshot.source_tenant && rule.publication_state === 'published' && rule.source_rule_id === source.standardRuleId && rule.rule_json?.sourceTenant === snapshot.source_tenant && rule.rule_json?.sourceRuleId === rule.source_rule_id,
      'SOURCE_RULE_IDENTITY_MISMATCH', 'Стандартное правило не совпадает с исходной схемой', 409);
    requireThat(HASH.test(rule.source_hash ?? '') && HASH.test(rule.content_hash ?? '') && text(rule.version), 'SOURCE_RULE_PROOF_REQUIRED', 'Не сохранена версия исходного правила', 409);
    requireThat(rule.effective_from === source.capturedAt, 'SOURCE_RULE_CAPTURE_MISMATCH', 'Правило и схема получены из разных версий настроек', 409);
    requireThat(snapshot.coverage_json.bookingExtrasVerified === true || rule.rule_json?.metadata?.bookingExtrasVerified === true,
      'MISSING_RULE_INPUT', 'Не подтверждено исходное вознаграждение за создание записи', 409);
    validateYclientsPayrollRule(rule.rule_json);
    schemes.push(scheme); links.push(link);
    if (!uniqueRules.has(rule.recordID)) { rules.push(rule); uniqueRules.add(rule.recordID); }
  }
  const graph = {assignments, schemes, links, rules};
  requireThat(HASH.test(snapshot.coverage_json.settingsHash ?? '') && payrollPreviewSettingsHash(graph) === snapshot.coverage_json.settingsHash,
    'SOURCE_SETTINGS_CHANGED', 'Настройки или исходные назначения изменились после проверки снимка', 409);
  return graph;
}

function employeeSegments(graph, control, query) {
  const assignments = graph.assignments.filter(row => row.employee_id === control.employeeId);
  requireThat(assignments.every(row => row.source_employee_id === control.sourceEmployeeId), 'SOURCE_EMPLOYEE_MAPPING_MISMATCH', 'Назначение и контроль относятся к разным исходным сотрудникам', 409);
  const segments = assignments.map(assignment => ({assignment,
    from: assignment.valid_from < query.dateFrom ? query.dateFrom : assignment.valid_from,
    to: !assignment.valid_to || assignment.valid_to > query.dateTo ? query.dateTo : assignment.valid_to,
  })).sort((a, b) => a.from.localeCompare(b.from));
  let expected = query.dateFrom;
  for (const segment of segments) {
    requireThat(segment.from === expected, segment.from < expected ? 'SOURCE_ASSIGNMENT_OVERLAP' : 'SOURCE_ASSIGNMENT_GAP',
      segment.from < expected ? 'У сотрудника пересекаются исходные назначения' : 'Для части дат не найдено точное исходное назначение', 409);
    expected = nextDay(segment.to);
  }
  requireThat(segments.length > 0 && expected > query.dateTo, 'SOURCE_ASSIGNMENT_GAP', 'Для части дат не найдено точное исходное назначение', 409);
  return segments;
}

/** Pure read preview: source expected controls are compared only after calculation. */
export async function readYclientsPayrollPreview(tx, actor, query = {}, {authorizeRead = readPolicy} = {}) {
  const employeePolicy = authorizeRead(actor, 'employees'); authorizeRead(actor, 'payroll_lines'); authorizeRead(actor, 'payroll_periods');
  requireThat(query.networkId === actor.networkId && query.networkId === tx.networkId, 'NETWORK_FORBIDDEN', 'Нет доступа к сети', 403);
  const dateFrom = calendarDate(query.dateFrom), dateTo = calendarDate(query.dateTo);
  requireThat(dateFrom <= dateTo && ['day', 'period', 'settlements'].includes(query.view) && (query.view !== 'day' || dateFrom === dateTo), 'INVALID_DATE_RANGE', 'Неверный период расчёта', 422);
  const ownId = employeePolicy.ownEmployeeOnly ? actor.employeeId : null;
  requireThat(!employeePolicy.ownEmployeeOnly || validId(ownId) && (!query.employeeId || query.employeeId === ownId), 'EMPLOYEE_FORBIDDEN', 'Нет доступа к другому сотруднику', 403);
  const employeeId = ownId ?? query.employeeId;
  requireThat(!employeeId || validId(employeeId), 'INVALID_ID', 'Неверный сотрудник', 422);
  const branchId = query.branchId;
  requireThat(!branchId || validId(branchId), 'INVALID_ID', 'Неверный филиал', 422);
  if (branchId) requireBranch(actor, branchId);
  if (employeeId) requireRecord(actor, await tx.get('employees', employeeId));
  const rows = [], issues = [], settingsStates = [];
  let calculationComplete = true, comparisonComplete = true;
  const problem = error => {
    if (!(error instanceof DomainError) || error.status === 403) throw error;
    return {code: error.code, message: error.message};
  };
  const sourceAmount = control => control.totalMinor === null && control.comparisonUnavailableReason === 'historical_employee_excluded'
    ? null : minor(control.totalMinor);
  const selectedBranches = branchId ? [branchId] : allBranches(actor)
    ? (await collect(tx, 'branches')).filter(row => row.active !== false).map(row => row.recordID)
    : actor.branches;
  requireThat(selectedBranches.length > 0, 'SOURCE_BRANCH_SCOPE_EMPTY', 'Нет доступных филиалов для проверки зарплаты', 409);
  const snapshots = (await collect(tx, 'payroll_source_snapshots')).filter(row => !['epilaniya.yclients-paid-service-facts.v1','epilaniya.yclients-prepaid-package-service-facts.v1','epilaniya.yclients-paid-multi-service-facts.v1','epilaniya.yclients-api-paid-service-facts.v1'].includes(row.source_format) && ['source','verified'].includes(row.status) && selectedBranches.includes(row.branch_id));
  const hasScopes = snapshots.some(row=>payrollEmployeeScope(row.coverage_json));
  // Inspect every scoped snapshot in the selected branch before selecting dates.
  // A narrow request cannot hide employee contamination or a changed baseline.
  if (hasScopes) for (const snapshot of snapshots) {
    const scope = payrollEmployeeScope(snapshot.coverage_json);
    if (!scope) continue;
    requireRecord(actor,snapshot);
    const facts = await collect(tx,'payroll_source_facts',{snapshot_id:snapshot.recordID});
    payrollEmployeeScope(snapshot.coverage_json,facts);
    for (const fact of facts) requireRecord(actor,fact);
    const baseline = await tx.get('payroll_source_snapshots',scope.baseSnapshotId);
    requireRecord(actor,baseline);
    const baselineFacts = await collect(tx,'payroll_source_facts',{snapshot_id:baseline.recordID});
    for (const fact of baselineFacts) requireRecord(actor,fact);
    validatePayrollEmployeeBaseline(scope,baseline,baselineFacts,snapshot);
  }
  const requestedFrom = dateFrom, requestedTo = dateTo;
  for (const selectedBranch of selectedBranches) {
    const relevantScopes = snapshots.some(snapshot => {
      const scope = payrollEmployeeScope(snapshot.coverage_json);
      return scope && snapshot.branch_id === selectedBranch && snapshot.period_from <= requestedTo &&
        snapshot.period_to >= requestedFrom && (!employeeId || scope.employeeId === employeeId);
    });
    let units;
    try {
      if (relevantScopes) units = resolvePayrollEmployeeSources(snapshots,selectedBranch,employeeId,requestedFrom,requestedTo);
      else {
        units = [{snapshot:selectPayrollSourceBaseline(snapshots,selectedBranch,requestedFrom,requestedTo),employeeIds:null,partial:false}];
      }
    } catch (error) {
      if (!(error instanceof DomainError) || error.status === 403) throw error;
      // A set of disjoint daily controls can prove individual slices, but never
      // promotes source observations into accruals. Other snapshot types retain
      // the existing ambiguity and employee-scope rules.
      const candidates = snapshots.filter(snapshot => snapshot.branch_id === selectedBranch && !payrollEmployeeScope(snapshot.coverage_json) &&
        snapshot.period_from <= requestedTo && snapshot.period_to >= requestedFrom);
      let dailyCandidates = false;
      try {
        dailyCandidates = candidates.length > 0 && candidates.every(snapshot => isPayrollSourceTotalsSnapshot(snapshot) &&
          (validatePayrollDailyControls(snapshot.coverage_json,snapshot.period_from,snapshot.period_to) ||
            snapshot.period_from >= requestedFrom && snapshot.period_to <= requestedTo));
      } catch (invalid) {
        issues.push(problem(invalid)); calculationComplete = false; comparisonComplete = false; continue;
      }
      if (error.code !== 'SOURCE_SNAPSHOT_MISSING' || !dailyCandidates) {
        issues.push(problem(error)); calculationComplete = false; comparisonComplete = false; continue;
      }
      candidates.sort((a,b) => a.period_from.localeCompare(b.period_from));
      if (candidates.some((snapshot,index) => index && snapshot.period_from <= candidates[index-1].period_to)) {
        issues.push({code:'SOURCE_SNAPSHOT_AMBIGUOUS',message:'Исходные дневные срезы пересекаются.'});
        calculationComplete = false; comparisonComplete = false; continue;
      }
      const slices = candidates.map(snapshot => ({snapshot,
        from: snapshot.period_from > requestedFrom ? snapshot.period_from : requestedFrom,
        to: snapshot.period_to < requestedTo ? snapshot.period_to : requestedTo}));
      units = [];
      for (const slice of slices) {
        try {
          const scoped = snapshots.some(snapshot => {
            const scope = payrollEmployeeScope(snapshot.coverage_json);
            return scope?.baseSnapshotId === slice.snapshot.recordID && snapshot.period_from <= slice.to && snapshot.period_to >= slice.from && (!employeeId || scope.employeeId === employeeId);
          });
          const selected = scoped ? resolvePayrollEmployeeSources(snapshots,selectedBranch,employeeId,slice.from,slice.to)
            : [{snapshot:slice.snapshot,employeeIds:null,partial:false}];
          units.push(...selected.map(unit => ({...unit,from:slice.from,to:unit.partial ? unit.snapshot.period_to : slice.to,segmented:true})));
        } catch (invalid) { issues.push(problem(invalid)); }
      }
      let expected = requestedFrom;
      for (const unit of slices) {
        if (unit.from > expected) issues.push({code:'SOURCE_RANGE_INCOMPLETE',message:`Нет подтверждённых данных за ${expected} – ${previousDay(unit.from)}.`});
        expected = nextDay(unit.to);
      }
      if (expected <= requestedTo) issues.push({code:'SOURCE_RANGE_INCOMPLETE',message:`Нет подтверждённых данных с ${expected} по ${requestedTo}.`});
      calculationComplete = false; comparisonComplete = false;
    }
    for (const unit of units) {
    const branchRows = [];
    const dateFrom = unit.from ?? requestedFrom, dateTo = unit.to ?? (unit.partial ? unit.snapshot.period_to : requestedTo);
    const calculationQuery = {...query,dateFrom,dateTo};
    try {
      const snapshot = unit.snapshot; requireRecord(actor, snapshot);
      calendarDate(snapshot.period_from); calendarDate(snapshot.period_to);
      requireThat(HASH.test(snapshot.source_hash ?? '') && text(snapshot.source_tenant) && typeof snapshot.captured_at === 'string' && Number.isFinite(Date.parse(snapshot.captured_at)),
        'SOURCE_SNAPSHOT_PROOF_REQUIRED', 'В исходном снимке отсутствует подтверждение версии и контрольной суммы', 409);
      const coverage = snapshot.coverage_json;
      requireThat(object(coverage) && coverage.sourceTenant === snapshot.source_tenant, 'INCOMPLETE_SOURCE_COVERAGE', 'Исходный снимок не содержит точного филиала', 409);
      requireThat(coverage.dateFrom === snapshot.period_from && coverage.dateTo === snapshot.period_to, 'SOURCE_COMPARISON_RANGE_REQUIRED', 'Исходный контроль не соответствует датам снимка', 409);
      requireThat(Array.isArray(coverage.employeeControls) && coverage.employeeControls.length > 0, 'SOURCE_EMPLOYEE_CONTROLS_REQUIRED', 'Не сохранены отдельные контрольные итоги сотрудников', 409);
      const controls = coverage.employeeControls;
      requireThat(controls.every(control => object(control) && validId(control.employeeId) && text(control.sourceEmployeeId)), 'SOURCE_EMPLOYEE_CONTROLS_INVALID', 'Нет точных идентификаторов сотрудников в контролях', 409);
      requireThat(new Set(controls.map(control => control.employeeId)).size === controls.length && new Set(controls.map(control => control.sourceEmployeeId)).size === controls.length,
        'SOURCE_EMPLOYEE_CONTROLS_DUPLICATE', 'Контроль содержит повторные сопоставления сотрудников', 409);
      // Validate every amount before disclosing any branch control. A missing historical
      // comparison is explicit and must never be inferred as a zero source salary.
      for (const control of controls) sourceAmount(control);
      const dailyControls = validatePayrollDailyControls(coverage,snapshot.period_from,snapshot.period_to);
      const selected = controls.filter(control => (!employeeId || control.employeeId === employeeId) && (!unit.employeeIds || unit.employeeIds.has(control.employeeId)));
      requireThat(!employeeId || selected.length === 1, 'SOURCE_EMPLOYEE_CONTROL_MISSING', 'Для сотрудника отсутствует исходный контрольный итог', 409);
      const sourceGaps = validatePayrollSourceGaps(coverage.sourceGaps);
      const exactPeriod = dateFrom === snapshot.period_from && dateTo === snapshot.period_to;
      for (const control of selected) {
        const employee = await tx.get('employees', control.employeeId); requireRecord(actor, employee);
        branchRows.push({employeeId: control.employeeId, employeeName: employee.full_name ?? '', branchId: snapshot.branch_id, state: 'source',
          accruedMinor: null, adjustmentsMinor: null, paidMinor: null, remainingMinor: null,
          sourceMinor: exactPeriod ? sourceAmount(control)?.toString() ?? null : payrollDailySourceAmount(dailyControls,control.employeeId,dateFrom,dateTo), differenceMinor: null, issues: []});
      }
      if (unit.segmented) for (const row of branchRows) {
        Object.assign(row,{calculationDateFrom:dateFrom,calculationDateTo:dateTo,sourceDateFrom:snapshot.period_from,sourceDateTo:snapshot.period_to,partialPeriod:true});
        row.issues.push({code:'SOURCE_SLICE',message:`Данные YCLIENTS: ${dateFrom} – ${dateTo}.`});
      }
      if (unit.partial) {
        calculationComplete = false; comparisonComplete = false;
        const partial = {code:'SOURCE_EMPLOYEE_PARTIAL_PERIOD',message:`Расчёт по ${snapshot.period_to.split('-').reverse().join('.')}.`};
        issues.push(partial);
        for (const row of branchRows) {
          Object.assign(row,{calculationDateFrom:dateFrom,calculationDateTo:dateTo,sourceDateFrom:snapshot.period_from,sourceDateTo:snapshot.period_to,partialPeriod:true});
          row.issues.push(partial);
        }
      }
      const settingsState = {snapshotId: snapshot.recordID, stateHash: digest({sourceHash: snapshot.source_hash, coverage}),
        capturedAsOf: snapshot.captured_at, settingsCapturedAsOf: []};
      settingsStates.push(settingsState);
      if (snapshot.status !== 'verified' || coverage.verified !== true || coverage.complete !== true || sourceGaps.length > 0) {
        calculationComplete = false; comparisonComplete = false;
        const incomplete = {code: 'INCOMPLETE_SOURCE_COVERAGE', message: 'Источник сохранён; полная база расчёта ещё не подтверждена.'};
        issues.push(incomplete);
        for (const row of branchRows) row.issues.push(incomplete);
        const importedIssues = Array.isArray(coverage.importIssues) ? coverage.importIssues.filter(item => object(item) && text(item.code) && text(item.message)).map(item => ({code:item.code,message:item.message})) : [];
        issues.push(...importedIssues); for (const row of branchRows) row.issues.push(...importedIssues);
        const visibleGaps = payrollSourceGapIssues(sourceGaps,employeeId ? new Set(selected.map(control => control.sourceEmployeeId)) : null);
        issues.push(...visibleGaps);
        for (let index = 0; index < branchRows.length; index++) branchRows[index].issues.push(...payrollSourceGapIssues(sourceGaps,new Set([selected[index].sourceEmployeeId])));
        rows.push(...branchRows); continue;
      }
      // Hash the entire frozen snapshot, even when a single day is requested.
      // Assignment/settings hashes also belong to the snapshot's whole period.
      const graph = await snapshotGraph(tx, actor, snapshot, controls, {dateFrom:snapshot.period_from,dateTo:snapshot.period_to});
      const allFacts = await collect(tx, 'payroll_source_facts', {snapshot_id: snapshot.recordID});
      requireThat(HASH.test(coverage.factsHash ?? '') && payrollPreviewFactsHash(allFacts) === coverage.factsHash, 'SOURCE_FACTS_CHANGED', 'Исходные факты изменились после проверки снимка', 409);
      const controlsById = new Map(controls.map(control => [control.employeeId, control]));
      const seen = new Set();
      for (const row of allFacts) {
        requireRecord(actor, row); calendarDate(row.work_date);
        const input = row.source_json, control = controlsById.get(row.employee_id);
        requireThat(row.work_date >= snapshot.period_from && row.work_date <= snapshot.period_to && control && object(input) && row.branch_id === snapshot.branch_id && row.snapshot_id === snapshot.recordID && row.source_employee_id === control.sourceEmployeeId && input.sourceTenant === snapshot.source_tenant && input.employeeId === row.employee_id && input.workDate === row.work_date && input.kind === row.fact_kind && input.sourceKey === row.source_key && text(input.sourceKey),
          'SOURCE_FACT_IDENTITY_MISMATCH', 'Исходный факт не соответствует снимку, дате или сотруднику', 409);
        requireThat(!seen.has(row.source_key), 'DUPLICATE_SOURCE_KEY', 'Исходный факт повторён в снимке', 409); seen.add(row.source_key);
        requireThat(object(input.evidence) && input.evidence.verified === true && input.evidence.sourceHash === snapshot.source_hash && input.evidence.factHash === payrollPreviewFactHash(input),
          'SOURCE_FACT_PROOF_REQUIRED', 'Для исходного факта не сохранено точное подтверждение', 409);
      }
      settingsState.settingsCapturedAsOf = [...new Set(graph.schemes.map(row => row.source_scheme_json.capturedAt))];
      const facts = allFacts.filter(row => row.work_date >= dateFrom && row.work_date <= dateTo);
      for (let index = 0; index < selected.length; index++) {
        const control = selected[index], row = branchRows[index];
        try {
          const segments = employeeSegments(graph, control, calculationQuery);
          const employeeFacts = facts.filter(fact => fact.employee_id === control.employeeId);
          let accrued = 0n;
          const computedDays = new Map();
          for (const segment of segments) {
            const link = graph.links.find(value => value.scheme_id === segment.assignment.scheme_id);
            const rule = graph.rules.find(value => value.recordID === link.rule_id);
            const inputFacts = employeeFacts.filter(fact => fact.work_date >= segment.from && fact.work_date <= segment.to).map(fact => factInput(fact.source_json));
            const computed = calculateYclientsPayroll({rule: rule.rule_json, facts: inputFacts, employeeId: control.employeeId, dateFrom: segment.from, dateTo: segment.to,
              coverage: {verified: true, complete: true, sourceTenant: snapshot.source_tenant, employeeId: control.employeeId, dateFrom: segment.from, dateTo: segment.to}});
            requireThat(computed.complete && computed.totalMinor !== null, computed.issues[0]?.code ?? 'SOURCE_CALCULATION_INCOMPLETE', computed.issues[0]?.message ?? 'Расчёт по исходным фактам не подтверждён', 409);
            accrued += minor(computed.totalMinor);
            for (const line of computed.lines) computedDays.set(line.workDate,(computedDays.get(line.workDate) ?? 0n) + minor(line.amountMinor));
          }
          if (dailyControls) for (const [day,expected] of dailyControls.get(control.employeeId)) {
            if (day < dateFrom || day > dateTo) continue;
            requireThat((computedDays.get(day) ?? 0n) === expected,'PAYROLL_DAILY_RECONCILIATION_MISMATCH','Расчёт по фактам не совпадает с дневным итогом источника',409);
          }
          row.state = 'preview'; row.accruedMinor = accrued.toString();
          const sourceValue = exactPeriod ? sourceAmount(control)?.toString() ?? null : payrollDailySourceAmount(dailyControls,control.employeeId,dateFrom,dateTo);
          const source = sourceValue === null ? null : minor(sourceValue);
          if (source === null) {
            comparisonComplete = false;
            const unavailable = {code: exactPeriod ? 'SOURCE_HISTORICAL_COMPARISON_UNAVAILABLE' : 'SOURCE_PERIOD_CONTROL_NOT_DAILY',
              message: exactPeriod ? 'Сотрудник исключён из исходного расчёта периода; контрольная сумма не подтверждена.' : 'Контрольная сумма источника относится ко всему периоду; отдельный день не сверён.'};
            row.issues.push(unavailable); issues.push(unavailable);
          } else {
            row.differenceMinor = (accrued - source).toString();
            if (accrued !== source) { const mismatch = {code:'PAYROLL_RECONCILIATION_MISMATCH',message:'Рассчитанное начисление не совпадает с исходным контрольным итогом.'}; row.issues.push(mismatch); issues.push(mismatch); comparisonComplete = false; }
          }
          const settlements = !unit.partial && exactPeriod && coverage.settlementsComplete === true && control.paidMinor !== undefined && control.adjustmentsMinor !== undefined;
          const paid = settlements ? minor(control.paidMinor) : null, adjustments = settlements ? minor(control.adjustmentsMinor,true) : null;
          row.paidMinor = paid?.toString() ?? null; row.adjustmentsMinor = adjustments?.toString() ?? null;
          row.remainingMinor = settlements ? (accrued + adjustments - paid).toString() : null;
          if (!settlements) { const missing = {code:'SETTLEMENTS_COVERAGE_REQUIRED',message:'Не подтверждены выплаты и корректировки за выбранный период.'}; row.issues.push(missing); issues.push(missing); }
        } catch (error) {
          const blocked = problem(error); calculationComplete = false; comparisonComplete = false;
          Object.assign(row,{state:'blocked',accruedMinor:null,differenceMinor:null,paidMinor:null,adjustmentsMinor:null,remainingMinor:null});
          row.issues.push(blocked); issues.push(blocked);
        }
      }
      rows.push(...branchRows);
    } catch (error) {
      const blocked = problem(error); issues.push(blocked); calculationComplete = false; comparisonComplete = false;
      for (const row of branchRows) {
        Object.assign(row,{state:'blocked',accruedMinor:null,differenceMinor:null,paidMinor:null,adjustmentsMinor:null,remainingMinor:null});
        row.issues.push(blocked); rows.push(row);
      }
    }
  }
    }
  const complete = calculationComplete && comparisonComplete && issues.length === 0;
  const totals = complete ? {accruedMinor:'0',adjustmentsMinor:'0',paidMinor:'0',remainingMinor:'0'} : null;
  if (totals) for (const row of rows) for (const field of Object.keys(totals)) totals[field] = (BigInt(totals[field]) + BigInt(row[field])).toString();
  rows.sort((a,b) => a.employeeName.localeCompare(b.employeeName,'ru') || a.branchId.localeCompare(b.branchId));
  return report(rows,totals,issues,complete,{calculationComplete,comparisonComplete,stateHash:digest(settingsStates),sourceCapturedAsOf:[...new Set(settingsStates.map(row=>row.capturedAsOf))],settingsCapturedAsOf:[...new Set(settingsStates.flatMap(row=>row.settingsCapturedAsOf))]});
}
