import fs from 'node:fs';
import path from 'node:path';
import {spawn,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {ROOT} from '../config.mjs';
import {requireThat} from '../errors.mjs';
import {filterRecords,requireBranch,requireRecord,authorizeRetailItemPatch} from '../access/auth.mjs';
import {decode,digest,identifier} from '../store.mjs';

const SOURCE_SHAS=Object.freeze({
 '641454':'79e33a4b00a12cb8d60715d850c5a43a913a47b84f54fa4c0e0da5ff8c1654a6',
 '705004':'5f1d748778bef760a763903e63840b40ae94de6d019cbcd814054d0cc222747e',
 '710247':'81d1228322826c1939d53c332e06a9d37cc57ab91923e3d027e54c3c008e2e19',
 '1039752':'191b510b170385f3185f124163670912980d6f5bbe0fdceb92dcbe7e9e591a07',
});
export const RETAIL_METADATA_FIELDS=Object.freeze([
 'source_category_tenant','source_category_id','source_category_name',
 'receipt_name','sku','barcode','sale_unit','writeoff_unit',
 'writeoff_per_sale_unit','net_mass_g',
]);
const REQUIRED_METADATA=new Set(['source_category_tenant','source_category_id',
 'source_category_name','sale_unit','writeoff_unit','writeoff_per_sale_unit','net_mass_g']);
const HASH=/^[a-f0-9]{64}$/;
const ID=/^[1-9][0-9]{0,18}$/;
const ROW_KEYS=new Set(['retailItemId','branchId','sourceProductId','sourceExcelRow',
 'metadataSha256','expectedRevision']);
const exactKeys=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&
 Object.keys(value).length===keys.size&&Object.keys(value).every(key=>keys.has(key));

function validate(request,networkId){
 requireThat(request?.networkId===networkId,'NETWORK_FORBIDDEN','Нет доступа к сети',403);
 requireThat(request.mode==='preview'||request.mode==='apply','INVALID_MODE','Выберите проверку или применение',422);
 requireThat(Object.hasOwn(SOURCE_SHAS,request.sourceTenant)&&request.sourceFileSha256===SOURCE_SHAS[request.sourceTenant],
  'RETAIL_METADATA_SOURCE_INVALID','Исходный файл товара не подтверждён',422);
 requireThat(ID.test(request.sourceFileId??'')&&ID.test(request.packetFileId??'')&&
  request.sourceFileId!==request.packetFileId&&HASH.test(request.packetFileSha256??''),
  'RETAIL_METADATA_ATTACHMENT_INVALID','Укажите исходный XLS и точный пакет',422);
 requireThat(Array.isArray(request.metadataUpdates)&&request.metadataUpdates.length>=1&&
  request.metadataUpdates.length<=100,'RETAIL_METADATA_ROWS_INVALID','Укажите 1–100 товаров',422);
 const products=new Set(),sourceIds=new Set(),ordinals=new Set(),branches=new Set();
 for(const row of request.metadataUpdates){
  requireThat(exactKeys(row,ROW_KEYS)&&ID.test(row.retailItemId??'')&&ID.test(row.branchId??'')&&
   ID.test(row.sourceProductId??'')&&Number.isSafeInteger(row.sourceExcelRow)&&
   row.sourceExcelRow>=2&&HASH.test(row.metadataSha256??'')&&
   Number.isSafeInteger(row.expectedRevision)&&row.expectedRevision>0,
  'RETAIL_METADATA_ROW_INVALID','Недопустимая строка товара',422);
  requireThat(!products.has(row.retailItemId)&&!sourceIds.has(row.sourceProductId)&&
   !ordinals.has(row.sourceExcelRow),
  'RETAIL_METADATA_ROW_DUPLICATE','Товар или строка источника повторяется',422);
  products.add(row.retailItemId);sourceIds.add(row.sourceProductId);
  ordinals.add(row.sourceExcelRow);branches.add(row.branchId);
 }
 requireThat(branches.size===1,'RETAIL_METADATA_BRANCH_MIXED','Пакет должен относиться к одному филиалу',422);
 if(request.mode==='apply'){
  requireThat(request.confirm===true&&HASH.test(request.previewHash??'')&&
   typeof request.backupReference==='string',
   'RETAIL_METADATA_APPROVAL_REQUIRED','Нужны предпросмотр, подтверждение и резервная копия',422);
  const prefix=path.join(ROOT,'.runtime/backups')+path.sep;
  requireThat(request.backupReference.startsWith(prefix)&&
   /^[0-9]{8}T[0-9]{6}Z$/.test(request.backupReference.slice(prefix.length)),
   'RETAIL_METADATA_BACKUP_INVALID','Нужна резервная копия проекта',422);
 }
 return[...branches][0];
}

function checkBackup(reference){
 try{
  const database=path.join(reference,'database.dump');
  const runtime=path.join(reference,'runtime-private.tar.gz');
  requireThat(fs.lstatSync(reference).isDirectory()&&
   (fs.statSync(reference).mode&0o077)===0&&
   fs.lstatSync(database).isFile()&&fs.statSync(database).size>0&&
   (fs.statSync(database).mode&0o077)===0&&
   fs.lstatSync(runtime).isFile()&&fs.statSync(runtime).size>0&&
   (fs.statSync(runtime).mode&0o077)===0,
   'RETAIL_METADATA_BACKUP_INVALID','Резервная копия недоступна',422);
  const pg=spawnSync(path.join(process.env.EPILANIYA_PG_BIN||'/usr/lib/postgresql/16/bin',
   'pg_restore'),['--list',database],{stdio:'ignore',timeout:120000});
  const tar=spawnSync('tar',['-tzf',runtime],{stdio:'ignore',timeout:120000});
  requireThat(!pg.error&&pg.status===0&&!tar.error&&tar.status===0,
   'RETAIL_METADATA_BACKUP_INVALID','Резервная копия не читается',422);
 }catch(error){
  if(error.code==='RETAIL_METADATA_BACKUP_INVALID')throw error;
  requireThat(false,'RETAIL_METADATA_BACKUP_INVALID','Резервная копия недоступна',422);
 }
}

async function lockMapping(tx,listed){
 const module=tx.module('external_ids');
 const result=await tx.query(`SELECT * FROM ${identifier(module.table)} WHERE id=$1 AND rel_module=$2 AND rel_namespace=$3 AND deleted_at IS NULL FOR SHARE`,[
  listed.recordID,String(module.moduleID),String(tx.registry.namespaceID),
 ]);
 const locked=result.rows[0]&&decode('external_ids',result.rows[0]);
 requireThat(locked&&digest(locked)===digest(listed)&&locked.network_id===tx.networkId,
  'RETAIL_METADATA_MAPPING_DRIFT','Сопоставление товара или филиала изменилось',409);
 return locked;
}

async function attachedFile(tx,actor,id,expectedSha,maxSize){
 const record=(await tx.query('SELECT * FROM compose_attachment WHERE id=$1 AND rel_namespace=$2 AND deleted_at IS NULL FOR SHARE',
  [id,String(tx.registry.namespaceID)])).rows[0];
 requireThat(record?.kind==='record'&&(actor.superuser||String(record.rel_owner)===actor.id),
  'RETAIL_METADATA_ATTACHMENT_FORBIDDEN','Исходный файл или пакет недоступен',403);
 let root,file,bytes;
 try{
  root=fs.realpathSync(path.join(ROOT,'.runtime/storage/compose'))+path.sep;
  file=fs.realpathSync(record.url);
  const stat=fs.statSync(file);
  requireThat(file.startsWith(root)&&stat.isFile()&&stat.size>0&&stat.size<=maxSize,
   'RETAIL_METADATA_ATTACHMENT_FORBIDDEN','Недопустимый исходный файл',403);
  bytes=fs.readFileSync(file);
 }catch(error){
  if(error.code==='RETAIL_METADATA_ATTACHMENT_FORBIDDEN')throw error;
  requireThat(false,'RETAIL_METADATA_ATTACHMENT_MISSING','Исходный файл недоступен',422);
 }
 requireThat(createHash('sha256').update(bytes).digest('hex')===expectedSha,
  'RETAIL_METADATA_ATTACHMENT_CHANGED','Контрольная сумма файла изменилась',409);
 return{file,bytes};
}

function metadataShape(metadata,tenant){
 requireThat(metadata&&typeof metadata==='object'&&!Array.isArray(metadata)&&
  Object.keys(metadata).every(key=>RETAIL_METADATA_FIELDS.includes(key))&&
  [...REQUIRED_METADATA].every(key=>Object.hasOwn(metadata,key))&&
  Object.values(metadata).every(value=>typeof value==='string'&&value.length>0)&&
  metadata.source_category_tenant===tenant,
  'RETAIL_METADATA_SOURCE_INVALID','Реквизиты не соответствуют проверенному источнику',409);
}

function runSourceVerifier(file,request){
 const program=path.join(ROOT,'scripts/migration/yclients/verify_yclients_product_metadata_source.py');
 const localPython=path.join(ROOT,'.runtime/finance-audit-venv/bin/python');
 const python=fs.existsSync(localPython)?localPython:'python3';
 return new Promise((resolve,reject)=>{
  const child=spawn(python,[program,'--source-xls',file],{cwd:ROOT,stdio:['pipe','pipe','ignore']});
  let output='',tooLarge=false;
  const timer=setTimeout(()=>child.kill('SIGKILL'),30000);
  child.stdout.on('data',part=>{output+=part.toString();if(output.length>256*1024){tooLarge=true;child.kill('SIGKILL');}});
  child.stdin.on('error',error=>{if(error.code!=='EPIPE')reject(error);});
  child.on('error',reject);
  child.on('close',code=>{
   clearTimeout(timer);
   if(tooLarge)return reject(new Error('RETAIL_METADATA_VERIFIER_OUTPUT_LIMIT'));
   try{const result=JSON.parse(output);resolve({code,result});}
   catch{reject(new Error('RETAIL_METADATA_VERIFIER_FAILED'));}
  });
  child.stdin.end(JSON.stringify({sourceTenant:request.sourceTenant,
   sourceFileSha256:request.sourceFileSha256,metadataUpdates:request.metadataUpdates}));
 });
}

/** Verify both native attachments and reparse exact, pinned XLS rows. */
export async function verifyRetailMetadataSource(tx,actor,request){
 const source=await attachedFile(tx,actor,request.sourceFileId,request.sourceFileSha256,32*1024*1024);
 const packet=await attachedFile(tx,actor,request.packetFileId,request.packetFileSha256,1024*1024);
 let parsed;
 try{parsed=JSON.parse(packet.bytes.toString('utf8'));}catch{/* handled below */}
 requireThat(Array.isArray(parsed)&&digest(parsed)===digest(request.metadataUpdates),
  'RETAIL_METADATA_PACKET_MISMATCH','Приложенный пакет не совпадает с запросом',409);
 // Parse the exact bytes whose hash was checked above. The attachment path can
 // be replaced between read and child startup; a private snapshot closes that gap.
 const directory=fs.mkdtempSync(path.join(ROOT,'.runtime/wf36-source-'));
 let code,result;
 try{
  const snapshot=path.join(directory,'source.xls');
  fs.writeFileSync(snapshot,source.bytes,{flag:'wx',mode:0o600});
  ({code,result}=await runSourceVerifier(snapshot,request));
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
 requireThat(code===0&&result?.ok===true&&result.sourceTenant===request.sourceTenant&&
  result.sourceFileSha256===request.sourceFileSha256&&
  Array.isArray(result.verified)&&result.verified.length===request.metadataUpdates.length,
  'RETAIL_METADATA_SOURCE_MISMATCH','Строки товара не совпали с исходным XLS',409);
 for(const [index,verified]of result.verified.entries()){
  const row=request.metadataUpdates[index];
  requireThat(verified.sourceProductId===row.sourceProductId&&
   verified.sourceExcelRow===row.sourceExcelRow&&verified.metadataSha256===row.metadataSha256&&
   verified.code===`YC-${request.sourceTenant}-PRODUCT-${row.sourceProductId}`&&
   typeof verified.name==='string'&&verified.name.length>0&&
   /^(0|[1-9][0-9]{0,18})$/.test(verified.priceMinor??''),
   'RETAIL_METADATA_SOURCE_MISMATCH','Строка товара не совпала с исходным XLS',409);
  metadataShape(verified.metadata,request.sourceTenant);
 }
 return result.verified;
}

/** Command-only, informational supplement. Engine owns operation receipt and transaction. */
export async function supplementYclientsRetailMetadata(tx,actor,request,
 {verifySource=verifyRetailMetadataSource,verifyBackup=checkBackup}={}){
 const branchId=validate(request,tx.networkId);
 requireThat(actor.allowedActions?.includes('WF-36'),
  'ROLE_FORBIDDEN','Нет прав на дополнение товаров',403);
 requireBranch(actor,branchId);
 const module=tx.module('retail_items');
 const registered=new Map((module.fields??[]).map(field=>[field.name,field]));
 requireThat(RETAIL_METADATA_FIELDS.every(name=>{
  const field=registered.get(name);
  return field?.read_only===true&&ID.test(String(field.fieldID??''));
 }), 'RETAIL_METADATA_NOT_PROVISIONED','Поля товаров ещё не настроены в Corteza',503);
 const verified=await verifySource(tx,actor,request);
 requireThat(Array.isArray(verified)&&verified.length===request.metadataUpdates.length,
  'RETAIL_METADATA_SOURCE_MISMATCH','Исходный XLS не подтверждён',409);
 if(request.mode==='apply')verifyBackup(request.backupReference);
 await tx.lock(`import:${tx.networkId}:yclients:${request.sourceTenant}`);
 for(const key of request.metadataUpdates.map(row=>
  `retail:${tx.networkId}:${row.retailItemId}`).sort())await tx.lock(key);
 // All four entities share compose_record today, but derive and sort physical
 // tables so a future split keeps a deterministic order. SHARE ROW EXCLUSIVE
 // serializes concurrent supplement packets before either tries a later UPDATE;
 // plain SHARE would let two transactions deadlock on that lock upgrade.
 const tables=[...new Set(['networks','branches','external_ids','retail_items']
  .map(handle=>tx.module(handle).table))].sort();
 await tx.query(`LOCK TABLE ${tables.map(identifier).join(', ')} IN SHARE ROW EXCLUSIVE MODE`);
 const network=await tx.get('networks',tx.networkId,{lock:request.mode==='apply',scope:false});
 const branch=await tx.get('branches',branchId,{lock:request.mode==='apply',scope:false});
 requireThat(network.code==='EPILANIYA_MIGRATION_20260925'&&network.active===true&&
  branch.network_id===tx.networkId&&branch.code===`YC-${request.sourceTenant}`&&
  branch.active===true,'RETAIL_METADATA_BRANCH_DRIFT','Сеть или филиал изменились',409);
 const branches=await tx.list('branches',{where:{code:`YC-${request.sourceTenant}`},limit:2});
 const branchMappings=await tx.list('external_ids',{where:{source_system:'yclients',
  entity_kind:'branches',external_id:request.sourceTenant},limit:2});
 requireThat(branches.length===1&&branches[0].recordID===branchId&&
  branchMappings.length===1&&branchMappings[0].target_module==='branches'&&
  branchMappings[0].target_record_id===branchId,
  'RETAIL_METADATA_BRANCH_DRIFT','Сопоставление филиала изменилось',409);
 const branchMapping=await lockMapping(tx,branchMappings[0]);
 const contextState={networkRevision:network.revision,branchRevision:branch.revision,
  branchMappingId:branchMapping.recordID,
  branchMappingRevision:branchMapping.revision,branchMappingDigest:digest(branchMapping)};
 const state=[];
 const ordered=request.metadataUpdates.map((row,index)=>({row,proof:verified[index],index}))
  .sort((a,b)=>BigInt(a.row.retailItemId)<BigInt(b.row.retailItemId)?-1:1);
 for(const {row,proof,index}of ordered){
  requireThat(proof.sourceProductId===row.sourceProductId&&
   proof.sourceExcelRow===row.sourceExcelRow&&proof.metadataSha256===row.metadataSha256,
   'RETAIL_METADATA_SOURCE_MISMATCH','Источник товара изменился',409);
  metadataShape(proof.metadata,request.sourceTenant);
  await tx.validate('retail_items',proof.metadata,{partial:true,system:true});
  const links=await tx.list('external_ids',{where:{source_system:'yclients',
   source_tenant:request.sourceTenant,entity_kind:'retail_items',external_id:row.sourceProductId},limit:2});
  requireThat(links.length===1&&links[0].target_module==='retail_items'&&
   links[0].target_record_id===row.retailItemId,
   'RETAIL_METADATA_MAPPING_DRIFT','Сопоставление товара изменилось',409);
  const mapping=await lockMapping(tx,links[0]);
  const item=await tx.get('retail_items',row.retailItemId,{lock:request.mode==='apply'});
  requireRecord(actor,item);
  requireThat(filterRecords(actor,'retail_items',[item]).length===1,
   'ROLE_FORBIDDEN','Нет права читать товар',403);
  authorizeRetailItemPatch(actor,item,{});
  requireThat(item.revision===row.expectedRevision,
   'REVISION_CONFLICT','Товар изменился после проверки',409);
  requireThat(item.code===proof.code&&item.name===proof.name&&
   item.price_minor===proof.priceMinor&&item.active===false&&
   Array.isArray(item.branch_ids)&&item.branch_ids.length===1&&
   item.branch_ids[0]===branchId,
   'RETAIL_METADATA_TARGET_DRIFT','Исходные поля товара или филиал изменились',409);
  const patch={},before={};
  for(const name of RETAIL_METADATA_FIELDS){
   const current=item[name],expected=proof.metadata[name];
   requireThat(current===undefined||current===expected,
    'RETAIL_METADATA_ALREADY_DIFFERS','Реквизиты товара уже отличаются от источника',409);
   if(current===undefined&&expected!==undefined)patch[name]=expected;
   if(current!==undefined)before[name]=current;
  }
  state[index]={itemId:item.recordID,revision:item.revision,
   mappingId:mapping.recordID,mappingRevision:mapping.revision,mappingDigest:digest(mapping),
   current:before,patch};
 }
 const fieldIds=RETAIL_METADATA_FIELDS.map(name=>[name,registered.get(name).fieldID]);
 const previewHash=digest({networkId:tx.networkId,sourceTenant:request.sourceTenant,
  sourceFileSha256:request.sourceFileSha256,packetFileSha256:request.packetFileSha256,
  metadataUpdates:request.metadataUpdates,state,contextState,fieldIds});
 const planned=state.filter(row=>Object.keys(row.patch).length>0).length;
 if(request.mode==='preview')return{previewHash,verified:state.length,planned,
  skipped:state.length-planned,applied:0};
 requireThat(request.previewHash===previewHash,
  'RETAIL_METADATA_PREVIEW_CHANGED','Товары изменились после проверки',409);
 const now=new Date().toISOString();
 const run=await tx.create('import_runs',{source_system:'yclients',
  source_files:[request.sourceFileId,request.packetFileId],
  source_checksums_json:{[request.sourceFileId]:request.sourceFileSha256,
   [request.packetFileId]:request.packetFileSha256},
  mapping_version:'yclients-retail-metadata-20260926-v1',mode:'apply',
  state:'succeeded',counts_json:{retail_items:state.length,applied:planned,
   skipped:state.length-planned},issues_json:[],backup_reference:request.backupReference,
  approved_by:actor.id,started_at:now,finished_at:now});
 for(const {row,proof,index}of ordered){
  const change=state[index];
  if(!Object.keys(change.patch).length)continue;
  const values=Object.fromEntries(Object.entries(change.patch).map(([key,value])=>[key,[value]]));
  const updated=await tx.query(`UPDATE ${identifier(module.table)} SET "values"="values" || $1::jsonb,revision=revision+1,updated_at=now(),updated_by=$2 WHERE id=$3 AND rel_module=$4 AND rel_namespace=$5 AND revision=$6 AND deleted_at IS NULL RETURNING revision`,[
   JSON.stringify(values),actor.id,row.retailItemId,String(module.moduleID),
   String(tx.registry.namespaceID),row.expectedRevision,
  ]);
  requireThat(updated.rowCount===1,'REVISION_CONFLICT','Товар изменился после проверки',409);
  const readback=await tx.get('retail_items',row.retailItemId);
  requireThat(readback.revision===row.expectedRevision+1&&
   RETAIL_METADATA_FIELDS.every(name=>readback[name]===proof.metadata[name])&&
   readback.code===proof.code&&readback.name===proof.name&&
   readback.price_minor===proof.priceMinor&&readback.active===false&&
   readback.branch_ids?.length===1&&readback.branch_ids[0]===branchId,
   'RETAIL_METADATA_READBACK_FAILED','Реквизиты товара не подтвердились после записи',409);
  await tx.audit('retail_items',row.retailItemId,'source_metadata_supplement',
   {revision:row.expectedRevision,...change.current},
   {revision:readback.revision,...proof.metadata,source_file_sha256:request.sourceFileSha256,
    source_excel_row:row.sourceExcelRow,source_product_id:row.sourceProductId},
   'Реквизиты товара сверены с исходным XLS');
 }
 return{previewHash,verified:state.length,planned,skipped:state.length-planned,
  applied:planned,runId:run.recordID,backupReference:request.backupReference};
}
