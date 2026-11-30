import {requireThat} from '../errors.mjs';
import {filterRecords,requireRecord,readPolicy} from '../access/auth.mjs';
import {identifier} from '../store.mjs';
import {readRecord} from '../read-query.mjs';
import {normalizeLegacyCorrection} from './legacy-correction.mjs';

const HASH=/^[a-f0-9]{64}$/;
const PHONE=/^7[0-9]{10}$/;
const EVIDENCE=new Set(['UNIQUE_PHONE','EXACT_PHONE_AND_NAME','VISIT_ONLY_UNIQUE_PHONE']);
const SOURCE_TENANTS=new Set(['641454','705004','710247','1039752']);
const proofFields=new Set(['sourceKey','clientSourceKey','sourceTenant','expectedPhone','evidence','matchNameTokens','expectedBranchCode']);
const valueAt=(alias,field)=>`${alias}."values"->'${field}'->>0`;

function normalizedPhone(value){
 const raw=typeof value==='number'&&Number.isSafeInteger(value)?String(value):value;
 if(typeof raw!=='string'||!/^\+?[0-9\s().-]+$/.test(raw.trim()))return null;
 const digits=raw.replace(/[^0-9]/g,'');
 if(digits.length!==11||!['7','8'].includes(digits[0])||new Set(digits.slice(1)).size===1)return null;
 return `7${digits.slice(1)}`;
}

function nameTokens(value){
 return typeof value==='string'?(value.toLowerCase().replaceAll('ё','е').match(/[а-яa-z]+/g)??[]).sort():[];
}

function sameTokens(left,right){return left.length===right.length&&left.every((token,index)=>token===right[index]);}

function sourceVisit(value){
 if(typeof value==='string')try{value=JSON.parse(value);}catch{return null;}
 return value&&typeof value==='object'&&!Array.isArray(value)?value:null;
}

function validateMatchEvidence(value,patch){
 if(value===undefined)return null;
 const valid=value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).every(key=>proofFields.has(key))&&
  patch&&typeof patch==='object'&&!Array.isArray(patch)&&Object.keys(patch).length===1&&
  typeof patch.clientId==='string'&&HASH.test(value.sourceKey??'')&&HASH.test(value.clientSourceKey??'')&&
  SOURCE_TENANTS.has(value.sourceTenant)&&value.expectedBranchCode===`YC-${value.sourceTenant}`&&
  PHONE.test(value.expectedPhone??'')&&normalizedPhone(value.expectedPhone)===value.expectedPhone&&
  EVIDENCE.has(value.evidence);
 requireThat(valid,'MATCH_EVIDENCE_INVALID','Некорректное подтверждение сопоставления',422);
 const tokens=value.matchNameTokens;
 if(value.evidence==='EXACT_PHONE_AND_NAME'){
  requireThat(Array.isArray(tokens)&&tokens.length>=2&&tokens.length<=20&&
   tokens.every(token=>typeof token==='string'&&token.length<=80&&/^[а-яa-z]+$/.test(token))&&
   sameTokens(tokens,[...tokens].sort()),'MATCH_EVIDENCE_INVALID','Некорректное подтверждение сопоставления',422);
 }else requireThat(tokens===undefined||Array.isArray(tokens)&&tokens.length===0,
  'MATCH_EVIDENCE_INVALID','Некорректное подтверждение сопоставления',422);
 return value;
}

async function lockMatchIdentityTables(tx){
 // SHARE conflicts with the ROW EXCLUSIVE lock of ordinary INSERT/UPDATE/DELETE.
 // Lock physical tables once in a stable order, including the shared native table
 // that holds both clients and branches. The archive visit itself is row-locked.
 const tables=[...new Set(['networks','branches','clients','client_contacts','external_ids']
  .map(handle=>tx.module(handle).table))].sort();
 await tx.query(`LOCK TABLE ${tables.map(identifier).join(', ')} IN SHARE MODE`);
}

async function mappedTargets(tx,{entityKind,sourceTenant,externalId}){
 const module=tx.module('external_ids');
 const result=await tx.query(`SELECT ${valueAt('m','target_record_id')} AS target_id FROM ${identifier(module.table)} m WHERE m.rel_module=$1 AND m.rel_namespace=$2 AND m.deleted_at IS NULL AND ${valueAt('m','network_id')}=$3 AND ${valueAt('m','source_system')}='yclients' AND ${valueAt('m','entity_kind')}=$4 AND ${valueAt('m','target_module')}=$4 AND ${valueAt('m','external_id')}=$5 ${sourceTenant===null?'':`AND ${valueAt('m','source_tenant')}=$6`}`,
  [String(module.moduleID),String(tx.registry.namespaceID),tx.networkId,entityKind,externalId,...(sourceTenant===null?[]:[sourceTenant])]);
 return result.rows.map(row=>row.target_id);
}

