import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture,row} from './payroll-crm-fixture.mjs';
import {createPayrollFactsImporter,PAYROLL_PAID_FACTS_FORMAT,PAYROLL_FACTS_PROFILE} from '../../modules/domain/payroll/payroll-source-facts.mjs';
import {payrollPreviewFactsHash,payrollPreviewSettingsHash} from '../../modules/domain/payroll/payroll-source-preview.mjs';
import {readCurrentPayrollPreview} from '../../modules/domain/payroll/payroll-crm-preview.mjs';

async function setup(change=()=>{}){
 const f=await fixture(change);f.data.services.push(row('70',{name:'Synthetic service'}));f.alias('services','70','700');
 for(const handle of ['payroll_source_snapshots','payroll_source_facts','receivables','payment_allocations','legacy_visits'])f.data[handle]=[];
 f.data.payroll_source_snapshots.push(row('5000',{branch_id:'20',source_tenant:'200',period_from:'2026-11-01',period_to:'2026-11-10',timezone:'Europe/Moscow',status:'source',source_hash:'f'.repeat(64),coverage_json:{sourceTenant:'200',dateFrom:'2026-11-01',dateTo:'2026-11-10',sourceReportedTotalsOnly:true,complete:false,verified:false,factsHash:payrollPreviewFactsHash([]),employeeControls:[{employeeId:'30',sourceEmployeeId:'600',totalMinor:'999999'}]}}));
 const previous=f.tx.list;f.tx.list=async(handle,options)=>f.data[handle]?previous(handle,options):[];
 const sourceKey='yclients:200:101:service:700', date='2026-11-05', sourceHash='a'.repeat(64);
 const input={sourceKey,sourceTenant:'200',employeeId:'30',workDate:date,kind:'service',sourceItemId:'700',sourceCategoryId:'synthetic',quantity:'1',attended:true,grossMinor:'10000',discountMinor:'1000',paidEvidenceFiles:{recordFileId:'92',operationFileId:'93',historyFileId:'94'}};
 const fact={sourceEmployeeId:'600',employeeId:'30',workDate:date,kind:'service',sourceKey,sourceJson:input,amountMinor:'9000',quantity:'1'};
 const normalized={network_id:'1',branch_id:'20',employee_id:'30',source_employee_id:'600',work_date:date,fact_kind:'service',source_key:sourceKey,source_json:input,amount_minor:'9000',quantity:'1'};
 const evidence={record:{resource:'record',data:{id:101,company_id:200,visit_id:102,staff_id:600,datetime:'2026-11-05T10:00:00+03:00',attendance:1,visit_attendance:1,paid_full:1,deleted:false,services:[{id:700,amount:1,cost_per_unit:'100.00',discount:'10',cost_to_pay:'90.00'}],documents:[{id:103,number:123456,type_id:1,company_id:200,record_id:101,visit_id:102}]}},
 operation:{resource:'finances_operation',data:{id:104,record_id:101,visit_id:102,document_id:103,sold_item_id:700,sold_item_type:'service',amount:90,date:'2026-11-05T11:00:00+0300',account:{id:105},expense:{title:'Synthetic'},record:{id:101,location_id:200,staff_id:600,visit_id:102,date:'2026-11-05 10:00:00',deleted:false}}},
 history:{checkedAsOf:'2026-11-10T12:00:00Z',document_number:'123456',queries:[{deleted:0,document_number:'123456',start_date:'2026-11-01',end_date:'2026-11-10',total:1,rows:[{record_id:101,visit_id:102,operation_id:104,document_id:103,row_hash:'b'.repeat(64)}]},{deleted:1,document_number:'123456',start_date:'2026-11-01',end_date:'2026-11-10',total:0,rows:[]}]}};
 const coverage={sourceTenant:'200',dateFrom:date,dateTo:date,complete:false,verified:false,employeeControls:[{employeeId:'30',sourceEmployeeId:'600',totalMinor:'999999'}],settingsHash:payrollPreviewSettingsHash({assignments:f.data.employee_motivation,schemes:f.data.motivation_schemes,links:f.data.payroll_scheme_rules,rules:f.data.payroll_rules}),factsHash:payrollPreviewFactsHash([normalized])};
 const packet={format:PAYROLL_PAID_FACTS_FORMAT,capturedAt:'2026-11-10T13:00:00Z',sourceHash,sourceTenant:'200',branchId:'20',periodFrom:date,periodTo:date,timezone:'Europe/Moscow',coverage,facts:[fact]};
 const request={networkId:'1',sourceSystem:'yclients',profile:PAYROLL_FACTS_PROFILE,mappingVersion:PAYROLL_FACTS_PROFILE,mode:'preview',packet,sourceFileIds:['90','92','93','94'],checksums:{90:sourceHash,92:sourceHash,93:'d'.repeat(64),94:'e'.repeat(64)},backupReference:'synthetic-backup'};
 const importer=createPayrollFactsImporter({requireRecord(){},requireBranch(){},async verifyPacket(){return {files:request.sourceFileIds.map(id=>({id,sha256:request.checksums[id]}))};},async readPaidEvidenceFiles(){return structuredClone(evidence);},async verifyBackup(){},async preview(){throw Error('old preview must not run');}});
 return {...f,importer,request,evidence};
}
const q=(from,to,view='settlements')=>({networkId:'1',branchId:'20',employeeId:'30',dateFrom:from,dateTo:to,view});
test('one imported, paid source visit reaches real read preview without posting or inventing CRM facts',async()=>{
 const f=await setup();const preview=await f.importer(f.tx,f.actor,f.request);assert.equal(preview.ready,true,JSON.stringify(preview.issues));
 const applied=await f.importer(f.tx,f.actor,{...f.request,mode:'apply',confirm:true,previewHash:preview.previewHash});assert.equal(applied.inserted,2);
 assert.equal(f.data.service_deliveries.length,0);assert.equal(f.data.money_movements.length,0);
 const repeated=await f.importer(f.tx,f.actor,f.request);assert.equal(repeated.skipped,2);
 for(const [from,to,view] of [['2026-11-05','2026-11-05','day'],['2026-11-01','2026-11-10','settlements'],['2026-11-01','2026-11-20','settlements'],['2026-11-01','2026-11-30','settlements']]){
  const result=await readCurrentPayrollPreview(f.tx,{...f.actor,superuser:true},q(from,to,view));
  assert.equal(result.rows[0]?.accruedMinor,'1000',JSON.stringify(result));assert.equal(result.rows[0].calculationProvenance,'yclients_paid');assert.equal(result.totals,null);assert.equal(result.coverage.calculationReady,false);
 }
});
test('imported historical visit and a later paid CRM visit both appear once, with no total',async()=>{
 const f=await setup();const preview=await f.importer(f.tx,f.actor,f.request);await f.importer(f.tx,f.actor,{...f.request,mode:'apply',confirm:true,previewHash:preview.previewHash});
 const delivery=f.service('3000','1','10000','2026-11-06T10:00:00Z'),item=f.data.visit_items.at(-1),visit=f.data.visits.at(-1);
 delivery.sale_item_id='3101';item.sale_item_id='3101';f.data.sales.push(row('3100',{state:'posted',client_id:'50',branch_id:'20',visit_id:visit.recordID}));
 f.data.sale_items.push(row('3101',{sale_id:'3100',kind:'service',service_id:'70',quantity:'1',final_amount_minor:'10000'}));
 f.data.receivables.push(row('3102',{sale_item_id:'3101',client_id:'50',origin_branch_id:'20',amount_minor:'10000',allocated_minor:'10000',cancelled_minor:'0',certificate_covered_minor:'0',outstanding_minor:'0'}));
 f.data.money_movements.push(row('3103',{client_id:'50',state:'posted',kind:'receipt',amount_minor:'10000',occurred_at:'2026-11-06T10:00:00Z',posted_at:'2026-11-06T10:00:00Z'}));
 f.data.payment_allocations.push(row('3104',{receivable_id:'3102',money_movement_id:'3103',amount_minor:'10000',allocated_at:'2026-11-06T10:00:01Z'}));
 const result=await readCurrentPayrollPreview(f.tx,{...f.actor,superuser:true},q('2026-11-01','2026-11-10'));
 assert.equal(result.rows[0]?.accruedMinor,'2000',JSON.stringify(result));assert.equal(result.rows[0].calculationProvenance,'mixed');assert.equal(result.totals,null);
});
test('a same-day CRM delivery prevents a possible duplicate source accrual',async()=>{
 const f=await setup();const preview=await f.importer(f.tx,f.actor,f.request);await f.importer(f.tx,f.actor,{...f.request,mode:'apply',confirm:true,previewHash:preview.previewHash});
 f.service('3000','1','10000','2026-11-05T10:00:00Z');
 const result=await readCurrentPayrollPreview(f.tx,{...f.actor,superuser:true},q('2026-11-01','2026-11-10'));
 assert.equal(result.rows[0]?.accruedMinor,null);assert.equal(result.totals,null);assert.ok(result.issues.some(issue=>issue.code==='PAYROLL_PAID_SOURCE_POSSIBLE_DUPLICATE'));
});
test('imported source visit reaches the overview API read path through a synthetic SQL adapter',async()=>{
 const {readPayrollOverview}=await import('../../modules/domain/payroll/payroll-overview.mjs');
 const {definitions}=await import('../../modules/domain/config.mjs');const {encode}=await import('../../modules/domain/store.mjs');
 const f=await setup();const preview=await f.importer(f.tx,f.actor,f.request);await f.importer(f.tx,f.actor,{...f.request,mode:'apply',confirm:true,previewHash:preview.previewHash});
 for(const handle of ['payroll_periods','payroll_adjustments'])f.data[handle]=[];
 const names=Object.keys(definitions);const queries=[];
 const tx={networkId:'1',registry:{namespaceID:'99'},module(handle){if(handle==='legacy_visits')throw Error('legacy module must not be requested without archive deliveries');return {moduleID:String(names.indexOf(handle)+1),table:`mock_${handle}`,definition:definitions[handle]};},get:f.tx.get.bind(f.tx),async query(sql,args=[]){
  if(/FROM public\.epilaniya_(payroll_bonus_basis|bonus_allocations)\b/.test(sql))return {rows:[]};
  queries.push(sql);
  if(/^\s*(CREATE|INSERT)/i.test(sql))return {rows:[],rowCount:0};
  if(sql.startsWith('SELECT c.client_id::text')||sql.startsWith('SELECT client_id::text'))return {rows:[]};
  const match=sql.match(/FROM "mock_([a-z_]+)"/);if(!match)throw Error(`Unexpected synthetic SQL: ${sql.slice(0,100)}`);
  const handle=match[1],cursor=BigInt(args[3]);let values=(f.data[handle]??[]).filter(item=>/^\d+$/.test(item.recordID)&&BigInt(item.recordID)>cursor);
  for(const item of sql.matchAll(/"values"->'([a-z_]+)'->>0=\$(\d+)/g))values=values.filter(row=>String(row[item[1]])===String(args[Number(item[2])-1]));
  for(const item of sql.matchAll(/"values"->'([a-z_]+)'->>0=ANY\(\$(\d+)::text\[\]\)/g))values=values.filter(row=>args[Number(item[2])-1].includes(String(row[item[1]])));
  values.sort((a,b)=>BigInt(a.recordID)<BigInt(b.recordID)?-1:1);
  return {rows:values.map(row=>({id:row.recordID,revision:row.revision,values:encode(handle,row)}))};
 }};
 const result=await readPayrollOverview(tx,{...f.actor,superuser:true},q('2026-11-01','2026-11-10'),{calculateSourceOverview:readCurrentPayrollPreview});
 assert.equal(result.rows[0]?.accruedMinor,'1000',JSON.stringify(result));assert.equal(result.totals,null);assert.ok(result.issues.some(issue=>issue.code==='PAYROLL_SOURCE_COVERAGE_PARTIAL'));
 assert.ok(queries.some(sql=>sql.includes('mock_payroll_source_facts')));
});
test('an exact CRM alias blocks a possible duplicate even when its date changed',async()=>{
 const f=await setup();const preview=await f.importer(f.tx,f.actor,f.request);await f.importer(f.tx,f.actor,{...f.request,mode:'apply',confirm:true,previewHash:preview.previewHash});
 const delivery=f.service('3000','1','10000','2026-11-06T10:00:00Z');f.alias('visits',delivery.visit_id,'101');
 const result=await readCurrentPayrollPreview(f.tx,{...f.actor,superuser:true},q('2026-11-01','2026-11-10'));
 assert.equal(result.rows[0]?.accruedMinor,null);assert.ok(result.issues.some(issue=>issue.code==='PAYROLL_PAID_SOURCE_POSSIBLE_DUPLICATE'));assert.equal(result.totals,null);
});
test('unmapped WF-37 delivery anywhere in the network blocks a possible historical duplicate',async()=>{
 const f=await setup();const preview=await f.importer(f.tx,f.actor,f.request);await f.importer(f.tx,f.actor,{...f.request,mode:'apply',confirm:true,previewHash:preview.previewHash});
 const delivery=f.service('3000','1','10000','2026-11-06T10:00:00Z');const visit=f.data.visits.at(-1);visit.source_legacy_visit_id='800';visit.employee_id='999';delivery.employee_id='999';visit.branch_id='999';delivery.branch_id='999';
 const result=await readCurrentPayrollPreview(f.tx,{...f.actor,superuser:true},q('2026-11-01','2026-11-10'));
 assert.equal(result.rows[0]?.accruedMinor,null);assert.ok(result.issues.some(issue=>issue.code==='PAYROLL_PAID_SOURCE_POSSIBLE_DUPLICATE'));
});
test('raw personal evidence is not present in calculated payroll lines',async()=>{
 const f=await setup();f.evidence.record.data.client={name:'SYNTHETIC_PRIVATE_MARKER',phone:'SYNTHETIC_PHONE_MARKER'};f.evidence.operation.data.expense.title='SYNTHETIC_PAYMENT_MARKER';
 const preview=await f.importer(f.tx,f.actor,f.request);await f.importer(f.tx,f.actor,{...f.request,mode:'apply',confirm:true,previewHash:preview.previewHash});
 const result=await readCurrentPayrollPreview(f.tx,{...f.actor,superuser:true},q('2026-11-01','2026-11-10'));
 assert.equal(result.rows[0]?.accruedMinor,'1000');assert.doesNotMatch(JSON.stringify(result),/SYNTHETIC_(PRIVATE|PHONE|PAYMENT)_MARKER/);
 assert.doesNotMatch(JSON.stringify(f.data.payroll_source_facts),/SYNTHETIC_(PRIVATE|PHONE|PAYMENT)_MARKER/);
});

