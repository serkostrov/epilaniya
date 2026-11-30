import {requireThat} from '../errors.mjs';
import {requireBranch,requireRecord,filterRecords} from '../access/auth.mjs';
import {normalizeContact,timestamp} from '../crm/clients.mjs';
import {decode,digest,identifier} from '../store.mjs';
import {planSourceVisit,normalizedSourceName,SOURCE_VISIT_STATES} from '../imports/source-visit-plan.mjs';
import {verifyMigrationBackup} from '../imports/migration-backup.mjs';
import {incompleteVisitBlocks,requireCompleteVisitSlots} from './incomplete-visit-slots.mjs';
import {requireOperationPermission} from '../access/operation-permissions.mjs';
import {reserve} from './booking.mjs';
import {resolveEmployeeIdentity} from '../imports/source-employee-identity.mjs';
import {loadSourceEmployeeIdentityContext,loadSourceStaffCrosswalk} from '../imports/source-employee-aliases.mjs';

const ID=/^[1-9][0-9]{0,18}$/;
const HASH=/^[a-f0-9]{64}$/;
const snapshot=row=>({id:row.recordID,revision:row.revision,digest:digest(row)});
const visible=(actor,module,record)=>{
 requireRecord(actor,record);
 requireThat(filterRecords(actor,module,[record]).length===1,'ROLE_FORBIDDEN','Нет доступа к записи',403);
 return record;
};

function requestValid(r,tx,actor){
 requireThat(r.networkId===tx.networkId&&actor.networkId===tx.networkId,'NETWORK_FORBIDDEN','Нет доступа к сети',403);
 requireThat(actor.allowedActions?.includes('WF-37'),'ROLE_FORBIDDEN','Нет прав на перенос записей',403);
 requireThat(['preview','apply'].includes(r.mode)&&ID.test(r.branchId??'')&&/^\d+$/.test(r.sourceTenant??''),
  'MATERIALIZATION_REQUEST_INVALID','Некорректный запрос переноса',422);
 requireThat(Array.isArray(r.rows)&&r.rows.length>0&&r.rows.length<=100&&r.rows.every(row=>
  row&&typeof row==='object'&&!Array.isArray(row)&&Object.keys(row).every(key=>['legacyVisitId','expectedRevision','endsAt','preserveSourceOverlap','sourceOverlapReason'].includes(key))&&
  ID.test(row.legacyVisitId??'')&&Number.isSafeInteger(row.expectedRevision)&&row.expectedRevision>0&&
  (!Object.hasOwn(row,'endsAt')||canonicalEnd(row.endsAt))&&
  ((!Object.hasOwn(row,'preserveSourceOverlap')&&!Object.hasOwn(row,'sourceOverlapReason'))||
   row.preserveSourceOverlap===true&&canonicalEnd(row.endsAt)&&typeof row.sourceOverlapReason==='string'&&row.sourceOverlapReason.trim().length>0)),
  'MATERIALIZATION_ROWS_INVALID','Укажите до 100 записей с версиями',422);
 requireThat(new Set(r.rows.map(row=>row.legacyVisitId)).size===r.rows.length,
  'MATERIALIZATION_ROWS_DUPLICATE','Запись указана повторно',422);
 if(r.mode==='apply')requireThat(r.confirm===true&&HASH.test(r.previewHash??'')&&typeof r.backupReference==='string',
  'MATERIALIZATION_PREVIEW_REQUIRED','Нужны предпросмотр и резервная копия',422);
 requireBranch(actor,r.branchId);
 if(r.rows.some(row=>row.preserveSourceOverlap))requireThat(actor.superuser===true,'ROLE_FORBIDDEN','Сохранение исходных пересечений доступно только для обслуживания',403);
 if(r.rows.some(row=>Object.hasOwn(row,'endsAt')))requireOperationPermission(actor,'manual_duration');
}

