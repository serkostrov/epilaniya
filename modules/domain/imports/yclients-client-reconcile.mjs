import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {requireThat} from '../errors.mjs';
import {requireBranch,requireRecord} from '../access/auth.mjs';
import {clientSave} from '../crm/clients.mjs';
import {ROOT} from '../config.mjs';
import {digest,identifier} from '../store.mjs';

const SOURCE_FILES=Object.freeze({
 '1039752':'6ec8c245abbc39511db0596a38ea6b48f743e2d9ce87bf26d491b6463152b335',
 '641454':'97823114a3b476281bcfaab5347f9d99ab676ad95c305f5cdf54cbc2f06f9b5e',
 '705004':'d997049e3b80b1690977d61cce9f673ea9b3459b07e933069cf70dc696efca0a',
});
const SOURCE_LAST_ROW=Object.freeze({'1039752':780,'641454':6222,'705004':2172});
const STAGE_SHA256=Object.freeze({
 '1039752':'d2ef510f2ded368074a3dd16de8496127c97de0df12e5c903de16c430bbefd73',
 '641454':'0d705c3693975728b60c08cf490db2674ca48e1d86f2087114164c30f7c3d791',
 '705004':'0038d0dfbdc4c18d55cd077c09af3f0f1d436f53ca72f7d40418693cc9e0aa30',
});
const PHONE_SUBSET_TENANT='710247';
const PHONE_SUBSET_FILE_SHA256='2359a37a7e07b252db7cf3161b9e3b8c43d0381dbd7c930be444ec4052dc863b';
const PHONE_SUBSET_STAGE_SHA256='0da3d5b1cee6aa9a73f24d236137650d1f1bc177f971fc9d55afa13e4cbd16e5';
const PHONE_SUBSET_STAGE_LAST_ROW=3880;
const PHONE_SUBSET_PROOF_FORMAT='epilaniya.yclients-client-phone-subset-proof.v3';
const PHONE_SUBSET_PROOF_DIRECTORY='.runtime/yclients-client-phone-subset-20260927';
// Reviewed private cohort; changing proof bytes requires a new deploy.
const PHONE_SUBSET_PROOF_SHA256='5709ac12e26856b04202387539f1ea8dcd7bd2ba72e8bfc32334b20b12f2dfba';
const TENANTS=new Set(Object.keys(SOURCE_FILES));
const PHONE_SUBSET_SOURCE_TENANTS=[...TENANTS,PHONE_SUBSET_TENANT].sort();
const HASH=/^[a-f0-9]{64}$/;
const ID=/^[1-9][0-9]*$/;
const DATA_FIELDS=new Set(['branch_id','source_file_sha256','source_row_start',
 'content_hash','full_name','phone','email','decision','target_client_id','expected_revision']);
const ROW_FIELDS=new Set(['module','externalId','data']);
const STAGE_FIELDS=new Set(['sourceKind','sourceIdKind','sourceKey','sourceFileSha256',
 'sourceBranchYclientsId','excelRow','fields','contentHash']);
const CLIENT_FIELDS=new Set(['first_name','middle_name','last_name','phone','email',
 'categories','birth_date','spent_total_rub','paid_total_rub','gender','card',
 'discount','last_visit_local','first_visit_local','tips_total_rub','visit_count',
 'comment','additional_phone','marketing_consent_label','data_processing_consent_label']);
const MAX_IDENTITY_ROWS=100000;
const shortNameMappingVersion=tenant=>`yclients-clients-${tenant}-20260926-short-name-v2`;
const phoneSubsetMappingVersion=tenant=>`yclients-clients-${tenant}-20260927-phone-subset-v3`;

export function yclientsClientSourceKey(tenant,fileSha,rowNumber){
 requireThat(TENANTS.has(tenant)&&fileSha===SOURCE_FILES[tenant]&&
  Number.isSafeInteger(rowNumber)&&rowNumber>=2&&
  rowNumber<=SOURCE_LAST_ROW[tenant],
 'YCLIENTS_CLIENT_SOURCE_INVALID','Недопустимый источник строки клиента');
 return digest(['yclients-xls-v1','client',tenant,fileSha,rowNumber]);
}

// Match the already approved XLS/visit resolver, not the more permissive
// interactive E.164 validator. Invalid phone permits email fallback.
export function normalizeYclientsPhone(value){
 if(typeof value!=='string'||!/^\+?[0-9\s().-]+$/.test(value.trim()))return null;
 const digits=value.replace(/[^0-9]/g,'');
 if(digits.length!==11||!['7','8'].includes(digits[0])||
  new Set(digits.slice(1)).size===1)return null;
 return `+7${digits.slice(1)}`;
}