test('catalog alias with exact branch offer imports and reads; conflicts fail closed',async()=>{
 const f=await setup();const alias=f.data.external_ids.find(a=>a.entity_kind==='services');alias.source_tenant='epilaniya-catalog-20260925';
 f.data.service_offers.push(row('71',{branch_id:'20',service_id:'70',active:true}));f.data.external_ids.push(row('72',{source_system:'yclients',source_tenant:'epilaniya-catalog-20260925',entity_kind:'service_offers',external_id:'200:700',target_module:'service_offers',target_record_id:'71'}));
 const preview=await f.importer(f.tx,f.actor,f.request);await f.importer(f.tx,f.actor,{...f.request,mode:'apply',confirm:true,previewHash:preview.previewHash});
 const result=await readCurrentPayrollPreview(f.tx,{...f.actor,superuser:true},q('2026-11-01','2026-11-10'));assert.equal(result.rows[0]?.accruedMinor,'1000',JSON.stringify(result));
 f.data.service_offers[0].branch_id='99';const bad=await readCurrentPayrollPreview(f.tx,{...f.actor,superuser:true},q('2026-11-01','2026-11-10'));assert.equal(bad.rows[0]?.accruedMinor,null);assert.ok(bad.issues.some(i=>i.code==='PAYROLL_PAID_SERVICE_UNMAPPED'));
});