async function activeBranchIds(tx,code){
 const module=tx.module('branches');
 const result=await tx.query(`SELECT b.id::text AS branch_id FROM ${identifier(module.table)} b WHERE b.rel_module=$1 AND b.rel_namespace=$2 AND b.deleted_at IS NULL AND ${valueAt('b','network_id')}=$3 AND ${valueAt('b','code')}=$4 AND ${valueAt('b','active')} IN ('true','1')`,
  [String(module.moduleID),String(tx.registry.namespaceID),tx.networkId,code]);
 return result.rows.map(row=>row.branch_id);
}

async function phoneOwners(tx,number){
 const module=tx.module('client_contacts');
 const alternate=`8${number.slice(1)}`;
 const result=await tx.query(`SELECT ${valueAt('c','client_id')} AS client_id, ${valueAt('c','normalized_value')} AS normalized_value FROM ${identifier(module.table)} c WHERE c.rel_module=$1 AND c.rel_namespace=$2 AND c.deleted_at IS NULL AND ${valueAt('c','network_id')}=$3 AND ${valueAt('c','kind')}='phone' AND ${valueAt('c','active')} IN ('true','1') AND regexp_replace(${valueAt('c','normalized_value')},'[^0-9]','','g')=ANY($4::text[])`,
  [String(module.moduleID),String(tx.registry.namespaceID),tx.networkId,[number,alternate]]);
 requireThat(result.rows.every(row=>normalizedPhone(row.normalized_value)===number&&/^\d+$/.test(row.client_id??'')),
  'MATCH_IDENTITY_DRIFT','Данные сопоставления изменились',409);
 return new Set(result.rows.map(row=>row.client_id));
}

async function verifyMatchEvidence(tx,before,client,proof){
 const network=await tx.get('networks',tx.networkId,{optional:true,scope:false});
 requireThat(network&&network.recordID===tx.networkId&&network.active===true,
  'MATCH_IDENTITY_DRIFT','Данные сопоставления изменились',409);
 requireThat(before.source_key===proof.sourceKey&&before.client_source_key===proof.clientSourceKey&&
  before.review_state==='client_candidate'&&before.operator_correction_json?.clientId==null&&
  client.network_id===tx.networkId&&client.active===true&&!client.merged_into_id,
  'MATCH_IDENTITY_DRIFT','Данные сопоставления изменились',409);
 const source=sourceVisit(before.source_visit_json);
 requireThat(source&&normalizedPhone(source.phone)===proof.expectedPhone,
  'MATCH_IDENTITY_DRIFT','Данные сопоставления изменились',409);
 const branch=await tx.get('branches',before.branch_id,{optional:true,scope:false});
 requireThat(branch&&branch.network_id===tx.networkId&&branch.code===proof.expectedBranchCode&&branch.active===true,
  'MATCH_IDENTITY_DRIFT','Данные сопоставления изменились',409);
 const branches=await activeBranchIds(tx,proof.expectedBranchCode);
 requireThat(branches.length===1&&branches[0]===before.branch_id,
  'MATCH_IDENTITY_DRIFT','Данные сопоставления изменились',409);
 const branchMap=await mappedTargets(tx,{entityKind:'branches',sourceTenant:null,externalId:proof.sourceTenant});
 const visitMap=await mappedTargets(tx,{entityKind:'legacy_visits',sourceTenant:proof.sourceTenant,externalId:proof.sourceKey});
 const clientMap=await mappedTargets(tx,{entityKind:'clients',sourceTenant:proof.sourceTenant,externalId:proof.clientSourceKey});
 requireThat(branchMap.length===1&&branchMap[0]===before.branch_id&&
  visitMap.length===1&&visitMap[0]===before.recordID&&
  clientMap.length===1&&clientMap[0]===client.recordID,
  'MATCH_IDENTITY_DRIFT','Данные сопоставления изменились',409);
 if(proof.evidence==='EXACT_PHONE_AND_NAME'){
  // Shared source phones were not necessarily imported as CRM contacts; the
  // source-file plan resolves their source-row uniqueness. Pin both live row
  // representations and the mapped target name to that plan's exact tokens.
  requireThat(sameTokens(nameTokens(source.client_name),proof.matchNameTokens)&&
   sameTokens(nameTokens(before.client_name),proof.matchNameTokens)&&
   sameTokens(nameTokens(client.full_name),proof.matchNameTokens),
   'MATCH_IDENTITY_DRIFT','Данные сопоставления изменились',409);
 }else{
  const owners=await phoneOwners(tx,proof.expectedPhone);
  requireThat(owners.size===1&&owners.has(client.recordID),
   'MATCH_IDENTITY_DRIFT','Данные сопоставления изменились',409);
 }
}

