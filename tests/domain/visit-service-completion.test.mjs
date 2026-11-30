import test from 'node:test';
import assert from 'node:assert/strict';
import {visitTransition} from '../../modules/domain/visits/booking.mjs';
import {deriveServiceCompletion} from '../../modules/domain/visits/visit-service-completion-context.mjs';
import {deriveVisitProcedureCoverage} from '../../modules/domain/visits/visit-procedure-coverage.mjs';
import {requiresStoredReceiptReplayAuthorization} from '../../modules/domain/operations/stored-receipt-replay.mjs';

function fixture(){
 let data={};let next=100;
 const add=(module,id,fields)=>{const row={recordID:id,network_id:'1',revision:1,...fields};(data[module]??=[]).push(row);return row;};
 add('clients','40',{});add('visits','20',{client_id:'40',branch_id:'10',employee_id:'30',state_id:'51',starts_at:'2026-01-01T10:00:00Z',ends_at:'2026-01-01T11:00:00Z'});
 add('lifecycle_states','51',{entity_kind:'visit',code:'arrived',active:true,counts_as_attended:true});
 add('visit_items','21',{visit_id:'20',service_id:'71',quantity:'1',client_product_unit_id:'60'});
 add('visit_items','22',{visit_id:'20',service_id:'72',quantity:'1',sale_item_id:'81'});
 add('client_products','61',{client_id:'40',state:'active',allowed_branch_ids:['10']});
 add('client_product_units','60',{client_product_id:'61',unit_kind:'procedure',service_id:'71',remaining_quantity:'2'});
 add('sales','80',{client_id:'40',branch_id:'10',state:'posted',total_minor:'50000'});
 add('sale_items','81',{sale_id:'80',kind:'service',service_id:'72',quantity:'1'});
 add('receivables','83',{client_id:'40',sale_item_id:'81',origin_branch_id:'10',outstanding_minor:'30000',allocated_minor:'20000',due_at:'2099-01-01'});
 add('money_movements','84',{client_id:'40',kind:'receipt',state:'posted',cash_branch_id:'10',amount_minor:'20000'});
 add('sales_policies','90',{publication_state:'published',effective_from:'2020-01-01',existing_product_with_debt_json:{allow:true}});
 const tx={networkId:'1',operationId:'7',async lock(){},async get(module,id){const row=(data[module]??[]).find(row=>row.recordID===id);assert.ok(row,`${module}/${id}`);return structuredClone(row);},async list(module,{where={}}={}){return structuredClone((data[module]??[]).filter(row=>Object.entries(where).every(([k,v])=>String(row[k])===String(v))));},async create(module,fields){return structuredClone(add(module,String(next++),fields));},async update(module,id,fields){const row=data[module].find(row=>row.recordID===id);Object.assign(row,fields,{revision:row.revision+1});return structuredClone(row);}};
 const actor={networkId:'1',superuser:true,branches:['10']},request={networkId:'1',visitId:'20',mode:'complete_services',expectedRevision:1};
 const run=async r=>{const before=structuredClone(data);try{return await visitTransition(tx,actor,r);}catch(error){data=before;throw error;}};
 return{tx,actor,request,run,rows:module=>data[module]??[],add};
}
const hasCode=code=>error=>error.code===code;
test('mixed services create two deliveries, one consumption and preserve the existing debt',async()=>{
 const f=fixture(),result=await f.run(f.request);
 assert.equal(result.visit.state_id,'51');assert.equal(result.visit.revision,2);assert.equal(result.deliveries.length,2);
 assert.deepEqual(f.rows('product_movements').map(x=>[x.kind,x.quantity]),[['consume','1']]);assert.equal(f.rows('client_product_units')[0].remaining_quantity,'1.0000');
 assert.equal(f.rows('receivables')[0].outstanding_minor,'30000');assert.equal(f.rows('money_movements').length,1);
 await assert.rejects(f.run({...f.request,expectedRevision:2}),hasCode('VISIT_ALREADY_DELIVERED'));
});
test('missing sold line, stale revision and wrong branch are rejected before delivery',async()=>{
 for(const variant of ['missing','revision','branch']){const f=fixture();if(variant==='missing')f.rows('visit_items')[1].sale_item_id=null;if(variant==='branch')f.rows('sales')[0].branch_id='11';await assert.rejects(f.run({...f.request,expectedRevision:variant==='revision'?2:1}),hasCode({missing:'VISIT_SALE_REQUIRED',revision:'REVISION_CONFLICT',branch:'VISIT_SALE_MISMATCH'}[variant]));assert.equal(f.rows('service_deliveries').length,0);}
});
test('insufficient procedures roll back all deliveries',async()=>{const f=fixture();f.rows('client_product_units')[0].remaining_quantity='0';await assert.rejects(f.run(f.request),hasCode('PRODUCT_EXHAUSTED'));assert.equal(f.rows('service_deliveries').length,0);assert.equal(f.rows('product_movements').length,0);});
test('source pool coverage requires an explicit verified binding',()=>{
 const visit={recordID:'20',network_id:'1',client_id:'40',branch_id:'10',employee_id:'30'},item={recordID:'21',network_id:'1',visit_id:'20',service_id:'71',quantity:'1',client_product_unit_id:'60'},unit={recordID:'60',network_id:'1',client_product_id:'61',unit_kind:'procedure'},delivery={recordID:'101',network_id:'1',visit_id:'20',visit_item_id:'21',client_id:'40',branch_id:'10',employee_id:'30',service_id:'71',quantity:'1',operation_id:'7'},movement={recordID:'102',network_id:'1',unit_id:'60',visit_item_id:'21',service_delivery_id:'101',kind:'consume',quantity:'1',operation_id:'7'};
 const input={visit,visitItems:[item],productUnits:[unit],deliveries:[delivery],movements:[movement]};
 assert.equal(deriveVisitProcedureCoverage(input)[0].fullyCovered,false);assert.equal(deriveVisitProcedureCoverage({...input,serviceAllowed:()=>true})[0].fullyCovered,true);assert.equal(deriveVisitProcedureCoverage({...input,serviceAllowed:()=>false})[0].fullyCovered,false);
});
test('completion is structural and a partial history requires review',()=>{
 const visit={recordID:'20',network_id:'1',client_id:'40',branch_id:'10',employee_id:'30',ends_at:'x'},state={active:true,entity_kind:'visit',code:'arrived',counts_as_attended:true},item={recordID:'22',service_id:'72',quantity:'1',sale_item_id:'81'},sale={item:{kind:'service',service_id:'72'},sale:{state:'posted',client_id:'40',branch_id:'10'}};
 const input={visit,state,items:[item],deliveries:[],units:new Map(),sales:new Map([['81',sale]]),coverage:[],serviceAllowed:()=>false};
 assert.equal(deriveServiceCompletion(input).canComplete,true);const review=deriveServiceCompletion({...input,deliveries:[{visit_item_id:'22'}]});assert.equal(review.canComplete,false);assert.equal(review.lines[0].state,'requires_review');
 assert.equal(requiresStoredReceiptReplayAuthorization('WF-06',{mode:'complete_services'}),true);
});

