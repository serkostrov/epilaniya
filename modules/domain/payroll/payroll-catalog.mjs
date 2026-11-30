import {createHash} from 'node:crypto';
import {requireThat} from '../errors.mjs';
import {stable} from '../math.mjs';

export const PROFILE='yclients-payroll-catalog-v1';
export const FORMAT='epilaniya.yclients-payroll-catalog.v1';
const MAX_ROWS=1000,ID=/^[1-9][0-9]*$/,HASH=/^[a-f0-9]{64}$/;
// Both captured catalogs use exact service and branch:service offer aliases.
// Numeric group 624783 was captured by the YCLIENTS collection on 2026-10-30.
const GLOBAL_CATALOGS=['epilaniya-catalog-20260925','624783'];
const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const id=v=>typeof v==='string'&&ID.test(v);
const text=v=>typeof v==='string'&&v.trim().length>0;
const hash=v=>createHash('sha256').update(JSON.stringify(stable(v))).digest('hex');
const instant=v=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(v)&&Number.isFinite(Date.parse(v))&&new Date(v.slice(0,10)).toISOString().slice(0,10)===v.slice(0,10);
const moduleFor=kind=>kind==='service'?'services':'retail_items';
const categoryKind=kind=>kind==='service'?'payroll_service_categories':'payroll_goods_categories';

function requestPacket(tx,actor,r){
 requireThat(r.networkId===tx.networkId&&actor.networkId===tx.networkId,'NETWORK_FORBIDDEN','Нет доступа к сети',403);
 requireThat(actor.allowedActions?.includes('WF-27'),'ROLE_FORBIDDEN','Нет права импорта',403);
 requireThat(['preview','apply'].includes(r.mode)&&(r.profile??r.mappingVersion)===PROFILE&&r.sourceSystem==='yclients','PAYROLL_CATALOG_REQUEST_INVALID','Укажите профиль импорта категорий YCLIENTS');
 const p=r.packet;
 requireThat(object(p)&&p.format===FORMAT&&p.sourceSystem==='yclients'&&instant(p.capturedAt)&&HASH.test(p.sourceHash??'')&&Array.isArray(p.items),'PAYROLL_CATALOG_PACKET_INVALID','Нужен сохранённый каталог с датой и SHA-256');
 requireThat(p.items.length>0&&p.items.length<=MAX_ROWS,'PAYROLL_CATALOG_PACKET_LIMIT','Каталог пуст или превышает допустимый размер');
 for(const item of p.items)requireThat(object(item)&&['service','goods'].includes(item.kind)&&['sourceTenant','branchId','sourceItemId','sourceCategoryId','targetRecordId','aliasId'].every(k=>id(item[k]))&&(item.offerRecordId===undefined||item.kind==='service'&&id(item.offerRecordId)),'PAYROLL_CATALOG_ITEM_INVALID','Нужны точные числовые ID филиала, позиции, категории и существующего сопоставления');
 requireThat(Array.isArray(r.sourceFileIds)&&r.sourceFileIds.length>0&&r.sourceFileIds.every(id)&&new Set(r.sourceFileIds).size===r.sourceFileIds.length&&object(r.checksums)&&r.sourceFileIds.every(k=>HASH.test(r.checksums[k]??'')),'IMPORT_CHECKSUM_REQUIRED','Нужны исходные файлы и SHA-256');
 if(r.mode==='apply')requireThat(r.confirm===true&&HASH.test(r.previewHash??'')&&text(r.backupReference),'IMPORT_APPROVAL_REQUIRED','Нужны подтверждённый предпросмотр и резервная копия');
 return structuredClone(p);
}

async function defaultDependencies(){
 const [{verifyImportPacket},{verifyMigrationBackup},auth]=await Promise.all([import('../operations/operations.mjs'),import('../imports/migration-backup.mjs'),import('../access/auth.mjs')]);
 return{verifyPacket:verifyImportPacket,verifyBackup:verifyMigrationBackup,requireRecord:auth.requireRecord,requireBranch:auth.requireBranch};
}

