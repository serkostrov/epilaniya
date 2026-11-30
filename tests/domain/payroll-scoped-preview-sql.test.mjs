import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture, row} from './payroll-crm-fixture.mjs';
import {definitions} from '../../modules/domain/config.mjs';
import {encode} from '../../modules/domain/store.mjs';
import {readCurrentPayrollPreview} from '../../modules/domain/payroll/payroll-crm-preview.mjs';
import {readPayrollOverview} from '../../modules/domain/payroll/payroll-overview.mjs';
import {previewCrmPayroll} from '../../modules/domain/reporting/reporting.mjs';

// The candidate query is simulated, but all report-source reads use the real SQL
// builder and decoder. Each candidate's complete history is returned by client.
async function setup() {
 const f=await fixture();
 f.data.employees.push(row('31',{status:'active'}));
 const delivery=f.service('110');
 f.data.visits[0].recordID='101'; f.data.visit_items[0].recordID='111'; f.data.visit_items[0].visit_id='101';
 delivery.visit_id='101'; delivery.visit_item_id='111'; delivery.occurred_at='2026-10-05T10:00:00Z';
 f.data.visits.push(row('102',{employee_id:'30',branch_id:'20',client_id:'50',starts_at:'2026-09-05T10:00:00Z'}),
  row('103',{employee_id:'31',branch_id:'20',client_id:'51',starts_at:'2026-10-05T10:00:00Z'}));
 const names=Object.keys(definitions), candidates=[], loaded=[],counts={selects:0,clientTables:0};
 let currentEmployee;
 const tx={networkId:'1',registry:{namespaceID:'99'},get:f.tx.get.bind(f.tx),module(handle){return {moduleID:String(names.indexOf(handle)+1),table:`mock_${handle}`,definition:definitions[handle]};},async query(sql,args=[]){
  if(/FROM public\.epilaniya_(payroll_bonus_basis|bonus_allocations)\b/.test(sql))return {rows:[]};
  if(/^\s*SELECT/i.test(sql))counts.selects++;
  if(/^CREATE TEMPORARY TABLE \"?epilaniya_report_clients_/i.test(sql))counts.clientTables++;
  if(/^CREATE/i.test(sql))return {rows:[]};
  if(/^INSERT INTO "epilaniya_report_clients_/i.test(sql)){currentEmployee=String(args.at(-1));candidates.push(currentEmployee);return {rows:[]};}
  if(/^INSERT/i.test(sql))return {rows:[]};
  if(sql.startsWith('SELECT c.client_id::text'))return {rows:[{client_id:currentEmployee==='30'?'50':'51'}]};
  const match=sql.match(/FROM "mock_([a-z_]+)"/);if(!match)throw Error(`Unexpected SQL: ${sql.slice(0,160)}`);
  const handle=match[1],cursor=BigInt(args[3]);let values=(f.data[handle]??[]).filter(item=>/^\d+$/.test(item.recordID)&&BigInt(item.recordID)>cursor);
  for(const item of sql.matchAll(/r\."values"->'([a-z_]+)'->>0=\$(\d+)/g))values=values.filter(record=>String(record[item[1]])===String(args[Number(item[2])-1]));
  for(const item of sql.matchAll(/r\."values"->'([a-z_]+)'->>0=ANY\(\$(\d+)::text\[\]\)/g))values=values.filter(record=>args[Number(item[2])-1].includes(String(record[item[1]])));
  const clientParam=sql.match(/r\."values"->'client_id'->>0\s*=\s*ANY\(\$(\d+)::text\[\]\)/);
  if(clientParam)values=values.filter(record=>args[Number(clientParam[1])-1].includes(String(record.client_id)));
  if(handle==='visits'&&clientParam)loaded.push(...values.map(v=>v.recordID));
  values.sort((a,b)=>BigInt(a.recordID)<BigInt(b.recordID)?-1:1);
  return {rows:values.map(record=>({id:record.recordID,revision:record.revision,values:encode(handle,record)}))};
 }};
 // The in-memory snapshot expects all configured source handles to exist.
 for(const handle of names)f.data[handle]??=[];
 return {...f,tx,candidates,loaded,counts};
}
const request=(view,from,to)=>({networkId:'1',branchId:'20',employeeId:'30',dateFrom:from,dateTo:to,view});
const stable=({capturedAt,...result})=>result;

test('scoped SQL payroll preview loads only selected employee clients and retains their history',async()=>{
 for(const [view,from,to] of [['day','2026-10-05','2026-10-05'],['period','2026-10-02','2026-10-15']]){
  const f=await setup(),actor={...f.actor,superuser:true},q=request(view,from,to);
  const actual=await readCurrentPayrollPreview(f.tx,actor,q);
  const memory={...f.tx,query:undefined,list:async(handle)=>structuredClone(f.data[handle]??[])};
  const expected=await readCurrentPayrollPreview(memory,actor,q);
  assert.deepEqual(stable(actual),stable(expected));
  assert.ok(actual.issues.some(issue=>issue.code==='PAYROLL_VISIT_PAYMENT_UNCONFIRMED'));
  assert.equal(actual.totals,null);
  assert.deepEqual(f.candidates,['30'],'candidate client discovery must run only for the requested employee');
  assert.equal(f.counts.clientTables,1);assert.ok(f.counts.selects>0);
  assert.ok(f.loaded.includes('101')&&f.loaded.includes('102'),'the selected client’s in-period and earlier visits must both be loaded');
  assert.ok(!f.loaded.includes('103'),'unrelated employee client history must not be loaded');
  const plan=await previewCrmPayroll(f.tx,actor,{periodFrom:from,periodTo:to,branchIds:['20'],employeeIds:['30']});
  assert.equal(plan.scope.completeNetwork,false);
 }
});

test('overview preserves the scoped preview and rejects forbidden network and branch',async()=>{
 const f=await setup(),actor={...f.actor,superuser:true},q=request('day','2026-10-05','2026-10-05');
 const preview=await readCurrentPayrollPreview(f.tx,actor,q);
 f.candidates.length=0;
 const overview=await readPayrollOverview(f.tx,actor,q,{calculateSourceOverview:readCurrentPayrollPreview});
 assert.deepEqual(stable(overview),stable(preview));
 assert.deepEqual(f.candidates,['30']);
 await assert.rejects(readCurrentPayrollPreview(f.tx,actor,{...q,networkId:'9'}),{code:'NETWORK_FORBIDDEN'});
 await assert.rejects(readCurrentPayrollPreview(f.tx,f.actor,{...q,branchId:'21'},{authorizeRead:()=>({})}),{code:'BRANCH_FORBIDDEN'});
});

test('an explicitly selected former employee is still calculated',async()=>{
 const f=await setup(); Object.assign(f.data.employees[0],{status:'inactive',left_on:'2026-11-01'});
 const actor={...f.actor,superuser:true},q=request('day','2026-10-05','2026-10-05');
 const actual=await readCurrentPayrollPreview(f.tx,actor,q);
 assert.deepEqual(f.candidates,['30']);
 assert.equal(actual.rows[0]?.employeeId,'30');
 assert.ok(actual.issues.some(issue=>issue.code==='PAYROLL_VISIT_PAYMENT_UNCONFIRMED'));
});

test('a confirmed paid service has identical day and period accrual with a scoped SQL scan',async()=>{
 for(const [view,from,to] of [['day','2026-10-05','2026-10-05'],['period','2026-10-02','2026-10-11']]){
  const f=await setup();f.data.service_deliveries[0].sale_item_id='901';f.data.visit_items[0].sale_item_id='901';
  f.data.sales.push(row('900',{state:'posted',client_id:'50',branch_id:'20',visit_id:'101',sold_at:'2026-10-05T09:00:00Z'}));
  f.data.sale_items.push(row('901',{sale_id:'900',kind:'service',service_id:'70',quantity:'1',final_amount_minor:'10000'}));
  f.data.receivables.push(row('902',{sale_item_id:'901',client_id:'50',origin_branch_id:'20',amount_minor:'10000',allocated_minor:'10000',cancelled_minor:'0',certificate_covered_minor:'0',outstanding_minor:'0'}));
  f.data.money_movements.push(row('903',{client_id:'50',state:'posted',kind:'receipt',amount_minor:'10000',occurred_at:'2026-10-05T08:00:00Z',posted_at:'2026-10-05T08:00:00Z'}));
  f.data.payment_allocations.push(row('904',{receivable_id:'902',money_movement_id:'903',amount_minor:'10000',allocated_at:'2026-10-05T08:00:01Z'}));
  const actor={...f.actor,superuser:true},q=request(view,from,to),actual=await readCurrentPayrollPreview(f.tx,actor,q),memory={...f.tx,query:undefined,list:async(handle)=>structuredClone(f.data[handle]??[])},expected=await readCurrentPayrollPreview(memory,actor,q);
  assert.deepEqual(stable(actual),stable(expected));assert.equal(actual.rows[0]?.accruedMinor,'1000',JSON.stringify(actual));assert.deepEqual(f.candidates,['30']);assert.ok(f.loaded.includes('102'));
 }
});

test('an unfiltered SQL preview still reports an attended archived visit without an employee',async()=>{
 const f=await setup();f.data.employees[1].status='inactive';f.data.lifecycle_states.push(row('80',{entity_kind:'visit',counts_as_attended:true}));f.data.visits.push(row('104',{employee_id:null,branch_id:'20',client_id:null,state_id:'80',source_legacy_visit_id:'200',starts_at:'2026-10-05T10:00:00Z'}));
 const q=request('day','2026-10-05','2026-10-05');delete q.employeeId;const result=await readCurrentPayrollPreview(f.tx,{...f.actor,superuser:true},q);
 assert.ok(result.issues.some(issue=>issue.code==='PAYROLL_IMPORTED_EMPLOYEE_UNCONFIRMED'),JSON.stringify(result));assert.equal(result.totals,null);assert.ok(f.candidates.includes('30')&&f.candidates.includes('31'));
});

test('reconciliation retains its original full employee discovery even with an employee filter',async()=>{
 const f=await setup(),calls=[],original=f.tx.query;f.tx.query=async(sql,args=[])=>{if(sql.startsWith('SELECT client_id::text FROM')){calls.push(String(args[3]));return {rows:[]};}return original(sql,args);};
 const {previewCrmPayrollForReconciliation}=await import('../../modules/domain/reporting/reporting.mjs');await previewCrmPayrollForReconciliation(f.tx,{...f.actor,superuser:true},{periodFrom:'2026-10-05',periodTo:'2026-10-05',branchIds:['20'],employeeIds:['30']});assert.deepEqual(calls,['30','31']);
});

test('an explicitly filtered preview does not claim network completeness even if all active employees are selected',async()=>{
 const f=await setup();f.data.employees[1].status='inactive';const plan=await previewCrmPayroll(f.tx,{...f.actor,superuser:true},{periodFrom:'2026-10-05',periodTo:'2026-10-05',branchIds:['20'],employeeIds:['30']});
 assert.deepEqual(f.candidates,['30']);assert.equal(plan.scope.completeNetwork,false);
});
