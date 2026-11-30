import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {normalizeYclientsPhone,normalizeYclientsEmail,
 reconcileYclientsClientRows as productionReconcile,loadPinnedClientStages,
 yclientsClientSourceKey}
 from '../../modules/domain/imports/yclients-client-reconcile.mjs';
import {digest} from '../../modules/domain/store.mjs';

const networkId='515236727552475137';
const sourceShas={
 '1039752':'6ec8c245abbc39511db0596a38ea6b48f743e2d9ce87bf26d491b6463152b335',
 '641454':'97823114a3b476281bcfaab5347f9d99ab676ad95c305f5cdf54cbc2f06f9b5e',
 '705004':'d997049e3b80b1690977d61cce9f673ea9b3459b07e933069cf70dc696efca0a',
};
const packetSha='b'.repeat(64);
const contentSha='c'.repeat(64);
const actor={id:'700',networkId,superuser:true,branches:[]};
const branches={641454:'1001',705004:'1002',710247:'1003',1039752:'1004'};

function row({tenant='641454',branchId=branches[tenant],number='2',
 name='Иванов Иван',phone='+79000000001',email,decision='create',
 targetId,revision,contentHash=contentSha}={}){
 return{module:'yclients_client_links',
  externalId:yclientsClientSourceKey(tenant,sourceShas[tenant],Number(number)),
  data:{branch_id:branchId,source_file_sha256:sourceShas[tenant],source_row_start:number,
   content_hash:contentHash,full_name:name,...(phone===null?{}:{phone}),
   ...(email===undefined?{}:{email}),
   decision,...(targetId?{target_client_id:targetId}:{}),
   ...(revision?{expected_revision:revision}:{})}};
}
function request({tenant='641454',records=[row({tenant})],mode='preview'}={}){
 return{networkId,mode,sourceSystem:'yclients',sourceTenant:tenant,
  sourceFileIds:['9001','9002'],checksums:{9001:sourceShas[tenant],9002:packetSha},
  mappingVersion:`yclients-clients-${tenant}-20260926-v1`,records};
}
// Existing identity tests use synthetic packets and a synthetic source oracle.
// The source-bound tests below use an independently constructed pinned JSONL.
function reconcileYclientsClientRows(tx,acting,r){
 const byKey=new Map(),contactCounts=new Map();
 for(const item of r.records){
  const data=item.data;
  const phone=normalizeYclientsPhone(data.phone);
  const email=phone?null:normalizeYclientsEmail(data.email);
  const contact=phone?{kind:'phone',value:phone,raw:data.phone}:
   email?{kind:'email',value:email,raw:data.email}:null;
  byKey.set(item.externalId,{tenant:r.sourceTenant,
   rowNumber:Number(data.source_row_start),contentHash:data.content_hash,
   fullName:data.full_name,contact});
  if(contact){const key=`${contact.kind}:${contact.value}`;
   contactCounts.set(key,(contactCounts.get(key)??0)+1);}
 }
 return productionReconcile(tx,acting,r,{loadTrustedSource:()=>({byKey,contactCounts,
  stageShas:{synthetic:'a'.repeat(64)}})});
}
function fixture({tenant='641454',branchId=branches[tenant],
 networkActive=true,branchActive=true,branchCode=`YC-${tenant}`,
 branchMappings,clients=[],contacts=[]}={}){
 const data={networks:[{recordID:networkId,module:'networks',
   code:'EPILANIYA_MIGRATION_20260925',active:networkActive,revision:1}],
  branches:[{recordID:branchId,module:'branches',network_id:networkId,
   code:branchCode,active:branchActive,revision:1}],
  clients:[...clients],client_contacts:[...contacts],external_ids:branchMappings??[
   {recordID:'10',module:'external_ids',network_id:networkId,
    source_system:'yclients',source_tenant:'catalog',entity_kind:'branches',
    external_id:tenant,target_module:'branches',target_record_id:branchId,
    revision:1}],
  import_runs:[],created:[],locks:[],queries:[],audits:[]};
 let next=500;
 const tx={networkId,
  async lock(key){data.locks.push(key);},
  module(handle){return{table:['networks','branches','clients'].includes(handle)
   ?'compose_record':`epilaniya_${handle}`};},
  async query(sql){data.queries.push(sql);return{rows:[],rowCount:0};},
  async get(handle,id){return data[handle]?.find(item=>item.recordID===String(id))??null;},
  async list(handle,{where={}}={}){return(data[handle]??[]).filter(item=>
   Object.entries(where).every(([key,value])=>String(item[key])===String(value)));},
  async create(handle,fields,{audit=false}={}){
   const saved={recordID:String(next++),module:handle,network_id:networkId,
    revision:1,...fields};
   data[handle].push(saved);data.created.push(saved);
   if(audit)data.audits.push({handle,id:saved.recordID});
   return saved;
  }};
 return{tx,data};
}
const client=(id,name='Иван Иванов',revision=3)=>({recordID:id,module:'clients',
 network_id:networkId,active:true,full_name:name,revision});
