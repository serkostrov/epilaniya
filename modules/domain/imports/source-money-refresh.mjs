import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {ROOT} from '../config.mjs';
import {requireThat} from '../errors.mjs';
import {filterRecords,requireBranch,requireRecord,readPolicy} from '../access/auth.mjs';
import {digest,identifier,decode} from '../store.mjs';
import {sourceLocalToInstant} from './source-visit-plan.mjs';
import {reconcileSourceCashRows} from './source-cash-reconciliation.mjs';
import {verifyMigrationBackup} from './migration-backup.mjs';
import {MONEY_REFRESH_PROFILE,MONEY_REFRESH_BATCH} from './source-money-refresh-profile.mjs';

const HASH=/^[a-f0-9]{64}$/,ID=/^[1-9][0-9]{0,18}$/;
const READ_HANDLES=Object.freeze(['networks','branches','cash_accounts','finance_categories','money_movements','external_ids','import_runs','business_operations']);
const fail=(ok,code,message='Пакет финансового обновления требует проверки',status=409)=>requireThat(ok,`FINANCE_REFRESH_${code}`,message,status);
const optional=x=>x==null||x==='';
const eq=(a,b)=>digest(a??null)===digest(b??null);
const object=x=>x&&typeof x==='object'&&!Array.isArray(x);
const exact=(x,allowed)=>object(x)&&Object.keys(x).every(k=>allowed.includes(k));
const signed=m=>BigInt(m.amount_minor)*(m.kind==='receipt'?1n:-1n);
export const moneyRefreshOperationKey=r=>'wf38-refresh:'+digest({profile:MONEY_REFRESH_PROFILE,batchId:r.batchId,networkId:r.networkId,sourceTenant:r.sourceTenant,baselineSha:r.baselineFileSha256,freshSha:r.sourceFileSha256,manifestSha:r.manifestSha256,sourceKeys:r.rows.map(x=>x.sourceKey).sort(),previewHash:r.previewHash??null,backupReference:r.backupReference??null});
const visible=(tx,actor,handle,row)=>{fail(object(row),'RECORD_MISSING');requireRecord(actor,row);fail(row.network_id===tx.networkId&&filterRecords(actor,handle,[row]).length===1,'READ_FORBIDDEN','Исходная запись недоступна',403);return row;};

function validate(tx,r,pins){
 fail(exact(r,['networkId','mode','sourceProfile','batchId','branchId','sourceTenant','sourceFileId','sourceFileSha256','baselineFileId','baselineFileSha256','manifestFileId','manifestSha256','rows','accounts','categories','previewHash','confirm','backupReference']),'REQUEST_INVALID',undefined,422);
 const source=pins.sources[r.sourceTenant];
 fail(r.networkId===tx.networkId&&r.networkId===pins.networkId&&r.sourceProfile===MONEY_REFRESH_PROFILE&&r.batchId===pins.id&&source&&r.sourceFileSha256===source.freshSha&&r.baselineFileSha256===source.baselineSha&&r.manifestSha256===pins.manifestSha256,'PACKAGE_INVALID',undefined,422);
 fail(['preview','apply'].includes(r.mode)&&['branchId','sourceFileId','baselineFileId','manifestFileId'].every(k=>ID.test(r[k]??'')),'REQUEST_INVALID',undefined,422);
 fail(new Set([r.sourceFileId,r.baselineFileId,r.manifestFileId]).size===3,'FILES_INVALID',undefined,422);
 fail(Array.isArray(r.rows)&&r.rows.length>0&&r.rows.length<=100&&r.rows.every(x=>exact(x,['sourceKey'])&&HASH.test(x.sourceKey??''))&&new Set(r.rows.map(x=>x.sourceKey)).size===r.rows.length,'ROWS_INVALID',undefined,422);
 for(const[field,id]of [['accounts','cashAccountId'],['categories','categoryId']])fail(Array.isArray(r[field])&&r[field].length>0&&r[field].length<=100&&r[field].every(x=>exact(x,['sourceName',id,'expectedRevision'])&&typeof x.sourceName==='string'&&x.sourceName.length>0&&ID.test(x[id]??'')&&Number.isSafeInteger(x.expectedRevision)&&x.expectedRevision>0)&&new Set(r[field].map(x=>x.sourceName)).size===r[field].length,'MAPPING_INVALID',undefined,422);
 fail(new Set(r.accounts.map(x=>x.cashAccountId)).size===r.accounts.length,'MAPPING_INVALID',undefined,422);
 if(r.mode==='apply')fail(r.confirm===true&&HASH.test(r.previewHash??'')&&typeof r.backupReference==='string'&&!optional(r.backupReference),'APPROVAL_REQUIRED',undefined,422);
 return source;
}

