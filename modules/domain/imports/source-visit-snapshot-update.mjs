import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';

export const SNAPSHOT_UPDATE_VERSION='yclients-visit-snapshot-update-v1';
const ID=/^[1-9][0-9]{0,18}$/;
const HASH=/^[a-f0-9]{64}$/;
const stable=x=>Array.isArray(x)?x.map(stable):x&&typeof x==='object'?Object.fromEntries(Object.keys(x).sort().map(k=>[k,stable(x[k])])):x;
export const sourceSnapshotDigest=x=>createHash('sha256').update(JSON.stringify(stable(x))).digest('hex');
class SnapshotError extends Error{constructor(code,status=422){super(code);this.code=code;this.status=status;}}
const check=(ok,code,status=422)=>{if(!ok)throw new SnapshotError(code,status);};
const object=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const exactKeys=(x,required,optional=[])=>object(x)&&required.every(k=>Object.hasOwn(x,k))&&Object.keys(x).every(k=>required.includes(k)||optional.includes(k));
const snap=row=>({id:row.recordID,revision:row.revision,digest:sourceSnapshotDigest(row)});
const rawSource=row=>row.source_visit_json??{};
const name=x=>typeof x==='string'?x.normalize('NFKC').trim().replace(/\s+/gu,' ').toLocaleLowerCase('ru').replaceAll('ё','е'):'';
const local=x=>typeof x==='string'?x.replace(' ','T'):'';

/** Validate stage provenance independently of the request's asserted hashes. */
export function validateNormalizedSourceRow(row,tenant,sha){
 check(object(row)&&row.sourceKind==='yclients_visit_report'&&row.sourceIdKind==='synthetic_file_row'&&
  row.sourceBranchYclientsId===tenant&&row.sourceFileSha256===sha&&HASH.test(sha)&&
  Number.isSafeInteger(row.excelRowStart)&&row.excelRowStart>=3&&Number.isSafeInteger(row.excelRowEnd)&&row.excelRowEnd>=row.excelRowStart&&
  object(row.visit)&&Array.isArray(row.services)&&Number.isSafeInteger(row.contentOccurrence)&&row.contentOccurrence>0,
  'SOURCE_UPDATE_FRESH_INVALID');
 check(row.sourceKey===sourceSnapshotDigest(['yclients-xls-v1','visit',tenant,sha,row.excelRowStart]),'SOURCE_UPDATE_SOURCE_KEY_INVALID');
 const content=[row.visit,row.services.map(item=>{check(object(item),'SOURCE_UPDATE_FRESH_INVALID');const copy={...item};delete copy.excelRow;return copy;})];
 check(row.contentHash===sourceSnapshotDigest(content),'SOURCE_UPDATE_CONTENT_HASH_INVALID');
 check(row.logicalCandidateKey===sourceSnapshotDigest(['yclients-visit-candidate-v1',tenant,row.contentHash,row.contentOccurrence]),'SOURCE_UPDATE_CANDIDATE_KEY_INVALID');
 return row;
}

function identity(raw,normalizeContact,{required=false}={}){
 let phone;try{phone=normalizeContact('phone',raw.phone);}catch{if(required)check(false,'SOURCE_UPDATE_IDENTITY_INVALID');return null;}
 const created=raw.created_at_local,starts=local(raw.starts_at_local),employee=name(raw.employee_name);
 if(!phone||!employee||typeof created!=='string'||!/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}$/.test(created)||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(starts)){
  if(required)check(false,'SOURCE_UPDATE_IDENTITY_INVALID');return null;
 }
 return sourceSnapshotDigest([phone,created,employee,starts]);
}

async function dependencies(){
 const [auth,planner,store,clients,booking,permission,backup,config,errors,incomplete]=await Promise.all([
  import('../access/auth.mjs'),import('./source-visit-plan.mjs'),import('../store.mjs'),import('../crm/clients.mjs'),import('../visits/booking.mjs'),
  import('../access/operation-permissions.mjs'),import('./migration-backup.mjs'),import('../config.mjs'),import('../errors.mjs'),import('../visits/incomplete-visit-slots.mjs')]);
 return {...auth,...planner,...store,...clients,...booking,...permission,...backup,...config,...errors,...incomplete};
}

