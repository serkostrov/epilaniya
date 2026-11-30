import test from 'node:test';
import assert from 'node:assert/strict';
import {readPayrollOverview} from '../../modules/domain/payroll/payroll-overview.mjs';
import {DomainError} from '../../modules/domain/errors.mjs';
import {definitions} from '../../modules/domain/config.mjs';

const extraAdjustments = {handle: 'payroll_adjustments', fields: ['network_id','employee_id','branch_id','kind','amount_minor','occurred_at','state','source_hash'].map(name => ({name, logical_type: 'S'}))};
const moduleDefinitions = {...definitions, payroll_adjustments: definitions.payroll_adjustments ?? extraAdjustments};
const actor = {networkId: '1', employeeId: '7', branches: ['2'], superuser: false,
  access: {readableModules: ['employees', 'payroll_lines', 'payroll_periods'], allEmployees: true, allBranches: false}};
const query = {networkId: '1', dateFrom: '2026-09-01', dateTo: '2026-09-30', view: 'period'};
const record = (recordID, values) => ({recordID, network_id: '1', ...values});

function transaction({amount = '10000', includePeriod = true, adjustmentModule = true} = {}) {
  const data = {
    branches: [record('2', {timezone:'Europe/Moscow'})],
    employees: [record('7', {full_name: 'Первый сотрудник', phone: 'PRIVATE'}), record('8', {full_name: 'Второй сотрудник'})],
    payroll_periods: includePeriod ? [record('10', {period_from: '2026-09-01', period_to: '2026-09-30', state: 'closed', active_run_id: '20'})] : [],
    payroll_runs: [record('20', {period_id: '10', state: 'succeeded', total_minor: amount, policy_versions_json: {scope: {branchIds: ['2'], employeeIds: null, completeNetwork: false}, PRIVATE: true}})],
    payroll_lines: [record('30', {payroll_run_id: '20', employee_id: '7', branch_id: '2', amount_minor: amount, parameters_snapshot_json: {PRIVATE: true}})],
    expenses: [], money_movements: [], payroll_adjustments: [],
  };
  const calls = [], tx = {
    data, calls, networkId: '1', registry: {namespaceID: '50'},
    module(handle) {
      if (!moduleDefinitions[handle] || (handle === 'payroll_adjustments' && !adjustmentModule)) throw new DomainError('UNKNOWN_MODULE', 'module missing', 404);
      return {moduleID: handle, table: `mock_${handle}`, definition: moduleDefinitions[handle]};
    },
    async get(handle, recordID) {
      const value = data[handle]?.find(row => row.recordID === recordID);
      if (!value) throw new DomainError('NOT_FOUND', 'not found', 404);
      return {...value, module: handle};
    },
    async query(sql, args) {
      calls.push({sql, args});
      const handle = sql.match(/FROM "mock_([a-z_]+)"/)[1];
      const filters = [...sql.matchAll(/"values"->'([a-z_]+)'->>0=\$(\d+)/g)].map(match => [match[1], args[Number(match[2]) - 1]]);
      const values = data[handle].filter(row => BigInt(row.recordID) > BigInt(args[3]) && filters.every(([field, value]) => row[field] === value))
        .sort((a, b) => BigInt(a.recordID) < BigInt(b.recordID) ? -1 : 1).slice(0, args.at(-1));
      return {rows: values.map(row => ({id: row.recordID, values: Object.fromEntries(Object.entries(row).filter(([key]) => key !== 'recordID').map(([key, value]) => [key, [typeof value === 'object' ? JSON.stringify(value) : value]]))}))};
    },
    create() { throw new Error('read must never mutate'); }, update() { throw new Error('read must never mutate'); },
  };
  return tx;
}
function payout(tx, {id = '40', amount = '4000', employee = '7', branch = '2', period = '10', run = '20', state = 'posted'} = {}) {
  tx.data.expenses.push(record(id, {employee_id: employee, branch_id: branch, payroll_period_id: period, payroll_run_id: run, amount_minor: amount, state, incurred_at: '2026-10-01T12:00:00Z'}));
  tx.data.money_movements.push(record(String(BigInt(id) + 100n), {expense_id: id, cash_branch_id: branch, amount_minor: amount, kind: 'expense', state, occurred_at: '2026-10-01T12:00:00Z'}));
}

