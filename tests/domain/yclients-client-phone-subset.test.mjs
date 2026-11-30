import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {digest} from '../../modules/domain/store.mjs';
import {loadPinnedPhoneSubsetProof,reconcileYclientsClientRows,
 yclientsClientSourceKey} from '../../modules/domain/imports/yclients-client-reconcile.mjs';

const networkId='515236727552475137';
const tenant='641454';
const branchId='1001';
const xlsShas={
 '1039752':'6ec8c245abbc39511db0596a38ea6b48f743e2d9ce87bf26d491b6463152b335',
 '641454':'97823114a3b476281bcfaab5347f9d99ab676ad95c305f5cdf54cbc2f06f9b5e',
 '705004':'d997049e3b80b1690977d61cce9f673ea9b3459b07e933069cf70dc696efca0a',
 '710247':'d'.repeat(64),
};
const stageShas={
 '1039752':'d2ef510f2ded368074a3dd16de8496127c97de0df12e5c903de16c430bbefd73',
 '641454':'0d705c3693975728b60c08cf490db2674ca48e1d86f2087114164c30f7c3d791',
 '705004':'0038d0dfbdc4c18d55cd077c09af3f0f1d436f53ca72f7d40418693cc9e0aa30',
};
const fields=['first_name','middle_name','last_name','phone','email',
 'categories','birth_date','spent_total_rub','paid_total_rub','gender','card',
 'discount','last_visit_local','first_visit_local','tips_total_rub','visit_count',
 'comment','additional_phone','marketing_consent_label',
 'data_processing_consent_label'];
const actor={id:'700',networkId,superuser:true,branches:[]};
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const normalized=number=>`+7${number}`;
const display=number=>`+7 ${number.slice(0,3)} ${number.slice(3,6)}-${number.slice(6,8)}-${number.slice(8)}`;

function sourceItem({rowNumber=2,name='Иванов Иван Иванович',
 number='9001234567',secondaryEmail=''}={}){
 const [last,first,middle='']=name.split(' ');
 const raw=display(number);
 const fieldValues=Object.fromEntries(fields.map(key=>[key,'']));
 Object.assign(fieldValues,{last_name:last,first_name:first,
  middle_name:middle,phone:raw,email:secondaryEmail});
 const sourceKey=yclientsClientSourceKey(tenant,xlsShas[tenant],rowNumber);
 const contacts=[{kind:'phone',value:normalized(number),raw,primary:true}];
 if(secondaryEmail)contacts.push({kind:'email',value:secondaryEmail,
  raw:secondaryEmail,primary:false});
 return{rowNumber,name,number,raw,sourceKey,contentHash:digest(fieldValues),
  contacts,fieldValues};
}

function sourceOracle(items){
 const byKey=new Map(),allContactOwners=new Map();
 for(const item of items){
  byKey.set(item.sourceKey,{tenant,rowNumber:item.rowNumber,
   contentHash:item.contentHash,fullName:item.name,
   contact:item.contacts[0],contacts:item.contacts,invalidExtra:false});
  for(const contact of item.contacts){
   const key=`${contact.kind}:${contact.value}`;
   const owners=allContactOwners.get(key)??new Set();
   owners.add(item.sourceKey);allContactOwners.set(key,owners);
  }
 }
 return{byKey,allContactOwners,contactCounts:new Map(),stageShas};
}

function packet(item,{targetId='101',revision=3}={}){
 return{module:'yclients_client_links',externalId:item.sourceKey,
  data:{branch_id:branchId,source_file_sha256:xlsShas[tenant],
   source_row_start:String(item.rowNumber),content_hash:item.contentHash,
   full_name:item.name,phone:item.raw,decision:'link',target_client_id:targetId,
   expected_revision:revision}};
}

function request(records,mode='preview'){
 return{networkId,mode,sourceSystem:'yclients',sourceTenant:tenant,
  sourceFileIds:['9001','9002'],checksums:{9001:xlsShas[tenant],
   9002:'b'.repeat(64)},
  mappingVersion:`yclients-clients-${tenant}-20260927-phone-subset-v3`,records};
}

function privateFile(file,body){
 fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
 fs.writeFileSync(file,body,{mode:0o600});
}

