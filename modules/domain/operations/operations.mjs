import {syncYclientsWebhookVisits} from '../imports/yclients-webhook-visits.mjs';
import {linkSourceVisitAliases} from '../imports/source-visit-alias.mjs';
import {updateSourceVisitSnapshots} from '../imports/source-visit-snapshot-update.mjs';
import {selectedStaffRole,assignStaffPositionRole,staffRoleIsAssigned} from '../access/staff-position-role.mjs';
import {authorizeStaffChange,editableStaffAssignments,staffAssignments} from '../access/staff-scope.mjs';
import {isCertificateSourceOpening} from '../finance/certificate-source-staging.mjs';
import {writeCertificateSourceOpening} from '../finance/certificate-source-writer.mjs';
import {executeLeadAutomation,reconcileLeadAutomation} from '../crm/lead-automation.mjs';
import {saveSalesTask} from '../crm/sales-tasks.mjs';
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {definitions,ROOT} from '../config.mjs';
import {requireThat,databaseError,failure} from '../errors.mjs';
import {localDateInZone,requireBranch,requireRecord,authorizeCommand} from '../access/auth.mjs';
import {allBranches} from '../access/access-policy.mjs';
import {requireOperationPermission} from '../access/operation-permissions.mjs';
import {integer} from '../math.mjs';
import {digest} from '../store.mjs';
import {timestamp,clientSave,balances,refreshMetrics} from '../crm/clients.mjs';
import {publishPolicy} from './policies.mjs';
import {enqueueAccessChange,enqueueScopeSync} from '../access/access-management.mjs';
import {correctLegacyVisit} from '../visits/legacy-visit-command.mjs';
import {supplementAmocrmLeadBudgets} from '../crm/amocrm-lead-budget.mjs';
import {supplementYclientsRetailMetadata} from '../imports/yclients-retail-metadata.mjs';
import {verifyYclientsRetailBranch} from '../imports/yclients-product-import.mjs';
import {reconcileYclientsClientRows} from '../imports/yclients-client-reconcile.mjs';
import {importYclientsClientCategories} from '../imports/migration-client-categories.mjs';
import {materializeVisits} from '../visits/visit-materialization.mjs';
import {importSourceMoney} from '../imports/source-money-import.mjs';
import {isHistoricalCash} from '../imports/source-money-historical-profile.mjs';
import {importHistoricalCash} from '../imports/source-money-historical.mjs';
import {importSourceClientAccounts} from '../imports/source-client-account-import.mjs';
import {requireMergeWithoutLosingBonusCards} from '../finance/client-bonuses.mjs';
import {importSourceOpenings,OPENING_MODULE,OPENING_MAPPING_VERSION} from '../imports/source-opening-import.mjs';
import {AMO_OWNER_VERSION,guardAmocrmExistingContactOwners} from '../crm/amocrm-existing-contact-owner.mjs';
import {zeroServiceProfile,guardZeroServiceImport} from '../imports/source-zero-duration-service-import.mjs';
import {saveEmployeeServices,employeeServicesLock} from '../visits/employee-services.mjs';
export function ruleMatches(condition,record){
 if(Array.isArray(condition))return condition.every(c=>ruleMatches(c,record));
 requireThat(condition&&typeof condition==='object','INVALID_RULE','Условие должно быть объектом');
 if(condition.all)return condition.all.every(c=>ruleMatches(c,record));if(condition.any)return condition.any.some(c=>ruleMatches(c,record));
 requireThat(typeof condition.field==='string'&&['eq','neq','gt','gte','lt','lte','exists','in'].includes(condition.op),'INVALID_RULE','Неизвестное условие');const value=record[condition.field];
 if(condition.op==='exists')return value!==null&&value!==undefined;if(condition.op==='eq')return String(value)===String(condition.value);if(condition.op==='neq')return String(value)!==String(condition.value);if(condition.op==='in')return Array.isArray(condition.value)&&condition.value.map(String).includes(String(value));
 if(value===undefined||value===null)return false;const a=integer(value),b=integer(condition.value);return condition.op==='gt'?a>b:condition.op==='gte'?a>=b:condition.op==='lt'?a<b:a<=b;
}
export async function categoriesAndHints(tx,actor,r){
 if(r.mode!==undefined)return saveSalesTask(tx,actor,r);
 const clients=r.clientId?[await tx.get('clients',r.clientId)]:await tx.list('clients',{where:{active:'true'},limit:10000});
 const rules=(await tx.list('automation_rules',{where:{publication_state:'published'}})).filter(x=>x.effective_from<=timestamp()&&(!x.effective_to||x.effective_to>timestamp()));let added=0,removed=0,tasks=0;
 for(const client of clients){const{metrics}=await refreshMetrics(tx,actor,{clientId:client.recordID});const data={...client,...metrics,inactive_days:metrics.last_visit_at?String(Math.floor((Date.now()-Date.parse(metrics.last_visit_at))/86400000)):null};
  for(const rule of rules){const match=ruleMatches(rule.conditions_json,data);if(rule.category_id){const existing=(await tx.list('client_category_links',{where:{client_id:client.recordID,category_id:rule.category_id,rule_id:rule.recordID}})).filter(x=>!x.revoked_at);if(match&&!existing.length){await tx.create('client_category_links',{client_id:client.recordID,category_id:rule.category_id,origin:'rule',rule_id:rule.recordID,assigned_at:timestamp()});added++;}if(!match)for(const x of existing){await tx.update('client_category_links',x.recordID,{revoked_at:timestamp()});removed++;}}
   if(match&&(rule.action_codes_json??[]).includes('create_task')){const bucket=Math.floor(Date.now()/Math.max(Number(rule.cooldown_minutes??1440)*60000,60000));const key=`rule:${rule.recordID}:client:${client.recordID}:${bucket}`;if(!(await tx.list('sales_tasks',{where:{dedupe_key:key}})).length){await tx.create('sales_tasks',{client_id:client.recordID,title:rule.name,rule_id:rule.recordID,dedupe_key:key,assigned_to:rule.assignment_json?.userId,due_at:timestamp()});tasks++;}}
  }
 }return{clientsChecked:clients.length,categoriesAdded:added,categoriesRevoked:removed,tasksCreated:tasks};
}
export async function scheduleAction(tx,actor,r){
 requireThat(definitions[r.entityKind],'INVALID_ENTITY','Неизвестная сущность');const record=await tx.get(r.entityKind,r.recordId);requireRecord(actor,record);
 const allowed=['send_message','start_call','refresh_metrics','refresh_hints','create_task'];requireThat(allowed.includes(r.actionCode),'INVALID_ACTION','Неизвестное отложенное действие');
 const due=new Date(r.dueAt).toISOString();requireThat(due>=timestamp(),'INVALID_DUE_DATE','Время выполнения уже прошло');const dedupe=r.dedupeKey??`${r.actionCode}:${r.entityKind}:${r.recordId}:${due}`;
 const existing=await tx.list('scheduled_actions',{where:{dedupe_key:dedupe}});if(existing.length)return{action:existing[0],duplicate:true};
 return{action:await tx.create('scheduled_actions',{action_code:r.actionCode,entity_kind:r.entityKind,record_id:r.recordId,due_at:due,payload_json:{request:r.payload??{},actorId:actor.id},state:'pending',dedupe_key:dedupe,attempts:'0',rule_version_id:r.ruleId})};
}
export async function executeScheduled(tx,actor,r,ctx){
 if(r.mode==='automation_reconcile'){requireThat(r.actionId,'ACTION_REQUIRED','Выберите запуск для сверки');return{action:await reconcileLeadAutomation(tx,actor,await tx.get('scheduled_actions',r.actionId))};}
 requireThat(r.mode===undefined,'INVALID_MODE','Неизвестный режим исполнения');
 const candidates=r.actionId?[await tx.get('scheduled_actions',String(r.actionId))]:await tx.list('scheduled_actions',{limit:10000});
 const jobs=candidates.filter(j=>['pending','retry','claimed'].includes(j.state)&&j.due_at<=timestamp()&&(!j.lease_until||j.lease_until<=timestamp())&&(!j.result_json?.nextAttemptAt||j.result_json.nextAttemptAt<=timestamp())).slice(0,Math.min(Number(r.limit??20),100));
 // A batch holds every client lock until transaction completion. Acquire the
 // whole selected set in the same order as WF-24 before any pipeline/job lock.
 const automationClientIds=[...new Set(jobs.filter(job=>job.action_code==='lead_automation').map(job=>job.payload_json.clientId))].sort();
 for(const clientId of automationClientIds)await tx.lock(`client:${tx.networkId}:${clientId}`);
 const results=[];for(const job of jobs){if(job.action_code==='lead_automation')await tx.lock(`lead-pipeline:${tx.networkId}`);await tx.lock(`scheduled:${job.recordID}`);const current=await tx.get('scheduled_actions',job.recordID,{lock:true});requireRecord(actor,current);if(!['pending','retry','claimed'].includes(current.state)||current.due_at>timestamp()||current.lease_until>timestamp()||current.result_json?.nextAttemptAt>timestamp())continue;
  const visibleSource=await tx.get(job.entity_kind,job.record_id,{optional:true});if(visibleSource)requireRecord(actor,visibleSource);
  const attempts=Number(current.attempts)+1;await tx.update('scheduled_actions',job.recordID,{state:'claimed',attempts:String(attempts),lease_owner:actor.id,lease_until:new Date(Date.now()+60000).toISOString()});
  await tx.query('SAVEPOINT scheduled_effect');
  try{
   if(job.action_code==='lead_automation'){let updated=await executeLeadAutomation(tx,actor,current,ctx);updated=await tx.update('scheduled_actions',job.recordID,{result_json:{...updated.result_json,failureAttempts:0,error:null,nextAttemptAt:null}});await tx.query('RELEASE SAVEPOINT scheduled_effect');results.push({id:job.recordID,state:updated.state,outcome:updated.result_json?.outcome});continue;}
   const source=visibleSource??await tx.get(job.entity_kind,job.record_id);const code={send_message:'WF-18',start_call:'WF-18',refresh_metrics:'WF-12',refresh_hints:'WF-13'}[job.action_code];
   if(job.entity_kind==='visits'){const state=await tx.get('lifecycle_states',source.state_id);if(state.is_terminal){await tx.update('scheduled_actions',job.recordID,{state:'cancelled',lease_until:null,result_json:{reason:'visit_terminal'}});results.push({id:job.recordID,state:'cancelled'});await tx.query('RELEASE SAVEPOINT scheduled_effect');continue;}}
   let result;if(code){authorizeCommand(actor,code);result=await ctx.engine.handlers[code](tx,actor,{...job.payload_json.request,clientId:job.payload_json.request.clientId??source.client_id??(job.entity_kind==='clients'?source.recordID:undefined)},{...ctx,key:`scheduled:${job.recordID}`});}else{requireThat(job.action_code==='create_task','INVALID_ACTION','Неизвестное действие');const previous=await tx.list('sales_tasks',{where:{dedupe_key:job.dedupe_key}});if(previous.length)result=previous[0];else{const request=job.payload_json.request;const saved=await saveSalesTask(tx,actor,{mode:'task_save',leadId:request.leadId??(job.entity_kind==='leads'?source.recordID:undefined),clientId:source.client_id??source.recordID,branchId:source.branch_id,title:request.title??'Связаться с клиентом',dueAt:request.taskDueAt??new Date(Date.now()+Number(request.dueInMinutes??0)*60000).toISOString(),assignedTo:request.assignedTo??null});result=await tx.update('sales_tasks',saved.task.recordID,{dedupe_key:job.dedupe_key},{audit:true});}}
   await tx.update('scheduled_actions',job.recordID,{state:'done',lease_until:null,last_error_code:null,result_json:result??{}});await tx.query('RELEASE SAVEPOINT scheduled_effect');results.push({id:job.recordID,state:'done'});
  }catch(original){await tx.query('ROLLBACK TO SAVEPOINT scheduled_effect');await tx.query('RELEASE SAVEPOINT scheduled_effect');const error=failure(databaseError(original));const code=error.error.code;
   const safeSkip=job.action_code==='lead_automation'&&['AUTOMATION_PROVIDER_UNAVAILABLE','AUTOMATION_BRANCH_MISMATCH','AUTOMATION_THREAD_LINK_INVALID','AUTOMATION_THREAD_UNAVAILABLE','AUTOMATION_RECIPIENT_AMBIGUOUS','INTEGRATION_NOT_CONFIGURED','INTEGRATION_CAPABILITY_UNAVAILABLE','INTEGRATION_CHANNEL_UNAVAILABLE','INTEGRATION_BRANCH_FORBIDDEN','AUTOMATION_VISIT_REQUIRED','INVALID_AUTOMATION_STEP','INVALID_AUTOMATION_EFFECT'].includes(code);
   if(safeSkip){await tx.update('scheduled_actions',job.recordID,{state:'done',lease_until:null,last_error_code:code,result_json:{...current.result_json,outcome:'skipped',reason:code}},{audit:true});results.push({id:job.recordID,state:'done',outcome:'skipped',code});continue;}
   const failureAttempts=Number(current.result_json?.failureAttempts??0)+1;const retry=failureAttempts<5&&(error.status>=500&&code!=='INTEGRATION_NOT_CONFIGURED'||code==='CONCURRENT_UPDATE');await tx.update('scheduled_actions',job.recordID,{state:retry?'retry':'failed',lease_until:null,last_error_code:code,result_json:{...current.result_json,failureAttempts,error:error.error,nextAttemptAt:retry?new Date(Date.now()+Math.min(300000,1000*2**failureAttempts)).toISOString():null}},{audit:true});results.push({id:job.recordID,state:retry?'retry':'failed',code});}
 }return{processed:results};
}
export async function normalizeSource(tx,actor,r){
 requireThat(r.sourceSystem&&r.rawKey,'SOURCE_REQUIRED','Укажите систему и исходное значение');const normalized=String(r.rawKey).trim().toLocaleLowerCase('ru');const existing=await tx.list('source_aliases',{where:{source_system:r.sourceSystem,normalized_key:normalized,active:'true'}});
 if(r.mode==='resolve'){requireThat(existing.length===1,'SOURCE_UNMAPPED','Источник не сопоставлен',409,{raw:r.rawKey});return{channelId:existing[0].channel_id};}
 requireThat(r.reason,'REASON_REQUIRED','Укажите причину изменения источника');await tx.get('channels',r.channelId);let alias;
 if(existing.length)alias=await tx.update('source_aliases',existing[0].recordID,{channel_id:r.channelId},{audit:true});else alias=await tx.create('source_aliases',{source_system:r.sourceSystem,raw_key:r.rawKey,normalized_key:normalized,channel_id:r.channelId,active:true},{audit:true});
 if(r.clientId){const client=await tx.get('clients',r.clientId);const touch=await tx.create('touchpoints',{client_id:client.recordID,channel_id:r.channelId,occurred_at:timestamp(),purpose:'acquisition',source_system:r.sourceSystem,raw_source:r.rawKey,evidence_json:{reason:r.reason,correctedBy:actor.id}});await tx.update('clients',client.recordID,{first_source_id:r.channelId,first_touchpoint_id:touch.recordID,first_source_known_at:timestamp()},{audit:true});}
 return{alias};
}
const duplicateReadLimit=100000;
function requireManualDuplicateActor(actor){
 requireThat(actor.superuser===true&&allBranches(actor),'MANUAL_DUPLICATE_FORBIDDEN','Ручное объединение доступно администратору всей сети',403);
}
async function duplicateClients(tx,actor,ids,expected){
 const clients=[];
 for(const id of ids){
  await tx.lock(`client:${tx.networkId}:${id}`);
  const client=await tx.get('clients',id,{lock:true});requireRecord(actor,client);
  requireThat(client.active===true&&!client.merged_into_id,'DUPLICATE_CLIENT_NOT_ACTIVE','Карточка отключена или уже объединена',409);
  if(expected)requireThat(expected[id]===client.revision,'REVISION_CONFLICT','Карточка клиента изменилась; подтвердите пару заново',409,{clientId:id,expected:expected[id],actual:client.revision});
  clients.push(client);
 }
 return clients;
}
export async function duplicateAction(tx,actor,r){
 await tx.lock(`visit-day-integrity:${tx.networkId}`);
 if(r.mode==='scan'){const contacts=await tx.list('client_contacts',{where:{active:'true'},limit:100000}),groups=new Map();for(const c of contacts){const key=`${c.kind}:${c.normalized_value}`;if(!groups.has(key))groups.set(key,new Set());groups.get(key).add(c.client_id);}const candidates=[];for(const[key,ids]of groups){if(ids.size<2)continue;const arr=[...ids].sort();const existing=(await tx.list('duplicate_cases')).find(x=>JSON.stringify([...x.client_ids].sort())===JSON.stringify(arr)&&x.state!=='rejected');candidates.push(existing??await tx.create('duplicate_cases',{client_ids:arr,match_reasons_json:{exactContact:key},state:'proposed',operation_id:tx.operationId}));}return{candidates};}
 if(r.mode==='propose'){
  requireManualDuplicateActor(actor);
  requireThat(Array.isArray(r.clientIds)&&r.clientIds.length===2&&r.clientIds.every(id=>typeof id==='string'&&/^\d+$/.test(id))&&new Set(r.clientIds).size===2,'MANUAL_DUPLICATE_PAIR_REQUIRED','Укажите две разные карточки клиента');
  const ids=[...r.clientIds].sort(),expected=r.expectedClientRevisions;
  requireThat(expected&&typeof expected==='object'&&!Array.isArray(expected)&&Object.keys(expected).length===2&&ids.every(id=>Object.hasOwn(expected,id)&&Number.isSafeInteger(expected[id])&&expected[id]>0),'MANUAL_DUPLICATE_REVISIONS_REQUIRED','Укажите версии обеих выбранных карточек');
  requireThat(typeof r.reason==='string'&&r.reason.trim(),'REASON_REQUIRED','Укажите причину ручного подтверждения');
  await duplicateClients(tx,actor,ids,expected);
  return{case:await tx.create('duplicate_cases',{client_ids:ids,match_reasons_json:{user_confirmed:true,manualReason:r.reason.trim(),expectedClientRevisions:Object.fromEntries(ids.map(id=>[id,expected[id]])),confirmedBy:actor.id},state:'proposed',operation_id:tx.operationId},{audit:true})};
 }
 requireThat(r.mode==='preview'||r.mode==='merge','INVALID_MODE','Выберите поиск, предложение, предпросмотр или объединение');
 const caseRecord=await tx.get('duplicate_cases',r.caseId,{lock:true});requireRecord(actor,caseRecord);
 requireThat(caseRecord.client_ids.includes(String(r.canonicalClientId)),'CANONICAL_REQUIRED','Основная карточка не входит в кандидаты');
 if(r.mode==='merge')requireThat(r.confirm===true&&typeof r.reason==='string'&&r.reason.trim(),'MERGE_CONFIRMATION_REQUIRED','Для объединения нужны подтверждение и причина');
 requireThat(caseRecord.state!=='merged','DUPLICATE_ALREADY_MERGED','Карточки уже объединены');
 const ids=[...caseRecord.client_ids].sort(),manual=caseRecord.match_reasons_json?.user_confirmed===true;
 if(manual){
  requireManualDuplicateActor(actor);
  const expected=caseRecord.match_reasons_json.expectedClientRevisions;
  requireThat(ids.length===2&&new Set(ids).size===2&&expected&&typeof expected==='object'&&!Array.isArray(expected)&&Object.keys(expected).length===2&&ids.every(id=>Object.hasOwn(expected,id)&&Number.isSafeInteger(expected[id])&&expected[id]>0),'MANUAL_DUPLICATE_REVISIONS_REQUIRED','Ручное предложение не содержит подтверждённых версий пары',409);
 }
 const clients=await duplicateClients(tx,actor,ids,manual?caseRecord.match_reasons_json.expectedClientRevisions:null);
 const canonical=String(r.canonicalClientId),losing=ids.filter(id=>id!==canonical),counts={},changes=[];let moneyBefore=0n;
 await requireMergeWithoutLosingBonusCards(tx,losing);
 for(const id of ids)moneyBefore+=(await balances(tx,id)).paid;
 // A network-wide first page may omit a selected client's entire history.
 // Query every typed client reference for each losing card, then combine patches.
 for(const [handle,definition]of Object.entries(definitions)){
  const fields=definition.fields.filter(f=>definition.handle!=='certificate_source_snapshots'&&f.name!=='certificate_original_buyer_id'&&f.reference==='clients'&&!f.multi&&f.name!=='merged_into_id');
  if(!fields.length||handle==='duplicate_cases')continue;
  const rows=new Map();
  for(const field of fields)for(const id of losing){
   const found=await tx.list(handle,{where:{[field.name]:id},limit:duplicateReadLimit});
   requireThat(found.length<duplicateReadLimit,'MERGE_REFERENCE_LIMIT','История выбранной карточки превышает безопасный предел; объединение остановлено',409,{module:handle,field:field.name,clientId:id});
   for(const row of found)rows.set(row.recordID,row);
  }
  for(const row of [...rows.values()].sort((a,b)=>a.recordID.localeCompare(b.recordID))){
   const patch={};for(const field of fields)if(losing.includes(row[field.name]))patch[field.name]=canonical;
   if(!Object.keys(patch).length)continue;
   requireRecord(actor,row);counts[handle]=(counts[handle]??0)+1;
   changes.push({handle,id:row.recordID,revision:row.revision,patch});
  }
 }
 const previewHash=digest({ids,canonical,caseRevision:caseRecord.revision,clients:clients.map(client=>({id:client.recordID,revision:client.revision})),changes,moneyBefore:moneyBefore.toString()});
 if(r.mode==='preview')return{caseId:caseRecord.recordID,canonicalClientId:canonical,affected:counts,paidBeforeMinor:moneyBefore.toString(),previewHash};
 requireThat(r.previewHash===previewHash,'MERGE_PREVIEW_CHANGED','Предпросмотр отсутствует или устарел',409);
 if(r.fieldResolution){const allowed=['full_name','birth_date','note','personal_discount_bps','responsible_employee_id'];requireThat(Object.keys(r.fieldResolution).every(k=>allowed.includes(k)),'FIELD_RESOLUTION_FORBIDDEN','Поле нельзя выбирать при объединении');}
 for(const change of changes){
  if(['client_metrics','client_branch_metrics'].includes(change.handle))await tx.retireDerived(change.handle,change.id,r.reason);
  else await tx.update(change.handle,change.id,change.patch,{expectedRevision:change.revision,audit:true});
 }
 if(r.fieldResolution)await tx.update('clients',canonical,r.fieldResolution,{audit:true});
 for(const id of losing){await tx.update('clients',id,{merged_into_id:canonical,active:false},{audit:true});await tx.create('external_ids',{source_system:'epilaniya-merge',source_tenant:tx.networkId,entity_kind:'clients',external_id:id,target_module:'clients',target_record_id:canonical},{audit:true});}
 const after=await balances(tx,canonical);requireThat(after.paid===moneyBefore,'MERGE_RECONCILIATION_FAILED','Сумма оплат после объединения изменилась');await refreshMetrics(tx,actor,{clientId:canonical});
 return{case:await tx.update('duplicate_cases',caseRecord.recordID,{state:'merged',canonical_client_id:canonical,field_resolution_json:r.fieldResolution??{},reviewed_by:actor.id,reviewed_at:timestamp()},{audit:true}),affected:counts};
}
const importable=new Set(['cities','branches','clients','leads','channels','source_aliases','services','service_offers','retail_items','legacy_visits']);
const comparable=value=>value!=null&&typeof value==='object'?digest(value):String(value);
const sameImportFields=(actual,expected)=>Object.entries(expected).every(([key,value])=>comparable(actual[key])===comparable(value));
const sameAmoLeadFields=(actual,expected)=>Object.entries(expected).every(([key,value])=>
 key==='source_channel_raw'&&value==='' ? actual[key]==null||actual[key]==='' :
 comparable(actual[key])===comparable(value));
