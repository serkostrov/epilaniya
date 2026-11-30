import {previewCrmPayroll} from '../reporting/reporting.mjs';
import {readPolicy, requireRecord, requireBranch} from '../access/auth.mjs';
import {allBranches} from '../access/access-policy.mjs';
import {DomainError, requireThat} from '../errors.mjs';

/** Read-only native calculation. Source reports belong exclusively to reconciliation. */
export async function readCurrentPayrollPreview(tx, actor, query, options = {}) {
  requireThat(query.networkId === actor.networkId && query.networkId === tx.networkId,'NETWORK_FORBIDDEN','Нет доступа к сети',403);
  const validDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && value.slice(0,4) !== '0000' && Number.isFinite(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0,10) === value;
  requireThat(validDate(query.dateFrom) && validDate(query.dateTo) && query.dateFrom <= query.dateTo && ['day','period','settlements'].includes(query.view) && (query.view !== 'day' || query.dateFrom === query.dateTo),'INVALID_DATE_RANGE','Неверный период расчёта',422);
  const validId = value => typeof value === 'string' && /^\d{1,20}$/.test(value) && BigInt(value)>0n && BigInt(value)<=9223372036854775807n;
  requireThat(!query.branchId || validId(query.branchId),'INVALID_ID','Неверный филиал',422);
  requireThat(!query.employeeId || validId(query.employeeId),'INVALID_ID','Неверный сотрудник',422);
  const authorize = options.authorizeRead ?? readPolicy;
  authorize(actor,'payroll_lines'); authorize(actor,'payroll_periods');
  if (query.branchId) requireBranch(actor,query.branchId);
  const policy = (options.authorizeRead ?? readPolicy)(actor, 'employees');
  const employeeId = policy.ownEmployeeOnly ? actor.employeeId : query.employeeId;
  requireThat(!policy.ownEmployeeOnly || employeeId && (!query.employeeId || query.employeeId === employeeId),'EMPLOYEE_FORBIDDEN','Нет доступа к зарплате другого сотрудника',403);
  if (employeeId) requireRecord(actor,await tx.get('employees',employeeId));
  try {
    const plan = await previewCrmPayroll(tx, actor, {periodFrom: query.dateFrom, periodTo: query.dateTo,
      ...(query.branchId ? {branchIds: [query.branchId]} : {}), ...(employeeId ? {employeeIds: [employeeId]} : {})});
    return await formatPayrollPreview(tx, actor, plan, undefined, {showMembershipGaps:!!(query.branchId || employeeId || !allBranches(actor))});
  } catch (error) {
    if (!(error instanceof DomainError) || error.status === 403) throw error;
    return {rows: [], totals: null, issues: [{code: error.code, message: error.message}],
      coverage: {complete: false, calculationComplete: false, calculationReady: false, closingReady: false, payoutReady: false},
      capturedAt: new Date().toISOString()};
  }
}

function displayIssues(issues) {
  return [...new Map(issues.map(({code,message}) => [JSON.stringify([code,message]), {code,message}])).values()];
}

const partialPayment = {code:'PAYROLL_SOURCE_COVERAGE_PARTIAL',message:'Начисления подтверждены частично.'};

export async function formatPayrollPreview(tx, actor, plan, employeeNames, {showMembershipGaps=true}={}) {
  const grouped = new Map(), names = new Map(employeeNames);
  for (const line of plan.lines) {
    if (line.parameters_snapshot_json?.noFact && (plan.issues ?? []).some(issue => issue.employeeId === line.employee_id && issue.branchId === line.branch_id)) continue;
    requireRecord(actor, {...line, network_id: tx.networkId});
    const key = JSON.stringify([line.employee_id, line.branch_id]);
    if (!grouped.has(key)) {
      if (!names.has(line.employee_id)) {
        const employee = await tx.get('employees', line.employee_id); requireRecord(actor, employee);
        names.set(line.employee_id, employee.full_name ?? '');
      }
      grouped.set(key, {employeeId: line.employee_id, employeeName: names.get(line.employee_id),
        branchId: line.branch_id, state: 'preview', accruedMinor: '0', adjustmentsMinor: null,
        paidMinor: null, remainingMinor: null, sourceMinor: null, differenceMinor: null});
    }
    const row = grouped.get(key);
    if (!line.parameters_snapshot_json?.noFact) {
      const kind=line.calculationProvenance ?? (['yclients_paid_visit','yclients_prepaid_package'].includes(line.parameters_snapshot_json?.sourceProvenance) ? 'yclients_paid' : 'crm');
      row.calculationProvenance=row.calculationProvenance && row.calculationProvenance!==kind ? 'mixed' : kind;
    }
    row.accruedMinor = (BigInt(row.accruedMinor) + BigInt(line.amount_minor)).toString();
  }
  const problems = plan.issues ?? [];
  const partialCodes = ['PAYROLL_SOURCE_COVERAGE_PARTIAL','PAYROLL_HISTORY_COVERAGE_UNCONFIRMED'];
  const visibleProblems = problems.filter(issue=>showMembershipGaps || !issue.coverageOnly || grouped.has(JSON.stringify([issue.employeeId,issue.branchId])));
  for (const issue of visibleProblems) {
    if (!issue.employeeId || !issue.branchId) continue;
    const key = JSON.stringify([issue.employeeId,issue.branchId]);
    let row = grouped.get(key);
    if (!row) {
      if (!names.has(issue.employeeId)) {const employee=await tx.get('employees',issue.employeeId);requireRecord(actor,employee);names.set(issue.employeeId,employee.full_name ?? '');}
      row={employeeId:issue.employeeId,employeeName:names.get(issue.employeeId),branchId:issue.branchId,state:'blocked',accruedMinor:null,adjustmentsMinor:null,paidMinor:null,remainingMinor:null,sourceMinor:null,differenceMinor:null,issues:[]};
      grouped.set(key,row);
    }
    (row.issues ??= []).push({code:issue.code,message:issue.message});
  }
  const rows = [...grouped.values()].sort((a,b) => a.employeeName.localeCompare(b.employeeName,'ru') || String(a.branchId).localeCompare(String(b.branchId)));
  for (const row of rows) if (row.issues) row.issues = displayIssues(row.issues.map(issue=>partialCodes.includes(issue.code)?partialPayment:issue));
  const reportIssues = [...visibleProblems];
  if (!showMembershipGaps && problems.some(issue=>issue.coverageOnly)) reportIssues.push({code:'PAYROLL_ASSIGNMENT_COVERAGE_INCOMPLETE',message:'Для части сотрудников не подтверждены схемы мотивации.'});
  if (problems.some(issue=>partialCodes.includes(issue.code))) reportIssues.push({code:'SOURCE_RANGE_INCOMPLETE',message:'Показаны подтверждённые начисления. Полный итог пока недоступен.'});
  const complete = !problems.length;
  return {rows, totals: complete ? {accruedMinor: plan.total_minor, adjustmentsMinor: null, paidMinor: null, remainingMinor: null} : null,
    issues: displayIssues(reportIssues), coverage: {complete, calculationComplete: complete, calculationReady: complete && rows.length > 0,
      closingReady: false, payoutReady: false, ruleState: 'crm_current'}, capturedAt: new Date().toISOString()};
}