test('combined discounts and exact item exception yield the observed daily amount',async()=>{
 const f=await setup(rule=>{rule.deductions.discount=true;rule.deductions.promotionDiscount=true;rule.deductions.costBeforeDiscount=true;rule.services.exceptions=[{categoryId:'900',itemId:'700',reward:{type:'percentage',rateBps:'2500'}}];});
 const preview=await f.importer(f.tx,f.actor,f.request);await f.importer(f.tx,f.actor,{...f.request,mode:'apply',confirm:true,previewHash:preview.previewHash});
 const result=await readCurrentPayrollPreview(f.tx,{...f.actor,superuser:true},q('2026-11-01','2026-11-10'));assert.equal(result.rows[0]?.accruedMinor,'2250',JSON.stringify(result));
});
test('different discount flags leave a gap rather than guessing a split',async()=>{
 const f=await setup(rule=>{rule.deductions.discount=true;rule.deductions.promotionDiscount=false;});
 const preview=await f.importer(f.tx,f.actor,f.request);await f.importer(f.tx,f.actor,{...f.request,mode:'apply',confirm:true,previewHash:preview.previewHash});
 const result=await readCurrentPayrollPreview(f.tx,{...f.actor,superuser:true},q('2026-11-01','2026-11-10'));assert.equal(result.rows[0]?.accruedMinor,null);assert.ok(result.issues.some(i=>i.code==='UNSUPPORTED_DISCOUNT_SPLIT'),JSON.stringify(result));
});
test('a verified archive in a different original branch does not block the source after CRM reassignment',async()=>{
 const f=await setup();f.data.legacy_visits=[];const preview=await f.importer(f.tx,f.actor,f.request);await f.importer(f.tx,f.actor,{...f.request,mode:'apply',confirm:true,previewHash:preview.previewHash});
 const delivery=f.service('3000','1','10000','2026-11-06T10:00:00Z'),visit=f.data.visits.at(-1),key='a'.repeat(64),file='b'.repeat(64),content='c'.repeat(64);
 Object.assign(visit,{source_legacy_visit_id:'800',origin:'import',source_key:key,source_file_sha256:file,source_content_hash:content,employee_id:'999',branch_id:'20'});delivery.employee_id='999';
 f.data.legacy_visits.push(row('800',{branch_id:'21',visit_id:visit.recordID,source_key:key,source_file_sha256:file,content_hash:content}));
 f.data.import_runs.push(row('801',{state:'succeeded',mode:'apply',approved_by:'10',source_system:'yclients',source_files:['1'],source_checksums_json:{1:file}}));
 f.data.external_ids.push(row('802',{source_system:'yclients',source_tenant:'201',entity_kind:'branches',external_id:'201',target_module:'branches',target_record_id:'21'}),row('803',{source_system:'yclients',source_tenant:'201',entity_kind:'legacy_visits',external_id:key,target_module:'legacy_visits',target_record_id:'800',import_run_id:'801'}),row('804',{source_system:'yclients',source_tenant:'201',entity_kind:'visits',external_id:key,target_module:'visits',target_record_id:visit.recordID,import_run_id:'801'}));
 let result=await readCurrentPayrollPreview(f.tx,{...f.actor,superuser:true},q('2026-11-01','2026-11-10'));assert.equal(result.rows[0]?.accruedMinor,'1000',JSON.stringify(result));
 f.data.legacy_visits[0].branch_id='20';f.data.external_ids=f.data.external_ids.filter(a=>a.recordID!=='802');for(const a of f.data.external_ids.filter(a=>['803','804'].includes(a.recordID)))a.source_tenant='200';
 result=await readCurrentPayrollPreview(f.tx,{...f.actor,superuser:true},q('2026-11-01','2026-11-10'));assert.equal(result.rows[0]?.accruedMinor??null,null,JSON.stringify(result));assert.ok(result.issues.some(i=>i.code==='PAYROLL_PAID_SOURCE_POSSIBLE_DUPLICATE'),JSON.stringify(result));
});
test('combined discount preserves gross when both discount flags are disabled',async()=>{
 const f=await setup(rule=>{rule.deductions.discount=false;rule.deductions.promotionDiscount=false;});const preview=await f.importer(f.tx,f.actor,f.request);await f.importer(f.tx,f.actor,{...f.request,mode:'apply',confirm:true,previewHash:preview.previewHash});
 const result=await readCurrentPayrollPreview(f.tx,{...f.actor,superuser:true},q('2026-11-01','2026-11-10'));assert.equal(result.rows[0]?.accruedMinor,'1000',JSON.stringify(result));
});
test('category-wide exception needs a unique alias; conflicting item categories remain gaps',async()=>{
 for(const mode of ['missing','alias','conflict','ambiguous']){
  const f=await setup(rule=>{rule.services.exceptions=mode==='ambiguous'?['900','901'].map(categoryId=>({categoryId,itemId:'700',reward:{type:'percentage',rateBps:'2500'}})):[{categoryId:'900',itemId:mode==='conflict'?'700':'0',reward:{type:'percentage',rateBps:'2500'}}];});
  if(['alias','conflict'].includes(mode))f.data.external_ids.push(row('777',{source_system:'yclients',source_tenant:'200',entity_kind:'payroll_service_categories',target_module:'services',target_record_id:'70',external_id:`700:${mode==='alias'?'900':'901'}`}));
  const preview=await f.importer(f.tx,f.actor,f.request);await f.importer(f.tx,f.actor,{...f.request,mode:'apply',confirm:true,previewHash:preview.previewHash});
  const result=await readCurrentPayrollPreview(f.tx,{...f.actor,superuser:true},q('2026-11-01','2026-11-10'));
  if(mode==='alias')assert.equal(result.rows[0]?.accruedMinor,'2500',JSON.stringify(result));else {assert.equal(result.rows[0]?.accruedMinor,null,JSON.stringify(result));assert.ok(result.issues.some(i=>i.code===({missing:'PAYROLL_SOURCE_CATEGORY_REQUIRED',conflict:'PAYROLL_SOURCE_CATEGORY_CONFLICT',ambiguous:'PAYROLL_SOURCE_CATEGORY_AMBIGUOUS'})[mode]),JSON.stringify(result));}
 }
});

async function packageSetup(){
 const {fixture:packageFixture}=await import('./payroll-source-package-fixture.mjs');const {PAYROLL_PACKAGE_FACTS_FORMAT}=await import('../../modules/domain/payroll/payroll-source-facts.mjs');
 const f=await setup(rule=>{rule.deductions.discount=true;rule.deductions.promotionDiscount=true;});const proof=packageFixture(),record=proof.serviceRecord.data,purchase=proof.purchaseRecord.data,o=proof.observation;
 Object.assign(record,{id:101,company_id:200,visit_id:102,staff_id:600});record.services[0].id=700;
 Object.assign(purchase,{company_id:200});purchase.documents[0].company_id=200;o.package.purchaseVisit.branch=200;
 for(const event of [o.use,o.costRecalculation])Object.assign(event.linkedVisit,{branch:200,record:101});
 const p=f.request.packet,input=p.facts[0].sourceJson;Object.assign(input,{sourceCategoryId:'900',grossMinor:'6000',discountMinor:'0',retailGrossMinor:'10000',packageMinor:'6000',packageRevaluationMinor:'4000',paidEvidenceFiles:{recordFileId:'92',purchaseRecordFileId:'93',purchaseOperationFileId:'94',observationFileId:'95',cardFileId:'96',ledgerFileId:'97',recalculationLedgerFileId:'89',cashJournalFileId:'98'}});
 p.format=PAYROLL_PACKAGE_FACTS_FORMAT;p.facts[0].amountMinor='6000';f.request.sourceFileIds=['92','93','94','95','96','97','89','98'];f.request.checksums=Object.fromEntries(f.request.sourceFileIds.map((id,index)=>[id,String(index+1).repeat(64)]));p.sourceHash=f.request.checksums['92'];
 const refresh=()=>{const fact=p.facts[0];p.coverage.factsHash=payrollPreviewFactsHash([{network_id:'1',branch_id:p.branchId,employee_id:fact.employeeId,source_employee_id:fact.sourceEmployeeId,work_date:fact.workDate,fact_kind:fact.kind,source_key:fact.sourceKey,source_json:fact.sourceJson,amount_minor:fact.amountMinor,quantity:fact.quantity}]);};refresh();
 f.importer=createPayrollFactsImporter({requireRecord(){},requireBranch(){},async verifyPacket(){return {files:[]};},async readPackageEvidenceFiles(){return structuredClone(proof);},async verifyBackup(){},async preview(){throw Error('old preview must not run');}});
 return {...f,proof,refresh};
}
test('prepaid package imports once and reaches day and month API without money or product writes',async()=>{
 const f=await packageSetup(),before=structuredClone({deliveries:f.data.service_deliveries,movements:f.data.money_movements,products:f.data.product_movements});const preview=await f.importer(f.tx,f.actor,f.request);assert.equal(preview.ready,true,JSON.stringify(preview));
 const applied=await f.importer(f.tx,f.actor,{...f.request,mode:'apply',confirm:true,previewHash:preview.previewHash});assert.equal(applied.inserted,2);
 for(const [from,to] of [['2026-11-05','2026-11-05'],['2026-11-01','2026-11-30']]){const result=await readCurrentPayrollPreview(f.tx,{...f.actor,superuser:true},q(from,to));assert.equal(result.rows[0]?.accruedMinor,'600',JSON.stringify(result));assert.equal(result.rows[0]?.calculationProvenance,'yclients_paid');assert.equal(result.totals,null);}
 assert.deepEqual({deliveries:f.data.service_deliveries,movements:f.data.money_movements,products:f.data.product_movements},before);assert.equal((await f.importer(f.tx,f.actor,f.request)).skipped,2);
});
test('prepaid package blocks existing CRM delivery and unverified or reversed evidence',async()=>{
 for(const mode of ['restore','amount','late']){const f=await packageSetup();if(mode==='restore')f.proof.observation.reversalObservation.productCardNoAdditionalLinkedEvents=false;if(mode==='amount')f.proof.observation.use.amountMinor='5999';if(mode==='late')f.proof.observation.package.sourceSaleTime=f.proof.serviceRecord.data.datetime;await assert.rejects(f.importer(f.tx,f.actor,f.request),{code:'SOURCE_PACKAGE_EVIDENCE_INVALID'});}
 const f=await packageSetup(),preview=await f.importer(f.tx,f.actor,f.request);await f.importer(f.tx,f.actor,{...f.request,mode:'apply',confirm:true,previewHash:preview.previewHash});f.service('3000','1','10000','2026-11-05T10:00:00Z');const result=await readCurrentPayrollPreview(f.tx,{...f.actor,superuser:true},q('2026-11-01','2026-11-10'));assert.equal(result.rows[0]?.accruedMinor,null);assert.ok(result.issues.some(i=>i.code==='PAYROLL_PAID_SOURCE_POSSIBLE_DUPLICATE'));
});
test('one purchase supports different visits and uses, but the same source use is never counted twice',async()=>{
 const f=await packageSetup(),preview=await f.importer(f.tx,f.actor,f.request);await f.importer(f.tx,f.actor,{...f.request,mode:'apply',confirm:true,previewHash:preview.previewHash});
 const next=(record,use,recalc)=>{const p=f.request.packet,fact=p.facts[0],input=fact.sourceJson,proof=f.proof;proof.serviceRecord.data.id=record;proof.observation.use.linkedVisit.record=record;proof.observation.costRecalculation.linkedVisit.record=record;
 for(const [event,id] of [[proof.observation.use,use],[proof.observation.costRecalculation,recalc]]){event.id=id;event.ledger.row=id;event.cardRow=id;}
 fact.sourceKey=input.sourceKey=`yclients:200:${record}:service:700`;f.request.checksums['92']=String(record%10).repeat(64);p.sourceHash=f.request.checksums['92'];f.refresh();};
 next(102,97,98);const second=await f.importer(f.tx,f.actor,f.request);assert.equal(second.ready,true,JSON.stringify(second));await f.importer(f.tx,f.actor,{...f.request,mode:'apply',confirm:true,previewHash:second.previewHash});
 let result=await readCurrentPayrollPreview(f.tx,{...f.actor,superuser:true},q('2026-11-01','2026-11-10'));assert.equal(result.rows[0]?.accruedMinor,'1200',JSON.stringify(result));
 next(103,97,99);const duplicate=await f.importer(f.tx,f.actor,f.request);assert.equal(duplicate.ready,false);assert.ok(duplicate.issues.some(i=>i.code==='PAYROLL_PAID_FACT_DUPLICATE'));
});
test('cash and package profiles cannot account for the same source visit',async()=>{
 const f=await packageSetup();f.data.payroll_source_snapshots.push(row('7000',{branch_id:'20',source_tenant:'200',period_from:'2026-11-05',period_to:'2026-11-05',timezone:'Europe/Moscow',status:'source',source_format:'epilaniya.yclients-paid-service-facts.v1',source_hash:'f'.repeat(64),coverage_json:{complete:false,verified:false,paidServiceProof:{sourceTenant:'200',sourceRecordId:'101',sourceServiceId:'700',operationId:'105'}}}));
 const result=await f.importer(f.tx,f.actor,f.request);assert.equal(result.ready,false);assert.ok(result.issues.some(issue=>issue.code==='PAYROLL_PAID_FACT_DUPLICATE'));
});
test('package raw customer information never enters saved facts or payroll response',async()=>{
 const f=await packageSetup();f.proof.serviceRecord.data.client={phone:'SYNTHETIC_PACKAGE_PRIVATE'};f.proof.purchaseRecord.data.client={name:'SYNTHETIC_PACKAGE_PRIVATE'};f.proof.observation.privateNote='SYNTHETIC_PACKAGE_PRIVATE';
 const preview=await f.importer(f.tx,f.actor,f.request);await f.importer(f.tx,f.actor,{...f.request,mode:'apply',confirm:true,previewHash:preview.previewHash});const result=await readCurrentPayrollPreview(f.tx,{...f.actor,superuser:true},q('2026-11-01','2026-11-30'));
 assert.equal(result.rows[0]?.accruedMinor,'600');assert.doesNotMatch(JSON.stringify(f.data.payroll_source_facts),/SYNTHETIC_PACKAGE_PRIVATE/);assert.doesNotMatch(JSON.stringify(result),/SYNTHETIC_PACKAGE_PRIVATE/);
});