const amoLeadRequired=['client_id','branch_id','stage_id','source_id','origin','source_system',
 'source_tenant','source_record_id','source_pipeline','source_stage','source_channel_raw',
 'source_company_yclients_id','source_created_at_local','source_updated_at_local',
 'source_file_sha256','source_csv_record_ordinal','source_row_sha256'];
const sourceLocalTimeValid=value=>{
 if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(value??''))return false;
 const instant=Date.parse(`${value}Z`);
 return Number.isFinite(instant)&&new Date(instant).toISOString().slice(0,19)===value;
};

// Run the same read-only collision analysis at preview and apply. Including the
// observed mapping/record revisions in the hash makes a changed CRM state stale.
export async function inspectImportRows(tx,actor,r,{emptyDefaultVerified=new Set()}={}){
 const issues=[],counts={},state=[],seenExternal=new Set(),seenNatural=new Set();
 let legacyBranchMapping;
 for(const [i,row]of r.records.entries()){
  if(!row||!importable.has(row.module)||!row.externalId||!row.data||typeof row.data!=='object'||Array.isArray(row.data)||Object.hasOwn(row.data,'network_id')){issues.push({row:i,code:'INVALID_IMPORT_RECORD'});state.push(null);continue;}
  counts[row.module]=(counts[row.module]??0)+1;
  const externalKey=`${row.module}:${String(row.externalId)}`;
  if(seenExternal.has(externalKey)){issues.push({row:i,code:'DUPLICATE_EXTERNAL_ID'});state.push(null);continue;}
  seenExternal.add(externalKey);
  if(['cities','branches'].includes(row.module)&&!allBranches(actor)){issues.push({row:i,code:'IMPORT_SCOPE_FORBIDDEN'});state.push(null);continue;}
  try{
   if(row.module==='service_offers')requireBranch(actor,row.data.branch_id);
   if(row.module==='leads'){
    const data=row.data;
    requireThat(amoLeadRequired.every(field=>Object.hasOwn(data,field))&&
                typeof data.source_channel_raw==='string',
                'AMO_IMPORT_FIELDS_REQUIRED','Для заявки нужны все поля источника и связи');
    requireThat(r.sourceSystem==='amocrm'&&r.sourceTenant==='epilaniya:amocrm:main'&&
                data.source_system==='amocrm'&&data.source_tenant===r.sourceTenant,
                'AMO_SOURCE_CONTEXT_MISMATCH','Источник заявки не соответствует пакету');
    requireThat(/^\d+$/.test(String(row.externalId))&&data.source_record_id===String(row.externalId),
                'AMO_LEAD_ID_MISMATCH','ID заявки не соответствует исходному ID');
    requireThat(data.origin==='import'&&data.source_pipeline?.trim()&&data.source_stage?.trim(),
                'AMO_SOURCE_STAGE_REQUIRED','Нужны исходная воронка и этап');
    requireThat(/^[a-f0-9]{64}$/.test(data.source_file_sha256??'')&&
                Object.values(r.checksums??{}).includes(data.source_file_sha256)&&
                /^[a-f0-9]{64}$/.test(data.source_row_sha256??''),
                'AMO_SOURCE_PROVENANCE_INVALID','Исходный CSV и строка должны быть проверены');
    const ordinal=Number(data.source_csv_record_ordinal);
    requireThat(Number.isSafeInteger(ordinal)&&ordinal>=2&&String(ordinal)===data.source_csv_record_ordinal,
                'AMO_CSV_RECORD_ORDINAL_INVALID','Порядковый номер записи CSV недопустим');
    requireThat(sourceLocalTimeValid(data.source_created_at_local)&&
                sourceLocalTimeValid(data.source_updated_at_local)&&
                data.source_updated_at_local>=data.source_created_at_local,
                'AMO_SOURCE_LOCAL_TIME_INVALID','Локальные времена источника недопустимы');
    requireThat(/^\d+$/.test(data.source_company_yclients_id??''),
                'AMO_SOURCE_BRANCH_REQUIRED','Нужен подтверждённый ID филиала источника');
    requireBranch(actor,data.branch_id);
    const client=await tx.get('clients',data.client_id);
    const branch=await tx.get('branches',data.branch_id);
    const state=await tx.get('lifecycle_states',data.stage_id);
    const channel=await tx.get('channels',data.source_id);
    requireRecord(actor,client);
    requireThat(client.active&&!client.merged_into_id,'AMO_CLIENT_NOT_ACTIVE','Клиент отсутствует или объединён');
    requireThat(branch.active&&branch.code===`YC-${data.source_company_yclients_id}`,
                'AMO_BRANCH_MAPPING_MISMATCH','Филиал заявки не соответствует источнику');
    requireThat(state.active&&state.entity_kind==='lead'&&state.name===data.source_stage,
                'AMO_STAGE_MAPPING_MISMATCH','Этап заявки не совпадает с исходным');
    requireThat(channel.active&&channel.code==='amocrm_import',
                'AMO_CHANNEL_INVALID','Нужен активный канал импорта amoCRM');
   }
   if(row.module==='legacy_visits'){
    requireBranch(actor,row.data.branch_id);
    requireThat(r.sourceSystem==='yclients'||r.sourceSystem==='test','LEGACY_SOURCE_FORBIDDEN','Импорт записей принимает только YCLIENTS или TEST');
    if(r.sourceSystem==='yclients'){
     requireThat(/^\d+$/.test(r.sourceTenant),'LEGACY_TENANT_INVALID','Укажите исходный ID филиала YCLIENTS');
     if(legacyBranchMapping===undefined)legacyBranchMapping=await tx.list('external_ids',{where:{source_system:'yclients',entity_kind:'branches',external_id:r.sourceTenant,target_module:'branches'},limit:2});
     requireThat(legacyBranchMapping.length===1&&legacyBranchMapping[0].target_record_id===String(row.data.branch_id),'LEGACY_BRANCH_MAPPING_MISMATCH','Исходный филиал не соответствует филиалу CRM');
    }
    for(const field of ['source_key','source_file_sha256','content_hash','logical_candidate_key'])requireThat(/^[a-f0-9]{64}$/.test(row.data[field]??''),'LEGACY_HASH_INVALID','Хеш источника недопустим');
    requireThat(row.data.source_key===String(row.externalId),'LEGACY_KEY_MISMATCH','Ключ записи не совпадает с внешним ключом');
    requireThat(Object.values(r.checksums??{}).includes(row.data.source_file_sha256),'LEGACY_FILE_NOT_ATTACHED','Исходный XLS не приложен к пакету');
    const first=Number(row.data.source_row_start),last=Number(row.data.source_row_end);
    requireThat(Number.isSafeInteger(first)&&first>=3&&Number.isSafeInteger(last)&&last>=first,'LEGACY_ROW_INVALID','Номер строки источника недопустим');
    const local=row.data.starts_at_local;
    const instant=Date.parse(`${local}Z`);
    requireThat(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(local??'')&&Number.isFinite(instant)&&new Date(instant).toISOString().slice(0,19)===local,'LEGACY_LOCAL_TIME_INVALID','Локальное время источника недопустимо');
    requireThat(row.data.visit_date_local===local.slice(0,10),'LEGACY_DATE_MISMATCH','Дата записи не совпадает с началом');
    requireThat(Array.isArray(row.data.services_json)&&row.data.source_visit_json&&typeof row.data.source_visit_json==='object'&&!Array.isArray(row.data.source_visit_json),'LEGACY_PAYLOAD_INVALID','Строки услуг или визит источника недопустимы');
    requireThat((row.data.review_state==='client_candidate')===!!row.data.client_source_key,'LEGACY_REVIEW_STATE_INVALID','Состояние разбора клиента противоречиво');
   }
   for(const branchId of row.data.branch_ids??[])requireBranch(actor,branchId);
   for(const field of ['base_price_minor','price_minor'])if(row.data[field]!==undefined)requireThat(integer(row.data[field])>=0n,'INVALID_IMPORT_MONEY','Цена не может быть отрицательной');
   if(row.data.duration_minutes!==undefined)requireThat(integer(row.data.duration_minutes)>0n||
    row.module==='services'&&row.data.duration_minutes==='0'&&zeroServiceProfile(r)&&r.sourceSystem==='yclients'&&r.sourceTenant==='624783'&&actor.superuser&&allBranches(actor)&&emptyDefaultVerified.has(row),
    'INVALID_IMPORT_DURATION','Длительность должна быть положительной или подтверждена узким профилем источника');
   await tx.validate(row.module,{...row.data,network_id:tx.networkId},{system:true});
   const natural=(tx.module(row.module).uniqueKeys??[]).filter(keys=>keys.every(key=>key==='network_id'||row.data[key]!==undefined));
   const naturalKeys=natural.map(keys=>`${row.module}:${keys.join('+')}:${keys.map(key=>key==='network_id'?tx.networkId:String(row.data[key])).join(':')}`);
   if(naturalKeys.some(key=>seenNatural.has(key))){issues.push({row:i,code:'DUPLICATE_NATURAL_KEY'});state.push(null);continue;}
   for(const key of naturalKeys)seenNatural.add(key);
   const links=await tx.list('external_ids',{where:{source_system:r.sourceSystem,source_tenant:r.sourceTenant,entity_kind:row.module,external_id:String(row.externalId)},limit:2});
   if(links.length>1){issues.push({row:i,code:'DUPLICATE_EXTERNAL_MAPPING'});state.push(null);continue;}
   const link=links[0];
   if(link){
    const target=link.target_module===row.module?await tx.get(row.module,link.target_record_id,{optional:true}):null;
    if(target&&row.module==='leads')requireRecord(actor,target);
    state.push({kind:'mapped',id:link.target_record_id,revision:target?.revision??null});
    if(!target||!(row.module==='leads'?sameAmoLeadFields(target,row.data):sameImportFields(target,row.data)))
     issues.push({row:i,code:'EXTERNAL_ID_COLLISION'});
    if(row.module==='branches'&&target)requireBranch(actor,target.recordID);
   }else{
    let collision=null;
    for(const keys of natural){const where=Object.fromEntries(keys.filter(key=>key!=='network_id').map(key=>[key,row.data[key]]));const matches=await tx.list(row.module,{where,limit:2});if(matches.length){collision=matches[0];break;}}
    state.push(collision?{kind:'natural',id:collision.recordID,revision:collision.revision}:{kind:'new'});
    if(collision)issues.push({row:i,code:'NATURAL_KEY_COLLISION'});
   }
  }catch(e){issues.push({row:i,code:e.code??'INVALID_RECORD'});state.push(null);}
 }
 return{issues,counts,state};
}

