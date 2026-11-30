/** TEST-only configuration and operations layered on seed-showcase.mjs. */
import assert from 'node:assert/strict';
import {
  plan,
  save,
  action,
  api,
  list,
  recordPath,
  ensure,
  fixture,
  operator,
  employees,
  own,
} from './seed-showcase.mjs';

assert.equal(plan.testOnly, true);
assert.equal(plan.networkId, fixture.networkId);
assert.equal(plan.branchId, fixture.branchA);
assert.equal(plan.factsReady, true);
assert.equal(plan.scenarios.length, 14);
assert.equal(employees.length >= 2, true);
assert.match(String(operator.userId), /^\d+$/);

const effectiveFrom = `${plan.periodFrom}T00:00:00.000Z`;
const scenarioClients = plan.scenarios.slice(0, 14);
const clientIds = scenarioClients.map(scenario => scenario.clientId);
const payrollEmployees = employees.slice(0, 2);

async function operation(key, code, request, role = 'operator') {
  const result = await action(key, code, request, role);
  plan.operations ??= {};
  plan.operations[key] = {
    code,
    operationId: plan.commands[key]?.operationId ?? null,
    result,
  };
  save();
  return result;
}

const salaryScheme = await ensure(
  'motivation_schemes',
  {policy_key: own('PAYROLL')},
  {
    name: 'Демо — оклад и процент с оплат',
    specialization: 'master',
    currency: 'RUB',
    rounding_json: {mode: 'half_up'},
    refund_adjustment_json: {method: 'original_period'},
    test_cases_json: [],
    effective_from: effectiveFrom,
  },
);
assert.ok(['draft', 'published'].includes(salaryScheme.publication_state));

const fixedComponent = await ensure(
  'motivation_components',
  {scheme_id: salaryScheme.recordID, code: own('PAYROLL_FIXED')},
  {
    name: 'Демо — фиксированный оклад',
    basis: 'fixed',
    calculation: 'fixed_amount',
    rate_minor: '4500000',
    eligibility_json: {proration: 'none'},
    credit_employee_rule_json: {role: 'seller'},
    sort_order: '1',
  },
);
const paidSalesComponent = await ensure(
  'motivation_components',
  {scheme_id: salaryScheme.recordID, code: own('PAYROLL_PAID_SALES')},
  {
    name: 'Демо — процент с оплат',
    basis: 'paid_sales',
    calculation: 'percentage',
    rate_bps: '1000',
    eligibility_json: {proration: 'none'},
    credit_employee_rule_json: {role: 'seller'},
    sort_order: '2',
  },
);

if (salaryScheme.publication_state === 'draft') {
  await operation(
    'payroll-publish',
    'WF-24',
    {module: 'motivation_schemes', recordId: salaryScheme.recordID, effectiveFrom},
    'admin',
  );
}

const assignments = [];
for (const employee of payrollEmployees) {
  assignments.push(await ensure(
    'employee_motivation',
    {
      employee_id: employee.recordID,
      scheme_id: salaryScheme.recordID,
      branch_id: fixture.branchA,
      valid_from: plan.periodFrom,
    },
    {individual_parameters_json: {variables: {}}},
  ));
}

const attendance = [];
for (const [index, employee] of payrollEmployees.entries()) {
  attendance.push(await operation(
    `payroll-attendance-${index}`,
    'WF-22',
    {
      mode: 'record_attendance',
      employeeId: employee.recordID,
      branchId: fixture.branchA,
      workDate: plan.day,
      hours: '8',
      shifts: '1',
      source: {demo: true, note: 'Демо — фактический табель'},
      approve: true,
    },
    'admin',
  ));
}
const payroll = await operation(
  'payroll-calculate',
  'WF-22',
  {
    mode: 'calculate',
    periodFrom: plan.periodFrom,
    periodTo: plan.periodTo,
    branchIds: [fixture.branchA],
    employeeIds: payrollEmployees.map(employee => employee.recordID),
  },
  'admin',
);

const debtCategory = await ensure(
  'client_categories',
  {code: own('DEBT')},
  {name: 'Демо — согласовать оплату', color: '#F59E0B', active: true},
);
const bookingCategory = await ensure(
  'client_categories',
  {code: own('NEXT_BOOKING')},
  {name: 'Демо — предложить следующую запись', color: '#0EA5E9', active: true},
);