function proofFixture(t,items,{fourthPhone='9009876543',
 fourthUiPhone=fourthPhone,extraUiPhone=null,uiName=null,
 extraSelectedUiNumber=null,targetName=null}={}){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'yclients-phone-subset-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const dir=path.join(root,'.runtime/yclients-client-phone-subset-20260927');
 fs.mkdirSync(dir,{recursive:true,mode:0o700});
 const fourthFields=Object.fromEntries(fields.map(key=>[key,'']));
 Object.assign(fourthFields,{last_name:'Сидорова',first_name:'Ольга',
  phone:display(fourthPhone)});
 const fourthRow={sourceKind:'yclients_client_report',
  sourceIdKind:'synthetic_file_row',
  sourceKey:digest(['yclients-xls-v1','client','710247',xlsShas['710247'],2]),
  sourceFileSha256:xlsShas['710247'],sourceBranchYclientsId:'710247',
  excelRow:2,fields:fourthFields,contentHash:digest(fourthFields)};
 const fourthBytes=Buffer.from(`${JSON.stringify(fourthRow)}\n`);
 privateFile(path.join(dir,'stages/710247.jsonl'),fourthBytes);
 const sourceManifest={};
 const tenantPhones={
  '1039752':['9007654321'],'641454':items.map(item=>item.number),
  '705004':['9008765432'],'710247':[fourthUiPhone],
 };
 for(const sourceTenant of Object.keys(xlsShas)){
  const rows=tenantPhones[sourceTenant].map((number,index)=>{
   const name=sourceTenant===tenant
    ?(uiName??items[index].name.split(' ')[0]):'Тестовый Клиент';
   return{source_id:String(index+101),name,
    row_text:`${name}\n\t\n\t${display(number)}\t${sourceTenant===tenant&&
     extraSelectedUiNumber?`${display(extraSelectedUiNumber)}\t`:''}`};
  });
  if(extraUiPhone&&sourceTenant==='1039752')rows.push({source_id:'999',
   name:'Другой Клиент',row_text:`Другой Клиент\n\t\n\t${display(extraUiPhone)}\t`});
  const uiBytes=Buffer.from(JSON.stringify({source:'synthetic',
   captured_at:'2026-09-24',branch_yclients_id:Number(sourceTenant),
   count:rows.length,records:rows}));
  privateFile(path.join(dir,`ui/${sourceTenant}.json`),uiBytes);
  sourceManifest[sourceTenant]={xlsSha256:xlsShas[sourceTenant],
   stageSha256:sourceTenant==='710247'?sha(fourthBytes):stageShas[sourceTenant],
   uiSnapshotSha256:sha(uiBytes)};
 }
 const matches=items.map((item,index)=>({sourceTenant:tenant,
  sourceKey:item.sourceKey,sourceFileSha256:xlsShas[tenant],
  excelRow:item.rowNumber,contentHash:item.contentHash,
  sourceFullName:item.name,normalizedPhone:normalized(item.number),
  sourceUiId:String(index+101),targetClientId:String(index+101),
  expectedRevision:3,targetFullName:targetName??(item.name.split(' ').length===2
   ?`${item.name} Петрович`:'Иванов Иван')}));
 const proof={format:'epilaniya.yclients-client-phone-subset-proof.v3',
  networkId,sourceManifest,matches};
 const proofBytes=Buffer.from(`${JSON.stringify(proof)}\n`);
 privateFile(path.join(dir,'proof.json'),proofBytes);
 const load=()=>loadPinnedPhoneSubsetProof({root,expectedSha:sha(proofBytes),
  sourceFiles:xlsShas,
  stageShas:{...stageShas,'710247':sha(fourthBytes)},fourthLastRow:2});
 return{root,dir,proof,load};
}

function fixture({clients=[],contacts=[]}={}){
 const data={networks:[{recordID:networkId,module:'networks',
  code:'EPILANIYA_MIGRATION_20260925',active:true,revision:1}],
  branches:[{recordID:branchId,module:'branches',network_id:networkId,
   code:`YC-${tenant}`,active:true,revision:1}],
  clients:[...clients],client_contacts:[...contacts],external_ids:[{
   recordID:'10',module:'external_ids',network_id:networkId,
   source_system:'yclients',source_tenant:'catalog',entity_kind:'branches',
   external_id:tenant,target_module:'branches',target_record_id:branchId,
   revision:1}],import_runs:[],created:[],locks:[],audits:[]};
 let next=500;
 const tx={networkId,
  async lock(key){data.locks.push(key);},
  module(handle){return{table:['networks','branches','clients'].includes(handle)
   ?'compose_record':`epilaniya_${handle}`};},
  async query(){return{rows:[],rowCount:0};},
  async get(handle,id){return data[handle]?.find(row=>row.recordID===String(id))??null;},
  async list(handle,{where={}}={}){return(data[handle]??[]).filter(row=>
   Object.entries(where).every(([key,value])=>String(row[key])===String(value)));},
  async create(handle,value,{audit=false}={}){
   const row={recordID:String(next++),module:handle,network_id:networkId,
    revision:1,...value};data[handle].push(row);data.created.push(row);
   if(audit)data.audits.push({handle,id:row.recordID});return row;
  }};
 return{tx,data};
}
const client=(id,name)=>({recordID:id,module:'clients',network_id:networkId,
 active:true,full_name:name,revision:3});
