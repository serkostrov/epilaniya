import path from 'node:path';
import {spawn} from 'node:child_process';
import {ROOT} from '../config.mjs';
import {authorizeCommand,requireBranch,requireRecord} from '../access/auth.mjs';
import {requireThat} from '../errors.mjs';
import {digest} from '../store.mjs';
import {pipelineCode} from './lead-pipeline-scope.mjs';
import {planAmocrmStageMerge} from './amocrm-stage-merge.mjs';

export const AMO_SYNC_VERSION='amocrm-leads-v2';
const TENANT='epilaniya:amocrm:main';
const HASH=/^[a-f0-9]{64}$/;
const names=value=>String(value??'').toLocaleLowerCase('ru').replaceAll('ё','е').trim().replace(/\s+/g,' ');
const person=value=>(String(value??'').toLowerCase().replaceAll('ё','е').match(/[а-яa-z]+/g)??[]).sort().join(' ');
const phone=value=>{
  if(typeof value!=='string'||!/^\+?[\d\s().-]+$/.test(value.trim()))return null;
  const digits=value.replace(/\D/g,'');
  return /^[78]\d{10}$/.test(digits)&&new Set(digits.slice(1)).size>1?'+7'+digits.slice(1):null;
};
const BRANCHES={
  'Ворошиловский':'641454','Epilaniya Ворошиловский':'641454',
  'Кировский':'705004','Epilaniya Кировский':'705004',
  'Красноармейский':'710247','Epilaniya Красноармейский':'710247',
  'Дзержинский':'1039752','Epilaniya Дзержинский':'1039752',
};
const json=value=>typeof value==='string'?JSON.parse(value):value;

