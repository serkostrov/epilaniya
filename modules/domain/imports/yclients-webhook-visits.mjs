import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';

export const YCLIENTS_WEBHOOK_VISITS_VERSION='yclients-webhook-visits-v1';
export const YCLIENTS_WEBHOOK_NEW_VISITS_VERSION='yclients-webhook-new-visits-v1';
export const YCLIENTS_WEBHOOK_ALIAS_VERSION='yclients-webhook-archive-alias-v1';
const ID=/^[1-9][0-9]{0,18}$/,HASH=/^[a-f0-9]{64}$/;
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const MAX_RECORDS=100000,MAX_CAPTURE_FILES=20000,MAX_CAPTURE_BYTES=256*1024*1024;
const object=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const stable=x=>Array.isArray(x)?x.map(stable):object(x)?Object.fromEntries(Object.keys(x).sort().map(k=>[k,stable(x[k])])):x;
export const webhookVisitsDigest=x=>createHash('sha256').update(JSON.stringify(stable(x))).digest('hex');
const sha=x=>createHash('sha256').update(x).digest('hex');
class WebhookVisitError extends Error{constructor(code,status=422){super(code);this.code=code;this.status=status;}}
const check=(ok,code,status=422)=>{if(!ok)throw new WebhookVisitError(code,status);};
const keys=(x,required)=>object(x)&&Object.keys(x).length===required.length&&required.every(k=>Object.hasOwn(x,k));
const numeric=x=>typeof x==='number'&&Number.isSafeInteger(x)&&x>0?String(x):typeof x==='string'&&ID.test(x)?x:null;
const name=x=>typeof x==='string'?x.normalize('NFKC').trim().replace(/\s+/gu,' ').toLocaleLowerCase('ru').replaceAll('ё','е'):'';
const nameTokens=value=>name(value).split(' ').filter(Boolean).sort();
const sameNameTokens=(left,right)=>JSON.stringify(nameTokens(left))===JSON.stringify(nameTokens(right));
const wall=x=>typeof x==='string'?x.slice(0,19).replace(' ','T'):'';
const snap=row=>({id:row.recordID,revision:row.revision,digest:webhookVisitsDigest(row)});
// Native store.encode omits a scalar empty note. Keep every other value exact.
const visitField=(key,value)=>key==='note'&&value===''?null:value;
const visitProjection=projection=>Object.fromEntries(Object.entries(projection).map(([key,value])=>[key,visitField(key,value)]));
const itemKeys=['line_number','service_id','name_snapshot','base_unit_price_minor','final_amount_minor','quantity','discount_bps','duration_minutes','resource_id'];
const itemPayload=row=>Object.fromEntries(itemKeys.map(k=>[k,row[k]??null]));
const sorted=rows=>[...rows].sort((a,b)=>Number(a.line_number)-Number(b.line_number));
const itemDigest=rows=>webhookVisitsDigest(sorted(rows).map(itemPayload));
const STATUS=Object.freeze({'-1':'no_show','0':'booked','1':'arrived','2':'confirmed'});
const CATALOG_TENANTS=['epilaniya-catalog-20260925','624783'];

function sourceClientFullName(client){
 const fields=['surname','name','patronymic'];
 check(fields.every(key=>client[key]==null||typeof client[key]==='string')&&
  (client.display_name==null||typeof client.display_name==='string'),'WEBHOOK_CLIENT_NAME_CONFLICT',409);
 const composed=fields.map(key=>client[key]?.trim()??'').filter(Boolean).join(' ');
 const display=typeof client.display_name==='string'&&client.display_name.trim()?client.display_name.trim():null;
 if(display&&fields.some(key=>name(client[key])))check(sameNameTokens(display,composed),'WEBHOOK_CLIENT_NAME_CONFLICT',409);
 const full=display??composed;check(name(full),'WEBHOOK_IDENTITY_INVALID');return full;
}

function baselineTimeMicros(value){
 check(typeof value==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:?\d{2})$/.test(value),'WEBHOOK_NEW_BASELINE_TIME_INVALID',409);
 const fraction=value.match(/\.(\d{1,6})(?=Z|[+-])/u)?.[1]??'';
 let instant;try{instant=canonicalWebhookTime(value.replace(/\.\d{1,6}(?=Z|[+-])/u,''));}catch{check(false,'WEBHOOK_NEW_BASELINE_TIME_INVALID',409);}
 return BigInt(Date.parse(instant))*1000n+BigInt(fraction.padEnd(6,'0')||'0');
}

/** Explicit offsets only; JS rollover and offset coercion are forbidden. */
export function canonicalWebhookTime(value){
 check(typeof value==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.000)?(?:Z|[+-]\d{2}:?\d{2})$/.test(value),'WEBHOOK_TIME_INVALID');
 const local=value.slice(0,19),ms=Date.parse(local+'Z');
 check(Number(local.slice(0,4))>0&&Number.isFinite(ms)&&new Date(ms).toISOString().slice(0,19)===local,'WEBHOOK_TIME_INVALID');
 const offset=value.slice(value[19]==='.'?23:19),parts=offset==='Z'?null:offset.replace(':','');
 if(parts)check(Number(parts.slice(1,3))<=14&&Number(parts.slice(3,5))<=59&&(Number(parts.slice(1,3))<14||parts.slice(3,5)==='00'),'WEBHOOK_TIME_INVALID');
 const normalized=parts?local+parts.slice(0,3)+':'+parts.slice(3):local+'Z',instant=Date.parse(normalized);
 check(Number.isFinite(instant),'WEBHOOK_TIME_INVALID');return new Date(instant).toISOString();
}

/** Validate even injected receipts against the original raw bytes. */
export function validateWebhookReceipt(envelope){
 check(object(envelope)&&envelope.version===1&&envelope.provider==='yclients'&&envelope.verification==='unverified'&&UUID.test(envelope.receiptId??'')&&
  typeof envelope.receivedAt==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(envelope.receivedAt)&&
  Number.isFinite(Date.parse(envelope.receivedAt))&&new Date(envelope.receivedAt).toISOString()===envelope.receivedAt&&
  typeof envelope.contentType==='string'&&/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(envelope.contentType)&&
  Number.isSafeInteger(envelope.bytes)&&envelope.bytes>0&&envelope.bytes<=10*1024*1024&&HASH.test(envelope.sha256??'')&&
  typeof envelope.bodyBase64==='string','WEBHOOK_RECEIPT_INVALID');
 const raw=Buffer.from(envelope.bodyBase64,'base64');
 check(raw.toString('base64')===envelope.bodyBase64&&raw.length===envelope.bytes&&sha(raw)===envelope.sha256,'WEBHOOK_RECEIPT_CHECKSUM_MISMATCH',409);
 let payload;try{payload=JSON.parse(raw.toString('utf8'));}catch{check(false,'WEBHOOK_PAYLOAD_INVALID');}
 check(object(payload),'WEBHOOK_PAYLOAD_INVALID');
 return{envelope,payload};
}