const contact=(id,clientId,number,{kind='phone'}={})=>({recordID:id,
 module:'client_contacts',network_id:networkId,client_id:clientId,kind,
 normalized_value:kind==='phone'?normalized(number):number,
 raw_value:number,active:true,is_primary:true,revision:1});
const execute=(f,source,phoneProof,input)=>reconcileYclientsClientRows(
 f.tx,actor,input,{loadTrustedSource:()=>source,
  loadTrustedPhoneProof:()=>phoneProof});

test('private proof pin rejects changed bytes, permissions and ambiguous UI phones',t=>{
 assert.throws(()=>loadPinnedPhoneSubsetProof({expectedSha:null}),
  {code:'YCLIENTS_CLIENT_PHONE_PROOF_NOT_PINNED'});
 const item=sourceItem();
 const p=proofFixture(t,[item]);
 assert.equal(p.load().bySource.size,1);
 const proofFile=path.join(p.dir,'proof.json');
 fs.appendFileSync(proofFile,' ');
 assert.throws(p.load,{code:'YCLIENTS_CLIENT_PHONE_PROOF_INVALID'});
 fs.truncateSync(proofFile,fs.statSync(proofFile).size-1);
 fs.chmodSync(proofFile,0o644);
 assert.throws(p.load,{code:'YCLIENTS_CLIENT_PHONE_PROOF_INVALID'});
 fs.chmodSync(proofFile,0o600);
 const uiFile=path.join(p.dir,'ui/641454.json');
 fs.appendFileSync(uiFile,' ');
 assert.throws(p.load,{code:'YCLIENTS_CLIENT_PHONE_PROOF_INVALID'});
 const repeated=proofFixture(t,[item],{extraUiPhone:item.number});
 assert.throws(repeated.load,{code:'YCLIENTS_CLIENT_PHONE_PROOF_INVALID'});
 const ambiguous=proofFixture(t,[item],{extraSelectedUiNumber:'9001112233'});
 assert.throws(ambiguous.load,{code:'YCLIENTS_CLIENT_PHONE_PROOF_INVALID'});
 const fourth=path.join(p.dir,'stages/710247.jsonl');
 fs.appendFileSync(fourth,' ');
 assert.throws(p.load,{code:'YCLIENTS_CLIENT_PHONE_PROOF_INVALID'});
});

test('UI display name accepts a source token or initial, never a contradictory token',t=>{
 const item=sourceItem();
 assert.equal(proofFixture(t,[item],{uiName:'Иванов'}).load().bySource.size,1);
 assert.equal(proofFixture(t,[item],{uiName:'И. И.'}).load().bySource.size,1);
 assert.throws(proofFixture(t,[item],{uiName:'Сидоров'}).load,
  {code:'YCLIENTS_CLIENT_PHONE_PROOF_INVALID'});
 assert.throws(proofFixture(t,[item],{uiName:'Иванов Сидоров'}).load,
  {code:'YCLIENTS_CLIENT_PHONE_PROOF_INVALID'});
});

test('v3 proof and packet reject repeated name tokens in either 2-to-3 direction',async t=>{
 const repeatedSource=sourceItem({name:'Иванов Иван Иван'});
 assert.throws(proofFixture(t,[repeatedSource]).load,
  {code:'YCLIENTS_CLIENT_PHONE_PROOF_INVALID'});
 const shortSource=sourceItem({name:'Петров Петр'});
 assert.throws(proofFixture(t,[shortSource],{
  targetName:'Петров Петр Петр'}).load,
 {code:'YCLIENTS_CLIENT_PHONE_PROOF_INVALID'});
 const good=sourceItem();
 const trusted=proofFixture(t,[good]).load();
 const f=fixture({clients:[client('101','Иванов Иван')],
  contacts:[contact('20','101',good.number)]});
 await assert.rejects(execute(f,sourceOracle([repeatedSource]),trusted,
  request([packet(repeatedSource)])),
 {code:'YCLIENTS_CLIENT_NAME_REVIEW_REQUIRED'});
 assert.deepEqual(f.data.locks,[]);
 assert.deepEqual(f.data.created,[]);
});

