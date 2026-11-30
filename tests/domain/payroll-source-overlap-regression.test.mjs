import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture, row} from './payroll-crm-fixture.mjs';
import {buildPayrollPlan,previewCrmPayroll} from '../../modules/domain/reporting/reporting.mjs';
import {digest} from '../../modules/domain/store.mjs';

const emptyFactsHash = digest({format:'payroll-preview-facts.v1',facts:[]});
const snapshot = () => row('900',{status:'source',branch_id:'20',period_from:'2026-10-02',period_to:'2026-10-15',
  coverage_json:{sourceReportedTotalsOnly:true,complete:false,verified:false,factsHash:emptyFactsHash,
    employeeControls:[{employeeId:'30',totalMinor:'99999999'}]}});
const request = {periodFrom:'2026-10-02',periodTo:'2026-10-15',branchIds:['20'],employeeIds:['30']};
const actor = {id:'10',networkId:'1',superuser:true,branches:['20']};
async function setup() {
  const f = await fixture(); f.goods();
  f.data.payroll_source_snapshots = [snapshot()]; f.data.payroll_source_facts = [];
  const tx = {networkId:'1',async list(handle,{where={}}={}) {
    return (f.data[handle]??[]).filter(record=>Object.entries(where).every(([key,value])=>record[key]===value));
  },create(){throw Error('unexpected write');},update(){throw Error('unexpected write');}};
  return {f,tx};
}

test('verified-empty totals-only observation permits CRM facts without adding source controls',async()=>{
  const {tx}=await setup(); const result=await previewCrmPayroll(tx,actor,request);
  assert.equal(result.total_minor,'500'); assert.equal(result.lines.length,1);
  assert.equal(result.lines[0].source_entity,'sale_items');
});

test('a declared empty snapshot with actual facts remains protected',async()=>{
  const {f,tx}=await setup(); f.data.payroll_source_facts.push(row('901',{snapshot_id:'900'}));
  await assert.rejects(previewCrmPayroll(tx,actor,request),{code:'PAYROLL_SOURCE_OVERLAP'});
});

test('an absent fact inventory cannot establish an empty source',async()=>{
  const {tx}=await setup(); const result=await previewCrmPayroll(tx,actor,request);
  delete result.source.payroll_source_facts;
  assert.throws(()=>buildPayrollPlan(result.source,{period_from:request.periodFrom,period_to:request.periodTo},request,['20']),{code:'PAYROLL_SOURCE_OVERLAP'});
});

test('primary, verified and malformed totals snapshots remain protected',async()=>{
  for(const mutate of [
    s=>{s.coverage_json.sourceReportedTotalsOnly=false;},
    s=>{s.coverage_json.factsHash='f'.repeat(64);},
    s=>{s.coverage_json.complete=true;},
    s=>{s.coverage_json.verified=true;},
    s=>{s.status='verified';},
    s=>{s.coverage_json.scope={format:'payroll-employee-scope.v1',kind:'employee',employeeId:'30',sourceEmployeeId:'600',baseSnapshotId:'999',baseSnapshotRevision:1,baseSnapshotHash:'a'.repeat(64)};s.coverage_json.employeeControls[0].sourceEmployeeId='600';},
  ]) {
    const {f,tx}=await setup(); mutate(f.data.payroll_source_snapshots[0]);
    await assert.rejects(previewCrmPayroll(tx,actor,request),{code:'PAYROLL_SOURCE_OVERLAP'});
  }
});

test('a totals observation never hides a competing primary snapshot',async()=>{
  const {f,tx}=await setup(); const primary=snapshot();primary.recordID='902';primary.coverage_json.sourceReportedTotalsOnly=false;
  f.data.payroll_source_snapshots.push(primary);
  await assert.rejects(previewCrmPayroll(tx,actor,request),{code:'PAYROLL_SOURCE_OVERLAP'});
});

test('primary snapshots outside the employee, branch or date remain outside the guard',async()=>{
  for(const mutate of [
    s=>{s.branch_id='21';},
    s=>{s.period_from='2026-10-16';s.period_to='2026-10-20';},
    s=>{s.coverage_json.employeeControls=[{employeeId:'31'}];},
  ]) {
    const {f,tx}=await setup(); const primary=snapshot(); primary.coverage_json.sourceReportedTotalsOnly=false;mutate(primary);
    f.data.payroll_source_snapshots=[primary];
    assert.equal((await previewCrmPayroll(tx,actor,request)).total_minor,'500');
  }
});
test('comparison controls permit a read but cannot authorize an incomplete saved run',async()=>{
  const {f,tx}=await setup();const result=await previewCrmPayroll(tx,actor,request);
  result.source.motivation_schemes=f.data.motivation_schemes;
  assert.ok(result.issues.some(issue=>issue.code==='PAYROLL_HISTORY_COVERAGE_UNCONFIRMED'));
  assert.throws(()=>buildPayrollPlan(result.source,{period_from:request.periodFrom,period_to:request.periodTo},request,['20']),{code:'PAYROLL_HISTORY_COVERAGE_UNCONFIRMED'});
});
