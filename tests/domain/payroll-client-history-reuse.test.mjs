import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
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
 const tx={isolation:'repeatable read',networkId:'1',registry:{namespaceID:'99'},get:f.tx.get.bind(f.tx),module(handle){return {moduleID:String(names.indexOf(handle)+1),table:`mock_${handle}`,definition:definitions[handle]};},async query(sql,args=[]){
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


test('network preview reuses only identical client batches and keeps confirmed rows and coverage',async()=>{
 const {digest}=await import('../../modules/domain/store.mjs');
 for(const [view,dateFrom,dateTo] of [['day','2026-10-05','2026-10-05'],['settlements','2026-10-02','2026-10-15']]){
  const f=await setup(),original=f.data.employee_motivation[0],scheme=f.data.motivation_schemes[0],rule=f.data.payroll_rules[0];
  f.data.employees[1].status='active'; f.data.employees.push(row('32',{status:'inactive'}),row('33',{status:'inactive'}));
  f.data.employee_motivation.push({...structuredClone(original),recordID:'1060',employee_id:'31',source_employee_id:'601',source_assignment_key:'601-500'});
  f.data.employee_branches.push(row('1062',{employee_id:'31',branch_id:'20',active:true,valid_from:'2026-01-01'}));
  f.data.external_ids.push(row('1061',{source_system:'yclients',source_tenant:'200',entity_kind:'employees',external_id:'601',target_module:'employees',target_record_id:'31'}));
  const assignments=f.data.employee_motivation.map(a=>({sourceTenant:'200',sourceSchemeId:scheme.source_scheme_id,sourceEmployeeId:a.source_employee_id,employeeId:a.employee_id,validFrom:a.valid_from,sourceAssignmentKey:a.source_assignment_key}));
  scheme.content_hash=digest({format:'payrollgraph.v1',source_scheme:scheme.source_scheme_json,assignments,links:[{sourceRuleId:rule.source_rule_id,sourceCriterionId:null,sortOrder:0,ruleHash:rule.content_hash,criterionHash:null,source:{kind:'standard'}}]});
  f.data.visits.push(row('105',{employee_id:'31',branch_id:'20',client_id:'50',starts_at:'2026-10-05T10:00:00Z'}));f.data.visit_items.push(row('115',{visit_id:'105',service_id:'70',sale_item_id:'911',quantity:'1',base_unit_price_minor:'10000',discount_bps:'0',final_amount_minor:'10000'}));
  f.data.service_deliveries.push(row('116',{visit_id:'105',visit_item_id:'115',sale_item_id:'911',client_id:'50',branch_id:'20',employee_id:'31',service_id:'70',quantity:'1',occurred_at:'2026-10-05T10:00:00Z'}));
  f.data.sales.push(row('910',{state:'posted',client_id:'50',branch_id:'20',visit_id:'105',sold_at:'2026-10-05T09:00:00Z'}));f.data.sale_items.push(row('911',{sale_id:'910',kind:'service',service_id:'70',quantity:'1',final_amount_minor:'10000'}));
  f.data.receivables.push(row('912',{sale_item_id:'911',client_id:'50',origin_branch_id:'20',amount_minor:'10000',allocated_minor:'10000',cancelled_minor:'0',certificate_covered_minor:'0',outstanding_minor:'0'}));f.data.money_movements.push(row('913',{client_id:'50',state:'posted',kind:'receipt',amount_minor:'10000',occurred_at:'2026-10-05T08:00:00Z',posted_at:'2026-10-05T08:00:00Z'}));f.data.payment_allocations.push(row('914',{receivable_id:'912',money_movement_id:'913',amount_minor:'10000',allocated_at:'2026-10-05T08:00:01Z'}));
  const query=f.tx.query,tables=new Map(),scans={};let current=null;
  f.tx.query=async(sql,args=[])=>{
   const insert=sql.match(/^INSERT INTO "?(epilaniya_report_clients_\d+)/i);if(insert)tables.set(insert[1],String(args.at(-1)));
   const select=sql.match(/^SELECT c\.client_id::text FROM "?(epilaniya_report_clients_\d+)/i);
   if(select){current=tables.get(select[1]);const candidates={'30':['50','51'],'31':['50','51'],'32':['51','52'],'33':['53']};return {rows:(candidates[current]??[]).map(client_id=>({client_id}))};}
   if(current&&/FROM "mock_(sales|sale_items|service_deliveries|certificate_allocations|product_movements)"/.test(sql))scans[current]=(scans[current]??0)+1;
   return query(sql,args);
  };
  const actor={...f.actor,superuser:true},request={networkId:'1',branchId:'20',dateFrom,dateTo,view};
  f.tx.isolation='repeatable read';
  const actual=await readCurrentPayrollPreview(f.tx,actor,request);
  const memory={...f.tx,query:undefined,list:async handle=>structuredClone(f.data[handle]??[])};
  const expected=await readCurrentPayrollPreview(memory,actor,request);
  assert.deepEqual(stable(actual),stable(expected));
  assert.deepEqual(actual.rows.map(r=>[r.employeeId,r.accruedMinor]).sort(),[['30','1000'],['31','1000']]);
  assert.equal(actual.coverage.complete,false);assert.equal(actual.totals,null);
  assert.ok(scans['30']>0,JSON.stringify(scans));
  assert.ok((scans['31']??0)<scans['30'],`identical client batch should avoid repeated source scans: ${JSON.stringify(scans)}`);
  assert.ok(scans['32']>0&&scans['33']>0,`partial overlap and disjoint batches still load: ${JSON.stringify(scans)}`);
  const optimized={...scans};for(const key of Object.keys(scans))delete scans[key];
  f.tx.isolation='read committed';
  const baseline=await readCurrentPayrollPreview(f.tx,actor,request);
  assert.deepEqual(stable(actual),stable(baseline),'read committed uses the #73 loading path without reuse');
  assert.ok(scans['31']>optimized['31'],`baseline must read the same history again: ${JSON.stringify({optimized,baseline:scans})}`);
  for(const key of Object.keys(scans))delete scans[key];
  f.tx.isolation='repeatable read';
  await readCurrentPayrollPreview(f.tx,actor,request);
  assert.ok(scans['30']>=optimized['30'],'source rows are reloaded on the next independent preview, even using the same transaction object');
 }
});

test('PostgreSQL repeatable-read preview matches the uncached path and reduces source queries', {skip:!process.env.EPILANIYA_SYNTHETIC_PG_URL}, async()=>{
 const url=new URL(process.env.EPILANIYA_SYNTHETIC_PG_URL);
 assert.ok(['127.0.0.1','localhost','::1'].includes(url.hostname)&&url.pathname==='/synthetic','requires a disposable local synthetic database');
 const {Client}=await import('pg'),{digest}=await import('../../modules/domain/store.mjs');
 const client=new Client({connectionString:url.href});await client.connect();
 try{
  await client.query("SELECT pg_advisory_lock(hashtextextended('synthetic_bonus_finance_ddl',0))");
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
  for(const name of ['0009_client_bonus_ledger','0011_client_bonus_allocations','0012_payroll_bonus_basis']){
   await client.query(await readFile(new URL(`../../migrations/domain/${name}.sql`,import.meta.url),'utf8'));
  }
  await client.query('CREATE TEMPORARY TABLE synthetic_payroll_history (id bigint, rel_module bigint, rel_namespace bigint, deleted_at timestamptz, "values" jsonb) ON COMMIT DROP');
  const f=await setup(),names=Object.keys(definitions),original=f.data.employee_motivation[0],scheme=f.data.motivation_schemes[0],rule=f.data.payroll_rules[0];
  f.data.employees[1].status='active';
  f.data.employee_motivation.push({...structuredClone(original),recordID:'1060',employee_id:'31',source_employee_id:'601',source_assignment_key:'601-500'});
  f.data.employee_branches.push(row('1062',{employee_id:'31',branch_id:'20',active:true,valid_from:'2026-01-01'}));
  f.data.external_ids.push(row('1061',{source_system:'yclients',source_tenant:'200',entity_kind:'employees',external_id:'601',target_module:'employees',target_record_id:'31'}));
  const assignments=f.data.employee_motivation.map(a=>({sourceTenant:'200',sourceSchemeId:scheme.source_scheme_id,sourceEmployeeId:a.source_employee_id,employeeId:a.employee_id,validFrom:a.valid_from,sourceAssignmentKey:a.source_assignment_key}));
  scheme.content_hash=digest({format:'payrollgraph.v1',source_scheme:scheme.source_scheme_json,assignments,links:[{sourceRuleId:rule.source_rule_id,sourceCriterionId:null,sortOrder:0,ruleHash:rule.content_hash,criterionHash:null,source:{kind:'standard'}}]});
  f.data.visits.push(row('105',{employee_id:'31',branch_id:'20',client_id:'50',starts_at:'2026-10-05T10:00:00Z'}),row('106',{employee_id:'31',branch_id:'20',client_id:'51',starts_at:'2026-10-05T10:00:00Z'}));
  f.data.visit_items.push(row('115',{visit_id:'105',service_id:'70',sale_item_id:'911',quantity:'1',base_unit_price_minor:'10000',discount_bps:'0',final_amount_minor:'10000'}));
  f.data.service_deliveries.push(row('116',{visit_id:'105',visit_item_id:'115',sale_item_id:'911',client_id:'50',branch_id:'20',employee_id:'31',service_id:'70',quantity:'1',occurred_at:'2026-10-05T10:00:00Z'}));
  f.data.sales.push(row('910',{state:'posted',client_id:'50',branch_id:'20',visit_id:'105',sold_at:'2026-10-05T09:00:00Z'}));f.data.sale_items.push(row('911',{sale_id:'910',kind:'service',service_id:'70',quantity:'1',final_amount_minor:'10000'}));
  f.data.receivables.push(row('912',{sale_item_id:'911',client_id:'50',origin_branch_id:'20',amount_minor:'10000',allocated_minor:'10000',cancelled_minor:'0',certificate_covered_minor:'0',outstanding_minor:'0'}));f.data.money_movements.push(row('913',{client_id:'50',state:'posted',kind:'receipt',amount_minor:'10000',occurred_at:'2026-10-05T08:00:00Z',posted_at:'2026-10-05T08:00:00Z'}));f.data.payment_allocations.push(row('914',{receivable_id:'912',money_movement_id:'913',amount_minor:'10000',allocated_at:'2026-10-05T08:00:01Z'}));
  for(const [handle,records] of Object.entries(f.data))for(const record of records){assert.match(record.recordID,/^\d+$/);await client.query('INSERT INTO synthetic_payroll_history (id,rel_module,rel_namespace,"values") VALUES ($1,$2,1,$3)',[record.recordID,names.indexOf(handle)+1,JSON.stringify(encode(handle,record))]);}
  let calls=[],elapsed=0;const tx={networkId:'1',registry:{namespaceID:'1'},isolation:'read committed',get:f.tx.get.bind(f.tx),module(handle){return{moduleID:String(names.indexOf(handle)+1),table:'synthetic_payroll_history',definition:definitions[handle]};},async query(sql,args){const start=process.hrtime.bigint();try{return await client.query(sql,args);}finally{elapsed+=Number(process.hrtime.bigint()-start)/1e6;calls.push(sql);}}};
  const actor={...f.actor,superuser:true};
  for(const [view,dateFrom,dateTo] of [['day','2026-10-05','2026-10-05'],['settlements','2026-10-02','2026-10-15']]){
   const request={networkId:'1',branchId:'20',dateFrom,dateTo,view};calls=[];elapsed=0;const baseline=await readCurrentPayrollPreview(tx,actor,request),before={queries:calls.length,ms:elapsed};
   calls=[];elapsed=0;tx.isolation='repeatable read';const optimized=await readCurrentPayrollPreview(tx,actor,request),after={queries:calls.length,ms:elapsed};
   assert.deepEqual(stable(optimized),stable(baseline));assert.deepEqual(optimized.rows.filter(r=>r.accruedMinor!==null).map(r=>[r.employeeId,r.accruedMinor]).sort(),[['30','1000'],['31','1000']]);
   assert.ok(after.queries<before.queries,JSON.stringify({view,before,after}));console.log(`synthetic PostgreSQL ${view}: ${before.queries} -> ${after.queries} queries; ${before.ms.toFixed(1)} -> ${after.ms.toFixed(1)} ms measured query time`);tx.isolation='read committed';
  }
 }finally{await client.query('ROLLBACK');await client.end();}
});
