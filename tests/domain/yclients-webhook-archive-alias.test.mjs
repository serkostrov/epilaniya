import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {syncYclientsWebhookVisits} from '../../modules/domain/imports/yclients-webhook-visits.mjs';
import {sourceLocalToInstant,sourceRublesToMinor} from '../../modules/domain/imports/source-visit-plan.mjs';
import {DomainError} from '../../modules/domain/errors.mjs';
const row=(recordID,values)=>({recordID,network_id:'1',revision:1,...values});
function setup(){
 const h='a'.repeat(64),start='2026-11-05T10:00:00+03:00',receiptId='11111111-1111-4111-8111-111111111111';
 const payload={resource:'record',status:'update',company_id:200,resource_id:101,data:{id:101,company_id:200,staff_id:600,datetime:start,create_date:'2026-10-01T09:00:00+03:00',last_change_date:'2026-11-05T12:00:00+03:00',attendance:1,visit_attendance:1,deleted:false,client:{phone:'+70000000000',name:'Synthetic',surname:'Person'},staff:{id:600,name:'Staff'},seance_length:3600,services:[{id:700,title:'Service',amount:1,cost_per_unit:100,discount:0,cost_to_pay:0}]}};
 const encode=()=>{const bytes=Buffer.from(JSON.stringify(payload));return {version:1,provider:'yclients',verification:'unverified',receiptId,receivedAt:'2026-11-05T10:00:00.000Z',contentType:'application/json',bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex'),bodyBase64:bytes.toString('base64')};};
 const data={branches:[row('20',{code:'YC-200',active:true,timezone:'Europe/Moscow'})],legacy_visits:[row('40',{branch_id:'20',visit_id:'50',source_key:h,source_file_sha256:h,content_hash:h,starts_at_local:'2026-11-05T10:00:00',client_name:'Person Synthetic',employee_name:'Staff',source_visit_json:{phone:'+70000000000',client_name:'Person Synthetic',created_at_local:'2026-10-01T09:00:00'},operator_correction_json:{},status:'Клиент пришёл',services_json:[]})],visits:[row('50',{branch_id:'20',employee_id:'30',client_id:'60',origin:'import',state_id:'80',starts_at:'2026-11-05T07:00:00.000Z',source_legacy_visit_id:'40',source_key:h,source_file_sha256:h,source_content_hash:h})],clients:[row('60',{full_name:'Person Synthetic',active:true})],client_contacts:[row('61',{client_id:'60',kind:'phone',normalized_value:'+70000000000',active:true})],employees:[row('30',{status:'active',full_name:'Staff'})],employee_branches:[row('31',{employee_id:'30',branch_id:'20',active:true,can_receive_visits:true,valid_from:'2026-01-01'})],lifecycle_states:[row('80',{entity_kind:'visit',code:'arrived',active:true,counts_as_attended:true,occupies_slot:false})],services:[row('70',{active:true,requires_resource:false})],service_offers:[row('71',{service_id:'70',branch_id:'20',active:true})],employee_services:[row('72',{employee_id:'30',branch_id:'20',service_id:'70',active:true})],import_runs:[row('90',{state:'succeeded',source_system:'yclients',source_files:['1'],source_checksums_json:{1:h}})],external_ids:[row('91',{source_system:'yclients',source_tenant:'200',entity_kind:'branches',external_id:'200',target_module:'branches',target_record_id:'20',import_run_id:'90'}),row('92',{source_system:'yclients',source_tenant:'200',entity_kind:'legacy_visits',external_id:h,target_module:'legacy_visits',target_record_id:'40',import_run_id:'90'}),row('93',{source_system:'yclients',source_tenant:'200',entity_kind:'visits',external_id:h,target_module:'visits',target_record_id:'50',import_run_id:'90'}),row('94',{source_system:'yclients',source_tenant:'200',entity_kind:'services',external_id:'700',target_module:'services',target_record_id:'70',import_run_id:'90'})],visit_items:[],sales:[],money_movements:[],payment_intents:[],service_deliveries:[],product_movements:[],reservations:[],resources:[]};
 let seq=100;const writes=[];const tx={networkId:'1',actorId:'1',registry:{namespaceID:'1'},module(handle){return{table:handle,moduleID:handle};},async lock(){},async query(){return{rows:[]};},async list(handle,{where={}}={}){return structuredClone((data[handle]??[]).filter(x=>Object.entries(where).every(([k,v])=>x[k]===v)));},async get(handle,id){return structuredClone(data[handle]?.find(x=>x.recordID===id));},async create(handle,values){const result=row(String(++seq),structuredClone(values));data[handle].push(result);writes.push(handle);return structuredClone(result);},async audit(){writes.push('audit');},async update(){throw Error('unexpected update');}};
 const deps={DomainError,requireRecord(){},filterRecords(actor,handle,items){return items;},requireBranch(){},normalizeContact(kind,value){return value;},sourceLocalToInstant,sourceRublesToMinor,identifier:x=>`"${x}"`,timestamp:()=> '2026-11-11T12:00:00.000Z',localDateInZone:(zone,date)=>new Intl.DateTimeFormat('en-CA',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit'}).format(date),requireOperationPermission(){}};
 const crosswalk={sha256:h,document:{format:'epilaniya.widget.staff-crosswalk.v1',rows:[{sourceBranchId:'200',sourceStaffId:'600',crmEmployeeId:'30',crmBranchId:'20'}]}};const actor={id:'1',networkId:'1',superuser:true,allowedActions:['WF-27']};
 const makeRequest=(module='yclients_webhook_archive_aliases',version='yclients-webhook-archive-alias-v1')=>{const envelope=encode();return{networkId:'1',sourceSystem:'yclients',sourceTenant:'200',mappingVersion:version,mode:'preview',sourceFileIds:['2'],checksums:{2:envelope.sha256},records:[{module,externalId:'101',data:{receiptId,payloadSha256:envelope.sha256,visitId:'50',expectedRevision:1,legacyVisitId:'40',expectedLegacyRevision:1}}]};};
 const run=request=>syncYclientsWebhookVisits(tx,actor,request,{dependencies:deps,loadReceipts:async()=>[encode()],loadStaffCrosswalk:async()=>crosswalk,verifyBackup:async()=>{}});
 return{data,payload,tx,writes,makeRequest,run,actor,deps,crosswalk,encode};
}
test('product-paid zero-cash completed visit links only alias and idempotent repeat',async()=>{
 const f=setup(),r=f.makeRequest(),before=structuredClone(f.data.visits),preview=await f.run(r);assert.equal(preview.counts.linked,1);assert.deepEqual(f.writes,[]);
 await f.run({...r,mode:'apply',confirm:true,backupReference:'synthetic',previewHash:preview.previewHash});assert.deepEqual(f.writes,['import_runs','external_ids']);assert.deepEqual(f.data.visits,before);
 const repeat=await f.run(r);assert.equal(repeat.counts.linked,0);await f.run({...r,mode:'apply',confirm:true,backupReference:'synthetic',previewHash:repeat.previewHash});assert.deepEqual(f.writes,['import_runs','external_ids']);
});
test('identity, source start, performer, cancellation and alias collisions fail closed',async()=>{
 for(const change of [f=>{f.data.client_contacts.push(row('62',{client_id:'61',kind:'phone',normalized_value:'+70000000000',active:true}));},f=>{f.data.legacy_visits[0].starts_at_local='2026-11-04T10:00:00';},f=>{f.data.visits[0].employee_id='31';},f=>{f.payload.data.deleted=true;},f=>{f.payload.data.attendance=-1;},f=>{f.data.external_ids.push(row('95',{source_system:'yclients',source_tenant:'200',entity_kind:'visits',external_id:'101',target_module:'visits',target_record_id:'51'}));}]){const f=setup();change(f);await assert.rejects(f.run(f.makeRequest()));assert.deepEqual(f.writes,[]);}
});
test('a remainder above the price or missing discount evidence is refused',async()=>{
 for (const source of [{cost_to_pay:120,discount:0},{cost_to_pay:0,discount:null}]) {
  const f=setup();
  Object.assign(f.payload.data.services[0],source);
  await assert.rejects(f.run(f.makeRequest('yclients_webhook_visits','yclients-webhook-visits-v1')),{code:'WEBHOOK_SERVICE_DISCOUNT_REVIEW'});
  assert.deepEqual(f.writes,[]);
 }
});
test('preview is pinned to revisions and apply requires backup',async()=>{
 const f=setup(),r=f.makeRequest(),preview=await f.run(r);f.data.visits[0].revision++;await assert.rejects(f.run({...r,mode:'apply',confirm:true,backupReference:'synthetic',previewHash:preview.previewHash}),{code:'REVISION_CONFLICT'});assert.deepEqual(f.writes,[]);
 const g=setup(),request=g.makeRequest(),next=await g.run(request);await assert.rejects(g.run({...request,mode:'apply',confirm:true,previewHash:next.previewHash}),{code:'WEBHOOK_PREVIEW_REQUIRED'});assert.deepEqual(g.writes,[]);
});
test('changed source provenance, archived performer, and another numeric identity are blocked',async()=>{
 for(const change of [f=>{f.data.legacy_visits[0].content_hash='f'.repeat(64);},f=>{f.data.legacy_visits[0].employee_name='Other Staff';},f=>{f.data.external_ids.push(row('95',{source_system:'yclients',source_tenant:'200',entity_kind:'visits',external_id:'102',target_module:'visits',target_record_id:'50'}));}]){const f=setup();change(f);await assert.rejects(f.run(f.makeRequest()));assert.deepEqual(f.writes,[]);}
});

test('network-wide ambiguous archive and missing import permission reject the alias',async()=>{
 const f=setup();f.data.legacy_visits.push({...structuredClone(f.data.legacy_visits[0]),recordID:'41',branch_id:'21',visit_id:'51'});await assert.rejects(f.run(f.makeRequest()),{code:'WEBHOOK_IDENTITY_AMBIGUOUS'});assert.deepEqual(f.writes,[]);
 const g=setup();g.actor.allowedActions=[];await assert.rejects(g.run(g.makeRequest()),{code:'ROLE_FORBIDDEN'});assert.deepEqual(g.writes,[]);
});
test('WF-27 input schema exposes the new alias-only row',async()=>{
 const {WORKFLOW_INPUT_SCHEMAS}=await import('../../modules/domain/contracts.mjs');const exported=JSON.parse((await import('node:fs')).readFileSync(new URL('../../config/generated/action-contracts.json',import.meta.url),'utf8'));
 for(const schema of [WORKFLOW_INPUT_SCHEMAS['WF-27'],exported['WF-27'].properties.request])assert.ok(JSON.stringify(schema).includes('yclients_webhook_archive_aliases'));
});

test('a source change during backup cancels apply without a write',async()=>{
 const f=setup(),request=f.makeRequest(),preview=await f.run(request);
 await assert.rejects(syncYclientsWebhookVisits(f.tx,f.actor,{...request,mode:'apply',confirm:true,backupReference:'synthetic',previewHash:preview.previewHash},{dependencies:f.deps,loadReceipts:async()=>[f.encode()],loadStaffCrosswalk:async()=>f.crosswalk,verifyBackup:async()=>{f.payload.data.deleted=true;}}));assert.deepEqual(f.writes,[]);
});
function withMatchingSecondArchive(f){
 const primary=f.data.legacy_visits[0],sourceKey='b'.repeat(64),fileHash='c'.repeat(64);primary.starts_at_local='2026-11-04T10:00:00';primary.employee_name='Previous Staff';
 f.data.legacy_visits.push({...structuredClone(primary),recordID:'41',source_key:sourceKey,source_file_sha256:fileHash,content_hash:'d'.repeat(64),starts_at_local:'2026-11-05T10:00:00',employee_name:'Staff'});
 f.data.import_runs.push(row('96',{state:'succeeded',source_system:'yclients',source_files:['3'],source_checksums_json:{3:fileHash}}));
 for(const [recordID,entity,target] of [['97','legacy_visits','41'],['98','visits','50']])f.data.external_ids.push(row(recordID,{source_system:'yclients',source_tenant:'200',entity_kind:entity,external_id:sourceKey,target_module:entity,target_record_id:target,import_run_id:'96'}));
}
test('employee patronymic in CRM does not alter verified source identity',async()=>{
 const f=setup();f.data.legacy_visits[0].employee_name='Synthetic Staff';f.payload.data.staff.name='Synthetic Staff';f.data.employees[0].full_name='Synthetic Staff Patronymic';const result=await f.run(f.makeRequest());assert.equal(result.counts.linked,1);
});
test('one independently proven later archive supplies both original time and source performer',async()=>{
 const f=setup();withMatchingSecondArchive(f);const request=f.makeRequest(),before=structuredClone({visits:f.data.visits,archives:f.data.legacy_visits});const preview=await f.run(request);assert.equal(preview.counts.linked,1);
 await f.run({...request,mode:'apply',confirm:true,backupReference:'synthetic',previewHash:preview.previewHash});assert.deepEqual(f.writes,['import_runs','external_ids']);assert.deepEqual({visits:f.data.visits,archives:f.data.legacy_visits},before);
});
test('extra archive needs a joint unique match, both exact aliases and the file-backed import',async()=>{
 for(const change of [f=>{f.data.legacy_visits[1].employee_name='Different Staff';},f=>{f.data.legacy_visits[1].starts_at_local='2026-11-05T11:00:00';},f=>{f.data.external_ids=f.data.external_ids.filter(row=>row.recordID!=='97');},f=>{f.data.external_ids=f.data.external_ids.filter(row=>row.recordID!=='98');},f=>{f.data.import_runs.find(row=>row.recordID==='96').source_checksums_json={};},f=>{f.data.legacy_visits[1].visit_id='51';},f=>{f.data.legacy_visits.push({...structuredClone(f.data.legacy_visits[1]),recordID:'42'});}]){const f=setup();withMatchingSecondArchive(f);change(f);await assert.rejects(f.run(f.makeRequest()));assert.deepEqual(f.writes,[]);}
});
test('time and staff cannot be proved by different rows and webhook staff id remains authoritative',async()=>{
 const f=setup();withMatchingSecondArchive(f);f.data.legacy_visits[1].employee_name='Other Staff';f.data.legacy_visits[0].employee_name='Staff';await assert.rejects(f.run(f.makeRequest()),{code:'WEBHOOK_ALIAS_ARCHIVE_UNCONFIRMED'});assert.deepEqual(f.writes,[]);
 const g=setup();g.payload.data.staff_id=601;g.payload.data.staff.id=601;await assert.rejects(g.run(g.makeRequest()),{code:'WEBHOOK_STAFF_UNMAPPED'});assert.deepEqual(g.writes,[]);
});
test('two matching archived snapshots remain ambiguous even with the same native visit',async()=>{
 const f=setup();const other={...structuredClone(f.data.legacy_visits[0]),recordID:'41'};f.data.legacy_visits.push(other);await assert.rejects(f.run(f.makeRequest()),{code:'WEBHOOK_ALIAS_ARCHIVE_UNCONFIRMED'});assert.deepEqual(f.writes,[]);
});