const debtRule = await ensure(
  'automation_rules',
  {policy_key: own('FOLLOW_UP_DEBT')},
  {
    name: 'Демо — согласовать оплату',
    kind: 'category',
    branch_ids: [fixture.branchA],
    conditions_json: {
      all: [
        {field: 'client_id', op: 'in', value: clientIds},
        {field: 'outstanding_minor', op: 'gt', value: '0'},
      ],
    },
    schedule_json: {},
    action_codes_json: ['create_task'],
    category_id: debtCategory.recordID,
    cooldown_minutes: '1000000',
    assignment_json: {userId: operator.userId},
    effective_from: effectiveFrom,
  },
);
const bookingRule = await ensure(
  'automation_rules',
  {policy_key: own('FOLLOW_UP_BOOKING')},
  {
    name: 'Демо — предложить следующую запись',
    kind: 'category',
    branch_ids: [fixture.branchA],
    conditions_json: {
      all: [
        {field: 'client_id', op: 'in', value: clientIds},
        {field: 'visits_count', op: 'gte', value: '1'},
      ],
    },
    schedule_json: {},
    action_codes_json: ['create_task'],
    category_id: bookingCategory.recordID,
    cooldown_minutes: '1000000',
    assignment_json: {userId: operator.userId},
    effective_from: effectiveFrom,
  },
);

if (debtRule.publication_state === 'draft') {
  await operation(
    'debt-rule-publish',
    'WF-24',
    {module: 'automation_rules', recordId: debtRule.recordID, effectiveFrom},
    'admin',
  );
}
if (bookingRule.publication_state === 'draft') {
  await operation(
    'booking-rule-publish',
    'WF-24',
    {module: 'automation_rules', recordId: bookingRule.recordID, effectiveFrom},
    'admin',
  );
}

for (const scenario of scenarioClients) {
  await operation(
    `client-hints-admin-${scenario.index}`,
    'WF-13',
    {clientId: scenario.clientId},
    'admin',
  );
}

// WF-13 creates a network task. Assign these demo tasks to their branch through
// the normal editable task API, as an administrator would in the task form.
const taskIds=[];
for(const ruleId of [debtRule.recordID,bookingRule.recordID])for(const task of await list('sales_tasks',{rule_id:ruleId})){
  assert.ok(clientIds.includes(task.client_id));
  if(task.branch_id!==fixture.branchA)await api(recordPath('sales_tasks',task.recordID),{role:'operator',method:'PATCH',body:{values:{branch_id:fixture.branchA},expectedRevision:task.revision}});
  taskIds.push(task.recordID);
}

const scheduledScenario = plan.scenarios[11];
const scheduled = await operation(
  'scheduled-follow-up-admin-11',
  'WF-14',
  {
    entityKind: 'clients',
    recordId: scheduledScenario.clientId,
    actionCode: 'create_task',
    dueAt: `${plan.calendarDay}T12:00:00.000Z`,
    dedupeKey: own('FOLLOW_UP'),
    ruleId: bookingRule.recordID,
    payload: {title: 'Демо — уточнить время записи'},
  },
  'admin',
);

plan.operations ??= {};
plan.operations.config = {
  salarySchemeId: salaryScheme.recordID,
  salaryComponentIds: [fixedComponent.recordID, paidSalesComponent.recordID],
  employeeMotivationIds: assignments.map(assignment => assignment.recordID),
  clientCategoryIds: [debtCategory.recordID, bookingCategory.recordID],
  automationRuleIds: [debtRule.recordID, bookingRule.recordID],
};
plan.operations.total = {
  payrollEmployees: payrollEmployees.length,
  attendanceRecords: attendance.length,
  payrollTotalMinor: payroll.total_minor,
  clientsRefreshed: scenarioClients.length,
  scheduledActions: scheduled.action ? 1 : 0,
  operationCount: Object.keys(plan.operations).filter(key => !['config', 'total'].includes(key)).length,
};
plan.operations.taskIds=taskIds;
plan.operations.payroll={runId:payroll.run.recordID,periodId:payroll.period.recordID,totalMinor:payroll.total_minor};
save();

console.log(JSON.stringify({
  phase: 'showcase-operations',
  config: plan.operations.config,
  total: plan.operations.total,
  manifest: '.runtime/showcase-demo.json',
}));