/** WF-34 changes only the correction JSON key, without decoding/re-encoding
 * imported values such as source_visit_json and source hashes. */
export async function correctLegacyVisit(tx,actor,request){
 const {networkId,legacyVisitId,expectedRevision,reason,patch}=request;
 requireThat(String(networkId)===tx.networkId,'NETWORK_FORBIDDEN','Нет доступа к сети',403);
 requireThat(typeof legacyVisitId==='string'&&/^\d{1,20}$/.test(legacyVisitId)&&BigInt(legacyVisitId)>0n&&BigInt(legacyVisitId)<=9223372036854775807n&&BigInt(legacyVisitId).toString()===legacyVisitId,'INVALID_ID','Укажите запись',422);
 requireThat(Number.isSafeInteger(expectedRevision)&&expectedRevision>0,'REVISION_REQUIRED','Передайте версию записи',422);
 requireThat(typeof reason==='string'&&reason.trim().length>0&&reason.length<=1000,'REASON_REQUIRED','Укажите причину корректировки',422);
 const proof=validateMatchEvidence(request.matchEvidence,patch);
 const before=await tx.get('legacy_visits',legacyVisitId,{lock:true});
 requireRecord(actor,before);
 requireThat(!before.visit_id,'VISIT_CARD_CHANGED','Откройте актуальную карточку записи в журнале',409,{visitId:before.visit_id});
 requireThat(filterRecords(actor,'legacy_visits',[before]).length===1,'ROLE_FORBIDDEN','Нет права читать запись',403);
 requireThat(before.revision===expectedRevision,'REVISION_CONFLICT','Запись уже изменена; обновите данные',409,{expected:expectedRevision,actual:before.revision});
 const correction=normalizeLegacyCorrection(before.operator_correction_json??{},patch);
 // An unchanged hidden link is not a new assignment. Explicit client edits
 // remain subject to the full current client checks and match evidence.
 if(Object.hasOwn(patch,'clientId')||Object.hasOwn(patch,'clientName')&&before.operator_correction_json?.clientId){
  if(proof)await lockMatchIdentityTables(tx);
  const ids=new Set([before.operator_correction_json?.clientId,correction.clientId].filter(Boolean));
  for(const id of ids){
   const isOldUnlink=id===before.operator_correction_json?.clientId&&patch.clientId===null;
   if(isOldUnlink)readPolicy(actor,'clients');
   const client=await tx.get('clients',id,{optional:isOldUnlink});
   if(!client&&isOldUnlink)continue;
   requireRecord(actor,client);
   requireThat(filterRecords(actor,'clients',[client]).length===1,'ROLE_FORBIDDEN','Нет права читать клиента',403);
   if(proof&&id===correction.clientId)await verifyMatchEvidence(tx,before,client,proof);
  }
 }
 const module=tx.module('legacy_visits');
 const saved=await tx.query(`UPDATE ${identifier(module.table)} SET "values"=jsonb_set("values",'{operator_correction_json}',$1::jsonb,true),revision=revision+1,updated_at=now(),updated_by=$2 WHERE id=$3 AND rel_module=$4 AND rel_namespace=$5 AND revision=$6 AND deleted_at IS NULL RETURNING revision`,[
  JSON.stringify([JSON.stringify(correction)]),actor.id,legacyVisitId,String(module.moduleID),String(tx.registry.namespaceID),expectedRevision,
 ]);
 requireThat(saved.rowCount===1,'REVISION_CONFLICT','Запись уже изменена; обновите данные',409);
 await tx.audit('legacy_visits',legacyVisitId,'operator_correct',
  {revision:before.revision,operator_correction_json:before.operator_correction_json??{}},
  {revision:expectedRevision+1,operator_correction_json:correction},reason);
 return {legacyVisit:await readRecord(tx,actor,'legacy_visits',legacyVisitId)};
}