test('native salary sums exact integer strings and matched partial payments, without private source fields', async () => {
  const tx = transaction({amount: '900719925474099312345'});
  payout(tx, {amount: '4000'}); payout(tx, {id: '41', amount: '2000'});
  tx.data.payroll_adjustments.push(record('200', {employee_id: '7', branch_id: '2', kind: 'bonus', amount_minor: '101', occurred_at: '2026-09-12T00:00:00Z', state: 'confirmed'}));
  tx.data.payroll_adjustments.push(record('201', {employee_id: '7', branch_id: '2', kind: 'penalty', amount_minor: '50', occurred_at: '2026-09-12T00:00:00Z', state: 'confirmed'}));
  tx.data.payroll_adjustments.push(record('202', {employee_id: '7', branch_id: '2', kind: 'bonus', amount_minor: '99999', occurred_at: '2026-09-12T00:00:00Z', state: 'draft'}));
  const result = await readPayrollOverview(tx, actor, query);
  assert.equal(result.coverage.complete, true);
  assert.deepEqual(result.totals, {accruedMinor: '900719925474099312345', adjustmentsMinor: '51', paidMinor: '6000', remainingMinor: '900719925474099306396'});
  assert.equal(result.rows[0].employeeName, 'Первый сотрудник');
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|phone|source_json|parameters_snapshot/);
  assert.ok(tx.calls.every(({sql, args}) => sql.includes('network_id') && sql.includes('rel_namespace') && args[2] === '1'));
});

