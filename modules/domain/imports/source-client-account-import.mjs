import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {ROOT} from '../config.mjs';
import {requireThat} from '../errors.mjs';
import {allBranches} from '../access/access-policy.mjs';
import {filterRecords,requireRecord} from '../access/auth.mjs';
import {digest,identifier} from '../store.mjs';
import {sourceLocalToInstant} from './source-visit-plan.mjs';
import {verifyMigrationBackup} from './migration-backup.mjs';

export const DEPOSIT_SOURCE=Object.freeze({
 tenant:'624783',
 operationsSha256:'02abdd6fd0a2d501e5af3569c2bf0a7e73e56474f0b74ba1bb6cd6ba1bd8eeb0',
 accountsSha256:'0aeb890a36d57c8bbdb3ba64dcb9e10deb1a4180088e0bf571b30b8b403c0e4d',
});
const VERSION='yclients-deposit-ledger-v1';
const HASH=/^[a-f0-9]{64}$/,ID=/^[1-9][0-9]{0,18}$/,PHONE=/^7[0-9]{10}$/;
const MAX_MINOR=BigInt(Number.MAX_SAFE_INTEGER);
const REQUIRED_FIELDS=Object.freeze({
 source_client_account_events:['network_id','source_system','source_file_sha256','source_row_number',
  'source_fingerprint','source_snapshot_json','normalized_phone','client_id','branch_id',
  'source_branch_label','kind','amount_minor','occurred_at','import_run_id','operation_id','link_status'],
 source_client_account_snapshots:['network_id','source_system','source_file_sha256','source_row_number',
  'source_key','source_snapshot_json','normalized_phone','client_id','link_status','account_type',
  'balance_minor','topups_minor','debits_minor','import_run_id','operation_id'],
});
const fail=(ok,code,status=409)=>requireThat(ok,`DEPOSIT_IMPORT_${code}`,'Импорт клиентских счетов не прошёл проверку',status);
const obj=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const exact=(value,names)=>obj(value)&&Object.keys(value).length===names.length&&Object.keys(value).every(key=>names.includes(key));
const same=(a,b)=>digest(a??null)===digest(b??null);
const number=value=>Number.isSafeInteger(value)&&value>=0&&BigInt(value)<=MAX_MINOR;
const nativeRead=(actor,handle,record)=>{requireRecord(actor,record);fail(filterRecords(actor,handle,[record]).length===1,'READ_FORBIDDEN',403);return record;};
const phoneValue=value=>{fail(typeof value==='string'&&PHONE.test(value),'SOURCE_INVALID',422);return `+${value}`;};
const fileKey=(kind,sha,row)=>digest(['yclients-deposit-file-row-v1',kind,sha,row]);

function validateRequest(r,networkId){
 fail(exact(r,['mode','networkId','sourceTenant','operationsFileId','operationsFileSha256','accountsFileId','accountsFileSha256','rows'])||
  exact(r,['mode','networkId','sourceTenant','operationsFileId','operationsFileSha256','accountsFileId','accountsFileSha256','rows','previewHash','confirm','backupReference']),
 'REQUEST_INVALID',422);
 fail(r.networkId===networkId&&r.sourceTenant===DEPOSIT_SOURCE.tenant&&
  r.operationsFileSha256===DEPOSIT_SOURCE.operationsSha256&&r.accountsFileSha256===DEPOSIT_SOURCE.accountsSha256&&
  ID.test(r.operationsFileId??'')&&ID.test(r.accountsFileId??'')&&r.operationsFileId!==r.accountsFileId&&
  ['preview','apply'].includes(r.mode),'SOURCE_INVALID',422);
 fail(Array.isArray(r.rows)&&r.rows.length>=1&&r.rows.length<=100&&
  r.rows.every(row=>exact(row,['sourceKey'])&&HASH.test(row.sourceKey))&&
  new Set(r.rows.map(row=>row.sourceKey)).size===r.rows.length,'ROWS_INVALID',422);
 if(r.mode==='apply')fail(r.confirm===true&&HASH.test(r.previewHash??'')&&
  typeof r.backupReference==='string'&&r.backupReference.length>0,'APPROVAL_REQUIRED',422);
 else fail(!Object.hasOwn(r,'previewHash')&&!Object.hasOwn(r,'confirm')&&!Object.hasOwn(r,'backupReference'),'REQUEST_INVALID',422);
}

