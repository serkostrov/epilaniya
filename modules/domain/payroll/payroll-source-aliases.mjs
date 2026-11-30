import {createHash} from 'node:crypto';
import {requireThat} from '../errors.mjs';
import {stable} from '../math.mjs';

export const PAYROLL_EMPLOYEE_ALIASES_PROFILE='yclients-payroll-employee-aliases-v1';
export const PAYROLL_EMPLOYEE_ALIASES_FORMAT='epilaniya.yclients-payroll-employee-aliases.v1';
const LIMIT=1000,HASH=/^[a-f0-9]{64}$/;
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const id=value=>typeof value==='string'&&/^[1-9][0-9]*$/.test(value);
const text=value=>typeof value==='string'&&value.trim().length>0;
const digest=value=>createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');
const keys=(value,allowed)=>object(value)&&Object.keys(value).every(key=>allowed.includes(key));
const instant=value=>{
 if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value))return false;
 const day=value.slice(0,10),parsed=new Date(day);
 return Number(day.slice(0,4))>=1&&Number.isFinite(parsed.getTime())&&parsed.toISOString().slice(0,10)===day&&Number.isFinite(Date.parse(value));
};

function validate(tx,actor,r){
 requireThat(r.networkId===tx.networkId&&actor.networkId===tx.networkId,'NETWORK_FORBIDDEN','Нет доступа к сети',403);
 requireThat(actor.allowedActions?.includes('WF-27'),'ROLE_FORBIDDEN','Нет права импорта',403);
 requireThat(['preview','apply'].includes(r.mode)&&(r.profile??r.mappingVersion)===PAYROLL_EMPLOYEE_ALIASES_PROFILE&&r.sourceSystem==='yclients','PAYROLL_ALIAS_REQUEST_INVALID','Укажите профиль сопоставления сотрудников YCLIENTS');
 const p=r.packet;
 requireThat(keys(p,['format','sourceSystem','capturedAt','sourceEvidenceHash','crosswalk'])&&p.format===PAYROLL_EMPLOYEE_ALIASES_FORMAT&&p.sourceSystem==='yclients'&&instant(p.capturedAt)&&HASH.test(p.sourceEvidenceHash??'')&&Array.isArray(p.crosswalk)&&p.crosswalk.length>0&&p.crosswalk.length<=LIMIT,'PAYROLL_ALIAS_PACKET_INVALID','Нужен исходный пакет точных сопоставлений и SHA-256 основания');
 for(const row of p.crosswalk)requireThat(keys(row,['sourceTenant','sourceEmployeeId','branchId','employeeId','sourceEvidenceHash'])&&[row.sourceTenant,row.sourceEmployeeId,row.branchId,row.employeeId].every(id)&&(row.sourceEvidenceHash===undefined||row.sourceEvidenceHash===p.sourceEvidenceHash),'PAYROLL_ALIAS_ROW_INVALID','Строка должна содержать точные строковые ID исходного филиала, сотрудника и целевых записей');
 requireThat(Array.isArray(r.sourceFileIds)&&r.sourceFileIds.length>0&&r.sourceFileIds.every(id)&&new Set(r.sourceFileIds).size===r.sourceFileIds.length&&object(r.checksums)&&r.sourceFileIds.every(fileId=>HASH.test(r.checksums[fileId]??'')),'IMPORT_CHECKSUM_REQUIRED','Нужны исходные файлы и SHA-256');
 requireThat(r.sourceFileIds.some(fileId=>r.checksums[fileId]===p.sourceEvidenceHash),'PAYROLL_ALIAS_EVIDENCE_NOT_ATTACHED','Приложите оригинальное проверенное основание сопоставления');
 if(r.mode==='apply')requireThat(r.confirm===true&&HASH.test(r.previewHash??'')&&text(r.backupReference),'IMPORT_APPROVAL_REQUIRED','Нужны подтверждённый предпросмотр и резервная копия');
 return structuredClone(p);
}

