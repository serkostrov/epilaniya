import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {digest} from '../../modules/domain/store.mjs';
import {loadPinnedClientStages,reconcileYclientsClientRows,
 yclientsClientSourceKey} from '../../modules/domain/imports/yclients-client-reconcile.mjs';

const networkId='515236727552475137';
const tenant='641454';
const branchId='1001';
const sourceShas={
 '1039752':'6ec8c245abbc39511db0596a38ea6b48f743e2d9ce87bf26d491b6463152b335',
 '641454':'97823114a3b476281bcfaab5347f9d99ab676ad95c305f5cdf54cbc2f06f9b5e',
 '705004':'d997049e3b80b1690977d61cce9f673ea9b3459b07e933069cf70dc696efca0a',
};
const fields=['first_name','middle_name','last_name','phone','email',
 'categories','birth_date','spent_total_rub','paid_total_rub','gender','card',
 'discount','last_visit_local','first_visit_local','tips_total_rub','visit_count',
 'comment','additional_phone','marketing_consent_label','data_processing_consent_label'];
const actor={id:'700',networkId,superuser:true,branches:[]};

function sourceRow(sourceTenant,number,{first='Анна',last='',phone='89001234567',
 email='',additionalPhone=''}={}){
 const data=Object.fromEntries(fields.map(key=>[key,'']));
 Object.assign(data,{first_name:first,last_name:last,phone,email,
  additional_phone:additionalPhone});
 return{sourceKind:'yclients_client_report',sourceIdKind:'synthetic_file_row',
  sourceKey:yclientsClientSourceKey(sourceTenant,sourceShas[sourceTenant],number),
  sourceFileSha256:sourceShas[sourceTenant],sourceBranchYclientsId:sourceTenant,
  excelRow:number,fields:data,contentHash:digest(data)};
}

function sourceFixture(t,{current=sourceRow(tenant,2),other=[]}={}){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'yclients-short-name-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const dir=path.join(root,'.runtime/yclients-client-source-proof-20260926');
 fs.mkdirSync(dir,{recursive:true,mode:0o700});
 const rowsByTenant={
  '1039752':[sourceRow('1039752',2,{first:'Петр',last:'Петров',phone:'89007654321'})],
  '641454':[current],
  '705004':[sourceRow('705004',2,{first:'Елена',last:'Еленова',phone:'89001112233'})],
 };
 for(const row of other)rowsByTenant[row.sourceBranchYclientsId].push(row);
 const stageShas={},lastRows={};
 for(const [sourceTenant,rows] of Object.entries(rowsByTenant)){
  rows.sort((a,b)=>a.excelRow-b.excelRow);
  const bytes=Buffer.from(rows.map(row=>JSON.stringify(row)).join('\n')+'\n');
  fs.writeFileSync(path.join(dir,`${sourceTenant}.jsonl`),bytes,{mode:0o600});
  stageShas[sourceTenant]=createHash('sha256').update(bytes).digest('hex');
  lastRows[sourceTenant]=rows.length+1;
 }
 const source=loadPinnedClientStages({root,stageShas,lastRows});
 return{current,source};
}

function request(current,{mode='preview',decision='create',name='Анна',
 phone=String(current.fields.phone),mappingVersion=`yclients-clients-${tenant}-20260926-short-name-v2`}={}){
 return{networkId,mode,sourceSystem:'yclients',sourceTenant:tenant,
  sourceFileIds:['9001','9002'],checksums:{9001:sourceShas[tenant],
   9002:'b'.repeat(64)},mappingVersion,
  records:[{module:'yclients_client_links',externalId:current.sourceKey,
   data:{branch_id:branchId,source_file_sha256:sourceShas[tenant],
    source_row_start:String(current.excelRow),content_hash:current.contentHash,
    full_name:name,phone,decision}}]};
}

function fixture({contacts=[]}={}){
 const data={networks:[{recordID:networkId,code:'EPILANIYA_MIGRATION_20260925',
  active:true,revision:1}],branches:[{recordID:branchId,network_id:networkId,
  code:`YC-${tenant}`,active:true,revision:1}],clients:[],
  client_contacts:[...contacts],external_ids:[{recordID:'10',network_id:networkId,
   source_system:'yclients',source_tenant:'catalog',entity_kind:'branches',
   external_id:tenant,target_module:'branches',target_record_id:branchId,revision:1}],
  import_runs:[],created:[],locks:[]};
 let next=500;
 const tx={networkId,
  async lock(key){data.locks.push(key);},
  module(handle){return{table:['networks','branches','clients'].includes(handle)
   ?'compose_record':`epilaniya_${handle}`};},
  async query(){return{rows:[],rowCount:0};},
  async get(handle,id){return data[handle]?.find(row=>row.recordID===String(id))??null;},
  async list(handle,{where={}}={}){return(data[handle]??[]).filter(row=>
   Object.entries(where).every(([key,value])=>String(row[key])===String(value)));},
  async create(handle,value){
   const row={recordID:String(next++),network_id:networkId,revision:1,...value};
   data[handle].push(row);data.created.push({handle,row});return row;
  }};
 return{data,tx};
}

const execute=(f,source,input)=>reconcileYclientsClientRows(f.tx,actor,input,
 {loadTrustedSource:()=>source});

