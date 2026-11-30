import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture, row} from './source-facts-fixture.mjs';
import {readYclientsPayrollPreview, payrollPreviewFactsHash} from '../../modules/domain/payroll/payroll-source-preview.mjs';
import {readCurrentPayrollPreview} from '../../modules/domain/payroll/payroll-crm-preview.mjs';
import {readPayrollOverview} from '../../modules/domain/payroll/payroll-overview.mjs';
import {definitions} from '../../modules/domain/config.mjs';
import {payrollEmployeeBaselineHash} from '../../modules/domain/payroll/payroll-source-scope.mjs';

function snapshot(id, from, values) {
  const days = values.map((value, index) => ({workDate: `${from.slice(0,8)}${String(Number(from.slice(-2)) + index).padStart(2, '0')}`, totalMinor: String(value)}));
  const to = days.at(-1).workDate;
  return row(id, {branch_id:'2', source_tenant:'200', period_from:from, period_to:to, timezone:'Europe/Moscow', captured_at:'2026-12-01T00:00:00Z', source_hash:'a'.repeat(64), status:'source',
    coverage_json:{sourceTenant:'200', dateFrom:from, dateTo:to, verified:false, complete:false, sourceReportedTotalsOnly:true, factsHash:payrollPreviewFactsHash([]), employeeControls:[{employeeId:'7',sourceEmployeeId:'600',totalMinor:String(values.reduce((a,b)=>a+b,0))}], dailyControls:{format:'payroll-daily-controls.v1',sourceTenant:'200',dateFrom:from,dateTo:to,employees:[{employeeId:'7',sourceEmployeeId:'600',days}]}}});
}
const query = {networkId:'1', branchId:'2', employeeId:'7', dateFrom:'2026-10-02',dateTo:'2026-10-05',view:'settlements'};
test('adjacent daily source slices return only the requested days', async () => {
  const f=fixture(); f.data.payroll_source_snapshots.push(snapshot('5000','2026-10-01',[100,200,300]),snapshot('5001','2026-10-04',[400,500,600]));
  f.data.payroll_periods=[]; f.data.payroll_adjustments=[];
  const module=f.tx.module.bind(f.tx); f.tx.module=handle=>({...module(handle),definition:definitions[handle]});
  const result=await readYclientsPayrollPreview(f.tx,f.actor,query);
  assert.equal(result.rows.reduce((sum,row)=>sum+BigInt(row.sourceMinor ?? '0'),0n),1400n);
  assert.ok(result.rows.every(row=>row.accruedMinor===null && row.paidMinor===null && row.remainingMinor===null));
});
test('month preserves the available daily slice and reports dates after capture', async () => {
  const f=fixture(); f.data.payroll_source_snapshots.push(snapshot('5000','2026-10-01',[100,200,300]));
  const result=await readYclientsPayrollPreview(f.tx,f.actor,{...query,dateFrom:'2026-10-01',dateTo:'2026-10-31'});
  assert.equal(result.rows[0].sourceMinor,'600');
  assert.equal(result.rows[0].calculationDateTo,'2026-10-03');
  assert.ok(result.issues.some(issue=>issue.code==='SOURCE_RANGE_INCOMPLETE' && issue.message.includes('2026-10-04') && issue.message.includes('2026-10-31')));
  assert.equal(result.totals,null);
});
test('overlapping daily slices are ambiguous and never summed', async () => {
  const f=fixture(); f.data.payroll_source_snapshots.push(snapshot('5000','2026-10-01',[100,200,300]),snapshot('5001','2026-10-03',[400,500,600]));
  const result=await readYclientsPayrollPreview(f.tx,f.actor,query);
  assert.deepEqual(result.rows,[]);
  assert.ok(result.issues.some(issue=>issue.code==='SOURCE_SNAPSHOT_AMBIGUOUS'));
});
test('daily controls slice one snapshot for one, ten, twenty and all days', async () => {
  const f=fixture(); f.data.payroll_source_snapshots.push(snapshot('5000','2026-10-01',Array(31).fill(100)));
  for (const days of [1,10,20,31]) {
    const result=await readYclientsPayrollPreview(f.tx,f.actor,{...query,dateFrom:'2026-10-01',dateTo:`2026-10-${String(days).padStart(2,'0')}`});
    assert.equal(result.rows[0].sourceMinor,String(days*100));
    assert.equal(result.rows[0].accruedMinor,null); assert.equal(result.rows[0].paidMinor,null); assert.equal(result.rows[0].remainingMinor,null);
  }
});
test('employee and branch filters and network rights remain enforced', async () => {
  const f=fixture(); f.data.payroll_source_snapshots.push(snapshot('5000','2026-10-01',[100,200,300]),snapshot('5001','2026-10-04',[400,500,600]));
  assert.equal((await readYclientsPayrollPreview(f.tx,f.actor,query)).rows.length,2);
  await assert.rejects(readYclientsPayrollPreview(f.tx,f.actor,{...query,networkId:'9'}),{code:'NETWORK_FORBIDDEN'});
  await assert.rejects(readYclientsPayrollPreview(f.tx,f.actor,{...query,branchId:'3'}),{code:'BRANCH_FORBIDDEN'});
});

