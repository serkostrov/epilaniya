import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture, row} from './source-facts-fixture.mjs';
import {readMyPayroll} from '../../modules/domain/payroll/my-payroll.mjs';
import {readPayrollOverview} from '../../modules/domain/payroll/payroll-overview.mjs';
import {definitions} from '../../modules/domain/config.mjs';

function personalFixture() {
  const f = fixture();
  const module = f.tx.module.bind(f.tx);
  f.tx.module = handle => ({...module(handle), definition: definitions[handle]});
  for (const handle of ['payroll_periods', 'payroll_runs', 'payroll_lines', 'payroll_adjustments']) f.data[handle] = [];
  f.data.employees.push(row('17', {full_name: 'PRIVATE_OTHER_EMPLOYEE'}));
  f.data.payroll_source_snapshots.push(row('5000', {branch_id: '2', status: 'source', source_tenant: '200',
    period_from: '2026-10-01', period_to: '2026-10-15', captured_at: '2026-10-16T08:00:00Z', source_hash: 'a'.repeat(64),
    coverage_json: {sourceTenant: '200', dateFrom: '2026-10-01', dateTo: '2026-10-15', verified: false, complete: false,
      sourceReportedTotalsOnly: true, settlementsComplete: false, employeeControls: [
        {employeeId: '7', sourceEmployeeId: '600', totalMinor: '3000'},
        {employeeId: '17', sourceEmployeeId: '601', totalMinor: '999999'},
      ], importIssues: [{code: 'PRIVATE', message: 'PRIVATE_OTHER_EMPLOYEE'}]}}));
  const actor = {...f.actor, roles: ['epilaniya-master'], access: {readableModules: [], editableModules: [], operations: [], ownEmployeeOnly: true, allEmployees: false, allBranches: false}};
  return {...f, actor};
}
function nativePayroll(f, {periodId = '6000', runId = '6100', lineId = '6200', employeeId = '7', branchId = '2',
  dateFrom = '2026-11-01', dateTo = '2026-11-15', amount = '4200', scope = {branchIds: ['2'], employeeIds: ['7'], completeNetwork: false}} = {}) {
  f.data.expenses ??= []; f.data.money_movements ??= [];
  f.data.payroll_periods.push(row(periodId, {period_from: dateFrom, period_to: dateTo, state: 'calculated', active_run_id: runId}));
  f.data.payroll_runs.push(row(runId, {period_id: periodId, state: 'succeeded', total_minor: amount,
    policy_versions_json: {scope, PRIVATE_NATIVE_RULES: 'PRIVATE_OTHER_EMPLOYEE'}}));
  f.data.payroll_lines.push(row(lineId, {payroll_run_id: runId, employee_id: employeeId, branch_id: branchId, amount_minor: amount,
    parameters_snapshot_json: {PRIVATE_NATIVE_SOURCES: 'PRIVATE_OTHER_EMPLOYEE'}}));
}
test('latest personal period includes current native own accruals and retains the private allowlist without writes', async () => {
  const f = personalFixture(); nativePayroll(f);
  const before = structuredClone(f.data), access = structuredClone(f.actor.access);
  const result = await readMyPayroll(f.tx, f.actor, {networkId: '1'});
  assert.equal(result.dateFrom, '2026-11-01'); assert.equal(result.dateTo, '2026-11-15');
  assert.deepEqual(result.periods, [{dateFrom: '2026-11-01', dateTo: '2026-11-15'}, {dateFrom: '2026-10-01', dateTo: '2026-10-15'}]);
  assert.equal(result.overview.rows[0].accruedMinor, '4200');
  assert.equal(result.overview.totals.accruedMinor, '4200');
  assert.equal(result.overview.coverage.payoutReady, false);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|6000|6100|6200|policy_versions|parameters_snapshot|source_hash/);
  assert.deepEqual(f.data, before); assert.deepEqual(f.actor.access, access); assert.equal(f.writes.length, 0);
});
test('native-only master gets a latest period; unrelated employees in that run never appear', async () => {
  const f = personalFixture(); f.data.payroll_source_snapshots = [];
  nativePayroll(f, {scope: {branchIds: ['2'], employeeIds: null, completeNetwork: false}});
  f.data.payroll_runs[0].total_minor = '1004199';
  f.data.payroll_lines.push(row('6201', {payroll_run_id: '6100', employee_id: '17', branch_id: '2', amount_minor: '999999'}));
  const result = await readMyPayroll(f.tx, f.actor, {networkId: '1'});
  assert.deepEqual(result.periods, [{dateFrom: '2026-11-01', dateTo: '2026-11-15'}]);
  assert.deepEqual(result.overview.rows.map(row => row.employeeId), ['7']);
  assert.equal(result.overview.totals.accruedMinor, '4200');
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|999999|1004199/);
});
test('period picker excludes foreign employees, branches, stale lines, failed and mismatched native runs', async () => {
  const patches = [
    f => {f.data.payroll_lines[0].employee_id = '17';},
    f => {f.data.payroll_lines[0].branch_id = '3'; f.actor.access.allBranches = true;},
    f => {f.data.payroll_lines[0].payroll_run_id = '6101';},
    f => {f.data.payroll_runs[0].state = 'failed';},
    f => {f.data.payroll_runs[0].period_id = '6001';},
    f => {f.data.payroll_runs[0].network_id = '9';},
    f => {f.data.payroll_runs[0].policy_versions_json.scope.employeeIds = ['17'];},
    f => {f.data.payroll_runs[0].policy_versions_json.scope.branchIds = ['3'];},
    f => {f.data.payroll_periods[0].state = 'open';},
  ];
  for (const patch of patches) {
    const f = personalFixture(); f.data.payroll_source_snapshots = []; nativePayroll(f); patch(f);
    const result = await readMyPayroll(f.tx, f.actor, {networkId: '1'});
    assert.deepEqual(result.periods, []); assert.equal(result.dateFrom, null); assert.deepEqual(result.overview.rows, []);
  }
});
test('native period list follows the selected branch and deduplicates an identical source period', async () => {
  const f = personalFixture(); nativePayroll(f, {dateFrom: '2026-10-01', dateTo: '2026-10-15'});
  const same = await readMyPayroll(f.tx, f.actor, {networkId: '1', branchId: '2'});
  assert.deepEqual(same.periods, [{dateFrom: '2026-10-01', dateTo: '2026-10-15'}]);
  f.actor.branches.push('3');
  const unselected = await readMyPayroll(f.tx, f.actor, {networkId: '1', branchId: '3'});
  assert.deepEqual(unselected.periods, []); assert.equal(unselected.dateFrom, null);
});
test('personal read does not treat an aggregate source as accrual and makes no writes', async () => {
  const f = personalFixture(), before = structuredClone(f.data), access = structuredClone(f.actor.access);
  const result = await readMyPayroll(f.tx, f.actor, {networkId: '1'});
  assert.equal(result.dateTo, '2026-10-15');
  assert.deepEqual(result.overview.rows, []);
  assert.equal(result.overview.totals, null); assert.equal(result.overview.coverage.payoutReady, false);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|999999|source_tenant|source_hash|stateHash/);
  assert.deepEqual(f.data, before); assert.deepEqual(f.actor.access, access); assert.equal(f.writes.length, 0);
  await assert.rejects(readPayrollOverview(f.tx, f.actor, {networkId: '1'}), {code: 'ROLE_FORBIDDEN'});
});
test('personal endpoint rejects employee injection, network/branch crossing and non-master actors', async () => {
  for (const patch of [{employeeId: '17'}, {networkId: '9'}, {branchId: '3'}, {dateFrom: '2026-02-30', dateTo: '2026-03-01'}, {view: 'settlements'}, {view: 'day'}]) {
    const f = personalFixture(); await assert.rejects(readMyPayroll(f.tx, f.actor, {networkId: '1', ...patch}));
  }
  for (const patch of [{roles: []}, {employeeId: null}, {superuser: true}, {access: {ownEmployeeOnly: false}}, {access: {ownEmployeeOnly: true, allEmployees: true}}]) {
    const f = personalFixture(); await assert.rejects(readMyPayroll(f.tx, {...f.actor, ...patch}, {networkId: '1'}), {code: 'ROLE_FORBIDDEN'});
  }
});
test('daily/absent source data never becomes a prorated total or a false zero', async () => {
  const f = personalFixture();
  const daily = await readMyPayroll(f.tx, f.actor, {networkId: '1', view: 'day', dateFrom: '2026-10-15', dateTo: '2026-10-15'});
  assert.ok(daily.overview.rows.every(row => row.sourceMinor === null && row.accruedMinor === null));
  f.data.payroll_source_snapshots = [];
  const empty = await readMyPayroll(f.tx, f.actor, {networkId: '1'});
  assert.equal(empty.dateFrom, null); assert.deepEqual(empty.overview.rows, []); assert.equal(empty.overview.totals, null);
});
test('personal projection restricts all-branch roles to employee assignments and normalizes provenance dates', async () => {
  const f = personalFixture();
  f.actor.access.allBranches = true;
  const snapshot = f.data.payroll_source_snapshots[0];
  snapshot.captured_at = 'October 16, 2026 (PRIVATE_OTHER_EMPLOYEE)';
  f.data.payroll_source_snapshots.push({...structuredClone(snapshot), recordID: '5001', branch_id: '3', captured_at: '2026-10-16T08:00:00Z'});
  const result = await readMyPayroll(f.tx, f.actor, {networkId: '1'});
  assert.deepEqual(result.overview.rows, []);
  assert.deepEqual(result.periods, [{dateFrom:'2026-10-01',dateTo:'2026-10-15'}]);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|999999/);
  assert.deepEqual(result.overview.coverage.sourceCapturedAsOf, []);
});