const contact=(id,owner,{kind='phone',value='+79000000001'}={})=>({recordID:id,
 module:'client_contacts',network_id:networkId,client_id:owner,kind,
 normalized_value:value,raw_value:value,active:true,is_primary:true,revision:1});

const clientFields=['first_name','middle_name','last_name','phone','email',
 'categories','birth_date','spent_total_rub','paid_total_rub','gender','card',
 'discount','last_visit_local','first_visit_local','tips_total_rub','visit_count',
 'comment','additional_phone','marketing_consent_label','data_processing_consent_label'];
function stagedRow(tenant,number,{first='Иван',last='Иванов',phone=79000000001,
 email=''}={}){
 const fields=Object.fromEntries(clientFields.map(key=>[key,'']));
 Object.assign(fields,{first_name:first,last_name:last,phone,email});
 return{sourceKind:'yclients_client_report',sourceIdKind:'synthetic_file_row',
  sourceKey:yclientsClientSourceKey(tenant,sourceShas[tenant],number),
  sourceFileSha256:sourceShas[tenant],sourceBranchYclientsId:tenant,
  excelRow:number,fields,contentHash:digest(fields)};
}
function pinnedStageFixture(t,rowsByTenant={}){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'yclients-client-proof-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const dir=path.join(root,'.runtime/yclients-client-source-proof-20260926');
 fs.mkdirSync(dir,{recursive:true,mode:0o700});
 const stageShas={},lastRows={};
 for(const tenant of Object.keys(sourceShas)){
  const rows=rowsByTenant[tenant]??[stagedRow(tenant,2,{phone:79000000002})];
  const body=Buffer.from(rows.map(item=>JSON.stringify(item)).join('\n')+'\n');
  const file=path.join(dir,`${tenant}.jsonl`);
  fs.writeFileSync(file,body,{mode:0o600});
  stageShas[tenant]=createHash('sha256').update(body).digest('hex');
  lastRows[tenant]=rows.length+1;
 }
 const options={root,stageShas,lastRows};
 return{root,dir,options,source:loadPinnedClientStages(options)};
}

test('source key matches the Python XLS stage, and strict contact fallback is explicit',()=>{
 assert.equal(yclientsClientSourceKey('641454',sourceShas['641454'],2),
  '5ce477461bd5deb57271b0d7e7102abf824774399a330d357bd1528f10286321');
 assert.throws(()=>yclientsClientSourceKey('641454',sourceShas['641454'],6223),
  {code:'YCLIENTS_CLIENT_SOURCE_INVALID'});
 assert.equal(normalizeYclientsPhone('8 (900) 000-00-01'),'+79000000001');
 assert.equal(normalizeYclientsPhone('8 (999) 999-99-99'),null);
 assert.equal(normalizeYclientsEmail('USER@Example.COM'),'user@example.com');
 assert.equal(normalizeYclientsEmail('invalid@@example.com'),null);
});

test('link preview and apply pin active phone owner, exact full name, revision and branch',async()=>{
 const f=fixture({clients:[client('101')],contacts:[contact('20','101')]});
 const r=request({records:[row({decision:'link',targetId:'101',revision:3})]});
 const preview=await reconcileYclientsClientRows(f.tx,actor,r);
 assert.deepEqual(preview.issues,[]);
 assert.equal(preview.inserted,0);
 assert.equal(f.data.created.length,0);
 assert.deepEqual(f.data.locks.slice(0,4),[
  `import:${networkId}:yclients:641454`,
  `contact:${networkId}:phone:+79000000001`,
  `client:${networkId}:101`,
  `external:${networkId}:yclients:641454:clients:${r.records[0].externalId}`
 ]);
 assert.equal(f.data.queries[0],
  'LOCK TABLE "compose_record", "epilaniya_client_contacts", "epilaniya_external_ids" IN SHARE ROW EXCLUSIVE MODE');
 const applied=await reconcileYclientsClientRows(f.tx,actor,{...r,mode:'apply',
  previewHash:preview.previewHash,confirm:true,backupReference:'backup:test'});
 assert.equal(applied.inserted,1);
 assert.equal(applied.linkedClients,1);
 assert.equal(applied.createdClients,0);
 assert.deepEqual(f.data.created.map(item=>item.module),['import_runs','external_ids']);
 assert.equal(f.data.external_ids.at(-1).target_record_id,'101');
 assert.equal(f.data.audits.length,1);
 const replayPreview=await reconcileYclientsClientRows(f.tx,actor,r);
 assert.equal(replayPreview.skipped,1);
 assert.deepEqual(replayPreview.issues,[]);
});