/** Captured stdout stays private in memory; never log Python's source rows/errors. */
export function parseAttachedSource(file,sha,tenant,{ROOT}){
 const stat=fs.statSync(file);check(stat.isFile()&&stat.size>0&&stat.size<=32*1024*1024,'SOURCE_UPDATE_FILE_INVALID');
 check(createHash('sha256').update(fs.readFileSync(file)).digest('hex')===sha,'IMPORT_CHECKSUM_MISMATCH',409);
 const script=`import sys,json,hashlib,importlib.util,io\nfrom pathlib import Path\nfrom contextlib import redirect_stdout\nspec=importlib.util.spec_from_file_location('stage',sys.argv[1]);m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)\np=Path(sys.argv[2]);sha=hashlib.sha256(p.read_bytes()).hexdigest()\nwith redirect_stdout(io.StringIO()): rows=m.parse_visits(m._load_sheet(p,'visits'),sha,sys.argv[3])\nprint(json.dumps({'sha':sha,'rows':rows},ensure_ascii=False,separators=(',',':')))\n`;
 const result=spawnSync(path.join(ROOT,'.runtime/finance-audit-venv/bin/python'),['-c',script,path.join(ROOT,'scripts/migration/yclients/stage_legacy_xls.py'),file,tenant],
  {encoding:'utf8',timeout:30000,maxBuffer:64*1024*1024,stdio:['ignore','pipe','pipe']});
 check(!result.error&&result.status===0,'SOURCE_UPDATE_XLS_PARSE_FAILED');
 let parsed;try{parsed=JSON.parse(result.stdout);}catch{check(false,'SOURCE_UPDATE_XLS_PARSE_FAILED');}
 check(parsed.sha===sha&&Array.isArray(parsed.rows)&&parsed.rows.length>0&&parsed.rows.length<=100000,'SOURCE_UPDATE_XLS_PARSE_FAILED');
 return parsed.rows;
}

const ITEM_KEYS=['line_number','service_id','name_snapshot','base_unit_price_minor','final_amount_minor','quantity','discount_bps','duration_minutes','resource_id'];
const itemPayload=row=>Object.fromEntries(ITEM_KEYS.map(k=>[k,row[k]??null]));
const sortedItems=rows=>[...rows].sort((a,b)=>Number(a.line_number)-Number(b.line_number));
function preserveItemResources(oldItems,newItems){
 for(const item of oldItems){
  check(!item.retail_item_id&&!item.client_product_unit_id&&!item.sale_item_id,'SOURCE_UPDATE_LINKED_ITEM',409);
  if(!item.resource_id)continue;
  check(item.service_id,'SOURCE_UPDATE_RESOURCE_REVIEW_REQUIRED',409);
  const matches=newItems.filter(fresh=>fresh.line_number===item.line_number&&fresh.service_id===item.service_id&&name(fresh.name_snapshot)===name(item.name_snapshot));
  check(matches.length===1,'SOURCE_UPDATE_RESOURCE_REVIEW_REQUIRED',409);matches[0].resource_id=item.resource_id;
 }
 return newItems;
}

