import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {ROOT} from '../config.mjs';
import {DomainError,requireThat} from '../errors.mjs';
import {requireBranch,requireRecord} from '../access/auth.mjs';
import {digest,identifier} from '../store.mjs';

export const AMO_OWNER_VERSION='amocrm-existing-contact-owner-v1';
export const AMO_OWNER_SOURCE_SHA='8214cf736277d4a857f380d76cac39e0ed447d0e1496b79a2b6f1ca16f5165f5';
const NETWORK='515236727552475137',BRANCH='8000000000000001341',TENANT='epilaniya:amocrm:main';
const LIMIT=100000,CONTACT_TABLE='epilaniya_client_contacts';
const id=value=>typeof value==='string'&&/^[1-9][0-9]{0,18}$/.test(value)&&BigInt(value)<=9223372036854775807n;
const changed=()=>requireThat(false,'CONCURRENT_UPDATE','Данные изменяются; повторите операцию с тем же ключом',409);

// Source matching remains stricter than the interactive contact validator.
// The plus prefix makes the mutex identical to WF01/public booking.
export function amoOwnerContact(kind,raw){
 if(typeof raw!=='string')return null;
 const value=raw.trim();
 if(kind==='phone'){
  if(!/^\+?[0-9\s().-]+$/.test(value))return null;
  const digits=value.replace(/[^0-9]/g,'');
  return digits.length===11&&/^[78]/.test(digits)&&new Set(digits.slice(1)).size>1?'+7'+digits.slice(1):null;
 }
 if(kind!=='email'||!/^[\x00-\x7f]*$/.test(value))return null;
 const lower=value.toLowerCase(),parts=lower.split('@');
 if(parts.length!==2||/\s/.test(lower))return null;
 const [local,domain]=parts,labels=domain.split('.');
 if(!local||local.startsWith('.')||local.endsWith('.')||local.includes('..')||
  !/^[\w.!#$%&'*+/=?^`{|}~-]+$/.test(local)||labels.length<2||!/[a-z]/.test(labels.at(-1))||
  labels.some(label=>!label||label.startsWith('-')||label.endsWith('-')||!/^[a-z0-9-]+$/.test(label)))return null;
 return lower;
}
const keyOf=proof=>`${proof.kind}:${proof.value}`;

export async function verifyAmocrmOwnerSource(file,request){
 return new Promise((resolve,reject)=>{
  const child=spawn('python3',[path.join(ROOT,'scripts/migration/verify_amocrm_existing_contact_source.py'),'--source-csv',file],
   {cwd:ROOT,stdio:['pipe','pipe','ignore'],env:{...process.env,PYTHONDONTWRITEBYTECODE:'1'}});
  let output='',failed=false;
  const fail=()=>{failed=true;child.kill('SIGKILL');};
  const timer=setTimeout(fail,30000);
  child.stdout.on('data',part=>{output+=part.toString();if(Buffer.byteLength(output)>8*1024*1024)fail();});
  child.stdin.on('error',fail);
  child.on('error',()=>{clearTimeout(timer);reject(new Error('AMO_SOURCE_VERIFIER_UNAVAILABLE'));});
  child.on('close',code=>{clearTimeout(timer);try{
   requireThat(!failed&&code===0,'AMO_SOURCE_MISMATCH','Исходный CSV не прошёл проверку',409);
   const result=JSON.parse(output);resolve(result);
  }catch{reject(new DomainError('AMO_SOURCE_MISMATCH','Исходный CSV не прошёл проверку',409));}});
  child.stdin.end(JSON.stringify({networkId:request.networkId,mappingVersion:request.mappingVersion,
   sourceSystem:request.sourceSystem,sourceTenant:request.sourceTenant,sourceFileSha256:AMO_OWNER_SOURCE_SHA,records:request.records}));
 });
}

function validateProof(proof,r){
 requireThat(proof?.version===AMO_OWNER_VERSION&&proof.sourceFileSha256===AMO_OWNER_SOURCE_SHA&&
  Array.isArray(proof.selected)&&proof.selected.length===r.records.length&&Array.isArray(proof.cohort)&&proof.cohort.length<LIMIT,
  'AMO_SOURCE_MISMATCH','Исходный CSV не прошёл проверку',409);
 for(const item of [...proof.selected,...proof.cohort])requireThat(item&&typeof item.externalId==='string'&&/^\d+$/.test(item.externalId)&&
  typeof item.sourceClientKey==='string'&&item.sourceClientKey.length<=200&&
  ['phone','email'].includes(item.kind)&&item.value===amoOwnerContact(item.kind,item.value),
  'AMO_SOURCE_MISMATCH','Исходный контакт не прошёл проверку',409);
 const groups=new Set(proof.selected.map(item=>item.sourceClientKey).filter(Boolean));
 requireThat(new Set(proof.cohort.map(item=>item.externalId)).size===proof.cohort.length&&
  proof.cohort.every(item=>groups.has(item.sourceClientKey))&&proof.selected.every((item,index)=>
   item.externalId===r.records[index].externalId&&item.sourceRowSha256===r.records[index].data.source_row_sha256&&
   (!item.sourceClientKey||proof.cohort.some(other=>other.externalId===item.externalId&&keyOf(other)===keyOf(item)&&other.sourceClientKey===item.sourceClientKey))),
  'AMO_SOURCE_MISMATCH','Состав исходных строк не совпал',409);
}

async function tryLocks(tx,keys){
 for(const key of [...new Set(keys)].sort()){
  const result=await tx.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS locked',[key]);
  if(result.rows[0]?.locked!==true)changed();
 }
}
async function shareRow(tx,handle,recordId){
 const module=tx.module(handle);
 const result=await tx.query(`SELECT id FROM ${identifier(module.table)} WHERE id=$1 AND rel_module=$2 AND rel_namespace=$3 AND deleted_at IS NULL FOR SHARE NOWAIT`,
  [recordId,String(module.moduleID),String(tx.registry.namespaceID)]);
 if(result.rowCount!==1)changed();
 return tx.get(handle,recordId);
}
async function relevantContacts(tx,keys){
 const rows=await tx.list('client_contacts',{limit:LIMIT});
 requireThat(rows.length<LIMIT,'AMO_IDENTITY_LIMIT','Проверка контактов превышает безопасный предел',409);
 requireThat(![...keys].some(key=>key.startsWith('email:'))||!rows.some(row=>row.kind==='email'&&row.active===true&&
  typeof row.normalized_value==='string'&&!/^[\x00-\x7f]*$/.test(row.normalized_value)),
  'AMO_EMAIL_REVIEW_REQUIRED','Не-ASCII контакты требуют отдельной проверки',409);
 return rows.filter(row=>keys.has(`${row.kind}:${amoOwnerContact(row.kind,row.normalized_value)}`)).sort((a,b)=>a.recordID.localeCompare(b.recordID));
}
const contactSnapshot=rows=>rows.map(row=>({id:row.recordID,revision:row.revision,clientId:row.client_id,
 active:row.active===true,keyHash:digest([row.kind,amoOwnerContact(row.kind,row.normalized_value)])}));

/** Only called by the pinned WF27 version after owned attachment SHA + JSON
 * packet verification. No proof contact values leave this transaction. */
export async function guardAmocrmExistingContactOwners(tx,actor,r,{files,verifySource=verifyAmocrmOwnerSource}={}){
 requireThat(r.mappingVersion===AMO_OWNER_VERSION&&tx.networkId===NETWORK&&r.networkId===NETWORK&&actor.networkId===NETWORK&&
  r.sourceSystem==='amocrm'&&r.sourceTenant===TENANT&&['preview','apply'].includes(r.mode)&&
  Array.isArray(r.records)&&r.records.length>0&&r.records.length<=1000&&
  r.records.every(row=>row?.module==='leads'&&id(row.data?.client_id)&&row.data.branch_id===BRANCH&&
   row.data.source_company_yclients_id==='710247'&&row.data.source_file_sha256===AMO_OWNER_SOURCE_SHA),
  'AMO_OWNER_CONTEXT_INVALID','Контекст сопоставления заявок не подтверждён',409);
 requireBranch(actor,BRANCH);
 requireThat(tx.module('client_contacts').table===CONTACT_TABLE,'AMO_CONTACT_TABLE_REQUIRED','Для проверки нужна отдельная таблица контактов',503);
 const sourceIds=r.sourceFileIds.filter(sourceId=>r.checksums[sourceId]===AMO_OWNER_SOURCE_SHA);
 requireThat(sourceIds.length===1&&files instanceof Map&&typeof files.get(sourceIds[0])==='string',
  'AMO_SOURCE_ATTACHMENT_REQUIRED','Нужен закреплённый исходный CSV',409);
 const file=files.get(sourceIds[0]);
 let regular=false;try{regular=fs.statSync(file).isFile();}catch{/* sanitized below */}
 requireThat(regular,'AMO_SOURCE_ATTACHMENT_REQUIRED','Исходный CSV недоступен',409);
 const proof=await verifySource(file,r);validateProof(proof,r);
 const keys=new Set([...proof.selected,...proof.cohort].map(keyOf));
 await tryLocks(tx,[...keys].map(key=>`contact:${tx.networkId}:${key}`));
 const observed=await relevantContacts(tx,keys),observedSnapshot=contactSnapshot(observed);
 const clientIds=[...new Set(observed.map(row=>row.client_id))].sort();
 requireThat(clientIds.every(id),'AMO_CONTACT_OWNER_INVALID','Контакт не имеет корректного владельца',409);
 await tryLocks(tx,clientIds.map(clientId=>`client:${tx.networkId}:${clientId}`));
 // WF01's source client import holds this key before contacts; use try-locks
 // here so the inverse order never waits. These are guards, not new mappings.
 const groups=[...new Set(proof.selected.map(item=>item.sourceClientKey).filter(Boolean))].sort();
 await tryLocks(tx,groups.map(group=>`external:${tx.networkId}:amocrm:${TENANT}:clients:yc-client-id-from-amo:${group}`));
 await tx.query(`LOCK TABLE ${identifier(CONTACT_TABLE)} IN SHARE MODE NOWAIT`);
 const contacts=await relevantContacts(tx,keys);
 if(digest(contactSnapshot(contacts))!==digest(observedSnapshot))changed();
 const clients=new Map();
 for(const clientId of clientIds){const client=await shareRow(tx,'clients',clientId);requireRecord(actor,client);clients.set(clientId,client);}
 for(const contact of contacts){const locked=await shareRow(tx,'client_contacts',contact.recordID);if(digest(contactSnapshot([locked]))!==digest(contactSnapshot([contact])))changed();}
 const owners=new Map();
 for(const contact of contacts){
  const client=clients.get(contact.client_id);
  if(contact.active!==true||client?.active!==true||client.merged_into_id)continue;
  const key=`${contact.kind}:${amoOwnerContact(contact.kind,contact.normalized_value)}`;
  if(!owners.has(key))owners.set(key,new Set());owners.get(key).add(client.recordID);
 }
 const groupOwners=new Map();
 for(const item of proof.cohort){const found=owners.get(keyOf(item));if(found?.size===1){
  if(!groupOwners.has(item.sourceClientKey))groupOwners.set(item.sourceClientKey,new Set());
  groupOwners.get(item.sourceClientKey).add([...found][0]);
 }}
 const mappingState=[];
 for(const group of groups){
  requireThat((groupOwners.get(group)?.size??0)<=1,'AMO_SOURCE_CLIENT_CONFLICT','Исходная группа клиентов сопоставлена противоречиво',409);
  const mappings=await tx.list('external_ids',{where:{source_system:'amocrm',source_tenant:TENANT,entity_kind:'clients',external_id:`yc-client-id-from-amo:${group}`},limit:2});
  requireThat(mappings.length<=1,'AMO_SOURCE_CLIENT_CONFLICT','Существующее сопоставление противоречиво',409);
  for(const mapping of mappings){const locked=await shareRow(tx,'external_ids',mapping.recordID);
   requireThat(locked.target_module==='clients'&&groupOwners.get(group)?.has(locked.target_record_id),
    'AMO_SOURCE_CLIENT_CONFLICT','Существующее сопоставление противоречиво',409);
   mappingState.push({id:locked.recordID,revision:locked.revision,targetId:locked.target_record_id});
  }
 }
 for(const [index,item]of proof.selected.entries()){
  const found=owners.get(keyOf(item));
  requireThat(found?.size===1&&found.has(r.records[index].data.client_id),'AMO_CONTACT_OWNER_CHANGED','Контакт не имеет одного подтверждённого владельца',409);
 }
 const referenceState=[];
 const references=[['branches',BRANCH],...r.records.flatMap(row=>[['lifecycle_states',row.data.stage_id],['channels',row.data.source_id]])];
 for(const key of [...new Set(references.map(([handle,recordId])=>`${handle}:${recordId}`))].sort()){
  const [handle,recordId]=key.split(':');requireThat(id(recordId),'INVALID_ID','Некорректная ссылка импорта');
  const record=await shareRow(tx,handle,recordId);requireRecord(actor,record);referenceState.push({module:handle,id:recordId,revision:record.revision});
 }
 return{version:AMO_OWNER_VERSION,sourceProofHash:digest(proof),contacts:observedSnapshot,
  clients:[...clients.values()].map(client=>({id:client.recordID,revision:client.revision,active:client.active,mergedIntoId:client.merged_into_id??null})),
  mappings:mappingState,references:referenceState};
}