test('scoped payment context exposes completion only with the necessary read permissions',async()=>{
 const {readVisitPaymentContext}=await import('../../modules/domain/visits/visit-payment-context.mjs');
 const f=fixture(),actor={...f.actor,id:'9',allowedActions:['WF-06']};
 const read=async(tx,actor,module,id)=>tx.get(module,id);
 const readPage=async(tx,actor,module,params)=>({records:await tx.list(module,{where:Object.fromEntries([...params.entries()].filter(([k])=>k.startsWith('filter.')).map(([k,v])=>[k.slice(7),v]))}),hasMore:false,nextCursor:null});
 const full=await readVisitPaymentContext(f.tx,actor,'20',{read,readPage});
 assert.equal(full.serviceCompletion.canComplete,true);assert.deepEqual(full.serviceCompletion.lines.map(line=>line.kind),['procedure','sale']);
 const limited={...actor,superuser:false,access:{allBranches:true,allEmployees:true,readableModules:['visits','clients','visit_items','client_products','client_product_units','service_deliveries','product_movements','lifecycle_states']}};
 const partial=await readVisitPaymentContext(f.tx,limited,'20',{read,readPage});assert.equal(partial.serviceCompletion,null);
});

test('read boundary verifies source pool, service, owner and branch before declaring coverage',async()=>{
 const {readVisitPaymentContext}=await import('../../modules/domain/visits/visit-payment-context.mjs');
 const {SOURCE_OPENING_SHA256}=await import('../../modules/domain/imports/source-opening-product.mjs');
 const f=fixture(),at='2026-01-01T00:00:00.000Z',product=f.rows('client_products')[0],unit=f.rows('client_product_units')[0];
 Object.assign(product,{branch_id:'10',source_snapshot_id:'91',issued_at:at,operation_id:'93',configuration_snapshot_json:{origin:'yclients_opening_v1',sourceOpening:{financialBasis:'unresolved',sourceKey:'yclients:624783:package:abc',asOf:at}}});
 Object.assign(unit,{service_id:null,source_pool_key:'pool',issued_quantity:'2',remaining_quantity:'1'});
 const source=f.add('source_package_snapshots','91',{client_id:'40',branch_id:'10',link_status:'matched',source_system:'yclients',source_tenant:'624783',source_instance_id:'abc',source_key:'yclients:624783:package:abc',source_file_sha256:SOURCE_OPENING_SHA256,captured_at:at,import_run_id:'92',operation_id:'93',rules_json:{rulesVerified:true},balance_json:[{poolKey:'pool',opening_quantity:'2',allowed_service_ids:['71'],allowed_service_ids_by_branch:{'10':['71']}}]});
 f.add('import_runs','92',{state:'succeeded',mode:'apply',source_system:'yclients',source_checksums_json:[SOURCE_OPENING_SHA256]});
 f.add('service_deliveries','94',{visit_id:'20',visit_item_id:'21',client_id:'40',branch_id:'10',employee_id:'30',service_id:'71',quantity:'1',operation_id:'95'});
 f.add('product_movements','96',{unit_id:'60',visit_item_id:'21',service_delivery_id:'94',kind:'consume',quantity:'1',operation_id:'95'});
 const actor={...f.actor,id:'9',allowedActions:['WF-05','WF-06']},read=async(tx,actor,module,id)=>tx.get(module,id),readPage=async(tx,actor,module,params)=>({records:await tx.list(module,{where:Object.fromEntries([...params.entries()].filter(([k])=>k.startsWith('filter.')).map(([k,v])=>[k.slice(7),v]))}),hasMore:false,nextCursor:null});
 const readContext=()=>readVisitPaymentContext(f.tx,actor,'20',{read,readPage});
 assert.equal((await readContext()).procedureCoverage[0].fullyCovered,true);
 source.rules_json.rulesVerified=false;assert.equal((await readContext()).procedureCoverage[0].fullyCovered,false);source.rules_json.rulesVerified=true;
 source.balance_json[0].allowed_service_ids=['72'];source.balance_json[0].allowed_service_ids_by_branch={'10':['72']};assert.equal((await readContext()).procedureCoverage[0].fullyCovered,false);
 source.balance_json[0].allowed_service_ids=['71'];source.balance_json[0].allowed_service_ids_by_branch={'10':['71']};product.allowed_branch_ids=['11'];assert.equal((await readContext()).procedureCoverage[0].fullyCovered,false);
 product.allowed_branch_ids=['10'];product.client_id='41';assert.equal((await readContext()).procedureCoverage,null);
});
