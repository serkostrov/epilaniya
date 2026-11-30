import {importRefreshedSourceMoney} from './source-money-refresh.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {ROOT} from '../config.mjs';
import {requireThat} from '../errors.mjs';
import {filterRecords,requireBranch,requireRecord} from '../access/auth.mjs';
import {decode,digest,identifier} from '../store.mjs';
import {sourceLocalToInstant} from './source-visit-plan.mjs';
import {reconcileSourceCashRows,normalizeSourceCashLocalTime} from './source-cash-reconciliation.mjs';
import {verifyMigrationBackup} from './migration-backup.mjs';

export const FINANCE_SOURCE_ALLOWED=Object.freeze({
 '710247':'6c8b30815cea9fff54d0cba2f9323eeecd8d8db24b209b89224e65995f864386',
 '641454':'76acbcb0432d7664b187214c182190e84095d6e85b55fec8212346f613cdd511',
 '705004':'69029ae53256e467c2d73a481019fb21df207059430657042ffc1ec3f9df78eb',
 '1039752':'abb29596a20deadd661670fcf6e25eecf8c839e1426b2611a0ec3d77a811b8fe',
});
const MAPPING_VERSION='ordinary-money-v3';
const SOURCE_TRANSFER=Object.freeze({tenant:'641454',purpose:'Перевод средств',occurredAtLocal:'2022-05-04 07:35:13',rows:[
 {excelRow:14057,cashbox:'Основная касса',amountMinor:450000},
 {excelRow:14058,cashbox:'Расчетный счет',amountMinor:-450000},
]});
const HASH=/^[a-f0-9]{64}$/,ID=/^[1-9][0-9]{0,18}$/,MAX_MINOR=BigInt(Number.MAX_SAFE_INTEGER);
const fail=(condition,code,message,status=409)=>requireThat(condition,`FINANCE_IMPORT_${code}`,message,status);
const object=value=>value&&typeof value==='object'&&!Array.isArray(value);
const keys=(value,allowed)=>object(value)&&Object.keys(value).every(key=>allowed.includes(key));
const optional=value=>value===undefined||value===null||value==='';
const sourceText=value=>optional(value)?undefined:String(value);
const eq=(a,b)=>digest(a??null)===digest(b??null);
const grouped=(rows,key)=>{const result=new Map();for(const row of rows){const list=result.get(row[key])??[];list.push(row);result.set(row[key],list);}return result;};
const nativeRead=(actor,handle,record)=>{requireRecord(actor,record);fail(filterRecords(actor,handle,[record]).length===1,'READ_FORBIDDEN','Исходная запись недоступна',403);return record;};
function validate(r,networkId){
 fail(keys(r,['mode','networkId','branchId','sourceTenant','sourceFileId','sourceFileSha256','rows','accounts','categories','previewHash','confirm','backupReference'])&&r.networkId===networkId,'REQUEST_INVALID','Некорректный запрос',422);
 fail(['preview','apply'].includes(r.mode)&&ID.test(r.branchId??'')&&ID.test(r.sourceFileId??''),'REQUEST_INVALID','Укажите режим, филиал и исходный файл',422);
 fail(typeof r.sourceTenant==='string'&&Object.hasOwn(FINANCE_SOURCE_ALLOWED,r.sourceTenant)&&r.sourceFileSha256===FINANCE_SOURCE_ALLOWED[r.sourceTenant],'SOURCE_INVALID','Исходный финансовый файл не подтверждён',422);
 fail(Array.isArray(r.rows)&&r.rows.length>=1&&r.rows.length<=100&&r.rows.every(row=>keys(row,['sourceKey'])&&HASH.test(row.sourceKey??''))&&new Set(r.rows.map(row=>row.sourceKey)).size===r.rows.length,'ROWS_INVALID','Укажите 1–100 уникальных исходных строк',422);
 for(const [field,id]of [['accounts','cashAccountId'],['categories','categoryId']]){
  const values=r[field];
  fail(Array.isArray(values)&&values.length>=1&&values.length<=100&&values.every(row=>keys(row,['sourceName',id,'expectedRevision'])&&typeof row.sourceName==='string'&&row.sourceName.length>0&&ID.test(row[id]??'')&&Number.isSafeInteger(row.expectedRevision)&&row.expectedRevision>0)&&new Set(values.map(row=>row.sourceName)).size===values.length,'MAPPING_INVALID','Проверьте сопоставления касс и статей',422);
 }
 fail(new Set(r.accounts.map(row=>row.cashAccountId)).size===r.accounts.length,'ACCOUNT_ALIAS','Разные исходные кассы нельзя объединять',422);
 if(r.mode==='apply')fail(r.confirm===true&&HASH.test(r.previewHash??'')&&typeof r.backupReference==='string','APPROVAL_REQUIRED','Нужны предпросмотр, подтверждение и резервная копия',422);
}

