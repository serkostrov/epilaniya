import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {ROOT} from '../config.mjs';
import {digest} from '../store.mjs';
import {DomainError,requireThat} from '../errors.mjs';
import {authorizeCommand,filterRecords,readPolicy,requireBranch,requireRecord} from '../access/auth.mjs';
import {verifyMigrationBackup} from './migration-backup.mjs';

export const CATEGORY_SOURCE=Object.freeze({
 tenant:'710247',module:'yclients_client_category_links',mappingVersion:'yclients-client-categories-710247-v1',
 fileSha256:'2359a37a7e07b252db7cf3161b9e3b8c43d0381dbd7c930be444ec4052dc863b',
 stageSha256:'0da3d5b1cee6aa9a73f24d236137650d1f1bc177f971fc9d55afa13e4cbd16e5',
});
const EXPECTED_ASSIGNMENTS=new Map([[956,'Клиент с абонементом'],[1941,'Клиент с абонементом'],[1960,'Клиент новый']]);
const ID=/^[1-9][0-9]*$/,HASH=/^[a-f0-9]{64}$/;
const exactKeys=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&
 Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));
const fail=(condition,code,message='Источник категорий не прошёл проверку',status=409)=>requireThat(condition,code,message,status);
const stamp=row=>({id:row.recordID,revision:row.revision,hash:digest(row)});
const byId=(a,b)=>a.recordID.localeCompare(b.recordID,undefined,{numeric:true});
const sourceKey=row=>digest(['yclients-xls-v1','client',CATEGORY_SOURCE.tenant,CATEGORY_SOURCE.fileSha256,row]);
export const clientCategoryExternalId=(key,name)=>digest(['yclients-client-category-v1',key,name]);
const sourceInvalid=()=>fail(false,'CLIENT_CATEGORY_SOURCE_INVALID');

/** Hash the complete reviewed private artifact every time; return no identities. */
export function loadPinnedClientCategoryRows({root=ROOT,stageSha256=CATEGORY_SOURCE.stageSha256}={}){
 const directory=path.join(root,'.runtime/yclients-client-phone-subset-20260927/stages');
 const file=path.join(directory,'710247.jsonl');let bytes;
 try{
  const owner=process.getuid?.();
  for(const [name,isDirectory]of [[directory,true],[file,false]]){
   const stat=fs.lstatSync(name);
   if(stat.isSymbolicLink()||(stat.mode&0o077)||(owner!==undefined&&stat.uid!==owner)||
    (isDirectory?!stat.isDirectory():!stat.isFile()||stat.size>16*1024*1024))sourceInvalid();
  }
  bytes=fs.readFileSync(file);
 }catch{sourceInvalid();}
 fail(createHash('sha256').update(bytes).digest('hex')===stageSha256,'CLIENT_CATEGORY_SOURCE_INVALID');
 let lines;try{const body=new TextDecoder('utf-8',{fatal:true}).decode(bytes);if(!body.endsWith('\n'))sourceInvalid();lines=body.slice(0,-1).split('\n');}catch{sourceInvalid();}
 fail(lines.length===3879,'CLIENT_CATEGORY_SOURCE_INVALID');
 const assignments=[];
 for(const [index,line]of lines.entries()){
  let row;try{row=JSON.parse(line);}catch{sourceInvalid();}
  const excelRow=index+2;
  fail(exactKeys(row,['sourceKind','sourceIdKind','sourceKey','sourceFileSha256','sourceBranchYclientsId','excelRow','fields','contentHash'])&&
   row.sourceKind==='yclients_client_report'&&row.sourceIdKind==='synthetic_file_row'&&
   row.sourceBranchYclientsId===CATEGORY_SOURCE.tenant&&row.sourceFileSha256===CATEGORY_SOURCE.fileSha256&&
   row.excelRow===excelRow&&row.sourceKey===sourceKey(excelRow)&&row.fields&&typeof row.fields==='object'&&
   !Array.isArray(row.fields)&&row.contentHash===digest(row.fields),'CLIENT_CATEGORY_SOURCE_INVALID');
  const categoryName=row.fields.categories;
  if(categoryName===null||categoryName==='')continue;
  fail(EXPECTED_ASSIGNMENTS.get(excelRow)===categoryName,'CLIENT_CATEGORY_SOURCE_INVALID');
  assignments.push({sourceKey:row.sourceKey,excelRow,contentHash:row.contentHash,categoryName});
 }
 fail(assignments.length===EXPECTED_ASSIGNMENTS.size,'CLIENT_CATEGORY_SOURCE_INVALID');
 return{stageSha256,assignments};
}