test('short-name create uses pinned source and saves every valid contact atomically',async t=>{
 const {current,source}=sourceFixture(t,{current:sourceRow(tenant,2,{
  email:'ANNA@example.com',additionalPhone:'8 (900) 123-45-68'})});
 const f=fixture(),input=request(current);
 const preview=await execute(f,source,input);
 assert.deepEqual(preview.issues,[]);
 assert.deepEqual(f.data.created,[]);
 assert.ok(f.data.locks.includes(`contact:${networkId}:phone:+79001234567`));
 assert.ok(f.data.locks.includes(`contact:${networkId}:email:anna@example.com`));
 assert.ok(f.data.locks.includes(`contact:${networkId}:phone:+79001234568`));
 const result=await execute(f,source,{...input,mode:'apply',previewHash:preview.previewHash,
  confirm:true,backupReference:'backup:synthetic'});
 assert.equal(result.createdClients,1);
 assert.equal(result.linkedClients,0);
 assert.deepEqual(f.data.created.map(item=>item.handle),
  ['import_runs','clients','client_contacts','client_contacts','client_contacts','external_ids']);
 assert.equal(f.data.clients[0].full_name,'Анна');
 assert.deepEqual(f.data.client_contacts.map(item=>[
  item.kind,item.raw_value,item.normalized_value,item.is_primary]),[
  ['phone','89001234567','+79001234567',true],
  ['email','ANNA@example.com','anna@example.com',false],
  ['phone','8 (900) 123-45-68','+79001234568',false],
 ]);
 assert.equal(f.data.external_ids.at(-1).target_record_id,f.data.clients[0].recordID);
 const repeat=await execute(f,source,input);
 assert.deepEqual(repeat.issues,[{row:0,code:'YCLIENTS_CLIENT_MAPPING_CONFLICT'}]);
 assert.equal(repeat.skipped,0);
});

test('short-name mode fails before writes on source, name, decision or extra-contact uncertainty',async t=>{
 const {current,source}=sourceFixture(t);
 const link=request(current,{decision:'link'});
 link.records[0].data.target_client_id='101';
 link.records[0].data.expected_revision=1;
 const fLink=fixture();
 await assert.rejects(execute(fLink,source,link),
  {code:'YCLIENTS_CLIENT_SHORT_NAME_CREATE_ONLY'});
 assert.deepEqual(fLink.data.created,[]);
 const oldVersion=fixture();
 await assert.rejects(execute(oldVersion,source,request(current,{
  mappingVersion:`yclients-clients-${tenant}-20260926-v1`})),
 {code:'YCLIENTS_CLIENT_NAME_REVIEW_REQUIRED'});
 for(const changed of [
  request(current,{name:'Анна Иванова'}),
  request(current,{name:'Петр'}),
  request(current,{phone:'89001234568'}),
 ]){
  const f=fixture();
  await assert.rejects(execute(f,source,changed));
  assert.deepEqual(f.data.created,[]);
 }
 const invalid=sourceFixture(t,{current:sourceRow(tenant,2,{
  additionalPhone:'не номер'})});
 const f=fixture();
 await assert.rejects(execute(f,invalid.source,request(invalid.current)),
  {code:'YCLIENTS_CLIENT_SECONDARY_CONTACT_REVIEW_REQUIRED'});
 assert.deepEqual(f.data.locks,[]);
});

test('global source uniqueness includes a phone in another row’s secondary field',async t=>{
 const {current,source}=sourceFixture(t,{other:[sourceRow('1039752',3,{
  first:'Петр',last:'Петров',phone:'89005556677',
  additionalPhone:'89001234567'})]});
 const f=fixture();
 await assert.rejects(execute(f,source,request(current)),
  {code:'YCLIENTS_CLIENT_SOURCE_CONTACT_REPEATED'});
 assert.deepEqual(f.data.locks,[]);
 assert.deepEqual(f.data.created,[]);
});

test('secondary email shared with another source row cannot be silently dropped',async t=>{
 const {current,source}=sourceFixture(t,{current:sourceRow(tenant,2,{
  email:'anna@example.com'}),other:[sourceRow('1039752',3,{
  first:'Петр',last:'Петров',phone:'89005556677',email:'ANNA@example.com'})]});
 const f=fixture();
 await assert.rejects(execute(f,source,request(current)),
  {code:'YCLIENTS_CLIENT_SOURCE_CONTACT_REPEATED'});
 assert.deepEqual(f.data.locks,[]);
 assert.deepEqual(f.data.created,[]);
});

test('secondary email never selects or merges an owner and changes invalidate preview',async t=>{
 const {current,source}=sourceFixture(t,{current:sourceRow(tenant,2,{
  email:'anna@example.com'})});
 const f=fixture(),input=request(current);
 const preview=await execute(f,source,input);
 assert.deepEqual(preview.issues,[]);
 await assert.rejects(execute(f,source,{...input,mode:'apply',
  previewHash:preview.previewHash,confirm:true}),
 {code:'IMPORT_APPROVAL_REQUIRED'});
 assert.deepEqual(f.data.created,[]);
 f.data.client_contacts.push({recordID:'51',network_id:networkId,client_id:'101',
  kind:'email',normalized_value:'anna@example.com',active:true,revision:1});
 f.data.clients.push({recordID:'101',network_id:networkId,active:true,
  full_name:'Другой Клиент',revision:1});
 const changed=await execute(f,source,input);
 assert.deepEqual(changed.issues,[{row:0,code:'YCLIENTS_CLIENT_CONTACT_CONFLICT'}]);
 await assert.rejects(execute(f,source,{...input,mode:'apply',
  previewHash:preview.previewHash,confirm:true,backupReference:'backup:synthetic'}),
  {code:'IMPORT_PREVIEW_CHANGED'});
 assert.deepEqual(f.data.created,[]);
});
