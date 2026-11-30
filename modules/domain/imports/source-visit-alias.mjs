export const SOURCE_VISIT_ALIAS_VERSION='yclients-visit-source-alias-v1';
const ID=/^[1-9][0-9]{0,18}$/,HASH=/^[a-f0-9]{64}$/;
const object=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const keys=(x,required)=>object(x)&&Object.keys(x).length===required.length&&required.every(k=>Object.hasOwn(x,k));
const local=x=>typeof x==='string'?x.replace(' ','T'):'';

async function dependencies(){
 const modules=await Promise.all([import('./source-visit-snapshot-update.mjs'),import('../access/auth.mjs'),import('../crm/clients.mjs'),import('../store.mjs'),
  import('./source-visit-plan.mjs'),import('./migration-backup.mjs'),import('../config.mjs'),import('../errors.mjs')]);
 return Object.assign({},...modules);
}

/** Add a verified source alias only; native appointment and original provenance are immutable here. */
export async function linkSourceVisitAliases(tx,actor,r,{files,dependencies:provided,parseSource,verifyBackup}={}){
 const d=provided??await dependencies(),hash=d.sourceSnapshotDigest;
 try{
 const check=(ok,code,status=422)=>d.requireThat(ok,code,'Связь исходной записи не прошла проверку',status);
 const snap=row=>({id:row.recordID,revision:row.revision,digest:hash(row)});
 const visible=(handle,row)=>{d.requireRecord(actor,row);check(d.filterRecords(actor,handle,[row]).length===1,'ROLE_FORBIDDEN',403);return row;};
 const list=async(handle,where={})=>{const rows=await tx.list(handle,{where,limit:100000});check(rows.length<100000,'SOURCE_ALIAS_SCAN_LIMIT',503);return rows.map(row=>visible(handle,row));};
 const anchor=(raw,required=false)=>{
  let phone;try{phone=d.normalizeContact('phone',raw?.phone);}catch{if(required)check(false,'SOURCE_ALIAS_ANCHOR_INVALID');return null;}
  if(!phone||typeof raw?.created_at_local!=='string'||!/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}$/.test(raw.created_at_local)){
   if(required)check(false,'SOURCE_ALIAS_ANCHOR_INVALID');return null;
  }
  return hash([phone,raw.created_at_local]);
 };
 check(actor.superuser===true&&actor.allowedActions?.includes('WF-27'),'ROLE_FORBIDDEN',403);
 check(r.networkId===tx.networkId&&actor.networkId===tx.networkId,'NETWORK_FORBIDDEN',403);
 check(r.sourceSystem==='yclients'&&/^\d+$/.test(r.sourceTenant??'')&&r.mappingVersion===SOURCE_VISIT_ALIAS_VERSION&&['preview','apply'].includes(r.mode),'SOURCE_ALIAS_REQUEST_INVALID');
 check(Array.isArray(r.records)&&r.records.length>0&&r.records.length<=100&&files instanceof Map&&Array.isArray(r.sourceFileIds)&&r.sourceFileIds.length>0&&object(r.checksums),'SOURCE_ALIAS_REQUEST_INVALID');
 check(new Set(r.sourceFileIds.map(String)).size===r.sourceFileIds.length,'SOURCE_ALIAS_FILES_INVALID');
 for(const id of r.sourceFileIds)check(ID.test(String(id))&&HASH.test(r.checksums[id]??'')&&files.has(String(id)),'SOURCE_ALIAS_FILES_INVALID');
 for(const row of r.records)check(keys(row,['module','externalId','data'])&&row.module==='yclients_visit_source_aliases'&&
  keys(row.data,['legacyVisitId','expectedLegacyRevision','visitId','expectedVisitRevision','fresh'])&&ID.test(row.data.legacyVisitId??'')&&ID.test(row.data.visitId??'')&&
  Number.isSafeInteger(row.data.expectedLegacyRevision)&&row.data.expectedLegacyRevision>0&&Number.isSafeInteger(row.data.expectedVisitRevision)&&row.data.expectedVisitRevision>0&&
  row.externalId===row.data.fresh?.sourceKey,'SOURCE_ALIAS_ROWS_INVALID');
 check(new Set(r.records.map(row=>row.data.legacyVisitId)).size===r.records.length&&new Set(r.records.map(row=>row.data.visitId)).size===r.records.length,'SOURCE_ALIAS_ROWS_DUPLICATE');
 if(r.mode==='apply')check(r.confirm===true&&HASH.test(r.previewHash??'')&&typeof r.backupReference==='string','SOURCE_ALIAS_PREVIEW_REQUIRED');
 const parsed=new Map();
 for(const {data:{fresh}} of r.records){
  const sha=fresh?.sourceFileSha256,ids=r.sourceFileIds.map(String).filter(id=>r.checksums[id]===sha);
  check(HASH.test(sha??'')&&ids.length===1,'SOURCE_ALIAS_FILE_UNVERIFIED',409);
  if(!parsed.has(sha)){
   const rows=await (parseSource??d.parseAttachedSource)(files.get(ids[0]),sha,r.sourceTenant,d);
   check(Array.isArray(rows)&&rows.length>0&&rows.length<=100000,'SOURCE_ALIAS_XLS_INVALID');
   for(const row of rows)d.validateNormalizedSourceRow(row,r.sourceTenant,sha);parsed.set(sha,rows);
  }
  d.validateNormalizedSourceRow(fresh,r.sourceTenant,sha);
  const rows=parsed.get(sha).filter(row=>row.sourceKey===fresh.sourceKey);
  check(rows.length===1&&hash(rows[0])===hash(fresh),'SOURCE_ALIAS_PACKET_MISMATCH',409);
 }
 await tx.lock(`visit-day-integrity:${tx.networkId}`);
 await tx.lock(`source-visit-alias:${tx.networkId}:${r.sourceTenant}`);
 for(const id of r.records.map(row=>row.data.legacyVisitId).sort())await tx.get('legacy_visits',id,{lock:'nowait'});
 for(const id of r.records.map(row=>row.data.visitId).sort())await tx.get('visits',id,{lock:'nowait'});
 const handles=['branches','legacy_visits','visits','external_ids','import_runs','employees','employee_branches','clients','client_contacts'];
 const tables=[...new Set(handles.map(handle=>tx.module(handle).table))].sort();
 await tx.query(`LOCK TABLE ${tables.map(d.identifier).join(', ')} IN SHARE ROW EXCLUSIVE MODE NOWAIT`);
 const branches=await list('branches',{code:`YC-${r.sourceTenant}`,active:'true'});
 check(branches.length===1&&branches[0].active===true&&branches[0].timezone,'SOURCE_ALIAS_BRANCH_MISMATCH',409);
 const branch=branches[0];d.requireBranch(actor,branch.recordID);
 const [archives,visits,employees,assignments]=await Promise.all([list('legacy_visits'),list('visits'),list('employees'),list('employee_branches',{branch_id:branch.recordID})]);
 const archiveById=new Map(archives.map(row=>[row.recordID,row])),sourceRows=[...parsed.values()].flat(),planned=[];
 const mapping=async(entity,key,target,sha,{optional=false}={})=>{
  const rows=await list('external_ids',{source_system:'yclients',source_tenant:r.sourceTenant,entity_kind:entity,external_id:key});
  check(rows.length<=1,'SOURCE_ALIAS_MAPPING_CONFLICT',409);if(optional&&!rows.length)return null;
  check(rows.length===1&&rows[0].target_module===entity&&rows[0].target_record_id===target&&rows[0].import_run_id,'SOURCE_ALIAS_MAPPING_UNVERIFIED',409);
  const run=visible('import_runs',await tx.get('import_runs',rows[0].import_run_id));
  check(run.state==='succeeded'&&run.source_system==='yclients'&&Array.isArray(run.source_files)&&run.source_files.length>0&&Object.values(run.source_checksums_json??{}).includes(sha),'SOURCE_ALIAS_MAPPING_UNVERIFIED',409);
  return{mapping:snap(rows[0]),run:snap(run)};
 };
 for(const {data:q} of r.records){
  const fresh=q.fresh,newSource=visible('legacy_visits',await tx.get('legacy_visits',q.legacyVisitId,{lock:'nowait'}));
  const visit=visible('visits',await tx.get('visits',q.visitId,{lock:'nowait'})),oldSource=archiveById.get(visit.source_legacy_visit_id);
  check(newSource.revision===q.expectedLegacyRevision&&visit.revision===q.expectedVisitRevision,'REVISION_CONFLICT',409);
  check(newSource.branch_id===branch.recordID&&newSource.source_key===fresh.sourceKey&&newSource.source_file_sha256===fresh.sourceFileSha256&&newSource.content_hash===fresh.contentHash&&
   String(newSource.source_row_start)===String(fresh.excelRowStart)&&String(newSource.source_row_end)===String(fresh.excelRowEnd)&&newSource.logical_candidate_key===fresh.logicalCandidateKey&&
   local(newSource.starts_at_local)===local(fresh.visit.starts_at_local)&&newSource.client_name===fresh.visit.client_name&&newSource.employee_name===fresh.visit.employee_name&&newSource.status===fresh.visit.status&&
   hash(newSource.source_visit_json)===hash(fresh.visit)&&hash(newSource.services_json)===hash(fresh.services),'SOURCE_ALIAS_ARCHIVE_MISMATCH',409);
  check(oldSource&&oldSource.recordID!==newSource.recordID&&visit.origin==='import'&&visit.branch_id===branch.recordID&&oldSource.branch_id===branch.recordID&&oldSource.visit_id===visit.recordID&&
   visit.source_key===oldSource.source_key&&visit.source_file_sha256===oldSource.source_file_sha256&&visit.source_content_hash===oldSource.content_hash,'SOURCE_ALIAS_ORIGINAL_PROVENANCE_MISMATCH',409);
  const identity=anchor(fresh.visit,true);check(identity===anchor(oldSource.source_visit_json,true),'SOURCE_ALIAS_IDENTITY_MISMATCH',409);
  check(sourceRows.filter(row=>anchor(row.visit)===identity).length===1,'SOURCE_ALIAS_IDENTITY_AMBIGUOUS',409);
  const branchAnchors=archives.filter(row=>row.branch_id===branch.recordID&&anchor(row.source_visit_json)===identity);
  check(branchAnchors.length===2&&branchAnchors.every(row=>[newSource.recordID,oldSource.recordID].includes(row.recordID)),'SOURCE_ALIAS_IDENTITY_AMBIGUOUS',409);
  const nativeAnchors=visits.filter(row=>row.origin==='import'&&anchor(archiveById.get(row.source_legacy_visit_id)?.source_visit_json)===identity);
  check(nativeAnchors.length===1&&nativeAnchors[0].recordID===visit.recordID,'SOURCE_ALIAS_NATIVE_AMBIGUOUS',409);
  check(visit.starts_at===d.sourceLocalToInstant(fresh.visit.starts_at_local,branch.timezone),'SOURCE_ALIAS_START_MISMATCH',409);
  check(!visit.ends_at||Number.isFinite(Date.parse(visit.ends_at))&&Date.parse(visit.ends_at)>Date.parse(visit.starts_at),'SOURCE_ALIAS_END_INVALID',409);
  const employeeName=d.normalizedSourceName(fresh.visit.employee_name),words=employeeName.split(' ');
  check(words.length===2&&words.every(word=>/^\p{L}{2,}(?:-\p{L}{2,})*$/u.test(word)),'SOURCE_ALIAS_EMPLOYEE_MISMATCH',409);
  const candidates=employees.filter(row=>d.normalizedSourceName(row.full_name).split(' ').slice(0,2).join(' ')===employeeName);
  check(candidates.length===1&&candidates[0].recordID===visit.employee_id&&assignments.some(row=>row.employee_id===visit.employee_id),'SOURCE_ALIAS_EMPLOYEE_MISMATCH',409);
  check(visit.client_id,'SOURCE_ALIAS_CLIENT_UNVERIFIED',409);
  const client=visible('clients',await tx.get('clients',visit.client_id)),phone=d.normalizeContact('phone',fresh.visit.phone);
  const contacts=await list('client_contacts',{kind:'phone',normalized_value:phone,active:'true'});
  check(client.active===true&&!client.merged_into_id&&contacts.filter(row=>row.client_id===client.recordID).length===1,'SOURCE_ALIAS_CLIENT_UNVERIFIED',409);
  const correction=newSource.operator_correction_json??{};
  check(object(correction)&&Object.keys(correction).every(key=>key==='clientId')&&(!correction.clientId||correction.clientId===client.recordID),'SOURCE_ALIAS_ARCHIVE_CORRECTED',409);
  const mappings=[await mapping('legacy_visits',newSource.source_key,newSource.recordID,newSource.source_file_sha256),
   await mapping('legacy_visits',oldSource.source_key,oldSource.recordID,oldSource.source_file_sha256),await mapping('visits',oldSource.source_key,visit.recordID,oldSource.source_file_sha256)];
  const existing=await mapping('visits',newSource.source_key,visit.recordID,newSource.source_file_sha256,{optional:true});
  check(existing?newSource.visit_id===visit.recordID:!newSource.visit_id,'SOURCE_ALIAS_MAPPING_CONFLICT',409);
  planned.push({q,newSource,oldSource,visit,alreadyLinked:!!existing,evidence:{newSource:snap(newSource),oldSource:snap(oldSource),visit:snap(visit),client:snap(client),contacts:contacts.map(snap),mappings,existing}});
 }
 const request={networkId:r.networkId,sourceSystem:r.sourceSystem,sourceTenant:r.sourceTenant,mappingVersion:r.mappingVersion,sourceFileIds:r.sourceFileIds,checksums:r.checksums,records:r.records};
 const previewHash=hash({version:SOURCE_VISIT_ALIAS_VERSION,request,branch:snap(branch),archives:archives.map(snap),visits:visits.map(snap),employees:employees.map(snap),assignments:assignments.map(snap),
  sources:[...parsed].map(([sha,rows])=>({sha,digest:hash(rows)})),planned:planned.map(row=>row.evidence)});
 const counts={linked:planned.filter(row=>!row.alreadyLinked).length,alreadyLinked:planned.filter(row=>row.alreadyLinked).length};
 if(r.mode==='preview')return{previewHash,counts,aliases:planned.map(row=>({legacyVisitId:row.newSource.recordID,visitId:row.visit.recordID,alreadyLinked:row.alreadyLinked}))};
 check(r.previewHash===previewHash,'SOURCE_ALIAS_PREVIEW_CHANGED',409);await (verifyBackup??d.verifyMigrationBackup)(r.backupReference);
 if(!counts.linked)return{previewHash,counts,aliases:planned.map(row=>({legacyVisitId:row.newSource.recordID,visitId:row.visit.recordID,alreadyLinked:true}))};
 const now=d.timestamp(),run=await tx.create('import_runs',{source_system:'yclients',source_files:r.sourceFileIds,source_checksums_json:r.checksums,mapping_version:r.mappingVersion,mode:'apply',state:'succeeded',counts_json:counts,issues_json:[],backup_reference:r.backupReference,approved_by:actor.id,started_at:now,finished_at:now},{audit:true});
 for(const row of planned){
  if(row.alreadyLinked)continue;
  await tx.create('external_ids',{source_system:'yclients',source_tenant:r.sourceTenant,entity_kind:'visits',external_id:row.newSource.source_key,target_module:'visits',target_record_id:row.visit.recordID,import_run_id:run.recordID},{audit:true});
  await tx.update('legacy_visits',row.newSource.recordID,{visit_id:row.visit.recordID},{expectedRevision:row.newSource.revision,audit:true});
  await tx.audit('visits',row.visit.recordID,'source_alias',row.visit,{...row.visit,source_alias_evidence:{legacyVisitId:row.newSource.recordID,sourceKey:row.newSource.source_key,sourceFileSha256:row.newSource.source_file_sha256,contentHash:row.newSource.content_hash,importRunId:run.recordID,requestDigest:hash(request)}},'Verified source alias; native visit and original provenance unchanged');
 }
 return{run,previewHash,counts,aliases:planned.map(row=>({legacyVisitId:row.newSource.recordID,visitId:row.visit.recordID,alreadyLinked:row.alreadyLinked}))};
 }catch(error){
  // Reused pure source validators throw coded errors, which the native engine
  // must receive as DomainError rather than an unclassified internal failure.
  if(d.DomainError&&!(error instanceof d.DomainError)&&(error.code?.startsWith('SOURCE_')||error.code==='IMPORT_CHECKSUM_MISMATCH'))
   throw new d.DomainError(error.code,'Связь исходной записи не прошла проверку',error.status??422);
  throw error;
 }
}