/** The request supplies receipt UUIDs, never filesystem paths. No symlink reads. */
export async function loadYclientsWebhookReceipts({ROOT}){
 const dir=path.join(ROOT,'.runtime/yclients-capture/inbox'),entries=await fs.readdir(dir,{withFileTypes:true});
 check(entries.length<=MAX_CAPTURE_FILES,'WEBHOOK_CAPTURE_SCAN_LIMIT',503);
 const receipts=[];let total=0;
 for(const entry of entries.sort((a,b)=>a.name.localeCompare(b.name))){
  if(!entry.name.endsWith('.json'))continue;
  check(entry.isFile()&&/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[a-f0-9-]{36}\.json$/.test(entry.name),'WEBHOOK_CAPTURE_FILE_INVALID');
  const file=await fs.open(path.join(dir,entry.name),fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
  let bytes;
  try{const stat=await file.stat();check(stat.isFile()&&stat.size>0&&stat.size<=15*1024*1024,'WEBHOOK_CAPTURE_FILE_INVALID');total+=stat.size;
   check(total<=MAX_CAPTURE_BYTES,'WEBHOOK_CAPTURE_SCAN_LIMIT',503);bytes=await file.readFile();check(bytes.length===stat.size,'WEBHOOK_CAPTURE_FILE_CHANGED',409);
  }finally{await file.close();}
  let envelope;try{envelope=JSON.parse(bytes.toString('utf8'));}catch{check(false,'WEBHOOK_RECEIPT_INVALID');}
  validateWebhookReceipt(envelope);
  check(entry.name===`${envelope.receivedAt.replace(/[:.]/g,'-')}-${envelope.receiptId}.json`,'WEBHOOK_CAPTURE_FILE_INVALID');
  receipts.push(envelope);
 }
 return receipts;
}

export async function loadYclientsStaffCrosswalk({ROOT}){
 const file=await fs.open(path.join(ROOT,'.runtime/widget-booking-20260928/staff-crosswalk.json'),fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
 let raw;try{const stat=await file.stat();check(stat.isFile()&&stat.size>0&&stat.size<=4*1024*1024,'WEBHOOK_STAFF_CROSSWALK_INVALID');raw=await file.readFile();}finally{await file.close();}
 let document;try{document=JSON.parse(raw.toString('utf8'));}catch{check(false,'WEBHOOK_STAFF_CROSSWALK_INVALID');}
 return{document,sha256:sha(raw)};
}

async function dependencies(){
 const modules=await Promise.all([import('../access/auth.mjs'),import('./source-visit-plan.mjs'),import('../store.mjs'),import('../crm/clients.mjs'),
  import('../visits/booking.mjs'),import('../access/operation-permissions.mjs'),import('./migration-backup.mjs'),import('../config.mjs'),import('../errors.mjs'),import('../visits/incomplete-visit-slots.mjs')]);
 return Object.assign({},...modules);
}

function validateRequest(tx,actor,r){
 const creating=r.mappingVersion===YCLIENTS_WEBHOOK_NEW_VISITS_VERSION,aliasOnly=r.mappingVersion===YCLIENTS_WEBHOOK_ALIAS_VERSION;
 check(actor.superuser===true&&actor.allowedActions?.includes('WF-27'),'ROLE_FORBIDDEN',403);
 check(r.networkId===tx.networkId&&actor.networkId===tx.networkId,'NETWORK_FORBIDDEN',403);
 check(r.sourceSystem==='yclients'&&numeric(r.sourceTenant)===r.sourceTenant&&[YCLIENTS_WEBHOOK_VISITS_VERSION,YCLIENTS_WEBHOOK_NEW_VISITS_VERSION,YCLIENTS_WEBHOOK_ALIAS_VERSION].includes(r.mappingVersion)&&['preview','apply'].includes(r.mode),'WEBHOOK_REQUEST_INVALID');
 check(Array.isArray(r.records)&&r.records.length>0&&r.records.length<=100,'WEBHOOK_ROWS_INVALID');
 check(Array.isArray(r.sourceFileIds)&&r.sourceFileIds.length>0&&r.sourceFileIds.every(id=>typeof id==='string'&&ID.test(id))&&
  new Set(r.sourceFileIds).size===r.sourceFileIds.length&&object(r.checksums)&&Object.keys(r.checksums).length===r.sourceFileIds.length&&
  r.sourceFileIds.every(id=>HASH.test(r.checksums[id]??'')),'WEBHOOK_SOURCE_FILES_INVALID');
 for(const row of r.records){
  if(creating){check(keys(row,['module','externalId','data'])&&row.module==='yclients_webhook_new_visits'&&numeric(row.externalId)===row.externalId&&
   keys(row.data,['receiptId','payloadSha256','clientId','expectedClientRevision','baselineImportRunId'])&&UUID.test(row.data.receiptId??'')&&HASH.test(row.data.payloadSha256??'')&&
   typeof row.data.clientId==='string'&&ID.test(row.data.clientId)&&Number.isSafeInteger(row.data.expectedClientRevision)&&row.data.expectedClientRevision>0&&
   typeof row.data.baselineImportRunId==='string'&&ID.test(row.data.baselineImportRunId),'WEBHOOK_ROWS_INVALID');continue;}
  check(keys(row,['module','externalId','data'])&&row.module===(aliasOnly?'yclients_webhook_archive_aliases':'yclients_webhook_visits')&&numeric(row.externalId)===row.externalId&&
  keys(row.data,['receiptId','payloadSha256','visitId','expectedRevision','legacyVisitId','expectedLegacyRevision'])&&UUID.test(row.data.receiptId??'')&&HASH.test(row.data.payloadSha256??'')&&
  typeof row.data.visitId==='string'&&ID.test(row.data.visitId)&&typeof row.data.legacyVisitId==='string'&&ID.test(row.data.legacyVisitId)&&
  Number.isSafeInteger(row.data.expectedRevision)&&row.data.expectedRevision>0&&Number.isSafeInteger(row.data.expectedLegacyRevision)&&row.data.expectedLegacyRevision>0,
  'WEBHOOK_ROWS_INVALID');
 }
 for(const key of creating?['externalId','receiptId']:['externalId','visitId','legacyVisitId','receiptId'])check(new Set(r.records.map(row=>row[key]??row.data[key])).size===r.records.length,'WEBHOOK_ROWS_DUPLICATE');
 if(r.mode==='apply')check(r.confirm===true&&HASH.test(r.previewHash??'')&&typeof r.backupReference==='string'&&r.backupReference.trim(),'WEBHOOK_PREVIEW_REQUIRED');
}

/** Manual WF-27 only. Source status is observation; this creates no posted facts. */
export async function syncYclientsWebhookVisits(tx,actor,r,{dependencies:provided,loadReceipts,loadStaffCrosswalk,verifyBackup}={}){
 const d=provided??await dependencies();
 try{
  validateRequest(tx,actor,r);
  const creating=r.mappingVersion===YCLIENTS_WEBHOOK_NEW_VISITS_VERSION,aliasOnly=r.mappingVersion===YCLIENTS_WEBHOOK_ALIAS_VERSION;
  const visible=(handle,row)=>{check(row&&row.network_id===tx.networkId,'NETWORK_FORBIDDEN',403);d.requireRecord(actor,row);check(d.filterRecords(actor,handle,[row]).length===1,'ROLE_FORBIDDEN',403);return row;};
  const list=async(handle,where={})=>{const rows=await tx.list(handle,{where,limit:MAX_RECORDS});check(rows.length<MAX_RECORDS,'WEBHOOK_DOMAIN_SCAN_LIMIT',503);return rows.map(row=>visible(handle,row));};
  const get=async(handle,id,options={})=>visible(handle,await tx.get(handle,id,options));
  const envelopes=await (loadReceipts??loadYclientsWebhookReceipts)(d);
  check(Array.isArray(envelopes)&&envelopes.length<=MAX_CAPTURE_FILES,'WEBHOOK_CAPTURE_SCAN_LIMIT',503);
  const receipts=envelopes.map(validateWebhookReceipt),byReceipt=new Map();
  for(const row of receipts){check(!byReceipt.has(row.envelope.receiptId),'WEBHOOK_RECEIPT_DUPLICATE',409);byReceipt.set(row.envelope.receiptId,row);}
  const sourcePacket=[];
  for(const request of r.records){
   const stored=byReceipt.get(request.data.receiptId);
   check(stored&&stored.envelope.sha256===request.data.payloadSha256,'WEBHOOK_RECEIPT_NOT_FOUND',409);
   check(Object.values(r.checksums).includes(stored.envelope.sha256),'WEBHOOK_SOURCE_FILES_INVALID');
   const candidateRows=receipts.filter(({payload:p})=>p.resource==='record'&&
    (numeric(p.company_id)===r.sourceTenant||numeric(p.data?.company_id)===r.sourceTenant)&&
    (numeric(p.resource_id)===request.externalId||numeric(p.data?.id)===request.externalId));
   check(candidateRows.length>0,'WEBHOOK_RECORD_INVALID');
   const versions=candidateRows.map(row=>{
    const p=row.payload;check(object(p.data)&&numeric(p.company_id)===r.sourceTenant&&numeric(p.data.company_id)===r.sourceTenant&&
     numeric(p.resource_id)===request.externalId&&numeric(p.data.id)===request.externalId,'WEBHOOK_SOURCE_SCOPE_MISMATCH',409);
    return{...row,sourceVersion:canonicalWebhookTime(p.data.last_change_date)};
   }).sort((a,b)=>a.sourceVersion.localeCompare(b.sourceVersion));
   const latest=versions.at(-1),latestTies=versions.filter(row=>row.sourceVersion===latest.sourceVersion);
   check(new Set(latestTies.map(row=>row.envelope.sha256)).size===1,'WEBHOOK_SOURCE_VERSION_CONFLICT',409);
   check(latestTies.some(row=>row.envelope.receiptId===stored.envelope.receiptId)&&latest.envelope.sha256===stored.envelope.sha256,'WEBHOOK_SOURCE_VERSION_STALE',409);
   const data=stored.payload.data;
   check(!data.deleted&&stored.payload.status!=='delete'&&data.status!=='delete','WEBHOOK_DELETE_REVIEW_REQUIRED',409);
   check(Object.hasOwn(STATUS,String(data.attendance))&&[-1,0,1,2].includes(data.attendance),'WEBHOOK_ATTENDANCE_UNKNOWN');
   canonicalWebhookTime(data.create_date);
   check(object(data.client)&&typeof data.client.phone==='string','WEBHOOK_IDENTITY_INVALID');
   const clientFullName=sourceClientFullName(data.client);
   check(numeric(data.staff_id)&&(!data.staff||numeric(data.staff.id)===numeric(data.staff_id)),'WEBHOOK_STAFF_ID_INVALID');
   sourcePacket.push({request,envelope:stored.envelope,data,clientFullName,sourceVersion:latest.sourceVersion});
  }
  const crosswalk=await (loadStaffCrosswalk??loadYclientsStaffCrosswalk)(d);
  check(object(crosswalk)&&HASH.test(crosswalk.sha256??'')&&crosswalk.document?.format==='epilaniya.widget.staff-crosswalk.v1'&&Array.isArray(crosswalk.document.rows),'WEBHOOK_STAFF_CROSSWALK_INVALID');
  await tx.lock(`visit-day-integrity:${tx.networkId}`);
  await tx.lock(`yclients-webhook-visits:${tx.networkId}:${r.sourceTenant}`);
  if(creating){for(const id of [...new Set(r.records.map(row=>row.data.clientId))].sort()){
   await tx.lock(`client:${tx.networkId}:${id}`);await get('clients',id,{lock:'nowait'});
  }}else{
   for(const id of r.records.map(row=>row.data.legacyVisitId).sort())await get('legacy_visits',id,{lock:'nowait'});
   for(const id of r.records.map(row=>row.data.visitId).sort())await get('visits',id,{lock:'nowait'});
  }
  const handles=['branches','legacy_visits','visits','visit_items','external_ids','import_runs','employees','employee_branches','clients','client_contacts',
   'services','service_offers','employee_services','lifecycle_states','sales','money_movements','payment_intents','service_deliveries','product_movements','reservations','resources'];
  const tables=[...new Set(handles.map(handle=>tx.module(handle).table))].sort();
  await tx.query(`LOCK TABLE ${tables.map(d.identifier).join(', ')} IN SHARE ROW EXCLUSIVE MODE NOWAIT`);
  const context={branches:await list('branches')};
  const rows=handle=>context[handle];
  const branches=rows('branches').filter(row=>row.code===`YC-${r.sourceTenant}`&&row.active===true);
  check(branches.length===1&&branches[0].timezone,'WEBHOOK_BRANCH_MISMATCH',409);
  const branch=branches[0];d.requireBranch(actor,branch.recordID);
  await tx.lock(`materialize-visits:${tx.networkId}:${branch.recordID}`);
  for(const handle of handles){
   if(handle==='branches')continue;
   if(handle==='external_ids'){
    const mappings=[];for(const tenant of [...new Set([r.sourceTenant,...CATALOG_TENANTS])])mappings.push(...await list(handle,{source_system:'yclients',source_tenant:tenant}));
    context[handle]=mappings.sort((a,b)=>BigInt(a.recordID)<BigInt(b.recordID)?-1:1);
   }else context[handle]=await list(handle,handle==='legacy_visits'&&!creating&&!aliasOnly?{branch_id:branch.recordID}:{});
  }
  const aliases=(kind,id)=>rows('external_ids').filter(row=>row.source_system==='yclients'&&row.source_tenant===r.sourceTenant&&row.entity_kind===kind&&row.external_id===id);
  const exactAlias=(kind,id,target,required=true)=>{
   const matches=aliases(kind,id);check(matches.length<=1,'WEBHOOK_ALIAS_COLLISION',409);
   if(!required&&!matches.length)return null;
   check(matches.length===1&&matches[0].target_module===kind&&matches[0].target_record_id===target,'WEBHOOK_ALIAS_COLLISION',409);return matches[0];
  };
  const branchMappings=rows('external_ids').filter(row=>[r.sourceTenant,...CATALOG_TENANTS].includes(row.source_tenant)&&
   row.entity_kind==='branches'&&row.external_id===r.sourceTenant);
  check(branchMappings.length>0&&new Set(branchMappings.map(row=>`${row.source_tenant}:${row.external_id}`)).size===branchMappings.length&&
   branchMappings.every(row=>row.target_module==='branches'&&row.target_record_id===branch.recordID),'WEBHOOK_ALIAS_COLLISION',409);
  for(const mapping of branchMappings){const run=rows('import_runs').find(row=>row.recordID===mapping.import_run_id);
   check(run?.state==='succeeded'&&run.source_system==='yclients'&&run.source_files?.length&&
    Object.keys(run.source_checksums_json??{}).length>0&&Object.values(run.source_checksums_json).every(checksum=>HASH.test(checksum)),
    'WEBHOOK_BRANCH_MAPPING_UNVERIFIED',409);
  }
  const anchor=(raw,required=false,requireName=true)=>{
   try{const phone=d.normalizeContact('phone',raw?.phone),created=wall(raw?.created_at_local);
    if(!phone||requireName&&!name(raw?.client_name)||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(created)||new Date(created+'Z').toISOString().slice(0,19)!==created)throw Error();
    return webhookVisitsDigest([phone,created]);
   }catch{if(required)check(false,'WEBHOOK_IDENTITY_INVALID');return null;}
  };
  let newBaseline=null;
  const newVisitBaseline=()=>{
   if(newBaseline)return newBaseline;
   // The loaded context is immutable under the existing table/advisory locks.
   // Keep first-match lookup behavior and validate aliases in their original order.
   const firstById=(handle,branchOnly=false)=>{const index=new Map();for(const row of rows(handle)){
    if((!branchOnly||row.branch_id===branch.recordID)&&!index.has(row.recordID))index.set(row.recordID,row);
   }return index;};
   const nativeById=firstById('visits',true),archiveById=firstById('legacy_visits',true),runById=firstById('import_runs');
   const runs=new Map(),runTimes=new Map();
    for(const mapping of rows('external_ids').filter(row=>row.source_tenant===r.sourceTenant&&['legacy_visits','visits'].includes(row.entity_kind)&&HASH.test(row.external_id??''))){
     const native=mapping.entity_kind==='visits'?nativeById.get(mapping.target_record_id):null;
     const archived=archiveById.get(mapping.entity_kind==='visits'?native?.source_legacy_visit_id:mapping.target_record_id);
     if(!archived)continue;
     // Later source aliases may reference the same target with a different
     // synthetic key; only the target's retained original archive key is a
     // baseline, so a later alias run cannot move the original import cutoff.
     if(mapping.external_id!==archived.source_key)continue;
     check(mapping.target_module===mapping.entity_kind,'WEBHOOK_NEW_BASELINE_UNVERIFIED',409);
     if(native)check(native.origin==='import'&&native.source_key===archived.source_key&&native.source_file_sha256===archived.source_file_sha256&&
      native.source_content_hash===archived.content_hash&&archived.visit_id===native.recordID,'WEBHOOK_NEW_BASELINE_UNVERIFIED',409);
     const run=runById.get(mapping.import_run_id);
     check(run?.state==='succeeded'&&run.source_system==='yclients'&&run.mode==='apply'&&run.approved_by&&run.source_files?.length&&
      Object.values(run.source_checksums_json??{}).includes(archived.source_file_sha256)&&HASH.test(archived.source_file_sha256??''),
      'WEBHOOK_NEW_BASELINE_UNVERIFIED',409);
     runTimes.set(run.recordID,baselineTimeMicros(run.finished_at));
     runs.set(run.recordID,run);
    }
   newBaseline={runs,runTimes};return newBaseline;
  };
  const planned=[];
  for(const source of sourcePacket){
   const {request,data,envelope,sourceVersion,clientFullName}=source,q=request.data;
   let visit,legacy=null,client,baseline=null;
   if(creating){
    client=await get('clients',q.clientId,{lock:'nowait'});
    check(client.revision===q.expectedClientRevision,'REVISION_CONFLICT',409);
    check(aliases('visits',request.externalId).length===0,'WEBHOOK_NEW_ALIAS_EXISTS',409);
    const sourceAnchor=anchor({phone:data.client.phone,client_name:clientFullName,created_at_local:wall(data.create_date)},true);
    // The network-wide fence intentionally holds a possible prior wrong-branch
    // import for review rather than creating a second native appointment.
    check(!rows('legacy_visits').some(row=>anchor(row.source_visit_json,false,false)===sourceAnchor),'WEBHOOK_NEW_ARCHIVE_EXISTS',409);
    const {runs,runTimes}=newVisitBaseline();
    baseline=runs.get(q.baselineImportRunId);
    check(baseline,'WEBHOOK_NEW_BASELINE_UNVERIFIED',409);
    check([...runTimes.values()].every(time=>time<=runTimes.get(baseline.recordID)),'WEBHOOK_NEW_BASELINE_STALE',409);
    check(BigInt(Date.parse(canonicalWebhookTime(data.create_date)))*1000n>runTimes.get(baseline.recordID),'WEBHOOK_NEW_CREATED_BEFORE_BASELINE',409);
    check(d.sourceLocalToInstant(wall(data.create_date),branch.timezone)===canonicalWebhookTime(data.create_date),'WEBHOOK_TIMEZONE_MISMATCH',409);
    const phone=d.normalizeContact('phone',data.client.phone);
    const owners=rows('client_contacts').filter(row=>row.kind==='phone'&&row.active===true&&row.normalized_value===phone);
    check(client.active===true&&!client.merged_into_id&&owners.length===1&&owners[0].client_id===client.recordID&&sameNameTokens(client.full_name,clientFullName),
     'WEBHOOK_CLIENT_UNVERIFIED',409);
    visit={recordID:null,revision:0,branch_id:branch.recordID,client_id:client.recordID,employee_id:null,origin:'import'};
   }else{
   visit=await get('visits',q.visitId,{lock:'nowait'});legacy=await get('legacy_visits',q.legacyVisitId,{lock:'nowait'});
   check(visit.revision===q.expectedRevision&&legacy.revision===q.expectedLegacyRevision,'REVISION_CONFLICT',409);
   check(visit.origin==='import'&&visit.branch_id===branch.recordID&&legacy.branch_id===branch.recordID&&legacy.visit_id===visit.recordID&&
    visit.source_legacy_visit_id===legacy.recordID&&visit.source_key===legacy.source_key&&visit.source_file_sha256===legacy.source_file_sha256&&
    visit.source_content_hash===legacy.content_hash&&HASH.test(legacy.source_key??'')&&HASH.test(legacy.source_file_sha256??'')&&HASH.test(legacy.content_hash??''),
    'WEBHOOK_PROVENANCE_MISMATCH',409);
   const originalMappings=[exactAlias('visits',legacy.source_key,visit.recordID),exactAlias('legacy_visits',legacy.source_key,legacy.recordID)];
   for(const mapping of originalMappings){const run=rows('import_runs').find(row=>row.recordID===mapping.import_run_id);
    check(run?.state==='succeeded'&&run.source_system==='yclients'&&run.source_files?.length&&Object.values(run.source_checksums_json??{}).includes(legacy.source_file_sha256),'WEBHOOK_PROVENANCE_UNVERIFIED',409);
   }
   const correction=legacy.operator_correction_json??{};
   check(object(correction)&&Object.keys(correction).every(key=>key==='clientId')&&(!correction.clientId||correction.clientId===visit.client_id),'WEBHOOK_ARCHIVE_CORRECTED',409);
   const sourceAnchor=anchor({phone:data.client.phone,client_name:clientFullName,created_at_local:wall(data.create_date)},true);
   check(sourceAnchor===anchor(legacy.source_visit_json,true),'WEBHOOK_IDENTITY_MISMATCH',409);
   check(name(clientFullName)===name(legacy.source_visit_json.client_name)&&name(legacy.client_name)===name(legacy.source_visit_json.client_name),'WEBHOOK_IDENTITY_MISMATCH',409);
   const matchingArchives=rows('legacy_visits').filter(row=>(aliasOnly||row.branch_id===branch.recordID)&&anchor(row.source_visit_json)===sourceAnchor);
   check(matchingArchives.length>0&&matchingArchives.every(row=>row.branch_id===branch.recordID&&row.visit_id===visit.recordID&&name(row.source_visit_json.client_name)===name(clientFullName)),'WEBHOOK_IDENTITY_AMBIGUOUS',409);
   const phone=d.normalizeContact('phone',data.client.phone);client=rows('clients').find(row=>row.recordID===visit.client_id);
   const contacts=rows('client_contacts').filter(row=>row.client_id===visit.client_id&&row.kind==='phone'&&row.active===true&&row.normalized_value===phone);
   // The existing native client is already anchored by the original imported
   // visit, unique archive phone/create identity and exact active phone contact.
   // Its display order may differ from provider display_name; every normalized
   // name token must still be present with identical multiplicity. Never rename
   // or merge the client here, and keep provider/archive name equality exact.
   check(client?.active===true&&!client.merged_into_id&&contacts.length===1&&sameNameTokens(client.full_name,clientFullName),'WEBHOOK_CLIENT_UNVERIFIED',409);
   }
   const crosswalkRows=crosswalk.document.rows.filter(row=>row.sourceBranchId===r.sourceTenant&&row.sourceStaffId===numeric(data.staff_id));
   check(crosswalkRows.length===1&&numeric(crosswalkRows[0].crmEmployeeId)&&crosswalkRows[0].crmBranchId===branch.recordID,'WEBHOOK_STAFF_UNMAPPED',409);
   const employee=rows('employees').find(row=>row.recordID===crosswalkRows[0].crmEmployeeId);
   check(employee?.status==='active'&&(creating||employee.recordID===visit.employee_id),'WEBHOOK_EMPLOYEE_CHANGE_REVIEW',409);
   if(creating)visit.employee_id=employee.recordID;
   exactAlias('employees',numeric(data.staff_id),employee.recordID,false);
   const startsAt=data.datetime?canonicalWebhookTime(data.datetime):d.sourceLocalToInstant(data.date,branch.timezone);
   if(data.datetime)check(d.sourceLocalToInstant(wall(data.datetime),branch.timezone)===startsAt,'WEBHOOK_TIMEZONE_MISMATCH',409);
   if(data.datetime&&data.date)check(d.sourceLocalToInstant(data.date,branch.timezone)===startsAt,'WEBHOOK_DATE_CONFLICT',409);
   if(creating){check(Date.parse(startsAt)>Date.parse(d.timestamp()),'WEBHOOK_NEW_NOT_FUTURE',409);
    check([0,2].includes(data.attendance),'WEBHOOK_NEW_STATE_REVIEW',409);
    check(!rows('visits').some(row=>row.client_id===client.recordID&&Date.parse(row.starts_at)===Date.parse(startsAt)),'WEBHOOK_NEW_NATIVE_EXISTS',409);
   }
   if(aliasOnly){
    check(data.deleted===false && data.attendance===1 && data.visit_attendance===1,'WEBHOOK_ALIAS_ATTENDANCE_UNCONFIRMED',409);
    check(d.sourceLocalToInstant(wall(data.create_date),branch.timezone)===canonicalWebhookTime(data.create_date),'WEBHOOK_TIMEZONE_MISMATCH',409);
    check(Date.parse(startsAt)===Date.parse(visit.starts_at),'WEBHOOK_ALIAS_START_MISMATCH',409);
    const staffName=data.staff?.name;
    check(name(staffName),'WEBHOOK_EMPLOYEE_CHANGE_REVIEW',409);
    const sourceAnchor=anchor({phone:data.client.phone,client_name:clientFullName,created_at_local:wall(data.create_date)},true);
    const evidence=rows('legacy_visits').filter(archive=>{
     if(archive.branch_id!==branch.recordID||archive.visit_id!==visit.recordID||anchor(archive.source_visit_json)!==sourceAnchor||name(archive.client_name)!==name(clientFullName)||name(archive.source_visit_json?.client_name)!==name(clientFullName)||!name(archive.employee_name)||!sameNameTokens(archive.employee_name,staffName))return false;
     try{return d.sourceLocalToInstant(archive.starts_at_local,branch.timezone)===startsAt;}catch{return false;}
    });
    check(evidence.length===1,'WEBHOOK_ALIAS_ARCHIVE_UNCONFIRMED',409);
    const matched=evidence[0];
    if(matched.recordID!==legacy.recordID){
     check(HASH.test(matched.source_key??'')&&HASH.test(matched.source_file_sha256??'')&&HASH.test(matched.content_hash??''),'WEBHOOK_PROVENANCE_MISMATCH',409);
     const mappings=[exactAlias('legacy_visits',matched.source_key,matched.recordID),exactAlias('visits',matched.source_key,visit.recordID)];
     for(const entry of mappings){const run=rows('import_runs').find(row=>row.recordID===entry.import_run_id);check(run?.state==='succeeded'&&run.source_system==='yclients'&&run.source_files?.length&&Object.values(run.source_checksums_json??{}).includes(matched.source_file_sha256),'WEBHOOK_PROVENANCE_UNVERIFIED',409);}
    }
    const owners=rows('client_contacts').filter(row=>row.kind==='phone'&&row.active===true&&row.normalized_value===d.normalizeContact('phone',data.client.phone));
    check(owners.length===1&&owners[0].client_id===visit.client_id,'WEBHOOK_CLIENT_UNVERIFIED',409);
    const visitState=rows('lifecycle_states').filter(row=>row.recordID===visit.state_id&&row.entity_kind==='visit');
    check(visitState.length===1&&visitState[0].counts_as_attended===true,'WEBHOOK_ALIAS_ATTENDANCE_UNCONFIRMED',409);
    const mapping=exactAlias('visits',request.externalId,visit.recordID,false);
    const numericTargets=rows('external_ids').filter(row=>row.source_system==='yclients'&&row.source_tenant===r.sourceTenant&&row.entity_kind==='visits'&&row.target_module==='visits'&&row.target_record_id===visit.recordID&&numeric(row.external_id));
    check(numericTargets.every(row=>row.external_id===request.externalId)&&numericTargets.length<=1,'WEBHOOK_ALIAS_COLLISION',409);
    if(mapping){const run=rows('import_runs').find(row=>row.recordID===mapping.import_run_id),entries=run?.counts_json?.webhookRecords;
     check(run?.state==='succeeded'&&run.source_system==='yclients'&&run.mapping_version===YCLIENTS_WEBHOOK_ALIAS_VERSION&&run.mode==='apply'&&run.approved_by&&run.backup_reference&&run.source_files?.length&&Object.values(run.source_checksums_json??{}).includes(envelope.sha256)&&Array.isArray(entries)&&entries.filter(entry=>entry.externalId===request.externalId&&entry.visitId===visit.recordID&&entry.payloadSha256===envelope.sha256&&entry.sourceVersion===sourceVersion).length===1,'WEBHOOK_MAPPING_UNVERIFIED',409);
    }
    planned.push({request,envelope,sourceVersion,visit,legacy,mapping,patch:{},newItems:[],itemsChanged:false,changed:false});continue;
   }
   const seconds=data.seance_length;check(Number.isSafeInteger(seconds)&&seconds>=60&&seconds<=86400&&seconds%60===0,'WEBHOOK_DURATION_INVALID');
   d.requireOperationPermission(actor,'manual_duration');
   const endsAt=new Date(Date.parse(startsAt)+seconds*1000).toISOString();
   const date=d.localDateInZone(branch.timezone,new Date(startsAt));
   check(rows('employee_branches').some(row=>row.employee_id===employee.recordID&&row.branch_id===branch.recordID&&row.active===true&&row.can_receive_visits===true&&row.valid_from<=date&&(!row.valid_to||row.valid_to>=date)),
    'EMPLOYEE_BRANCH_FORBIDDEN',409);
   const state=rows('lifecycle_states').filter(row=>row.entity_kind==='visit'&&row.active===true&&row.code===STATUS[String(data.attendance)]);
   check(state.length===1&&state[0].counts_as_attended===(state[0].code==='arrived')&&state[0].occupies_slot===['booked','confirmed'].includes(state[0].code),'WEBHOOK_STATE_UNMAPPED');
   check(Array.isArray(data.services)&&data.services.length>0&&data.services.length<=100,'WEBHOOK_SERVICES_INVALID');
   const newItems=data.services.map((service,index)=>{
    check(object(service)&&numeric(service.id)&&typeof service.title==='string'&&service.title.trim(),'WEBHOOK_SERVICES_INVALID');
    const amount=String(service.amount);check(/^(?:1)(?:\.0{1,4})?$/.test(amount),'WEBHOOK_SERVICE_AMOUNT_REVIEW',409);
    const scopes=[r.sourceTenant,...CATALOG_TENANTS];
    const serviceAlias=rows('external_ids').filter(row=>scopes.includes(row.source_tenant)&&row.entity_kind==='services'&&row.external_id===numeric(service.id));
    const offerAlias=rows('external_ids').filter(row=>scopes.includes(row.source_tenant)&&row.entity_kind==='service_offers'&&
     (row.external_id===`${r.sourceTenant}:${numeric(service.id)}`||row.source_tenant===r.sourceTenant&&row.external_id===numeric(service.id)));
    check(serviceAlias.length+offerAlias.length>0,'WEBHOOK_SERVICE_UNMAPPED',409);
    for(const group of [serviceAlias,offerAlias])check(new Set(group.map(row=>`${row.source_tenant}:${row.external_id}`)).size===group.length,'WEBHOOK_SERVICE_MAPPING_CONFLICT',409);
    for(const mapping of [...serviceAlias,...offerAlias]){const run=rows('import_runs').find(row=>row.recordID===mapping.import_run_id);
     check(run?.state==='succeeded'&&run.source_system==='yclients'&&run.source_files?.length&&Object.values(run.source_checksums_json??{}).every(checksum=>HASH.test(checksum))&&Object.keys(run.source_checksums_json??{}).length>0,'WEBHOOK_SERVICE_MAPPING_UNVERIFIED',409);
    }
    const mappedServiceIds=[];
    for(const mapping of serviceAlias){check(mapping.target_module==='services','WEBHOOK_SERVICE_UNMAPPED',409);mappedServiceIds.push(mapping.target_record_id);}
    for(const mapping of offerAlias){check(mapping.target_module==='service_offers','WEBHOOK_SERVICE_UNMAPPED',409);const mappedOffer=rows('service_offers').find(row=>row.recordID===mapping.target_record_id);
     check(mappedOffer&&mappedOffer.branch_id===branch.recordID&&mappedOffer.active===true,'WEBHOOK_SERVICE_MAPPING_CONFLICT',409);mappedServiceIds.push(mappedOffer.service_id);}
    check(new Set(mappedServiceIds).size===1,'WEBHOOK_SERVICE_MAPPING_CONFLICT',409);const serviceId=mappedServiceIds[0];
    const native=rows('services').find(row=>row.recordID===serviceId),offers=rows('service_offers').filter(row=>row.service_id===serviceId&&row.branch_id===branch.recordID&&row.active===true);
    check(native?.active===true&&offers.length===1&&rows('employee_services').some(row=>row.employee_id===employee.recordID&&row.branch_id===branch.recordID&&row.service_id===serviceId&&row.active===true),'WEBHOOK_SERVICE_UNAVAILABLE',409);
    check(!native.requires_resource,'WEBHOOK_RESOURCE_REVIEW_REQUIRED',409);
    const base=d.sourceRublesToMinor(service.cost_per_unit),remaining=d.sourceRublesToMinor(service.cost_to_pay);
    check(base!==null&&remaining!==null,'WEBHOOK_SERVICE_MONEY_INVALID');
    let discount=null,final=base;
    if(service.discount!==null&&service.discount!==undefined&&service.discount!==''){
     discount=d.sourceRublesToMinor(service.discount);check(discount!==null&&BigInt(discount)<=10000n,'WEBHOOK_SERVICE_DISCOUNT_INVALID');
     // cost_to_pay can already exclude a certificate or a prepaid procedure.
     final=((BigInt(base)*(10000n-BigInt(discount))+5000n)/10000n).toString();
    }
    check(discount===null ? remaining===base : BigInt(remaining)<=BigInt(final),'WEBHOOK_SERVICE_DISCOUNT_REVIEW',409);
    const duration=offers[0].duration_minutes;
    check(duration==null||/^\d+$/.test(String(duration))&&Number(duration)>0&&Number(duration)<=1440,'WEBHOOK_SERVICE_DURATION_INVALID');
    return{line_number:String(index+1),service_id:serviceId,name_snapshot:service.title,base_unit_price_minor:base,final_amount_minor:final,
     quantity:'1',discount_bps:discount,duration_minutes:duration==null?null:String(duration),resource_id:null};
   });
   if(creating){
    const desired={branch_id:branch.recordID,client_id:client.recordID,employee_id:employee.recordID,starts_at:startsAt,ends_at:endsAt,duration_minutes:String(seconds/60),
     client_name_snapshot:clientFullName,employee_name_snapshot:typeof data.staff?.name==='string'?data.staff.name:employee.full_name??null,state_id:state[0].recordID,note:data.comment??null,
     origin:'import',payment_state:null,booking_policy_id:null,request_purpose:null,sum_durations:null};
    planned.push({request,envelope,sourceVersion,visit,legacy:null,client,baseline,mapping:null,state:state[0],oldItems:[],newItems,itemsChanged:true,patch:desired,desired,changed:true,accepted:null});
    continue;
   }
   const oldItems=rows('visit_items').filter(row=>row.visit_id===visit.recordID);
   check(!visit.resource_id&&!oldItems.some(row=>row.resource_id||row.retail_item_id||row.sale_item_id||row.client_product_unit_id),'WEBHOOK_RESOURCE_OR_PRODUCT_REVIEW',409);
   const originalState=rows('lifecycle_states').find(row=>row.entity_kind==='visit'&&row.code===d.SOURCE_VISIT_STATES[legacy.status]);
   check(originalState,'WEBHOOK_STATE_UNMAPPED');
   const originalServiceIds=new Map(newItems.map(item=>[name(item.name_snapshot),item.service_id]));
   // A provider may rename a service while keeping its verified numeric ID.
   // Existing archive names are usable only when that same line and native
   // service are still anchored by the current verified provider mapping.
   for(const item of oldItems){const archived=legacy.services_json?.[Number(item.line_number)-1],fresh=newItems[Number(item.line_number)-1];
    if(archived&&fresh&&fresh.service_id===item.service_id&&name(archived.service_name)===name(item.name_snapshot))originalServiceIds.set(name(archived.service_name),item.service_id);
   }
   const original=d.planSourceVisit(legacy,{timeZone:branch.timezone,state:originalState,clientId:visit.client_id,employeeId:visit.employee_id,serviceIds:originalServiceIds});
   const mapping=exactAlias('visits',request.externalId,visit.recordID,false);
   let accepted=null;
   if(mapping){const run=rows('import_runs').find(row=>row.recordID===mapping.import_run_id);
    check(run?.state==='succeeded'&&run.source_system==='yclients'&&[YCLIENTS_WEBHOOK_VISITS_VERSION,YCLIENTS_WEBHOOK_ALIAS_VERSION].includes(run.mapping_version)&&run.mode==='apply'&&run.approved_by&&run.backup_reference&&run.source_files?.length,'WEBHOOK_MAPPING_UNVERIFIED',409);
    const manifests=run.counts_json?.webhookRecords;
    check(Array.isArray(manifests),'WEBHOOK_MAPPING_UNVERIFIED',409);
    const matches=manifests.filter(row=>row.externalId===request.externalId&&row.visitId===visit.recordID);
    check(matches.length===1,'WEBHOOK_MAPPING_UNVERIFIED',409);accepted=matches[0];
    check(HASH.test(accepted.payloadSha256??'')&&canonicalWebhookTime(accepted.sourceVersion)===accepted.sourceVersion&&
     Object.values(run.source_checksums_json??{}).includes(accepted.payloadSha256)&&accepted.expectedResultRevision===visit.revision,'WEBHOOK_MAPPING_BASELINE_CHANGED',409);
    check(sourceVersion>=accepted.sourceVersion,'WEBHOOK_SOURCE_VERSION_STALE',409);
    check(sourceVersion!==accepted.sourceVersion||accepted.payloadSha256===envelope.sha256,'WEBHOOK_SOURCE_VERSION_CONFLICT',409);
    // Alias-only proves identity, not an accepted visit/item projection. The
    // ordinary update must still compare every field with the original archive.
    if(run.mapping_version===YCLIENTS_WEBHOOK_ALIAS_VERSION)accepted=null;
   }
   const desired={starts_at:startsAt,ends_at:endsAt,duration_minutes:String(seconds/60),client_name_snapshot:clientFullName,
    employee_name_snapshot:typeof data.staff?.name==='string'?data.staff.name:original.visit.employee_name_snapshot,state_id:state[0].recordID,note:visitField('note',data.comment??null)};
   for(const key of ['starts_at','ends_at','duration_minutes','client_name_snapshot','employee_name_snapshot','state_id','note']){
    const prior=visitField(key,original.visit[key]??null),current=visitField(key,visit[key]??null),fresh=visitField(key,desired[key]??null);
    check(current===prior||current===fresh||accepted?.visitProjection&&current===visitField(key,accepted.visitProjection[key]??null),'WEBHOOK_LOCAL_VISIT_CHANGED',409);
   }
   if(accepted)check(webhookVisitsDigest(visitProjection(Object.fromEntries(Object.keys(desired).map(k=>[k,visit[k]??null]))))===webhookVisitsDigest(visitProjection(accepted.visitProjection)),'WEBHOOK_LOCAL_VISIT_CHANGED',409);
   check(itemDigest(oldItems)===itemDigest(original.items)||itemDigest(oldItems)===itemDigest(newItems)||accepted?.itemsDigest===itemDigest(oldItems),'WEBHOOK_LOCAL_ITEMS_CHANGED',409);
   const patch=Object.fromEntries(Object.entries(desired).filter(([k,v])=>visitField(k,visit[k]??null)!==visitField(k,v??null))),itemsChanged=itemDigest(oldItems)!==itemDigest(newItems),changed=itemsChanged||Object.keys(patch).length>0;
   const itemIds=new Set(oldItems.map(row=>row.recordID));
   const facts=['sales','money_movements','payment_intents','service_deliveries','product_movements'].flatMap(handle=>rows(handle).filter(row=>row.visit_id===visit.recordID||itemIds.has(row.visit_item_id)));
   check(!changed||facts.length===0,'WEBHOOK_FINANCIAL_FACT_REVIEW',409);
   const reservations=rows('reservations').filter(row=>row.visit_id===visit.recordID);
   check(reservations.length<1000,'WEBHOOK_RESERVATION_SCAN_LIMIT',503);
   check(!itemsChanged||!reservations.some(row=>row.visit_item_id&&row.state!=='released'),'WEBHOOK_ITEM_RESERVATION_REVIEW',409);
   planned.push({request,envelope,sourceVersion,visit,legacy,mapping,state:state[0],oldItems,newItems,itemsChanged,patch,desired,changed,accepted});
  }
  if(!aliasOnly){
  // Pin all occupied native appointments, including other branches and packets.
  for(const employee of [...new Set(planned.map(row=>row.visit.employee_id))].sort())await tx.lock(`slot:${tx.networkId}:employee:${employee}`);
  const byId=new Map(planned.filter(row=>row.visit.recordID).map(row=>[row.visit.recordID,row]));
  for(const [index,row] of planned.entries())for(const other of planned.slice(index+1)){
   if(creating)check(!(row.visit.client_id===other.visit.client_id&&Date.parse(row.desired.starts_at)===Date.parse(other.desired.starts_at)),'WEBHOOK_NEW_NATIVE_EXISTS',409);
   if(row.state.occupies_slot&&other.state.occupies_slot&&row.visit.employee_id===other.visit.employee_id)
    check(!(row.desired.starts_at<other.desired.ends_at&&row.desired.ends_at>other.desired.starts_at),'SLOT_OCCUPIED',409);
  }
  for(const row of planned){
   if(!row.state.occupies_slot)continue;
   await d.requireCompleteVisitSlots(tx,{branchId:branch.recordID,employeeId:row.visit.employee_id,resourceIds:[],from:row.desired.starts_at,to:row.desired.ends_at,excludeVisitId:row.visit.recordID});
   if(creating)for(const reservation of rows('reservations')){
    if(reservation.employee_id!==row.visit.employee_id||!['held','confirmed'].includes(reservation.state))continue;
    const expires=reservation.hold_expires_at?Date.parse(reservation.hold_expires_at):null;
    if(reservation.state==='held'&&Number.isFinite(expires)&&expires<=Date.parse(d.timestamp()))continue;
    const start=Date.parse(reservation.starts_at),end=Date.parse(reservation.ends_at);
    check(Number.isFinite(start)&&Number.isFinite(end)&&end>start,'WEBHOOK_RESERVATION_TIME_UNAVAILABLE',503);
    check(!(start<Date.parse(row.desired.ends_at)&&end>Date.parse(row.desired.starts_at)),'SLOT_OCCUPIED',409);
   }
   for(const visit of rows('visits')){
    if(visit.recordID===row.visit.recordID||visit.employee_id!==row.visit.employee_id)continue;
    const other=byId.get(visit.recordID),state=other?.state??rows('lifecycle_states').find(state=>state.recordID===visit.state_id);
    check(state,'WEBHOOK_OCCUPANCY_STATE_UNAVAILABLE',503);
    if(!state.occupies_slot)continue;
    const start=other?.desired.starts_at??visit.starts_at,end=other?.desired.ends_at??visit.ends_at;
    if(end)check(!(start<row.desired.ends_at&&end>row.desired.starts_at),'SLOT_OCCUPIED',409);
   }
  }
  }
  const businessRequest={networkId:r.networkId,sourceSystem:r.sourceSystem,sourceTenant:r.sourceTenant,mappingVersion:r.mappingVersion,sourceFileIds:r.sourceFileIds,checksums:r.checksums,records:r.records};
  const previewHash=webhookVisitsDigest({version:r.mappingVersion,request:businessRequest,context:Object.fromEntries(handles.map(handle=>[handle,rows(handle).map(snap)])),
   crosswalkSha256:crosswalk.sha256,crosswalkDigest:webhookVisitsDigest(crosswalk.document),sources:sourcePacket.map(row=>({receiptId:row.envelope.receiptId,payloadSha256:row.envelope.sha256,sourceVersion:row.sourceVersion})),
   planned:planned.map(row=>({visitId:row.visit.recordID,patch:row.patch,items:row.newItems,mappingId:row.mapping?.recordID??null}))});
  const counts=creating?{requested:planned.length,created:planned.length,updated:0,unchanged:0,linked:planned.length}:
   {requested:planned.length,updated:planned.filter(row=>row.changed).length,unchanged:planned.filter(row=>!row.changed).length,linked:planned.filter(row=>!row.mapping).length};
  const results=planned.map(row=>({externalId:row.request.externalId,visitId:row.visit.recordID,legacyVisitId:row.legacy?.recordID??null,patch:row.patch,itemsChanged:row.itemsChanged}));
  if(r.mode==='preview')return{previewHash,counts,results};
  check(r.previewHash===previewHash,'WEBHOOK_PREVIEW_CHANGED',409);
  await (verifyBackup??d.verifyMigrationBackup)(r.backupReference);
  // Capture files are external to the DB transaction. Re-read after the backup
  // verifier's await so a newer delivery cannot be silently overwritten.
  const finalEnvelopes=await (loadReceipts??loadYclientsWebhookReceipts)(d);
  check(Array.isArray(finalEnvelopes)&&finalEnvelopes.length<=MAX_CAPTURE_FILES,'WEBHOOK_CAPTURE_SCAN_LIMIT',503);
  const finalReceipts=finalEnvelopes.map(validateWebhookReceipt);
  for(const row of planned){
   const candidates=finalReceipts.filter(({payload:p})=>p.resource==='record'&&
    (numeric(p.company_id)===r.sourceTenant||numeric(p.data?.company_id)===r.sourceTenant)&&
    (numeric(p.resource_id)===row.request.externalId||numeric(p.data?.id)===row.request.externalId));
   check(candidates.some(candidate=>candidate.envelope.receiptId===row.envelope.receiptId&&candidate.envelope.sha256===row.envelope.sha256),'WEBHOOK_RECEIPT_NOT_FOUND',409);
   for(const candidate of candidates){const p=candidate.payload;
    check(numeric(p.company_id)===r.sourceTenant&&numeric(p.data?.company_id)===r.sourceTenant&&numeric(p.resource_id)===row.request.externalId&&numeric(p.data?.id)===row.request.externalId,'WEBHOOK_SOURCE_SCOPE_MISMATCH',409);
    const version=canonicalWebhookTime(p.data.last_change_date);
    check(version<row.sourceVersion||version===row.sourceVersion&&candidate.envelope.sha256===row.envelope.sha256,'WEBHOOK_PREVIEW_CHANGED',409);
   }
  }
  const finalCrosswalk=await (loadStaffCrosswalk??loadYclientsStaffCrosswalk)(d);
  check(object(finalCrosswalk)&&finalCrosswalk.sha256===crosswalk.sha256&&webhookVisitsDigest(finalCrosswalk.document)===webhookVisitsDigest(crosswalk.document),'WEBHOOK_PREVIEW_CHANGED',409);
  if(creating)check(planned.every(row=>Date.parse(row.desired.starts_at)>Date.parse(d.timestamp())),'WEBHOOK_NEW_NOT_FUTURE',409);
  if(aliasOnly && planned.every(row=>row.mapping))return{runId:null,previewHash,counts,results};
  // Reserve real record IDs only after preview/backup/source revalidation.
  // Transaction.id is the authoritative sequence; previews never fabricate IDs.
  if(creating)for(const row of planned)row.newVisitId=await tx.id();
  const records=planned.map(row=>({externalId:row.request.externalId,payloadSha256:row.envelope.sha256,sourceVersion:row.sourceVersion,visitId:creating?row.newVisitId:row.visit.recordID,
   expectedResultRevision:row.visit.revision+(row.changed?1:0),visitProjection:row.desired,itemsDigest:itemDigest(row.newItems)}));
  if(creating)for(const [index,row] of planned.entries())Object.assign(records[index],{receiptId:row.envelope.receiptId,createDate:canonicalWebhookTime(sourcePacket[index].data.create_date),
   clientId:row.client.recordID,employeeId:row.visit.employee_id,baselineImportRunId:row.baseline.recordID});
  const now=d.timestamp(),run=await tx.create('import_runs',{source_system:'yclients',source_files:r.sourceFileIds,source_checksums_json:r.checksums,mapping_version:r.mappingVersion,mode:'apply',state:'succeeded',
   counts_json:{...counts,webhookRecords:records},issues_json:[],backup_reference:r.backupReference,approved_by:actor.id,started_at:now,finished_at:now},{audit:true});
  for(const row of planned){
   if(aliasOnly){if(!row.mapping)await tx.create('external_ids',{source_system:'yclients',source_tenant:r.sourceTenant,entity_kind:'visits',external_id:row.request.externalId,target_module:'visits',target_record_id:row.visit.recordID,import_run_id:run.recordID},{audit:true});continue;}
   if(creating){
    const created=await tx.create('visits',row.desired,{id:row.newVisitId,audit:true});
    for(const item of row.newItems)await tx.create('visit_items',{...item,visit_id:created.recordID},{audit:true});
    await tx.create('external_ids',{source_system:'yclients',source_tenant:r.sourceTenant,entity_kind:'visits',external_id:row.request.externalId,target_module:'visits',target_record_id:created.recordID,import_run_id:run.recordID},{audit:true});
    await tx.audit('visits',created.recordID,'source_webhook_create',null,{...created,source_webhook_evidence:{receiptId:row.envelope.receiptId,payloadSha256:row.envelope.sha256,sourceVersion:row.sourceVersion,
     createDate:canonicalWebhookTime(sourcePacket[planned.indexOf(row)].data.create_date),baselineImportRunId:row.baseline.recordID,importRunId:run.recordID,requestDigest:webhookVisitsDigest(businessRequest)}},'Authorized new YCLIENTS record; capture provenance retained');
    await d.reserve(tx,created,{confirmation_required:false},[]);
    results[planned.indexOf(row)].visitId=created.recordID;
    continue;
   }
   const scheduleChanged=['starts_at','ends_at','state_id'].some(key=>Object.hasOwn(row.patch,key));
   if(scheduleChanged)await d.releaseReservations(tx,row.visit.recordID);
   if(row.itemsChanged){const m=tx.module('visit_items');for(const item of row.oldItems){
    await tx.query(`UPDATE ${d.identifier(m.table)} SET deleted_at=now(),deleted_by=$1,revision=revision+1 WHERE id=$2 AND rel_module=$3 AND rel_namespace=$4 AND deleted_at IS NULL`,[tx.actorId,item.recordID,String(m.moduleID),String(tx.registry.namespaceID)]);
    await tx.audit('visit_items',item.recordID,'source_update',item,null,'Verified YCLIENTS webhook replacement');
   }for(const item of row.newItems)await tx.create('visit_items',{...item,visit_id:row.visit.recordID},{audit:true});}
   const updated=row.changed?await tx.update('visits',row.visit.recordID,Object.keys(row.patch).length?row.patch:{note:row.visit.note??null},{expectedRevision:row.visit.revision}):row.visit;
   if(row.mapping)await tx.update('external_ids',row.mapping.recordID,{import_run_id:run.recordID},{expectedRevision:row.mapping.revision,audit:true});
   else await tx.create('external_ids',{source_system:'yclients',source_tenant:r.sourceTenant,entity_kind:'visits',external_id:row.request.externalId,target_module:'visits',target_record_id:row.visit.recordID,import_run_id:run.recordID},{audit:true});
   await tx.audit('visits',row.visit.recordID,'source_webhook_update',row.visit,{...updated,source_webhook_evidence:{receiptId:row.envelope.receiptId,payloadSha256:row.envelope.sha256,sourceVersion:row.sourceVersion,importRunId:run.recordID,requestDigest:webhookVisitsDigest(businessRequest)}},'Authorized captured YCLIENTS webhook; original archive retained');
   if(scheduleChanged&&row.state.occupies_slot)await d.reserve(tx,updated,{confirmation_required:false},[]);
  }
  return{runId:run.recordID,previewHash,counts,results};
 }catch(error){
  if(error instanceof WebhookVisitError&&d.DomainError)throw new d.DomainError(error.code,'Синхронизация сохранённого события YCLIENTS требует проверки',error.status);
  throw error;
 }
}