function canonicalEnd(value){
 if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value))return false;
 const instant=Date.parse(value);
 return Number.isFinite(instant)&&new Date(instant).toISOString()===value;
}
function confirmedEnd(visit,endsAt){
 const duration=(Date.parse(endsAt)-Date.parse(visit.starts_at))/60000;
 requireThat(Number.isSafeInteger(duration)&&duration>0&&duration<=1440,
  'INVALID_DURATION','Окончание должно быть позже начала, с точностью до минуты (до 24 часов)',422);
 return{ends_at:endsAt,duration_minutes:String(duration)};
}
const resourceIds=row=>[...new Set([row.visit.resource_id,...(row.items??[]).map(item=>item.resource_id)].filter(Boolean))];
const overlaps=(left,right)=>Date.parse(left.starts_at)<Date.parse(right.ends_at)&&Date.parse(left.ends_at)>Date.parse(right.starts_at);
const sharedSlot=(left,leftResources,right,rightResources)=>
 !!left.employee_id&&left.employee_id===right.employee_id||leftResources.some(id=>rightResources.includes(id));
const occupying=(context,row)=>row.visit&&context.states.get(SOURCE_VISIT_STATES[row.source.operator_correction_json?.status??row.source.status])?.occupies_slot;

async function uniqueMapping(tx,tenant,entity,externalId){
 const rows=await tx.list('external_ids',{where:{source_system:'yclients',source_tenant:tenant,entity_kind:entity,external_id:externalId},limit:2});
 requireThat(rows.length<=1,'MATERIALIZATION_MAPPING_CONFLICT','Сопоставление записи неоднозначно',409);
 return rows[0]??null;
}

function groupedNames(rows,nameField){
 const grouped=new Map();
 for(const row of rows){const name=normalizedSourceName(row[nameField]);if(!name)continue;const values=grouped.get(name)??[];values.push(row);grouped.set(name,values);}
 return grouped;
}
function uniqueNames(rows,nameField){
 return new Map([...groupedNames(rows,nameField)].filter(([,values])=>values.length===1).map(([name,values])=>[name,values[0]]));
}
async function resolveClient(tx,actor,source){
 const confirmed=source.operator_correction_json?.clientId;
 if(confirmed){
  const client=visible(actor,'clients',await tx.get('clients',confirmed));
  requireThat(!client.merged_into_id,'MATERIALIZATION_CLIENT_CHANGED','Связь с клиентом требует обновления',409);
  return{client,evidence:{method:'confirmed',client:snapshot(client)}};
 }
 const raw=source.source_visit_json??{};
 let kind,value;
 try{value=normalizeContact('phone',raw.phone);kind='phone';}catch{
  try{value=normalizeContact('email',raw.email);kind='email';}catch{return{client:null,evidence:{method:'missing_contact'}};}
 }
 const contacts=await tx.list('client_contacts',{where:{kind,normalized_value:value,active:'true'},limit:101});
 requireThat(contacts.length<=100,'MATERIALIZATION_CONTACT_AMBIGUOUS','Контакт связан неоднозначно',409);
 const ids=[...new Set(contacts.map(contact=>contact.client_id))];
 const clients=[];
 for(const id of ids){const client=visible(actor,'clients',await tx.get('clients',id));if(!client.merged_into_id)clients.push(client);}
 const name=normalizedSourceName(source.operator_correction_json?.clientName??source.client_name);
 const sameName=clients.filter(client=>name&&normalizedSourceName(client.full_name)===name);
 const client=clients.length===1?clients[0]:sameName.length===1?sameName[0]:null;
 return{client,evidence:{method:client?clients.length===1?kind:`${kind}_and_name`:'unresolved',contacts:contacts.map(snapshot),clients:clients.map(snapshot)}};
}