export async function verifyImportPacket(tx,actor,r,{packet:boundPacket=null,privateImportRequired=false}={}){
 requireThat(Array.isArray(r.sourceFileIds)&&r.sourceFileIds.length>0&&r.checksums,'IMPORT_INPUT_REQUIRED','Нужны файлы и их контрольные суммы');
 const storageRoot=fs.realpathSync(path.join(ROOT,'.runtime/storage/compose'))+path.sep;
 let packetBound=false;
 for(const id of r.sourceFileIds){requireThat(/^\d+$/.test(String(id))&&/^[a-f0-9]{64}$/.test(r.checksums[id]??''),'IMPORT_CHECKSUM_REQUIRED','Для каждого файла нужен SHA-256');const attachment=(await tx.query('SELECT * FROM compose_attachment WHERE id=$1 AND rel_namespace=$2 AND deleted_at IS NULL FOR SHARE',[String(id),String(tx.registry.namespaceID)])).rows[0];requireThat(attachment&&attachment.kind==='record','IMPORT_FILE_NOT_FOUND','Файл импорта не найден');requireThat(actor.superuser||String(attachment.rel_owner)===actor.id,'IMPORT_FILE_FORBIDDEN','Файл загружен другим пользователем',403);if(privateImportRequired){let meta=attachment.meta;if(typeof meta==='string'){try{meta=JSON.parse(meta);}catch{meta=null;}}requireThat(meta&&typeof meta==='object'&&!Array.isArray(meta)&&meta.privateImport===true,'PAYROLL_EVIDENCE_PRIVACY_REQUIRED','Исходные файлы зарплаты должны быть закрыты',422);}let file;try{file=fs.realpathSync(attachment.url);}catch{requireThat(false,'IMPORT_FILE_NOT_FOUND','Исходный файл недоступен');}requireThat(file.startsWith(storageRoot)&&fs.statSync(file).size<=32*1024*1024,'IMPORT_FILE_FORBIDDEN','Недопустимый файл импорта');const hash=createHash('sha256');for await(const chunk of fs.createReadStream(file))hash.update(chunk);requireThat(hash.digest('hex')===r.checksums[id],'IMPORT_CHECKSUM_MISMATCH','Контрольная сумма исходного файла не совпала',409);if(!packetBound&&fs.statSync(file).size<=1024*1024){try{const packet=JSON.parse(fs.readFileSync(file,'utf8'));packetBound=boundPacket!==null?digest(packet)===digest(boundPacket):digest(Array.isArray(packet)?packet:packet.records)===digest(r.records);}catch{/* Other attachments may be original CSV/XLSX. */}}}
 requireThat(packetBound,'IMPORT_PACKET_NOT_ATTACHED','Точные строки команды должны совпадать с одним из приложенных JSON-пакетов');
 return{files:r.sourceFileIds.map(id=>({id:String(id),sha256:r.checksums[id]})),packetHash:digest(boundPacket??r.records)};
}


