import test from 'node:test';
import assert from 'node:assert/strict';
import {combinePayrollReconciliation,readPayrollReconciliation} from '../../modules/domain/payroll/payroll-reconciliation.mjs';
import {DomainError} from '../../modules/domain/errors.mjs';

const range={dateFrom:'2026-10-01',dateTo:'2026-10-31'};
const src=(id,amount,extra={})=>({employeeId:String(id),employeeName:`Employee ${id}`,branchId:'2',state:'source',sourceMinor:amount,issues:[],...extra});
const crm=(id,amount)=>({employeeId:String(id),employeeName:`Employee ${id}`,branchId:'2',amountMinor:amount,coverage:{complete:true}});
const source=rows=>({rows,issues:[],coverage:{complete:true}});
const native=rows=>({rows,issues:[],coverage:{complete:true}});
const actor={networkId:'1',employeeId:'7',branches:['2'],superuser:false,access:{readableModules:['employees','payroll_lines','payroll_periods'],allEmployees:true,allBranches:false}};
const query={networkId:'1',view:'period',...range};
const tx={networkId:'1',async get(_,id){return {recordID:id,network_id:'1',full_name:`Employee ${id}`};},create(){throw Error('write');},update(){throw Error('write');}};

test('union keeps six CRM employees and three source employees, with exact large integers and known zero',()=>{
 const result=combinePayrollReconciliation(source([src(7,'900719925474099312345'),src(8,'0'),src(20,'42')]),native([crm(7,'900719925474099312346'),crm(8,'0'),crm(9,'1'),crm(10,'2'),crm(11,'3'),crm(12,'4')]),range);
 assert.equal(result.rows.length,7);const get=id=>result.rows.find(row=>row.employeeId===String(id));
 assert.equal(get(7).differenceMinor,'1');assert.equal(get(8).differenceMinor,'0');assert.equal(get(9).source.state,'missing');assert.equal(get(9).source.amountMinor,null);assert.equal(get(20).crm.state,'missing');assert.equal(get(20).differenceMinor,null);
 assert.equal(result.crm.amountMinor,'900719925474099312356');assert.equal(result.source.coverage.complete,false);
});
test('six CRM rows and three source rows retain all six employees',()=>{
 const result=combinePayrollReconciliation(source([src(7,'1'),src(8,'2'),src(9,'3')]),native([7,8,9,10,11,12].map(id=>crm(id,'1'))),range);
 assert.equal(result.rows.length,6);assert.equal(result.source.state,'incomplete');assert.equal(result.source.coverage.complete,false);assert.equal(result.crm.state,'available');assert.equal(result.crm.coverage.complete,true);
});
test('mismatched actual dates do not produce a difference',()=>{
 const result=combinePayrollReconciliation(source([src(7,'1',{calculationDateTo:'2026-10-15'})]),native([crm(7,'3')]),range);
 assert.equal(result.rows[0].differenceMinor,null);
});
test('incomplete source preserves known amount and partial dates but never invents difference',()=>{
 const result=combinePayrollReconciliation({rows:[src(7,'123',{partialPeriod:true,calculationDateTo:'2026-10-15',issues:[{code:'PARTIAL',message:'partial'}]})],issues:[],coverage:{complete:false}},native([crm(7,'234')]),range);
 assert.equal(result.rows[0].source.amountMinor,'123');assert.equal(result.rows[0].source.state,'incomplete');assert.equal(result.rows[0].source.dateTo,'2026-10-15');assert.equal(result.rows[0].differenceMinor,null);
});
test('both sides fail independently and retain their global issues',async()=>{
 const result=await readPayrollReconciliation(tx,actor,query,{readSource:async()=>{throw new DomainError('SOURCE_FAILURE','source',409);},readCrm:async()=>{throw new DomainError('CRM_FAILURE','crm',409);}});
 assert.deepEqual(result.rows,[]);assert.equal(result.source.state,'error');assert.equal(result.crm.state,'error');assert.equal(result.source.amountMinor,null);assert.equal(result.crm.issues[0].code,'CRM_FAILURE');
});
test('one side failure does not hide the other side',async()=>{
 const result=await readPayrollReconciliation(tx,actor,query,{readSource:async()=>source([src(7,'123')]),readCrm:async()=>{throw new DomainError('CRM_FAILURE','crm',409);}});
 assert.equal(result.rows[0].source.amountMinor,'123');assert.equal(result.rows[0].crm.state,'error');assert.equal(result.crm.state,'error');
});
test('scope and 403 errors abort the entire read',async()=>{
 for(const side of ['readSource','readCrm']) {const options={readSource:async()=>source([src(7,'1')]),readCrm:async()=>({lines:[]})};options[side]=async()=>{throw new DomainError('FORBIDDEN','no',403);};await assert.rejects(readPayrollReconciliation(tx,actor,query,options),{status:403});}
 await assert.rejects(readPayrollReconciliation(tx,actor,{...query,networkId:'9'}),{code:'NETWORK_FORBIDDEN'});
 await assert.rejects(readPayrollReconciliation(tx,actor,{...query,branchId:'3'}),{code:'BRANCH_FORBIDDEN'});
 const own={...actor,access:{...actor.access,allEmployees:false,ownEmployeeOnly:true}};
 await assert.rejects(readPayrollReconciliation(tx,own,{...query,employeeId:'8'}),{code:'EMPLOYEE_FORBIDDEN'});
});
test('CRM lines group by employee and branch without writes',async()=>{
 const result=await readPayrollReconciliation(tx,actor,query,{readSource:async()=>source([]),readCrm:async()=>({lines:[{employee_id:'7',branch_id:'2',amount_minor:'9007199254740993'},{employee_id:'7',branch_id:'2',amount_minor:'7'}]})});
 assert.equal(result.rows[0].crm.amountMinor,'9007199254741000');assert.equal(result.rows[0].source.state,'missing');
});