test('create atomically saves only identity, unique contact and source mapping; retry observes mapping',async()=>{
 const f=fixture();
 const r=request();
 const preview=await reconcileYclientsClientRows(f.tx,actor,r);
 const applied=await reconcileYclientsClientRows(f.tx,actor,{...r,mode:'apply',
  previewHash:preview.previewHash,confirm:true,backupReference:'backup:test'});
 assert.equal(applied.createdClients,1);
 assert.equal(applied.linkedClients,0);
 assert.deepEqual(f.data.created.map(item=>item.module),
  ['import_runs','clients','client_contacts','external_ids']);
 const made=f.data.clients[0];
 assert.deepEqual(Object.keys(made).filter(key=>key==='bonus_balance_minor'||
  key==='personal_discount_bps'||key==='first_source_id'),[]);
 assert.equal(f.data.client_contacts[0].normalized_value,'+79000000001');
 assert.equal(f.data.external_ids.at(-1).target_record_id,made.recordID);
 assert.equal(f.data.external_ids.at(-1).import_run_id,applied.run.recordID);
 assert.equal(f.data.audits.length,2);
 const retry=await reconcileYclientsClientRows(f.tx,actor,r);
 assert.equal(retry.skipped,1);
 assert.deepEqual(retry.issues,[]);
});

test('email is used when source phone is unusable, and exact email owner may be linked',async()=>{
 const f=fixture({clients:[client('101')],contacts:[contact('20','101',
  {kind:'email',value:'person@example.com'})]});
 const r=request({records:[row({phone:null,email:'PERSON@example.com',
  decision:'link',targetId:'101',revision:3})]});
 const preview=await reconcileYclientsClientRows(f.tx,actor,r);
 assert.deepEqual(preview.issues,[]);
 assert.ok(f.data.locks.includes(`contact:${networkId}:email:person@example.com`));
 assert.equal(f.data.locks.some(key=>key.includes(':phone:')),false);
});

test('shared active phone and duplicate new contact fail before any write',async()=>{
 const shared=fixture({clients:[client('101'),client('102','Петров Петр')],
  contacts:[contact('20','101'),contact('21','102')]});
 const link=request({records:[row({decision:'link',targetId:'101',revision:3})]});
 const preview=await reconcileYclientsClientRows(shared.tx,actor,link);
 assert.deepEqual(preview.issues,[{row:0,code:'YCLIENTS_CLIENT_CONTACT_CONFLICT'}]);
 await assert.rejects(reconcileYclientsClientRows(shared.tx,actor,{...link,mode:'apply',
  previewHash:preview.previewHash,confirm:true,backupReference:'backup:test'}),
  {code:'IMPORT_HAS_ISSUES'});
 assert.equal(shared.data.created.length,0);

 const duplicates=fixture();
 const second=row({number:'3'});
 await assert.rejects(reconcileYclientsClientRows(duplicates.tx,actor,
  request({records:[row(),second]})),
 {code:'YCLIENTS_CLIENT_SOURCE_CONTACT_REPEATED'});
 assert.equal(duplicates.data.created.length,0);
});

test('same full name with different unowned phones permits two separate cards',async()=>{
 const f=fixture({clients:[client('101')]});
 const r=request({records:[row(),row({number:'3',phone:'+79000000002'})]});
 const preview=await reconcileYclientsClientRows(f.tx,actor,r);
 assert.deepEqual(preview.issues,[]);
 const result=await reconcileYclientsClientRows(f.tx,actor,{...r,mode:'apply',
  previewHash:preview.previewHash,confirm:true,backupReference:'backup:test'});
 assert.equal(result.createdClients,2);
 assert.equal(f.data.clients.length,3);
 assert.equal(new Set(f.data.external_ids.filter(link=>link.entity_kind==='clients')
  .map(link=>link.target_record_id)).size,2);
});