async function attachmentBytes(tx,actor,id,sha){
 const attachment=(await tx.query('SELECT * FROM compose_attachment WHERE id=$1 AND rel_namespace=$2 AND deleted_at IS NULL FOR SHARE',
  [id,String(tx.registry.namespaceID)])).rows[0];
 fail(attachment?.kind==='record'&&(actor.superuser||String(attachment.rel_owner)===actor.id),'ATTACHMENT_FORBIDDEN',403);
 let bytes;
 try{
  const storage=fs.realpathSync(path.join(ROOT,'.runtime/storage/compose'))+path.sep;
  const actual=fs.realpathSync(attachment.url),stat=fs.statSync(actual);
  fail(actual.startsWith(storage)&&stat.isFile()&&stat.size>0&&stat.size<=32*1024*1024,'ATTACHMENT_INVALID',422);
  bytes=fs.readFileSync(actual);
 }catch(error){if(error.code?.startsWith('DEPOSIT_IMPORT_'))throw error;fail(false,'ATTACHMENT_INVALID',422);}
 fail(createHash('sha256').update(bytes).digest('hex')===sha,'ATTACHMENT_CHANGED');
 return bytes;
}

function runParser(directory,keys){
 const python=process.env.EPILANIYA_MIGRATION_PYTHON||
  (fs.existsSync(path.join(ROOT,'.runtime/finance-audit-venv/bin/python'))?
   path.join(ROOT,'.runtime/finance-audit-venv/bin/python'):'python3');
 return new Promise((resolve,reject)=>{
  const child=spawn(python,[path.join(ROOT,'scripts/migration/yclients/parse_yclients_deposits.py'),
   '--operations',path.join(directory,'operations.xls'),'--accounts',path.join(directory,'accounts.xls')],
  {cwd:ROOT,stdio:['pipe','pipe','ignore']});
  const chunks=[];let size=0,failed=false,settled=false;
  const rejectOnce=()=>{if(!settled){settled=true;reject(new Error('DEPOSIT_IMPORT_SOURCE_INVALID'));}};
  const timer=setTimeout(()=>{failed=true;child.kill('SIGKILL');},90000);
  child.stdout.on('data',part=>{size+=part.length;if(size>8*1024*1024){failed=true;child.kill('SIGKILL');}else chunks.push(part);});
  child.stdin.on('error',()=>{failed=true;});
  child.on('error',()=>{clearTimeout(timer);rejectOnce();});
  child.on('close',code=>{clearTimeout(timer);if(settled)return;
   try{fail(!failed&&code===0,'SOURCE_INVALID',422);settled=true;resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));}
   catch{rejectOnce();}
  });
  child.stdin.end(JSON.stringify({sourceKeys:keys}));
 });
}

/** Reparse both exact, native attachments on every preview and apply. */
export async function verifyDepositSource(tx,actor,r){
 const [operations,accounts]=await Promise.all([
  attachmentBytes(tx,actor,r.operationsFileId,r.operationsFileSha256),
  attachmentBytes(tx,actor,r.accountsFileId,r.accountsFileSha256),
 ]);
 const directory=fs.mkdtempSync(path.join(ROOT,'.runtime/wf39-deposits-'));
 try{
  fs.writeFileSync(path.join(directory,'operations.xls'),operations,{flag:'wx',mode:0o600});
  fs.writeFileSync(path.join(directory,'accounts.xls'),accounts,{flag:'wx',mode:0o600});
  return await runParser(directory,r.rows.map(row=>row.sourceKey));
 }catch{fail(false,'SOURCE_INVALID',422);}
 finally{fs.rmSync(directory,{recursive:true,force:true});}
}