/** WF-27 also verifies the exact JSON packet; this independent check pins the XLS itself. */
export async function verifyClientCategoryAttachment(tx,actor,r,{root=ROOT,expectedSha=CATEGORY_SOURCE.fileSha256}={}){
 const ids=r.sourceFileIds.filter(id=>r.checksums[id]===expectedSha).sort();
 fail(ids.length===1,'CLIENT_CATEGORY_SOURCE_FILE_REQUIRED');
 const attachment=(await tx.query('SELECT id,kind,rel_owner,url FROM compose_attachment WHERE id=$1 AND rel_namespace=$2 AND deleted_at IS NULL FOR SHARE',
  [ids[0],String(tx.registry.namespaceID)])).rows[0];
 fail(attachment?.kind==='record','IMPORT_FILE_NOT_FOUND');
 fail(actor.superuser||String(attachment.rel_owner)===actor.id,'IMPORT_FILE_FORBIDDEN','Файл загружен другим пользователем',403);
 let actual;
 try{
  const storage=fs.realpathSync(path.join(root,'.runtime/storage/compose'))+path.sep;
  const file=fs.realpathSync(attachment.url),stat=fs.statSync(file);
  fail(file.startsWith(storage)&&stat.isFile()&&stat.size>0&&stat.size<=32*1024*1024,'IMPORT_FILE_FORBIDDEN');
  actual=createHash('sha256').update(fs.readFileSync(file)).digest('hex');
 }catch(error){if(error.code?.startsWith('IMPORT_'))throw error;fail(false,'IMPORT_FILE_NOT_FOUND');}
 fail(actual===expectedSha,'IMPORT_CHECKSUM_MISMATCH');
 return{sourceFileId:ids[0],sha256:actual};
}

const native=(actor,handle,row)=>{requireRecord(actor,row);fail(filterRecords(actor,handle,[row]).length===1,'ROLE_FORBIDDEN','Нет доступа к записи',403);return row;};
const runProof=run=>run?.source_system==='yclients'&&run.state==='succeeded'&&run.mode==='apply'&&
 Array.isArray(run.source_files)&&run.source_files.some(id=>run.source_checksums_json?.[id]===CATEGORY_SOURCE.fileSha256);
function assignedAt(run){
 const field=run.finished_at?'finished_at':'createdAt',value=run[field];
 fail(typeof value==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value)&&Number.isFinite(Date.parse(value)),
  'CLIENT_CATEGORY_SOURCE_TIMESTAMP_MISSING');
 const normalized=new Date(value).toISOString();
 fail(value===normalized||value===normalized.replace('.000Z','Z'),'CLIENT_CATEGORY_SOURCE_TIMESTAMP_MISSING');
 return{assignedAt:normalized,assignedAtSource:field==='finished_at'?'source_import_finished_at':'source_import_created_at'};
}
const mappingWhere=(entity,key)=>({source_system:'yclients',source_tenant:CATEGORY_SOURCE.tenant,entity_kind:entity,external_id:key});

