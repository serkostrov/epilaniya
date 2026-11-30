import test from 'node:test';
import assert from 'node:assert/strict';
import {payoutPayroll} from '../../modules/domain/payroll/payroll-payout.mjs';

const actor={id:'900',networkId:'1',branches:['2'],superuser:false,employeeId:'7',access:{operations:['payroll_payout'],allBranches:false,allEmployees:true}};

class MemoryTx{
 constructor({periodState='closed',activeRunId='20',runState='succeeded',runPeriodId='10',cash='100000',categoryPayroll=true}={}){
  this.networkId='1';this.operationId='op-12345678';this.next='100';
  this.data={
   payroll_periods:[{recordID:'10',network_id:'1',period_from:'2026-08-01',period_to:'2026-08-31',state:periodState,active_run_id:activeRunId}],
   payroll_runs:[{recordID:'20',network_id:'1',period_id:runPeriodId,state:runState,total_minor:'10000',policy_versions_json:{scope:{branchIds:['2']}}}],
   payroll_lines:[{recordID:'30',network_id:'1',payroll_run_id:'20',employee_id:'7',branch_id:'2',amount_minor:'7000'},{recordID:'31',network_id:'1',payroll_run_id:'20',employee_id:'8',branch_id:'2',amount_minor:'3000'}],
   employees:[{recordID:'7',network_id:'1',status:'active',full_name:'Сотрудник'},{recordID:'9',network_id:'1',status:'active',full_name:'Без начисления'}],
   cash_accounts:[{recordID:'40',network_id:'1',branch_id:'2',currency:'RUB',active:true,opening_balance_minor:String(cash),opening_balance_at:'2026-08-31T00:00:00.000Z'}],
   networks:[{recordID:'1',base_currency:'RUB'}],
   branches:[{recordID:'2',network_id:'1',timezone:'Europe/Moscow'}],
   finance_categories:[{recordID:'50',network_id:'1',kind:'expense',active:true,is_payroll:categoryPayroll,requires_channel:false}],
   expenses:[],money_movements:[],payroll_adjustments:[],
  };
 }
 async lock(){}
 async get(handle,id){const value=this.data[handle].find(row=>row.recordID===String(id));if(!value)throw Object.assign(new Error('missing'),{code:'NOT_FOUND'});return value;}
 async list(handle,{where={}}={}){return this.data[handle].filter(row=>Object.entries(where).every(([key,value])=>String(row[key])===String(value)));}
 async create(handle,data){const row={recordID:String(++this.next),network_id:this.networkId,...data};this.data[handle].push(row);return row;}
}

const payoutRequest=(overrides={})=>({periodId:'10',runId:'20',employeeId:'7',cashAccountId:'40',categoryId:'50',amountMinor:'4000',occurredAt:'2026-09-10T10:00:00.000Z',...overrides});

test('rejects a near-future payout without posting an expense or cash movement',async()=>{
 const tx=new MemoryTx();
 await assert.rejects(payoutPayroll(tx,actor,payoutRequest({occurredAt:new Date(Date.now()+30000).toISOString()})),e=>e.code==='FUTURE_POSTING_FORBIDDEN');
 assert.equal(tx.data.expenses.length,0);assert.equal(tx.data.money_movements.length,0);
});

test('rejects a payout in a closed period using the cash branch local day',async()=>{
 const tx=new MemoryTx();tx.data.payroll_periods.push({recordID:'11',network_id:'1',period_from:'2026-10-01',period_to:'2026-10-31',state:'closed'});
 await assert.rejects(payoutPayroll(tx,actor,payoutRequest({occurredAt:'2026-10-01T01:00:00+03:00'})),e=>e.code==='PERIOD_CLOSED');
 assert.equal(tx.data.expenses.length,0);assert.equal(tx.data.money_movements.length,0);
});

test('posts a partial salary payment as a linked expense and outgoing cash movement',async()=>{
 const tx=new MemoryTx();const result=await payoutPayroll(tx,actor,payoutRequest());
 assert.equal(result.payableMinor,'7000');assert.equal(result.previouslyPaidMinor,'0');assert.equal(result.paidMinor,'4000');assert.equal(result.remainingMinor,'3000');
 assert.equal(tx.data.expenses.length,1);assert.equal(tx.data.money_movements.length,1);
 assert.equal(result.expense.amount_minor,'4000');assert.equal(result.expense.payroll_period_id,'10');assert.equal(result.expense.payroll_run_id,'20');assert.equal(result.expense.employee_id,'7');
 assert.equal(result.movement.expense_id,result.expense.recordID);assert.equal(result.movement.kind,'expense');assert.equal(result.movement.cash_account_id,'40');assert.equal(result.movement.amount_minor,result.expense.amount_minor);assert.equal(result.movement.operation_id,tx.operationId);
});

test('allows multiple partial payments, then rejects an amount greater than the remaining accrual',async()=>{
 const tx=new MemoryTx();await payoutPayroll(tx,actor,payoutRequest());tx.operationId='op-23456789';
 const second=await payoutPayroll(tx,actor,payoutRequest({amountMinor:'2000'}));assert.equal(second.previouslyPaidMinor,'4000');assert.equal(second.remainingMinor,'1000');
 tx.operationId='op-34567890';await assert.rejects(payoutPayroll(tx,actor,payoutRequest({amountMinor:'1001'})),e=>e.code==='PAYROLL_PAYOUT_EXCEEDS_REMAINING');
 assert.equal(tx.data.expenses.length,2);assert.equal(tx.data.money_movements.length,2);
});

