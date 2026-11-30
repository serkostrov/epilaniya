import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture, row} from './payroll-crm-fixture.mjs';
import {definitions} from '../../modules/domain/config.mjs';
import {digest} from '../../modules/domain/store.mjs';
import {buildPayrollPlan, payroll, previewCrmPayroll, previewCrmPayrollForReconciliation} from '../../modules/domain/reporting/reporting.mjs';
import {readCurrentPayrollPreview} from '../../modules/domain/payroll/payroll-crm-preview.mjs';

const actor={id:'10',networkId:'1',superuser:true,branches:['20']};
const gapFields=issue=>({code:issue.code,employeeId:issue.employeeId,branchId:issue.branchId,day:issue.day});
const gap=(employeeId,day)=>({code:'MOTIVATION_ASSIGNMENT_REQUIRED',employeeId,branchId:'20',day});

async function setup(){
 const f=await fixture();
 for(const handle of Object.keys(definitions)) f.data[handle]??=[];
 const tx={networkId:'1',async list(handle,{where={}}={}){return structuredClone((f.data[handle]??[]).filter(item=>Object.entries(where).every(([key,value])=>item[key]===value)));},async get(handle,id){return structuredClone((f.data[handle]??[]).find(item=>item.recordID===id)??null);},async lock(){},create(){throw Error('unexpected write');},update(){throw Error('unexpected write');}};
 function paid(id,employeeId,day){
  const n=Number(id),visit=String(n+1),item=String(n+2),sale=String(n+3),sold=String(n+4),due=String(n+5),movement=String(n+6),allocation=String(n+7),client=String(n+8),at=`${day}T10:00:00Z`;
  if(!f.data.services.length){f.data.services.push(row('70',{name:'Synthetic service'}));f.alias('services','70','700');}
  f.data.visits.push(row(visit,{employee_id:employeeId,branch_id:'20',client_id:client,starts_at:at}));
  f.data.visit_items.push(row(item,{visit_id:visit,service_id:'70',sale_item_id:sold,quantity:'1',base_unit_price_minor:'10000',discount_bps:'0',final_amount_minor:'10000'}));
  f.data.service_deliveries.push(row(id,{visit_id:visit,visit_item_id:item,sale_item_id:sold,client_id:client,branch_id:'20',employee_id:employeeId,service_id:'70',quantity:'1',occurred_at:at}));
  f.data.sales.push(row(sale,{state:'posted',client_id:client,branch_id:'20',visit_id:visit,sold_at:at}));
  f.data.sale_items.push(row(sold,{sale_id:sale,kind:'service',service_id:'70',quantity:'1',final_amount_minor:'10000'}));
  f.data.receivables.push(row(due,{sale_item_id:sold,client_id:client,origin_branch_id:'20',amount_minor:'10000',allocated_minor:'10000',cancelled_minor:'0',certificate_covered_minor:'0',outstanding_minor:'0'}));
  f.data.money_movements.push(row(movement,{client_id:client,state:'posted',kind:'receipt',amount_minor:'10000',occurred_at:at,posted_at:at}));
  f.data.payment_allocations.push(row(allocation,{receivable_id:due,money_movement_id:movement,amount_minor:'10000',allocated_at:at}));
 }
 return {...f,tx,paid};
}
function rehash(f){
 const scheme=f.data.motivation_schemes[0],rule=f.data.payroll_rules[0];
 const assignments=f.data.employee_motivation.map(a=>({sourceTenant:'200',sourceSchemeId:scheme.source_scheme_id,sourceEmployeeId:a.source_employee_id,employeeId:a.employee_id,validFrom:a.valid_from,sourceAssignmentKey:a.source_assignment_key,...(a.valid_to?{validTo:a.valid_to}:{})}));
 scheme.content_hash=digest({format:'payrollgraph.v1',source_scheme:scheme.source_scheme_json,assignments,links:[{sourceRuleId:rule.source_rule_id,sourceCriterionId:null,sortOrder:0,ruleHash:rule.content_hash,criterionHash:null,source:{kind:'standard'}}]});
}
async function checkStrict(f,from,to){
 const request={periodFrom:from,periodTo:to,branchIds:['20']};
 assert.throws(()=>buildPayrollPlan(f.data,{period_from:from,period_to:to},request,['20']),{code:'MOTIVATION_ASSIGNMENT_REQUIRED'});
 await assert.rejects(payroll(f.tx,actor,{...request,mode:'calculate'}),{code:'MOTIVATION_ASSIGNMENT_REQUIRED'});
 await assert.rejects(previewCrmPayrollForReconciliation(f.tx,actor,request),{code:'MOTIVATION_ASSIGNMENT_REQUIRED'});
}
async function checkPreview(f,view,from,to,expectedGaps,accrual){
 const request={periodFrom:from,periodTo:to,branchIds:['20']};
 const plan=await previewCrmPayroll(f.tx,actor,request);
 assert.deepEqual(plan.issues.filter(i=>i.code==='MOTIVATION_ASSIGNMENT_REQUIRED').map(gapFields),expectedGaps);
 assert.ok(plan.issues.filter(i=>i.code==='MOTIVATION_ASSIGNMENT_REQUIRED').every(i=>i.message.includes(i.day)));
 assert.equal(plan.total_minor,accrual);
 const result=await readCurrentPayrollPreview(f.tx,actor,{networkId:'1',branchId:'20',dateFrom:from,dateTo:to,view});
 assert.equal(result.rows.find(r=>r.employeeId==='30')?.accruedMinor,accrual);
 assert.equal(result.totals,null);
 assert.equal(result.coverage.complete,false);
 assert.equal(result.coverage.calculationReady,false);
 assert.equal(result.issues.filter(i=>i.code==='MOTIVATION_ASSIGNMENT_REQUIRED').length,expectedGaps.length);
}