function checkedProof(proof,r){
 const s=proof?.summary;
 fail(obj(proof)&&Array.isArray(proof.events)&&Array.isArray(proof.snapshots)&&obj(proof.perPhone)&&obj(s)&&
  s.operationFileSha256===r.operationsFileSha256&&s.accountFileSha256===r.accountsFileSha256&&
  s.operationCount===17524&&s.accountCount===2424&&s.phoneCount===2417&&
  s.openingCount===2424&&s.topupCount===7732&&s.debitCount===7368&&
  s.topupMinor===2790960484&&s.debitMinor===2712077401&&s.balanceMinor===78883083&&
  s.multipleSourceAccountPhones===7&&proof.events.length===r.rows.length,
 'SOURCE_INVALID',422);
 const requested=new Set(r.rows.map(row=>row.sourceKey));
 const events=[...proof.events].sort((a,b)=>a.sourceKey.localeCompare(b.sourceKey));
 const seen=new Set(),phones=new Set();
 for(const event of events){
  fail(event?.sourceKind==='yclients_deposit_operation'&&event.sourceIdKind==='synthetic_file_row'&&
   HASH.test(event.sourceKey??'')&&requested.has(event.sourceKey)&&!seen.has(event.sourceKey)&&
   event.sourceFileSha256===r.operationsFileSha256&&Number.isSafeInteger(event.excelRow)&&event.excelRow>=2&&event.excelRow<=17525&&
   event.sourceKey===fileKey('operation',r.operationsFileSha256,event.excelRow)&&
   HASH.test(event.canonicalFingerprint??'')&&PHONE.test(event.phoneNormalized??'')&&
   ['Открытие','Пополнение','Списание'].includes(event.operationType)&&
   ['1039752','641454','705004','710247'].includes(event.sourceBranchYclientsId)&&
   typeof event.sourceAddress==='string'&&event.sourceAddress.length>0&&event.sourceAddress.length<=160&&
   typeof event.occurredAtLocal==='string'&&
   Number.isSafeInteger(event.amountMinor)&&BigInt(Math.abs(event.amountMinor))<=MAX_MINOR&&
   (event.operationType==='Открытие'?event.amountMinor===0:
    event.operationType==='Пополнение'?event.amountMinor>0:event.amountMinor<0),
  'SOURCE_INVALID',422);
  seen.add(event.sourceKey);phones.add(event.phoneNormalized);
 }
 const snapshots=[...proof.snapshots].sort((a,b)=>a.sourceKey.localeCompare(b.sourceKey));
 const snapshotKeys=new Set();
 for(const snap of snapshots){
  fail(snap?.sourceKind==='yclients_deposit_account'&&snap.sourceIdKind==='synthetic_file_row'&&
   HASH.test(snap.sourceKey??'')&&!snapshotKeys.has(snap.sourceKey)&&
   snap.sourceFileSha256===r.accountsFileSha256&&Number.isSafeInteger(snap.excelRow)&&snap.excelRow>=2&&snap.excelRow<=2425&&
   snap.sourceKey===fileKey('account',r.accountsFileSha256,snap.excelRow)&&
   HASH.test(snap.canonicalFingerprint??'')&&phones.has(snap.phoneNormalized)&&
   snap.accountType==='Депозит'&&
   [snap.balanceMinor,snap.topupMinor,snap.debitMinor].every(number)&&
   snap.topupMinor-snap.debitMinor===snap.balanceMinor,'SOURCE_INVALID',422);
  snapshotKeys.add(snap.sourceKey);
 }
 fail(Object.keys(proof.perPhone).length===phones.size&&Object.keys(proof.perPhone).every(phone=>phones.has(phone)),
  'SOURCE_INVALID',422);
 for(const phone of phones){
  const aggregate=proof.perPhone[phone],accounts=snapshots.filter(snap=>snap.phoneNormalized===phone);
  fail(obj(aggregate)&&Number.isSafeInteger(aggregate.operationCount)&&
   Number.isSafeInteger(aggregate.accountCount)&&aggregate.accountCount===accounts.length&&
   aggregate.openingCount===aggregate.accountCount&&
   aggregate.multipleSourceAccounts===(aggregate.accountCount>1)&&
   aggregate.accountCount>=1&&aggregate.accountCount<=2&&
   [aggregate.topupMinor,aggregate.debitMinor,aggregate.balanceMinor,
    aggregate.accountTopupMinor,aggregate.accountDebitMinor].every(number)&&
   aggregate.topupMinor===aggregate.accountTopupMinor&&
   aggregate.debitMinor===aggregate.accountDebitMinor&&
   aggregate.topupMinor-aggregate.debitMinor===aggregate.balanceMinor&&
   accounts.reduce((n,snap)=>n+snap.topupMinor,0)===aggregate.topupMinor&&
   accounts.reduce((n,snap)=>n+snap.debitMinor,0)===aggregate.debitMinor&&
   accounts.reduce((n,snap)=>n+snap.balanceMinor,0)===aggregate.balanceMinor,
  'SOURCE_INVALID',422);
 }
 return{events,snapshots,phones:[...phones].sort(),perPhone:proof.perPhone,summary:s};
}