async function contextFor(tx,actor,r,{loadIdentityContext,loadCrosswalk}){
 const branch=visible(actor,'branches',await tx.get('branches',r.branchId));
 requireThat(branch.code===`YC-${r.sourceTenant}`&&typeof branch.timezone==='string',
  'MATERIALIZATION_BRANCH_MISMATCH','Филиал не соответствует исходным данным',409);
 const states=await tx.list('lifecycle_states',{where:{entity_kind:'visit',active:'true'},limit:1000});
 const byCode=new Map();
 for(const code of Object.values(SOURCE_VISIT_STATES)){
  const matches=states.filter(state=>state.code===code);
  requireThat(matches.length===1,'SOURCE_VISIT_STATE_UNMAPPED','Настройте состояния записей',422);
  byCode.set(code,visible(actor,'lifecycle_states',matches[0]));
 }
 const assignments=await tx.list('employee_branches',{where:{branch_id:r.branchId},limit:100000});
 const employees=[],branchEmployeeIds=new Set(assignments.map(row=>row.employee_id));
 for(const id of branchEmployeeIds)employees.push(visible(actor,'employees',await tx.get('employees',id)));
 const networkEmployees=await tx.list('employees',{limit:100000});
 requireThat(networkEmployees.length<100000,'MATERIALIZATION_EMPLOYEE_LIMIT','Слишком много сотрудников для однозначного сопоставления',503);
 const staffIdentity=await loadIdentityContext(tx,{branches:[branch],employees:networkEmployees,assignments,loadCrosswalk});
 requireThat(!staffIdentity.truncated,'MATERIALIZATION_EMPLOYEE_LIMIT','Слишком много сопоставлений сотрудников',503);
 const offers=await tx.list('service_offers',{where:{branch_id:r.branchId},limit:100000});
 const services=[];
 for(const id of [...new Set(offers.map(row=>row.service_id))])services.push(visible(actor,'services',await tx.get('services',id)));
 return{branch,states:byCode,networkEmployees,branchEmployeeIds,staffIdentity,services:uniqueNames(services,'name'),
  evidence:{branch:snapshot(branch),staffIdentity:staffIdentity.evidence,states:[...byCode.values()].map(snapshot),assignments:assignments.map(snapshot),employees:employees.map(snapshot),networkEmployees:networkEmployees.map(snapshot),offers:offers.map(snapshot),services:services.map(snapshot)}};
}

async function establishedVisitConflicts(tx,context,planned){
 const incoming=planned.filter(row=>occupying(context,row));
 if(!incoming.length)return[];
 const times=incoming.map(row=>Date.parse(row.visit.starts_at));
 const from=new Date(Math.min(...times)-2*86400000).toISOString(),to=new Date(Math.max(...times)+2*86400000).toISOString();
 const visits=tx.module('visits'),states=tx.module('lifecycle_states'),items=tx.module('visit_items');
 const value=(alias,field)=>`${alias}."values"->'${field}'->>0`;
 const itemResources=`SELECT DISTINCT i."values"->'resource_id'->>0 FROM ${identifier(items.table)} i WHERE i.rel_module=$7 AND i.rel_namespace=$2 AND i.deleted_at IS NULL AND i."values"->'network_id'->>0=$3 AND i."values"->'visit_id'->>0=v.id::text AND NULLIF(i."values"->'resource_id'->>0,'') IS NOT NULL`;
 const rows=(await tx.query(`SELECT v.*, ARRAY(${itemResources}) AS materialization_item_resource_ids FROM ${identifier(visits.table)} v JOIN ${identifier(states.table)} s ON s.id::text=${value('v','state_id')} AND s.rel_module=$6 AND s.rel_namespace=$2 AND s.deleted_at IS NULL
  WHERE v.rel_module=$1 AND v.rel_namespace=$2 AND v.deleted_at IS NULL AND ${value('v','network_id')}=$3
  AND ${value('s','network_id')}=$3 AND ${value('s','occupies_slot')} IN ('true','1')
  AND (${value('v','starts_at')})::timestamptz<$5::timestamptz AND (${value('v','ends_at')})::timestamptz>$4::timestamptz LIMIT 10001`,
 [String(visits.moduleID),String(tx.registry.namespaceID),tx.networkId,from,to,String(states.moduleID),String(items.moduleID)])).rows.map(row=>({...decode('visits',row),itemResourceIds:row.materialization_item_resource_ids??[]}));
 requireThat(rows.length<=10000,'VISIT_SCHEDULE_LIMIT','Слишком много записей для проверки расписания',503);
 const conflicts=[];
 // Verified source preservation acknowledges only exact known overlaps.
 // Missing native ends still require review through the normal day guard.
 for(const candidate of rows)for(const row of incoming){
  if(candidate.source_legacy_visit_id===row.source.recordID)continue;
  if(incompleteVisitBlocks({...row.visit,itemResourceIds:resourceIds(row)},{occupies_slot:true},{branchId:candidate.branch_id,employeeId:candidate.employee_id,
   resourceIds:[candidate.resource_id,...candidate.itemResourceIds].filter(Boolean),from:candidate.starts_at,to:candidate.ends_at,timeZone:context.branch.timezone})||
   !row.preserveSourceOverlap&&row.visit.ends_at&&sharedSlot(row.visit,resourceIds(row),candidate,[candidate.resource_id,...candidate.itemResourceIds].filter(Boolean))&&overlaps(row.visit,candidate))
   conflicts.push({legacyVisitId:row.source.recordID,visitId:candidate.recordID});
 }
 for(let index=0;index<incoming.length;index++)for(const other of incoming.slice(index+1)){
  const row=incoming[index];
  const exactConflict=row.visit.ends_at&&other.visit.ends_at&&sharedSlot(row.visit,resourceIds(row),other.visit,resourceIds(other))&&overlaps(row.visit,other.visit);
  const incompleteConflict=(unknown,known)=>!unknown.visit.ends_at&&known.visit.ends_at&&incompleteVisitBlocks(
   {...unknown.visit,itemResourceIds:resourceIds(unknown)},{occupies_slot:true},{branchId:known.visit.branch_id,employeeId:known.visit.employee_id,
    resourceIds:resourceIds(known),from:known.visit.starts_at,to:known.visit.ends_at,timeZone:context.branch.timezone});
  if((exactConflict&&!(row.preserveSourceOverlap&&other.preserveSourceOverlap))||incompleteConflict(row,other)||incompleteConflict(other,row))
   conflicts.push({legacyVisitId:row.source.recordID,otherLegacyVisitId:other.source.recordID});
 }
 for(const row of incoming)if(row.visit.ends_at)await requireCompleteVisitSlots(tx,{branchId:row.visit.branch_id,
  employeeId:row.visit.employee_id,resourceIds:resourceIds(row),from:row.visit.starts_at,to:row.visit.ends_at});
 return conflicts;
}