test('prepaid package reaches the overview API day and month through synthetic SQL',async()=>{
 const {readPayrollOverview}=await import('../../modules/domain/payroll/payroll-overview.mjs');
 const {definitions}=await import('../../modules/domain/config.mjs');const {encode}=await import('../../modules/domain/store.mjs');
 const f=await packageSetup();const preview=await f.importer(f.tx,f.actor,f.request);await f.importer(f.tx,f.actor,{...f.request,mode:'apply',confirm:true,previewHash:preview.previewHash});
 for(const handle of ['payroll_periods','payroll_adjustments'])f.data[handle]=[];
 const names=Object.keys(definitions);const queries=[];
 const tx={networkId:'1',registry:{namespaceID:'99'},module(handle){if(handle==='legacy_visits')throw Error('legacy module must not be requested without archive deliveries');return {moduleID:String(names.indexOf(handle)+1),table:`mock_${handle}`,definition:definitions[handle]};},get:f.tx.get.bind(f.tx),async query(sql,args=[]){
  if(/FROM public\.epilaniya_(payroll_bonus_basis|bonus_allocations)\b/.test(sql))return {rows:[]};
  queries.push(sql);
  if(/^\s*(CREATE|INSERT)/i.test(sql))return {rows:[],rowCount:0};
  if(sql.startsWith('SELECT c.client_id::text')||sql.startsWith('SELECT client_id::text'))return {rows:[]};
  const match=sql.match(/FROM "mock_([a-z_]+)"/);if(!match)throw Error(`Unexpected synthetic SQL: ${sql.slice(0,100)}`);
  const handle=match[1],cursor=BigInt(args[3]);let values=(f.data[handle]??[]).filter(item=>/^\d+$/.test(item.recordID)&&BigInt(item.recordID)>cursor);
  for(const item of sql.matchAll(/"values"->'([a-z_]+)'->>0=\$(\d+)/g))values=values.filter(row=>String(row[item[1]])===String(args[Number(item[2])-1]));
  for(const item of sql.matchAll(/"values"->'([a-z_]+)'->>0=ANY\(\$(\d+)::text\[\]\)/g))values=values.filter(row=>args[Number(item[2])-1].includes(String(row[item[1]])));
  values.sort((a,b)=>BigInt(a.recordID)<BigInt(b.recordID)?-1:1);
  return {rows:values.map(row=>({id:row.recordID,revision:row.revision,values:encode(handle,row)}))};
 }};
 for(const [from,to] of [['2026-11-05','2026-11-05'],['2026-11-01','2026-11-30']]){const result=await readPayrollOverview(tx,{...f.actor,superuser:true},q(from,to),{calculateSourceOverview:readCurrentPayrollPreview});assert.equal(result.rows[0]?.accruedMinor,'600',JSON.stringify(result));assert.equal(result.totals,null);assert.ok(result.issues.some(issue=>issue.code==='PAYROLL_SOURCE_COVERAGE_PARTIAL'));}
 assert.ok(queries.some(sql=>sql.includes('mock_payroll_source_facts')));
});
test('WF-27 verifies the attached exact packet and all private source files before package read',async()=>{
 const fs=await import('node:fs');const path=await import('node:path');const {createHash}=await import('node:crypto');const {ROOT}=await import('../../modules/domain/config.mjs');const {verifyImportPacket}=await import('../../modules/domain/operations/operations.mjs');const {readPackageEvidenceFiles}=await import('../../modules/domain/payroll/payroll-source-paid-files.mjs');
 const base=path.join(ROOT,'.runtime/storage/compose');fs.mkdirSync(base,{recursive:true});const dir=fs.mkdtempSync(path.join(base,'synthetic-wf27-'));const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
 try{
  const f=await packageSetup(),{proof}=f,card=Buffer.from('synthetic-card'),ledger=Buffer.from('synthetic-ledger'),recalcLedger=Buffer.from('synthetic-recalc-ledger'),journal=Buffer.from('synthetic-journal');
  proof.observation.package.card.sha256=proof.observation.reversalObservation.productCardScope.sha256=sha(card);proof.observation.use.ledger.sha256=sha(ledger);proof.observation.costRecalculation.ledger.sha256=sha(recalcLedger);proof.observation.reversalObservation.cashJournalScope.sha256=sha(journal);
  const refs=f.request.packet.facts[0].sourceJson.paidEvidenceFiles,contents={[refs.recordFileId]:Buffer.from(JSON.stringify(proof.serviceRecord)),[refs.purchaseRecordFileId]:Buffer.from(JSON.stringify(proof.purchaseRecord)),[refs.purchaseOperationFileId]:Buffer.from(JSON.stringify(proof.purchaseOperation)),[refs.observationFileId]:Buffer.from(JSON.stringify(proof.observation)),[refs.cardFileId]:card,[refs.ledgerFileId]:ledger,[refs.recalculationLedgerFileId]:recalcLedger,[refs.cashJournalFileId]:journal};
  for(const [id,bytes] of Object.entries(contents))f.request.checksums[id]=sha(bytes);f.request.packet.sourceHash=f.request.checksums[refs.recordFileId];f.refresh();contents['99']=Buffer.from(JSON.stringify(f.request.packet));f.request.sourceFileIds.push('99');f.request.checksums['99']=sha(contents['99']);
  const attachments={};for(const [id,bytes] of Object.entries(contents)){const file=path.join(dir,id);fs.writeFileSync(file,bytes);attachments[id]={kind:'record',rel_owner:'10',meta:{privateImport:true},url:file};}
  f.tx.registry={namespaceID:'1'};f.tx.query=async(sql,args)=>{assert.ok(sql.includes('compose_attachment'));return {rows:attachments[args[0]]?[attachments[args[0]]]:[]};};
  const importer=createPayrollFactsImporter({requireRecord(){},requireBranch(){},verifyPacket:verifyImportPacket,readPackageEvidenceFiles,async verifyBackup(){},async preview(){throw Error('old preview must not run');}});
  const preview=await importer(f.tx,f.actor,f.request);assert.equal(preview.ready,true,JSON.stringify(preview));await importer(f.tx,f.actor,{...f.request,mode:'apply',confirm:true,previewHash:preview.previewHash});delete f.tx.query;
  const result=await readCurrentPayrollPreview(f.tx,{...f.actor,superuser:true},q('2026-11-01','2026-11-30'));assert.equal(result.rows[0]?.accruedMinor,'600',JSON.stringify(result));assert.equal(result.totals,null);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

async function multiSetup(count=2){
 const {PAYROLL_MULTI_FACTS_FORMAT}=await import('../../modules/domain/payroll/payroll-source-facts.mjs');const f=await setup(),evidence=structuredClone(f.evidence),p=f.request.packet,first=p.facts[0];
 const oldOp=evidence.operation;delete evidence.operation;evidence.record.data.documents[0].type_id=7;evidence.record.data.services=[];evidence.operations=[];
 evidence.history.documentHistoryComplete=true;for(const query of evidence.history.queries)query.start_date='2022-01-01';evidence.history.totalMinor=String(count*9000);evidence.history.queries[0].total=count;evidence.history.queries[0].rows=[];
 const refs={recordFileId:'92',operationFileIds:Array.from({length:count},(_,i)=>String(93+i)),historyFileId:'99'};
 p.facts=[];for(let i=0;i<count;i++){
  const serviceId=String(700+i),opId=104+i;const service={id:Number(serviceId),amount:1,cost_per_unit:'100.00',discount:'10',cost_to_pay:'90.00'};evidence.record.data.services.push(service);
  const operation=structuredClone(oldOp);operation.data.id=opId;operation.data.sold_item_id=Number(serviceId);evidence.operations.push(operation);
  evidence.history.queries[0].rows.push({record_id:101,visit_id:102,operation_id:opId,document_id:103,amountMinor:'9000',row_hash:'b'.repeat(64)});
  if(i){const serviceRecord=String(70+i);f.data.services.push(row(serviceRecord,{name:'Synthetic service'}));f.alias('services',serviceRecord,serviceId);}
  const fact=structuredClone(first),key=`yclients:200:101:service:${serviceId}`;fact.sourceKey=key;Object.assign(fact.sourceJson,{sourceKey:key,sourceItemId:serviceId,sourceCategoryId:'900',paidEvidenceFiles:refs});p.facts.push(fact);
 }
 p.format=PAYROLL_MULTI_FACTS_FORMAT;f.request.sourceFileIds=['92',...refs.operationFileIds,'99'];f.request.checksums=Object.fromEntries(f.request.sourceFileIds.map((id,i)=>[id,String(i+1).repeat(64)]));p.sourceHash=f.request.checksums['92'];
 const refresh=()=>{p.coverage.factsHash=payrollPreviewFactsHash(p.facts.map(fact=>({network_id:'1',branch_id:p.branchId,employee_id:fact.employeeId,source_employee_id:fact.sourceEmployeeId,work_date:fact.workDate,fact_kind:fact.kind,source_key:fact.sourceKey,source_json:fact.sourceJson,amount_minor:fact.amountMinor,quantity:fact.quantity})));};refresh();
 f.importer=createPayrollFactsImporter({requireRecord(){},requireBranch(){},async verifyPacket(){return {files:[]};},async readMultiPaidEvidenceFiles(){return structuredClone(evidence);},async verifyBackup(){},async preview(){throw Error('legacy preview must not run');}});
 return {...f,evidence,refresh};
}
test('multi-service document imports atomically, repeats, and sums its exact daily facts',async()=>{
 for(const count of [2,3]){const f=await multiSetup(count),before=structuredClone({deliveries:f.data.service_deliveries,money:f.data.money_movements,products:f.data.product_movements});const preview=await f.importer(f.tx,f.actor,f.request);assert.equal(preview.ready,true,JSON.stringify(preview));const applied=await f.importer(f.tx,f.actor,{...f.request,mode:'apply',confirm:true,previewHash:preview.previewHash});assert.equal(applied.inserted,count+1);assert.equal((await f.importer(f.tx,f.actor,f.request)).skipped,count+1);
 for(const [from,to] of [['2026-11-05','2026-11-05'],['2026-11-01','2026-11-10'],['2026-11-01','2026-11-20'],['2026-11-01','2026-11-30']]){const result=await readCurrentPayrollPreview(f.tx,{...f.actor,superuser:true},q(from,to));assert.equal(result.rows[0]?.accruedMinor,String(1000*count),JSON.stringify(result));assert.equal(result.totals,null);}
 assert.deepEqual({deliveries:f.data.service_deliveries,money:f.data.money_movements,products:f.data.product_movements},before);}
});
test('multi document rejects missing or repeated facts and never stores part of a bad document',async()=>{
 for(const change of [f=>f.evidence.operations.pop(),f=>{f.evidence.record.data.services[1].id=700;},f=>{f.evidence.operations[1].data.id=104;},f=>{f.evidence.history.queries[1].total=1;f.evidence.history.queries[1].rows=[{}];},f=>{f.evidence.history.totalMinor='17999';},f=>{f.request.packet.facts.pop();f.refresh();}]){const f=await multiSetup();change(f);await assert.rejects(f.importer(f.tx,f.actor,f.request));assert.equal(f.data.payroll_source_facts.length,0);}
});
test('multi document never duplicates old primary facts and suppresses the whole document on CRM overlap',async()=>{
 const blocked=await multiSetup();blocked.data.payroll_source_snapshots.push(row('7000',{branch_id:'20',source_tenant:'200',period_from:'2026-11-05',period_to:'2026-11-05',timezone:'Europe/Moscow',status:'source',source_format:'epilaniya.yclients-paid-service-facts.v1',source_hash:'f'.repeat(64),coverage_json:{complete:false,verified:false,paidServiceProof:{sourceTenant:'200',sourceRecordId:'101',sourceServiceId:'700',operationId:'104'}}}));const preview=await blocked.importer(blocked.tx,blocked.actor,blocked.request);assert.equal(preview.ready,false);assert.ok(preview.issues.some(i=>i.code==='PAYROLL_PAID_FACT_DUPLICATE'));
 const f=await multiSetup(),one=await f.importer(f.tx,f.actor,f.request);await f.importer(f.tx,f.actor,{...f.request,mode:'apply',confirm:true,previewHash:one.previewHash});f.service('3000','1','10000','2026-11-05T10:00:00Z');const result=await readCurrentPayrollPreview(f.tx,{...f.actor,superuser:true},q('2026-11-01','2026-11-30'));assert.equal(result.rows[0]?.accruedMinor,null,JSON.stringify(result));assert.ok(result.issues.some(i=>i.code==='PAYROLL_PAID_SOURCE_POSSIBLE_DUPLICATE'));
});
test('WF-27 validates the full multi document against private original attachments',async()=>{
 const fs=await import('node:fs'),path=await import('node:path');const {createHash}=await import('node:crypto'),{ROOT}=await import('../../modules/domain/config.mjs'),{verifyImportPacket}=await import('../../modules/domain/operations/operations.mjs'),{readMultiPaidEvidenceFiles}=await import('../../modules/domain/payroll/payroll-source-paid-files.mjs');
 const base=path.join(ROOT,'.runtime/storage/compose');fs.mkdirSync(base,{recursive:true});const dir=fs.mkdtempSync(path.join(base,'synthetic-multicash-')),sha=bytes=>createHash('sha256').update(bytes).digest('hex');
 try{const f=await multiSetup(3),refs=f.request.packet.facts[0].sourceJson.paidEvidenceFiles,contents={[refs.recordFileId]:Buffer.from(JSON.stringify(f.evidence.record)),[refs.historyFileId]:Buffer.from(JSON.stringify(f.evidence.history))};for(const [i,id] of refs.operationFileIds.entries())contents[id]=Buffer.from(JSON.stringify(f.evidence.operations[i]));for(const [id,bytes] of Object.entries(contents))f.request.checksums[id]=sha(bytes);f.request.packet.sourceHash=f.request.checksums[refs.recordFileId];f.refresh();contents['90']=Buffer.from(JSON.stringify(f.request.packet));f.request.sourceFileIds.push('90');f.request.checksums['90']=sha(contents['90']);
 const attachments={};for(const [id,bytes] of Object.entries(contents)){const file=path.join(dir,id);fs.writeFileSync(file,bytes);attachments[id]={kind:'record',rel_owner:'10',meta:{privateImport:true},url:file};}f.tx.registry={namespaceID:'1'};f.tx.query=async(sql,args)=>{assert.ok(sql.includes('compose_attachment'));return {rows:attachments[args[0]]?[attachments[args[0]]]:[]};};
 const importer=createPayrollFactsImporter({requireRecord(){},requireBranch(){},verifyPacket:verifyImportPacket,readMultiPaidEvidenceFiles,async verifyBackup(){},async preview(){throw Error('old preview must not run');}});const preview=await importer(f.tx,f.actor,f.request);assert.equal(preview.ready,true,JSON.stringify(preview));const saved=await importer(f.tx,f.actor,{...f.request,mode:'apply',confirm:true,previewHash:preview.previewHash});assert.equal(saved.inserted,4);delete f.tx.query;const result=await readCurrentPayrollPreview(f.tx,{...f.actor,superuser:true},q('2026-11-01','2026-11-30'));assert.equal(result.rows[0]?.accruedMinor,'3000',JSON.stringify(result));assert.equal(result.totals,null);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('multi-document rejects reusing a cash operation under another source record',async()=>{
 const f=await multiSetup(),preview=await f.importer(f.tx,f.actor,f.request);await f.importer(f.tx,f.actor,{...f.request,mode:'apply',confirm:true,previewHash:preview.previewHash});
 const p=f.request.packet,e=f.evidence;e.record.data.id=201;e.record.data.documents[0].record_id=201;for(const op of e.operations){op.data.record_id=201;op.data.record.id=201;}for(const row of e.history.queries[0].rows)row.record_id=201;for(const fact of p.facts){const key=fact.sourceKey.replace(':101:',':201:');fact.sourceKey=key;fact.sourceJson.sourceKey=key;}f.request.checksums['92']='f'.repeat(64);p.sourceHash=f.request.checksums['92'];f.refresh();
 const duplicate=await f.importer(f.tx,f.actor,f.request);assert.equal(duplicate.ready,false);assert.ok(duplicate.issues.some(i=>i.code==='PAYROLL_PAID_FACT_DUPLICATE'),JSON.stringify(duplicate));
});
test('multi-service cash and matching warehouse document with absent group are imported',async()=>{
 const f=await multiSetup();f.evidence.record.data.documents.push({id:400,type_id:8,type_title:'Списание расходников',company_id:200,record_id:101});const result=await f.importer(f.tx,f.actor,f.request);assert.equal(result.ready,true,JSON.stringify(result));
});

test('multi-service cash document reaches the overview API day and month through synthetic SQL',async()=>{
 const {readPayrollOverview}=await import('../../modules/domain/payroll/payroll-overview.mjs');
 const {definitions}=await import('../../modules/domain/config.mjs');const {encode}=await import('../../modules/domain/store.mjs');
 const f=await multiSetup(3);const preview=await f.importer(f.tx,f.actor,f.request);await f.importer(f.tx,f.actor,{...f.request,mode:'apply',confirm:true,previewHash:preview.previewHash});
 for(const handle of ['payroll_periods','payroll_adjustments'])f.data[handle]=[];
 const names=Object.keys(definitions);const queries=[];
 const tx={networkId:'1',registry:{namespaceID:'99'},module(handle){if(handle==='legacy_visits')throw Error('legacy module must not be requested without archive deliveries');return {moduleID:String(names.indexOf(handle)+1),table:`mock_${handle}`,definition:definitions[handle]};},get:f.tx.get.bind(f.tx),async query(sql,args=[]){
  if(/FROM public\.epilaniya_(payroll_bonus_basis|bonus_allocations)\b/.test(sql))return {rows:[]};
  queries.push(sql);
  if(/^\s*(CREATE|INSERT)/i.test(sql))return {rows:[],rowCount:0};
  if(sql.startsWith('SELECT c.client_id::text')||sql.startsWith('SELECT client_id::text'))return {rows:[]};
  const match=sql.match(/FROM "mock_([a-z_]+)"/);if(!match)throw Error(`Unexpected synthetic SQL: ${sql.slice(0,100)}`);
  const handle=match[1],cursor=BigInt(args[3]);let values=(f.data[handle]??[]).filter(item=>/^\d+$/.test(item.recordID)&&BigInt(item.recordID)>cursor);
  for(const item of sql.matchAll(/"values"->'([a-z_]+)'->>0=\$(\d+)/g))values=values.filter(row=>String(row[item[1]])===String(args[Number(item[2])-1]));
  for(const item of sql.matchAll(/"values"->'([a-z_]+)'->>0=ANY\(\$(\d+)::text\[\]\)/g))values=values.filter(row=>args[Number(item[2])-1].includes(String(row[item[1]])));
  values.sort((a,b)=>BigInt(a.recordID)<BigInt(b.recordID)?-1:1);
  return {rows:values.map(row=>({id:row.recordID,revision:row.revision,values:encode(handle,row)}))};
 }};
 for(const [from,to] of [['2026-11-05','2026-11-05'],['2026-11-01','2026-11-30']]){const result=await readPayrollOverview(tx,{...f.actor,superuser:true},q(from,to),{calculateSourceOverview:readCurrentPayrollPreview});assert.equal(result.rows[0]?.accruedMinor,'3000',JSON.stringify(result));assert.equal(result.totals,null);assert.ok(result.issues.some(issue=>issue.code==='PAYROLL_SOURCE_COVERAGE_PARTIAL'));}
 assert.ok(queries.some(sql=>sql.includes('mock_payroll_source_facts')));
});
test('multi document with a changed stored fact exposes no sibling accrual',async()=>{
 const f=await multiSetup(),preview=await f.importer(f.tx,f.actor,f.request);await f.importer(f.tx,f.actor,{...f.request,mode:'apply',confirm:true,previewHash:preview.previewHash});f.data.payroll_source_facts[1].amount_minor='1';const result=await readCurrentPayrollPreview(f.tx,{...f.actor,superuser:true},q('2026-11-01','2026-11-30'));assert.equal(result.rows[0]?.accruedMinor,null,JSON.stringify(result));assert.ok(result.issues.some(issue=>issue.code==='PAYROLL_PAID_SOURCE_INVALID'));
});
test('multi-service source survives network, branch and employee filters',async()=>{
 const f=await multiSetup(),preview=await f.importer(f.tx,f.actor,f.request);await f.importer(f.tx,f.actor,{...f.request,mode:'apply',confirm:true,previewHash:preview.previewHash});
 for(const filters of [{},{branchId:'20'},{employeeId:'30'},{branchId:'20',employeeId:'30'}]){const result=await readCurrentPayrollPreview(f.tx,{...f.actor,superuser:true},{networkId:'1',dateFrom:'2026-11-01',dateTo:'2026-11-30',view:'settlements',...filters});assert.equal(result.rows[0]?.accruedMinor,'2000',JSON.stringify(result));assert.equal(result.totals,null);}
});
test('a separate single-service visit coexists with a multi-service document on the same day',async()=>{
 const single=await setup(),p=single.request.packet,fact=p.facts[0],e=single.evidence;e.record.data.id=201;e.record.data.documents[0].record_id=201;e.operation.data.id=204;e.operation.data.record_id=201;e.operation.data.record.id=201;e.history.queries[0].rows[0].record_id=201;e.history.queries[0].rows[0].operation_id=204;fact.sourceKey=fact.sourceJson.sourceKey='yclients:200:201:service:700';single.request.checksums['92']='d'.repeat(64);p.sourceHash=single.request.checksums['92'];
 p.coverage.factsHash=payrollPreviewFactsHash([{network_id:'1',branch_id:'20',employee_id:fact.employeeId,source_employee_id:fact.sourceEmployeeId,work_date:fact.workDate,fact_kind:fact.kind,source_key:fact.sourceKey,source_json:fact.sourceJson,amount_minor:fact.amountMinor,quantity:fact.quantity}]);const one=await single.importer(single.tx,single.actor,single.request);await single.importer(single.tx,single.actor,{...single.request,mode:'apply',confirm:true,previewHash:one.previewHash});
 const f=await multiSetup(),saved=structuredClone(single.data.payroll_source_snapshots.find(s=>s.source_format==='epilaniya.yclients-paid-service-facts.v1')),savedFact=structuredClone(single.data.payroll_source_facts[0]);saved.recordID='8000';savedFact.recordID='8001';savedFact.snapshot_id='8000';f.data.payroll_source_snapshots.push(saved);f.data.payroll_source_facts.push(savedFact);
 const preview=await f.importer(f.tx,f.actor,f.request);assert.equal(preview.ready,true,JSON.stringify(preview));await f.importer(f.tx,f.actor,{...f.request,mode:'apply',confirm:true,previewHash:preview.previewHash});const result=await readCurrentPayrollPreview(f.tx,{...f.actor,superuser:true},q('2026-11-01','2026-11-10'));assert.equal(result.rows[0]?.accruedMinor,'3000',JSON.stringify(result));
});
test('two independent multi-service documents on one day coexist without duplicate operations',async()=>{
 const f=await multiSetup(),preview=await f.importer(f.tx,f.actor,f.request);await f.importer(f.tx,f.actor,{...f.request,mode:'apply',confirm:true,previewHash:preview.previewHash});
 const p=f.request.packet,e=f.evidence;e.record.data.id=201;e.record.data.documents[0].id=203;e.record.data.documents[0].record_id=201;for(const [i,op] of e.operations.entries()){op.data.id=204+i;op.data.document_id=203;op.data.record_id=201;op.data.record.id=201;}for(const [i,row] of e.history.queries[0].rows.entries()){row.record_id=201;row.document_id=203;row.operation_id=204+i;}for(const fact of p.facts){const key=fact.sourceKey.replace(':101:',':201:');fact.sourceKey=key;fact.sourceJson.sourceKey=key;}f.request.checksums['92']='e'.repeat(64);p.sourceHash=f.request.checksums['92'];f.refresh();
 const next=await f.importer(f.tx,f.actor,f.request);assert.equal(next.ready,true,JSON.stringify(next));await f.importer(f.tx,f.actor,{...f.request,mode:'apply',confirm:true,previewHash:next.previewHash});const result=await readCurrentPayrollPreview(f.tx,{...f.actor,superuser:true},q('2026-11-01','2026-11-30'));assert.equal(result.rows[0]?.accruedMinor,'4000',JSON.stringify(result));
});

test('direct API document writes only one source fact and refuses a cancelled operation',async()=>{
 const f=await setup(rule=>{rule.deductions.discount=true;rule.deductions.promotionDiscount=true;});
 const {API_PAID_SOURCE_FORMAT}=await import('../../modules/domain/payroll/payroll-source-api-paid-proof.mjs');
 const {record:wrapped,operation}=f.evidence;
 const record=structuredClone(wrapped.data);
 record.client={id:109};
 record.last_change_date='2026-11-05T11:00:00+03:00';
 record.documents[0].type_id=7;
 const payment={...operation.data,client:{id:109},expense:{id:108},last_change_date:record.last_change_date};
 delete payment.record;
 const query=(flag,data)=>({httpStatus:200,path:'transactions/200',params:{document_id:'103',
   start_date:'2000-01-01',end_date:'2026-11-10',deleted:flag,page:1,count:250},response:{success:true,data}});
 const source={format:'epilaniya.yclients-api-paid-service-evidence.v1',record,active:query(0,[payment]),
   deleted:query(1,[payment]),checkedAsOf:'2026-11-10T12:00:00Z'};
 const packet=f.request.packet;
 packet.format=API_PAID_SOURCE_FORMAT;
 packet.facts[0].sourceJson.paidEvidenceFiles={apiFileId:'92'};
 packet.facts[0].sourceJson.sourceCategoryId='900';
 packet.coverage.factsHash=payrollPreviewFactsHash([{...row('0',{}),branch_id:'20',employee_id:'30',
   source_employee_id:'600',work_date:packet.periodFrom,fact_kind:'service',source_key:packet.facts[0].sourceKey,
   source_json:packet.facts[0].sourceJson,amount_minor:'9000',quantity:'1'}]);
 const importer=createPayrollFactsImporter({requireRecord(){},requireBranch(){},async verifyPacket(){return{};},
   async verifyBackup(){},async preview(){throw Error('source controls cannot become accrued salary');},
   async readApiPaidEvidenceFiles(){return {source};}});
 await assert.rejects(importer(f.tx,f.actor,f.request),{code:'SOURCE_API_PAID_EVIDENCE_INVALID'});
 assert.equal(f.data.payroll_source_facts.length,0);
 source.deleted=query(1,[]);
 const preview=await importer(f.tx,f.actor,f.request);
 assert.equal(preview.ready,true);
 const applied=await importer(f.tx,f.actor,{...f.request,mode:'apply',confirm:true,previewHash:preview.previewHash});
 assert.equal(applied.inserted,2);
 assert.equal((await importer(f.tx,f.actor,f.request)).skipped,2);
 assert.equal(f.data.money_movements.length,0);
 const result=await readCurrentPayrollPreview(f.tx,{...f.actor,superuser:true},q('2026-11-05','2026-11-05','day'));
 assert.equal(result.rows[0]?.accruedMinor,'900');
 assert.equal(result.totals,null);
});

function apiPackageEvidence() {
 const date='2026-11-05', before='2026-11-01', checkedAsOf='2026-11-12T12:00:00Z';
 const at=(day,time)=>`${day}T${time}+03:00`;
 const accountId=501, clientId=109;
 const account={id:accountId,salon_group_id:300,initial_balance:0,balance:0,date_create:at(before,'09:00:00')};
 const history=[
  [1,3,0,null,'09:00:00'],[2,1,160,801,'09:01:00'],[3,2,-160,802,'09:02:00'],
 ].map(([id,type,amount,document_id,time])=>({deposit_transaction_type:{id:type},deposit_transaction:{
  id,amount,document_id,deleted:false,deposit_id:accountId,salon_id:200,deposit:account,date_create:at(before,time),
 }}));
 const stock={id:702,document_id:802,type_id:1,amount:-1,cost_per_unit:160,discount:0,client:{id:clientId},good:{id:750},
  loyalty_abonement_id:900,create_date:at(before,'09:02:00'),last_change_date:at(before,'09:02:00')};
 const sale={branch:200,stock,documentStock:[stock],active:[],deleted:[],loyalty:[{
  id:85,goods_transaction_id:702,type_id:11,item_type_id:7,item_id:750,created_date:at(before,'09:02:00'),status_id:1,amount:160,
 }],account:{owner:{clientId,deposit:account},history:{route:'deposits/chain/300/deposit_history/501',query:{},
  httpStatus:200,readAtUtc:checkedAsOf,response:{success:true,data:history,meta:{count:3}}},
  topupDocuments:[{branch:200,documentId:801,deleted:[],active:[{id:803,document_id:801,client:{id:clientId},
   account:{id:804},expense:{type:7,title:'Пополнение счета'},amount:160,date:at(before,'09:01:00'),last_change_date:at(before,'09:01:00')}]}]}};
 const record={id:101,company_id:200,visit_id:102,staff_id:600,client:{id:clientId,name:'SYNTHETIC_DEPOSIT_PRIVATE'},
  datetime:at(date,'10:00:00'),last_change_date:at(date,'10:00:00'),attendance:1,visit_attendance:1,paid_full:1,deleted:false,
  services:[700,701].map(id=>({id,amount:1,cost_per_unit:100,discount:0,cost_to_pay:0})),finance_transactions:[]};
 const loyalty=record.services.flatMap(({id},index)=>[[9,60],[10,40]].map(([type,amount])=>({
  id:50+index*2+type,type_id:type,amount,item_id:id,item_type_id:1,item_record_id:101,visit_id:102,status_id:1,
  abonement_id:900,services_transaction_id:52+index,created_date:at(date,'11:00:00'),
 })));
 return {format:'epilaniya.yclients-api-prepaid-package-service-evidence.v1',checkedAsOf,record,loyalty,
  lines:record.services.map(({id})=>({serviceId:id,sale:structuredClone(sale)}))};
}

test('API package deposit proves covered services in a partially paid visit and reaches day and month payroll',async()=>{
 const {API_PACKAGE_SOURCE_FORMAT}=await import('../../modules/domain/payroll/payroll-source-api-package-proof.mjs');
 const {verifyImportPacket}=await import('../../modules/domain/operations/operations.mjs');
 const {readApiPaidEvidenceFiles}=await import('../../modules/domain/payroll/payroll-source-paid-files.mjs');
 const {ROOT}=await import('../../modules/domain/config.mjs');
 const fs=await import('node:fs');
 const path=await import('node:path');
 const {createHash}=await import('node:crypto');
 const f=await setup(rule=>{rule.deductions.discount=true;rule.deductions.promotionDiscount=true;});
 f.data.services.push(row('71',{name:'Second service'}));f.alias('services','71','701');
 const p=f.request.packet, original=f.request.packet.facts[0],source=apiPackageEvidence(),sha=value=>createHash('sha256').update(value).digest('hex');
 source.record.paid_full=0;
 source.record.services.push({id:702,amount:1,cost_per_unit:100,discount:0,cost_to_pay:100});
 p.format=API_PACKAGE_SOURCE_FORMAT;
 p.capturedAt=source.checkedAsOf;
 p.facts=[700,701].map(sourceId=>{
  const sourceKey=`yclients:200:101:service:${sourceId}`;
  const sourceJson={...original.sourceJson,sourceKey,sourceCategoryId:'900',sourceItemId:String(sourceId),grossMinor:'6000',
   discountMinor:'0',retailGrossMinor:'10000',packageMinor:'6000',packageRevaluationMinor:'4000',paidEvidenceFiles:{apiFileId:'92'}};
  return {...original,sourceKey,sourceJson,amountMinor:'6000'};
 });
 p.coverage.factsHash=payrollPreviewFactsHash(p.facts.map(fact=>({network_id:'1',branch_id:p.branchId,employee_id:fact.employeeId,
  source_employee_id:fact.sourceEmployeeId,work_date:fact.workDate,fact_kind:fact.kind,source_key:fact.sourceKey,
  source_json:fact.sourceJson,amount_minor:fact.amountMinor,quantity:fact.quantity})));
 const originalBytes=JSON.stringify(source);
 p.sourceHash=sha(originalBytes);
 f.request.sourceFileIds=['92','93'];
 const contents={'92':originalBytes,'93':JSON.stringify(p)};
 f.request.checksums={'92':p.sourceHash,'93':sha(contents['93'])};
 const base=path.join(ROOT,'.runtime/storage/compose');
 fs.mkdirSync(base,{recursive:true});
 const dir=fs.mkdtempSync(path.join(base,'api-package-'));
 try{
  const attachments={};
  for(const [id,bytes] of Object.entries(contents)){
   const file=path.join(dir,id);fs.writeFileSync(file,bytes);
   attachments[id]={kind:'record',rel_owner:'10',meta:{privateImport:true},url:file};
  }
  f.tx.registry={namespaceID:'1'};
  f.tx.query=async(sql,[id])=>{assert.match(sql,/compose_attachment/);return {rows:attachments[id]?[attachments[id]]:[]};};
  const importer=createPayrollFactsImporter({requireRecord(){},requireBranch(){},verifyPacket:verifyImportPacket,
   readApiPaidEvidenceFiles,async verifyBackup(){},async preview(){throw Error('paid evidence must skip aggregate preview');}});
  const preview=await importer(f.tx,f.actor,f.request);
  assert.equal(preview.ready,true,JSON.stringify(preview));
  assert.equal((await importer(f.tx,f.actor,{...f.request,mode:'apply',confirm:true,previewHash:preview.previewHash})).inserted,3);
  assert.equal((await importer(f.tx,f.actor,f.request)).skipped,3);
  delete f.tx.query;
  for(const [from,to,view] of [['2026-11-05','2026-11-05','day'],['2026-11-01','2026-11-30','settlements']]){
   const result=await readCurrentPayrollPreview(f.tx,{...f.actor,superuser:true},q(from,to,view));
   assert.equal(result.rows[0]?.accruedMinor,'1200',JSON.stringify(result));
   assert.equal(result.totals,null);
   assert.doesNotMatch(JSON.stringify(result),/SYNTHETIC_DEPOSIT_PRIVATE/);
  }
  assert.equal(f.data.money_movements.length,0);
  assert.equal(f.data.product_movements.length,0);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('API package deposit refuses missing or cancelled funding and duplicated use',async()=>{
 const {validateSourceApiPackageEvidence}=await import('../../modules/domain/payroll/payroll-source-api-package-proof.mjs');
 const {paidProofsConflict}=await import('../../modules/domain/payroll/payroll-source-paid-identity.mjs');
 const run=source=>validateSourceApiPackageEvidence({source,timezone:'Europe/Moscow'});
 const accepted=run(apiPackageEvidence());
 assert.equal(accepted.services.length,2);
 const variants=[
  source=>{source.record.paid_full=0;},
  source=>{source.record.paid_full=0;source.record.services.push({id:702,cost_to_pay:0});},
  source=>{source.record.paid_full=0;source.record.services.push({id:702,cost_to_pay:100});
   source.record.finance_transactions.push({sold_item_type:'service',sold_item_id:702});},
  source=>{source.record.paid_full=0;source.record.services.push({id:702,cost_to_pay:100});
   source.lines[0].sale.account.topupDocuments[0].active=[];},
  source=>{source.lines[0].sale.account.topupDocuments[0].active=[];},
  source=>{source.lines[0].sale.account.topupDocuments[0].deleted=[{id:50}];},
  source=>{source.lines[0].sale.account.history.response.data[2].deposit_transaction.amount=-159;},
  source=>{source.loyalty.push({...source.loyalty[0],id:1000,type_id:20,original_transaction_id:source.loyalty[0].id});},
 ];
 for(const edit of variants){
  const source=apiPackageEvidence();edit(source);
  assert.throws(()=>run(source),{code:'SOURCE_API_PACKAGE_EVIDENCE_INVALID'});
 }
 const [first]=accepted.services;
 assert.equal(paidProofsConflict({...first,sourceRecordId:'999'},{...accepted,useIds:accepted.services.map(line=>line.useId)}),true);
});

test('API package deposit allocates an earlier service and the package to the same debit',async()=>{
 const {validateSourceApiPackageEvidence}=await import('../../modules/domain/payroll/payroll-source-api-package-proof.mjs');
 const source=apiPackageEvidence();
 const sale=source.lines[0].sale;
 const {stock}=sale;
 const history=sale.account.history.response.data;
 history[1].deposit_transaction.amount=180;
 history[2].deposit_transaction.amount=-180;
 sale.account.topupDocuments[0].active[0].amount=180;
 sale.documentRecord={id:810,company_id:200,visit_id:811,client:{id:109},deleted:false,
  datetime:stock.create_date,last_change_date:stock.last_change_date,
  documents:[{id:802,type_id:7,company_id:200,record_id:810,visit_id:811}],
  goods_transactions:[{id:702,good_id:750,loyalty_abonement_id:900,amount:-1}],
  services:[{id:703,amount:1,cost_per_unit:40,discount:50,cost_to_pay:0}]};
 sale.loyalty.push({id:86,type_id:11,item_type_id:1,item_id:703,item_record_id:810,visit_id:811,salon_group_id:300,
  services_transaction_id:812,status_id:1,amount:20,created_date:stock.create_date});
 const run=evidence=>validateSourceApiPackageEvidence({source:evidence,timezone:'Europe/Moscow'});
 const result=run(source);
 assert.equal(result.services.length,2);
 assert.equal(result.services[0].purchaseAccountMinor,'16000');
 assert.equal(result.services[0].packageMinor,'6000');
 for(const edit of [
  value=>{value.loyalty.pop();},
  value=>{value.loyalty[1].item_record_id=813;},
  value=>{value.loyalty[1].services_transaction_id=0;},
  value=>{value.loyalty[1].amount=19;},
  value=>{value.loyalty[1].original_transaction_id=99;},
  value=>{value.documentRecord.documents[0].id=813;},
  value=>{value.active.push({document_id:802,sold_item_type:'service',sold_item_id:703});},
 ]) {
  const invalid=structuredClone(source);
  edit(invalid.lines[0].sale);
  assert.throws(()=>run(invalid),{code:'SOURCE_API_PACKAGE_EVIDENCE_INVALID'});
 }
});

test('new paid sources use the operational assignment after a historical correction',async()=>{
 const f=await setup();
 const operational=f.data.employee_motivation[0];
 operational.valid_from='2026-11-01';
 operational.individual_parameters_json={sourceAssignmentCorrection:{
  operationId:'91',evidenceFileSha256:'f'.repeat(64),validFrom:'2026-11-01',previousAssignmentId:'999',
 }};
 f.data.employee_motivation.push(row('999',{...operational,recordID:'999',valid_from:'2026-10-01',valid_to:'2026-10-31',
  individual_parameters_json:{importedDates:{from:'2026-10-01',to:null}}}));
 const {coverage}=f.request.packet;
 coverage.settingsHash=payrollPreviewSettingsHash({assignments:[operational],schemes:f.data.motivation_schemes,
  links:f.data.payroll_scheme_rules,rules:f.data.payroll_rules});
 const preview=await f.importer(f.tx,f.actor,f.request);
 assert.equal(preview.ready,true,JSON.stringify(preview.issues));
});