function eventFields(event,r,client,occurredAt){
 const kind={'Открытие':'open','Пополнение':'topup','Списание':'debit'}[event.operationType];
 return{source_system:'yclients',source_file_sha256:r.operationsFileSha256,
  source_row_number:String(event.excelRow),source_fingerprint:event.canonicalFingerprint,
  source_snapshot_json:{workflow:'WF-39',sourceTenant:r.sourceTenant,
   sourceFileId:r.operationsFileId,sourceKey:event.sourceKey,
   sourceFingerprint:event.canonicalFingerprint,sourceRowNumber:event.excelRow},
  normalized_phone:phoneValue(event.phoneNormalized),
  ...(client.clientId?{client_id:client.clientId}:{}),
  source_branch_label:event.sourceAddress,kind,amount_minor:String(Math.abs(event.amountMinor)),
  occurred_at:occurredAt,link_status:client.status};
}
function snapshotFields(snapshot,r,client){
 return{source_system:'yclients',source_file_sha256:r.accountsFileSha256,
  source_row_number:String(snapshot.excelRow),source_key:snapshot.sourceKey,
  source_snapshot_json:{workflow:'WF-39',sourceTenant:r.sourceTenant,
   sourceFileId:r.accountsFileId,sourceKey:snapshot.sourceKey,
   sourceFingerprint:snapshot.canonicalFingerprint,sourceRowNumber:snapshot.excelRow},
  normalized_phone:phoneValue(snapshot.phoneNormalized),
  ...(client.clientId?{client_id:client.clientId}:{}),
  link_status:client.status,account_type:snapshot.accountType,
  balance_minor:String(snapshot.balanceMinor),topups_minor:String(snapshot.topupMinor),
  debits_minor:String(snapshot.debitMinor)};
}
function existingMatches(record,fields){
 return Object.entries(fields).every(([key,value])=>same(record[key],value))&&
  same(record.client_id,fields.client_id)&&same(record.branch_id,fields.branch_id)&&
  record.network_id!==undefined&&ID.test(record.import_run_id??'')&&ID.test(record.operation_id??'');
}
function verifiedRun(run,r){
 return run?.source_system==='yclients'&&run.mode==='apply'&&run.state==='succeeded'&&
  run.mapping_version===VERSION&&same(run.source_files,[r.operationsFileId,r.accountsFileId])&&
  same(run.source_checksums_json,{[r.operationsFileId]:r.operationsFileSha256,[r.accountsFileId]:r.accountsFileSha256});
}