export function normalizeYclientsEmail(value){
 if(typeof value!=='string')return null;
 const normalized=value.trim().toLowerCase();
 if(normalized.length>254||normalized.split('@').length!==2||/\s/.test(normalized))return null;
 const [local,domain]=normalized.split('@');
 if(!local||local.startsWith('.')||local.endsWith('.')||local.includes('..')||
  !/^[\w.!#$%&'*+/=?^`{|}~-]+$/.test(local))return null;
 const labels=domain.split('.');
 if(labels.length<2||!/[a-z]/i.test(labels.at(-1))||
  labels.some(label=>!label||label.startsWith('-')||label.endsWith('-')||
   !/^[a-z0-9-]+$/i.test(label)))return null;
 return normalized;
}

const exactKeys=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&
 Object.keys(value).length===keys.size&&Object.keys(value).every(key=>keys.has(key));
const stageInvalid=()=>requireThat(false,'YCLIENTS_CLIENT_STAGE_INVALID',
 'Проверенный источник клиентов недоступен или изменён',409);
const sourceFullName=fields=>['last_name','first_name','middle_name']
 .filter(key=>fields[key]).map(key=>String(fields[key]).trim()).join(' ').trim();
const sourceContact=fields=>{
 const rawPhone=String(fields.phone??'');
 const phone=normalizeYclientsPhone(rawPhone);
 if(phone)return{kind:'phone',value:phone,raw:rawPhone};
 const rawEmail=String(fields.email??'');
 const email=normalizeYclientsEmail(rawEmail);
 return email?{kind:'email',value:email,raw:rawEmail}:null;
};
const sourceContacts=fields=>{
 const primary=sourceContact(fields);
 const contacts=primary?[{...primary,primary:true}]:[];
 let invalidExtra=false;
 for(const [kind,field,normalize] of [
  ['email','email',normalizeYclientsEmail],
  ['phone','additional_phone',normalizeYclientsPhone],
 ]){
  const raw=String(fields[field]??'');
  if(!raw.trim())continue;
  const value=normalize(raw);
  if(!value){invalidExtra=true;continue;}
  if(!contacts.some(contact=>contact.kind===kind&&contact.value===value))
   contacts.push({kind,value,raw,primary:false});
 }
 return{primary,contacts,invalidExtra};
};

/** The server-private JSONL is an exact copy independently verified against XLS.
 * Read and hash every tenant on every preview/apply; never trust a packet-provided
 * stage path or let an old cached index conceal changed or missing source bytes. */
export function loadPinnedClientStages({root=ROOT,sourceFiles=SOURCE_FILES,
 lastRows=SOURCE_LAST_ROW,stageShas=STAGE_SHA256}={}){
 const byKey=new Map(),contactCounts=new Map(),allContactOwners=new Map();
 for(const tenant of TENANTS){
  const dir=path.join(root,'.runtime/yclients-client-source-proof-20260926');
  const file=path.join(dir,`${tenant}.jsonl`);
  let bytes;
  try{
   const owner=process.getuid?.();
   const folder=fs.lstatSync(dir);
   if(!folder.isDirectory()||folder.isSymbolicLink()||(folder.mode&0o077)||
    (owner!==undefined&&folder.uid!==owner))stageInvalid();
   const info=fs.lstatSync(file);
   if(!info.isFile()||info.isSymbolicLink()||(info.mode&0o077)||
    (owner!==undefined&&info.uid!==owner)||info.size>16*1024*1024)stageInvalid();
   bytes=fs.readFileSync(file);
  }catch{stageInvalid();}
  requireThat(createHash('sha256').update(bytes).digest('hex')===stageShas[tenant],
   'YCLIENTS_CLIENT_STAGE_INVALID','Проверенный источник клиентов изменён',409);
  let lines;
  try{
   const body=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
   if(!body.endsWith('\n'))stageInvalid();
   lines=body.slice(0,-1).split('\n');
  }catch{stageInvalid();}
  requireThat(lines.length===lastRows[tenant]-1,'YCLIENTS_CLIENT_STAGE_INVALID',
   'Проверенный источник клиентов неполон',409);
  for(const [index,line] of lines.entries()){
   let record;
   try{record=JSON.parse(line);}catch{stageInvalid();}
   const rowNumber=index+2;
   requireThat(exactKeys(record,STAGE_FIELDS)&&exactKeys(record.fields,CLIENT_FIELDS)&&
    record.sourceKind==='yclients_client_report'&&
    record.sourceIdKind==='synthetic_file_row'&&
    record.sourceBranchYclientsId===tenant&&
    record.sourceFileSha256===sourceFiles[tenant]&&
    record.excelRow===rowNumber&&
    record.sourceKey===yclientsClientSourceKey(tenant,sourceFiles[tenant],rowNumber)&&
    record.contentHash===digest(record.fields)&&
    !byKey.has(record.sourceKey),
    'YCLIENTS_CLIENT_STAGE_INVALID','Проверенный источник клиентов неполон',409);
   const {primary:contact,contacts,invalidExtra}=sourceContacts(record.fields);
   byKey.set(record.sourceKey,{tenant,rowNumber,contentHash:record.contentHash,
    fullName:sourceFullName(record.fields),contact,contacts,invalidExtra});
   if(contact){
    const key=`${contact.kind}:${contact.value}`;
    contactCounts.set(key,(contactCounts.get(key)??0)+1);
   }
   for(const contact of contacts){
    const key=`${contact.kind}:${contact.value}`;
    const owners=allContactOwners.get(key)??new Set();
    owners.add(record.sourceKey);allContactOwners.set(key,owners);
   }
  }
 }
 return{byKey,contactCounts,allContactOwners,stageShas:{...stageShas}};
}

const phoneProofInvalid=(message='Проверенный телефонный proof недоступен или изменён')=>
 requireThat(false,'YCLIENTS_CLIENT_PHONE_PROOF_INVALID',message,409);

function privateBytes(dir,file,maxBytes){
 try{
  const owner=process.getuid?.();
  const folder=fs.lstatSync(dir);
  if(!folder.isDirectory()||folder.isSymbolicLink()||(folder.mode&0o077)||
   (owner!==undefined&&folder.uid!==owner))phoneProofInvalid();
  const info=fs.lstatSync(file);
  if(!info.isFile()||info.isSymbolicLink()||(info.mode&0o077)||
   (owner!==undefined&&info.uid!==owner)||info.size>maxBytes)phoneProofInvalid();
  return fs.readFileSync(file);
 }catch{phoneProofInvalid();}
}

function fourthStageOwners(bytes,{sourceFileSha256=PHONE_SUBSET_FILE_SHA256,
 lastRow=PHONE_SUBSET_STAGE_LAST_ROW}={}){
 let lines;
 try{
  const body=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
  if(!body.endsWith('\n'))phoneProofInvalid();
  lines=body.slice(0,-1).split('\n');
 }catch{phoneProofInvalid();}
 requireThat(lines.length===lastRow-1,
  'YCLIENTS_CLIENT_PHONE_PROOF_INVALID','Четвёртый источник клиентов неполон',409);
 const owners=new Map();
 for(const [index,line] of lines.entries()){
  let record;
  try{record=JSON.parse(line);}catch{phoneProofInvalid();}
  const rowNumber=index+2;
  requireThat(exactKeys(record,STAGE_FIELDS)&&exactKeys(record.fields,CLIENT_FIELDS)&&
   record.sourceKind==='yclients_client_report'&&
   record.sourceIdKind==='synthetic_file_row'&&
   record.sourceBranchYclientsId===PHONE_SUBSET_TENANT&&
   record.sourceFileSha256===sourceFileSha256&&
   record.excelRow===rowNumber&&
   record.sourceKey===digest(['yclients-xls-v1','client',PHONE_SUBSET_TENANT,
    sourceFileSha256,rowNumber])&&
   record.contentHash===digest(record.fields),
   'YCLIENTS_CLIENT_PHONE_PROOF_INVALID','Четвёртый источник клиентов повреждён',409);
  for(const contact of sourceContacts(record.fields).contacts){
   const key=`${contact.kind}:${contact.value}`;
   const set=owners.get(key)??new Set();set.add(record.sourceKey);owners.set(key,set);
  }
 }
 return owners;
}

function uiPhoneIndex(root,sourceManifest){
 const byId=new Map(),phoneOwners=new Map();
 const dir=path.join(root,PHONE_SUBSET_PROOF_DIRECTORY,'ui');
 for(const tenant of PHONE_SUBSET_SOURCE_TENANTS){
  const bytes=privateBytes(dir,path.join(dir,`${tenant}.json`),8*1024*1024);
  requireThat(createHash('sha256').update(bytes).digest('hex')===
   sourceManifest[tenant].uiSnapshotSha256,
   'YCLIENTS_CLIENT_PHONE_PROOF_INVALID','Снимок клиентов YCLIENTS изменён',409);
  let snapshot;
  try{snapshot=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}
  catch{phoneProofInvalid();}
  requireThat(snapshot&&typeof snapshot==='object'&&
   String(snapshot.branch_yclients_id)===tenant&&
   Array.isArray(snapshot.records)&&snapshot.records.length===snapshot.count,
   'YCLIENTS_CLIENT_PHONE_PROOF_INVALID','Снимок клиентов YCLIENTS повреждён',409);
  for(const row of snapshot.records){
   requireThat(row&&typeof row==='object'&&ID.test(row.source_id??'')&&
    typeof row.name==='string'&&typeof row.row_text==='string',
    'YCLIENTS_CLIENT_PHONE_PROOF_INVALID','Строка снимка YCLIENTS повреждена',409);
   const id=`${tenant}:${row.source_id}`;
   requireThat(!byId.has(id),'YCLIENTS_CLIENT_PHONE_PROOF_INVALID',
    'ID клиента в снимке YCLIENTS повторяется',409);
   // The UI row is tab-delimited. A phone-like substring in a date, price or
   // mixed field is not evidence; two distinct valid fields are ambiguous.
   const numbers=new Set(row.row_text.split('\t').map(normalizeYclientsPhone)
    .filter(Boolean));
   const phones=numbers.size===1?numbers:new Set();
   byId.set(id,{name:row.name,phones});
   for(const phone of phones){
    const owners=phoneOwners.get(phone)??new Set();
    owners.add(id);phoneOwners.set(phone,owners);
   }
  }
 }
 return{byId,phoneOwners};
}

/** Server-private cohort. The production pin deliberately remains unset until
 * the independently reviewed proof is installed; callers cannot supply a pin. */
export function loadPinnedPhoneSubsetProof({root=ROOT,
 expectedSha=PHONE_SUBSET_PROOF_SHA256,
 sourceFiles={...SOURCE_FILES,[PHONE_SUBSET_TENANT]:PHONE_SUBSET_FILE_SHA256},
 stageShas={...STAGE_SHA256,[PHONE_SUBSET_TENANT]:PHONE_SUBSET_STAGE_SHA256},
 fourthLastRow=PHONE_SUBSET_STAGE_LAST_ROW}={}){
 requireThat(typeof expectedSha==='string'&&HASH.test(expectedSha),
  'YCLIENTS_CLIENT_PHONE_PROOF_NOT_PINNED','Телефонный proof ещё не утверждён',409);
 const dir=path.join(root,PHONE_SUBSET_PROOF_DIRECTORY);
 const bytes=privateBytes(dir,path.join(dir,'proof.json'),1024*1024);
 const proofHash=createHash('sha256').update(bytes).digest('hex');
 requireThat(proofHash===expectedSha,'YCLIENTS_CLIENT_PHONE_PROOF_INVALID',
  'Телефонный proof изменён',409);
 let proof;
 try{proof=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}
 catch{phoneProofInvalid();}
 const rootFields=new Set(['format','networkId','sourceManifest','matches']);
 const manifestFields=new Set(['xlsSha256','stageSha256','uiSnapshotSha256']);
 const matchFields=new Set(['sourceTenant','sourceKey','sourceFileSha256',
  'excelRow','contentHash','sourceFullName','normalizedPhone','sourceUiId',
  'targetClientId','expectedRevision','targetFullName']);
 requireThat(exactKeys(proof,rootFields)&&proof.format===PHONE_SUBSET_PROOF_FORMAT&&
  typeof proof.networkId==='string'&&ID.test(proof.networkId)&&
  proof.sourceManifest&&typeof proof.sourceManifest==='object'&&
  Object.keys(proof.sourceManifest).sort().join(',')===PHONE_SUBSET_SOURCE_TENANTS.join(',')&&
  Array.isArray(proof.matches)&&proof.matches.length>0&&proof.matches.length<=1000,
  'YCLIENTS_CLIENT_PHONE_PROOF_INVALID','Структура телефонного proof неверна',409);
 for(const tenant of PHONE_SUBSET_SOURCE_TENANTS){
  const item=proof.sourceManifest[tenant];
  requireThat(exactKeys(item,manifestFields)&&
   item.xlsSha256===sourceFiles[tenant]&&
   item.stageSha256===stageShas[tenant]&&
   HASH.test(item.uiSnapshotSha256),
   'YCLIENTS_CLIENT_PHONE_PROOF_INVALID','Источники proof не совпадают с закреплёнными',409);
 }
 const seenSources=new Set(),seenUi=new Set(),seenPhones=new Set();
 let previous='';
 for(const item of proof.matches){
  const tenant=item?.sourceTenant;
  const limit=SOURCE_LAST_ROW[tenant];
  const sortKey=`${tenant}:${String(item?.excelRow).padStart(8,'0')}:${item?.sourceKey}`;
  requireThat(exactKeys(item,matchFields)&&TENANTS.has(tenant)&&
   item.sourceFileSha256===sourceFiles[tenant]&&
   Number.isSafeInteger(item.excelRow)&&item.excelRow>=2&&item.excelRow<=limit&&
   HASH.test(item.sourceKey)&&HASH.test(item.contentHash)&&
   item.sourceKey===yclientsClientSourceKey(tenant,item.sourceFileSha256,item.excelRow)&&
   typeof item.sourceFullName==='string'&&item.sourceFullName.trim()===item.sourceFullName&&
   typeof item.normalizedPhone==='string'&&/^\+7[0-9]{10}$/.test(item.normalizedPhone)&&
   item.normalizedPhone===normalizeYclientsPhone(item.normalizedPhone)&&
   typeof item.sourceUiId==='string'&&ID.test(item.sourceUiId)&&
   typeof item.targetClientId==='string'&&ID.test(item.targetClientId)&&
   Number.isSafeInteger(item.expectedRevision)&&item.expectedRevision>0&&
   typeof item.targetFullName==='string'&&item.targetFullName.trim()===item.targetFullName&&
   twoThreeNameSubset(nameTokens(item.sourceFullName),
    nameTokens(item.targetFullName))&&
   sortKey>previous&&!seenSources.has(item.sourceKey)&&
   !seenUi.has(`${tenant}:${item.sourceUiId}`)&&!seenPhones.has(item.normalizedPhone),
   'YCLIENTS_CLIENT_PHONE_PROOF_INVALID','Строка телефонного proof неверна',409);
  previous=sortKey;seenSources.add(item.sourceKey);
  seenUi.add(`${tenant}:${item.sourceUiId}`);seenPhones.add(item.normalizedPhone);
 }
 const stageDir=path.join(dir,'stages');
 const fourthBytes=privateBytes(stageDir,path.join(stageDir,'710247.jsonl'),16*1024*1024);
 requireThat(createHash('sha256').update(fourthBytes).digest('hex')===
  proof.sourceManifest[PHONE_SUBSET_TENANT].stageSha256,
  'YCLIENTS_CLIENT_PHONE_PROOF_INVALID','Четвёртый источник клиентов изменён',409);
 const fourthOwners=fourthStageOwners(fourthBytes,{
  sourceFileSha256:sourceFiles[PHONE_SUBSET_TENANT],lastRow:fourthLastRow});
 const ui=uiPhoneIndex(root,proof.sourceManifest);
 const bySource=new Map(proof.matches.map(item=>[item.sourceKey,item]));
 for(const item of proof.matches){
  const uiId=`${item.sourceTenant}:${item.sourceUiId}`;
  requireThat(ui.byId.get(uiId)?.phones.has(item.normalizedPhone)&&
   compatibleDisplayName(ui.byId.get(uiId).name,item.sourceFullName)&&
   ui.phoneOwners.get(item.normalizedPhone)?.size===1&&
   ui.phoneOwners.get(item.normalizedPhone).has(uiId),
   'YCLIENTS_CLIENT_PHONE_PROOF_INVALID','UI ID и телефон proof не совпадают',409);
 }
 return{proofHash,networkId:proof.networkId,sourceManifest:proof.sourceManifest,
  bySource,fourthOwners,uiPhoneOwners:ui.phoneOwners,uiById:ui.byId};
}

function nameTokens(value){
 return typeof value==='string'
  ?(value.toLowerCase().replaceAll('ё','е').match(/[а-яa-z]+/g)??[]).sort():[];
}
function compatibleDisplayName(display,full){
 // Mirror the independently reviewed YCLIENTS UI/XLS audit predicate. A UI
 // initial is evidence for a full token, not permission to ignore other words.
 const short=nameTokens(display),long=nameTokens(full);
 return short.length>0&&long.length>0&&short.every(token=>
  long.some(word=>token===word||(token.length===1&&word.startsWith(token))));
}
const sameTokens=(left,right)=>left.length===right.length&&
 left.every((token,index)=>token===right[index]);
function twoThreeNameSubset(left,right){
 if(!((left.length===2&&right.length===3)||
  (left.length===3&&right.length===2)))return false;
 if(new Set(left).size!==left.length||new Set(right).size!==right.length)
  return false;
 const shorter=left.length===2?left:right,longer=left.length===3?left:right;
 const remaining=[...longer];
 for(const token of shorter){
  const index=remaining.indexOf(token);
  if(index<0)return false;
  remaining.splice(index,1);
 }
 return true;
}
const active=value=>value===true||value==='true'||value==='1';

function rowProof(r,row,source,phoneProof){
 const shortNameCreate=r.mappingVersion===shortNameMappingVersion(r.sourceTenant);
 const phoneSubsetLink=r.mappingVersion===phoneSubsetMappingVersion(r.sourceTenant);
 requireThat(row&&typeof row==='object'&&!Array.isArray(row)&&
  Object.keys(row).every(key=>ROW_FIELDS.has(key))&&
  row.module==='yclients_client_links'&&typeof row.externalId==='string'&&
  row.data&&typeof row.data==='object'&&!Array.isArray(row.data)&&
  Object.keys(row.data).every(key=>DATA_FIELDS.has(key)),
 'YCLIENTS_CLIENT_ROW_INVALID','Недопустимая строка сопоставления клиентов');
 const data=row.data;
 requireThat(typeof data.branch_id==='string'&&ID.test(data.branch_id)&&
  data.source_file_sha256===SOURCE_FILES[r.sourceTenant]&&
  r.sourceFileIds.some(id=>r.checksums[id]===data.source_file_sha256)&&
  typeof data.source_row_start==='string'&&ID.test(data.source_row_start)&&
  Number.isSafeInteger(Number(data.source_row_start))&&Number(data.source_row_start)>=2&&
  typeof data.content_hash==='string'&&HASH.test(data.content_hash)&&
  row.externalId===yclientsClientSourceKey(r.sourceTenant,data.source_file_sha256,
   Number(data.source_row_start)),
 'YCLIENTS_CLIENT_SOURCE_INVALID','Строка клиента не соответствует файлу и номеру строки');
 const original=source.byKey.get(row.externalId);
 requireThat(original?.tenant===r.sourceTenant&&
  original.rowNumber===Number(data.source_row_start)&&
  original.contentHash===data.content_hash&&
  original.fullName===data.full_name&&original.contact&&
  (original.contact.kind==='phone'
   ?data.phone===original.contact.raw&&data.email===undefined
   :data.email===original.contact.raw&&data.phone===undefined),
 'YCLIENTS_CLIENT_SOURCE_MISMATCH','Строка сопоставления не совпадает с источником',409);
 const tokens=nameTokens(data.full_name);
 requireThat(typeof data.full_name==='string'&&data.full_name===data.full_name.trim()&&
  data.full_name.length<=240&&!/[0-9@]/.test(data.full_name)&&
  (shortNameCreate?tokens.length===1:
   phoneSubsetLink?[2,3].includes(tokens.length)&&
    new Set(tokens).size===tokens.length:tokens.length>=2),
 'YCLIENTS_CLIENT_NAME_REVIEW_REQUIRED','Для сопоставления нужно полное имя');
 const phone=normalizeYclientsPhone(data.phone);
 const email=phone?null:normalizeYclientsEmail(data.email);
 requireThat(phone||email,'YCLIENTS_CLIENT_CONTACT_REVIEW_REQUIRED',
  'Для автоматического сопоставления нужен телефон или email');
 requireThat(data.decision==='link'||data.decision==='create',
  'YCLIENTS_CLIENT_DECISION_INVALID','Выберите связь или новую карточку');
 if(data.decision==='link')requireThat(typeof data.target_client_id==='string'&&
  ID.test(data.target_client_id)&&Number.isSafeInteger(Number(data.expected_revision))&&
  Number(data.expected_revision)>0&&String(Number(data.expected_revision))===
   String(data.expected_revision),
  'YCLIENTS_CLIENT_TARGET_INVALID','Нужны клиент и его версия');
 else requireThat(data.target_client_id===undefined&&data.expected_revision===undefined,
  'YCLIENTS_CLIENT_TARGET_INVALID','Для новой карточки нельзя указывать существующего клиента');
 if(shortNameCreate){
  requireThat(data.decision==='create'&&phone&&original.contact.kind==='phone',
   'YCLIENTS_CLIENT_SHORT_NAME_CREATE_ONLY',
   'Неполное имя допускается только для новой карточки с телефоном',409);
  requireThat(original.invalidExtra===false&&Array.isArray(original.contacts)&&
   original.contacts.length>=1&&original.contacts[0].kind==='phone'&&
   original.contacts[0].value===phone&&source.allContactOwners instanceof Map,
   'YCLIENTS_CLIENT_SECONDARY_CONTACT_REVIEW_REQUIRED',
   'Дополнительные контакты источника требуют проверки',409);
  for(const item of original.contacts){
   const owners=source.allContactOwners.get(`${item.kind}:${item.value}`);
   requireThat(owners instanceof Set&&owners.size===1&&owners.has(row.externalId),
    'YCLIENTS_CLIENT_SOURCE_CONTACT_REPEATED',
    'Контакт встречается в другой исходной строке',409);
  }
 }
 let phoneSubsetMatch=null;
 if(phoneSubsetLink){
  phoneSubsetMatch=phoneProof?.bySource?.get(row.externalId);
  requireThat(data.decision==='link'&&phone&&original.contact.kind==='phone'&&
   phoneSubsetMatch&&phoneSubsetMatch.sourceTenant===r.sourceTenant&&
   phoneSubsetMatch.sourceFileSha256===data.source_file_sha256&&
   phoneSubsetMatch.excelRow===Number(data.source_row_start)&&
   phoneSubsetMatch.contentHash===data.content_hash&&
   phoneSubsetMatch.sourceFullName===data.full_name&&
   phoneSubsetMatch.normalizedPhone===phone&&
   phoneSubsetMatch.targetClientId===data.target_client_id&&
   phoneSubsetMatch.expectedRevision===Number(data.expected_revision),
   'YCLIENTS_CLIENT_PHONE_COHORT_MISMATCH',
   'Строка не входит в проверенную телефонную когорту',409);
  const uiId=`${r.sourceTenant}:${phoneSubsetMatch.sourceUiId}`;
  requireThat(phoneProof.uiById.get(uiId)?.phones.has(phone)&&
   compatibleDisplayName(phoneProof.uiById.get(uiId).name,data.full_name)&&
   phoneProof.uiPhoneOwners.get(phone)?.size===1&&
   phoneProof.uiPhoneOwners.get(phone).has(uiId),
   'YCLIENTS_CLIENT_PHONE_COHORT_MISMATCH',
   'UI ID и телефон источника изменились',409);
  requireThat(original.invalidExtra===false&&Array.isArray(original.contacts)&&
   original.contacts.length>=1&&source.allContactOwners instanceof Map,
   'YCLIENTS_CLIENT_SECONDARY_CONTACT_REVIEW_REQUIRED',
   'Дополнительные контакты источника требуют проверки',409);
  for(const item of original.contacts){
   const owners=source.allContactOwners.get(`${item.kind}:${item.value}`);
   requireThat(owners instanceof Set&&owners.size===1&&owners.has(row.externalId),
    'YCLIENTS_CLIENT_SOURCE_CONTACT_REPEATED',
    'Контакт встречается в другой исходной строке',409);
  }
 }
 if(data.decision==='create')requireThat(
  source.contactCounts.get(`${original.contact.kind}:${original.contact.value}`)===1,
  'YCLIENTS_CLIENT_SOURCE_CONTACT_REPEATED',
  'Общий контакт исходных строк требует ручной проверки',409);
 return{row,data,contact:{kind:phone?'phone':'email',value:phone??email},
  contacts:shortNameCreate?original.contacts:null,
  lockContacts:phoneSubsetLink?original.contacts:null,
  shortNameCreate,phoneSubsetLink,phoneSubsetMatch,tokens};
}

async function lockIdentity(tx,r,proofs){
 // The caller already holds the WF-27 tenant import lock. Re-taking it is safe
 // and makes direct helper use fail closed. WF-01 locks contacts before clients.
 await tx.lock(`import:${tx.networkId}:yclients:${r.sourceTenant}`);
 const contactKeys=[...new Set(proofs.flatMap(proof=>
  (proof.lockContacts??proof.contacts??[proof.contact]).map(contact=>
   `contact:${tx.networkId}:${contact.kind}:${contact.value}`)))].sort();
 for(const key of contactKeys)await tx.lock(key);
 const targetKeys=[...new Set(proofs.filter(proof=>proof.data.decision==='link')
  .map(proof=>`client:${tx.networkId}:${proof.data.target_client_id}`))].sort();
 for(const key of targetKeys)await tx.lock(key);
 const externalKeys=[...new Set(proofs.map(proof=>
  `external:${tx.networkId}:yclients:${r.sourceTenant}:clients:${proof.row.externalId}`))].sort();
 for(const key of externalKeys)await tx.lock(key);
 // This path writes clients, contacts and mappings. SHARE would require a
 // conflicting upgrade at INSERT and can deadlock concurrent import batches.
 const tables=[...new Set(['networks','branches','clients','client_contacts','external_ids']
  .map(handle=>tx.module(handle).table))].sort();
 await tx.query(`LOCK TABLE ${tables.map(identifier).join(', ')} IN SHARE ROW EXCLUSIVE MODE`);
}

async function branchProof(tx,actor,r,proofs){
 const branchId=proofs[0].data.branch_id;
 requireThat(proofs.every(proof=>proof.data.branch_id===branchId),
  'YCLIENTS_CLIENT_BRANCH_INVALID','Один пакет должен относиться к одному филиалу');
 requireBranch(actor,branchId);
 const network=await tx.get('networks',tx.networkId,{optional:true,scope:false});
 const branch=await tx.get('branches',branchId,{optional:true,scope:false});
 requireThat(network?.recordID===tx.networkId&&
  network.code==='EPILANIYA_MIGRATION_20260925'&&active(network.active)&&
  branch?.network_id===tx.networkId&&branch.code===`YC-${r.sourceTenant}`&&
  active(branch.active),
 'YCLIENTS_CLIENT_BRANCH_DRIFT','Сеть или филиал изменились после проверки',409);
 const branches=await tx.list('branches',{where:{code:`YC-${r.sourceTenant}`},limit:2});
 const mappings=await tx.list('external_ids',{where:{source_system:'yclients',
  entity_kind:'branches',external_id:r.sourceTenant},limit:2});
 requireThat(branches.length===1&&branches[0].recordID===branchId&&
  mappings.length===1&&mappings[0].target_module==='branches'&&
  mappings[0].target_record_id===branchId,
 'YCLIENTS_CLIENT_BRANCH_DRIFT','Сопоставление филиала изменилось после проверки',409);
 return{branchId,networkRevision:network.revision,branchRevision:branch.revision,
  branchMappingId:mappings[0].recordID,
  branchMappingRevision:mappings[0].revision};
}

async function identityIndex(tx){
 const clients=await tx.list('clients',{where:{active:'true'},limit:MAX_IDENTITY_ROWS});
 const contacts=await tx.list('client_contacts',{where:{active:'true'},limit:MAX_IDENTITY_ROWS});
 requireThat(clients.length<MAX_IDENTITY_ROWS&&contacts.length<MAX_IDENTITY_ROWS,
  'YCLIENTS_CLIENT_IDENTITY_LIMIT','Проверка клиентов требует постраничной обработки',409);
 const byId=new Map(clients.filter(client=>!client.merged_into_id)
  .map(client=>[client.recordID,client]));
 const byContact=new Map(),contactState=new Map();
 for(const contact of contacts){
  const value=contact.kind==='phone'?normalizeYclientsPhone(contact.normalized_value):
   contact.kind==='email'?normalizeYclientsEmail(contact.normalized_value):null;
  if(!value)continue;
  const key=`${contact.kind}:${value}`,existing=byContact.get(key)??new Set();
  existing.add(String(contact.client_id));byContact.set(key,existing);
  const observed=contactState.get(key)??[];
  observed.push({id:contact.recordID,revision:contact.revision,
   clientId:String(contact.client_id)});
  contactState.set(key,observed);
 }
 for(const observed of contactState.values())observed.sort((a,b)=>
  String(a.id).localeCompare(String(b.id)));
 return{byId,byContact,contactState};
}

function clientNameMatches(proof,client){
 if(!proof.phoneSubsetLink)return sameTokens(nameTokens(client.full_name),proof.tokens);
 return client.full_name===proof.phoneSubsetMatch.targetFullName&&
  twoThreeNameSubset(proof.tokens,nameTokens(client.full_name));
}

function secondaryContactState(proof,index,targetId){
 if(!proof.phoneSubsetLink)return null;
 const state=[];
 for(const contact of proof.lockContacts.slice(1)){
  const key=`${contact.kind}:${contact.value}`;
  const owners=index.byContact.get(key)??new Set();
  requireThat(owners.size===0||(owners.size===1&&owners.has(targetId)),
   'YCLIENTS_CLIENT_SECONDARY_CONTACT_CONFLICT',
   'Дополнительный контакт принадлежит другой карточке',409);
  state.push({key,owners:[...owners].sort(),contacts:index.contactState.get(key)??[]});
 }
 return state;
}

function verifyMapped(proof,link,index){
 requireThat(link.target_module==='clients'&&
  (proof.data.decision==='create'||link.target_record_id===proof.data.target_client_id),
 'YCLIENTS_CLIENT_MAPPING_CONFLICT','Исходная строка уже связана с другим клиентом',409);
 const client=index.byId.get(String(link.target_record_id));
 requireThat(client&&clientNameMatches(proof,client),
 'YCLIENTS_CLIENT_MAPPING_CONFLICT','Связанный клиент изменился',409);
 if(proof.data.decision==='link')requireThat(client.revision===Number(proof.data.expected_revision),
  'YCLIENTS_CLIENT_REVISION_CONFLICT','Клиент изменился после предпросмотра',409);
 const owners=index.byContact.get(`${proof.contact.kind}:${proof.contact.value}`)??new Set();
 requireThat(owners.size===1&&owners.has(client.recordID),
 'YCLIENTS_CLIENT_MAPPING_CONFLICT','Контакт связанного клиента изменился',409);
 return client;
}

async function inspect(tx,actor,r,proofs){
 const index=await identityIndex(tx),state=[],issues=[],seenKeys=new Set(),
  createContacts=new Set();
 for(const [i,proof]of proofs.entries()){
  const {row,data,contact,shortNameCreate}=proof;
  if(seenKeys.has(row.externalId)){
   issues.push({row:i,code:'DUPLICATE_EXTERNAL_ID'});state.push(null);continue;
  }
  seenKeys.add(row.externalId);
  try{
   const links=await tx.list('external_ids',{where:{source_system:'yclients',
    source_tenant:r.sourceTenant,entity_kind:'clients',external_id:row.externalId},limit:2});
   requireThat(links.length<=1,'YCLIENTS_CLIENT_MAPPING_CONFLICT',
    'Исходная строка имеет несколько сопоставлений',409);
   if(shortNameCreate){
    requireThat(links.length===0,'YCLIENTS_CLIENT_MAPPING_CONFLICT',
     'Неполное имя нельзя повторно сопоставить с другой карточкой',409);
    const checked=[];
    for(const item of proof.contacts){
     const key=`${item.kind}:${item.value}`;
     const itemOwners=index.byContact.get(key)??new Set();
     requireThat(itemOwners.size===0,'YCLIENTS_CLIENT_CONTACT_CONFLICT',
      'Контакт уже закреплён за карточкой клиента',409);
     requireThat(!createContacts.has(key),'DUPLICATE_SOURCE_CONTACT',
      'Один контакт повторяется в пакете новых клиентов',409);
     checked.push({key,owners:[],contacts:index.contactState.get(key)??[]});
    }
    for(const item of checked)createContacts.add(item.key);
    state.push({kind:'create',contactState:checked});
    continue;
   }
   const contactKey=`${contact.kind}:${contact.value}`;
   const owners=index.byContact.get(contactKey)??new Set();
   const contacts=index.contactState.get(contactKey)??[];
   if(links.length){
    const client=verifyMapped(proof,links[0],index);
    requireRecord(actor,client);
    const secondaryState=secondaryContactState(proof,index,client.recordID);
    state.push({kind:'mapped',mappingId:links[0].recordID,targetId:client.recordID,
     targetRevision:client.revision,mappingRevision:links[0].revision,
     owners:[...owners].sort(),contacts,
     ...(secondaryState?{secondaryState}:{})});
    continue;
   }
   if(data.decision==='link'){
    const client=index.byId.get(data.target_client_id);
    requireThat(client,'YCLIENTS_CLIENT_TARGET_INVALID','Клиент неактивен или объединён',409);
    requireRecord(actor,client);
    requireThat(client.revision===Number(data.expected_revision),
     'YCLIENTS_CLIENT_REVISION_CONFLICT','Клиент изменился после предпросмотра',409);
    requireThat(clientNameMatches(proof,client),
     'YCLIENTS_CLIENT_NAME_CONFLICT','ФИО клиента не совпадает с исходной строкой',409);
    requireThat(owners.size===1&&owners.has(client.recordID),
     'YCLIENTS_CLIENT_CONTACT_CONFLICT','Контакт не имеет одного активного владельца',409);
    const secondaryState=secondaryContactState(proof,index,client.recordID);
    state.push({kind:'link',targetId:client.recordID,targetRevision:client.revision,
     owners:[...owners].sort(),contacts,
     ...(secondaryState?{secondaryState}:{})});
   }else{
    requireThat(owners.size===0,'YCLIENTS_CLIENT_CONTACT_CONFLICT',
     'Контакт уже закреплён за карточкой клиента',409);
    requireThat(!createContacts.has(contactKey),'DUPLICATE_SOURCE_CONTACT',
     'Один контакт повторяется в пакете новых клиентов',409);
    createContacts.add(contactKey);
    state.push({kind:'create',owners:[],contacts});
   }
  }catch(error){issues.push({row:i,code:error.code??'INVALID_RECORD'});state.push(null);}
 }
 return{issues,state};
}

async function readbackMapping(tx,r,proof,targetId){
 const links=await tx.list('external_ids',{where:{source_system:'yclients',
  source_tenant:r.sourceTenant,entity_kind:'clients',external_id:proof.row.externalId},limit:2});
 requireThat(links.length===1&&links[0].target_module==='clients'&&
  links[0].target_record_id===targetId,
 'YCLIENTS_CLIENT_READBACK_FAILED','Сопоставление клиента не сохранилось',409);
 const client=await tx.get('clients',targetId,{optional:true});
 requireThat(client&&active(client.active)&&!client.merged_into_id&&
  clientNameMatches(proof,client)&&
  (!proof.phoneSubsetLink||client.revision===proof.phoneSubsetMatch.expectedRevision),
 'YCLIENTS_CLIENT_READBACK_FAILED','Карточка клиента изменилась',409);
 for(const expected of proof.contacts??[proof.contact]){
  const contacts=await tx.list('client_contacts',{where:{client_id:targetId,
   kind:expected.kind,active:'true'},limit:1000});
  requireThat(contacts.length<1000,'YCLIENTS_CLIENT_IDENTITY_LIMIT',
   'Проверка контактов требует постраничной обработки',409);
  const matching=contacts.filter(contact=>
   (expected.kind==='phone'?normalizeYclientsPhone(contact.normalized_value):
    normalizeYclientsEmail(contact.normalized_value))===expected.value);
  requireThat(matching.length>0&&(!proof.shortNameCreate||matching.some(contact=>
   contact.raw_value===expected.raw&&active(contact.is_primary)===expected.primary)),
   'YCLIENTS_CLIENT_READBACK_FAILED','Контакт клиента не сохранился',409);
 }
 return{client,link:links[0]};
}

/** Called only by WF-27 after attachment SHA/packet verification and its tenant
 * import lock, inside the Engine transaction. */
export async function reconcileYclientsClientRows(tx,actor,r,
 {loadTrustedSource=loadPinnedClientStages,
  loadTrustedPhoneProof=loadPinnedPhoneSubsetProof}={}){
 requireThat(r?.networkId===tx.networkId&&
  actor.networkId===tx.networkId&&
  r?.sourceSystem==='yclients'&&TENANTS.has(r.sourceTenant)&&
  ['preview','apply'].includes(r.mode)&&Array.isArray(r.records)&&
  r.records.length>0&&r.records.length<=1000&&
  Array.isArray(r.sourceFileIds)&&r.sourceFileIds.length>0&&
  new Set(r.sourceFileIds).size===r.sourceFileIds.length&&
  r.sourceFileIds.every(id=>typeof id==='string'&&ID.test(id)&&
   HASH.test(r.checksums?.[id]??''))&&
  r.checksums&&typeof r.checksums==='object'&&!Array.isArray(r.checksums)&&
  [`yclients-clients-${r.sourceTenant}-20260926-v1`,
   shortNameMappingVersion(r.sourceTenant),
   phoneSubsetMappingVersion(r.sourceTenant)].includes(r.mappingVersion),
 'YCLIENTS_CLIENT_REQUEST_INVALID','Нужен однородный пакет клиентов YCLIENTS');
 requireThat(actor.superuser===true,'ROLE_FORBIDDEN',
  'Импорт клиентов доступен только администратору',403);
 let source=await loadTrustedSource();
 const phoneSubsetLink=r.mappingVersion===phoneSubsetMappingVersion(r.sourceTenant);
 const phoneProof=phoneSubsetLink?await loadTrustedPhoneProof():null;
 if(phoneSubsetLink){
  requireThat(phoneProof?.networkId===tx.networkId&&
   phoneProof.bySource instanceof Map&&phoneProof.fourthOwners instanceof Map&&
   phoneProof.uiById instanceof Map&&phoneProof.uiPhoneOwners instanceof Map&&
   typeof phoneProof.proofHash==='string'&&HASH.test(phoneProof.proofHash)&&
   source.allContactOwners instanceof Map&&
   HASH.test(phoneProof.sourceManifest?.[PHONE_SUBSET_TENANT]?.stageSha256??'')&&
   TENANTS.size===Object.keys(source.stageShas??{}).length&&
   [...TENANTS].every(tenant=>source.stageShas[tenant]===
    phoneProof.sourceManifest[tenant].stageSha256),
   'YCLIENTS_CLIENT_PHONE_PROOF_INVALID','Источники телефонного proof изменились',409);
  const allContactOwners=new Map([...source.allContactOwners].map(([key,owners])=>
   [key,new Set(owners)]));
  for(const [key,owners]of phoneProof.fourthOwners){
   const combined=allContactOwners.get(key)??new Set();
   for(const owner of owners)combined.add(owner);
   allContactOwners.set(key,combined);
  }
  source={...source,allContactOwners,
   stageShas:{...source.stageShas,
    [PHONE_SUBSET_TENANT]:phoneProof.sourceManifest[PHONE_SUBSET_TENANT].stageSha256}};
 }
 const proofs=r.records.map(row=>rowProof(r,row,source,phoneProof));
 await lockIdentity(tx,r,proofs);
 const scopeState=await branchProof(tx,actor,r,proofs);
 const {issues,state}=await inspect(tx,actor,r,proofs);
 const counts={yclients_client_links:proofs.length};
 const previewHash=digest({networkId:tx.networkId,sourceSystem:r.sourceSystem,
  sourceTenant:r.sourceTenant,sourceFileIds:r.sourceFileIds,checksums:r.checksums,
  mappingVersion:r.mappingVersion,records:r.records,sourceStageShas:source.stageShas,
  ...(phoneProof?{phoneProofSha256:phoneProof.proofHash}:{}),scopeState,state});
 const skipped=state.filter(item=>item?.kind==='mapped').length;
 if(r.mode==='preview')return{run:null,previewHash,issues,counts,
  inserted:0,skipped,supportedModules:['yclients_client_links']};
 requireThat(r.confirm===true&&typeof r.backupReference==='string'&&
  r.backupReference.trim()&&HASH.test(r.previewHash??''),
 'IMPORT_APPROVAL_REQUIRED','Нужны подтверждённый предпросмотр и резервная копия');
 requireThat(r.previewHash===previewHash,'IMPORT_PREVIEW_CHANGED',
  'Состояние клиентов изменилось после предпросмотра',409);
 requireThat(!issues.length,'IMPORT_HAS_ISSUES','Исправьте ошибки сопоставления',422,{issues});
 const run=await tx.create('import_runs',{source_system:'yclients',
  source_files:r.sourceFileIds,source_checksums_json:r.checksums,
  mapping_version:r.mappingVersion,mode:'apply',state:'succeeded',
  counts_json:{...counts,createdClients:state.filter(item=>item.kind==='create').length,
   linkedClients:state.filter(item=>item.kind==='link').length,skipped},
  issues_json:[],backup_reference:r.backupReference,approved_by:actor.id,
  started_at:new Date().toISOString(),finished_at:new Date().toISOString()});
 let inserted=0,createdClients=0,linkedClients=0;
 for(const [i,proof]of proofs.entries()){
  if(state[i].kind==='mapped')continue;
  let clientId=state[i].targetId;
  if(state[i].kind==='create'){
   const saved=await clientSave(tx,actor,{fullName:proof.data.full_name,
    contacts:proof.shortNameCreate?proof.contacts.map(contact=>({
     kind:contact.kind,value:contact.raw,primary:contact.primary})):
     [{kind:proof.contact.kind,value:proof.contact.value,primary:true}]});
   clientId=saved.client.recordID;
   createdClients++;
  }else linkedClients++;
  await tx.create('external_ids',{source_system:'yclients',
   source_tenant:r.sourceTenant,entity_kind:'clients',external_id:proof.row.externalId,
   target_module:'clients',target_record_id:clientId,import_run_id:run.recordID},
  {audit:true});
  await readbackMapping(tx,r,proof,clientId);
  inserted++;
 }
 return{run,previewHash,issues:[],counts,inserted,skipped,createdClients,
  linkedClients,supportedModules:['yclients_client_links']};
}