async function attachment(tx,actor,id,sha,limit){
 const row=(await tx.query('SELECT * FROM compose_attachment WHERE id=$1 AND rel_namespace=$2 AND deleted_at IS NULL FOR SHARE',[id,String(tx.registry.namespaceID)])).rows[0];
 fail(row?.kind==='record'&&(actor.superuser||String(row.rel_owner)===actor.id),'ATTACHMENT_FORBIDDEN',undefined,403);
 let bytes;
 try{const base=fs.realpathSync(path.join(ROOT,'.runtime/storage/compose'))+path.sep,file=fs.realpathSync(row.url),stat=fs.statSync(file);fail(file.startsWith(base)&&stat.isFile()&&stat.size>0&&stat.size<=limit,'ATTACHMENT_INVALID');bytes=fs.readFileSync(file);}catch{fail(false,'ATTACHMENT_INVALID');}
 fail(createHash('sha256').update(bytes).digest('hex')===sha,'ATTACHMENT_CHANGED');return bytes;
}

export async function verifyMoneyRefreshSource(tx,actor,r,pins=MONEY_REFRESH_BATCH){
 const files=[];
 for(const[id,sha,name,limit]of [[r.baselineFileId,r.baselineFileSha256,'baseline.xls',32*1024*1024],[r.sourceFileId,r.sourceFileSha256,'fresh.xls',32*1024*1024],[r.manifestFileId,r.manifestSha256,'manifest.json',128*1024]])files.push([name,await attachment(tx,actor,id,sha,limit)]);
 const directory=fs.mkdtempSync(path.join(ROOT,'.runtime/wf38-refresh-'));
 try{
  for(const[name,bytes]of files)fs.writeFileSync(path.join(directory,name),bytes,{flag:'wx',mode:0o600});
  const python=process.env.EPILANIYA_MIGRATION_PYTHON||path.join(ROOT,'.runtime/finance-audit-venv/bin/python');
  return await new Promise((resolve,reject)=>{
   const child=spawn(python,[path.join(ROOT,'scripts/migration/yclients/verify_finance_refresh_source.py'),'--baseline-xls',path.join(directory,'baseline.xls'),'--fresh-xls',path.join(directory,'fresh.xls'),'--manifest',path.join(directory,'manifest.json')],{cwd:ROOT,stdio:['pipe','pipe','ignore']});
   const chunks=[];let bytes=0,invalid=false;
   const timer=setTimeout(()=>{invalid=true;child.kill('SIGKILL');},60000);
   child.stdout.on('data',part=>{bytes+=part.length;if(bytes>32*1024*1024){invalid=true;child.kill('SIGKILL');}else chunks.push(part);});
   child.stdin.on('error',()=>{invalid=true;});child.on('error',()=>{clearTimeout(timer);reject(new Error('FINANCE_REFRESH_VERIFIER_FAILED'));});
   child.on('close',code=>{clearTimeout(timer);try{fail(!invalid&&code===0,'SOURCE_INVALID');resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));}catch{reject(new Error('FINANCE_REFRESH_VERIFIER_FAILED'));}});
   child.stdin.end(JSON.stringify({profile:MONEY_REFRESH_PROFILE,pins,sourceTenant:r.sourceTenant,rows:r.rows}));
  });
 }catch{fail(false,'SOURCE_INVALID');}finally{fs.rmSync(directory,{recursive:true,force:true});}
}