test('daily native lines select actual work dates and never allocate period payments to a day', async () => {
  const tx = transaction({amount:'3000'});
  tx.data.payroll_runs[0].policy_versions_json.scope.dailyLines = true;
  Object.assign(tx.data.payroll_lines[0],{amount_minor:'1000',parameters_snapshot_json:{calculationMode:'yclients_v1',workDate:'2026-09-12'}});
  tx.data.payroll_lines.push(record('31',{payroll_run_id:'20',employee_id:'7',branch_id:'2',amount_minor:'2000',parameters_snapshot_json:{calculationMode:'yclients_v1',workDate:'2026-09-13'}}));
  payout(tx,{amount:'1000'});
  const result=await readPayrollOverview(tx,actor,{...query,dateFrom:'2026-09-12',dateTo:'2026-09-12',view:'day'});
  assert.equal(result.coverage.complete,true);
  assert.equal(result.totals.accruedMinor,'1000');
  assert.equal(result.rows[0].paidMinor,null);assert.equal(result.rows[0].remainingMinor,null);
  assert.equal(result.coverage.closingReady,false);assert.equal(result.coverage.calculationReady,false);
  tx.data.payroll_lines[1].parameters_snapshot_json.workDate='2026-10-01';
  await assert.rejects(readPayrollOverview(tx,actor,query),{code:'PAYROLL_DAILY_LINE_INVALID'});
});
test('closed or combined saved periods cannot advertise recalculation readiness',async()=>{
  const tx=transaction();assert.equal((await readPayrollOverview(tx,actor,query)).coverage.calculationReady,false);
  tx.data.payroll_periods[0].state='calculated';
  const result=await readPayrollOverview(tx,actor,query);
  assert.equal(result.coverage.calculationReady,true);assert.equal(result.coverage.closingReady,true);
});
test('scope enforces native module permissions and network/branch before reading salary facts', async () => {
  for (const handle of ['employees', 'payroll_lines', 'payroll_periods']) {
    const tx = transaction(), scoped = {...actor, access: {...actor.access, readableModules: actor.access.readableModules.filter(value => value !== handle)}};
    await assert.rejects(readPayrollOverview(tx, scoped, query), {code: 'ROLE_FORBIDDEN'}); assert.equal(tx.calls.length, 0);
  }
  await assert.rejects(readPayrollOverview(transaction(), actor, {...query, networkId: '9'}), {code: 'NETWORK_FORBIDDEN'});
  await assert.rejects(readPayrollOverview({...transaction(), networkId: '9'}, actor, query), {code: 'NETWORK_FORBIDDEN'});
  const tx = transaction(); await assert.rejects(readPayrollOverview(tx, actor, {...query, branchId: '3'}), {code: 'BRANCH_FORBIDDEN'}); assert.equal(tx.calls.length, 0);
});
test('own employee receives only own rows and own totals even without an explicit employee filter', async () => {
  const tx = transaction({amount: '17000'});
  tx.data.payroll_lines[0].amount_minor = '10000';
  tx.data.payroll_lines.push(record('31', {payroll_run_id: '20', employee_id: '8', branch_id: '2', amount_minor: '7000'}));
  const own = {...actor, access: {...actor.access, allEmployees: false, ownEmployeeOnly: true}};
  const result = await readPayrollOverview(tx, own, query);
  assert.deepEqual(result.rows.map(row => row.employeeId), ['7']); assert.equal(result.totals.accruedMinor, '10000');
  assert.doesNotMatch(JSON.stringify(result), /Второй|17000|7000/);
  await assert.rejects(readPayrollOverview(tx, own, {...query, employeeId: '8'}), {code: 'EMPLOYEE_FORBIDDEN'});
});
test('unassigned and unselected branches never contribute to rows or totals', async () => {
  const tx = transaction({amount: '15000'}); tx.data.payroll_lines[0].amount_minor = '10000';
  tx.data.payroll_lines.push(record('31', {payroll_run_id: '20', employee_id: '8', branch_id: '3', amount_minor: '5000'}));
  tx.data.payroll_runs[0].policy_versions_json.scope.branchIds.push('3');
  assert.equal((await readPayrollOverview(tx, actor, query)).totals.accruedMinor, '10000');
  const both = {...actor, branches: ['2', '3']};
  assert.equal((await readPayrollOverview(tx, both, {...query, branchId: '3'})).totals.accruedMinor, '5000');
});
test('invalid dates and views fail before a facts query, and partial saved periods do not become daily earnings', async () => {
  for (const patch of [{dateFrom: '2026-02-29'}, {dateTo: '2026-08-31'}, {dateFrom: '2026-09-01T00:00:00Z'}, {view: 'all'}, {view: 'day'}]) {
    const tx = transaction(); await assert.rejects(readPayrollOverview(tx, actor, {...query, ...patch}), {code: 'INVALID_DATE_RANGE'}); assert.equal(tx.calls.length, 0);
  }
  const daily = await readPayrollOverview(transaction(), actor, {...query, view: 'day', dateFrom: '2026-09-12', dateTo: '2026-09-12'});
  assert.deepEqual(daily.rows, []); assert.equal(daily.totals, null); assert.equal(daily.coverage.complete, false);
  assert.ok(daily.issues.some(issue => issue.code === 'PARTIAL_PAYROLL_PERIOD'));
});
test('inconsistent expense amounts, missing/duplicate movements and wrong periods fail closed', async () => {
  for (const mode of ['amount', 'missing', 'duplicate', 'kind', 'period', 'branch']) {
    const tx = transaction(); payout(tx);
    if (mode === 'amount') tx.data.money_movements[0].amount_minor = '3999';
    if (mode === 'missing') tx.data.money_movements = [];
    if (mode === 'duplicate') tx.data.money_movements.push({...tx.data.money_movements[0], recordID: '141'});
    if (mode === 'kind') tx.data.money_movements[0].kind = 'receipt';
    if (mode === 'period') tx.data.expenses[0].payroll_period_id = '11';
    if (mode === 'branch') tx.data.money_movements[0].cash_branch_id = '3';
    await assert.rejects(readPayrollOverview(tx, {...actor, branches: ['2', '3']}, {...query, branchId: '2'}), {code: mode === 'period' ? 'PAYROLL_PAYOUT_PERIOD_MISMATCH' : 'PAYROLL_PAYOUT_RECONCILIATION_REQUIRED'});
  }
});
test('multi-branch accruals do not assign a cash payment arbitrarily to one branch', async () => {
  const tx = transaction({amount: '15000'}); tx.data.payroll_lines[0].amount_minor = '10000';
  tx.data.payroll_lines.push(record('31', {payroll_run_id: '20', employee_id: '7', branch_id: '3', amount_minor: '5000'})); payout(tx);
  tx.data.payroll_runs[0].policy_versions_json.scope.branchIds.push('3');
  const result = await readPayrollOverview(tx, {...actor, branches: ['2', '3']}, query);
  assert.equal(result.totals, null); assert.deepEqual(result.rows, []);
  assert.ok(result.issues.some(issue => issue.code === 'PAYROLL_PAYOUT_BRANCH_ALLOCATION_REQUIRED'));
});
test('missing payroll sources and missing adjustment module stay incomplete with absent totals', async () => {
  for (const options of [{includePeriod: false}, {adjustmentModule: false}]) {
    const result = await readPayrollOverview(transaction(options), actor, query);
    assert.equal(result.coverage.complete, false); assert.equal(result.totals, null); assert.deepEqual(result.rows, []);
  }
});
test('reads beyond a batch with keyset pagination and validates the full saved run', async () => {
  const tx = transaction({amount: '600'});
  tx.data.payroll_lines = Array.from({length: 600}, (_, index) => record(String(1000 + index), {payroll_run_id: '20', employee_id: '7', branch_id: '2', amount_minor: '1'}));
  const result = await readPayrollOverview(tx, actor, query);
  assert.equal(result.totals.accruedMinor, '600');
  const calls = tx.calls.filter(call => call.sql.includes('mock_payroll_lines'));
  assert.equal(calls.length, 3); assert.deepEqual(calls.map(call => call.args[3]), ['0', '1255', '1511']);
  tx.data.payroll_runs[0].total_minor = '599';
  await assert.rejects(readPayrollOverview(tx, actor, query), {code: 'PAYROLL_LINES_MISMATCH'});
});
test('future source adapter receives exact own scope without hidden query parameters', async () => {
  const own = {...actor, access: {...actor.access, allEmployees: false, ownEmployeeOnly: true}};
  const result = await readPayrollOverview(transaction({includePeriod: false}), own, {...query, source_json: 'ignored'}, {
    calculateSourceOverview(_tx, passedActor, scope) { assert.equal(passedActor, own); assert.deepEqual(scope, {...query, branchId: null, employeeId: '7'}); return {rows: [], totals: null, coverage: {complete: false}, issues: []}; },
  });
  assert.equal(result.totals, null);
});