test('preview is stale after target revision or contact owner changes',async()=>{
 const f=fixture({clients:[client('101')],contacts:[contact('20','101')]});
 const r=request({records:[row({decision:'link',targetId:'101',revision:3})]});
 const preview=await reconcileYclientsClientRows(f.tx,actor,r);
 f.data.clients[0].revision=4;
 await assert.rejects(reconcileYclientsClientRows(f.tx,actor,{...r,mode:'apply',
  previewHash:preview.previewHash,confirm:true,backupReference:'backup:test'}),
  {code:'IMPORT_PREVIEW_CHANGED'});
 assert.equal(f.data.created.length,0);
 f.data.clients[0].revision=3;
 f.data.client_contacts[0].client_id='102';
 await assert.rejects(reconcileYclientsClientRows(f.tx,actor,{...r,mode:'apply',
  previewHash:preview.previewHash,confirm:true,backupReference:'backup:test'}),
  {code:'IMPORT_PREVIEW_CHANGED'});
});

test('branch mapping and contact revisions are included in preview hash',async()=>{
 const f=fixture({clients:[client('101')],contacts:[contact('20','101')]});
 const r=request({records:[row({decision:'link',targetId:'101',revision:3})]});
 const preview=await reconcileYclientsClientRows(f.tx,actor,r);
 f.data.external_ids[0].revision++;
 await assert.rejects(reconcileYclientsClientRows(f.tx,actor,{...r,mode:'apply',
  previewHash:preview.previewHash,confirm:true,backupReference:'backup:test'}),
  {code:'IMPORT_PREVIEW_CHANGED'});
 f.data.external_ids[0].revision--;
 f.data.client_contacts[0].revision++;
 await assert.rejects(reconcileYclientsClientRows(f.tx,actor,{...r,mode:'apply',
  previewHash:preview.previewHash,confirm:true,backupReference:'backup:test'}),
  {code:'IMPORT_PREVIEW_CHANGED'});
 assert.equal(f.data.created.length,0);
});

test('tenant, source proof, branch map and role failures are closed',async()=>{
 const wrongTenant=fixture();
 await assert.rejects(reconcileYclientsClientRows(wrongTenant.tx,actor,
  {...request(),sourceTenant:'999999'}),
  {code:'YCLIENTS_CLIENT_REQUEST_INVALID'});
 assert.deepEqual(wrongTenant.data.locks,[]);
 const wrongSource=fixture();
 const bad=row();bad.externalId='f'.repeat(64);
 await assert.rejects(reconcileYclientsClientRows(wrongSource.tx,actor,
  request({records:[bad]})),{code:'YCLIENTS_CLIENT_SOURCE_INVALID'});
 const unattached=fixture();
 const input=request();input.checksums={9001:packetSha,9002:packetSha};
 await assert.rejects(reconcileYclientsClientRows(unattached.tx,actor,input),
  {code:'YCLIENTS_CLIENT_SOURCE_INVALID'});
 const missingMap=fixture({branchMappings:[]});
 await assert.rejects(reconcileYclientsClientRows(missingMap.tx,actor,request()),
  {code:'YCLIENTS_CLIENT_BRANCH_DRIFT'});
 const wrongBranch=fixture();
 await assert.rejects(reconcileYclientsClientRows(wrongBranch.tx,actor,
  request({records:[row({branchId:'9999'})]})),
  {code:'YCLIENTS_CLIENT_BRANCH_DRIFT'});
 const noRole=fixture();
 await assert.rejects(reconcileYclientsClientRows(noRole.tx,
  {...actor,superuser:false},request()),{code:'ROLE_FORBIDDEN'});
 assert.deepEqual(noRole.data.locks,[]);
 const wrongVersion=fixture();
 await assert.rejects(reconcileYclientsClientRows(wrongVersion.tx,actor,
  {...request(),mappingVersion:'old-version'}),
  {code:'YCLIENTS_CLIENT_REQUEST_INVALID'});
 const oldTenant=fixture();
 await assert.rejects(reconcileYclientsClientRows(oldTenant.tx,actor,
  {...request(),sourceTenant:'710247'}),
  {code:'YCLIENTS_CLIENT_REQUEST_INVALID'});
});

test('each confirmed branch is pinned and mixed branch packets fail closed',async()=>{
 for(const tenant of ['641454','705004','1039752']){
  const f=fixture({tenant});
  const result=await reconcileYclientsClientRows(f.tx,actor,
   request({tenant,records:[row({tenant})]}));
  assert.deepEqual(result.issues,[]);
 }
 const f=fixture();
 await assert.rejects(reconcileYclientsClientRows(f.tx,actor,
  request({records:[row(),row({number:'3',branchId:'1002',
   name:'Петров Петр',phone:'+79000000002'})]})),
  {code:'YCLIENTS_CLIENT_BRANCH_INVALID'});
});

