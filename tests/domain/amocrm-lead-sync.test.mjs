import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough,Writable} from 'node:stream';
import {readAmocrmSyncSource,syncAmocrmLeads} from '../../modules/domain/crm/amocrm-lead-sync.mjs';

const HASH='a'.repeat(64), ROW='b'.repeat(64);
test('verifier output preserves Cyrillic characters split between stdout chunks',async()=>{
  const stageName='ЗАКРЫТО И НЕ РЕАЛИЗОВАНО';
  const data=Buffer.from(JSON.stringify({ok:true,rows:[{sourceRecordId:'100',stageName}]}));
  const split=data.indexOf(Buffer.from('З'))+1;
  const spawnVerifier=()=>{
    const child=new EventEmitter();child.stdout=new PassThrough();child.kill=()=>{};
    child.stdin=new Writable({write(chunk,encoding,callback){callback();},final(callback){
      child.stdout.write(data.subarray(0,split));
      setImmediate(()=>{child.stdout.end(data.subarray(split));setImmediate(()=>child.emit('close',0));});
      callback();
    }});
    return child;
  };
  const result=await readAmocrmSyncSource('/private/source.csv',HASH,[{externalId:'100',data:{}}],{spawnVerifier});
  assert.equal(result[0].stageName,stageName);
});
const actor={id:'7',networkId:'1',superuser:true,allowedActions:['WF-27'],branches:[]};
const source={sourceRecordId:'100',sourceFileSha256:HASH,sourceCsvRecordOrdinal:'2',sourceRowSha256:ROW,
  pipelineId:'5041372',statusId:'67257510',pipelineName:'База клиентов',stageName:'Закончился абонемент',
  fullName:'Анна Тестовая',clientYclientsId:'222',branchYclientsId:'705004',branchName:'Кировский',
  phones:['+79991234567'],createdAtLocal:'2026-09-01T12:00:00',updatedAtLocal:'2026-11-01T12:00:00',budgetMinor:'90000'};
const input={networkId:'1',mappingVersion:'amocrm-leads-v2',sourceSystem:'amocrm',sourceTenant:'epilaniya:amocrm:main',
  mode:'preview',sourceFileIds:['88'],checksums:{88:HASH},records:[{module:'amocrm_lead_sync',externalId:'100',
    data:{sourceFileSha256:HASH,sourceCsvRecordOrdinal:'2',sourceRowSha256:ROW,clientId:'20',branchId:'10',
      expectedClientRevision:1,expectedRevision:2,expectedLeadId:'30'}}]};