/** Converts already verified immutable source rows; no prices/durations are inferred. */
export async function materializeVisits(tx,actor,r,{verifyBackup=verifyMigrationBackup,loadIdentityContext=loadSourceEmployeeIdentityContext,loadCrosswalk=loadSourceStaffCrosswalk}={}){
 requestValid(r,tx,actor);
 // Also used by normal booking and correction of incomplete visits.
 await tx.lock(`visit-day-integrity:${tx.networkId}`);
 await tx.lock(`materialize-visits:${tx.networkId}:${r.branchId}`);
 // Native/configuration writers need not use our advisory locks. Fail fast if
 // they own a row or table needed by this import; the same operation can retry.
 for(const id of r.rows.map(row=>row.legacyVisitId).sort())await tx.get('legacy_visits',id,{lock:'nowait'});
 // Freeze identity/config mappings for preview and apply. A namespace may use
 // shared Compose storage, so lock unique physical tables in deterministic order.
 const handles=['legacy_visits','external_ids','branches','clients','client_contacts','employees','employee_branches','services','service_offers','lifecycle_states'];
 const tables=[...new Set(handles.map(handle=>tx.module(handle).table))].sort();
 await tx.query(`LOCK TABLE ${tables.map(identifier).join(', ')} IN SHARE ROW EXCLUSIVE MODE NOWAIT`);
 const context=await contextFor(tx,actor,r,{loadIdentityContext,loadCrosswalk});
 let usedStaffAlias=false;
 const planned=[],evidence=[],sourceFiles=new Set(),checksums={};
 for(const requested of r.rows){
  const source=visible(actor,'legacy_visits',await tx.get('legacy_visits',requested.legacyVisitId,{lock:true}));
  requireThat(source.branch_id===r.branchId,'BRANCH_FORBIDDEN','Запись относится к другому филиалу',403);
  const mapping=await uniqueMapping(tx,r.sourceTenant,'legacy_visits',source.source_key);
  requireThat(mapping?.target_module==='legacy_visits'&&mapping.target_record_id===source.recordID&&mapping.import_run_id,
   'MATERIALIZATION_SOURCE_UNVERIFIED','Исходная запись не связана с проверенным импортом',409);
  const run=await tx.get('import_runs',mapping.import_run_id);
  requireThat(run.state==='succeeded'&&run.source_system==='yclients'&&Array.isArray(run.source_files)&&run.source_files.length>0&&
   Object.values(run.source_checksums_json??{}).includes(source.source_file_sha256),
   'MATERIALIZATION_SOURCE_UNVERIFIED','Исходный файл не подтверждён реестром импорта',409);
  for(const file of run.source_files)sourceFiles.add(file);
  Object.assign(checksums,run.source_checksums_json);
  const existing=await uniqueMapping(tx,r.sourceTenant,'visits',source.source_key);
  if(source.visit_id||existing){
   requireThat(source.visit_id&&existing?.target_module==='visits'&&existing.target_record_id===source.visit_id,
    'MATERIALIZATION_MAPPING_CONFLICT','Связи рабочей записи требуют сверки',409);
   const visit=visible(actor,'visits',await tx.get('visits',source.visit_id));
   requireThat(visit.branch_id===source.branch_id&&visit.source_legacy_visit_id===source.recordID&&visit.source_key===source.source_key&&
    visit.source_file_sha256===source.source_file_sha256&&visit.source_content_hash===source.content_hash,
    'MATERIALIZATION_MAPPING_CONFLICT','Связи рабочей записи требуют сверки',409);
   if(Object.hasOwn(requested,'endsAt')){
    confirmedEnd(visit,requested.endsAt);
    requireThat(visit.ends_at===requested.endsAt,'MATERIALIZATION_BOOKING_CONFLICT','Время окончания рабочей записи отличается от подтверждённого',409);
   }
   if(requested.preserveSourceOverlap){
    const items=await tx.list('visit_items',{where:{visit_id:visit.recordID},limit:10001});
    requireThat(visit.origin==='import'&&items.length<=10000&&!visit.resource_id&&!items.some(item=>item.resource_id),
     'SOURCE_OVERLAP_RESOURCE_FORBIDDEN','Сохранение исходных пересечений не допускает аппараты',409);
   }
   planned.push({source,existingVisit:visit,preserveSourceOverlap:requested.preserveSourceOverlap===true,sourceOverlapReason:requested.sourceOverlapReason});
   evidence.push({source:snapshot(source),mapping:snapshot(mapping),existing:snapshot(existing),visit:snapshot(visit)});
   continue;
  }
  requireThat(source.revision===requested.expectedRevision,'REVISION_CONFLICT','Запись изменилась после чтения',409);
  const resolved=await resolveClient(tx,actor,source);
  const employee=resolveEmployeeIdentity({employees:context.networkEmployees,branchEmployeeIds:context.branchEmployeeIds,
   rawName:source.operator_correction_json?.employeeName??source.employee_name,
   verifiedAliases:context.staffIdentity.aliases.get(r.branchId)??[]});
  if(employee.employee)visible(actor,'employees',employee.employee);
  usedStaffAlias||=employee.evidence.aliasUsed;
  const state=context.states.get(SOURCE_VISIT_STATES[source.operator_correction_json?.status??source.status]);
  const plan=planSourceVisit(source,{timeZone:context.branch.timezone,state,clientId:resolved.client?.recordID??null,
   employeeId:employee.employee?.recordID??null,serviceIds:new Map([...context.services].map(([name,service])=>[name,service.recordID]))});
  if(Object.hasOwn(requested,'endsAt'))Object.assign(plan.visit,confirmedEnd(plan.visit,requested.endsAt));
  if(requested.preserveSourceOverlap)requireThat(plan.visit.origin==='import'&&resourceIds(plan).length===0,
   'SOURCE_OVERLAP_RESOURCE_FORBIDDEN','Сохранение исходных пересечений не допускает аппараты',409);
  planned.push({source,...plan,preserveSourceOverlap:requested.preserveSourceOverlap===true,sourceOverlapReason:requested.sourceOverlapReason});
  evidence.push({source:snapshot(source),mapping:snapshot(mapping),run:snapshot(run),client:resolved.evidence,employee:employee.evidence,plan});
 }
 const conflicts=await establishedVisitConflicts(tx,context,planned);
 requireThat(conflicts.length===0,'MATERIALIZATION_BOOKING_CONFLICT','Сначала уточните записи, пересекающиеся с рабочим расписанием',409,{conflicts:conflicts.slice(0,20)});
 const previewHash=digest({version:1,networkId:tx.networkId,branchId:r.branchId,sourceTenant:r.sourceTenant,rows:r.rows,context:context.evidence,evidence});
 const counts={requested:planned.length,alreadyImported:planned.filter(row=>row.existingVisit).length,
  visits:planned.filter(row=>!row.existingVisit).length,items:planned.reduce((sum,row)=>sum+(row.items?.length??0),0),
  unlinkedClients:planned.filter(row=>row.visit&&!row.visit.client_id).length,
  unlinkedEmployees:planned.filter(row=>row.visit&&!row.visit.employee_id).length,
  knownFinalAmountMinor:planned.reduce((sum,row)=>sum+BigInt(row.knownFinalAmountMinor??0),0n).toString(),
  unknownAmountCount:planned.reduce((sum,row)=>sum+(row.unknownAmountCount??0),0)};
 if(r.mode==='preview')return{previewHash,counts,visits:planned.map(row=>({legacyVisitId:row.source.recordID,visitId:row.existingVisit?.recordID??null,visit:row.visit??null,items:row.items??[]}))};
 requireThat(r.previewHash===previewHash,'MATERIALIZATION_PREVIEW_CHANGED','Предпросмотр устарел',409);
 verifyBackup(r.backupReference);
 const reservable=planned.filter(row=>occupying(context,row)&&row.visit.ends_at);
 for(const row of reservable)requireThat(row.visit.employee_id||!resourceIds(row).length,
  'MATERIALIZATION_EMPLOYEE_REQUIRED','Для резервирования аппарата уточните сотрудника',409);
 const slotKeys=[...new Set(reservable.flatMap(row=>[...(row.visit.employee_id?[`employee:${row.visit.employee_id}`]:[]),...resourceIds(row).map(id=>`resource:${id}`)]))].sort();
 for(const key of slotKeys)await tx.lock(`slot:${tx.networkId}:${key}`);
 if(usedStaffAlias){
  const currentCrosswalk=await loadCrosswalk();
  requireThat(currentCrosswalk.reason==='loaded'&&currentCrosswalk.sha256===context.staffIdentity.crosswalk.sha256,
   'MATERIALIZATION_PREVIEW_CHANGED','Сопоставления сотрудников изменились после проверки',409);
 }
 const run=await tx.create('import_runs',{source_system:'yclients',source_files:[...sourceFiles],source_checksums_json:checksums,
  mapping_version:'ordinary-visits-v1',mode:'apply',state:'succeeded',counts_json:counts,issues_json:[],backup_reference:r.backupReference,
  approved_by:actor.id,started_at:timestamp(),finished_at:timestamp()});
 const visits=[];
 for(const row of planned){
  if(row.existingVisit){
   if(row.preserveSourceOverlap)await tx.audit('visits',row.existingVisit.recordID,'source_overlap_preserved',row.existingVisit,{...row.existingVisit,source_overlap_evidence:{importRunId:run.recordID,legacyVisitId:row.source.recordID,sourceKey:row.source.source_key,sourceFileSha256:row.source.source_file_sha256,endsAt:row.existingVisit.ends_at,previewHash,reason:row.sourceOverlapReason}},row.sourceOverlapReason);
   visits.push(row.existingVisit);continue;
  }
  const visit=await tx.create('visits',row.visit,{audit:true});
  for(const item of row.items)await tx.create('visit_items',{...item,visit_id:visit.recordID},{audit:true});
  if(!row.preserveSourceOverlap&&occupying(context,row)&&visit.ends_at&&visit.employee_id)await reserve(tx,visit,{confirmation_required:false},resourceIds(row));
  await tx.create('external_ids',{source_system:'yclients',source_tenant:r.sourceTenant,entity_kind:'visits',external_id:row.source.source_key,
   target_module:'visits',target_record_id:visit.recordID,import_run_id:run.recordID},{audit:true});
  await tx.update('legacy_visits',row.source.recordID,{visit_id:visit.recordID},{expectedRevision:row.source.revision,audit:true});
  if(row.preserveSourceOverlap)await tx.audit('visits',visit.recordID,'source_overlap_preserved',null,{...visit,source_overlap_evidence:{importRunId:run.recordID,legacyVisitId:row.source.recordID,sourceKey:row.source.source_key,sourceFileSha256:row.source.source_file_sha256,endsAt:visit.ends_at,previewHash,reason:row.sourceOverlapReason}},row.sourceOverlapReason);
  visits.push(visit);
 }
 return{run,previewHash,counts,visits};
}