test('unassigned employee facts do not erase another employee’s confirmed accrual',async()=>{
 const f=await setup(); f.data.employees.push(row('31',{status:'active'}));
 f.paid('110','30','2026-10-05');f.paid('210','31','2026-10-05');f.paid('310','31','2026-10-05');
 for(const [view,from,to] of [['day','2026-10-05','2026-10-05'],['period','2026-10-02','2026-10-15'],['settlements','2026-10-02','2026-10-15']]){
  await checkStrict(f,from,to);
  await checkPreview(f,view,from,to,[gap('31','2026-10-05')],'1000');
 }
});

test('a gap between assignments keeps confirmed facts on both sides',async()=>{
 const f=await setup(),first=f.data.employee_motivation[0];
 first.valid_to='2026-10-05';
 f.data.employee_motivation.push({...structuredClone(first),recordID:'1060',valid_from:'2026-10-07',valid_to:null,source_assignment_key:'600-500-later'});rehash(f);
 f.paid('110','30','2026-10-05');f.paid('210','30','2026-10-06');f.paid('310','30','2026-10-07');
 for(const [view,from,to,accrual] of [['day','2026-10-06','2026-10-06','0'],['period','2026-10-05','2026-10-07','2000'],['settlements','2026-10-05','2026-10-07','2000']]){
  await checkStrict(f,from,to);
  if(view==='day'){
   const plan=await previewCrmPayroll(f.tx,actor,{periodFrom:from,periodTo:to,branchIds:['20']});
   assert.deepEqual(plan.issues.filter(i=>i.code==='MOTIVATION_ASSIGNMENT_REQUIRED').map(gapFields),[gap('30','2026-10-06')]);
   assert.equal(plan.total_minor,accrual);
   const result=await readCurrentPayrollPreview(f.tx,actor,{networkId:'1',branchId:'20',dateFrom:from,dateTo:to,view});
   assert.equal(result.coverage.complete,false);assert.equal(result.totals,null);
  }else await checkPreview(f,view,from,to,[gap('30','2026-10-06')],accrual);
 }
});

test('reversal and product restoration use their own day for assignment gaps',async()=>{
 const f=await setup();f.data.employee_motivation[0].valid_to='2026-10-05';rehash(f);f.paid('1000','30','2026-10-05');
 const original=f.data.service_deliveries.find(d=>d.recordID==='1000');
 f.data.service_deliveries.push({...structuredClone(original),recordID:'1020',reverses_id:'1000',occurred_at:'2026-10-06T10:00:00Z'});
 f.data.employees.push(row('31',{status:'inactive'}));
 f.data.service_deliveries.push({...structuredClone(original),recordID:'1021',employee_id:'31',visit_id:'990',visit_item_id:'991',occurred_at:'2026-10-01T10:00:00Z'});
 f.data.product_movements.push(row('1030',{kind:'consume',service_delivery_id:'1021',unit_id:'1040',occurred_at:'2026-10-05T10:00:00Z'}),row('1031',{kind:'restore',reverses_id:'1030',unit_id:'1040',occurred_at:'2026-10-07T10:00:00Z'}));
 const plan=await previewCrmPayroll(f.tx,actor,{periodFrom:'2026-10-05',periodTo:'2026-10-07',branchIds:['20']});
 assert.deepEqual(plan.issues.filter(i=>i.code==='MOTIVATION_ASSIGNMENT_REQUIRED').map(gapFields),[gap('30','2026-10-06'),gap('31','2026-10-07')]);
 const result=await readCurrentPayrollPreview(f.tx,actor,{networkId:'1',branchId:'20',dateFrom:'2026-10-05',dateTo:'2026-10-07',view:'settlements'});
 assert.equal(result.totals,null);assert.equal(result.coverage.payoutReady,false);
});

test('partial assignment without an uncovered fact still marks the period incomplete',async()=>{
 const f=await setup();f.data.employee_motivation[0].valid_to='2026-10-05';rehash(f);f.paid('1000','30','2026-10-05');
 const result=await readCurrentPayrollPreview(f.tx,actor,{networkId:'1',branchId:'20',dateFrom:'2026-10-05',dateTo:'2026-10-07',view:'period'});
 assert.equal(result.rows[0].accruedMinor,'1000');assert.equal(result.totals,null);
 assert.ok(result.rows[0].issues.some(i=>i.code==='MOTIVATION_ASSIGNMENT_REQUIRED'&&i.message.includes('2026-10-06')));
});