/** Called by WF-27 after its native attachment/packet checks and tenant import lock. */
export async function importYclientsClientCategories(tx,actor,r,
 {loadSource=loadPinnedClientCategoryRows,verifySource=verifyClientCategoryAttachment,verifyBackup=verifyMigrationBackup}={}){
 authorizeCommand(actor,'WF-27');
 fail(r?.networkId===tx.networkId&&actor.networkId===tx.networkId,'NETWORK_FORBIDDEN','Нет доступа к сети',403);
 fail(r.sourceSystem==='yclients'&&r.sourceTenant===CATEGORY_SOURCE.tenant&&r.mappingVersion===CATEGORY_SOURCE.mappingVersion&&
  ['preview','apply'].includes(r.mode)&&Array.isArray(r.records)&&r.records.length===3&&
  Array.isArray(r.sourceFileIds)&&r.sourceFileIds.length>=2&&new Set(r.sourceFileIds).size===r.sourceFileIds.length&&
  r.sourceFileIds.every(id=>typeof id==='string'&&ID.test(id)&&HASH.test(r.checksums?.[id]??''))&&
  exactKeys(r.checksums,r.sourceFileIds),'CLIENT_CATEGORY_IMPORT_REQUEST_INVALID','Нужен точный пакет трёх категорий',422);
 for(const handle of ['clients','client_categories','client_category_links'])readPolicy(actor,handle);
 const source=await loadSource(),attachment=await verifySource(tx,actor,r);
 fail(source?.stageSha256===CATEGORY_SOURCE.stageSha256&&Array.isArray(source.assignments)&&source.assignments.length===3,
  'CLIENT_CATEGORY_SOURCE_INVALID');
 const proofByKey=new Map(source.assignments.map(proof=>[proof.sourceKey,proof]));
 const seen=new Set();
 for(const record of r.records){
  const proof=proofByKey.get(record?.data?.client_source_key);
  fail(exactKeys(record,['module','externalId','data'])&&record.module===CATEGORY_SOURCE.module&&
   exactKeys(record.data,['client_source_key','category_id'])&&ID.test(record.data.category_id)&&typeof record.data.category_id==='string'&&
   proof&&!seen.has(proof.sourceKey)&&record.externalId===clientCategoryExternalId(proof.sourceKey,proof.categoryName),
   'CLIENT_CATEGORY_IMPORT_RECORD_INVALID','Строка категории не соответствует проверенному источнику',422);
  seen.add(proof.sourceKey);
 }
 fail(seen.size===proofByKey.size,'CLIENT_CATEGORY_IMPORT_COHORT_INVALID');
 await tx.lock(`import:${tx.networkId}:yclients:${r.sourceTenant}`);
 const network=await tx.get('networks',tx.networkId,{lock:'share'});requireRecord(actor,network);
 fail(network.code==='EPILANIYA_MIGRATION_20260925'&&network.active===true,'CLIENT_CATEGORY_WORKING_SCOPE_INVALID');
 const branches=await tx.list('branches',{where:{code:'YC-710247'},limit:2});
 fail(branches.length===1,'CLIENT_CATEGORY_WORKING_SCOPE_INVALID');
 const branch=await tx.get('branches',branches[0].recordID,{lock:'share'});requireRecord(actor,branch);requireBranch(actor,branch.recordID);
 fail(branch.code==='YC-710247'&&branch.active===true&&branch.timezone==='Europe/Volgograd','CLIENT_CATEGORY_WORKING_SCOPE_INVALID');
 // Discover targets first, then freeze each target in a shared global order and
 // reread the mappings. A remap while waiting must never move the import lock.
 const initial=await Promise.all(r.records.map(record=>tx.list('external_ids',{where:mappingWhere('clients',record.data.client_source_key),limit:2})));
 const clientIds=[...new Set(initial.flat().filter(map=>map.target_module==='clients'&&ID.test(map.target_record_id??'')).map(map=>map.target_record_id))].sort();
 for(const id of clientIds)await tx.lock(`client:${tx.networkId}:${id}`);
 const clients=new Map();for(const id of clientIds)clients.set(id,native(actor,'clients',await tx.get('clients',id,{lock:true})));
 const issues=[],plans=[],evidence=[],pairs=new Set();
 for(const [index,record]of r.records.entries()){
  const proof=proofByKey.get(record.data.client_source_key);
  try{
   const discovered=initial[index];fail(discovered.length===1,'CLIENT_CATEGORY_SOURCE_MAPPING_AMBIGUOUS');
   const current=await tx.list('external_ids',{where:mappingWhere('clients',proof.sourceKey),limit:2});
   fail(current.length===1&&current[0].recordID===discovered[0].recordID,'CLIENT_CATEGORY_SOURCE_MAPPING_CHANGED');
   const mapping=await tx.get('external_ids',current[0].recordID,{lock:'share'});requireRecord(actor,mapping);
   fail(digest(mapping)===digest(discovered[0])&&mapping.target_module==='clients'&&clients.has(mapping.target_record_id),
    'CLIENT_CATEGORY_SOURCE_MAPPING_CHANGED');
   const client=clients.get(mapping.target_record_id);
   fail(client.active===true&&!client.merged_into_id,'CLIENT_CATEGORY_CLIENT_INACTIVE');
   const sourceRun=await tx.get('import_runs',mapping.import_run_id,{lock:'share'});requireRecord(actor,sourceRun);
   fail(runProof(sourceRun)&&sourceRun.mapping_version==='legacy-clients-visits-v1','CLIENT_CATEGORY_SOURCE_IMPORT_UNVERIFIED');
   const at=assignedAt(sourceRun);
   const category=native(actor,'client_categories',await tx.get('client_categories',record.data.category_id,{lock:'share'}));
   const names=await tx.list('client_categories',{where:{name:proof.categoryName},limit:2});
   fail(category.active===true&&category.name===proof.categoryName&&names.length===1&&names[0].recordID===category.recordID,
    'CLIENT_CATEGORY_CATALOG_MISMATCH');
   const pair=`${client.recordID}:${category.recordID}`;fail(!pairs.has(pair),'CLIENT_CATEGORY_DUPLICATE_PAIR');pairs.add(pair);
   const links=(await tx.list('client_category_links',{where:{client_id:client.recordID,category_id:category.recordID},limit:1000})).sort(byId);
   fail(links.length<1000,'CLIENT_CATEGORY_LINK_LIMIT');
   for(const link of links)native(actor,'client_category_links',link);
   const external=await tx.list('external_ids',{where:mappingWhere(CATEGORY_SOURCE.module,record.externalId),limit:2});
   fail(external.length<=1,'CLIENT_CATEGORY_MAPPING_AMBIGUOUS');
   let existing,existingRun;
   if(external.length){
    const own=await tx.get('external_ids',external[0].recordID,{lock:'share'});requireRecord(actor,own);
    fail(digest(own)===digest(external[0])&&own.target_module==='client_category_links','CLIENT_CATEGORY_MAPPING_CONFLICT');
    existing=native(actor,'client_category_links',await tx.get('client_category_links',own.target_record_id,{lock:'share'}));
    fail(existing.client_id===client.recordID&&existing.category_id===category.recordID&&existing.origin==='import'&&
     !existing.rule_id&&existing.assigned_at===at.assignedAt,'CLIENT_CATEGORY_MAPPING_CONFLICT');
    existingRun=await tx.get('import_runs',own.import_run_id,{lock:'share'});requireRecord(actor,existingRun);
    fail(runProof(existingRun)&&existingRun.mapping_version===CATEGORY_SOURCE.mappingVersion,'CLIENT_CATEGORY_IMPORT_UNVERIFIED');
   }
   fail(!links.some(link=>link.origin==='import'&&link.recordID!==existing?.recordID),'UNMAPPED_IMPORT_CATEGORY_LINK');
   const plan={sourceKey:proof.sourceKey,sourceRow:proof.excelRow,contentHash:proof.contentHash,externalId:record.externalId,
    clientId:client.recordID,categoryId:category.recordID,...at,status:existing?(existing.revoked_at?'mapped_revoked':'mapped'):'new',
    linkId:existing?.recordID??null,clientRevision:client.revision};
   plans.push(plan);
   evidence.push({source:proof,mapping:stamp(mapping),client:stamp(client),sourceRun:stamp(sourceRun),category:stamp(category),
    links:links.map(stamp),external:external.map(stamp),existingRun:existingRun?stamp(existingRun):null});
  }catch(error){if(!(error instanceof DomainError)||error.status===403)throw error;issues.push({row:index,code:error.code??'INVALID_RECORD'});plans.push(null);evidence.push({error:error.code??'INVALID_RECORD'});}
 }
 const previewHash=digest({networkId:tx.networkId,records:r.records,sourceFileIds:r.sourceFileIds,checksums:r.checksums,
  mappingVersion:r.mappingVersion,source,attachment,network:stamp(network),branch:stamp(branch),evidence});
 const counts={[CATEGORY_SOURCE.module]:r.records.length},skipped=plans.filter(plan=>plan&&plan.status!=='new').length;
 const resultRows=()=>plans.map(plan=>plan&&({...plan,client:{module:'clients',recordID:plan.clientId},
  category:{module:'client_categories',recordID:plan.categoryId},...(plan.linkId?{link:{module:'client_category_links',recordID:plan.linkId}}:{})}));
 if(r.mode==='preview')return{run:null,previewHash,issues,counts,inserted:0,skipped,rows:resultRows(),supportedModules:[CATEGORY_SOURCE.module]};
 fail(r.confirm===true&&HASH.test(r.previewHash??'')&&typeof r.backupReference==='string'&&r.backupReference.trim(),
  'IMPORT_APPROVAL_REQUIRED','Нужен подтверждённый предпросмотр и резервная копия',422);
 fail(r.previewHash===previewHash,'IMPORT_PREVIEW_CHANGED');
 fail(!issues.length,'IMPORT_HAS_ISSUES','Исправьте ошибки предпросмотра',422);
 await verifyBackup(r.backupReference);
 const now=new Date().toISOString();
 const run=await tx.create('import_runs',{source_system:'yclients',source_files:r.sourceFileIds,source_checksums_json:r.checksums,
  mapping_version:r.mappingVersion,mode:'apply',state:'succeeded',counts_json:{...counts,inserted:3-skipped,skipped},
  issues_json:[],backup_reference:r.backupReference,approved_by:actor.id,started_at:now,finished_at:now},{audit:true});
 let inserted=0;
 for(const plan of plans){
  if(plan.status!=='new')continue;
  const link=await tx.create('client_category_links',{client_id:plan.clientId,category_id:plan.categoryId,origin:'import',assigned_at:plan.assignedAt},{audit:true});
  await tx.create('external_ids',{...mappingWhere(CATEGORY_SOURCE.module,plan.externalId),target_module:'client_category_links',
   target_record_id:link.recordID,import_run_id:run.recordID},{audit:true});
  plan.linkId=link.recordID;inserted++;
 }
 for(const id of new Set(plans.filter(plan=>plan.status==='new').map(plan=>plan.clientId))){
  const updated=await tx.update('clients',id,{},{expectedRevision:clients.get(id).revision,audit:true});
  for(const plan of plans)if(plan.clientId===id)plan.clientRevision=updated.revision;
 }
 return{run,previewHash,issues:[],counts,inserted,skipped,rows:resultRows(),supportedModules:[CATEGORY_SOURCE.module]};
}