test('a partial employee/branch run and missing dates never report complete salary coverage', async () => {
  const tx = transaction();
  const broader = {...actor, branches: ['2', '3']};
  assert.ok((await readPayrollOverview(tx, broader, query)).issues.some(issue => issue.code === 'PAYROLL_RUN_SCOPE_INCOMPLETE'));
  tx.data.payroll_runs[0].policy_versions_json.scope.employeeIds = ['7'];
  assert.equal((await readPayrollOverview(tx, actor, query)).totals, null);
  assert.equal((await readPayrollOverview(tx, actor, {...query, employeeId: '7'})).coverage.complete, true);
  tx.data.payroll_runs[0].policy_versions_json.scope.employeeIds = null;
  tx.data.payroll_periods[0].period_to = '2026-09-15';
  assert.ok((await readPayrollOverview(tx, actor, query)).issues.some(issue => issue.code === 'PAYROLL_PERIOD_COVERAGE_INCOMPLETE'));
});
test('a salary paid from an unavailable cash branch cannot silently become unpaid', async () => {
  const tx = transaction(); payout(tx, {branch: '3'});
  const result = await readPayrollOverview(tx, actor, query);
  assert.equal(result.totals, null);
  assert.ok(result.issues.some(issue => issue.code === 'PAYROLL_PAYOUT_SCOPE_INCOMPLETE'));
});
test('frozen prior-line corrections and confirmed source payments retain signed exact meaning', async () => {
  const tx = transaction({amount: '9800'}); tx.data.payroll_lines[0].amount_minor = '10000';
  tx.data.payroll_lines.push(record('31', {payroll_run_id: '20', employee_id: '7', branch_id: '2', amount_minor: '-200', adjusts_line_id: '999'}));
  tx.data.payroll_adjustments.push(record('200', {employee_id: '7', branch_id: '2', kind: 'source_payment', amount_minor: '3000', occurred_at: '2026-09-01T00:15:00+03:00', state: 'confirmed', source_hash: 'a'.repeat(64)}));
  tx.data.payroll_adjustments.push(record('201', {employee_id: '7', branch_id: '2', kind: 'opening_balance', amount_minor: '101', occurred_at: '2026-09-12T00:00:00Z', state: 'confirmed', source_hash: 'b'.repeat(64)}));
  const result = await readPayrollOverview(tx, actor, query);
  assert.deepEqual(result.totals, {accruedMinor: '10000', adjustmentsMinor: '-99', paidMinor: '3000', remainingMinor: '6901'});
  delete tx.data.payroll_adjustments[0].source_hash;
  await assert.rejects(readPayrollOverview(tx, actor, query), {code: 'PAYROLL_SOURCE_PROOF_REQUIRED'});
});