export async function importData(tx,actor,r,{guardOwnerIdentity=guardAmocrmExistingContactOwners,engine,key}={}){
 const payrollProfile=r.profile??r.mappingVersion;
 if(payrollProfile==='yclients-payroll-settings-v1')return(await import('../payroll/payroll-source-settings.mjs')).importPayrollSettings(tx,actor,r,{key});
 if(payrollProfile==='yclients-payroll-catalog-v1')return(await import('../payroll/payroll-catalog.mjs')).importPayrollCatalog(tx,actor,r);
 if(payrollProfile==='yclients-payroll-employee-aliases-v1')return(await import('../payroll/payroll-source-aliases.mjs')).importPayrollEmployeeAliases(tx,actor,r,{key});
 if(payrollProfile==='yclients-payroll-facts-v1')return(await import('../payroll/payroll-source-facts.mjs')).importPayrollFacts(tx,actor,r,{key});
 if(isCertificateSourceOpening(r))return writeCertificateSourceOpening(tx,actor,r,{staging:engine?.certificateSourceStaging});
 if(r.mappingVersion==='yclients-bonuses-v1'){
  const {authorizeBonusImport,importSourceBonuses}=await import('../imports/source-bonus-import.mjs');
  authorizeBonusImport(tx,actor,r);
  const verified=await verifyImportPacket(tx,actor,r,{privateImportRequired:true});
  await tx.lock(`import:${tx.networkId}:${r.sourceSystem}:${r.sourceTenant}`);
  return importSourceBonuses(tx,actor,r,{verified});
 }
 requireThat(['preview','apply'].includes(r.mode),'INVALID_MODE','Выберите пробный разбор или импорт');requireThat(['yclients','amocrm','platrum','test'].includes(r.sourceSystem),'IMPORT_SOURCE_REQUIRED','Укажите источник импорта');requireThat(typeof r.sourceTenant==='string'&&r.sourceTenant.trim()&&Array.isArray(r.records)&&r.records.length>0&&r.records.length<=1000&&r.sourceFileIds?.length&&r.checksums&&r.mappingVersion,'IMPORT_INPUT_REQUIRED','Нужны тенант, файлы, хеши, версия сопоставления и записи');
 const storageRoot=fs.realpathSync(path.join(ROOT,'.runtime/storage/compose'))+path.sep;
 let packetBound=false;
 const verifiedFiles=new Map();
 for(const id of r.sourceFileIds){requireThat(/^\d+$/.test(String(id))&&/^[a-f0-9]{64}$/.test(r.checksums[id]??''),'IMPORT_CHECKSUM_REQUIRED','Для каждого файла нужен SHA-256');const attachment=(await tx.query('SELECT * FROM compose_attachment WHERE id=$1 AND rel_namespace=$2 AND deleted_at IS NULL FOR SHARE',[String(id),String(tx.registry.namespaceID)])).rows[0];requireThat(attachment&&attachment.kind==='record','IMPORT_FILE_NOT_FOUND','Файл импорта не найден');requireThat(actor.superuser||String(attachment.rel_owner)===actor.id,'IMPORT_FILE_FORBIDDEN','Файл загружен другим пользователем',403);let file;try{file=fs.realpathSync(attachment.url);}catch{requireThat(false,'IMPORT_FILE_NOT_FOUND','Исходный файл недоступен');}requireThat(file.startsWith(storageRoot)&&fs.statSync(file).size<=32*1024*1024,'IMPORT_FILE_FORBIDDEN','Недопустимый файл импорта');const hash=createHash('sha256');for await(const chunk of fs.createReadStream(file))hash.update(chunk);requireThat(hash.digest('hex')===r.checksums[id],'IMPORT_CHECKSUM_MISMATCH','Контрольная сумма исходного файла не совпала',409);verifiedFiles.set(String(id),file);if(!packetBound&&fs.statSync(file).size<=1024*1024){try{const packet=JSON.parse(fs.readFileSync(file,'utf8'));packetBound=digest(Array.isArray(packet)?packet:packet.records)===digest(r.records);}catch{/* Other attachments may be original CSV/XLSX. */}}}
 requireThat(packetBound,'IMPORT_PACKET_NOT_ATTACHED','Точные строки команды должны совпадать с одним из приложенных JSON-пакетов');
 if(r.mappingVersion==='amocrm-leads-v2')return(await import('../crm/amocrm-lead-sync.mjs')).syncAmocrmLeads(tx,actor,r,{files:verifiedFiles});
 const zeroServiceState=zeroServiceProfile(r)?await guardZeroServiceImport(actor,r,{files:verifiedFiles}):undefined;
 await tx.lock(`import:${tx.networkId}:${r.sourceSystem}:${r.sourceTenant}`);
 const webhookVisits=r.records.filter(row=>['yclients_webhook_visits','yclients_webhook_new_visits','yclients_webhook_archive_aliases'].includes(row?.module));
 requireThat(!webhookVisits.length||webhookVisits.length===r.records.length,'WEBHOOK_VISIT_PACKET_MIXED','Вебхуки записей должны быть отдельным пакетом');
 if(webhookVisits.length)return syncYclientsWebhookVisits(tx,actor,r);
 const visitSnapshots=r.records.filter(row=>row?.module==='yclients_visit_snapshot_updates');
 requireThat(!visitSnapshots.length||visitSnapshots.length===r.records.length,'VISIT_SNAPSHOT_PACKET_MIXED','Обновления записей должны быть отдельным пакетом');
 if(visitSnapshots.length)return updateSourceVisitSnapshots(tx,actor,r,{files:verifiedFiles});
 const visitAliases=r.records.filter(row=>row?.module==='yclients_visit_source_aliases');
 requireThat(!visitAliases.length||visitAliases.length===r.records.length,'VISIT_ALIAS_PACKET_MIXED','Связи исходных записей должны быть отдельным пакетом');
 if(visitAliases.length)return linkSourceVisitAliases(tx,actor,r,{files:verifiedFiles});
 const packageOpenings=r.records.filter(row=>row?.module===OPENING_MODULE);
 requireThat(!packageOpenings.length||packageOpenings.length===r.records.length,
  'OPENING_PACKET_MIXED','Начальные остатки должны быть отдельным пакетом');
 if(packageOpenings.length||r.mappingVersion===OPENING_MAPPING_VERSION)
  return importSourceOpenings(tx,actor,r,{files:verifiedFiles});
 const identityState=r.mappingVersion===AMO_OWNER_VERSION
  ?await guardOwnerIdentity(tx,actor,r,{files:verifiedFiles}):undefined;
 const clientCategories=r.records.filter(row=>row?.module==='yclients_client_category_links');
 requireThat(!clientCategories.length||clientCategories.length===r.records.length,
  'CLIENT_CATEGORY_PACKET_MIXED','Категории клиентов должны быть отдельным пакетом');
 if(clientCategories.length)return importYclientsClientCategories(tx,actor,r);
 const clientLinks=r.records.filter(row=>row?.module==='yclients_client_links');
 requireThat(!clientLinks.length||clientLinks.length===r.records.length,
  'YCLIENTS_CLIENT_PACKET_MIXED','Сопоставление клиентов должно быть отдельным пакетом');
 if(clientLinks.length)return reconcileYclientsClientRows(tx,actor,r);
 requireThat(!(r.sourceSystem==='yclients'&&
  ['1039752','641454','705004'].includes(r.sourceTenant)&&
  r.records.some(row=>row?.module==='clients')),
  'YCLIENTS_CLIENT_RECONCILE_REQUIRED','Клиенты этого филиала сопоставляются с существующими карточками');
 await verifyYclientsRetailBranch(tx,actor,r);
 const {issues,counts,state}=await inspectImportRows(tx,actor,r,{emptyDefaultVerified:zeroServiceState?.verifiedRows});
 const hash=digest({networkId:tx.networkId,sourceSystem:r.sourceSystem,sourceTenant:r.sourceTenant,sourceFileIds:r.sourceFileIds,checksums:r.checksums,mappingVersion:r.mappingVersion,records:r.records,state,...(identityState?{identityState}:{}),...(zeroServiceState?{zeroServiceState:zeroServiceState.state}:{})});
 const skipped=state.filter(item=>item?.kind==='mapped').length;
 if(r.mode==='preview')return{run:null,previewHash:hash,issues,counts,inserted:0,skipped,supportedModules:[...importable]};
 requireThat(r.confirm===true&&r.backupReference&&r.previewHash,'IMPORT_APPROVAL_REQUIRED','Нужны подтверждённый предпросмотр и ссылка на резервную копию');
 requireThat(r.previewHash===hash,'IMPORT_PREVIEW_CHANGED','Состояние импорта изменилось после предпросмотра',409);
 requireThat(!issues.length,'IMPORT_HAS_ISSUES','Исправьте ошибки пробного разбора',422,{issues});
 const run=await tx.create('import_runs',{source_system:r.sourceSystem,source_files:r.sourceFileIds,source_checksums_json:r.checksums,mapping_version:r.mappingVersion,mode:r.mode,state:'succeeded',counts_json:counts,issues_json:[],backup_reference:r.backupReference,approved_by:actor.id,started_at:timestamp(),finished_at:timestamp()});let inserted=0;
 for(const [index,row]of r.records.entries()){if(state[index].kind==='mapped')continue;const record=await tx.create(row.module,row.data,{audit:true});await tx.create('external_ids',{source_system:r.sourceSystem,source_tenant:r.sourceTenant,entity_kind:row.module,external_id:String(row.externalId),target_module:row.module,target_record_id:record.recordID,import_run_id:run.recordID});inserted++;}
 return{run,previewHash:hash,issues,counts,inserted,skipped,supportedModules:[...importable]};
}
export function syncScopes(args){return new Promise((resolve,reject)=>{const child=spawn('python3',['scripts/config/sync-scopes.py',...args],{cwd:ROOT,stdio:['ignore','pipe','pipe']});let error='';child.stderr.on('data',x=>error+=x.toString().slice(0,1000));child.on('error',reject);child.on('close',code=>code===0?resolve():reject(new Error(`Scope synchronization failed (${code}): ${error.slice(0,300)}`)));});}
export async function staffAccess(tx,actor,r,ctx){
 if(['access_role_save','access_assign_roles'].includes(r.mode))return enqueueAccessChange(tx,actor,r,ctx);
 if(r.mode==='staff_services')return saveEmployeeServices(tx,actor,r);
 requireOperationPermission(actor,'manage_employee_profiles');
 requireThat(r.roles===undefined,'ROLE_ASSIGNMENT_ACTION_REQUIRED','Назначайте роли в разделе «Роли и доступ»');
 requireThat(r.employeeId||r.employee,'EMPLOYEE_REQUIRED','Укажите сотрудника');
 if(r.employeeId)await tx.lock(employeeServicesLock(tx.networkId,r.employeeId));
 const old=r.employeeId?await tx.get('employees',r.employeeId,{lock:true}):null;
 if(old){requireThat(Number.isSafeInteger(r.expectedRevision)&&r.expectedRevision>=1,'REVISION_REQUIRED','Перечитайте карточку сотрудника перед изменением',409);requireThat(r.expectedRevision===old.revision,'REVISION_CONFLICT','Карточка сотрудника изменена',409);}
 const currentAssignments=old?await staffAssignments(tx,old.recordID):[];
 authorizeStaffChange(actor,r,old,currentAssignments);
 const userId=r.userId??old?.user_id;
 const selected=await selectedStaffRole(tx,actor,r);
 if(selected&&userId&&!await staffRoleIsAssigned(tx,String(userId),selected.role))requireOperationPermission(actor,'manage_access');
 await enqueueScopeSync(tx,[String(userId??''),String(old?.user_id??'')],ctx);
 if(old?.user_id&&old.user_id!==userId)await syncScopes(['--revoke-user',String(old.user_id)]);
 if(userId)await syncScopes(['--revoke-user',String(userId)]);
 const data={...(r.employee??{}),...(selected?{position_id:selected.position.recordID}:{})};requireThat(!Object.hasOwn(data,'network_id'),'NETWORK_IMMUTABLE','Сеть сотрудника изменять нельзя');const employee=old?await tx.update('employees',old.recordID,{...data,...(r.userId?{user_id:r.userId}:{})},{expectedRevision:r.expectedRevision??null,audit:true}):await tx.create('employees',{...data,user_id:userId},{audit:true});
 if(r.branches!==undefined){const current=currentAssignments;for(const x of editableStaffAssignments(actor,current))await tx.update('employee_branches',x.recordID,{active:false});const keys=new Set(),instant=new Date();for(const assignment of r.branches){requireBranch(actor,assignment.branchId);const from=assignment.validFrom??localDateInZone((await tx.get('branches',assignment.branchId)).timezone,instant),key=assignment.branchId+':'+from;requireThat(!keys.has(key),'DUPLICATE_ASSIGNMENT','Назначение филиала повторяется');keys.add(key);const existing=current.find(x=>x.branch_id===assignment.branchId&&x.valid_from===from);if(assignment.onlineAvailable!==undefined)requireThat(typeof assignment.onlineAvailable==='boolean','INVALID_BOOLEAN','Онлайн-запись: требуется логическое значение');const data={employee_id:employee.recordID,branch_id:assignment.branchId,valid_from:from,valid_to:assignment.validTo??null,can_receive_visits:assignment.canReceiveVisits??false,...(assignment.onlineAvailable!==undefined?{online_available:assignment.onlineAvailable}:existing?{}:{online_available:false}),active:true};if(existing)await tx.update('employee_branches',existing.recordID,data,{audit:true});else await tx.create('employee_branches',data,{audit:true});}}
 const accessChange=selected&&userId?await assignStaffPositionRole(tx,actor,String(userId),selected.role,ctx):null;
 return{employee,requiresFreshLogin:!!userId,scopeSynchronization:'after_commit',...(accessChange?{accessChange}:{})};
}
export const operationHandlers={'WF-13':categoriesAndHints,'WF-14':scheduleAction,'WF-15':executeScheduled,'WF-16':normalizeSource,'WF-24':publishPolicy,'WF-26':duplicateAction,'WF-27':importData,'WF-29':staffAccess,'WF-34':correctLegacyVisit,'WF-35':supplementAmocrmLeadBudgets,'WF-36':supplementYclientsRetailMetadata,'WF-37':materializeVisits,'WF-38':(tx,actor,r,context)=>isHistoricalCash(r)?importHistoricalCash(tx,actor,r,context):importSourceMoney(tx,actor,r,context),'WF-39':importSourceClientAccounts};