function scopedPair(branchId, from='2026-10-01', days=14) {
  const baseline=snapshot('7100',from,Array(days).fill(100));
  baseline.branch_id=branchId;
  const scoped=structuredClone(baseline);
  scoped.recordID='7101';
  scoped.coverage_json.scope={format:'payroll-employee-scope.v1',kind:'employee',employeeId:'7',sourceEmployeeId:'600',baseSnapshotId:baseline.recordID,baseSnapshotRevision:baseline.revision,baseSnapshotHash:payrollEmployeeBaselineHash(baseline,[])};
  return [baseline,scoped];
}
test('unrelated scoped snapshots cannot hide disjoint daily controls in a selected branch or network', async () => {
  for (const network of [false,true]) {
    const f=fixture(); f.actor.branches.push('3'); f.data.branches.push(row('3',{active:true,timezone:'Europe/Moscow'}));
    f.data.payroll_source_snapshots.push(...scopedPair('3'),snapshot('5000','2026-10-01',[100,200,300]),snapshot('5001','2026-10-04',[400,500,600]));
    const result=await readYclientsPayrollPreview(f.tx,f.actor,network?{...query,branchId:null}:query);
    assert.equal(result.rows.filter(r=>r.branchId==='2').reduce((sum,r)=>sum+BigInt(r.sourceMinor ?? '0'),0n),1400n);
  }
});
test('old scoped snapshot in the same branch does not hide later disjoint daily controls', async () => {
  const f=fixture(); f.data.payroll_source_snapshots.push(...scopedPair('2'),snapshot('5000','2026-10-16',[100,200,300]),snapshot('5001','2026-10-19',[400,500,600]));
  const result=await readYclientsPayrollPreview(f.tx,f.actor,{...query,dateFrom:'2026-10-17',dateTo:'2026-10-20'});
  assert.equal(result.rows.reduce((sum,r)=>sum+BigInt(r.sourceMinor ?? '0'),0n),1400n);
});
test('relevant scope is selected and all unrelated scope integrity remains checked', async () => {
  const f=fixture(); const [baseline,scoped]=scopedPair('2');
  f.data.payroll_source_snapshots.push(baseline,scoped);
  const result=await readYclientsPayrollPreview(f.tx,f.actor,{...query,dateFrom:'2026-10-01',dateTo:'2026-10-14'});
  assert.equal(result.rows[0].sourceMinor,'1400');
  baseline.revision=2;
  await assert.rejects(readYclientsPayrollPreview(f.tx,f.actor,{...query,dateFrom:'2026-11-01',dateTo:'2026-11-02'}),{code:'PAYROLL_EMPLOYEE_BASELINE_CHANGED'});
});
test('whole aggregate source slice stays visible in a longer month, without daily controls', async () => {
  const f=fixture(); const aggregate=snapshot('5000','2026-11-01',Array(10).fill(100)); delete aggregate.coverage_json.dailyControls;
  f.data.payroll_source_snapshots.push(aggregate);
  const result=await readYclientsPayrollPreview(f.tx,f.actor,{...query,dateFrom:'2026-11-01',dateTo:'2026-11-30'});
  assert.equal(result.rows[0].sourceMinor,'1000');assert.equal(result.rows[0].calculationDateTo,'2026-11-10');
  assert.ok(result.issues.some(i=>i.code==='SOURCE_RANGE_INCOMPLETE' && i.message.includes('2026-11-11') && i.message.includes('2026-11-30')));
  assert.equal(result.rows[0].accruedMinor,null);assert.equal(result.totals,null);
});
test('an aggregate cannot be divided to answer a part of its period', async () => {
  const f=fixture();const aggregate=snapshot('5000','2026-10-01',Array(10).fill(100));delete aggregate.coverage_json.dailyControls;f.data.payroll_source_snapshots.push(aggregate);
  const result=await readYclientsPayrollPreview(f.tx,f.actor,{...query,dateFrom:'2026-10-02',dateTo:'2026-10-05'});
  assert.equal(result.rows[0].sourceMinor,null);assert.equal(result.rows[0].accruedMinor,null);assert.equal(result.totals,null);
});
test('sparse observed days stay separate and unknown days stay uncovered', async () => {
  const f=fixture(); f.data.payroll_source_snapshots.push(snapshot('5000','2026-10-01',[100]),snapshot('5001','2026-10-03',[300]),snapshot('5002','2026-10-05',[500]));
  const result=await readYclientsPayrollPreview(f.tx,f.actor,{...query,dateFrom:'2026-10-01',dateTo:'2026-10-05'});
  assert.deepEqual(result.rows.map(r=>r.sourceMinor),['100','300','500']);
  assert.equal(result.issues.filter(i=>i.code==='SOURCE_RANGE_INCOMPLETE').length,2); assert.equal(result.totals,null);
});
test('an applicable scoped snapshot is resolved within its baseline while an adjacent slice remains visible', async () => {
  const f=fixture(); const [baseline,scoped]=scopedPair('2','2026-10-01',3);
  f.data.payroll_source_snapshots.push(baseline,scoped,snapshot('5001','2026-10-04',[400,500,600]));
  const result=await readYclientsPayrollPreview(f.tx,f.actor,query);
  assert.equal(result.rows.reduce((sum,r)=>sum+BigInt(r.sourceMinor ?? '0'),0n),1100n);
  assert.deepEqual(result.rows.map(r=>r.sourceMinor),['200','900']);
});
test('a scope beginning inside a slice never falls back to a stale baseline', async () => {
  for (const employeeId of ['7',null]) {
    const f=fixture();const [baseline,scoped]=scopedPair('2','2026-10-01',10);
    scoped.period_from='2026-10-05'; scoped.coverage_json.dateFrom='2026-10-05';
    f.data.payroll_source_snapshots.push(baseline,scoped,snapshot('5001','2026-10-11',[100,100,100,100,100]));
    const result=await readYclientsPayrollPreview(f.tx,f.actor,{...query,employeeId,dateFrom:'2026-10-01',dateTo:'2026-10-15'});
    assert.deepEqual(result.rows.map(r=>r.sourceMinor),['500']);
    assert.ok(result.issues.some(i=>i.code==='SOURCE_EMPLOYEE_SCOPE_BOUNDARY'));
  }
});