test('payout readiness is restricted to complete native single-branch accruals without external settlement facts', async()=>{
  const tx=transaction();
  let result=await readPayrollOverview(tx,actor,query);
  assert.equal(result.coverage.payoutReady,true);assert.equal(result.rows[0].payoutReady,true);
  tx.data.payroll_adjustments.push(record('200',{employee_id:'7',branch_id:'2',kind:'bonus',amount_minor:'100',occurred_at:'2026-09-12T00:00:00Z',state:'confirmed'}));
  result=await readPayrollOverview(tx,actor,query);
  assert.equal(result.coverage.payoutReady,false);assert.equal(result.rows[0].payoutReady,false);
  tx.data.payroll_adjustments=[];
  tx.data.payroll_lines.push(record('31',{payroll_run_id:'20',employee_id:'7',branch_id:'3',amount_minor:'500',parameters_snapshot_json:{}}));
  tx.data.payroll_runs[0].total_minor='10500';
  result=await readPayrollOverview(tx,actor,query);
  assert.equal(result.rows[0].payoutReady,false);
});

test('settlements keep a saved period and a separate source interval without a combined total', async () => {
  const tx=transaction(); tx.data.payroll_periods[0].period_to='2026-09-10';
  const calls=[];
  const result=await readPayrollOverview(tx,actor,{...query,view:'settlements'},{calculateSourceOverview:async (_tx,_actor,part)=>{
    calls.push(part); return {rows:[{employeeId:'7',employeeName:'Первый сотрудник',branchId:'2',state:'source',sourceMinor:'500',accruedMinor:null,adjustmentsMinor:null,paidMinor:null,remainingMinor:null}],totals:null,issues:[],coverage:{complete:false,ruleState:'source_current'},capturedAt:new Date().toISOString()};
  }});
  assert.deepEqual(calls.map(({dateFrom,dateTo})=>[dateFrom,dateTo]),[['2026-09-11','2026-09-30']]);
  assert.deepEqual(result.rows.map(r=>[r.segmentProvenance,r.segmentDateFrom,r.segmentDateTo,r.accruedMinor,r.sourceMinor]),[
    ['ledger','2026-09-01','2026-09-10','10000',undefined],['yclients','2026-09-11','2026-09-30',null,'500']]);
  assert.equal(result.totals,null);assert.equal(result.coverage.segmented,true);assert.equal(result.coverage.payoutReady,false);
});
test('unready reserved period is never sent to the source adapter', async () => {
  const tx=transaction(); tx.data.payroll_periods[0].period_to='2026-09-10'; delete tx.data.payroll_periods[0].active_run_id;
  const calls=[]; const result=await readPayrollOverview(tx,actor,{...query,view:'settlements'},{calculateSourceOverview:async (_tx,_actor,q)=>{
    calls.push([q.dateFrom,q.dateTo]); return {rows:[],totals:null,issues:[],coverage:{complete:false},capturedAt:new Date().toISOString()};
  }});
  assert.deepEqual(calls,[['2026-09-11','2026-09-30']]); assert.ok(result.issues.some(i=>i.code==='PAYROLL_RUN_MISSING')); assert.equal(result.totals,null);
});
test('partial ledger without dated lines cannot be allocated while a separate source slice remains visible', async () => {
  const tx=transaction(); tx.data.payroll_periods[0].period_from='2026-08-20'; tx.data.payroll_periods[0].period_to='2026-09-10';
  const result=await readPayrollOverview(tx,actor,{...query,view:'settlements'},{calculateSourceOverview:async()=>({rows:[{employeeId:'7',employeeName:'Первый сотрудник',branchId:'2',state:'source',sourceMinor:'500',accruedMinor:null,adjustmentsMinor:null,paidMinor:null,remainingMinor:null}],totals:null,issues:[],coverage:{complete:false},capturedAt:new Date().toISOString()})});
  assert.equal(result.rows.length,1); assert.equal(result.rows[0].sourceMinor,'500'); assert.ok(result.issues.some(i=>i.code==='PARTIAL_PAYROLL_PERIOD')); assert.equal(result.totals,null);
});
test('a missing run reserves its entire period and cannot be replaced by source preview',async()=>{
  const tx=transaction(); delete tx.data.payroll_periods[0].active_run_id; let invoked=false;
  const result=await readPayrollOverview(tx,actor,{...query,view:'settlements'},{calculateSourceOverview:async()=>{invoked=true;throw new Error('reserved');}});
  assert.equal(invoked,false);assert.ok(result.issues.some(i=>i.code==='PAYROLL_RUN_MISSING'));assert.equal(result.totals,null);
});
test('unmatched confirmed adjustment is preserved and does not imply known payments',async()=>{
  const tx=transaction({includePeriod:false});
  tx.data.payroll_adjustments.push(record('200',{employee_id:'7',branch_id:'2',kind:'bonus',amount_minor:'100',occurred_at:'2026-09-12T00:00:00Z',state:'confirmed'}));
  const result=await readPayrollOverview(tx,actor,query,{calculateSourceOverview:async()=>({rows:[{employeeId:'7',branchId:'2',employeeName:'Первый сотрудник',accruedMinor:'1000',adjustmentsMinor:null,paidMinor:null,remainingMinor:null}],totals:{accruedMinor:'1000',adjustmentsMinor:'0',paidMinor:'0',remainingMinor:'1000'},issues:[],coverage:{complete:true},capturedAt:new Date().toISOString()})});
  assert.ok(result.issues.some(i=>i.code==='PAYROLL_ADJUSTMENT_PERIOD_REQUIRED'));
  assert.deepEqual(result.totals,{accruedMinor:'1000',adjustmentsMinor:null,paidMinor:null,remainingMinor:null}); assert.equal(result.coverage.complete,false);
});
