import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {Database} from '../../modules/domain/store.mjs';
import {ROOT} from '../../modules/domain/config.mjs';
import {previewCrmPayroll,reportingHandlers} from '../../modules/domain/reporting/reporting.mjs';
import {readPayrollOverview} from '../../modules/domain/payroll/payroll-overview.mjs';
import {readCurrentPayrollPreview} from '../../modules/domain/payroll/payroll-crm-preview.mjs';
import {setupPayrollCrm} from '../domain/payroll-crm-live-fixture.mjs';
import {Engine} from '../../modules/domain/engine.mjs';
import {randomUUID} from 'node:crypto';
import {financeHandlers} from '../../modules/domain/finance/finance.mjs';

test('local TEST: new booked/completed service and posted goods sale -> preview -> native accrual -> daily read -> close, all rolled back',
  {skip:process.env.EPILANIYA_LIVE_TESTS!=='1'},async()=>{
  const fixture=JSON.parse(fs.readFileSync(`${ROOT}/.runtime/test-fixture.json`)),db=new Database(),rollback=Symbol('synthetic rollback');
  const url=new URL(db.dsn);assert.ok(['127.0.0.1','localhost'].includes(url.hostname),'local TEST only');
  let summary;
  try{await assert.rejects(db.transaction(async tx=>{
    const f=await setupPayrollCrm(tx,fixture),query={networkId:fixture.networkId,branchId:fixture.branchA,employeeId:f.employee.recordID,dateFrom:f.request.periodFrom,dateTo:f.request.periodTo,view:'period'};
    const preview=await previewCrmPayroll(tx,f.actor,f.request);assert.equal(preview.total_minor,'1500');
    const live=await readCurrentPayrollPreview(tx,f.actor,query);assert.equal(live.totals.accruedMinor,'1500');assert.equal(live.coverage.calculationReady,true);
    const engine=new Engine({transaction:fn=>fn(tx)},reportingHandlers),key=`test-payroll-${randomUUID()}`;
    const execution=await engine.execute('WF-22',fixture.adminId,f.request,key);assert.equal(execution.status,200,JSON.stringify(execution.body.error));
    const saved=execution.body.result;assert.equal(saved.total_minor,'1500');assert.equal(saved.lines.length,2);
    const repeated=await engine.execute('WF-22',fixture.adminId,f.request,key);assert.equal(repeated.replayed,true);assert.equal(repeated.body.operationId,execution.body.operationId);
    assert.equal(saved.run.policy_versions_json.scope.dailyLines,true);
    const persisted=await tx.get('payroll_lines',saved.lines[0].recordID);assert.equal(persisted.component_id,undefined);assert.equal(persisted.parameters_snapshot_json.rule.rule_json.format,'yclients_v1');
    const {recordID,module,network_id,revision,createdAt,updatedAt,ownedBy,_branchIds,...basis}=saved.lines[0];
    await assert.rejects(tx.create('payroll_lines',{...basis,parameters_snapshot_json:{}}),{code:'PAYROLL_BASIS_REQUIRED'});
    const day=await readPayrollOverview(tx,f.actor,{...query,dateFrom:f.serviceDay,dateTo:f.serviceDay,view:'day'});assert.equal(day.totals.accruedMinor,'1000');assert.equal(day.totals.paidMinor,null);
    const next=await readPayrollOverview(tx,f.actor,{...query,dateFrom:f.goodsDay,dateTo:f.goodsDay,view:'day'});assert.equal(next.totals.accruedMinor,'500');
    const nextClient=await tx.create('clients',{full_name:'TEST новая продажа для пересчёта',active:true,first_source_id:fixture.channelId,personal_discount_bps:'0'});
    await financeHandlers['WF-08'](tx,f.actor,{number:`TEST-PAY-NEW-${randomUUID()}`,branchId:fixture.branchA,clientId:nextClient.recordID,sellerId:f.employee.recordID,sourceId:fixture.channelId,
      soldAt:new Date().toISOString(),salesPolicyId:fixture.salesPolicyId,accountingPolicyId:fixture.accountingPolicyId,items:[{kind:'retail',retailItemId:f.retail.recordID,quantity:'1'}]});
    await assert.rejects(reportingHandlers['WF-23'](tx,f.actor,{periodId:saved.period.recordID,runId:saved.run.recordID,confirmScope:true}),{code:'PAYROLL_SOURCE_CHANGED'});
    const recalculated=await reportingHandlers['WF-22'](tx,f.actor,f.request);assert.equal(recalculated.total_minor,'2000');assert.equal(recalculated.run.supersedes_id,saved.run.recordID);
    assert.equal((await tx.get('payroll_runs',saved.run.recordID)).total_minor,'1500');
    const closed=await reportingHandlers['WF-23'](tx,f.actor,{periodId:recalculated.period.recordID,runId:recalculated.run.recordID,confirmScope:true});assert.equal(closed.period.state,'closed');
    summary={previewMinor:preview.total_minor,savedMinor:saved.total_minor,serviceDayMinor:day.totals.accruedMinor,goodsDayMinor:next.totals.accruedMinor,recalculatedMinor:recalculated.total_minor,staleCloseBlocked:true,closed:closed.period.state};throw rollback;
  },{actorId:fixture.adminId,networkId:fixture.networkId,isolation:'repeatable read'}),e=>e===rollback);
  assert.equal(summary.savedMinor,'1500');console.log(JSON.stringify({...summary,rolledBack:true}));}finally{await db.close();}
});