export async function readAmocrmSyncSource(file,sourceFileSha256,records,{spawnVerifier=spawn}={}){
  return new Promise((resolve,reject)=>{
    const child=spawnVerifier('python3',[path.join(ROOT,'scripts/migration/verify_amocrm_sync_source.py'),file],
      {cwd:ROOT,stdio:['pipe','pipe','ignore'],env:{...process.env,PYTHONDONTWRITEBYTECODE:'1'}});
    let output='',failed=false;
    const fail=()=>{failed=true;child.kill('SIGKILL');};
    const timer=setTimeout(fail,30000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data',part=>{output+=part;if(Buffer.byteLength(output)>4*1024*1024)fail();});
    child.stdin.on('error',fail);
    child.on('error',()=>{clearTimeout(timer);reject(new Error('AMO_SOURCE_VERIFIER_UNAVAILABLE'));});
    child.on('close',code=>{clearTimeout(timer);try{
      const parsed=JSON.parse(output);
      requireThat(!failed&&code===0&&parsed.ok===true&&parsed.rows?.length===records.length,
        'AMO_SOURCE_MISMATCH','Исходный CSV не прошёл проверку',409);
      resolve(parsed.rows);
    }catch{reject(new Error('AMO_SOURCE_MISMATCH'));}});
    child.stdin.end(JSON.stringify({sourceFileSha256,rows:records.map(row=>({
      sourceRecordId:row.externalId,...row.data,
    }))}));
  });
}

async function localStageHistory(tx,lead){
  const events=await tx.list('audit_events',{where:{entity_kind:'leads',record_id:lead.recordID},limit:100000});
  requireThat(events.length<100000,'AMO_HISTORY_LIMIT','Историю заявки нужно проверить отдельно',409);
  return events.some(event=>{
    if(event.action_code==='amocrm_source_sync')return false;
    const before=json(event.before_json),after=json(event.after_json);
    return before?.stage_id&&after?.stage_id&&before.stage_id!==after.stage_id;
  });
}

async function verifyClient(tx,actor,client,source,contacts){
  requireRecord(actor,client);
  requireThat(client.active&&!client.merged_into_id,'AMO_CLIENT_NOT_ACTIVE','Клиент отсутствует или объединён',409);
  const aliases=source.clientYclientsId&&/^\d+$/.test(source.clientYclientsId)
    ?await tx.list('external_ids',{where:{source_system:'amocrm',source_tenant:TENANT,
      entity_kind:'clients',external_id:`yc-client-id-from-amo:${source.clientYclientsId}`},limit:2}):[];
  requireThat(aliases.length<=1,'AMO_CLIENT_MAPPING_CONFLICT','Неоднозначный исходный клиент',409);
  if(aliases.length){
    requireThat(aliases[0].target_module==='clients'&&aliases[0].target_record_id===client.recordID,
      'AMO_CLIENT_MAPPING_CONFLICT','Исходный клиент связан с другой карточкой',409);
    return {method:'existing_source_alias',aliasId:aliases[0].recordID,aliasRevision:aliases[0].revision};
  }
  const numbers=[...new Set(source.phones.map(phone).filter(Boolean))];
  requireThat(numbers.length===1&&source.phones.every(raw=>phone(raw)===numbers[0])&&
    person(source.fullName).split(' ').length>=2&&person(client.full_name)===person(source.fullName),
    'AMO_CLIENT_REVIEW_REQUIRED','Клиент требует проверки по исходному ID или полному имени и телефону',409);
  const owners=contacts.filter(row=>row.active===true&&row.kind==='phone'&&phone(row.normalized_value)===numbers[0]);
  requireThat(owners.length===1&&owners[0].client_id===client.recordID,'AMO_CLIENT_CONTACT_CONFLICT',
    'Телефон не имеет одного подтверждённого владельца',409);
  return {method:'unique_full_name_and_phone',contactId:owners[0].recordID,contactRevision:owners[0].revision};
}

/** Called only after WF-27 validates owned attachments and the exact JSON packet.
 * Every change remains inside its native workflow transaction and receipt. */
export async function syncAmocrmLeads(tx,actor,r,{files,readSource=readAmocrmSyncSource}={}){
  authorizeCommand(actor,'WF-27');
  requireThat(actor.superuser===true,'ROLE_FORBIDDEN','Перенос доступен администратору миграции',403);
  requireThat(r.networkId===tx.networkId&&actor.networkId===tx.networkId,'NETWORK_FORBIDDEN','Неверная сеть',403);
  for(const [handle,names] of Object.entries({leads:['source_sync_json'],
    lifecycle_states:['pipeline_code','pipeline_name','source_pipeline_id','source_status_id']})){
    const fields=tx.module(handle).fields??[];
    requireThat(names.every(name=>fields.some(field=>field.name===name&&/^[1-9]\d*$/.test(String(field.fieldID??'')))),
      'AMO_SCHEMA_NOT_READY','Схема двух воронок ещё не установлена',503);
  }
  requireThat(r.mappingVersion===AMO_SYNC_VERSION&&r.sourceSystem==='amocrm'&&r.sourceTenant===TENANT&&
    ['preview','apply'].includes(r.mode)&&Array.isArray(r.records)&&r.records.length>0&&r.records.length<=100&&
    r.records.every(row=>row.module==='amocrm_lead_sync'&&/^\d+$/.test(row.externalId??'')),
    'AMO_SYNC_CONTEXT_INVALID','Некорректный пакет переноса');
  requireThat(new Set(r.records.map(row=>row.externalId)).size===r.records.length,
    'AMO_SYNC_DUPLICATE','Сделка повторяется в пакете');
  await tx.lock(`import:${tx.networkId}:amocrm:${TENANT}`);
  const fileHashes=[...new Set(r.records.map(row=>row.data?.sourceFileSha256))];
  requireThat(fileHashes.length===1&&HASH.test(fileHashes[0]),'AMO_SOURCE_ATTACHMENT_REQUIRED','Нужен один проверенный CSV на пакет');
  const attachmentHashes=[...new Set(r.records.map(row=>row.data?.sourceAttachmentSha256??row.data?.sourceFileSha256))];
  requireThat(attachmentHashes.length===1&&HASH.test(attachmentHashes[0]),'AMO_SOURCE_ATTACHMENT_REQUIRED','Нужен один проверенный архив на пакет');
  const sourceFileId=r.sourceFileIds.filter(id=>r.checksums[id]===attachmentHashes[0]);
  requireThat(sourceFileId.length===1&&files instanceof Map&&files.has(sourceFileId[0]),
    'AMO_SOURCE_ATTACHMENT_REQUIRED','Исходный CSV не приложен');
  const sources=await readSource(files.get(sourceFileId[0]),fileHashes[0],r.records);
  requireThat(sources.length===r.records.length,'AMO_SOURCE_MISMATCH','Не совпал состав источника');
  // Same order as interactive create/transition: client mutexes precede pipeline.
  const contactKeys=[...new Set(sources.flatMap(source=>source.phones.map(phone).filter(Boolean)))].sort();
  for(const number of contactKeys)await tx.lock(`contact:${tx.networkId}:phone:${number}`);
  for(const id of [...new Set(r.records.map(row=>row.data.clientId))].sort())await tx.lock(`client:${tx.networkId}:${id}`);
  await tx.lock(`lead-pipeline:${tx.networkId}`);
  // Re-read after locks; a pre-lock contact snapshot must not establish identity.
  const contacts=await tx.list('client_contacts',{limit:100000});
  requireThat(contacts.length<100000,'AMO_IDENTITY_LIMIT','Нужна отдельная проверка объёма контактов',409);
  const stages=await tx.list('lifecycle_states',{where:{entity_kind:'lead'},limit:101});
  requireThat(stages.length<=100,'TOO_MANY_STAGES','Слишком много этапов');
  const channel=(await tx.list('channels',{where:{code:'amocrm_import',active:'true'},limit:2}));
  requireThat(channel.length===1,'AMO_CHANNEL_INVALID','Нужен единственный канал импорта amoCRM');
  const issues=[],plans=[];
  for(const [index,row] of r.records.entries()){
    const source=sources[index],input=row.data;
    try{
      requireThat(source.sourceRecordId===row.externalId&&source.sourceFileSha256===fileHashes[0]&&
        source.sourceRowSha256===input.sourceRowSha256&&source.sourceCsvRecordOrdinal===input.sourceCsvRecordOrdinal,
        'AMO_SOURCE_MISMATCH','Исходная строка изменилась',409);
      requireThat(source.updatedAtLocal>=source.createdAtLocal,'AMO_SOURCE_DATE_INVALID','Недопустимое время источника');
      requireThat(!['45370630','47219209'].includes(source.statusId),'AMO_UNSORTED_REVIEW_REQUIRED',
        'Неразобранное требует отдельного переноса исходного обращения',409);
      const target=stages.filter(stage=>stage.source_pipeline_id===source.pipelineId&&stage.source_status_id===source.statusId);
      requireThat(target.length===1&&target[0].active&&names(target[0].name)===names(source.stageName),
        'AMO_STAGE_MAPPING_MISMATCH','Нет точного сопоставления воронки и этапа',409);
      requireBranch(actor,input.branchId);
      const branch=await tx.get('branches',input.branchId);
      const sourceBranch=/^\d+$/.test(source.branchYclientsId)?source.branchYclientsId:BRANCHES[source.branchName];
      requireThat(sourceBranch&&branch.active&&branch.code===`YC-${sourceBranch}`&&
        (!BRANCHES[source.branchName]||BRANCHES[source.branchName]===sourceBranch),
        'AMO_BRANCH_MAPPING_MISMATCH','Филиал требует отдельной сверки',409);
      const client=await tx.get('clients',input.clientId);
      requireThat(client.revision===input.expectedClientRevision,'REVISION_CONFLICT','Клиент изменился после сверки',409);
      const identity=await verifyClient(tx,actor,client,source,contacts);
      const aliases=await tx.list('external_ids',{where:{source_system:'amocrm',source_tenant:TENANT,
        entity_kind:'leads',external_id:row.externalId},limit:2});
      const twins=await tx.list('leads',{where:{source_system:'amocrm',source_tenant:TENANT,
        source_record_id:row.externalId},limit:2});
      requireThat(aliases.length<=1&&twins.length<=1&&aliases.length===twins.length&&
        (!aliases.length||aliases[0].target_module==='leads'&&aliases[0].target_record_id===twins[0].recordID),
        'AMO_LEAD_MAPPING_CONFLICT','Исходная сделка связана неоднозначно',409);
      const lead=twins.length?await tx.get('leads',twins[0].recordID,{lock:r.mode==='apply'}):null;
      if(lead){
        requireRecord(actor,lead);
        requireThat(lead.revision===input.expectedRevision&&lead.recordID===input.expectedLeadId,
          'REVISION_CONFLICT','Сделка изменилась после сверки',409);
        requireThat(lead.origin==='import'&&lead.client_id===input.clientId&&lead.branch_id===input.branchId,
          'AMO_LOCAL_LINK_CHANGED','Связи рабочей сделки сохранены; строка требует разбора',409);
      }else requireThat(input.expectedRevision===0&&!input.expectedLeadId,'AMO_MAPPING_CHANGED','Состав сделок изменился',409);
      const previous=lead?.source_sync_json;
      requireThat(!previous||previous.format==='amocrm-lead-source.v2','AMO_BASELINE_INVALID','Неизвестная версия сверки',409);
      requireThat(!previous?.updatedAtLocal||source.updatedAtLocal>=previous.updatedAtLocal,
        'AMO_SOURCE_STALE','Выгрузка старее последней сверки',409);
      requireThat(!previous||source.updatedAtLocal!==previous.updatedAtLocal||source.sourceRowSha256===previous.rowSha256,
        'AMO_SOURCE_VERSION_AMBIGUOUS','Одна версия источника содержит разные данные',409);
      const baseline=lead?previous?.sourceStageId??stages.find(stage=>names(stage.name)===names(lead.source_stage)&&
        (stage.source_pipeline_id==='5041372'||pipelineCode(stage)==='default'))?.recordID:null;
      const merge=lead?planAmocrmStageMerge({baselineStageId:baseline,currentStageId:lead.stage_id,
        sourceStageId:target[0].recordID,hasLocalStageHistory:await localStageHistory(tx,lead),
        locallyOwned:previous?.stageLocalOwner===true}):{stageId:target[0].recordID,localOwner:false,conflict:false};
      // Source movement across pipelines does not silently move a working card.
      if(lead&&pipelineCode(stages.find(stage=>stage.recordID===lead.stage_id))!==pipelineCode(target[0])){
        merge.stageId=lead.stage_id;merge.localOwner=true;merge.conflict=true;
      }
      const snapshot={format:'amocrm-lead-source.v2',pipelineId:source.pipelineId,statusId:source.statusId,
        sourceStageId:target[0].recordID,stageLocalOwner:merge.localOwner,stageConflict:merge.conflict,
        updatedAtLocal:source.updatedAtLocal,rowSha256:source.sourceRowSha256,
        fileSha256:source.sourceFileSha256,attachmentSha256:attachmentHashes[0],ordinal:source.sourceCsvRecordOrdinal};
      const data=lead?{stage_id:merge.stageId,source_sync_json:snapshot}:{client_id:input.clientId,
        branch_id:input.branchId,stage_id:target[0].recordID,source_id:channel[0].recordID,origin:'import',
        source_system:'amocrm',source_tenant:TENANT,source_record_id:row.externalId,
        source_pipeline:source.pipelineName,source_stage:source.stageName,source_channel_raw:'',
        source_company_yclients_id:sourceBranch,source_created_at_local:source.createdAtLocal,
        source_updated_at_local:source.updatedAtLocal,source_file_sha256:source.sourceFileSha256,
        source_csv_record_ordinal:source.sourceCsvRecordOrdinal,source_row_sha256:source.sourceRowSha256,
        ...(source.budgetMinor===null?{}:{source_planned_budget_minor:source.budgetMinor}),source_sync_json:snapshot};
      await tx.validate('leads',{...data,network_id:tx.networkId},{partial:!!lead,system:true});
      const unchanged=!!lead&&lead.stage_id===merge.stageId&&digest(previous??null)===digest(snapshot);
      plans.push({sourceId:row.externalId,leadId:lead?.recordID??null,revision:lead?.revision??0,
        clientRevision:client.revision,aliasRevision:aliases[0]?.revision??null,identity,
        stageRevision:target[0].revision,branchRevision:branch.revision,data,
        action:unchanged?'skip':lead?'update':'create',conflict:merge.conflict});
    }catch(error){issues.push({row:index,sourceId:row.externalId,code:error.code??'AMO_SYNC_INVALID'});}
  }
  const previewHash=digest({actorId:actor.id,networkId:tx.networkId,mappingVersion:r.mappingVersion,
    records:r.records,sourceFileIds:r.sourceFileIds,checksums:r.checksums,plans,issues});
  const counts={create:0,update:0,skip:0,preservedStageConflicts:0};
  for(const plan of plans){counts[plan.action]++;if(plan.conflict)counts.preservedStageConflicts++;}
  if(r.mode==='preview')return {previewHash,counts,issues};
  requireThat(r.confirm===true&&r.backupReference&&r.previewHash===previewHash,
    'IMPORT_PREVIEW_CHANGED','Нужны актуальная сверка, подтверждение и резервная копия',409);
  requireThat(issues.length===0,'IMPORT_HAS_ISSUES','Исправьте ошибки сверки',422,{issues});
  const run=await tx.create('import_runs',{source_system:'amocrm',source_files:r.sourceFileIds,
    source_checksums_json:r.checksums,mapping_version:AMO_SYNC_VERSION,mode:'apply',state:'succeeded',
    counts_json:counts,issues_json:[],backup_reference:r.backupReference,approved_by:actor.id,
    started_at:new Date().toISOString(),finished_at:new Date().toISOString()});
  const applied=[];
  for(const plan of plans){
    if(plan.action==='skip')continue;
    if(plan.action==='create'){
      const lead=await tx.create('leads',plan.data,{audit:true});
      await tx.create('external_ids',{source_system:'amocrm',source_tenant:TENANT,entity_kind:'leads',
        external_id:plan.sourceId,target_module:'leads',target_record_id:lead.recordID,import_run_id:run.recordID},{audit:true});
      applied.push({sourceId:plan.sourceId,leadId:lead.recordID,revision:lead.revision});
    }else{
      const before=await tx.get('leads',plan.leadId);
      const after=await tx.update('leads',plan.leadId,plan.data,{expectedRevision:plan.revision});
      await tx.audit('leads',plan.leadId,'amocrm_source_sync',before,after,'Сверка amoCRM с сохранением рабочих правок');
      applied.push({sourceId:plan.sourceId,leadId:plan.leadId,revision:after.revision});
    }
  }
  return {previewHash,counts,issues:[],runId:run.recordID,applied};
}