/** WF-39 handler. The command engine owns the surrounding native transaction and operation receipt. */
export async function importSourceClientAccounts(tx,actor,r,
 {verifySource=verifyDepositSource,verifyBackup=verifyMigrationBackup}={}){
 validateRequest(r,tx.networkId);
 fail(actor.networkId===tx.networkId,'NETWORK_FORBIDDEN',403);
 fail(actor.allowedActions?.includes('WF-39')&&allBranches(actor),'ROLE_FORBIDDEN',403);
 fail(ID.test(String(tx.operationId??'')),'OPERATION_REQUIRED',503);
 for(const handle of ['networks','clients','client_contacts','source_client_account_events',
  'source_client_account_snapshots'])filterRecords(actor,handle,[]);
 for(const handle of ['source_client_account_events','source_client_account_snapshots']){
  const module=tx.module(handle),fields=new Map((module.fields??[]).map(field=>[field.name,field]));
  fail(ID.test(String(module.moduleID??''))&&REQUIRED_FIELDS[handle].every(name=>
   fields.get(name)?.read_only===true&&ID.test(String(fields.get(name)?.fieldID??''))),
   'NOT_PROVISIONED',503);
 }
 const proof=checkedProof(await verifySource(tx,actor,r),r);
 if(r.mode==='apply')await verifyBackup(r.backupReference);
 await tx.lock(`import:${tx.networkId}:yclients-deposits`);
 const handles=['networks','clients','client_contacts','source_client_account_events',
  'source_client_account_snapshots','external_ids','import_runs'];
 const tables=[...new Set(handles.map(handle=>tx.module(handle).table))].sort();
 await tx.query(`LOCK TABLE ${tables.map(identifier).join(', ')} IN SHARE ROW EXCLUSIVE MODE NOWAIT`);
 const network=nativeRead(actor,'networks',await tx.get('networks',tx.networkId));
 fail(network.active===true&&network.base_currency==='RUB'&&
  network.code==='EPILANIYA_MIGRATION_20260925'&&network.timezone==='Europe/Volgograd',
 'NETWORK_INVALID');
 const clientByPhone=new Map(),clientEvidence=[];
 for(const phone of proof.phones){
  const contactRows=await tx.list('client_contacts',{where:{kind:'phone',normalized_value:phoneValue(phone),active:'true'},limit:2});
  fail(contactRows.length<=1,'CONTACT_AMBIGUOUS');
  let clientId=null,status='missing',client=null;
  if(contactRows.length){
   const contact=nativeRead(actor,'client_contacts',contactRows[0]);
   client=nativeRead(actor,'clients',await tx.get('clients',contact.client_id,{lock:'share'}));
   fail(client.active===true&&!client.merged_into_id,'CLIENT_INACTIVE');
   clientId=client.recordID;status='matched';
  }
  if(proof.perPhone[phone].multipleSourceAccounts)status='multi_account';
  clientByPhone.set(phone,{clientId,status});
  clientEvidence.push({phone,contacts:contactRows,client});
 }
 const runCache=new Map(),eventPlans=[],snapshotPlans=[],evidence=[];
 const priorRun=async id=>{if(!runCache.has(id))runCache.set(id,await tx.get('import_runs',id,{lock:'share'}));
  const run=runCache.get(id);fail(verifiedRun(run,r),'EXISTING_FACT_CONFLICT');return run;};
 const inspect=async(module,sourceKey,fingerprint,fields)=>{
  const links=await tx.list('external_ids',{where:{source_system:'yclients',external_id:sourceKey},limit:2});
  fail(links.length<=1,'DUPLICATE_SOURCE');
  const where=module==='source_client_account_events'?{source_system:'yclients',source_fingerprint:fingerprint}:
   {source_system:'yclients',source_key:sourceKey};
  const records=await tx.list(module,{where,limit:2});
  fail(records.length<=1,'DUPLICATE_SOURCE');
  if(links.length!==records.length)fail(false,'EXISTING_FACT_CONFLICT');
  if(!links.length)return{existing:null,evidence:{links:[],records:[]}};
  const link=links[0];
  fail(link.source_tenant===r.sourceTenant&&link.entity_kind===module&&
   link.target_module===module&&link.target_record_id===records[0].recordID&&
   ID.test(link.import_run_id??''),'EXISTING_FACT_CONFLICT');
  const record=nativeRead(actor,module,await tx.get(module,link.target_record_id,{lock:'share'}));
  fail(record.recordID===records[0].recordID&&existingMatches(record,fields)&&
   record.source_snapshot_json?.sourceKey===sourceKey&&record.import_run_id===link.import_run_id,
  'EXISTING_FACT_CONFLICT');
  await priorRun(link.import_run_id);
  return{existing:record,evidence:{link,record}};
 };
 for(const event of proof.events){
  const fields=eventFields(event,r,clientByPhone.get(event.phoneNormalized),
   sourceLocalToInstant(event.occurredAtLocal,network.timezone));
  const status=await inspect('source_client_account_events',event.sourceKey,event.canonicalFingerprint,fields);
  eventPlans.push({sourceKey:event.sourceKey,fields,existing:status.existing});evidence.push(status.evidence);
 }
 for(const snapshot of proof.snapshots){
  const fields=snapshotFields(snapshot,r,clientByPhone.get(snapshot.phoneNormalized));
  const status=await inspect('source_client_account_snapshots',snapshot.sourceKey,snapshot.canonicalFingerprint,fields);
  snapshotPlans.push({sourceKey:snapshot.sourceKey,fields,existing:status.existing});evidence.push(status.evidence);
 }
 const previewHash=digest({version:VERSION,networkId:tx.networkId,
  sourceTenant:r.sourceTenant,operationsFileId:r.operationsFileId,accountsFileId:r.accountsFileId,
  operationsFileSha256:r.operationsFileSha256,accountsFileSha256:r.accountsFileSha256,
  selectedKeys:proof.events.map(row=>row.sourceKey),summary:proof.summary,perPhone:proof.perPhone,
  eventPlans:eventPlans.map(plan=>({key:plan.sourceKey,fields:plan.fields,existing:plan.existing?.recordID??null})),
  snapshotPlans:snapshotPlans.map(plan=>({key:plan.sourceKey,fields:plan.fields,existing:plan.existing?.recordID??null})),
  network,clientEvidence,evidence});
 const result={previewHash,selectedEvents:eventPlans.length,newEvents:eventPlans.filter(plan=>!plan.existing).length,
  existingEvents:eventPlans.filter(plan=>!!plan.existing).length,selectedSnapshots:snapshotPlans.length,
  newSnapshots:snapshotPlans.filter(plan=>!plan.existing).length,
  existingSnapshots:snapshotPlans.filter(plan=>!!plan.existing).length,
  sourceTotals:proof.summary,
  linkStatusCounts:Object.fromEntries(['matched','missing','multi_account'].map(status=>
   [status,eventPlans.filter(plan=>plan.fields.link_status===status).length]))};
 if(r.mode==='preview')return result;
 fail(r.previewHash===previewHash,'PREVIEW_STALE');
 const now=new Date().toISOString();
 const run=await tx.create('import_runs',{source_system:'yclients',
  source_files:[r.operationsFileId,r.accountsFileId],
  source_checksums_json:{[r.operationsFileId]:r.operationsFileSha256,[r.accountsFileId]:r.accountsFileSha256},
  mapping_version:VERSION,mode:'apply',state:'succeeded',
  counts_json:{selectedEvents:result.selectedEvents,newEvents:result.newEvents,
   existingEvents:result.existingEvents,selectedSnapshots:result.selectedSnapshots,
   newSnapshots:result.newSnapshots,existingSnapshots:result.existingSnapshots},
  issues_json:[],backup_reference:r.backupReference,approved_by:actor.id,
  started_at:now,finished_at:now},{audit:true});
 for(const [module,plans]of [['source_client_account_events',eventPlans],
  ['source_client_account_snapshots',snapshotPlans]])for(const plan of plans){
  if(plan.existing)continue;
  const record=await tx.create(module,{...plan.fields,import_run_id:run.recordID,
   operation_id:tx.operationId},{audit:true});
  await tx.create('external_ids',{source_system:'yclients',source_tenant:r.sourceTenant,
   entity_kind:module,external_id:plan.sourceKey,target_module:module,
   target_record_id:record.recordID,import_run_id:run.recordID},{audit:true});
 }
 return{...result,runId:run.recordID,backupReference:r.backupReference};
}