test('comparison alone permits source overlap; WF-22 and public preview retain guard',async()=>{
 const {fixture,row}=await import('./payroll-crm-fixture.mjs');
 const {previewCrmPayroll,previewCrmPayrollForReconciliation,payroll}=await import('../../modules/domain/reporting/reporting.mjs');
 const f=await fixture();const delivery=f.service();
 f.data.visit_items[0].sale_item_id='901';delivery.sale_item_id='901';
 f.data.sales.push(row('900',{state:'posted',client_id:'50',branch_id:'20'}));
 f.data.sale_items.push(row('901',{sale_id:'900',kind:'service',service_id:'70',quantity:'1',final_amount_minor:'10000'}));
 f.data.receivables=[row('902',{sale_item_id:'901',client_id:'50',origin_branch_id:'20',amount_minor:'10000',allocated_minor:'10000',cancelled_minor:'0',certificate_covered_minor:'0',outstanding_minor:'0'})];
 f.data.money_movements=[row('903',{client_id:'50',state:'posted',kind:'receipt',amount_minor:'10000',occurred_at:'2026-10-05T08:00:00Z',posted_at:'2026-10-05T08:00:00Z'})];
 f.data.payment_allocations=[row('904',{receivable_id:'902',money_movement_id:'903',amount_minor:'10000',allocated_at:'2026-10-05T08:00:01Z'})];
 f.data.payroll_source_snapshots=[row('900',{status:'source',branch_id:'20',period_from:'2026-10-02',period_to:'2026-10-15',coverage_json:{employeeControls:[{employeeId:'30'}]}})];
 const mem={networkId:'1',async list(handle,{where={}}={}){return (f.data[handle]??[]).filter(row=>Object.entries(where).every(([k,v])=>row[k]===v));},async get(handle,id){return (f.data[handle]??[]).find(row=>row.recordID===id);},async lock(){},create(){throw Error('unexpected write');},update(){throw Error('unexpected write');}};
 const owner={id:'10',networkId:'1',superuser:true,branches:['20']};
 const request={periodFrom:'2026-10-02',periodTo:'2026-10-15',branchIds:['20'],employeeIds:['30']};
 assert.equal((await previewCrmPayrollForReconciliation(mem,owner,request)).total_minor,'1000');
 await assert.rejects(previewCrmPayroll(mem,owner,{...request,reconciliationRead:true}),{code:'PAYROLL_SOURCE_OVERLAP'});
 await assert.rejects(payroll(mem,owner,{...request,mode:'calculate',reconciliationRead:true}),{code:'PAYROLL_SOURCE_OVERLAP'});
});