function requestValid(tx,actor,r,files){
 check(r.networkId===tx.networkId&&actor.networkId===tx.networkId,'NETWORK_FORBIDDEN',403);
 check(actor.allowedActions?.includes('WF-27'),'ROLE_FORBIDDEN',403);
 check(r.mappingVersion===SNAPSHOT_UPDATE_VERSION&&r.sourceSystem==='yclients'&&/^\d+$/.test(r.sourceTenant??'')&&['preview','apply'].includes(r.mode),'SOURCE_UPDATE_REQUEST_INVALID');
 check(Array.isArray(r.records)&&r.records.length>0&&r.records.length<=100,'SOURCE_UPDATE_ROWS_INVALID');
 check(Array.isArray(r.sourceFileIds)&&r.sourceFileIds.length>0&&new Set(r.sourceFileIds.map(String)).size===r.sourceFileIds.length&&object(r.checksums)&&files instanceof Map,'SOURCE_UPDATE_FILES_REQUIRED');
 for(const id of r.sourceFileIds)check(ID.test(String(id))&&HASH.test(r.checksums[id]??'')&&files.has(String(id)),'SOURCE_UPDATE_FILES_REQUIRED');
 for(const row of r.records){
  check(exactKeys(row,['module','externalId','data'])&&row.module==='yclients_visit_snapshot_updates'&&
   exactKeys(row.data,['visitId','expectedRevision','legacyVisitId','expectedSourceContentHash','expectedSourceKey','fresh'],['endsAt','preserveSourceOverlap','sourceOverlapReason'])&&
   ((!Object.hasOwn(row.data,'preserveSourceOverlap')&&!Object.hasOwn(row.data,'sourceOverlapReason'))||
    row.data.preserveSourceOverlap===true&&Object.hasOwn(row.data,'endsAt')&&typeof row.data.sourceOverlapReason==='string'&&row.data.sourceOverlapReason.trim().length>0)&&
   ID.test(row.data.visitId??'')&&ID.test(row.data.legacyVisitId??'')&&Number.isSafeInteger(row.data.expectedRevision)&&row.data.expectedRevision>0&&
   HASH.test(row.data.expectedSourceContentHash??'')&&HASH.test(row.data.expectedSourceKey??'')&&row.externalId===row.data.expectedSourceKey,
   'SOURCE_UPDATE_ROWS_INVALID');
 }
 if(r.records.some(row=>row.data.preserveSourceOverlap))check(actor.superuser===true,'ROLE_FORBIDDEN',403);
 check(new Set(r.records.map(row=>row.data.visitId)).size===r.records.length&&new Set(r.records.map(row=>row.data.legacyVisitId)).size===r.records.length,'SOURCE_UPDATE_ROWS_DUPLICATE');
 if(r.mode==='apply')check(r.confirm===true&&HASH.test(r.previewHash??'')&&typeof r.backupReference==='string','SOURCE_UPDATE_PREVIEW_REQUIRED');
}