async function sourceBytes(tx,actor,r){
 const file=(await tx.query('SELECT * FROM compose_attachment WHERE id=$1 AND rel_namespace=$2 AND deleted_at IS NULL FOR SHARE',[r.sourceFileId,String(tx.registry.namespaceID)])).rows[0];
 fail(file?.kind==='record'&&(actor.superuser||String(file.rel_owner)===actor.id),'ATTACHMENT_FORBIDDEN','Исходный файл недоступен',403);
 let bytes;
 try{
  const root=fs.realpathSync(path.join(ROOT,'.runtime/storage/compose'))+path.sep,actual=fs.realpathSync(file.url),stat=fs.statSync(actual);
  fail(actual.startsWith(root)&&stat.isFile()&&stat.size>0&&stat.size<=32*1024*1024,'ATTACHMENT_FORBIDDEN','Недопустимый исходный файл',403);
  bytes=fs.readFileSync(actual);
 }catch(error){if(error.code?.startsWith('FINANCE_IMPORT_'))throw error;fail(false,'ATTACHMENT_MISSING','Исходный файл недоступен',422);}
 fail(bytes.length<=32*1024*1024&&createHash('sha256').update(bytes).digest('hex')===r.sourceFileSha256,'ATTACHMENT_CHANGED','Контрольная сумма исходного файла изменилась');
 return bytes;
}
function runVerifier(file,r){
 const local=path.join(ROOT,'.runtime/finance-audit-venv/bin/python');
 const python=process.env.EPILANIYA_MIGRATION_PYTHON||(fs.existsSync(local)?local:'python3');
 return new Promise((resolve,reject)=>{
  const child=spawn(python,[path.join(ROOT,'scripts/migration/yclients/verify_finance_source.py'),'--source-xls',file],{cwd:ROOT,stdio:['pipe','pipe','ignore']});
  const chunks=[];let size=0,failed=false;
  const timer=setTimeout(()=>{failed=true;child.kill('SIGKILL');},60000);
  child.stdout.on('data',part=>{size+=part.length;if(size>32*1024*1024){failed=true;child.kill('SIGKILL');}else chunks.push(part);});
  child.stdin.on('error',()=>{failed=true;});
  child.on('error',()=>{clearTimeout(timer);reject(new Error('FINANCE_SOURCE_VERIFIER_FAILED'));});
  child.on('close',code=>{clearTimeout(timer);try{fail(!failed&&code===0,'SOURCE_INVALID','Исходный XLS не прошёл проверку');resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));}catch{reject(new Error('FINANCE_SOURCE_VERIFIER_FAILED'));}});
  child.stdin.end(JSON.stringify({sourceTenant:r.sourceTenant,sourceFileSha256:r.sourceFileSha256,rows:r.rows}));
 });
}

/** Reparse exact attachment bytes; selected private rows never leave the handler. */
export async function verifyFinanceSource(tx,actor,r){
 const bytes=await sourceBytes(tx,actor,r),directory=fs.mkdtempSync(path.join(ROOT,'.runtime/wf38-source-'));
 try{
  const snapshot=path.join(directory,'source.xls');fs.writeFileSync(snapshot,bytes,{flag:'wx',mode:0o600});
  return await runVerifier(snapshot,r);
 }catch{fail(false,'SOURCE_INVALID','Исходный XLS не прошёл проверку');}
 finally{fs.rmSync(directory,{recursive:true,force:true});}
}

function checkedProof(proof,r){
 fail(proof?.ok===true&&proof.sourceTenant===r.sourceTenant&&proof.sourceFileSha256===r.sourceFileSha256&&Array.isArray(proof.ledgerRows)&&proof.ledgerRows.length>0&&proof.ledgerRows.length<=100000&&Array.isArray(proof.verified)&&proof.verified.length===r.rows.length,'SOURCE_INVALID','Исходный XLS не подтверждён');
 const ledger=proof.ledgerRows.map(row=>({...row,sourceKind:'yclients_finance_report',sourceIdKind:'synthetic_file_row',sourceFileSha256:r.sourceFileSha256,sourceBranchYclientsId:null}));
 const reconciliation=reconcileSourceCashRows(ledger);
 fail(reconciliation.ok&&reconciliation.rowCount===proof.rowCount&&reconciliation.signedTotalMinor===proof.signedTotalMinor,'CASH_RECONCILIATION','Остатки исходного файла не сошлись');
 const map=new Map(ledger.map(row=>[row.sourceKey,row]));
 for(const row of ledger)fail(Number.isSafeInteger(row.amountMinor)&&row.amountMinor!==0&&HASH.test(row.contentHash??'')&&typeof row.fields.purpose==='string'&&row.fields.purpose.length>0,'SOURCE_INVALID','Строка финансового файла недопустима');
 for(const account of reconciliation.accounts)for(const amount of [account.openingMinor,account.closingMinor,account.signedTotalMinor])fail(BigInt(amount)>=-MAX_MINOR&&BigInt(amount)<=MAX_MINOR,'SOURCE_LIMIT','Сумма исходного файла слишком велика');
 for(const [i,row]of proof.verified.entries()){
  const source=map.get(row.sourceKey);
  fail(source&&row.sourceKey===r.rows[i].sourceKey&&row.sourceKind==='yclients_finance_report'&&row.sourceIdKind==='synthetic_file_row'&&row.sourceFileSha256===r.sourceFileSha256&&row.sourceBranchYclientsId===null&&row.excelRow===source.excelRow&&row.amountMinor===source.amountMinor&&row.contentHash===source.contentHash&&digest(row.fields)===source.contentHash&&Object.entries(source.fields).every(([key,value])=>eq(row.fields[key],value)),'SOURCE_INVALID','Выбранная строка не совпала с исходным XLS');
 }
 return{ledger,map,reconciliation,verified:proof.verified};
}