test('authenticated GET uses repeatable read and never writes; request flags cannot bypass validation',async()=>{
 const {createServer}=await import('../../modules/domain/server.mjs');
 const {definitions}=await import('../../modules/domain/config.mjs');
 const originalFetch=globalThis.fetch,queries=[],transactions=[];
 globalThis.fetch=async (url,options)=>String(url).includes('/auth/oauth2/userinfo') ? new Response(JSON.stringify({sub:'10'}),{status:200}) : originalFetch(url,options);
 const fakeTx={networkId:'1',registry:{namespaceID:'1',roles:{}},module(handle){return {definition:definitions[handle],moduleID:handle,table:'records'};},async get(handle,id){assert.equal(handle,'networks');return {recordID:id,module:handle,timezone:'Europe/Moscow'};},async query(sql){queries.push(sql);if(sql.startsWith('SET TRANSACTION READ ONLY'))return {rows:[]};assert.match(sql,/^\s*SELECT\b/i);if(sql.includes('SELECT id,name FROM users'))return {rows:[{id:'10',name:'Owner'}]};if(sql.includes('JOIN role_members'))return {rows:[{id:'1',handle:'super-admin'}]};return {rows:[]};},create(){throw Error('write');},update(){throw Error('write');}};
 const db={async transaction(fn,options){transactions.push(options);return fn(fakeTx);}};
 let server;
 try {
  ({server}=await createServer({db,handlers:{},prepareSchema:async()=>{}}));await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const url=`http://127.0.0.1:${server.address().port}/v1/payroll/reconciliation?networkId=1&dateFrom=2026-10-01&dateTo=2026-10-31&view=period`;
  const headers={authorization:'Bearer synthetic-session'};
  const response=await fetch(url,{headers});assert.equal(response.status,200);const body=await response.json();assert.equal(body.source.state,'error');assert.equal(body.crm.state,'error');
  assert.equal(transactions[0].isolation,'repeatable read');assert.equal(queries[0],'SET TRANSACTION READ ONLY');
  const invalid=await fetch(`${url}&reconciliationRead=true`,{headers});assert.equal(invalid.status,422);assert.equal((await invalid.json()).error.code,'UNKNOWN_QUERY_PARAMETER');
  const unauthenticated=await fetch(url);assert.equal(unauthenticated.status,401);
 } finally {globalThis.fetch=originalFetch;if(server)await new Promise(resolve=>server.close(resolve));}
});

test('SQL comparison follows partitioned payroll path using SELECT only',async()=>{
 const {fixture,row}=await import('./payroll-crm-fixture.mjs');
 const {definitions}=await import('../../modules/domain/config.mjs');
 const {encode}=await import('../../modules/domain/store.mjs');
 const {previewCrmPayrollForReconciliation}=await import('../../modules/domain/reporting/reporting.mjs');
 const f=await fixture();f.data.payroll_source_snapshots=[row('900',{status:'source',branch_id:'20',period_from:'2026-10-02',period_to:'2026-10-15',coverage_json:{employeeControls:[{employeeId:'30'}]}})];
 const names=Object.keys(definitions),calls=[];
 const sqlTx={networkId:'1',registry:{namespaceID:'1'},module(handle){return {moduleID:String(names.indexOf(handle)+1),table:'records',definition:definitions[handle]};},async query(sql,args){
  calls.push(sql);assert.match(sql,/^\s*SELECT\b/i);if(sql.startsWith('SELECT client_id::text FROM'))return {rows:[]};
  const handle=names[Number(args[0])-1],records=f.data[handle]??[];
  return {rows:records.filter(record=>/^\d+$/.test(record.recordID)&&BigInt(record.recordID)>BigInt(args[3])).map(record=>({id:record.recordID,revision:record.revision,values:encode(handle,record)}))};
 }};
 const result=await previewCrmPayrollForReconciliation(sqlTx,{id:'10',networkId:'1',superuser:true,branches:['20']},{periodFrom:'2026-10-02',periodTo:'2026-10-15',branchIds:['20'],employeeIds:['30']});
 assert.equal(result.total_minor,'0');assert.deepEqual(result.reconciliationCoverage,[{employeeId:'30',branchId:'20',complete:true}]);assert.ok(calls.some(sql=>sql.startsWith('SELECT client_id::text FROM')));assert.ok(calls.every(sql=>/^\s*SELECT\b/i.test(sql)));
});