/** Metadata only. The canonical command engine owns the transaction and receipt. */
export function createPayrollCatalogImporter(provided){
 return async function importCatalog(tx,actor,r){
  const p=requestPacket(tx,actor,r),d=provided??await defaultDependencies();
  requireThat(['verifyPacket','verifyBackup','requireRecord','requireBranch'].every(k=>typeof d[k]==='function'),'IMPORT_SOURCE_VERIFIER_NOT_CONFIGURED','Не подключена проверка файлов, прав или резервной копии',503);
  const fileEvidence=await d.verifyPacket(tx,actor,r,{packet:p,privateImportRequired:true});
  await tx.lock(`payroll-catalog:${tx.networkId}`);
  for(const tenant of [...new Set(p.items.map(i=>i.sourceTenant))].sort())await tx.lock(`import:${tx.networkId}:yclients:${tenant}`);
  const issues=[],unmapped=[],conflicts=[],state=new Map(),plans=[],seen=new Set(),branchCache=new Map(),categoryCache=new Map();
  const issue=(code,item,conflict=false)=>{const entry={code,sourceTenant:item.sourceTenant,branchId:item.branchId,kind:item.kind,sourceItemId:item.sourceItemId};issues.push(entry);(conflict?conflicts:unmapped).push(entry);};
  const visible=(handle,row)=>{
   requireThat(row&&row.network_id===tx.networkId,'NETWORK_FORBIDDEN','Нет доступа к исходной записи сети',403);d.requireRecord(actor,row);
   state.set(`${handle}:${row.recordID}`,{module:handle,id:row.recordID,revision:row.revision,hash:hash(row)});return row;
  };
  const get=async(handle,recordId)=>{const row=await tx.get(handle,recordId,{optional:true,lock:r.mode==='apply'});return row?visible(handle,row):null;};
  const list=async(handle,where)=>{
   const rows=await tx.list(handle,{where,limit:MAX_ROWS+1});requireThat(rows.length<=MAX_ROWS,'PAYROLL_CATALOG_SCAN_LIMIT','Область сверки превышает допустимый размер',503);
   const found=[];for(const row of rows)found.push(r.mode==='apply'?await get(handle,row.recordID):visible(handle,row));return found;
  };
  for(const item of p.items){
   const module=moduleFor(item.kind),kind=categoryKind(item.kind),itemKey=`${item.sourceTenant}:${kind}:${item.sourceItemId}`;
   if(seen.has(itemKey)){issue('PAYROLL_CATALOG_DUPLICATE_ITEM',item,true);continue;}seen.add(itemKey);
   d.requireBranch(actor,item.branchId);
   const branchKey=`${item.sourceTenant}:${item.branchId}`;
   if(!branchCache.has(branchKey)){
    const branch=await get('branches',item.branchId);
    const aliases=await list('external_ids',{source_system:'yclients',entity_kind:'branches',external_id:item.sourceTenant,target_module:'branches'});
    branchCache.set(branchKey,Boolean(branch&&branch.active!==false&&aliases.length===1&&aliases[0].target_record_id===item.branchId));
   }
   if(!branchCache.get(branchKey))issue('PAYROLL_CATALOG_BRANCH_UNMAPPED',item);
   const record=await get(module,item.targetRecordId),alias=await get('external_ids',item.aliasId);
   const validAlias=Boolean(alias&&alias.source_system==='yclients'&&alias.entity_kind===module&&alias.external_id===item.sourceItemId&&alias.target_module===module&&alias.target_record_id===item.targetRecordId&&(alias.source_tenant===item.sourceTenant||item.kind==='service'&&GLOBAL_CATALOGS.includes(alias.source_tenant)));
   if(!record||!validAlias)issue('PAYROLL_CATALOG_ITEM_UNMAPPED',item);
   if(validAlias){
    const peers=await list('external_ids',{source_system:'yclients',source_tenant:alias.source_tenant,entity_kind:module,external_id:item.sourceItemId});
    if(peers.length!==1||peers[0].recordID!==alias.recordID)issue('PAYROLL_CATALOG_MAPPING_AMBIGUOUS',item,true);
   }
   let offerMapping=null;
   if(item.kind==='service'){
    const offers=await list('service_offers',{branch_id:item.branchId,service_id:item.targetRecordId});
    if(offers.length!==1)issue('PAYROLL_CATALOG_BRANCH_MEMBERSHIP_UNMAPPED',item,offers.length>1);
    if(item.offerRecordId!==undefined&&offers[0]?.recordID!==item.offerRecordId)issue('PAYROLL_CATALOG_GLOBAL_OFFER_UNMAPPED',item,true);
    if(validAlias&&GLOBAL_CATALOGS.includes(alias.source_tenant)){
     const offerAliases=await list('external_ids',{source_system:'yclients',source_tenant:alias.source_tenant,entity_kind:'service_offers',external_id:`${item.sourceTenant}:${item.sourceItemId}`});
     if(offerAliases.length===0&&offers.length===1&&item.offerRecordId===offers[0].recordID){
      // A protected, checksum-bound packet can supply a missing exact alias.
      // Existing aliases are never reassigned or overwritten.
      const reverse=await list('external_ids',{source_system:'yclients',source_tenant:alias.source_tenant,entity_kind:'service_offers',target_record_id:offers[0].recordID});
      if(reverse.length)issue('PAYROLL_CATALOG_GLOBAL_OFFER_UNMAPPED',item,true);
      else offerMapping={sourceTenant:alias.source_tenant,externalId:`${item.sourceTenant}:${item.sourceItemId}`,recordId:offers[0].recordID};
     }else if(offerAliases.length!==1||offerAliases[0].target_module!=='service_offers'||offerAliases[0].target_record_id!==offers[0]?.recordID)issue('PAYROLL_CATALOG_GLOBAL_OFFER_UNMAPPED',item,offerAliases.length>1);
    }
   }else if(!record||!Array.isArray(record.branch_ids)||!record.branch_ids.includes(item.branchId))issue('PAYROLL_CATALOG_BRANCH_MEMBERSHIP_UNMAPPED',item);
   const categoryKey=`${item.sourceTenant}:${kind}`;
   if(!categoryCache.has(categoryKey))categoryCache.set(categoryKey,await list('external_ids',{source_system:'yclients',source_tenant:item.sourceTenant,entity_kind:kind}));
   const existing=categoryCache.get(categoryKey).filter(a=>a.external_id?.split(':')[0]===item.sourceItemId);
   const exact=existing.length===1&&existing[0].external_id===`${item.sourceItemId}:${item.sourceCategoryId}`&&existing[0].target_module===module&&existing[0].target_record_id===item.targetRecordId;
   if(existing.length&&!exact)issue('PAYROLL_CATALOG_CATEGORY_CONFLICT',item,true);
   plans.push({item,module,kind,offerMapping,existing:exact?existing[0]:null});
  }
  const counts={items:p.items.length,services:p.items.filter(i=>i.kind==='service').length,goods:p.items.filter(i=>i.kind==='goods').length,categories:plans.length};
  const scope={actorId:actor.id,networkId:tx.networkId,branches:actor.branches,access:actor.access,allowedActions:actor.allowedActions,superuser:actor.superuser,employeeId:actor.employeeId};
  const previewHash=hash({profile:PROFILE,packet:p,sourceFileIds:r.sourceFileIds,checksums:r.checksums,fileEvidence:fileEvidence??null,backupReference:r.backupReference??null,scope,state:[...state.values()].sort((a,b)=>`${a.module}:${a.id}`.localeCompare(`${b.module}:${b.id}`))});
  const result={ready:issues.length===0,catalogEligible:issues.length===0,applyReady:issues.length===0&&text(r.backupReference),previewHash,asObservedAt:p.capturedAt,counts,issues,unmapped,conflicts,inserted:0,skipped:plans.filter(p=>p.existing).length};
  if(r.mode==='preview')return{run:null,...result};
  requireThat(r.previewHash===previewHash,'IMPORT_PREVIEW_CHANGED','Каталог, сопоставления, права или исходные файлы изменились после предпросмотра',409);
  requireThat(result.ready,'IMPORT_HAS_ISSUES','Исправьте сопоставления или конфликты до применения',422,{issues});
  requireThat(tx.operationId,'OPERATION_REQUIRED','Импорт выполняется внутри канонической бизнес-операции',409);
  await d.verifyBackup(r.backupReference);
  const now=new Date().toISOString();
  const run=await tx.create('import_runs',{source_system:'yclients',source_files:r.sourceFileIds,source_checksums_json:r.checksums,mapping_version:PROFILE,mode:'apply',state:'succeeded',counts_json:{...counts,sourcePacketHash:p.sourceHash,capturedAt:p.capturedAt},issues_json:[],backup_reference:r.backupReference,approved_by:actor.id,started_at:now,finished_at:now},{audit:true});
  for(const plan of plans){
   const {item,module,kind}=plan;
   if(plan.offerMapping){
    const mapping=plan.offerMapping;
    await tx.create('external_ids',{source_system:'yclients',source_tenant:mapping.sourceTenant,entity_kind:'service_offers',external_id:mapping.externalId,target_module:'service_offers',target_record_id:mapping.recordId,import_run_id:run.recordID},{audit:true});
   }
   if(plan.existing)continue;
   await tx.create('external_ids',{source_system:'yclients',source_tenant:item.sourceTenant,entity_kind:kind,external_id:`${item.sourceItemId}:${item.sourceCategoryId}`,target_module:module,target_record_id:item.targetRecordId,import_run_id:run.recordID},{audit:true});
   result.inserted++;
  }
  return{run,...result};
 };
}

export const importPayrollCatalog=createPayrollCatalogImporter();
