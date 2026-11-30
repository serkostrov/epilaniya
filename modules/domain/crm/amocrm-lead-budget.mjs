import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {ROOT} from '../config.mjs';
import {requireThat} from '../errors.mjs';
import {filterRecords,requireRecord} from '../access/auth.mjs';
import {digest,identifier} from '../store.mjs';

const HASH=/^[a-f0-9]{64}$/;
const ID=/^[1-9][0-9]{0,18}$/;
const ORDINAL=/^[1-9][0-9]{0,9}$/;
const MONEY=/^(0|[1-9][0-9]{0,14})$/;

function canonicalId(value){
 return typeof value==='string'&&ID.test(value)&&BigInt(value)<=9223372036854775807n;
}

function validate(request,networkId){
 requireThat(request?.networkId===networkId,'NETWORK_FORBIDDEN','Нет доступа к сети',403);
 requireThat(['preview','apply'].includes(request.mode),'INVALID_MODE','Выберите проверку или применение',422);
 requireThat(typeof request.sourceTenant==='string'&&request.sourceTenant.trim().length>0&&request.sourceTenant.length<=240,
  'SOURCE_TENANT_REQUIRED','Укажите аккаунт исходной заявки',422);
 requireThat(canonicalId(request.sourceFileId)&&HASH.test(request.sourceFileSha256??''),
  'SOURCE_FILE_REQUIRED','Укажите проверенный CSV-файл',422);
 requireThat(Array.isArray(request.budgetUpdates)&&request.budgetUpdates.length>=1&&request.budgetUpdates.length<=100,
  'BUDGET_UPDATES_REQUIRED','Укажите от 1 до 100 заявок',422);
 const leads=new Set(),sources=new Set(),ordinals=new Set();
 for(const item of request.budgetUpdates){
  requireThat(item&&typeof item==='object'&&!Array.isArray(item)&&Object.keys(item).every(key=>[
   'leadId','branchId','sourceRecordId','sourceCsvRecordOrdinal','sourceRowSha256','budgetMinor','expectedRevision'].includes(key)),
   'BUDGET_ROW_INVALID','Недопустимая строка дополнения',422);
  requireThat(canonicalId(item.leadId)&&canonicalId(item.branchId)&&canonicalId(item.sourceRecordId)&&typeof item.sourceCsvRecordOrdinal==='string'&&ORDINAL.test(item.sourceCsvRecordOrdinal)&&BigInt(item.sourceCsvRecordOrdinal)>=2n&&HASH.test(item.sourceRowSha256??'')&&MONEY.test(item.budgetMinor??'')&&Number.isSafeInteger(item.expectedRevision)&&item.expectedRevision>0,
   'BUDGET_ROW_INVALID','Недопустимая строка дополнения',422);
  requireThat(!leads.has(item.leadId)&&!sources.has(item.sourceRecordId)&&!ordinals.has(item.sourceCsvRecordOrdinal),
   'BUDGET_ROW_DUPLICATE','Строка дополнения повторяется',422);
  leads.add(item.leadId);sources.add(item.sourceRecordId);ordinals.add(item.sourceCsvRecordOrdinal);
 }
 if(request.mode==='apply')requireThat(request.confirm===true&&HASH.test(request.previewHash??'')&&typeof request.backupReference==='string'&&request.backupReference.trim().length>0,
  'BUDGET_APPROVAL_REQUIRED','Нужны проверка, подтверждение и резервная копия',422);
 if(request.mode==='apply'){
  const prefix=path.join(ROOT,'.runtime/backups')+path.sep;
  requireThat(request.backupReference.startsWith(prefix)&&/^[0-9]{8}T[0-9]{6}Z$/.test(request.backupReference.slice(prefix.length)),
   'BUDGET_BACKUP_REFERENCE_INVALID','Укажите резервную копию этого проекта',422);
 }
}

export async function verifyAmocrmBudgetSource(tx,actor,request){
 const id=request.sourceFileId;
 const attachment=(await tx.query('SELECT * FROM compose_attachment WHERE id=$1 AND rel_namespace=$2 AND deleted_at IS NULL FOR SHARE',
  [id,String(tx.registry.namespaceID)])).rows[0];
 requireThat(attachment?.kind==='record'&&(actor.superuser||String(attachment.rel_owner)===actor.id),
  'SOURCE_FILE_FORBIDDEN','Исходный CSV-файл недоступен',403);
 const storageRoot=fs.realpathSync(path.join(ROOT,'.runtime/storage/compose'))+path.sep;
 let file;
 try{file=fs.realpathSync(attachment.url);}catch{requireThat(false,'SOURCE_FILE_NOT_FOUND','Исходный CSV-файл недоступен',422);}
 requireThat(file.startsWith(storageRoot)&&fs.statSync(file).isFile()&&fs.statSync(file).size<=32*1024*1024,
  'SOURCE_FILE_FORBIDDEN','Недопустимый CSV-файл',403);
 const program=path.join(ROOT,'scripts/migration/verify_amocrm_budget_source.py');
 const result=await new Promise((resolve,reject)=>{
  const child=spawn('python3',[program,'--source-csv',file],{cwd:ROOT,stdio:['pipe','pipe','pipe']});
  let out='',tooLarge=false;
  const timer=setTimeout(()=>child.kill('SIGKILL'),30000);
  child.stdout.on('data',part=>{out+=part.toString();if(out.length>4096){tooLarge=true;child.kill('SIGKILL');}});
  child.stderr.on('data',()=>{});
  child.stdin.on('error',error=>{if(error.code!=='EPIPE')reject(error);});
  child.on('error',reject);
  child.on('close',code=>{clearTimeout(timer);if(tooLarge)return reject(new Error('BUDGET_SOURCE_VERIFIER_OUTPUT_LIMIT'));try{
   const response=JSON.parse(out);resolve({code,response});
  }catch{reject(new Error('BUDGET_SOURCE_VERIFIER_FAILED'));}});
  child.stdin.end(JSON.stringify({sourceFileSha256:request.sourceFileSha256,budgetUpdates:request.budgetUpdates}));
 });
 requireThat(result.code===0&&result.response?.ok===true&&result.response.verified===request.budgetUpdates.length&&result.response.sourceFileSha256===request.sourceFileSha256,
  'BUDGET_SOURCE_MISMATCH','CSV-файл или суммы заявок не совпали с источником',409);
}