test('reconciliation requires assignment coverage for the employee and branch over the employment period',async()=>{
 const {definitions}=await import('../../modules/domain/config.mjs');
 const {digest}=await import('../../modules/domain/store.mjs');
 const {motivationSchemeLegacyContent}=await import('../../modules/domain/operations/policies.mjs');
 const row=(recordID,values)=>({recordID,network_id:'1',revision:1,...values});
 const data=Object.fromEntries(Object.keys(definitions).map(name=>[name,[]]));
 data.employees=[row('7',{status:'active',full_name:'Employee 7',hired_on:'2020-01-01'})];
 data.branches=[row('2',{active:true,timezone:'Europe/Moscow'}),row('3',{active:true,timezone:'Europe/Moscow'})];
 const scheme=row('70',{policy_key:'pay',version:'1',publication_state:'published',effective_from:'2020-01-01T00:00:00Z',currency:'RUB',rounding_json:{mode:'half_up'},refund_adjustment_json:{method:'original_period'},test_cases_json:[]});scheme.content_hash=digest(motivationSchemeLegacyContent(scheme));data.motivation_schemes=[scheme];
 data.motivation_components=[row('72',{scheme_id:'70',code:'salary',name:'Salary',basis:'fixed',calculation:'fixed_amount',rate_minor:'100000',eligibility_json:{proration:'none'},credit_employee_rule_json:{role:'seller'},sort_order:'1'})];
 const assignment=(id,branch,from,to)=>row(id,{employee_id:'7',scheme_id:'70',branch_id:branch,valid_from:from,valid_to:to,individual_parameters_json:{variables:{}}});
 const mem={networkId:'1',async list(handle,{where={}}={}){return (data[handle]??[]).filter(record=>Object.entries(where).every(([k,v])=>record[k]===v));},async get(handle,id){return (data[handle]??[]).find(record=>record.recordID===id);}};
 const owner={id:'10',networkId:'1',superuser:true,branches:['2','3']};
 const read=()=>readPayrollReconciliation(mem,owner,{...query,employeeId:'7',branchId:'2'},{readSource:async()=>source([src(7,'100000')])});
 data.employee_motivation=[assignment('71','2','2026-10-01','2026-10-15')];
 let result=await read();assert.equal(result.rows[0].crm.amountMinor,'100000');assert.equal(result.rows[0].crm.state,'incomplete');assert.equal(result.rows[0].crm.coverage.complete,false);assert.equal(result.rows[0].differenceMinor,null);
 data.employee_motivation.push(assignment('73','2','2026-10-16','2026-10-31'));
 result=await read();assert.equal(result.rows[0].crm.state,'available');assert.equal(result.rows[0].differenceMinor,'100000');assert.equal(result.crm.coverage.complete,true);
 data.employee_motivation[1].valid_from='2026-10-17';
 result=await read();assert.equal(result.rows[0].crm.state,'incomplete');assert.equal(result.rows[0].differenceMinor,null);
 data.employee_motivation[1].branch_id='3';data.employee_motivation[1].valid_from='2026-10-16';
 result=await read();assert.equal(result.rows[0].crm.state,'incomplete');assert.equal(result.rows[0].differenceMinor,null);
 data.employees[0].hired_on='2026-10-16';data.employee_motivation=[assignment('74','2','2026-10-16','2026-10-31')];
 result=await read();assert.equal(result.rows[0].crm.state,'available');assert.equal(result.rows[0].differenceMinor,'0');
});