test('v3 links exact 3-to-2 name subset and replays only the same mapping',async t=>{
 const item=sourceItem({secondaryEmail:'ivan@example.com'});
 const p=proofFixture(t,[item]),phoneProof=p.load(),source=sourceOracle([item]);
 const f=fixture({clients:[client('101','Иванов Иван')],
  contacts:[contact('20','101',item.number)]});
 const input=request([packet(item)]);
 const preview=await execute(f,source,phoneProof,input);
 assert.deepEqual(preview.issues,[]);
 assert.equal(f.data.created.length,0);
 assert.ok(f.data.locks.includes(`contact:${networkId}:email:ivan@example.com`));
 const applied=await execute(f,source,phoneProof,{...input,mode:'apply',
  previewHash:preview.previewHash,confirm:true,backupReference:'backup:synthetic'});
 assert.equal(applied.inserted,1);
 assert.equal(applied.linkedClients,1);
 assert.deepEqual(f.data.created.map(row=>row.module),['import_runs','external_ids']);
 assert.equal(f.data.external_ids.at(-1).target_record_id,'101');
 const replay=await execute(f,source,phoneProof,input);
 assert.deepEqual(replay.issues,[]);
 assert.equal(replay.skipped,1);
 const replayApply=await execute(f,source,phoneProof,{...input,mode:'apply',
  previewHash:replay.previewHash,confirm:true,backupReference:'backup:synthetic'});
 assert.equal(replayApply.inserted,0);
 assert.equal(f.data.external_ids.filter(row=>row.entity_kind==='clients').length,1);
});

test('v3 permits exact 2-to-3 subset but not same-length or unrelated names',async t=>{
 const item=sourceItem({name:'Петров Петр'});
 const p=proofFixture(t,[item]),phoneProof=p.load(),source=sourceOracle([item]);
 const input=request([packet(item)]);
 const good=fixture({clients:[client('101','Петров Петр Петрович')],
  contacts:[contact('20','101',item.number)]});
 assert.deepEqual((await execute(good,source,phoneProof,input)).issues,[]);
 for(const name of ['Петров Петр','Петров Иван Иванович',
  'Петров Петр Петрович Старший']){
  const bad=fixture({clients:[client('101',name)],
   contacts:[contact('20','101',item.number)]});
  assert.deepEqual((await execute(bad,source,phoneProof,input)).issues,
   [{row:0,code:'YCLIENTS_CLIENT_NAME_CONFLICT'}]);
  assert.equal(bad.data.created.length,0);
 }
});

test('v3 fails closed on revision drift, other phone owner, secondary owner and create',async t=>{
 const item=sourceItem({secondaryEmail:'ivan@example.com'});
 const p=proofFixture(t,[item]),phoneProof=p.load(),source=sourceOracle([item]);
 const f=fixture({clients:[client('101','Иванов Иван')],
  contacts:[contact('20','101',item.number)]});
 const input=request([packet(item)]);
 const preview=await execute(f,source,phoneProof,input);
 f.data.clients[0].revision=4;
 await assert.rejects(execute(f,source,phoneProof,{...input,mode:'apply',
  previewHash:preview.previewHash,confirm:true,backupReference:'backup:synthetic'}),
 {code:'IMPORT_PREVIEW_CHANGED'});
 f.data.clients[0].revision=3;
 f.data.clients.push(client('102','Другой Клиент'));
 f.data.client_contacts.push(contact('21','102',item.number));
 assert.deepEqual((await execute(f,source,phoneProof,input)).issues,
  [{row:0,code:'YCLIENTS_CLIENT_CONTACT_CONFLICT'}]);
 f.data.client_contacts.pop();
 f.data.client_contacts.push(contact('22','102','ivan@example.com',{kind:'email'}));
 assert.deepEqual((await execute(f,source,phoneProof,input)).issues,
  [{row:0,code:'YCLIENTS_CLIENT_SECONDARY_CONTACT_CONFLICT'}]);
 assert.equal(f.data.created.length,0);
 const create=packet(item);delete create.data.target_client_id;
 delete create.data.expected_revision;create.data.decision='create';
 await assert.rejects(execute(f,source,phoneProof,request([create])),
  {code:'YCLIENTS_CLIENT_PHONE_COHORT_MISMATCH'});
});

test('v3 rejects fourth-XLS secondary phone collision before any lock',async t=>{
 const item=sourceItem();
 const p=proofFixture(t,[item],{fourthPhone:item.number,
  fourthUiPhone:'9009876543'});
 const phoneProof=p.load(),source=sourceOracle([item]);
 const f=fixture({clients:[client('101','Иванов Иван')],
  contacts:[contact('20','101',item.number)]});
 await assert.rejects(execute(f,source,phoneProof,request([packet(item)])),
  {code:'YCLIENTS_CLIENT_SOURCE_CONTACT_REPEATED'});
 assert.deepEqual(f.data.locks,[]);
 assert.deepEqual(f.data.created,[]);
});