async function allRows(tx,handle,where={}){
 const result=await tx.list(handle,{where,limit:100000});
 fail(result.length<100000,'LOOKUP_LIMIT','Объём сопоставления требует отдельной проверки');return result;
}
async function moneyRowsForImport(tx,sourceKeys,accountIds){
 const module=tx.module('money_movements'),table=identifier(module.table),ids=[...new Set(accountIds.map(String))];
 const result=await tx.query(`SELECT m.* FROM ${table} AS m WHERE m.rel_module=$1 AND m.rel_namespace=$2 AND m.deleted_at IS NULL AND m."values"->'network_id'->>0=$3 AND (
  m."values"->'cash_account_id'->>0=ANY($4::text[]) OR m."values"->'destination_account_id'->>0=ANY($4::text[]) OR
  m."values"->'source_key'->>0=ANY($5::text[]) OR m."values"->'source_key'->>0 IN (
   SELECT a."values"->'source_key'->>0 FROM ${table} AS a WHERE a.rel_module=$1 AND a.rel_namespace=$2 AND a.deleted_at IS NULL AND
   a."values"->'network_id'->>0=$3 AND (a."values"->'cash_account_id'->>0=ANY($4::text[]) OR a."values"->'destination_account_id'->>0=ANY($4::text[]))
  )
 ) ORDER BY m.id LIMIT 100000`,[String(module.moduleID),String(tx.registry.namespaceID),String(tx.networkId),ids,sourceKeys]);
 fail(result.rows.length<100000,'LOOKUP_LIMIT','Объём сопоставления требует отдельной проверки');
 return result.rows.map(row=>decode('money_movements',row));
}
function projected(row,r,account,category,clientId,instantAt){
 const f=row.fields,counterparty=sourceText(f.counterparty),note=sourceText(f.comment);
 return{kind:row.amountMinor>0?'receipt':'expense',cash_account_id:account.recordID,cash_branch_id:account.branch_id,
  ...(clientId?{client_id:clientId}:{}),...(counterparty!==undefined?{counterparty_name:counterparty}:{}),
  affects_client_balance:false,category_id:category.recordID,amount_minor:String(Math.abs(row.amountMinor)),
  occurred_at:instantAt(f.occurred_at_local),state:'posted',
  source_key:row.sourceKey,source_file_sha256:r.sourceFileSha256,source_row_number:String(row.excelRow),
  ...(note!==undefined?{note}:{}),
  source_snapshot_json:{workflow:'WF-38',sourceTenant:r.sourceTenant,sourceFileId:r.sourceFileId,source:row,
   cashAccountId:account.recordID,categoryId:category.recordID,...(clientId?{clientId}:{})}};
}
function verifiedSourceTransfer(proof,r){
 const transferRows=proof.ledger.filter(row=>row.fields.purpose==='Перевод средств');
 if(r.sourceTenant!==SOURCE_TRANSFER.tenant){
  fail(transferRows.length===0,'TRANSFER_PAIR_UNSUPPORTED','Исходный перевод не подтверждён');
  return null;
 }
 fail(transferRows.length===SOURCE_TRANSFER.rows.length,'TRANSFER_PAIR_INVALID','Пара исходного перевода неоднозначна');
 const byRow=new Map(transferRows.map(row=>[row.excelRow,row]));
 const pair=SOURCE_TRANSFER.rows.map(expected=>byRow.get(expected.excelRow));
 fail(pair.every((row,index)=>row&&row.sourceKind==='yclients_finance_report'&&row.sourceIdKind==='synthetic_file_row'&&
  row.sourceFileSha256===r.sourceFileSha256&&row.fields.purpose===SOURCE_TRANSFER.purpose&&
  row.fields.occurred_at_local===SOURCE_TRANSFER.occurredAtLocal&&row.fields.cashbox===SOURCE_TRANSFER.rows[index].cashbox&&
  row.amountMinor===SOURCE_TRANSFER.rows[index].amountMinor),'TRANSFER_PAIR_INVALID','Пара исходного перевода не совпала с подтверждёнными строками');
 const selected=new Set(proof.verified.map(row=>row.sourceKey));
 const selectedPair=pair.filter(row=>selected.has(row.sourceKey)).length;
 fail(selectedPair===0||selectedPair===pair.length,'TRANSFER_PAIR_REQUIRED','Выберите обе строки перевода в одной пачке',422);
 return{incoming:pair[0],outgoing:pair[1]};
}
function projectedTransfer(pair,r,sourceAccount,destinationAccount,category,instantAt){
 const{incoming,outgoing}=pair;
 const occurredAt=instantAt(outgoing.fields.occurred_at_local);
 return{kind:'transfer',cash_account_id:sourceAccount.recordID,destination_account_id:destinationAccount.recordID,
  cash_branch_id:sourceAccount.branch_id,affects_client_balance:false,category_id:category.recordID,
  amount_minor:String(Math.abs(outgoing.amountMinor)),occurred_at:occurredAt,state:'posted',
  source_key:outgoing.sourceKey,source_file_sha256:r.sourceFileSha256,source_row_number:String(outgoing.excelRow),
  source_snapshot_json:{workflow:'WF-38',sourceTenant:r.sourceTenant,sourceFileId:r.sourceFileId,
   sourceKeys:[outgoing.sourceKey,incoming.sourceKey],sources:[outgoing,incoming],source:outgoing,
   cashAccountId:sourceAccount.recordID,destinationAccountId:destinationAccount.recordID,categoryId:category.recordID,
   accountSourceNames:{cashAccount:outgoing.fields.cashbox,destinationAccount:incoming.fields.cashbox},categorySourceName:outgoing.fields.purpose}};
}
const matchesFields=(record,fields)=>Object.entries(fields).every(([key,value])=>eq(record[key],value))&&
 ['client_id','counterparty_name','note'].every(key=>eq(record[key],fields[key]));