class FakeTx{
  networkId='1';rows=[];writes=[];locks=[];seq=1000;
  module(handle){return {fields:(handle==='leads'?['source_sync_json']:
    ['pipeline_code','pipeline_name','source_pipeline_id','source_status_id']).map(name=>({name,fieldID:'999'}))};}
  add(module,recordID,data){const row={module,recordID,network_id:'1',revision:1,...data};this.rows.push(row);return row;}
  async list(module,{where={},limit=1000}={}){return structuredClone(this.rows.filter(row=>row.module===module&&
    Object.entries(where).every(([k,v])=>String(row[k])===String(v))).slice(0,limit));}
  async get(module,id){const row=this.rows.find(row=>row.module===module&&row.recordID===id);if(!row)throw Error('not found');return structuredClone(row);}
  async lock(key){this.locks.push(key);}
  async validate(){}
  async create(module,data){const row=this.add(module,String(++this.seq),data);this.writes.push({module,action:'create',data:structuredClone(data)});return structuredClone(row);}
  async update(module,id,patch,{expectedRevision}={}){const row=this.rows.find(row=>row.module===module&&row.recordID===id);assert.equal(row.revision,expectedRevision);Object.assign(row,structuredClone(patch),{revision:row.revision+1});this.writes.push({module,action:'update',data:structuredClone(patch)});return structuredClone(row);}
  async audit(module,id,action,before,after){this.writes.push({module:'audit_events',action});this.add('audit_events',String(++this.seq),{entity_kind:module,record_id:id,action_code:action,before_json:before,after_json:after});}
}
function setup(){
  const tx=new FakeTx();
  tx.add('clients','20',{active:true,full_name:'Анна Тестовая'});
  tx.add('branches','10',{active:true,code:'YC-705004'});
  tx.add('channels','11',{active:true,code:'amocrm_import'});
  tx.add('lifecycle_states','40',{entity_kind:'lead',active:true,name:'Купил абонемент',source_pipeline_id:'5041372',source_status_id:'67257506'});
  tx.add('lifecycle_states','41',{entity_kind:'lead',active:true,is_terminal:false,name:'Закончился абонемент',source_pipeline_id:'5041372',source_status_id:'67257510'});
  tx.add('lifecycle_states','42',{entity_kind:'lead',active:true,name:'Взят в работу',source_pipeline_id:'5041372',source_status_id:'47220097'});
  tx.add('external_ids','50',{source_system:'amocrm',source_tenant:'epilaniya:amocrm:main',entity_kind:'clients',external_id:'yc-client-id-from-amo:222',target_module:'clients',target_record_id:'20'});
  tx.add('external_ids','51',{source_system:'amocrm',source_tenant:'epilaniya:amocrm:main',entity_kind:'leads',external_id:'100',target_module:'leads',target_record_id:'30'});
  tx.add('leads','30',{revision:2,client_id:'20',branch_id:'10',stage_id:'40',origin:'import',source_system:'amocrm',
    source_tenant:'epilaniya:amocrm:main',source_record_id:'100',source_stage:'Купил абонемент',
    source_file_sha256:'c'.repeat(64),note:'Правка сотрудника',preferred_at:'2026-11-02T10:00:00Z',
    source_planned_budget_minor:'12345',communication_thread_ids:['60']});
  return tx;
}
const options=(override={})=>({files:new Map([['88','/private/source.csv']]),readSource:async()=>[structuredClone({...source,...override})]});
async function apply(tx,request=structuredClone(input),opts=options()){
  const preview=await syncAmocrmLeads(tx,actor,request,opts);
  const result=await syncAmocrmLeads(tx,actor,{...request,mode:'apply',previewHash:preview.previewHash,confirm:true,backupReference:'/private/verified-backup'},opts);
  return {preview,result};
}
test('refresh changes only source metadata and an untouched stage; local notes, dates, chats and budget survive',async()=>{
  const tx=setup(),before=await tx.get('leads','30');
  const {result}=await apply(tx);const after=await tx.get('leads','30');
  assert.equal(after.stage_id,'41');
  for(const key of Object.keys(before).filter(key=>!['stage_id','revision'].includes(key)))assert.deepEqual(after[key],before[key],key);
  assert.equal(result.counts.update,1);
  assert.deepEqual([...new Set(tx.writes.map(x=>x.module))].sort(),['audit_events','import_runs','leads']);
  assert.ok(tx.locks.indexOf('client:1:20')<tx.locks.indexOf('lead-pipeline:1'));
});
test('stage changed by staff stays unchanged and conflict remains locally owned on the next observation',async()=>{
  const tx=setup();tx.rows.find(x=>x.module==='leads').stage_id='42';
  const {result}=await apply(tx);assert.equal(result.counts.preservedStageConflicts,1);
  assert.equal((await tx.get('leads','30')).stage_id,'42');
  const next=structuredClone(input);next.records[0].data.expectedRevision=3;
  const check=await syncAmocrmLeads(tx,actor,next,options());
  assert.equal(check.counts.skip,1);assert.equal(check.counts.preservedStageConflicts,1);
});
test('edit followed by restoration is detected through audit, rather than mistaken for an untouched stage',async()=>{
  const tx=setup();tx.add('audit_events','90',{entity_kind:'leads',record_id:'30',action_code:'update',before_json:{stage_id:'40'},after_json:{stage_id:'42'}});
  await apply(tx);assert.equal((await tx.get('leads','30')).stage_id,'40');
});
test('a changed revision between preview and apply aborts before writes',async()=>{
  const tx=setup(),request=structuredClone(input);const p=await syncAmocrmLeads(tx,actor,request,options());
  tx.rows.find(x=>x.module==='leads').revision++;
  await assert.rejects(syncAmocrmLeads(tx,actor,{...request,mode:'apply',previewHash:p.previewHash,confirm:true,backupReference:'backup'},options()),{code:'IMPORT_PREVIEW_CHANGED'});
  assert.equal(tx.writes.length,0);
});
test('new deals use exact source tuples and create no transition, messaging, visit or financial work',async()=>{
  const tx=setup();tx.rows=tx.rows.filter(x=>!(x.module==='leads'||x.recordID==='51'));
  const request=structuredClone(input);request.records[0].data.expectedRevision=0;delete request.records[0].data.expectedLeadId;
  const {result}=await apply(tx,request);assert.equal(result.counts.create,1);
  const created=tx.rows.find(x=>x.module==='leads');assert.equal(created.source_record_id,'100');assert.equal(created.stage_id,'41');
  assert.deepEqual([...new Set(tx.writes.map(x=>x.module))].sort(),['external_ids','import_runs','leads']);
});
test('changed branch, duplicate source mapping and unresolved identity are held',async()=>{
  for(const mutate of [tx=>tx.rows.find(x=>x.module==='leads').branch_id='99',
    tx=>tx.add('external_ids','99',{...tx.rows.find(x=>x.recordID==='51'),recordID:'99'}),
    tx=>{tx.rows=tx.rows.filter(x=>x.recordID!=='50');}]){
    const tx=setup();mutate(tx);const result=await syncAmocrmLeads(tx,actor,structuredClone(input),options());
    assert.equal(result.issues.length,1);assert.equal(tx.writes.length,0);
  }
});
test('foreign network, non-migration actor and unknown source file fail closed',async()=>{
  const tx=setup();
  await assert.rejects(syncAmocrmLeads(tx,{...actor,networkId:'2'},input,options()),{code:'NETWORK_FORBIDDEN'});
  await assert.rejects(syncAmocrmLeads(tx,{...actor,superuser:false},input,options()),{code:'ROLE_FORBIDDEN'});
  await assert.rejects(syncAmocrmLeads(tx,actor,input,{files:new Map()}),{code:'AMO_SOURCE_ATTACHMENT_REQUIRED'});
});
test('source metadata cannot be written before native fields have been provisioned',async()=>{
  const tx=setup();tx.module=()=>({fields:[]});
  await assert.rejects(syncAmocrmLeads(tx,actor,input,options()),{code:'AMO_SCHEMA_NOT_READY'});
  assert.equal(tx.writes.length,0);
});
test('compressed evidence binds both the attachment hash and the unchanged original CSV hash',async()=>{
  const tx=setup(),request=structuredClone(input),archiveHash='d'.repeat(64);
  request.records[0].data.sourceAttachmentSha256=archiveHash;request.checksums['88']=archiveHash;
  const result=await apply(tx,request);assert.equal(result.result.counts.update,1);
  const snapshot=(await tx.get('leads','30')).source_sync_json;
  assert.equal(snapshot.fileSha256,HASH);assert.equal(snapshot.attachmentSha256,archiveHash);
  const bad=structuredClone(request);bad.checksums['88']='e'.repeat(64);
  await assert.rejects(syncAmocrmLeads(setup(),actor,bad,options()),{code:'AMO_SOURCE_ATTACHMENT_REQUIRED'});
});