test('same engine operation cannot create a second payout movement',async()=>{
 const tx=new MemoryTx();await payoutPayroll(tx,actor,payoutRequest({amountMinor:'1000'}));
 await assert.rejects(payoutPayroll(tx,actor,payoutRequest({amountMinor:'1000'})),e=>e.code==='PAYROLL_PAYOUT_DUPLICATE');
 assert.equal(tx.data.expenses.length,1);assert.equal(tx.data.money_movements.length,1);
});

test('requires a closed period and its current successful run',async t=>{
 for(const [name,options,request,code]of [
  ['open period',{periodState:'calculated'},payoutRequest(),'PAYROLL_PERIOD_NOT_APPROVED'],
  ['approved but not closed',{periodState:'approved'},payoutRequest(),'PAYROLL_PERIOD_NOT_APPROVED'],
  ['inactive run',{runState:'running'},payoutRequest(),'PAYROLL_RUN_NOT_READY'],
  ['non-current run',{activeRunId:'21'},payoutRequest(),'PAYROLL_RUN_NOT_CURRENT'],
  ['run from another period',{runPeriodId:'11'},payoutRequest(),'PAYROLL_RUN_NOT_READY'],
  ['missing accrual',{}, {...payoutRequest(),employeeId:'9'},'PAYROLL_EMPLOYEE_NOT_IN_RUN'],
 ]){
  await t.test(name,async()=>{await assert.rejects(payoutPayroll(new MemoryTx(options),actor,request),e=>e.code===code);});
 }
});

test('requires a payroll expense category, authorized branch, and enough available cash',async t=>{
 await t.test('category must be marked payroll',async()=>assert.rejects(payoutPayroll(new MemoryTx({categoryPayroll:false}),actor,payoutRequest()),e=>e.code==='INVALID_PAYROLL_CATEGORY'));
 await t.test('cash balance is checked against opening balance',async()=>assert.rejects(payoutPayroll(new MemoryTx({cash:'1000'}),actor,payoutRequest({amountMinor:'1001'})),e=>e.code==='INSUFFICIENT_CASH'));
 await t.test('cash branch must be in actor scope',async()=>{const scoped={...actor,branches:[]};await assert.rejects(payoutPayroll(new MemoryTx(),scoped,payoutRequest()),e=>e.code==='BRANCH_FORBIDDEN');});
});

test('cash balance ignores movements before the opening-balance timestamp',async()=>{
 const tx=new MemoryTx({cash:'5000'});tx.data.money_movements.push({recordID:'90',network_id:'1',state:'posted',kind:'expense',cash_account_id:'40',amount_minor:'5000',occurred_at:'2026-08-01T00:00:00.000Z'});
 await payoutPayroll(tx,actor,payoutRequest({amountMinor:'5000'}));assert.equal(tx.data.money_movements.length,2);
});

test('a UI payout with a pinned accrual branch rejects different cash or split accrual branches before posting',async()=>{
 const tx=new MemoryTx();
 await assert.rejects(payoutPayroll(tx,actor,payoutRequest({accrualBranchId:'3'})),e=>['BRANCH_FORBIDDEN','PAYROLL_PAYOUT_BRANCH_ALLOCATION_REQUIRED'].includes(e.code));
 assert.equal(tx.data.expenses.length,0);assert.equal(tx.data.money_movements.length,0);
 const result=await payoutPayroll(tx,actor,payoutRequest({accrualBranchId:'2'}));
 assert.equal(result.paidMinor,'4000');
});

test('UI payout rechecks confirmed external settlement facts before posting',async()=>{
 const tx=new MemoryTx();
 tx.data.payroll_adjustments.push({recordID:'70',employee_id:'7',branch_id:'2',state:'confirmed',kind:'source_payment',amount_minor:'1000',occurred_at:'2026-08-05T00:00:00Z'});
 await assert.rejects(payoutPayroll(tx,actor,payoutRequest({accrualBranchId:'2'})),e=>e.code==='PAYROLL_PAYOUT_RECONCILIATION_REQUIRED');
 assert.equal(tx.data.expenses.length,0);assert.equal(tx.data.money_movements.length,0);
});

test('the general WF-30 path still rejects a cash account outside the accrual branch',async()=>{
 const tx=new MemoryTx();
 tx.data.cash_accounts[0].branch_id='3';
 await assert.rejects(payoutPayroll(tx,{...actor,branches:['2','3']},payoutRequest()),{code:'PAYROLL_PAYOUT_BRANCH_ALLOCATION_REQUIRED'});
 assert.equal(tx.data.expenses.length,0);assert.equal(tx.data.money_movements.length,0);
});

test('a confirmed source payment after local midnight blocks payout even without a supplied branch',async()=>{
 const tx=new MemoryTx();
 tx.data.payroll_adjustments.push({recordID:'70',employee_id:'7',branch_id:'2',state:'confirmed',kind:'source_payment',amount_minor:'1000',occurred_at:'2026-08-01T00:15:00+03:00'});
 await assert.rejects(payoutPayroll(tx,actor,payoutRequest()),{code:'PAYROLL_PAYOUT_RECONCILIATION_REQUIRED'});
 assert.equal(tx.data.expenses.length,0);assert.equal(tx.data.money_movements.length,0);
});