/** WF-35 supplements only one protected informational field on existing leads. */
export async function supplementAmocrmLeadBudgets(tx,actor,request,{verifySource=verifyAmocrmBudgetSource}={}){
 validate(request,tx.networkId);
 const module=tx.module('leads');
 requireThat(module.fields?.some(field=>field.name==='source_planned_budget_minor'&&field.fieldID),
  'BUDGET_FIELD_NOT_PROVISIONED','Поле планового бюджета ещё не настроено',503);
 await verifySource(tx,actor,request);
 await tx.lock(`amocrm-budget:${tx.networkId}:${request.sourceTenant}:${request.sourceFileSha256}`);
 const state=[];
 for(const item of request.budgetUpdates){
  const lead=await tx.get('leads',item.leadId,{lock:request.mode==='apply'});
  requireRecord(actor,lead);
  requireThat(filterRecords(actor,'leads',[lead]).length===1,'ROLE_FORBIDDEN','Нет доступа к заявке',403);
  requireThat(lead.branch_id===item.branchId,'BUDGET_LEAD_BRANCH_MISMATCH','Филиал заявки изменён после исходного импорта',409);
  const branch=await tx.get('branches',item.branchId);
  requireRecord(actor,branch);
  requireThat(branch.code===`YC-${lead.source_company_yclients_id}`,
   'BUDGET_LEAD_BRANCH_MISMATCH','Филиал заявки не соответствует исходному филиалу',409);
  requireThat(lead.origin==='import'&&lead.source_system==='amocrm'&&lead.source_tenant===request.sourceTenant&&lead.source_record_id===item.sourceRecordId&&lead.source_csv_record_ordinal===item.sourceCsvRecordOrdinal&&lead.source_row_sha256===item.sourceRowSha256&&lead.source_file_sha256===request.sourceFileSha256,
   'BUDGET_LEAD_PROVENANCE_MISMATCH','Заявка не соответствует исходной строке',409);
  const current=lead.source_planned_budget_minor;
  requireThat(current===undefined||current===item.budgetMinor,'BUDGET_ALREADY_DIFFERS','В заявке уже указана другая исходная сумма',409);
  requireThat(lead.revision===item.expectedRevision||current===item.budgetMinor,
   'REVISION_CONFLICT','Заявка уже изменена; повторите проверку',409);
  state.push({leadId:item.leadId,revision:lead.revision,current:current??null});
 }
 const previewHash=digest({networkId:tx.networkId,sourceTenant:request.sourceTenant,sourceFileSha256:request.sourceFileSha256,budgetUpdates:request.budgetUpdates,state});
 const skipped=state.filter((row,index)=>row.current===request.budgetUpdates[index].budgetMinor).length;
 if(request.mode==='preview')return{previewHash,verified:state.length,planned:state.length-skipped,skipped,applied:0};
 requireThat(request.previewHash===previewHash,'BUDGET_PREVIEW_CHANGED','Состояние заявок изменилось после проверки',409);
 let applied=0;
 for(const [index,item] of request.budgetUpdates.entries()){
  if(state[index].current===item.budgetMinor)continue;
  const updated=await tx.query(`UPDATE ${identifier(module.table)} SET "values"=jsonb_set("values",'{source_planned_budget_minor}',$1::jsonb,true),revision=revision+1,updated_at=now(),updated_by=$2 WHERE id=$3 AND rel_module=$4 AND rel_namespace=$5 AND revision=$6 AND deleted_at IS NULL AND "values"->'source_planned_budget_minor' IS NULL RETURNING revision`,[
   JSON.stringify([item.budgetMinor]),actor.id,item.leadId,String(module.moduleID),String(tx.registry.namespaceID),item.expectedRevision,
  ]);
  requireThat(updated.rowCount===1,'REVISION_CONFLICT','Заявка уже изменена; повторите проверку',409);
  await tx.audit('leads',item.leadId,'source_budget_supplement',
   {revision:item.expectedRevision,source_planned_budget_minor:null},
   {revision:item.expectedRevision+1,source_planned_budget_minor:item.budgetMinor,source_file_sha256:request.sourceFileSha256,source_row_sha256:item.sourceRowSha256},
   'Бюджет сделки сверён с исходным CSV');
  applied++;
 }
 return{previewHash,verified:state.length,planned:state.length-skipped,skipped,applied,backupReference:request.backupReference};
}