/** Existing native imports only. Dependencies injection is restricted to tests. */
export async function updateSourceVisitSnapshots(tx,actor,r,{files,verifyBackup,parseSource,dependencies:provided}={}){
 const d=provided??await dependencies();
 try{
  requestValid(tx,actor,r,files);
  const visible=(handle,row)=>{d.requireRecord(actor,row);check(d.filterRecords(actor,handle,[row]).length===1,'ROLE_FORBIDDEN',403);return row;};
  const list=async(handle,options={})=>{const rows=await tx.list(handle,{...options,limit:100000});check(rows.length<100000,'SOURCE_UPDATE_SCAN_LIMIT',503);return rows.map(row=>visible(handle,row));};
  const parsedBySha=new Map();
  for(const requested of r.records){
   const fresh=requested.data.fresh,sha=fresh?.sourceFileSha256;
   check(HASH.test(sha??''),'SOURCE_UPDATE_FRESH_INVALID');
   const ids=r.sourceFileIds.map(String).filter(id=>r.checksums[id]===sha);check(ids.length===1,'SOURCE_UPDATE_FILE_UNVERIFIED',409);
   if(!parsedBySha.has(sha)){
    const rows=await (parseSource??parseAttachedSource)(files.get(ids[0]),sha,r.sourceTenant,d);
    check(Array.isArray(rows)&&rows.length>0&&rows.length<=100000,'SOURCE_UPDATE_XLS_PARSE_FAILED');
    for(const row of rows)validateNormalizedSourceRow(row,r.sourceTenant,sha);
    parsedBySha.set(sha,rows);
   }
   validateNormalizedSourceRow(fresh,r.sourceTenant,sha);
   const matches=parsedBySha.get(sha).filter(row=>row.sourceKey===fresh.sourceKey);
   check(matches.length===1&&sourceSnapshotDigest(matches[0])===sourceSnapshotDigest(fresh),'SOURCE_UPDATE_PACKET_MISMATCH',409);
  }
  // No native writer can add financial facts/config drift between snapshot and write.
  await tx.lock(`visit-day-integrity:${tx.networkId}`);
  const branches=await list('branches',{where:{code:`YC-${r.sourceTenant}`,active:'true'}});
  check(branches.length===1&&branches[0].active===true&&branches[0].timezone,'SOURCE_UPDATE_BRANCH_MISMATCH',409);
  const branch=branches[0];d.requireBranch(actor,branch.recordID);
  await tx.lock(`materialize-visits:${tx.networkId}:${branch.recordID}`);
  for(const id of r.records.map(row=>row.data.legacyVisitId).sort())await tx.get('legacy_visits',id,{lock:'nowait'});
  for(const id of r.records.map(row=>row.data.visitId).sort())await tx.get('visits',id,{lock:'nowait'});
  const handles=['branches','legacy_visits','visits','visit_items','external_ids','import_runs','services','service_offers','lifecycle_states',
   'service_deliveries','sales','money_movements','payment_intents','product_movements','reservations','resources'];
  const tables=[...new Set(handles.map(handle=>tx.module(handle).table))].sort();
  await tx.query(`LOCK TABLE ${tables.map(d.identifier).join(', ')} IN SHARE ROW EXCLUSIVE MODE NOWAIT`);
  const lockedBranch=visible('branches',await tx.get('branches',branch.recordID));
  check(sourceSnapshotDigest(lockedBranch)===sourceSnapshotDigest(branch),'SOURCE_UPDATE_CONTEXT_CHANGED',409);
  const states=await list('lifecycle_states',{where:{entity_kind:'visit',active:'true'}}),statesByCode=new Map();
  for(const code of Object.values(d.SOURCE_VISIT_STATES)){
   const matches=states.filter(state=>state.code===code);check(matches.length===1,'SOURCE_VISIT_STATE_UNMAPPED');statesByCode.set(code,matches[0]);
  }
  const offers=await list('service_offers',{where:{branch_id:branch.recordID}}),services=[];
  for(const id of [...new Set(offers.map(offer=>offer.service_id))].sort())services.push(visible('services',await tx.get('services',id)));
  const serviceGroups=new Map();for(const service of services){const k=d.normalizedSourceName(service.name),group=serviceGroups.get(k)??[];group.push(service);serviceGroups.set(k,group);}
  const serviceIds=new Map([...serviceGroups].filter(([,group])=>group.length===1).map(([k,group])=>[k,group[0].recordID]));
  const legacyRows=await list('legacy_visits',{where:{branch_id:branch.recordID}});
  const legacyIdentities=new Map();for(const row of legacyRows){const k=identity(rawSource(row),d.normalizeContact);if(k){const group=legacyIdentities.get(k)??[];group.push(row);legacyIdentities.set(k,group);}}
  const freshRows=[...parsedBySha.values()].flat(),freshIdentities=new Map();
  for(const row of freshRows){const k=identity(row.visit,d.normalizeContact);if(k){const group=freshIdentities.get(k)??[];group.push(row);freshIdentities.set(k,group);}}
  const planned=[];
  for(const {data:request} of r.records){
   const source=visible('legacy_visits',await tx.get('legacy_visits',request.legacyVisitId,{lock:'nowait'}));
   const visit=visible('visits',await tx.get('visits',request.visitId,{lock:'nowait'}));
   check(visit.revision===request.expectedRevision,'REVISION_CONFLICT',409);
   check(visit.origin==='import'&&source.branch_id===branch.recordID&&visit.branch_id===branch.recordID&&source.visit_id===visit.recordID&&
    visit.source_legacy_visit_id===source.recordID&&source.source_key===request.expectedSourceKey&&source.content_hash===request.expectedSourceContentHash&&
    visit.source_key===source.source_key&&visit.source_file_sha256===source.source_file_sha256&&visit.source_content_hash===source.content_hash,
    'SOURCE_UPDATE_PROVENANCE_MISMATCH',409);
   const mappings=[];
   for(const entity of ['legacy_visits','visits']){
    const rows=await list('external_ids',{where:{source_system:'yclients',source_tenant:r.sourceTenant,entity_kind:entity,external_id:source.source_key}});
    check(rows.length===1&&rows[0].target_module===entity&&rows[0].target_record_id===(entity==='visits'?visit.recordID:source.recordID)&&rows[0].import_run_id,'SOURCE_UPDATE_MAPPING_UNVERIFIED',409);mappings.push(rows[0]);
   }
   const originalRun=visible('import_runs',await tx.get('import_runs',mappings[0].import_run_id));
   check(originalRun.state==='succeeded'&&originalRun.source_system==='yclients'&&Array.isArray(originalRun.source_files)&&originalRun.source_files.length>0&&Object.values(originalRun.source_checksums_json??{}).includes(source.source_file_sha256),'SOURCE_UPDATE_MAPPING_UNVERIFIED',409);
   const key=identity(rawSource(source),d.normalizeContact,{required:true});
   check(key===identity(request.fresh.visit,d.normalizeContact,{required:true}),'SOURCE_UPDATE_IDENTITY_MISMATCH',409);
   check(legacyIdentities.get(key)?.length===1&&legacyIdentities.get(key)[0].recordID===source.recordID&&freshIdentities.get(key)?.length===1,'SOURCE_UPDATE_IDENTITY_AMBIGUOUS',409);
   check(visit.starts_at===d.sourceLocalToInstant(source.starts_at_local,branch.timezone),'SOURCE_UPDATE_LOCAL_START_CHANGED',409);
   const oldCode=d.SOURCE_VISIT_STATES[source.operator_correction_json?.status??source.status],freshCode=d.SOURCE_VISIT_STATES[request.fresh.visit.status];
   const currentState=visible('lifecycle_states',await tx.get('lifecycle_states',visit.state_id));
   check(currentState.entity_kind==='visit'&&oldCode&&freshCode&&(currentState.code===oldCode||currentState.code===freshCode),'SOURCE_UPDATE_LOCAL_STATE_CHANGED',409);
   const freshSource={...source,source_key:request.fresh.sourceKey,source_file_sha256:request.fresh.sourceFileSha256,content_hash:request.fresh.contentHash,
    starts_at_local:request.fresh.visit.starts_at_local,client_name:request.fresh.visit.client_name,employee_name:request.fresh.visit.employee_name,
    status:request.fresh.visit.status,source_visit_json:request.fresh.visit,services_json:request.fresh.services,operator_correction_json:{}};
   const plan=d.planSourceVisit(freshSource,{timeZone:branch.timezone,state:statesByCode.get(freshCode),clientId:visit.client_id??null,employeeId:visit.employee_id??null,serviceIds});
   const oldItems=sortedItems(await list('visit_items',{where:{visit_id:visit.recordID}}));
   const newItems=sortedItems(preserveItemResources(oldItems,plan.items));
   const itemsChanged=sourceSnapshotDigest(oldItems.map(itemPayload))!==sourceSnapshotDigest(newItems.map(itemPayload));
   const patch={client_name_snapshot:plan.visit.client_name_snapshot,state_id:plan.visit.state_id,note:plan.visit.note};
   if(Object.hasOwn(request,'endsAt')){
    d.requireOperationPermission(actor,'manual_duration');
    check(typeof request.endsAt==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.000)?Z$/.test(request.endsAt)&&Number.isFinite(Date.parse(request.endsAt))&&
     new Date(request.endsAt).toISOString()===(request.endsAt.length===20?request.endsAt.slice(0,-1)+'.000Z':request.endsAt),'SOURCE_UPDATE_END_INVALID');
    const minutes=(Date.parse(request.endsAt)-Date.parse(visit.starts_at))/60000;
    check(Number.isSafeInteger(minutes)&&minutes>0&&minutes<=1440,'SOURCE_UPDATE_END_INVALID');
    patch.ends_at=new Date(request.endsAt).toISOString();patch.duration_minutes=String(minutes);
   }
   const changedPatch=Object.fromEntries(Object.entries(patch).filter(([k,v])=>(visit[k]??null)!==(v??null)));
   const changed=itemsChanged||Object.keys(changedPatch).length>0;
   const facts=[];
   for(const handle of ['service_deliveries','sales','money_movements','payment_intents'])facts.push(...await list(handle,{where:{visit_id:visit.recordID}}));
   for(const item of oldItems)for(const handle of ['service_deliveries','product_movements'])facts.push(...await list(handle,{where:{visit_item_id:item.recordID}}));
   check(!changed||facts.length===0,'SOURCE_UPDATE_POSTED_FACT',409);
   const resourceIds=[...new Set([visit.resource_id,...newItems.map(item=>item.resource_id)].filter(Boolean))].sort(),resources=[];
   for(const id of resourceIds){const resource=visible('resources',await tx.get('resources',id));check(resource.branch_id===branch.recordID,'RESOURCE_BRANCH_FORBIDDEN',403);resources.push(resource);}
   if(request.preserveSourceOverlap)check(resourceIds.length===0,'SOURCE_OVERLAP_RESOURCE_FORBIDDEN',409);
   const reservations=await list('reservations',{where:{visit_id:visit.recordID}});
   // Replacement cannot orphan a reservation's visit_item_id.
   check(!itemsChanged||!reservations.some(row=>row.visit_item_id&&row.state!=='released'),'SOURCE_UPDATE_ITEM_RESERVATION',409);
   planned.push({source,visit,oldItems,newItems,itemsChanged,patch:changedPatch,changed,preserveSourceOverlap:request.preserveSourceOverlap===true,sourceOverlapReason:request.sourceOverlapReason,state:statesByCode.get(freshCode),resourceIds,
    evidence:{source:snap(source),visit:snap(visit),items:oldItems.map(snap),mappings:mappings.map(snap),originalRun:snap(originalRun),currentState:snap(currentState),facts:facts.map(snap),resources:resources.map(snap),reservations:reservations.map(snap)}});
  }
  const scheduleRows=planned.filter(row=>row.changed&&(Object.hasOwn(row.patch,'state_id')||Object.hasOwn(row.patch,'ends_at')));
  const slotKeys=new Set();
  for(const row of scheduleRows){
   if(row.visit.employee_id)slotKeys.add(`employee:${row.visit.employee_id}`);
   for(const id of row.resourceIds)slotKeys.add(`resource:${id}`);
  }
  for(const key of [...slotKeys].sort())await tx.lock(`slot:${tx.networkId}:${key}`);
  for(const row of scheduleRows){
   const end=row.patch.ends_at??row.visit.ends_at;
   if(!row.state.occupies_slot||!end)continue;
   check(row.visit.employee_id||row.resourceIds.length===0,'SOURCE_UPDATE_EMPLOYEE_REQUIRED',409);
   if(!row.preserveSourceOverlap)await d.requireCompleteVisitSlots(tx,{branchId:branch.recordID,employeeId:row.visit.employee_id,resourceIds:row.resourceIds,from:row.visit.starts_at,to:end,excludeVisitId:row.visit.recordID});
  }
  const businessRequest={networkId:r.networkId,sourceSystem:r.sourceSystem,sourceTenant:r.sourceTenant,mappingVersion:r.mappingVersion,sourceFileIds:r.sourceFileIds,checksums:r.checksums,records:r.records};
  const previewHash=sourceSnapshotDigest({version:SNAPSHOT_UPDATE_VERSION,request:businessRequest,branch:snap(branch),states:states.map(snap),offers:offers.map(snap),services:services.map(snap),
   legacyIdentities:legacyRows.map(snap),sourceFiles:[...parsedBySha].map(([sha,rows])=>({sha,digest:sourceSnapshotDigest(rows)})),planned:planned.map(({source,visit,oldItems,state,resourceIds,evidence,...row})=>({...row,evidence,resourceIds}))});
  const counts={requested:planned.length,updated:planned.filter(row=>row.changed).length,unchanged:planned.filter(row=>!row.changed).length,replacedItems:planned.filter(row=>row.itemsChanged).reduce((sum,row)=>sum+row.newItems.length,0)};
  if(r.mode==='preview')return{previewHash,counts,visits:planned.map(row=>({visitId:row.visit.recordID,legacyVisitId:row.source.recordID,patch:row.patch,itemsChanged:row.itemsChanged,items:row.newItems}))};
  check(r.previewHash===previewHash,'SOURCE_UPDATE_PREVIEW_CHANGED',409);
  await (verifyBackup??d.verifyMigrationBackup)(r.backupReference);
  const now=d.timestamp();
  const run=await tx.create('import_runs',{source_system:'yclients',source_files:r.sourceFileIds,source_checksums_json:r.checksums,mapping_version:r.mappingVersion,mode:'apply',state:'succeeded',counts_json:counts,issues_json:[],backup_reference:r.backupReference,approved_by:actor.id,started_at:now,finished_at:now},{audit:true});
  const visits=[];
  for(const [index,row] of planned.entries()){
   if(!row.changed){
    const fresh=r.records[index].data.fresh;
    if(row.preserveSourceOverlap)await tx.audit('visits',row.visit.recordID,'source_overlap_preserved',row.visit,{...row.visit,source_overlap_evidence:{importRunId:run.recordID,sourceFileSha256:fresh.sourceFileSha256,sourceKey:fresh.sourceKey,contentHash:fresh.contentHash,excelRowStart:fresh.excelRowStart,excelRowEnd:fresh.excelRowEnd,endsAt:row.visit.ends_at,requestDigest:sourceSnapshotDigest(businessRequest),reason:row.sourceOverlapReason}},row.sourceOverlapReason);
    visits.push(row.visit);continue;
   }
   const scheduleChanged=Object.hasOwn(row.patch,'state_id')||Object.hasOwn(row.patch,'ends_at');
   if(scheduleChanged)await d.releaseReservations(tx,row.visit.recordID);
   if(row.itemsChanged){
    const m=tx.module('visit_items');
    for(const item of row.oldItems){
     await tx.query(`UPDATE ${d.identifier(m.table)} SET deleted_at=now(),deleted_by=$1,revision=revision+1 WHERE id=$2 AND rel_module=$3 AND rel_namespace=$4 AND deleted_at IS NULL`,[tx.actorId,item.recordID,String(m.moduleID),String(tx.registry.namespaceID)]);
     await tx.audit('visit_items',item.recordID,'source_update',item,null,'Verified YCLIENTS snapshot replacement');
    }
    for(const item of row.newItems)await tx.create('visit_items',{...item,visit_id:row.visit.recordID},{audit:true});
   }
   // Even an item-only replacement invalidates cards and subsequent revision pins.
   const updated=await tx.update('visits',row.visit.recordID,Object.keys(row.patch).length?row.patch:{note:row.visit.note??null},{expectedRevision:row.visit.revision});
   const fresh=r.records[index].data.fresh;
   await tx.audit('visits',row.visit.recordID,'source_update',row.visit,{...updated,source_update_evidence:{importRunId:run.recordID,sourceFileSha256:fresh.sourceFileSha256,sourceKey:fresh.sourceKey,contentHash:fresh.contentHash,excelRowStart:fresh.excelRowStart,excelRowEnd:fresh.excelRowEnd,requestDigest:sourceSnapshotDigest(businessRequest),...(row.preserveSourceOverlap?{preserveSourceOverlap:true,sourceOverlapReason:row.sourceOverlapReason}:{})}},row.preserveSourceOverlap?row.sourceOverlapReason:'Verified YCLIENTS snapshot update; original archive retained');
   if(!row.preserveSourceOverlap&&scheduleChanged&&row.state.occupies_slot&&updated.ends_at&&updated.employee_id)await d.reserve(tx,updated,{confirmation_required:false},row.resourceIds);
   visits.push(updated);
  }
  return{run,previewHash,counts,visits};
 }catch(error){
  if(error instanceof SnapshotError&&d.DomainError)throw new d.DomainError(error.code,'Корректировка исходной записи не прошла проверку',error.status);
  throw error;
 }
}