function proofValid(proof,r,pins,source){
 fail(proof?.ok===true&&proof.sourceTenant===r.sourceTenant&&proof.manifestSha256===pins.manifestSha256&&proof.candidateDigest===pins.candidateDigest&&proof.parentPlanDigest===pins.parentPlanDigest,'SOURCE_INVALID');
 fail(Array.isArray(proof.baselineRows)&&proof.baselineRows.length===source.baselineRows&&Array.isArray(proof.freshLedger)&&proof.freshLedger.length===source.freshRows&&Array.isArray(proof.candidateKeys)&&proof.candidateKeys.length===source.candidateCount&&new Set(proof.candidateKeys).size===source.candidateCount&&proof.candidateSignedMinor===source.candidateSignedMinor,'SOURCE_INVALID');
 const oldCash=reconcileSourceCashRows(proof.baselineLedger),freshCash=reconcileSourceCashRows(proof.freshLedger);
 fail(oldCash.ok&&freshCash.ok&&oldCash.signedTotalMinor===source.baselineTotalMinor,'CASH_SOURCE_INVALID');
 fail(Array.isArray(proof.verified)&&proof.verified.length===r.rows.length,'SOURCE_INVALID');
 const ledger=new Map(proof.freshLedger.map(x=>[x.sourceKey,x]));
 for(const[i,row]of proof.verified.entries()){
  const item=ledger.get(row.sourceKey);
  fail(row.sourceKey===r.rows[i].sourceKey&&proof.candidateKeys.includes(row.sourceKey)&&row.sourceKind==='yclients_finance_report'&&row.sourceIdKind==='synthetic_file_row'&&row.sourceBranchYclientsId===null&&row.sourceFileSha256===source.freshSha&&row.sourceKey===digest(['yclients-xls-v1','finance',null,source.freshSha,row.excelRow])&&Number.isSafeInteger(row.amountMinor)&&row.amountMinor!==0&&row.contentHash===digest(row.fields)&&item&&item.amountMinor===row.amountMinor&&item.contentHash===row.contentHash&&row.fields.occurred_at_local>source.baselineLastLocal&&row.fields.purpose!=='Перевод средств','ROW_NOT_APPROVED');
 }
 for(const row of proof.baselineRows)fail(row.sourceFileSha256===source.baselineSha&&row.contentHash===digest(row.fields)&&row.sourceKey===digest(['yclients-xls-v1','finance',null,source.baselineSha,row.excelRow]),'BASELINE_INVALID');
 return{oldCash,freshCash};
}

/** Revalidate access to a stored receipt without redoing any financial effect. */
export async function authorizeMoneyRefreshReplay(tx,actor,r,response){
 fail(r.networkId===tx.networkId&&r.sourceProfile===MONEY_REFRESH_PROFILE&&ID.test(r.branchId??''),'REQUEST_INVALID',undefined,422);requireBranch(actor,r.branchId);
 for(const handle of READ_HANDLES)readPolicy(actor,handle);
 requireRecord(actor,await tx.get('networks',tx.networkId));
 visible(tx,actor,'branches',await tx.get('branches',r.branchId));
 for(const mapping of r.accounts)visible(tx,actor,'cash_accounts',await tx.get('cash_accounts',mapping.cashAccountId));
 for(const mapping of r.categories)visible(tx,actor,'finance_categories',await tx.get('finance_categories',mapping.categoryId));
 const result=response?.result;
 for(const record of result?.records??[])if(record.recordID)visible(tx,actor,'money_movements',await tx.get('money_movements',record.recordID));
 if(result?.runId)visible(tx,actor,'import_runs',await tx.get('import_runs',result.runId));
}

