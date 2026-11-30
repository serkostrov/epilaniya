import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture,row} from './payroll-crm-fixture.mjs';
import {buildCrmYclientsPayroll} from '../../modules/domain/payroll/payroll-crm-facts.mjs';

function paid(f,id='100') {
 const delivery=f.service(id),item=f.data.visit_items.at(-1),visit=f.data.visits.at(-1);
 Object.assign(visit,{origin:'import',source_legacy_visit_id:'555'});
 delivery.sale_item_id='901';item.sale_item_id='901';
 f.data.sales.push(row('900',{state:'posted',client_id:'50',branch_id:'20'}));
 f.data.sale_items.push(row('901',{sale_id:'900',kind:'service',service_id:'70',quantity:'1',final_amount_minor:'10000'}));
 f.data.receivables=[row('902',{sale_item_id:'901',client_id:'50',origin_branch_id:'20',amount_minor:'10000',allocated_minor:'10000',cancelled_minor:'0',certificate_covered_minor:'0',outstanding_minor:'0'})];
 f.data.money_movements=[row('903',{client_id:'50',state:'posted',kind:'receipt',amount_minor:'10000',occurred_at:'2026-10-05T08:00:00Z',posted_at:'2026-10-05T08:00:00Z'})];
 f.data.payment_allocations=[row('904',{receivable_id:'902',money_movement_id:'903',amount_minor:'10000',allocated_at:'2026-10-05T08:00:01Z'})];
 return {delivery,item,visit};
}
const read=f=>buildCrmYclientsPayroll(f.data,{...f.options,requirePaymentProof:true,collectUnconfirmed:true});
test('fully settled archived delivery pays on the branch local visit day',async()=>{
 const f=await fixture();paid(f);f.data.visits[0].starts_at='2026-10-04T21:30:00Z';
 const result=read(f);assert.equal(result.total_minor,'1000');assert.equal(result.lines[0].parameters_snapshot_json.workDate,'2026-10-05');assert.deepEqual(result.issues,[]);
});
test('missing, partial, unposted or reversed-without-refund payment leaves a gap',async()=>{
 for(const mode of ['missing','partial','draft','reversed']){
  const f=await fixture();paid(f);
  if(mode==='missing')f.data.payment_allocations=[];
  if(mode==='partial'){f.data.payment_allocations[0].amount_minor='5000';f.data.receivables[0].allocated_minor='5000';f.data.receivables[0].outstanding_minor='5000';}
  if(mode==='draft')f.data.money_movements[0].state='draft';
  if(mode==='reversed')f.data.payment_allocations.push(row('905',{receivable_id:'902',money_movement_id:'903',amount_minor:'10000',reverses_id:'904',allocated_at:'2026-10-13T10:00:00Z',operation_id:'77'}));
  const result=read(f);assert.equal(result.lines.length,0,mode);assert.equal(result.issues[0].code,'PAYROLL_VISIT_PAYMENT_UNCONFIRMED',mode);
 }
});
test('unconfirmed delivery does not hide a different fully paid employee visit',async()=>{
 const f=await fixture();paid(f);f.service('101');
 const result=read(f);assert.equal(result.total_minor,'1000');assert.equal(result.lines.length,1);assert.equal(result.issues.length,1);
});
test('real read preview aggregates only confirmed daily accruals over 1, 10, 20 days and a month',async()=>{
 const {readCurrentPayrollPreview}=await import('../../modules/domain/payroll/payroll-crm-preview.mjs');
 const f=await fixture();paid(f);f.data.visits[0].starts_at='2026-11-05T10:00:00Z'; const prior=f.tx.list;f.tx.list=async(handle,options)=>f.data[handle]?prior(handle,options):[];
 const actor={...f.actor,superuser:true};
 const before=structuredClone(f.data);
 for(const [from,to] of [['2026-11-05','2026-11-05'],['2026-11-01','2026-11-10'],['2026-11-01','2026-11-20'],['2026-11-01','2026-11-30']]){
  const result=await readCurrentPayrollPreview(f.tx,actor,{networkId:'1',branchId:'20',employeeId:'30',dateFrom:from,dateTo:to,view:'settlements'});
  assert.equal(result.totals?.accruedMinor,'1000',JSON.stringify(result));assert.equal(result.rows[0].accruedMinor,'1000');
 }
 assert.deepEqual(f.data,before);
});
test('a confirmed full refund preserves the original day and reverses on its own day',async()=>{
 const f=await fixture(); const {delivery}=paid(f);
 f.data.receivables[0].allocated_minor='0';f.data.receivables[0].cancelled_minor='10000';
 f.data.payment_allocations.push(row('905',{receivable_id:'902',money_movement_id:'903',amount_minor:'10000',reverses_id:'904',allocated_at:'2026-10-13T10:00:00Z',operation_id:'77'}));
 f.data.money_movements.push(row('909',{client_id:'50',state:'posted',kind:'refund',amount_minor:'10000',operation_id:'77'}));
 f.data.refunds.push(row('906',{sale_id:'900',client_id:'50',branch_id:'20',state:'posted',operation_id:'77',refund_minor:'10000',money_movement_id:'909'}));
 f.data.refund_items.push(row('907',{refund_id:'906',sale_item_id:'901',quantity:'1',refund_minor:'10000',cancel_obligation_minor:'0'}));
 f.data.service_deliveries.push(row('908',{...delivery,recordID:'908',reverses_id:delivery.recordID,operation_id:'77',occurred_at:'2026-10-13T10:00:00Z'}));
 const result=read(f);assert.equal(result.total_minor,'0');assert.deepEqual(result.lines.map(line=>[line.parameters_snapshot_json.workDate,line.amount_minor]),[['2026-10-05','1000'],['2026-10-13','-1000']]);
});
test('ordinary paid CRM and archived visits share the same payment gate',async()=>{
 const f=await fixture();paid(f);delete f.data.visits[0].source_legacy_visit_id;f.data.visits[0].origin='admin';
 assert.equal(read(f).total_minor,'1000');
});
test('package consumption requires the original product sale to be fully paid',async()=>{
 const f=await fixture();const delivery=f.service();f.data.visit_items[0].client_product_unit_id='203';
 f.data.sales.push(row('200',{state:'posted',seller_id:'31',branch_id:'20',client_id:'50',sold_at:'2026-10-02T10:00:00Z'}));
 f.data.sale_items.push(row('201',{sale_id:'200',kind:'package',quantity:'1',final_amount_minor:'10000'}));
 f.data.client_products.push(row('202',{client_id:'50',sale_item_id:'201'}));
 f.data.client_product_units.push(row('203',{client_product_id:'202',unit_kind:'procedure',service_id:'70',allocated_revenue_minor:'10000',issued_quantity:'1'}));
 f.data.product_movements.push(row('204',{kind:'consume',unit_id:'203',service_delivery_id:delivery.recordID,quantity:'1',occurred_at:'2026-10-05T12:00:00Z'}));
 let result=read(f);assert.equal(result.lines.length,0);assert.equal(result.issues[0]?.code,'PAYROLL_VISIT_PAYMENT_UNCONFIRMED');
 f.data.receivables=[row('210',{sale_item_id:'201',client_id:'50',origin_branch_id:'20',amount_minor:'10000',allocated_minor:'10000',cancelled_minor:'0',certificate_covered_minor:'0',outstanding_minor:'0'})];
 f.data.money_movements=[row('211',{client_id:'50',state:'posted',kind:'receipt',amount_minor:'10000',occurred_at:'2026-10-02T10:00:00Z',posted_at:'2026-10-02T10:00:00Z'})];
 f.data.payment_allocations=[row('212',{receivable_id:'210',money_movement_id:'211',amount_minor:'10000',allocated_at:'2026-10-02T10:00:01Z'})];
 const before=structuredClone(f.data);result=read(f);assert.equal(result.total_minor,'1000');assert.equal(result.lines[0].parameters_snapshot_json.workDate,'2026-10-05');assert.deepEqual(result.issues,[]);assert.deepEqual(f.data,before);
});
test('real preview preserves paid amount and marks an unconfirmed visit for the same employee',async()=>{
 const {readCurrentPayrollPreview}=await import('../../modules/domain/payroll/payroll-crm-preview.mjs');
 const f=await fixture();paid(f);f.service('101');const prior=f.tx.list;f.tx.list=async(handle,options)=>f.data[handle]?prior(handle,options):[];
 const result=await readCurrentPayrollPreview(f.tx,{...f.actor,superuser:true},{networkId:'1',branchId:'20',employeeId:'30',dateFrom:'2026-10-02',dateTo:'2026-10-15',view:'settlements'});
 assert.equal(result.rows[0].accruedMinor,'1000');assert.equal(result.totals,null);assert.equal(result.coverage.complete,false);
 assert.ok(result.rows[0].issues.some(i=>i.code==='PAYROLL_VISIT_PAYMENT_UNCONFIRMED'));
});
test('foreign or mismatched delivery reversal cannot prove a refund',async()=>{
 for(const patch of [{employee_id:'31'},{branch_id:'21'},{client_id:'51'},{operation_id:'78'}]){
  const f=await fixture(); const {delivery}=paid(f);f.data.receivables[0].allocated_minor='0';f.data.receivables[0].cancelled_minor='10000';
  f.data.payment_allocations.push(row('905',{receivable_id:'902',money_movement_id:'903',amount_minor:'10000',reverses_id:'904',allocated_at:'2026-10-13T10:00:00Z',operation_id:'77'}));
  f.data.money_movements.push(row('909',{client_id:'50',state:'posted',kind:'refund',amount_minor:'10000',operation_id:'77'}));
  f.data.refunds.push(row('906',{sale_id:'900',client_id:'50',branch_id:'20',state:'posted',operation_id:'77',refund_minor:'10000',money_movement_id:'909'}));
  f.data.refund_items.push(row('907',{refund_id:'906',sale_item_id:'901',quantity:'1',refund_minor:'10000',cancel_obligation_minor:'0'}));
  f.data.service_deliveries.push(row('908',{...delivery,recordID:'908',reverses_id:delivery.recordID,operation_id:'77',occurred_at:'2026-10-13T10:00:00Z',...patch}));
  try { const result=read(f);assert.equal(result.lines.length,0);assert.equal(result.issues[0].code,'PAYROLL_VISIT_PAYMENT_UNCONFIRMED'); }
  catch(error) { assert.equal(error.code,'INVALID_DELIVERY_REVERSAL'); }
 }
});
test('a mismatched sale visit or invalid payment chronology is not proof',async()=>{
 for(const mode of ['other_visit','missing_date','future','unposted']){
  const f=await fixture();paid(f);
  if(mode==='other_visit')f.data.sales[0].visit_id='different';
  if(mode==='missing_date')delete f.data.payment_allocations[0].allocated_at;
  if(mode==='future')f.data.payment_allocations[0].allocated_at='2999-01-01T00:00:00Z';
  if(mode==='unposted')delete f.data.money_movements[0].posted_at;
  const result=read(f);assert.equal(result.lines.length,0,mode);assert.equal(result.issues[0].code,mode==='other_visit'?'PAYROLL_DELIVERY_SOURCE_MISMATCH':'PAYROLL_VISIT_PAYMENT_UNCONFIRMED',mode);
 }
});
test('a late rule version does not establish a historical rate',async()=>{
 const f=await fixture();paid(f);f.options.from='2026-10-01';
 assert.throws(()=>read(f),{code:'SCHEME_PERIOD_MISMATCH'});
});
test('a malformed historical item leaves the independent paid visit visible',async()=>{
 const f=await fixture();paid(f);f.service('101');f.data.visit_items[1].quantity=null;
 const result=read(f);assert.equal(result.total_minor,'1000');assert.equal(result.lines.length,1);assert.equal(result.issues[0].code,'INVALID_QUANTITY');
});
test('comparison-only source does not replace a paid visit or prove history complete',async()=>{
 const {readCurrentPayrollPreview}=await import('../../modules/domain/payroll/payroll-crm-preview.mjs');
 const {payrollPreviewFactsHash}=await import('../../modules/domain/payroll/payroll-source-preview.mjs');
 const f=await fixture();paid(f);f.data.payroll_source_snapshots=[row('999',{status:'source',branch_id:'20',period_from:'2026-10-02',period_to:'2026-10-15',coverage_json:{sourceReportedTotalsOnly:true,complete:false,verified:false,factsHash:payrollPreviewFactsHash([]),employeeControls:[{employeeId:'30',totalMinor:'999999'}]}})];
 const prior=f.tx.list;f.tx.list=async(handle,options)=>f.data[handle]?prior(handle,options):[];
 const result=await readCurrentPayrollPreview(f.tx,{...f.actor,superuser:true},{networkId:'1',branchId:'20',employeeId:'30',dateFrom:'2026-10-02',dateTo:'2026-10-15',view:'settlements'});
 assert.equal(result.rows[0].accruedMinor,'1000');assert.equal(result.totals,null);assert.ok(result.issues.some(i=>i.code==='PAYROLL_HISTORY_COVERAGE_UNCONFIRMED'));
});
test('native preview enforces branch, network and own-employee scope before reading',async()=>{
 const {readCurrentPayrollPreview}=await import('../../modules/domain/payroll/payroll-crm-preview.mjs');const f=await fixture();paid(f);
 const q={networkId:'1',branchId:'20',employeeId:'30',dateFrom:'2026-10-02',dateTo:'2026-10-15',view:'settlements'};
 const own=()=>({ownEmployeeOnly:true});const actor={...f.actor,employeeId:'30',branches:['20']};
 await assert.rejects(readCurrentPayrollPreview(f.tx,actor,{...q,networkId:'2'},{authorizeRead:own}),{code:'NETWORK_FORBIDDEN'});
 await assert.rejects(readCurrentPayrollPreview(f.tx,actor,{...q,branchId:'21'},{authorizeRead:own}),{code:'BRANCH_FORBIDDEN'});
 await assert.rejects(readCurrentPayrollPreview(f.tx,actor,{...q,employeeId:'31'},{authorizeRead:own}),{code:'EMPLOYEE_FORBIDDEN'});
});
test('posted refund without allocation reversal cannot confirm an accrual',async()=>{
 const f=await fixture();paid(f);f.data.money_movements.push(row('909',{client_id:'50',state:'posted',kind:'refund',amount_minor:'10000',operation_id:'77'}));
 f.data.refunds.push(row('906',{sale_id:'900',client_id:'50',branch_id:'20',state:'posted',operation_id:'77',refund_minor:'10000',money_movement_id:'909'}));
 f.data.refund_items.push(row('907',{refund_id:'906',sale_item_id:'901',quantity:'1',refund_minor:'10000',cancel_obligation_minor:'0'}));
 const result=read(f);assert.equal(result.lines.length,0);assert.equal(result.issues[0].code,'PAYROLL_VISIT_PAYMENT_UNCONFIRMED');
});
test('certificate with an unverified different holder cannot prove settlement',async()=>{
 const f=await fixture();const delivery=f.service();delivery.sale_item_id='901';f.data.visit_items[0].sale_item_id='901';
 f.data.sales.push(row('900',{state:'posted',client_id:'50',branch_id:'20'}));
 f.data.sale_items.push(row('901',{sale_id:'900',kind:'service',service_id:'70',quantity:'1',final_amount_minor:'10000'}));
 f.data.receivables=[row('902',{sale_item_id:'901',client_id:'50',origin_branch_id:'20',amount_minor:'10000',allocated_minor:'0',cancelled_minor:'0',certificate_covered_minor:'10000',outstanding_minor:'0'})];
 f.data.client_products.push(row('903',{kind:'certificate',client_id:'51'}));f.data.client_product_units.push(row('904',{client_product_id:'903',unit_kind:'money'}));
 f.data.product_movements.push(row('905',{unit_id:'904',kind:'consume',amount_minor:'10000',certificate_allocation_id:'906',operation_id:'77'}));
 f.data.certificate_allocations=[row('906',{unit_id:'904',product_movement_id:'905',receivable_id:'902',client_id:'50',branch_id:'20',amount_minor:'10000',operation_id:'77'})];
 const result=read(f);assert.equal(result.lines.length,0);assert.equal(result.issues[0].code,'PAYROLL_VISIT_PAYMENT_UNCONFIRMED');
});
test('an aggregate control cannot turn missing visit evidence into a known zero',async()=>{
 const {readCurrentPayrollPreview}=await import('../../modules/domain/payroll/payroll-crm-preview.mjs');
 const {payrollPreviewFactsHash}=await import('../../modules/domain/payroll/payroll-source-preview.mjs');
 const f=await fixture();f.data.payroll_source_snapshots=[row('999',{status:'source',branch_id:'20',period_from:'2026-10-02',period_to:'2026-10-15',coverage_json:{sourceReportedTotalsOnly:true,complete:false,verified:false,factsHash:payrollPreviewFactsHash([]),employeeControls:[{employeeId:'30',totalMinor:'999999'}]}})];
 const prior=f.tx.list;f.tx.list=async(handle,options)=>f.data[handle]?prior(handle,options):[];
 const result=await readCurrentPayrollPreview(f.tx,{...f.actor,superuser:true},{networkId:'1',branchId:'20',employeeId:'30',dateFrom:'2026-10-02',dateTo:'2026-10-15',view:'settlements'});
 assert.equal(result.rows[0].accruedMinor,null);assert.equal(result.totals,null);assert.equal(result.coverage.complete,false);
});
test('an attended historical visit without an employee reports a network-scope gap',async()=>{
 const {readCurrentPayrollPreview}=await import('../../modules/domain/payroll/payroll-crm-preview.mjs');
 const f=await fixture();paid(f);f.data.lifecycle_states=[row('930',{entity_kind:'visit',counts_as_attended:true})];
 f.data.visits.push(row('931',{branch_id:'20',employee_id:null,client_id:null,source_legacy_visit_id:'932',state_id:'930',starts_at:'2026-10-06T12:00:00Z'}));
 const prior=f.tx.list;f.tx.list=async(handle,options)=>f.data[handle]?prior(handle,options):[];
 const result=await readCurrentPayrollPreview(f.tx,{...f.actor,superuser:true},{networkId:'1',branchId:'20',dateFrom:'2026-10-02',dateTo:'2026-10-15',view:'settlements'});
 assert.equal(result.rows[0].accruedMinor,'1000');assert.equal(result.totals,null);assert.ok(result.issues.some(i=>i.code==='PAYROLL_IMPORTED_EMPLOYEE_UNCONFIRMED'));
});
test('a paid sale attached to the visit item after delivery still proves the same visit',async()=>{
 const f=await fixture();const {delivery,visit}=paid(f);delete delivery.sale_item_id;f.data.sales[0].visit_id=visit.recordID;
 const result=read(f);assert.equal(result.total_minor,'1000');assert.equal(result.lines.length,1);assert.deepEqual(result.issues,[]);
});
test('late sale requires exact visit and cannot conflict with a delivery sale',async()=>{
 for(const mode of ['missing_visit','other_visit','conflicting']){
  const f=await fixture();const {delivery,visit}=paid(f);f.data.sales[0].visit_id=visit.recordID;
  if(mode==='missing_visit'){delete delivery.sale_item_id;delete f.data.sales[0].visit_id;}
  if(mode==='other_visit'){delete delivery.sale_item_id;f.data.sales[0].visit_id='other';}
  if(mode==='conflicting')delivery.sale_item_id='other';
  const result=read(f);assert.equal(result.lines.length,0,mode);assert.ok(result.issues.length,mode);
 }
});
test('real preview includes payment attached after completion and the retail sale',async()=>{
 const {readCurrentPayrollPreview}=await import('../../modules/domain/payroll/payroll-crm-preview.mjs');
 const f=await fixture();const {delivery,visit}=paid(f);delete delivery.sale_item_id;f.data.sales[0].visit_id=visit.recordID;f.goods();
 const prior=f.tx.list;f.tx.list=async(handle,options)=>f.data[handle]?prior(handle,options):[];
 const result=await readCurrentPayrollPreview(f.tx,{...f.actor,superuser:true},{networkId:'1',branchId:'20',employeeId:'30',dateFrom:'2026-10-02',dateTo:'2026-10-15',view:'settlements'});
 assert.equal(result.totals?.accruedMinor,'1500',JSON.stringify(result));assert.equal(result.rows[0].accruedMinor,'1500');
});
async function productPurchase(){
 const f=await fixture();const delivery=f.service();f.data.visit_items[0].client_product_unit_id='203';
 f.data.sales.push(row('200',{state:'posted',seller_id:'31',branch_id:'20',client_id:'50',sold_at:'2026-10-02T10:00:00Z'}));
 f.data.sale_items.push(row('201',{sale_id:'200',kind:'package',quantity:'1',final_amount_minor:'10000'}));
 f.data.client_products.push(row('202',{client_id:'50',sale_item_id:'201'}));
 f.data.client_product_units.push(row('203',{client_product_id:'202',unit_kind:'procedure',service_id:'70',allocated_revenue_minor:'10000',issued_quantity:'1'}));
 f.data.product_movements.push(row('204',{kind:'consume',unit_id:'203',service_delivery_id:delivery.recordID,quantity:'1',occurred_at:'2026-10-05T12:00:00Z'}));
 f.data.receivables=[row('210',{sale_item_id:'201',client_id:'50',origin_branch_id:'20',amount_minor:'10000',allocated_minor:'10000',cancelled_minor:'0',certificate_covered_minor:'0',outstanding_minor:'0'})];
 f.data.money_movements=[row('211',{client_id:'50',state:'posted',kind:'receipt',amount_minor:'10000',occurred_at:'2026-10-02T10:00:00Z',posted_at:'2026-10-02T10:00:00Z'})];
 f.data.payment_allocations=[row('212',{receivable_id:'210',money_movement_id:'211',amount_minor:'10000',allocated_at:'2026-10-02T10:00:01Z'})];return f;
}
test('product issuance does not prove repayment: partial debt, unposted receipts and reversals stay incomplete',async()=>{
 for(const mode of ['no_due','partial','draft','foreign','overallocated','reversed','refund']){
  const f=await productPurchase();
  if(mode==='no_due')f.data.receivables=[];
  if(mode==='partial'){f.data.payment_allocations[0].amount_minor='5000';f.data.receivables[0].allocated_minor='5000';f.data.receivables[0].outstanding_minor='5000';}
  if(mode==='draft')f.data.money_movements[0].state='draft';
  if(mode==='foreign')f.data.money_movements[0].client_id='51';
  if(mode==='overallocated')f.data.payment_allocations.push(row('213',{receivable_id:'210',money_movement_id:'211',amount_minor:'1000',allocated_at:'2026-10-02T10:00:01Z'}));
  if(mode==='reversed')f.data.payment_allocations.push(row('213',{receivable_id:'210',money_movement_id:'211',amount_minor:'10000',reverses_id:'212',allocated_at:'2026-10-10T10:00:00Z'}));
  if(mode==='refund'){f.data.refunds.push(row('214',{state:'posted',sale_id:'200'}));f.data.refund_items.push(row('215',{refund_id:'214',sale_item_id:'201',refund_minor:'10000'}));}
  const result=read(f);assert.equal(result.lines.length,0,mode);assert.equal(result.issues[0]?.code,'PAYROLL_VISIT_PAYMENT_UNCONFIRMED',mode);
 }
});
test('unresolved source opening is a gap, not a fabricated product sale',async()=>{
 const f=await productPurchase();delete f.data.client_products[0].sale_item_id;f.data.client_products[0].configuration_snapshot_json={origin:'yclients_opening_v1'};
 const before=structuredClone(f.data);const result=read(f);assert.equal(result.lines.length,0);assert.equal(result.issues[0].code,'PAYROLL_VISIT_PAYMENT_UNCONFIRMED');assert.deepEqual(f.data,before);
});
test('real preview restores the service after a full visit payment reversal and a new payment',async()=>{
 const {readCurrentPayrollPreview}=await import('../../modules/domain/payroll/payroll-crm-preview.mjs');
 const f=await fixture();const {delivery,visit}=paid(f);delete delivery.sale_item_id;f.data.sales[0].visit_id=visit.recordID;
 Object.assign(f.data.money_movements[0],{visit_id:visit.recordID,sale_id:'900',cash_branch_id:'20',cash_account_id:'400'});
 const t='2026-10-07T10:00:00Z';
 f.data.money_movements.push(row('910',{client_id:'50',visit_id:visit.recordID,sale_id:'900',cash_branch_id:'20',cash_account_id:'400',kind:'refund',state:'posted',reverses_id:'903',operation_id:'911',amount_minor:'10000',occurred_at:t,posted_at:t}));
 f.data.payment_allocations.push(row('912',{receivable_id:'902',money_movement_id:'903',amount_minor:'10000',reverses_id:'904',operation_id:'911',allocated_at:t}));
 f.data.receivables[0].allocated_minor='0';f.data.receivables[0].outstanding_minor='10000';f.goods();
 const old=f.tx.list;f.tx.list=async(handle,options)=>f.data[handle]?old(handle,options):[];
 const actor={...f.actor,superuser:true},query={networkId:'1',branchId:'20',employeeId:'30',dateFrom:'2026-10-02',dateTo:'2026-10-15',view:'settlements'};
 let result=await readCurrentPayrollPreview(f.tx,actor,query);
 assert.equal(result.rows[0].accruedMinor,'500');assert.equal(result.totals,null);assert.ok(result.issues.some(i=>i.code==='PAYROLL_VISIT_PAYMENT_UNCONFIRMED'));
 f.data.money_movements.push(row('913',{client_id:'50',visit_id:visit.recordID,sale_id:'900',cash_branch_id:'20',cash_account_id:'400',kind:'receipt',state:'posted',amount_minor:'10000',occurred_at:t,posted_at:t}));
 f.data.payment_allocations.push(row('914',{receivable_id:'902',money_movement_id:'913',amount_minor:'10000',allocated_at:t}));
 f.data.receivables[0].allocated_minor='10000';f.data.receivables[0].outstanding_minor='0';
 result=await readCurrentPayrollPreview(f.tx,actor,query);
 assert.equal(result.totals?.accruedMinor,'1500',JSON.stringify(result));assert.equal(result.rows[0].accruedMinor,'1500');
});
test('a fully certificate-covered service accrues on its visit day without a new cash receipt',async()=>{
 const f=await fixture();paid(f);f.data.money_movements=[];f.data.payment_allocations=[];
 Object.assign(f.data.receivables[0],{allocated_minor:'0',certificate_covered_minor:'10000'});
 f.data.client_products.push(row('920',{kind:'certificate',client_id:'50'}));
 f.data.client_product_units.push(row('921',{client_product_id:'920',unit_kind:'money',issued_minor:'10000',remaining_minor:'0'}));
 f.data.product_movements.push(row('922',{unit_id:'921',kind:'issue',amount_minor:'10000',occurred_at:'2026-10-01T10:00:00Z'}),row('923',{unit_id:'921',kind:'consume',amount_minor:'10000',certificate_allocation_id:'924',operation_id:'925',occurred_at:'2026-10-05T09:00:00Z'}));
 f.data.certificate_allocations=[row('924',{unit_id:'921',product_movement_id:'923',receivable_id:'902',client_id:'50',branch_id:'20',amount_minor:'10000',operation_id:'925',allocated_at:'2026-10-05T09:00:00Z'})];
 const before=structuredClone(f.data),result=read(f);assert.equal(result.total_minor,'1000',JSON.stringify(result));assert.equal(result.lines[0].parameters_snapshot_json.workDate,'2026-10-05');assert.deepEqual(result.issues,[]);assert.deepEqual(f.data,before);
});