/** Engine supplies the transaction, operation ID and standard idempotency receipt. */
export async function importSourceMoney(tx,actor,r,options={}){
 if(Object.hasOwn(r,'sourceProfile'))return importRefreshedSourceMoney(tx,actor,r,options);
 const {verifySource=verifyFinanceSource,verifyBackup=verifyMigrationBackup}=options;
 const startedAt=new Date().toISOString();
 validate(r,tx.networkId);
 requireThat(actor.allowedActions?.includes('WF-38'),'ROLE_FORBIDDEN','Нет прав на перенос финансов',403);
 requireBranch(actor,r.branchId);
 for(const handle of ['clients','cash_accounts','finance_categories'])filterRecords(actor,handle,[]);
 const fields=new Map((tx.module('money_movements').fields??[]).map(field=>[field.name,field]));
 fail(['affects_client_balance','counterparty_name','source_key','source_file_sha256','source_row_number','source_snapshot_json'].every(name=>fields.get(name)?.read_only===true&&ID.test(String(fields.get(name)?.fieldID??''))),'NOT_PROVISIONED','Поля переноса финансов ещё не настроены',503);
 const proof=checkedProof(await verifySource(tx,actor,r),r);
 const sourceTransfer=verifiedSourceTransfer(proof,r);
 if(r.mode==='apply')await verifyBackup(r.backupReference);
 await tx.lock(`import:${tx.networkId}:yclients-finance`);
 const accountIds=r.accounts.map(a=>a.cashAccountId).sort();
 for(const id of accountIds)await tx.lock(`cash:${id}`);
 for(const id of accountIds)await tx.get('cash_accounts',id,{lock:'nowait'});
 const handles=['networks','branches','clients','cash_accounts','finance_categories','money_movements','external_ids','import_runs'];
 const tables=[...new Set(handles.map(handle=>tx.module(handle).table))].sort();
 await tx.query(`LOCK TABLE ${tables.map(identifier).join(', ')} IN SHARE ROW EXCLUSIVE MODE NOWAIT`);
 const network=await tx.get('networks',tx.networkId),branch=await tx.get('branches',r.branchId);
 nativeRead(actor,'branches',branch);
 fail(network.active===true&&network.base_currency==='RUB'&&branch.active===true&&branch.code===`YC-${r.sourceTenant}`,'BRANCH_INVALID','Сеть или исходный филиал не подтверждены');
 const instants=new Map();
 const instantAt=value=>{const local=normalizeSourceCashLocalTime(value);if(!instants.has(local))instants.set(local,sourceLocalToInstant(local,branch.timezone));return instants.get(local);};
 const branchMatches=await allRows(tx,'branches',{code:`YC-${r.sourceTenant}`});
 const branchLinks=await tx.list('external_ids',{where:{source_system:'yclients',entity_kind:'branches',external_id:r.sourceTenant},limit:2});
 fail(branchMatches.length===1&&branchMatches[0].recordID===branch.recordID&&branchLinks.length===1&&branchLinks[0].target_module==='branches'&&branchLinks[0].target_record_id===branch.recordID,'BRANCH_INVALID','Сопоставление исходного филиала неоднозначно');
 const accountMap=new Map(),categoryMap=new Map(),categoryById=new Map(),accountPlans=[],categoryState=[],referencedAccounts=[];
 const selectedAccounts=new Set(proof.verified.map(row=>row.fields.cashbox)),selectedCategories=new Set(proof.verified.map(row=>row.fields.purpose));
 fail(r.accounts.length===selectedAccounts.size&&r.accounts.every(x=>selectedAccounts.has(x.sourceName))&&r.categories.length===selectedCategories.size&&r.categories.every(x=>selectedCategories.has(x.sourceName)),'MAPPING_INVALID','Сопоставьте ровно кассы и статьи выбранных строк',422);
 const allMoney=await moneyRowsForImport(tx,proof.verified.map(row=>row.sourceKey),r.accounts.map(account=>account.cashAccountId)),moneyByKey=grouped(allMoney,'source_key');
 const moneyModule=tx.module('money_movements');
 const deleted=(await tx.query(`SELECT id FROM ${identifier(moneyModule.table)} WHERE rel_module=$1 AND rel_namespace=$2 AND deleted_at IS NOT NULL AND "values"->'network_id'->>0=$3 AND ("values"->'cash_account_id'->>0=ANY($4::text[]) OR "values"->'destination_account_id'->>0=ANY($4::text[])) LIMIT 1`,[String(moneyModule.moduleID),String(tx.registry.namespaceID),tx.networkId,r.accounts.map(a=>a.cashAccountId)])).rows;
 fail(deleted.length===0,'EXISTING_FACT_CONFLICT','Касса содержит удалённые финансовые факты');
 for(const mapping of r.accounts){
  const account=nativeRead(actor,'cash_accounts',await tx.get('cash_accounts',mapping.cashAccountId));
  fail(account.revision===mapping.expectedRevision,'REVISION_CONFLICT','Касса изменилась');
  fail(account.branch_id===branch.recordID&&account.currency==='RUB','ACCOUNT_INVALID','Касса должна принадлежать филиалу и иметь валюту RUB');
  const source=proof.reconciliation.accounts.find(a=>a.cashbox===mapping.sourceName);
  const openingAt=instantAt(source.startsAtLocal);
  const existing=allMoney.filter(m=>m.cash_account_id===account.recordID||m.destination_account_id===account.recordID);
  const unset=optional(account.opening_balance_minor)&&optional(account.opening_balance_at);
  fail(unset?existing.length===0:String(account.opening_balance_minor)===source.openingMinor&&account.opening_balance_at===openingAt,'OPENING_CONFLICT','Начальный остаток кассы требует отдельной сверки');
  const fileRows=proof.ledger.filter(row=>row.fields.cashbox===mapping.sourceName),expectedKeys=new Set(fileRows.map(row=>row.sourceKey));
  const importedKeys=new Set(existing.flatMap(row=>row.source_snapshot_json?.sourceKeys??[row.source_key]));
  const selectedKeys=new Set(proof.verified.filter(row=>row.fields.cashbox===mapping.sourceName).map(row=>row.sourceKey));
  const complete=[...expectedKeys].every(key=>importedKeys.has(key)||selectedKeys.has(key));
  fail(account.active===true||unset&&existing.length===0||!unset&&account.active===false,'ACCOUNT_INACTIVE','Касса отключена');
  accountMap.set(mapping.sourceName,account);accountPlans.push({sourceName:mapping.sourceName,account,source,openingAt,initialize:unset,activate:!account.active&&complete,existing});
 }
 for(const mapping of r.categories){
  const category=nativeRead(actor,'finance_categories',await tx.get('finance_categories',mapping.categoryId));
  fail(category.revision===mapping.expectedRevision&&category.active===true,'CATEGORY_CHANGED','Статья изменилась или отключена');
  const isTransfer=mapping.sourceName==='Перевод средств'&&sourceTransfer!==null;
  fail(proof.verified.filter(row=>row.fields.purpose===mapping.sourceName).every(row=>category.kind===(isTransfer?'transfer':row.amountMinor>0?'income':'expense')),'CATEGORY_KIND','Вид статьи не соответствует знаку исходной суммы');
  categoryMap.set(mapping.sourceName,category);categoryById.set(category.recordID,category);categoryState.push({sourceName:mapping.sourceName,category});
 }
 const moneyLinks=await allRows(tx,'external_ids',{source_system:'yclients',source_tenant:r.sourceTenant,entity_kind:'money_movements'});
 const linksByKey=grouped(moneyLinks,'external_id'),operationCache=new Map(),runCache=new Map();
 const checkedExisting=new Set();
 for(const plan of accountPlans)for(const existing of plan.existing){
  if(checkedExisting.has(existing.recordID))continue;
  checkedExisting.add(existing.recordID);
  const snapshot=existing.source_snapshot_json;
  fail(existing.source_file_sha256===r.sourceFileSha256&&snapshot?.workflow==='WF-38'&&snapshot.sourceTenant===r.sourceTenant,'EXISTING_FACT_CONFLICT','Касса содержит факты вне этого переноса');
  const isTransfer=existing.kind==='transfer';
  let relatedKeys,runId;
  if(isTransfer){
   fail(sourceTransfer&&Array.isArray(snapshot.sources)&&snapshot.sources.length===2&&snapshot.sourceKeys?.length===2,'EXISTING_FACT_CONFLICT','Состав перенесённого перевода изменился');
   const [outgoing,incoming]=snapshot.sources,[expectedOutgoing,expectedIncoming]=[sourceTransfer.outgoing,sourceTransfer.incoming];
   const validSource=(original,source)=>original?.sourceKey===source.sourceKey&&original.sourceKind==='yclients_finance_report'&&
    original.sourceIdKind==='synthetic_file_row'&&original.sourceFileSha256===r.sourceFileSha256&&original.sourceBranchYclientsId===null&&
    original.contentHash===source.contentHash&&digest(original.fields)===source.contentHash&&original.excelRow===source.excelRow&&
    original.amountMinor===source.amountMinor&&original.fields.cashbox===source.fields.cashbox&&original.fields.purpose===SOURCE_TRANSFER.purpose&&
    original.fields.occurred_at_local===SOURCE_TRANSFER.occurredAtLocal;
   fail(validSource(outgoing,expectedOutgoing)&&validSource(incoming,expectedIncoming)&&eq(snapshot.source,outgoing)&&
    digest(snapshot.sourceKeys)===digest([outgoing.sourceKey,incoming.sourceKey])&&existing.source_key===outgoing.sourceKey&&
    snapshot.accountSourceNames?.cashAccount===SOURCE_TRANSFER.rows[1].cashbox&&
    snapshot.accountSourceNames?.destinationAccount===SOURCE_TRANSFER.rows[0].cashbox&&snapshot.categorySourceName===SOURCE_TRANSFER.purpose&&
    existing.source_row_number===String(outgoing.excelRow)&&existing.cash_account_id===snapshot.cashAccountId&&
    existing.destination_account_id===snapshot.destinationAccountId,'EXISTING_FACT_CONFLICT','Исходные строки перевода не совпали');
   const sourceAccount=nativeRead(actor,'cash_accounts',await tx.get('cash_accounts',snapshot.cashAccountId));
   const destinationAccount=nativeRead(actor,'cash_accounts',await tx.get('cash_accounts',snapshot.destinationAccountId));
   fail(sourceAccount.branch_id===branch.recordID&&destinationAccount.branch_id===branch.recordID&&
    sourceAccount.recordID!==destinationAccount.recordID&&sourceAccount.currency==='RUB'&&destinationAccount.currency==='RUB',
    'EXISTING_FACT_CONFLICT','Счета проведённого перевода изменились');
   referencedAccounts.push(sourceAccount,destinationAccount);
   if(!categoryById.has(snapshot.categoryId))categoryById.set(snapshot.categoryId,nativeRead(actor,'finance_categories',await tx.get('finance_categories',snapshot.categoryId)));
   const category=categoryById.get(snapshot.categoryId);
   fail(category.kind==='transfer'&&snapshot.categoryId===category.recordID&&snapshot.categorySourceName===SOURCE_TRANSFER.purpose,
    'EXISTING_FACT_CONFLICT','Статья проведённого перевода изменилась');
   const expected=projectedTransfer({outgoing,incoming},{...r,sourceFileId:snapshot.sourceFileId},sourceAccount,destinationAccount,category,instantAt);
   fail(matchesFields(existing,expected)&&['client_id','sale_id','visit_id','expense_id','reverses_id','provider_connection_id','provider_payment_id','payment_intent_id'].every(key=>optional(existing[key])),
    'EXISTING_FACT_CONFLICT','Проведённая строка перевода изменилась');
   relatedKeys=[outgoing.sourceKey,incoming.sourceKey];
   fail((moneyByKey.get(outgoing.sourceKey)??[]).length===1&&(moneyByKey.get(outgoing.sourceKey)??[])[0].recordID===existing.recordID&&
    (moneyByKey.get(incoming.sourceKey)??[]).length===0,'DUPLICATE_SOURCE','Перевод связан с лишним движением');
  }else{
   const source=proof.map.get(existing.source_key),original=snapshot?.source;
   fail(source&&original?.sourceKey===source.sourceKey&&original.sourceKind==='yclients_finance_report'&&original.sourceIdKind==='synthetic_file_row'&&
    original.sourceFileSha256===r.sourceFileSha256&&original.sourceBranchYclientsId===null&&original.contentHash===source.contentHash&&
    digest(original.fields)===source.contentHash&&source.fields.cashbox===plan.sourceName&&original.excelRow===source.excelRow&&original.amountMinor===source.amountMinor,
    'EXISTING_FACT_CONFLICT','Исходная строка кассы не совпала');
   if(!categoryById.has(snapshot.categoryId))categoryById.set(snapshot.categoryId,nativeRead(actor,'finance_categories',await tx.get('finance_categories',snapshot.categoryId)));
   const category=categoryById.get(snapshot.categoryId);
   fail(category.kind===(source.amountMinor>0?'income':'expense'),'EXISTING_FACT_CONFLICT','Статья проведённого источника не соответствует сумме');
   const expected=projected(original,{...r,sourceFileId:snapshot.sourceFileId},plan.account,category,snapshot.clientId,instantAt);
   fail(matchesFields(existing,expected)&&['sale_id','visit_id','expense_id','destination_account_id','reverses_id','provider_connection_id','provider_payment_id','payment_intent_id'].every(key=>optional(existing[key])),
    'EXISTING_FACT_CONFLICT','Проведённая строка источника изменилась');
   relatedKeys=[existing.source_key];
   fail((moneyByKey.get(existing.source_key)??[]).length===1,'DUPLICATE_SOURCE','Сопоставление проведённой строки неоднозначно');
  }
  if(!operationCache.has(existing.operation_id))operationCache.set(existing.operation_id,await tx.get('business_operations',existing.operation_id));
  const op=operationCache.get(existing.operation_id);
  fail(op.command_code==='WF-38'&&op.state==='succeeded','EXISTING_FACT_CONFLICT','Факт не подтверждён успешной операцией переноса');
  const matches=relatedKeys.map(key=>linksByKey.get(key)??[]);
  fail(matches.every(group=>group.length===1&&group[0].target_module==='money_movements'&&group[0].target_record_id===existing.recordID)&&
   matches.every(group=>group[0].import_run_id===matches[0][0].import_run_id),'DUPLICATE_SOURCE','Сопоставление проведённой строки неоднозначно');
  runId=matches[0][0].import_run_id;
  fail(ID.test(runId??''),'EXISTING_FACT_CONFLICT','Строка не связана с подтверждённым пакетом переноса');
  if(!runCache.has(runId))runCache.set(runId,await tx.get('import_runs',runId));
  const run=runCache.get(runId);
  fail(run.state==='succeeded'&&run.mode==='apply'&&run.source_system==='yclients'&&run.mapping_version===MAPPING_VERSION&&
   Array.isArray(run.source_files)&&run.source_files.includes(snapshot.sourceFileId)&&run.source_checksums_json?.[snapshot.sourceFileId]===r.sourceFileSha256,
   'EXISTING_FACT_CONFLICT','Исходный файл не подтверждён пакетом переноса');
 }
 const plans=[];
 const transferKeys=sourceTransfer?new Set([sourceTransfer.outgoing.sourceKey,sourceTransfer.incoming.sourceKey]):new Set();
 for(const source of proof.verified){
  if(transferKeys.has(source.sourceKey))continue;
  const fields=projected(source,r,accountMap.get(source.fields.cashbox),categoryMap.get(source.fields.purpose),undefined,instantAt);
  const matches=moneyByKey.get(source.sourceKey)??[],mapped=linksByKey.get(source.sourceKey)??[];
  fail(matches.length<=1&&mapped.length<=1&&matches.length===mapped.length&&(!matches.length||mapped[0].target_module==='money_movements'&&mapped[0].target_record_id===matches[0].recordID),'DUPLICATE_SOURCE','Строка уже сопоставлена неоднозначно');
  if(matches.length){const{source_snapshot_json,...ordinary}=fields;fail(matchesFields(matches[0],ordinary)&&matches[0].source_snapshot_json?.workflow==='WF-38','EXISTING_FACT_CONFLICT','Существующая строка не соответствует текущему сопоставлению');}
  plans.push({sourceKeys:[source.sourceKey],fields,existing:matches[0]??null});
 }
 if(sourceTransfer&&transferKeys.size===2&&[...transferKeys].every(key=>proof.verified.some(row=>row.sourceKey===key))){
  const outgoing=proof.verified.find(row=>row.sourceKey===sourceTransfer.outgoing.sourceKey),incoming=proof.verified.find(row=>row.sourceKey===sourceTransfer.incoming.sourceKey);
  const sourceAccount=accountMap.get(outgoing.fields.cashbox),destinationAccount=accountMap.get(incoming.fields.cashbox),category=categoryMap.get(outgoing.fields.purpose);
  const fields=projectedTransfer({outgoing,incoming},r,sourceAccount,destinationAccount,category,instantAt);
  const linkGroups=[outgoing.sourceKey,incoming.sourceKey].map(key=>linksByKey.get(key)??[]);
  fail(linkGroups.every(group=>group.length<=1),'DUPLICATE_SOURCE','Строка перевода уже сопоставлена неоднозначно');
  let existing=null;
  if(linkGroups.some(group=>group.length)){
   fail(linkGroups.every(group=>group.length===1&&group[0].target_module==='money_movements')&&
    linkGroups[0][0].target_record_id===linkGroups[1][0].target_record_id,'DUPLICATE_SOURCE','Строки перевода должны вести к одному движению');
   const movementId=linkGroups[0][0].target_record_id;
   const target=allMoney.filter(row=>row.recordID===movementId);
   fail(target.length===1&&(moneyByKey.get(outgoing.sourceKey)??[]).length===1&&
    (moneyByKey.get(outgoing.sourceKey)??[])[0].recordID===movementId&&(moneyByKey.get(incoming.sourceKey)??[]).length===0,
    'DUPLICATE_SOURCE','Сопоставление перевода не совпало с движением');
   existing=target[0];
   fail(matchesFields(existing,fields),'EXISTING_FACT_CONFLICT','Существующий перевод не совпадает с подтверждённой парой');
  }else fail((moneyByKey.get(outgoing.sourceKey)??[]).length===0&&(moneyByKey.get(incoming.sourceKey)??[]).length===0,
   'DUPLICATE_SOURCE','Для строки перевода уже существует движение без полной пары внешних ссылок');
  plans.push({sourceKeys:[outgoing.sourceKey,incoming.sourceKey],fields,existing});
 }
 const hash=digest({version:3,network,branch,branchLinks,sourceFileId:r.sourceFileId,sourceTenant:r.sourceTenant,sourceFileSha256:r.sourceFileSha256,ledger:proof.ledger,accountPlans,referencedAccounts:[...new Map(referencedAccounts.map(account=>[account.recordID,account])).values()],categoryState,referencedCategories:[...categoryById.values()],priorOperations:[...operationCache.values()].map(op=>({recordID:op.recordID,revision:op.revision,command_code:op.command_code,state:op.state})),priorRuns:[...runCache.values()],moneyLinks,plans});
 const pending=plans.filter(plan=>!plan.existing),selectedCount=proof.verified.length,pendingSourceCount=pending.reduce((count,plan)=>count+plan.sourceKeys.length,0),total=proof.verified.reduce((sum,row)=>sum+BigInt(row.amountMinor),0n);
 const result={mode:r.mode,previewHash:hash,sourceFileSha256:r.sourceFileSha256,selectedCount,newCount:pending.length,existingCount:selectedCount-pendingSourceCount,matchedClientCount:0,signedTotalMinor:total.toString(),newSignedTotalMinor:pending.reduce((sum,plan)=>sum+(plan.fields.kind==='receipt'?1n:plan.fields.kind==='expense'?-1n:0n)*BigInt(plan.fields.amount_minor),0n).toString(),sourceTotals:proof.reconciliation,accounts:accountPlans.map(plan=>({cashAccountId:plan.account.recordID,sourceName:plan.sourceName,openingMinor:plan.source.openingMinor,openingAt:plan.openingAt,initialize:plan.initialize,activate:plan.activate})),records:plans.flatMap(plan=>plan.sourceKeys.map(sourceKey=>({sourceKey,recordID:plan.existing?.recordID??null})))};
 if(r.mode==='preview')return result;
 fail(r.previewHash===hash,'PREVIEW_STALE','Исходник или сопоставления изменились; повторите предпросмотр');
 const run=await tx.create('import_runs',{source_system:'yclients',source_files:[r.sourceFileId],source_checksums_json:{[r.sourceFileId]:r.sourceFileSha256},mapping_version:MAPPING_VERSION,mode:'apply',state:'succeeded',counts_json:{requested:result.selectedCount,movements:result.newCount,alreadyImported:result.existingCount,matchedClients:result.matchedClientCount,signedTotalMinor:result.signedTotalMinor,newSignedTotalMinor:result.newSignedTotalMinor},issues_json:[],backup_reference:r.backupReference,approved_by:actor.id,started_at:startedAt,finished_at:new Date().toISOString()},{audit:true});
 result.runId=run.recordID;
 for(const plan of accountPlans)if(plan.initialize||plan.activate)await tx.update('cash_accounts',plan.account.recordID,{...(plan.initialize?{opening_balance_minor:plan.source.openingMinor,opening_balance_at:plan.openingAt}:{}),...(plan.activate?{active:true}:{})},{expectedRevision:plan.account.revision,audit:true});
 for(const plan of pending){
  const movement=await tx.create('money_movements',{...plan.fields,posted_at:new Date().toISOString(),operation_id:tx.operationId},{audit:true});
  for(const sourceKey of plan.sourceKeys)await tx.create('external_ids',{source_system:'yclients',source_tenant:r.sourceTenant,entity_kind:'money_movements',external_id:sourceKey,target_module:'money_movements',target_record_id:movement.recordID,import_run_id:run.recordID},{audit:true});
  for(const sourceKey of plan.sourceKeys)result.records.find(record=>record.sourceKey===sourceKey).recordID=movement.recordID;
 }
 return result;
}