/** Only the existing native WF-38 entry point calls this transactional handler. */
export async function importRefreshedSourceMoney(tx,actor,r,{verifyRefreshSource=verifyMoneyRefreshSource,verifyBackup=verifyMigrationBackup,refreshPolicy=MONEY_REFRESH_BATCH,key}={}){
 const pins=refreshPolicy,source=validate(tx,r,pins),startedAt=new Date().toISOString();
 requireThat(actor.allowedActions?.includes('WF-38'),'ROLE_FORBIDDEN','Нет прав на перенос финансов',403);requireBranch(actor,r.branchId);
 for(const handle of READ_HANDLES)readPolicy(actor,handle);
 if(r.mode==='apply')fail(key===moneyRefreshOperationKey(r),'OPERATION_KEY_INVALID',undefined,422);
 const isolation=(await tx.query('SHOW transaction_isolation')).rows[0]?.transaction_isolation;
 fail(isolation==='repeatable read','ISOLATION_REQUIRED','Финансовое обновление требует изолированной транзакции',503);
 const proof=await verifyRefreshSource(tx,actor,r,pins),cash=proofValid(proof,r,pins,source);
 if(r.mode==='apply')await verifyBackup(r.backupReference);
 await tx.lock(`import:${tx.networkId}:yclients-finance`);
 const accountIds=r.accounts.map(x=>x.cashAccountId).sort();for(const id of accountIds)await tx.lock(`cash:${id}`);
 for(const id of accountIds)await tx.get('cash_accounts',id,{lock:'nowait'});
 const handles=READ_HANDLES;
 await tx.query(`LOCK TABLE ${[...new Set(handles.map(h=>tx.module(h).table))].sort().map(identifier).join(', ')} IN SHARE ROW EXCLUSIVE MODE NOWAIT`);
 const list=async(handle,where={})=>{const rows=await tx.list(handle,{where,limit:100000});fail(rows.length<100000,'LOOKUP_LIMIT');return rows;};
 const network=await tx.get('networks',tx.networkId),branch=visible(tx,actor,'branches',await tx.get('branches',r.branchId));
 fail(network.active===true&&network.base_currency==='RUB'&&branch.active===true&&branch.code===`YC-${r.sourceTenant}`&&branch.timezone,'BRANCH_INVALID');
 const branchAliases=await list('external_ids',{source_system:'yclients',entity_kind:'branches',external_id:r.sourceTenant});
 fail(branchAliases.length===1&&branchAliases[0].target_module==='branches'&&branchAliases[0].target_record_id===branch.recordID,'BRANCH_INVALID');
 const instant=local=>sourceLocalToInstant(local,branch.timezone);
 const links=await list('external_ids',{source_system:'yclients',source_tenant:r.sourceTenant,entity_kind:'money_movements'}),linksByKey=new Map();
 for(const link of links){const a=linksByKey.get(link.external_id)??[];a.push(link);linksByKey.set(link.external_id,a);}
 const movements=await list('money_movements'),moneyById=new Map(movements.map(x=>[x.recordID,x]));
 const runCache=new Map(),opCache=new Map(),baselineTargets=new Map(),sourceAccounts=new Map(),sourceCategories=new Map();
 for(const row of proof.baselineRows){
  const aliases=linksByKey.get(row.sourceKey)??[];fail(aliases.length===1&&aliases[0].target_module==='money_movements','BASELINE_ALIAS_CONFLICT');
  const alias=aliases[0],money=visible(tx,actor,'money_movements',moneyById.get(alias.target_record_id));
  const snapshot=money.source_snapshot_json,originals=snapshot?.sources??[snapshot?.source];fail(Array.isArray(originals),'BASELINE_FACT_CHANGED');const original=originals.find(x=>x?.sourceKey===row.sourceKey);
  fail(snapshot?.workflow==='WF-38'&&!snapshot.sourceProfile&&snapshot.sourceTenant===r.sourceTenant&&money.source_file_sha256===source.baselineSha&&original?.contentHash===row.contentHash&&digest(original.fields)===row.contentHash&&money.state==='posted'&&money.affects_client_balance===false&&money.cash_branch_id===branch.recordID&&money.occurred_at===instant(row.fields.occurred_at_local)&&BigInt(money.amount_minor)===BigInt(Math.abs(row.amountMinor)),'BASELINE_FACT_CHANGED');
  const kind=row.fields.purpose==='Перевод средств'?'transfer':row.amountMinor>0?'receipt':'expense';fail(money.kind===kind&&['sale_id','visit_id','expense_id','provider_payment_id','payment_intent_id','reverses_id'].every(k=>optional(money[k])),'BASELINE_FACT_CHANGED');
  if(!runCache.has(alias.import_run_id))runCache.set(alias.import_run_id,visible(tx,actor,'import_runs',await tx.get('import_runs',alias.import_run_id)));
  const run=runCache.get(alias.import_run_id);fail(run.state==='succeeded'&&run.mapping_version==='ordinary-money-v3'&&run.source_checksums_json?.[snapshot.sourceFileId]===source.baselineSha&&run.source_files?.includes(snapshot.sourceFileId)&&snapshot.sourceFileId===r.baselineFileId,'BASELINE_RUN_CHANGED');
  if(!opCache.has(money.operation_id))opCache.set(money.operation_id,await tx.get('business_operations',money.operation_id));
  const op=opCache.get(money.operation_id);fail(op.command_code==='WF-38'&&op.state==='succeeded','BASELINE_OPERATION_CHANGED');
  baselineTargets.set(money.recordID,money);
  const account=kind==='transfer'&&row.amountMinor>0?money.destination_account_id:money.cash_account_id;
  const previous=sourceAccounts.get(row.fields.cashbox);fail(!previous||previous===account,'BASELINE_ACCOUNT_AMBIGUOUS');sourceAccounts.set(row.fields.cashbox,account);
  const previousCategory=sourceCategories.get(row.fields.purpose);fail(!previousCategory||previousCategory===money.category_id,'BASELINE_CATEGORY_AMBIGUOUS');sourceCategories.set(row.fields.purpose,money.category_id);
 }
 const fields=new Map((tx.module('money_movements').fields??[]).map(x=>[x.name,x]));
 fail(['affects_client_balance','source_key','source_file_sha256','source_row_number','source_snapshot_json'].every(k=>fields.get(k)?.read_only===true&&ID.test(String(fields.get(k)?.fieldID??''))),'NOT_PROVISIONED',undefined,503);
 const accounts=new Map(),categories=new Map();
 for(const[field,target]of [['accounts',accounts],['categories',categories]]){
  const sourceField=field==='accounts'?'cashbox':'purpose',selected=new Set(proof.verified.map(x=>x.fields[sourceField]));
  fail(r[field].length===selected.size&&r[field].every(x=>selected.has(x.sourceName)),'MAPPING_INVALID');
  for(const mapping of r[field]){
   const handle=field==='accounts'?'cash_accounts':'finance_categories',id=mapping[field==='accounts'?'cashAccountId':'categoryId'],record=visible(tx,actor,handle,await tx.get(handle,id,{lock:field==='categories'?'nowait':false}));
   fail(record.revision===mapping.expectedRevision&&record.active===true,'MAPPING_CHANGED');
   if(field==='accounts'){
    const origin=cash.oldCash.accounts.find(a=>a.cashbox===mapping.sourceName);
    fail(record.branch_id===branch.recordID&&record.currency==='RUB'&&sourceAccounts.get(mapping.sourceName)===record.recordID&&origin&&String(record.opening_balance_minor)===origin.openingMinor&&record.opening_balance_at===instant(origin.startsAtLocal),'ACCOUNT_CHANGED');
   }else fail(sourceCategories.get(mapping.sourceName)===record.recordID&&proof.verified.filter(x=>x.fields.purpose===mapping.sourceName).every(x=>record.kind===(x.amountMinor>0?'income':'expense')),'CATEGORY_KIND');
   target.set(mapping.sourceName,record);
  }
 }
 const plans=[];
 const candidateSet=new Set(proof.candidateKeys),baselineSet=new Set(proof.baselineRows.map(x=>x.sourceKey));
 const approvedExisting=new Set(),freshLedger=new Map(proof.freshLedger.map(x=>[x.sourceKey,x]));
 for(const link of links.filter(x=>candidateSet.has(x.external_id))){
  const m=moneyById.get(link.target_record_id),snapshot=m?.source_snapshot_json,row=freshLedger.get(link.external_id),original=snapshot?.source;
  fail(m&&link.target_module==='money_movements'&&(linksByKey.get(link.external_id)??[]).length===1&&movements.filter(x=>x.source_key===link.external_id).length===1&&row&&snapshot?.sourceProfile===MONEY_REFRESH_PROFILE&&snapshot.batchId===pins.id&&snapshot.manifestSha256===pins.manifestSha256&&snapshot.parentPlanDigest===pins.parentPlanDigest&&snapshot.candidateDigest===pins.candidateDigest&&m.source_key===link.external_id&&m.source_file_sha256===source.freshSha&&original?.sourceKey===link.external_id&&digest(original.fields)===row.contentHash&&m.kind===(row.amountMinor>0?'receipt':'expense')&&BigInt(m.amount_minor)===BigInt(Math.abs(row.amountMinor))&&m.occurred_at===instant(row.fields.occurred_at_local)&&m.cash_account_id===sourceAccounts.get(row.fields.cashbox)&&m.category_id===sourceCategories.get(row.fields.purpose)&&m.cash_branch_id===branch.recordID&&m.state==='posted'&&m.affects_client_balance===false&&['client_id','sale_id','visit_id','expense_id','destination_account_id','reverses_id','provider_payment_id','payment_intent_id'].every(k=>optional(m[k])),'EXISTING_REFRESH_CHANGED');
  const run=await tx.get('import_runs',link.import_run_id),op=await tx.get('business_operations',m.operation_id);
  fail(run.mapping_version===MONEY_REFRESH_PROFILE&&run.state==='succeeded'&&run.source_checksums_json?.[snapshot.sourceFileId]===source.freshSha&&run.source_checksums_json?.[snapshot.baselineFileId]===source.baselineSha&&op.command_code==='WF-38'&&op.state==='succeeded','EXISTING_REFRESH_CHANGED');
  approvedExisting.add(m.recordID);
 }
 for(const row of proof.verified){
  const account=accounts.get(row.fields.cashbox),category=categories.get(row.fields.purpose);
  const data={kind:row.amountMinor>0?'receipt':'expense',cash_account_id:account.recordID,cash_branch_id:branch.recordID,category_id:category.recordID,amount_minor:String(Math.abs(row.amountMinor)),occurred_at:instant(row.fields.occurred_at_local),state:'posted',affects_client_balance:false,source_key:row.sourceKey,source_file_sha256:source.freshSha,source_row_number:String(row.excelRow),...(optional(row.fields.counterparty)?{}:{counterparty_name:String(row.fields.counterparty)}),...(optional(row.fields.comment)?{}:{note:String(row.fields.comment)}),source_snapshot_json:{workflow:'WF-38',sourceProfile:MONEY_REFRESH_PROFILE,batchId:pins.id,manifestSha256:pins.manifestSha256,parentPlanDigest:pins.parentPlanDigest,candidateDigest:pins.candidateDigest,baselineFileId:r.baselineFileId,baselineFileSha256:source.baselineSha,sourceTenant:r.sourceTenant,sourceFileId:r.sourceFileId,source:row,cashAccountId:account.recordID,categoryId:category.recordID}};
  const aliases=linksByKey.get(row.sourceKey)??[],existing=movements.filter(x=>x.source_key===row.sourceKey);
  fail(aliases.length<=1&&existing.length===aliases.length&&(aliases.length===0||aliases[0].target_record_id===existing[0].recordID&&aliases[0].target_module==='money_movements'),'ALIAS_CONFLICT');
  if(existing.length){
   const money=visible(tx,actor,'money_movements',existing[0]);fail(Object.entries(data).every(([k,v])=>eq(money[k],v))&&['client_id','sale_id','visit_id','expense_id','destination_account_id','reverses_id','provider_payment_id','payment_intent_id'].every(k=>optional(money[k])),'EXISTING_REFRESH_CHANGED');
   const run=await tx.get('import_runs',aliases[0].import_run_id),op=await tx.get('business_operations',money.operation_id);
   fail(run.mapping_version===MONEY_REFRESH_PROFILE&&run.state==='succeeded'&&run.source_checksums_json?.[r.sourceFileId]===source.freshSha&&op.command_code==='WF-38'&&op.state==='succeeded','EXISTING_REFRESH_CHANGED');
  }
  // Every other fact in this scope is preserved; an exact posting collision is held.
  const collision=movements.filter(m=>!approvedExisting.has(m.recordID)&&m.occurred_at===data.occurred_at&&(m.cash_account_id===account.recordID||m.destination_account_id===account.recordID)&&BigInt(m.amount_minor)===BigInt(data.amount_minor));
  fail(collision.length===0,'NATIVE_OVERLAP');
  plans.push({sourceKey:row.sourceKey,data,existing:existing[0]??null});
 }
 // Deleted source keys cannot be resurrected; no caller can remove this predicate.
 const mod=tx.module('money_movements'),deleted=(await tx.query(`SELECT id FROM ${identifier(mod.table)} WHERE rel_module=$1 AND rel_namespace=$2 AND deleted_at IS NOT NULL AND "values"->'network_id'->>0=$3 AND ("values"->'source_key'->>0=ANY($4::text[]) OR EXISTS(SELECT 1 FROM jsonb_to_recordset($5::jsonb) AS candidate(account text,occurred_at text,amount text) WHERE ("values"->'cash_account_id'->>0=candidate.account OR "values"->'destination_account_id'->>0=candidate.account) AND "values"->'occurred_at'->>0=candidate.occurred_at AND "values"->'amount_minor'->>0=candidate.amount)) LIMIT 1`,[String(mod.moduleID),String(tx.registry.namespaceID),tx.networkId,r.rows.map(x=>x.sourceKey),JSON.stringify(plans.map(p=>({account:p.data.cash_account_id,occurred_at:p.data.occurred_at,amount:p.data.amount_minor})))])).rows;
 fail(deleted.length===0,'DELETED_SOURCE_CONFLICT');
 const foreignFresh=links.filter(x=>!baselineSet.has(x.external_id)&&!candidateSet.has(x.external_id));fail(foreignFresh.length===0,'UNAPPROVED_SOURCE_ALIAS');
 const previewHash=digest({profile:MONEY_REFRESH_PROFILE,pins,request:{...r,mode:undefined,previewHash:undefined,confirm:undefined,backupReference:undefined},branch,branchAliases,baseline:[...baselineTargets.values()],runs:[...runCache.values()],operations:[...opCache.values()],movements,links,accounts:[...accounts.values()],categories:[...categories.values()],plans});
 const pending=plans.filter(x=>!x.existing),result={mode:r.mode,sourceProfile:MONEY_REFRESH_PROFILE,batchId:pins.id,previewHash,selectedCount:plans.length,newCount:pending.length,existingCount:plans.length-pending.length,newSignedTotalMinor:pending.reduce((a,p)=>a+signed(p.data),0n).toString(),heldCount:pins.heldCount,unresolvedNetMinor:pins.unresolvedNetMinor,matchedClientCount:0,openingBalancesChanged:false,records:plans.map(p=>({sourceKey:p.sourceKey,recordID:p.existing?.recordID??null}))};
 if(r.mode==='preview')return result;
 fail(r.previewHash===previewHash,'PREVIEW_STALE');
 const run=await tx.create('import_runs',{source_system:'yclients',source_files:[r.baselineFileId,r.sourceFileId,r.manifestFileId],source_checksums_json:{[r.baselineFileId]:source.baselineSha,[r.sourceFileId]:source.freshSha,[r.manifestFileId]:pins.manifestSha256},mapping_version:MONEY_REFRESH_PROFILE,mode:'apply',state:'succeeded',counts_json:{requested:plans.length,movements:pending.length,alreadyImported:plans.length-pending.length,newSignedTotalMinor:result.newSignedTotalMinor,batchId:pins.id,parentPlanDigest:pins.parentPlanDigest,candidateDigest:pins.candidateDigest,heldCount:pins.heldCount,unresolvedNetMinor:pins.unresolvedNetMinor},issues_json:[{code:'SOURCE_MISMATCHES_HELD',count:pins.heldCount,netMinor:pins.unresolvedNetMinor,parentPlanDigest:pins.parentPlanDigest}],backup_reference:r.backupReference,approved_by:actor.id,started_at:startedAt,finished_at:new Date().toISOString()},{audit:true});
 result.runId=run.recordID;
 for(const plan of pending){const movement=await tx.create('money_movements',{...plan.data,posted_at:new Date().toISOString(),operation_id:tx.operationId},{audit:true});await tx.create('external_ids',{source_system:'yclients',source_tenant:r.sourceTenant,entity_kind:'money_movements',external_id:plan.sourceKey,target_module:'money_movements',target_record_id:movement.recordID,import_run_id:run.recordID},{audit:true});result.records.find(x=>x.sourceKey===plan.sourceKey).recordID=movement.recordID;}
 return result;
}