async function dependencies(){
 const [{verifyImportPacket},{verifyPayrollBackup},auth]=await Promise.all([import('../operations/operations.mjs'),import('./payroll-backup-verifier.mjs'),import('../access/auth.mjs')]);
 requireThat(typeof verifyImportPacket==='function','IMPORT_SOURCE_VERIFIER_NOT_CONFIGURED','Проверка импортного пакета не подключена',503);
 return{verifyPacket:verifyImportPacket,verifyBackup:verifyPayrollBackup,requireBranch:auth.requireBranch,requireRecord:auth.requireRecord};
}

/** Explicit source crosswalk only. The canonical engine owns the transaction. */
export function createPayrollEmployeeAliasesImporter(provided){
 return async function importAliases(tx,actor,r,{key}={}){
  const p=validate(tx,actor,r),d=provided??await dependencies();
  requireThat(typeof d.verifyPacket==='function'&&typeof d.verifyBackup==='function','IMPORT_SOURCE_VERIFIER_NOT_CONFIGURED','Не подключена проверка исходных файлов или резервной копии',503);
  const evidence=await d.verifyPacket(tx,actor,r,{packet:p,privateImportRequired:true});
  await tx.lock(`payroll-source-employee-aliases:${tx.networkId}`);
  for(const tenant of [...new Set(p.crosswalk.map(row=>row.sourceTenant))].sort())await tx.lock(`import:${tx.networkId}:yclients:${tenant}`);
  const state=[],rows=[],issues=[],unmapped=[],conflicts=[],seen=new Set(),branchMap=new Map();
  const issue=(code,details,kind='unmapped')=>{const item={code,...details};issues.push(item);(kind==='conflict'?conflicts:unmapped).push(item);};
  const visible=(handle,record)=>{
   requireThat(record&&record.network_id===tx.networkId,'NETWORK_FORBIDDEN','Нет доступа к записи сети',403);d.requireRecord(actor,record);
   if(handle==='employees'&&!actor.superuser&&!actor.access?.allEmployees)requireThat(record.recordID===actor.employeeId,'EMPLOYEE_FORBIDDEN','Нет доступа к сотруднику',403);
   state.push({module:handle,id:record.recordID,revision:record.revision,hash:digest(record)});return record;
  };
  const get=async(handle,recordId)=>{const record=await tx.get(handle,recordId,{optional:true,lock:r.mode==='apply'});return record?visible(handle,record):null;};
  const list=async(handle,where)=>{
   const found=await tx.list(handle,{where,limit:LIMIT+1});requireThat(found.length<=LIMIT,'PAYROLL_ALIAS_SCAN_LIMIT','Область сверки превышает допустимый размер',503);
   const records=[];
   for(const record of found)records.push(visible(handle,r.mode==='apply'?await tx.get(handle,record.recordID,{lock:true}):record));
   return records;
  };
  for(const source of p.crosswalk){
   const sourceKey=`${source.sourceTenant}:${source.sourceEmployeeId}`;
   if(seen.has(sourceKey)){issue('PAYROLL_ALIAS_DUPLICATE_SOURCE',{sourceTenant:source.sourceTenant,sourceEmployeeId:source.sourceEmployeeId},'conflict');continue;}seen.add(sourceKey);
   d.requireBranch(actor,source.branchId);
   if(branchMap.has(source.sourceTenant)&&branchMap.get(source.sourceTenant)!==source.branchId)issue('PAYROLL_ALIAS_BRANCH_CONFLICT',{sourceTenant:source.sourceTenant},'conflict');
   branchMap.set(source.sourceTenant,source.branchId);
   const branch=await get('branches',source.branchId),employee=await get('employees',source.employeeId);
   if(!branch||branch.active!==true)issue('PAYROLL_ALIAS_BRANCH_INACTIVE',{sourceTenant:source.sourceTenant,branchId:source.branchId});
   if(!employee)issue('PAYROLL_ALIAS_EMPLOYEE_NOT_FOUND',{sourceTenant:source.sourceTenant,sourceEmployeeId:source.sourceEmployeeId,employeeId:source.employeeId});
   const branchAliases=await list('external_ids',{source_system:'yclients',entity_kind:'branches',external_id:source.sourceTenant,target_module:'branches'});
   if(branchAliases.length!==1||branchAliases[0].target_record_id!==source.branchId)issue('PAYROLL_ALIAS_BRANCH_UNMAPPED',{sourceTenant:source.sourceTenant,branchId:source.branchId});
   const membership=employee?await list('employee_branches',{employee_id:source.employeeId,branch_id:source.branchId}):[];
   if(!membership.some(record=>record.active===true))issue('PAYROLL_ALIAS_EMPLOYEE_BRANCH_UNMAPPED',{sourceTenant:source.sourceTenant,sourceEmployeeId:source.sourceEmployeeId,employeeId:source.employeeId,branchId:source.branchId});
   const aliases=await list('external_ids',{source_system:'yclients',source_tenant:source.sourceTenant,entity_kind:'employees',external_id:source.sourceEmployeeId});
   let existing=null;
   if(aliases.length>1)issue('PAYROLL_ALIAS_MAPPING_AMBIGUOUS',{sourceTenant:source.sourceTenant,sourceEmployeeId:source.sourceEmployeeId},'conflict');
   else if(aliases.length===1){
    existing=aliases[0];
    if(existing.target_module!=='employees'||existing.target_record_id!==source.employeeId)issue('PAYROLL_ALIAS_MAPPING_CONFLICT',{sourceTenant:source.sourceTenant,sourceEmployeeId:source.sourceEmployeeId},'conflict');
   }
   rows.push({source,existing});
  }
  const previewHash=digest({profile:PAYROLL_EMPLOYEE_ALIASES_PROFILE,packet:p,fileEvidence:evidence??null,sourceFileIds:r.sourceFileIds,checksums:r.checksums,backupReference:r.backupReference??null,actor:{id:actor.id,networkId:actor.networkId,branches:actor.branches,access:actor.access,allowedActions:actor.allowedActions},state:state.sort((a,b)=>`${a.module}:${a.id}`.localeCompare(`${b.module}:${b.id}`))});
  const result={ready:issues.length===0,settingsEligible:issues.length===0,applyReady:issues.length===0&&text(r.backupReference),previewHash,counts:{employees:p.crosswalk.length},inserted:0,skipped:rows.filter(row=>row.existing).length,sourceEvidenceHash:p.sourceEvidenceHash,issues,unmapped,conflicts};
  if(r.mode==='preview')return{run:null,...result};
  requireThat(r.previewHash===previewHash,'IMPORT_PREVIEW_CHANGED','Пакет, сопоставления, записи, права или резервная копия изменились после предпросмотра',409);
  requireThat(result.ready,'IMPORT_HAS_ISSUES','Исправьте несопоставленные записи или конфликты до применения',422,{issues});
  requireThat(tx.operationId,'OPERATION_REQUIRED','Сопоставление выполняется внутри канонической бизнес-операции',409);
  await d.verifyBackup(r.backupReference,{tx,actorId:actor.id,networkId:tx.networkId,operationKey:key,request:r,attachmentHashes:evidence?.files?.map(file=>file.sha256)});
  const run=await tx.create('import_runs',{source_system:'yclients',source_files:r.sourceFileIds,source_checksums_json:r.checksums,mapping_version:PAYROLL_EMPLOYEE_ALIASES_PROFILE,mode:'apply',state:'succeeded',counts_json:{employees:rows.length,sourceEvidenceHash:p.sourceEvidenceHash,sourcePacketHash:evidence?.packetHash??digest(p),capturedAt:p.capturedAt,crosswalk:p.crosswalk},issues_json:[],backup_reference:r.backupReference,approved_by:actor.id,started_at:new Date().toISOString(),finished_at:new Date().toISOString()});
  for(const {source,existing}of rows){
   if(existing)continue;
   await tx.create('external_ids',{source_system:'yclients',source_tenant:source.sourceTenant,entity_kind:'employees',external_id:source.sourceEmployeeId,target_module:'employees',target_record_id:source.employeeId,import_run_id:run.recordID},{audit:true});result.inserted++;
  }
  return{run,...result};
 };
}

export const importPayrollEmployeeAliases=createPayrollEmployeeAliasesImporter();