test('malformed source state, coverage, amount or partial metadata cannot establish a difference',()=>{
 for(const altered of [{state:'available'},{state:'blocked'},{state:null},{issues:null},{partialPeriod:'false'},{sourceMinor:'not-a-number'}]){
  const result=combinePayrollReconciliation(source([src(7,'100',altered)]),native([crm(7,'200')]),range);
  assert.equal(result.rows[0].source.state,'incomplete');assert.equal(result.rows[0].differenceMinor,null);
  assert.equal(result.rows[0].source.amountMinor,altered.sourceMinor ? null : '100');
 }
 const preview=combinePayrollReconciliation(source([src(7,'100',{state:'preview'})]),native([crm(7,'200')]),range);
 assert.equal(preview.rows[0].differenceMinor,'100');
 const noProof=combinePayrollReconciliation({rows:[src(7,'100')],issues:[]},native([crm(7,'200')]),range);
 assert.equal(noProof.rows[0].source.state,'incomplete');assert.equal(noProof.rows[0].differenceMinor,null);
});

test('missing or duplicate CRM coverage proof keeps a known amount incomplete',async()=>{
 for(const proof of [undefined,[],[{employeeId:'7',branchId:'2',complete:true},{employeeId:'7',branchId:'2',complete:true}]]){
  const result=await readPayrollReconciliation(tx,actor,query,{readSource:async()=>source([src(7,'100')]),readCrm:async()=>({lines:[{employee_id:'7',branch_id:'2',amount_minor:'200'}],reconciliationCoverage:proof})});
  assert.equal(result.rows[0].crm.amountMinor,'200');assert.equal(result.rows[0].crm.state,'incomplete');assert.equal(result.rows[0].crm.issues[0].code,'CRM_ASSIGNMENT_COVERAGE_INCOMPLETE');assert.equal(result.rows[0].differenceMinor,null);
 }
});
test('SQL comparison does not turn an imported attended visit with unknown client into zero',async()=>{
 const {fixture,row}=await import('./payroll-crm-fixture.mjs');
 const {definitions}=await import('../../modules/domain/config.mjs');
 const {encode}=await import('../../modules/domain/store.mjs');
 const {previewCrmPayrollForReconciliation}=await import('../../modules/domain/reporting/reporting.mjs');
 const f=await fixture();f.data.payroll_source_snapshots=[];
 f.data.lifecycle_states=[row('6001',{entity_kind:'visit',counts_as_attended:true,code:'arrived'})];
 f.data.visits=[row('6000',{employee_id:'30',branch_id:'20',source_legacy_visit_id:'7000',client_id:null,state_id:'6001',starts_at:'2026-10-05T10:00:00Z'})];
 const names=Object.keys(definitions),calls=[];
 const tx={networkId:'1',registry:{namespaceID:'1'},module(handle){return {moduleID:String(names.indexOf(handle)+1),table:'records',definition:definitions[handle]};},async query(sql,args){
  calls.push(sql);if(sql.startsWith('SELECT client_id::text FROM'))return {rows:[]};
  const handle=names[Number(args[0])-1],records=f.data[handle]??[];
  return {rows:records.filter(record=>/^\d+$/.test(record.recordID)&&BigInt(record.recordID)>BigInt(args[3])).map(record=>({id:record.recordID,revision:record.revision,values:encode(handle,record)}))};
 }};
 await assert.rejects(previewCrmPayrollForReconciliation(tx,{networkId:'1',superuser:true,branches:['20']},{periodFrom:'2026-10-02',periodTo:'2026-10-15',branchIds:['20'],employeeIds:['30']}),{code:'PAYROLL_IMPORTED_DELIVERY_UNCONFIRMED'});
 assert.ok(calls.some(sql=>sql.includes("'employee_id'") && sql.includes('SELECT r.*')));
});