test('pinned private stage verifies every tenant, row, content hash and file bytes',async t=>{
 const proof=pinnedStageFixture(t,{
  '641454':[stagedRow('641454',2),stagedRow('641454',3,{phone:79000000003})],
 });
 assert.equal(proof.source.byKey.size,4);
 assert.equal(proof.source.contactCounts.get('phone:+79000000001'),1);
 assert.throws(()=>loadPinnedClientStages({...proof.options,
  lastRows:{...proof.options.lastRows,'641454':4}}),
 {code:'YCLIENTS_CLIENT_STAGE_INVALID'});
 const file=path.join(proof.dir,'705004.jsonl');
 fs.chmodSync(file,0o644);
 assert.throws(()=>loadPinnedClientStages(proof.options),
  {code:'YCLIENTS_CLIENT_STAGE_INVALID'});
 fs.chmodSync(file,0o600);
 fs.appendFileSync(file,' ');
 assert.throws(()=>loadPinnedClientStages(proof.options),
  {code:'YCLIENTS_CLIENT_STAGE_INVALID'});
 fs.unlinkSync(file);
 assert.throws(()=>loadPinnedClientStages(proof.options),
  {code:'YCLIENTS_CLIENT_STAGE_INVALID'});
 const f=fixture();
 await assert.rejects(productionReconcile(f.tx,actor,request(),
  {loadTrustedSource:()=>loadPinnedClientStages(proof.options)}),
 {code:'YCLIENTS_CLIENT_STAGE_INVALID'});
 assert.deepEqual(f.data.locks,[]);
 assert.deepEqual(f.data.created,[]);
});

test('packet name, contact and content hash must match pinned source before preview',async t=>{
 const original=stagedRow('641454',2);
 const proof=pinnedStageFixture(t,{'641454':[original]});
 const base=row({phone:'79000000001',contentHash:original.contentHash});
 for(const changed of [
  {...base,data:{...base.data,full_name:'Петров Петр'}},
  {...base,data:{...base.data,phone:'79000000004'}},
  {...base,data:{...base.data,content_hash:'d'.repeat(64)}},
 ]){
  const f=fixture();
  await assert.rejects(productionReconcile(f.tx,actor,request({records:[changed]}),
   {loadTrustedSource:()=>proof.source}),{code:'YCLIENTS_CLIENT_SOURCE_MISMATCH'});
  assert.deepEqual(f.data.locks,[]);
  assert.deepEqual(f.data.created,[]);
 }
});

test('pinned source email fallback requires the exact raw email',async t=>{
 const original=stagedRow('641454',2,{phone:'00000000000',
  email:'PERSON@example.com'});
 const proof=pinnedStageFixture(t,{'641454':[original]});
 const record=row({phone:null,email:'PERSON@example.com',
  contentHash:original.contentHash,decision:'link',targetId:'101',revision:3});
 const f=fixture({clients:[client('101')],contacts:[contact('20','101',
  {kind:'email',value:'person@example.com'})]});
 const preview=await productionReconcile(f.tx,actor,request({records:[record]}),
  {loadTrustedSource:()=>proof.source});
 assert.deepEqual(preview.issues,[]);
 const changed={...record,data:{...record.data,email:'person@example.com'}};
 await assert.rejects(productionReconcile(f.tx,actor,request({records:[changed]}),
  {loadTrustedSource:()=>proof.source}),
 {code:'YCLIENTS_CLIENT_SOURCE_MISMATCH'});
});

test('single genuine duplicate source contact in another packet cannot create',async t=>{
 const original=stagedRow('641454',2);
 const proof=pinnedStageFixture(t,{
  '641454':[original],
  '1039752':[stagedRow('1039752',2,{first:'Петр',last:'Петров'})],
 });
 const record=row({phone:'79000000001',contentHash:original.contentHash});
 const f=fixture();
 await assert.rejects(productionReconcile(f.tx,actor,request({records:[record]}),
  {loadTrustedSource:()=>proof.source}),
 {code:'YCLIENTS_CLIENT_SOURCE_CONTACT_REPEATED'});
 assert.deepEqual(f.data.locks,[]);
 assert.deepEqual(f.data.created,[]);
 const linked=fixture({clients:[client('101')],contacts:[contact('20','101')]});
 const link=row({phone:'79000000001',contentHash:original.contentHash,
  decision:'link',targetId:'101',revision:3});
 const preview=await productionReconcile(linked.tx,actor,request({records:[link]}),
  {loadTrustedSource:()=>proof.source});
 assert.deepEqual(preview.issues,[]);
});
