import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture, row} from './payroll-crm-fixture.mjs';
import {definitions} from '../../modules/domain/config.mjs';
import {encode} from '../../modules/domain/store.mjs';
import {readCurrentPayrollPreview} from '../../modules/domain/payroll/payroll-crm-preview.mjs';

// Simulate candidate discovery while leaving the report's real SQL source
// readers and decoder in place. Each selected client returns its full history.
async function setup(){
 const f=await fixture(),names=Object.keys(definitions);
 for(const name of names)f.data[name]??=[];
 f.data.employees.push(row('31',{status:'inactive'}));
 const delivery=f.service('110');
 Object.assign(f.data.visits[0],{recordID:'101'});
 Object.assign(f.data.visit_items[0],{recordID:'111',visit_id:'101',sale_item_id:'901'});
 Object.assign(delivery,{visit_id:'101',visit_item_id:'111',sale_item_id:'901',occurred_at:'2026-10-05T10:00:00Z'});
 f.data.sales.push(row('900',{state:'posted',client_id:'50',branch_id:'20',visit_id:'101',sold_at:'2026-10-05T09:00:00Z'}));
 f.data.sale_items.push(row('901',{sale_id:'900',kind:'service',service_id:'70',quantity:'1',final_amount_minor:'10000'}));
 f.data.receivables.push(row('902',{sale_item_id:'901',client_id:'50',origin_branch_id:'20',amount_minor:'10000',allocated_minor:'10000',cancelled_minor:'0',certificate_covered_minor:'0',outstanding_minor:'0'}));
 f.data.money_movements.push(row('903',{client_id:'50',state:'posted',kind:'receipt',amount_minor:'10000',occurred_at:'2026-10-05T08:00:00Z',posted_at:'2026-10-05T08:00:00Z'}));
 f.data.payment_allocations.push(row('904',{receivable_id:'902',money_movement_id:'903',amount_minor:'10000',allocated_at:'2026-10-05T08:00:01Z'}));
 f.data.visits.push(row('102',{employee_id:'30',branch_id:'20',client_id:'50',starts_at:'2026-09-05T10:00:00Z'}),
  row('103',{employee_id:'30',branch_id:'20',client_id:'51',starts_at:'2026-10-05T10:00:00Z'}));
 f.data.visit_items.push(row('113',{visit_id:'103',service_id:'70',quantity:'1',final_amount_minor:'10000'}));
 f.data.service_deliveries.push(row('114',{visit_id:'103',visit_item_id:'113',client_id:'51',branch_id:'20',employee_id:'30',service_id:'70',quantity:'1',occurred_at:'2026-10-05T10:00:00Z'}));
 f.data.lifecycle_states.push(row('80',{entity_kind:'visit',counts_as_attended:true}));
 f.data.visits.push(row('104',{employee_id:null,branch_id:'20',client_id:null,state_id:'80',source_legacy_visit_id:'200',starts_at:'2026-10-05T10:00:00Z'}));
 const counts={baseCreates:0,baseFills:0,heavyScans:0,clientCreates:0},tables=new Map(),loaded=[];
 const tx={networkId:'1',registry:{namespaceID:'99'},get:f.tx.get.bind(f.tx),module(handle){return {moduleID:String(names.indexOf(handle)+1),table:`mock_${handle}`,definition:definitions[handle]};},async query(sql,args=[]){
  if(/FROM public\.epilaniya_(payroll_bonus_basis|bonus_allocations)\b/.test(sql))return {rows:[]};
  if(/UNION ALL/i.test(sql)&&/mock_sales/.test(sql)&&/mock_service_deliveries/.test(sql)&&/mock_money_movements/.test(sql))counts.heavyScans++;
  const create=sql.match(/^CREATE TEMPORARY TABLE "?(epilaniya_report_(?:base|clients)_\d+)/i);
  if(create){if(create[1].includes('_base_'))counts.baseCreates++;else counts.clientCreates++;return {rows:[]};}
  const insert=sql.match(/^INSERT INTO "?(epilaniya_report_(?:base|clients)_\d+)/i);
  if(insert){if(insert[1].includes('_base_'))counts.baseFills++;else tables.set(insert[1],String(args.at(-1)));return {rows:[]};}
  if(/^CREATE|^INSERT/i.test(sql))return {rows:[]};
  const select=sql.match(/^SELECT c\.client_id::text FROM "?(epilaniya_report_clients_\d+)/i);
  if(select){const employee=tables.get(select[1]);return {rows:employee==='30'?[{client_id:'50'},{client_id:'51'}]:[]};}
  // Old implementations may perform the candidate scan directly.
  if(sql.startsWith('SELECT client_id::text FROM'))return {rows:String(args[3])==='30'?[{client_id:'50'},{client_id:'51'}]:[]};
  const match=sql.match(/FROM "mock_([a-z_]+)"/);if(!match)throw Error(`Unexpected SQL: ${sql.slice(0,200)}`);
  const handle=match[1],cursor=BigInt(args[3]);let values=(f.data[handle]??[]).filter(item=>/^\d+$/.test(item.recordID)&&BigInt(item.recordID)>cursor);
  for(const item of sql.matchAll(/r\."values"->'([a-z_]+)'->>0=\$(\d+)/g))values=values.filter(record=>String(record[item[1]])===String(args[Number(item[2])-1]));
  for(const item of sql.matchAll(/r\."values"->'([a-z_]+)'->>0=ANY\(\$(\d+)::text\[\]\)/g))values=values.filter(record=>args[Number(item[2])-1].includes(String(record[item[1]])));
  const clientParam=sql.match(/r\."values"->'client_id'->>0\s*=\s*ANY\(\$(\d+)::text\[\]\)/);
  if(clientParam)values=values.filter(record=>args[Number(clientParam[1])-1].includes(String(record.client_id)));
  if(handle==='visits'&&clientParam)loaded.push(...values.map(v=>v.recordID));
  values.sort((a,b)=>BigInt(a.recordID)<BigInt(b.recordID)?-1:1);
  return {rows:values.map(record=>({id:record.recordID,revision:record.revision,values:encode(handle,record)}))};
 }};
 return {...f,tx,counts,loaded};
}
const stable=({capturedAt,...result})=>result;

test('network read-only payroll shares the candidate scan and preserves full client history',async()=>{
 for(const [view,dateFrom,dateTo] of [['day','2026-10-05','2026-10-05'],['period','2026-10-02','2026-10-15']]){
  const f=await setup(),actor={...f.actor,superuser:true},request={networkId:'1',branchId:'20',dateFrom,dateTo,view};
  const actual=await readCurrentPayrollPreview(f.tx,actor,request);
  const memory={...f.tx,query:undefined,list:async handle=>structuredClone(f.data[handle]??[])};
  const expected=await readCurrentPayrollPreview(memory,actor,request);
  assert.deepEqual(stable(actual),stable(expected),`${view}: SQL and in-memory rows, amounts, issues and coverage`);
  assert.equal(actual.rows.find(row=>row.employeeId==='30')?.accruedMinor,'1000');
  assert.ok(actual.issues.some(issue=>issue.code==='PAYROLL_IMPORTED_EMPLOYEE_UNCONFIRMED'));
  assert.ok(f.loaded.includes('101')&&f.loaded.includes('102')&&f.loaded.includes('103'),'selected clients include in-period and earlier history');
  assert.equal(f.counts.baseCreates,1,`${view}: one shared candidate base`);
  assert.equal(f.counts.baseFills,1,`${view}: populate the shared base once`);
  assert.equal(f.counts.heavyScans,1,`${view}: scan period candidates once for all employees`);
  assert.equal(f.counts.clientCreates,2,`${view}: retain employee-specific client tables`);
 }
});

test('network preview preserves the missing-assignment issue for an employee with facts',async()=>{
 const f=await setup();
 f.data.visits.find(visit=>visit.recordID==='103').employee_id='31';
 f.data.service_deliveries.find(delivery=>delivery.recordID==='114').employee_id='31';
 // Both candidates include this client for the purpose of the SQL simulation.
 const original=f.tx.query;
 f.tx.query=async(sql,args=[])=>{
  if(/^SELECT c\.client_id::text FROM "?epilaniya_report_clients_/i.test(sql))return {rows:[{client_id:'50'},{client_id:'51'}]};
  return original(sql,args);
 };
 const actor={...f.actor,superuser:true},request={networkId:'1',branchId:'20',dateFrom:'2026-10-05',dateTo:'2026-10-05',view:'day'};
 const actual=await readCurrentPayrollPreview(f.tx,actor,request);
 const memory={...f.tx,query:undefined,list:async handle=>structuredClone(f.data[handle]??[])};
 const expected=await readCurrentPayrollPreview(memory,actor,request);
 assert.deepEqual(stable(actual),stable(expected));
 assert.ok(actual.issues.some(issue=>issue.code==='MOTIVATION_ASSIGNMENT_REQUIRED'));
 assert.equal(actual.coverage.complete,false);
});

test('two assigned employees keep identical confirmed accruals, coverage and history for day and period',async()=>{
 const {digest}=await import('../../modules/domain/store.mjs');
 for(const [view,dateFrom,dateTo] of [['day','2026-10-05','2026-10-05'],['period','2026-10-02','2026-10-15']]){
  const f=await setup(),original=f.data.employee_motivation[0],scheme=f.data.motivation_schemes[0],rule=f.data.payroll_rules[0];f.data.employees[1].status='active';
  f.data.employee_motivation.push({...structuredClone(original),recordID:'1060',employee_id:'31',source_employee_id:'601',source_assignment_key:'601-500'});
  f.data.external_ids.push(row('1061',{source_system:'yclients',source_tenant:'200',entity_kind:'employees',external_id:'601',target_module:'employees',target_record_id:'31'}));
  const assignments=f.data.employee_motivation.map(a=>({sourceTenant:'200',sourceSchemeId:scheme.source_scheme_id,sourceEmployeeId:a.source_employee_id,employeeId:a.employee_id,validFrom:a.valid_from,sourceAssignmentKey:a.source_assignment_key}));
  scheme.content_hash=digest({format:'payrollgraph.v1',source_scheme:scheme.source_scheme_json,assignments,links:[{sourceRuleId:rule.source_rule_id,sourceCriterionId:null,sortOrder:0,ruleHash:rule.content_hash,criterionHash:null,source:{kind:'standard'}}]});
  f.data.visits.push(row('105',{employee_id:'31',branch_id:'20',client_id:'52',starts_at:'2026-10-05T10:00:00Z'}));f.data.visit_items.push(row('115',{visit_id:'105',service_id:'70',sale_item_id:'911',quantity:'1',base_unit_price_minor:'10000',discount_bps:'0',final_amount_minor:'10000'}));
  f.data.service_deliveries.push(row('116',{visit_id:'105',visit_item_id:'115',sale_item_id:'911',client_id:'52',branch_id:'20',employee_id:'31',service_id:'70',quantity:'1',occurred_at:'2026-10-05T10:00:00Z'}));
  f.data.sales.push(row('910',{state:'posted',client_id:'52',branch_id:'20',visit_id:'105',sold_at:'2026-10-05T09:00:00Z'}));f.data.sale_items.push(row('911',{sale_id:'910',kind:'service',service_id:'70',quantity:'1',final_amount_minor:'10000'}));
  f.data.receivables.push(row('912',{sale_item_id:'911',client_id:'52',origin_branch_id:'20',amount_minor:'10000',allocated_minor:'10000',cancelled_minor:'0',certificate_covered_minor:'0',outstanding_minor:'0'}));f.data.money_movements.push(row('913',{client_id:'52',state:'posted',kind:'receipt',amount_minor:'10000',occurred_at:'2026-10-05T08:00:00Z',posted_at:'2026-10-05T08:00:00Z'}));f.data.payment_allocations.push(row('914',{receivable_id:'912',money_movement_id:'913',amount_minor:'10000',allocated_at:'2026-10-05T08:00:01Z'}));
  const originalQuery=f.tx.query,tableEmployees=new Map();f.tx.query=async(sql,args=[])=>{const insert=sql.match(/^INSERT INTO "?(epilaniya_report_clients_\d+)/i);if(insert)tableEmployees.set(insert[1],String(args.at(-1)));const select=sql.match(/^SELECT c\.client_id::text FROM "?(epilaniya_report_clients_\d+)/i);if(select&&tableEmployees.get(select[1])==='31')return {rows:[{client_id:'52'}]};return originalQuery(sql,args);};
  const actor={...f.actor,superuser:true},request={networkId:'1',branchId:'20',dateFrom,dateTo,view},actual=await readCurrentPayrollPreview(f.tx,actor,request),memory={...f.tx,query:undefined,list:async handle=>structuredClone(f.data[handle]??[])},expected=await readCurrentPayrollPreview(memory,actor,request);
  assert.deepEqual(stable(actual),stable(expected),JSON.stringify(actual));assert.deepEqual(actual.rows.map(x=>[x.employeeId,x.accruedMinor]).sort(),[['30','1000'],['31','1000']]);assert.equal(actual.totals,null);assert.equal(f.counts.heavyScans,1);assert.equal(f.counts.clientCreates,2);
 }
});

test('SQL preview retains confirmed days around an assignment gap for day, period and settlements',async()=>{
 const {digest}=await import('../../modules/domain/store.mjs');
 for(const [view,dateFrom,dateTo,amount] of [['day','2026-10-06','2026-10-06',null],['period','2026-10-05','2026-10-07','2000'],['settlements','2026-10-05','2026-10-07','2000']]){
  const f=await setup(),first=f.data.employee_motivation[0],scheme=f.data.motivation_schemes[0],rule=f.data.payroll_rules[0];first.valid_to='2026-10-05';f.data.employee_motivation.push({...structuredClone(first),recordID:'1060',valid_from:'2026-10-07',valid_to:null,source_assignment_key:'600-500-later'});
  const assignments=f.data.employee_motivation.map(a=>({sourceTenant:'200',sourceSchemeId:scheme.source_scheme_id,sourceEmployeeId:a.source_employee_id,employeeId:a.employee_id,validFrom:a.valid_from,sourceAssignmentKey:a.source_assignment_key,...(a.valid_to?{validTo:a.valid_to}:{})}));scheme.content_hash=digest({format:'payrollgraph.v1',source_scheme:scheme.source_scheme_json,assignments,links:[{sourceRuleId:rule.source_rule_id,sourceCriterionId:null,sortOrder:0,ruleHash:rule.content_hash,criterionHash:null,source:{kind:'standard'}}]});
  for(const [base,day] of [[1200,'2026-10-06'],[1300,'2026-10-07']]){const id=n=>String(base+n),at=`${day}T10:00:00Z`;
   f.data.visits.push(row(id(1),{employee_id:'30',branch_id:'20',client_id:'50',starts_at:at}));f.data.visit_items.push(row(id(2),{visit_id:id(1),service_id:'70',sale_item_id:id(4),quantity:'1',base_unit_price_minor:'10000',discount_bps:'0',final_amount_minor:'10000'}));f.data.service_deliveries.push(row(id(0),{visit_id:id(1),visit_item_id:id(2),sale_item_id:id(4),client_id:'50',branch_id:'20',employee_id:'30',service_id:'70',quantity:'1',occurred_at:at}));
   f.data.sales.push(row(id(3),{state:'posted',client_id:'50',branch_id:'20',visit_id:id(1),sold_at:at}));f.data.sale_items.push(row(id(4),{sale_id:id(3),kind:'service',service_id:'70',quantity:'1',final_amount_minor:'10000'}));f.data.receivables.push(row(id(5),{sale_item_id:id(4),client_id:'50',origin_branch_id:'20',amount_minor:'10000',allocated_minor:'10000',cancelled_minor:'0',certificate_covered_minor:'0',outstanding_minor:'0'}));f.data.money_movements.push(row(id(6),{client_id:'50',state:'posted',kind:'receipt',amount_minor:'10000',occurred_at:at,posted_at:at}));f.data.payment_allocations.push(row(id(7),{receivable_id:id(5),money_movement_id:id(6),amount_minor:'10000',allocated_at:at}));
  }
  const actor={...f.actor,superuser:true},request={networkId:'1',branchId:'20',dateFrom,dateTo,view},actual=await readCurrentPayrollPreview(f.tx,actor,request),memory={...f.tx,query:undefined,list:async handle=>structuredClone(f.data[handle]??[])},expected=await readCurrentPayrollPreview(memory,actor,request);
  assert.deepEqual(stable(actual),stable(expected),JSON.stringify(actual));assert.equal(actual.rows.find(row=>row.employeeId==='30')?.accruedMinor??null,amount);assert.equal(actual.issues.filter(issue=>issue.code==='MOTIVATION_ASSIGNMENT_REQUIRED').length,1);assert.equal(actual.totals,null);assert.equal(actual.coverage.calculationReady,false);assert.equal(actual.coverage.payoutReady,false);
 }
});

test('branch preview reports an unassigned member without exposing employees of other branches',async()=>{
 const f=await setup();f.data.branches.push(row('21',{active:true,timezone:'Europe/Moscow'}));
 f.data.employees[1].status='active';f.data.employees.push(row('32',{status:'active'}));
 f.data.employee_branches.push(row('310',{employee_id:'31',branch_id:'20',active:true,valid_from:'2026-01-01'}),row('320',{employee_id:'32',branch_id:'21',active:true,valid_from:'2026-01-01'}));
 const actor={...f.actor,superuser:true},request={networkId:'1',branchId:'20',dateFrom:'2026-10-05',dateTo:'2026-10-05',view:'settlements'};
 const actual=await readCurrentPayrollPreview(f.tx,actor,request);
 const memory={...f.tx,query:undefined,list:async handle=>structuredClone(f.data[handle]??[])};
 const expected=await readCurrentPayrollPreview(memory,actor,request);
 const ordered=result=>({...stable(result),issues:[...result.issues].sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)))});
 assert.deepEqual(ordered(actual),ordered(expected));
 assert.equal(actual.rows.find(r=>r.employeeId==='30').accruedMinor,'1000');
 assert.ok(actual.rows.find(r=>r.employeeId==='31')?.issues.some(i=>i.code==='MOTIVATION_ASSIGNMENT_REQUIRED'));
 assert.equal(actual.rows.some(r=>r.employeeId==='32'),false);
 assert.equal(actual.coverage.complete,false);assert.equal(actual.totals,null);
});

test('SQL failures and permission failures are not converted into payroll gaps',async()=>{
 const f=await setup(),request={networkId:'1',branchId:'20',dateFrom:'2026-10-05',dateTo:'2026-10-05',view:'day'};
 f.tx.query=async()=>{throw new Error('synthetic SQL failure');};
 await assert.rejects(readCurrentPayrollPreview(f.tx,{...f.actor,superuser:true},request),/synthetic SQL failure/);
 await assert.rejects(readCurrentPayrollPreview(f.tx,{...f.actor,superuser:true,networkId:'9'},request),{code:'NETWORK_FORBIDDEN'});
});
