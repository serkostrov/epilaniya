import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {ROOT} from '../config.mjs';
import {requireThat} from '../errors.mjs';
import {requireBranch,requireRecord,filterRecords,readPolicy} from '../access/auth.mjs';
import {digest,identifier} from '../store.mjs';
import {guardPostingDate} from '../finance/finance.mjs';
import {cashBalance} from '../finance/cash-balance.mjs';
import {verifyMigrationBackup} from './migration-backup.mjs';
import {sourceLocalToInstant,sourceRublesToMinor} from './source-visit-plan.mjs';
import {canonicalWebhookTime,loadYclientsWebhookReceipts,validateWebhookReceipt} from './yclients-webhook-visits.mjs';
import {HISTORICAL_CASH_PROFILE,HISTORICAL_CASH_SOURCE_SHA256} from './source-money-historical-profile.mjs';

const ID=/^[1-9][0-9]{0,18}$/, HASH=/^[a-f0-9]{64}$/;
const NETWORK='515236727552475137';
const WINDOW_FROM='2026-10-31T00:00:00+03:00';
const tenants=new Set(['641454','705004','710247','1039752']);
const batchRows=8,batchTotalMinor=837350;
const readHandles=['money_movements','external_ids','cash_accounts','finance_categories','payroll_periods','sales','visits',
  'visit_items','legacy_visits','import_runs','payment_intents','sale_items','receivables','payment_allocations','clients'];
const verify=(ok,code,status=409)=>requireThat(ok,'HISTORICAL_CASH_'+code,'Историческое поступление требует проверки',status);
const plain=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const sha=x=>createHash('sha256').update(x).digest('hex');
const value=k=>`"values"->'${k}'->>0`;
const visible=(actor,handle,row)=>{
  requireRecord(actor,row);
  verify(filterRecords(actor,handle,[row]).length===1,'READ_FORBIDDEN',403);
  return row;
};
const matches=(a,b)=>digest(a)===digest(b);

export const historicalCashOperationKey=request=>'wf38-history:'+digest(request);

export function authorizeHistoricalCash(tx,actor,request){
  verify(actor.superuser===true&&actor.allowedActions?.includes('WF-38')&&
    actor.networkId===NETWORK&&tx.networkId===NETWORK&&request.networkId===NETWORK,'ROLE_FORBIDDEN',403);
  requireBranch(actor,request.branchId);
  for(const handle of readHandles)readPolicy(actor,handle);
}

export async function authorizeHistoricalCashReplay(tx,actor,request,response){
  authorizeHistoricalCash(tx,actor,request);
  visible(actor,'branches',await tx.get('branches',request.branchId));
  for(const mapping of request.accounts)visible(actor,'cash_accounts',await tx.get('cash_accounts',mapping.cashAccountId));
  for(const mapping of request.categories)visible(actor,'finance_categories',await tx.get('finance_categories',mapping.categoryId));
  for(const record of response?.result?.records??[])visible(actor,'money_movements',await tx.get('money_movements',record.recordId));
  if(response?.result?.runId)visible(actor,'import_runs',await tx.get('import_runs',response.result.runId));
}

function validateRequest(r,key){
  const allowed=new Set(['networkId','mode','sourceProfile','branchId','sourceTenant','sourceFileId',
    'sourceFileSha256','rows','accounts','categories','confirm','previewHash','backupReference']);
  verify(plain(r)&&Object.keys(r).every(k=>allowed.has(k))&&
    r.sourceProfile===HISTORICAL_CASH_PROFILE&&r.sourceFileSha256===HISTORICAL_CASH_SOURCE_SHA256&&
    tenants.has(r.sourceTenant)&&ID.test(r.branchId)&&ID.test(r.sourceFileId)&&
    ['preview','apply'].includes(r.mode),'REQUEST_INVALID',422);
  verify(Array.isArray(r.rows)&&r.rows.length>0&&r.rows.length<=10&&
    r.rows.every(x=>plain(x)&&Object.keys(x).length===1&&HASH.test(x.sourceKey))&&
    new Set(r.rows.map(x=>x.sourceKey)).size===r.rows.length,'ROWS_INVALID',422);
  for(const [list,field] of [[r.accounts,'cashAccountId'],[r.categories,'categoryId']]){
    verify(Array.isArray(list)&&list.length>0&&list.length<=10&&
      list.every(x=>plain(x)&&Object.keys(x).length===3&&typeof x.sourceName==='string'&&x.sourceName&&
        ID.test(x[field])&&Number.isInteger(x.expectedRevision)&&x.expectedRevision>0)&&
      new Set(list.map(x=>x.sourceName)).size===list.length,'MAPPING_INVALID',422);
  }
  if(r.mode==='apply')verify(r.confirm===true&&HASH.test(r.previewHash)&&typeof r.backupReference==='string','PREVIEW_REQUIRED',422);
  else verify(!['confirm','previewHash','backupReference'].some(x=>Object.hasOwn(r,x)),'PREVIEW_WIRE_INVALID',422);
  verify(key===historicalCashOperationKey(r),'OPERATION_KEY_INVALID',422);
}

async function loadManifest(tx,actor,request){
  const q=await tx.query('SELECT kind,meta,url,rel_owner FROM compose_attachment WHERE id=$1 AND rel_namespace=$2 AND deleted_at IS NULL FOR SHARE',
    [request.sourceFileId,String(tx.registry.namespaceID)]);
  const a=q.rows[0],meta=typeof a?.meta==='string'?JSON.parse(a.meta):a?.meta;
  verify(q.rows.length===1&&a.kind==='record'&&String(a.rel_owner)===actor.id&&meta?.privateImport===true,'SOURCE_PRIVATE_FILE_REQUIRED');
  const root=await fs.realpath(path.join(ROOT,'.runtime/storage/compose'));
  const file=await fs.realpath(a.url);
  verify(file.startsWith(root+path.sep),'SOURCE_STORAGE_INVALID');
  const stream=await fs.open(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
  let bytes;
  try{
    const before=await stream.stat();
    verify(before.isFile()&&before.nlink===1&&before.size>0&&before.size<=65536,'SOURCE_FILE_INVALID');
    bytes=await stream.readFile();
    const after=await stream.stat();
    verify(bytes.length===before.size&&before.size===after.size&&before.mtimeMs===after.mtimeMs,'SOURCE_FILE_CHANGED');
  }finally{await stream.close();}
  verify(sha(bytes)===HISTORICAL_CASH_SOURCE_SHA256,'SOURCE_CHECKSUM_CHANGED');
  return JSON.parse(bytes);
}

const wireId=x=>String(plain(x)?x.id:x);
const wireTime=(x,zone)=>typeof x==='string'&&/[Zz]|[+-]\d{2}:?\d{2}$/.test(x)
  ?canonicalWebhookTime(x):sourceLocalToInstant(x,zone);

export function selectHistoricalReceipts(manifest,request){
  verify(plain(manifest)&&manifest.format===HISTORICAL_CASH_PROFILE&&manifest.networkId===NETWORK&&
    Array.isArray(manifest.rows)&&manifest.rows.length===batchRows&&
    manifest.previousSourceCoverageThrough==='2026-10-07T15:25:52.000Z'&&manifest.previousSourceCoverageCount===41298,'SOURCE_MANIFEST_INVALID');
  verify(manifest.rows.every(r=>tenants.has(r.tenant)&&[r.sourceId,r.documentId,r.selectedSourceVisitId,
    r.accountId,r.expenseId,r.clientId,r.branchId,r.itemId].every(v=>ID.test(v))&&
    r.sourceKey===digest([HISTORICAL_CASH_PROFILE,r.tenant,r.sourceId])&&HASH.test(r.captureSha256)&&
    Number.isSafeInteger(r.amountMinor)&&r.amountMinor>0&&r.expenseTitle==='Оказание услуг'&&
    Date.parse(r.occurredAt)>=Date.parse(WINDOW_FROM)&&r.visitBinding&&
    ['visitId','archiveId','importRunId','sourceOperationId'].every(k=>ID.test(r.visitBinding[k]))&&
    ['sourceKey','fileSha256','contentHash','payloadSha256'].every(k=>HASH.test(r.visitBinding[k]))&&
    Number.isInteger(r.visitBinding.visitRevision)&&r.visitBinding.visitRevision>0),'SOURCE_ROW_INVALID');
  verify(new Set(manifest.rows.map(r=>r.sourceKey)).size===manifest.rows.length&&
    manifest.rows.reduce((total,row)=>total+BigInt(row.amountMinor),0n)===BigInt(batchTotalMinor),'SOURCE_BATCH_CONTROL_CHANGED');
  const selected=manifest.rows.filter(r=>r.tenant===request.sourceTenant&&r.branchId===request.branchId);
  verify(selected.length===request.rows.length&&matches(selected.map(x=>x.sourceKey).sort(),request.rows.map(x=>x.sourceKey).sort()),
    'SOURCE_BRANCH_SET_CHANGED');
  return selected;
}

async function verifyCapture(rows,zone,loader){
  const byId=new Map(rows.map(r=>[r.sourceId,[]]));
  const documents=new Set(rows.map(r=>r.documentId));
  const visits=new Set(rows.map(r=>r.selectedSourceVisitId));
  for(const e of await loader({ROOT})){
    const {payload:p}=validateWebhookReceipt(e);
    if(p.resource!=='finances_operation'||String(p.company_id)!==rows[0].tenant)continue;
    const id=String(p.resource_id),d=p.data;
    const selected=byId.has(id);
    if(!selected&&!documents.has(wireId(d?.document_id))&&
      !visits.has(wireId(d?.record_id))&&!visits.has(wireId(d?.record)))continue;
    verify(selected&&id===wireId(d?.id),'CAPTURE_SCOPE_CHANGED');
    verify(p.status!=='delete'&&d.deleted!==true,'CAPTURE_FACT_CHANGED');
    byId.get(id).push({e,p,version:wireTime(d.last_change_date,zone)});
  }
  for(const r of rows){
    const candidates=byId.get(r.sourceId);
    verify(candidates.length>0,'CAPTURE_MISSING');
    const latest=candidates.map(x=>x.version).sort().at(-1),top=candidates.filter(x=>x.version===latest);
    verify(top.every(x=>x.e.sha256===r.captureSha256)&&top.some(x=>x.e.receiptId===r.receiptId),'CAPTURE_VERSION_CHANGED');
    const {p}=top[0],d=p.data;
    verify(p.status!=='delete'&&wireTime(r.version,zone)===latest&&wireTime(d.date,zone)===r.occurredAt&&
      sourceRublesToMinor(String(d.amount))===String(r.amountMinor)&&wireId(d.document_id)===r.documentId&&
      wireId(d.account)===r.accountId&&d.account.title===r.accountTitle&&wireId(d.expense)===r.expenseId&&
      d.expense.title===r.expenseTitle&&d.sold_item_type==='service'&&wireId(d.sold_item_id)===r.itemId&&
      [wireId(d.record_id),wireId(d.record)].includes(r.selectedSourceVisitId),
      'CAPTURE_FACT_CHANGED');
  }
}

async function verifyFinancialHistoryBoundary(tx,manifest,rows){
  const money=tx.module('money_movements'),base=' FROM '+identifier(money.table)+' WHERE rel_module=$1 AND rel_namespace=$2 AND '+value('network_id')+'=$3';
  const params=[money.moduleID,String(tx.registry.namespaceID),tx.networkId];
  const source=value('source_snapshot_json');
  const scan=await tx.query('SELECT count(*)::int AS count, max(NULLIF('+value('occurred_at')+",'')::timestamptz) AS last "+
    base+' AND '+source+' IS NOT NULL AND ('+source+")::jsonb->>'sourceProfile' IS DISTINCT FROM $4",
    [...params,HISTORICAL_CASH_PROFILE]);
  verify(scan.rows.length===1&&scan.rows[0].count===manifest.previousSourceCoverageCount&&
    Date.parse(scan.rows[0].last)===Date.parse(manifest.previousSourceCoverageThrough),'PRIOR_FINANCE_COVERAGE_CHANGED');
  // Ordinary CRM receipts can coexist with this source import. The checks
  // below still reject exact document, receipt, visit and payment collisions.
  const documents=await tx.query('SELECT id '+base+' AND '+source+' IS NOT NULL AND ('+
    '('+source+")::jsonb->>'sourceDocumentId'=ANY($4::text[]) OR "+
    '('+source+")::jsonb#>>'{source,fields,document_number}'=ANY($4::text[]) OR "+
    'EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(('+source+")::jsonb->'sources')='array' "+
    'THEN ('+source+")::jsonb->'sources' ELSE '[]'::jsonb END) j WHERE j#>>'{fields,document_number}'=ANY($4::text[]))) LIMIT 1",
    [...params,[...new Set(rows.map(x=>x.documentId))]]);
  verify(!documents.rows.length,'POSSIBLE_EXISTING_SOURCE_DOCUMENT');
}

async function rejectExisting(tx,r,rows,plans,zone){
  const scope=[...new Set(rows.flatMap(x=>[x.sourceId,x.sourceKey,x.documentId]))];
  const alias=tx.module('external_ids');
  const links=await tx.query('SELECT id FROM '+identifier(alias.table)+' WHERE rel_module=$1 AND rel_namespace=$2 AND '+
    value('network_id')+'=$3 AND '+value('source_system')+"='yclients' AND "+value('entity_kind')+"='money_movements' AND "+
    value('source_tenant')+'=$4 AND '+value('external_id')+'=ANY($5::text[]) LIMIT 1',
    [alias.moduleID,String(tx.registry.namespaceID),tx.networkId,r.sourceTenant,scope]);
  verify(!links.rows.length,'EXISTING_SOURCE_FACT');
  const money=tx.module('money_movements');
  const collisions=await tx.query('SELECT id FROM '+identifier(money.table)+' WHERE rel_module=$1 AND rel_namespace=$2 AND '+
    value('network_id')+'=$3 AND ('+value('source_key')+'=ANY($4::text[]) OR '+value('provider_payment_id')+'=ANY($4::text[]) OR '+
    'EXISTS (SELECT 1 FROM jsonb_to_recordset($5::jsonb) AS p(branch text,client text,amount text,at timestamptz,zone text) WHERE '+
    '('+value('cash_branch_id')+'=p.branch OR '+value('client_id')+'=p.client) AND '+value('amount_minor')+'=p.amount AND '+
    "(NULLIF("+value('occurred_at')+",'')::timestamptz BETWEEN p.at-INTERVAL '10 minutes' AND p.at+INTERVAL '10 minutes' OR "+
    value('client_id')+"=p.client AND (NULLIF("+value('occurred_at')+",'')::timestamptz AT TIME ZONE p.zone)::date=(p.at AT TIME ZONE p.zone)::date))) LIMIT 1",
    [money.moduleID,String(tx.registry.namespaceID),tx.networkId,scope,
      JSON.stringify(plans.map(x=>({branch:r.branchId,client:x.source.clientId,amount:x.data.amount_minor,at:x.data.occurred_at,zone})))]);
  verify(!collisions.rows.length,'POSSIBLE_EXISTING_MOVEMENT');
}

export async function importHistoricalCash(tx,actor,r,{
  key, readManifest=loadManifest, loadReceipts=loadYclientsWebhookReceipts, verifyBackup=verifyMigrationBackup,
}={}){
  validateRequest(r,key);
  authorizeHistoricalCash(tx,actor,r);
  const isolation=(await tx.query('SHOW transaction_isolation')).rows[0]?.transaction_isolation;
  verify(isolation==='repeatable read','TRANSACTION_ISOLATION');
  const handles=[...readHandles,'branches'];
  const fields=tx.module('money_movements').fields??[];
  verify(['affects_client_balance','source_key','source_file_sha256','source_snapshot_json'].every(k=>
    fields.some(f=>f.name===k&&f.read_only===true&&ID.test(String(f.fieldID)))),'FIELD_PROTECTION_MISSING');
  const tables=[...new Set(handles.map(h=>identifier(tx.module(h).table)))].sort();
  await tx.query('LOCK TABLE '+tables.join(', ')+' IN SHARE ROW EXCLUSIVE MODE NOWAIT');
  const branch=visible(actor,'branches',await tx.get('branches',r.branchId));
  const links=await tx.list('external_ids',{where:{source_system:'yclients',entity_kind:'branches',external_id:r.sourceTenant},limit:2});
  verify(branch.active&&branch.code==='YC-'+r.sourceTenant&&branch.timezone&&
    links.length===1&&links[0].target_module==='branches'&&links[0].target_record_id===branch.recordID,'SOURCE_BRANCH_CHANGED');
  const manifest=await readManifest(tx,actor,r);
  const rows=selectHistoricalReceipts(manifest,r);
  await verifyFinancialHistoryBoundary(tx,manifest,rows);
  await verifyCapture(rows,branch.timezone,loadReceipts);
  verify(matches([...new Set(rows.map(x=>x.accountTitle))].sort(),r.accounts.map(x=>x.sourceName).sort())&&
    matches([...new Set(rows.map(x=>x.expenseTitle))].sort(),r.categories.map(x=>x.sourceName).sort()),'MAPPING_SET_CHANGED');
  const plans=[];
  const beforeCash=new Map();
  for(const source of rows){
    const cash=r.accounts.find(x=>x.sourceName===source.accountTitle),category=r.categories.find(x=>x.sourceName===source.expenseTitle);
    verify(cash.cashAccountId===source.account.id&&cash.expectedRevision===source.account.revision&&
      category.categoryId===source.category.id&&category.expectedRevision===source.category.revision,'MAPPING_NOT_APPROVED');
    const account=visible(actor,'cash_accounts',await tx.get('cash_accounts',cash.cashAccountId,{lock:'nowait'}));
    const article=visible(actor,'finance_categories',await tx.get('finance_categories',category.categoryId,{lock:'nowait'}));
    verify(account.active&&account.revision===cash.expectedRevision&&account.branch_id===branch.recordID&&
      account.currency==='RUB'&&account.name===cash.sourceName&&article.active&&article.kind==='income'&&
      article.revision===category.expectedRevision&&article.name===category.sourceName,'MAPPING_CHANGED');
    verify(!account.opening_balance_at||Date.parse(account.opening_balance_at)<=Date.parse(source.occurredAt),'CASH_OPENING_AFTER_RECEIPT');
    await guardPostingDate(tx,source.occurredAt,branch.recordID);
    const aliases=await tx.list('external_ids',{where:{source_system:'yclients',source_tenant:r.sourceTenant,
      entity_kind:'visits',external_id:source.selectedSourceVisitId},limit:2});
    verify(aliases.length===1&&aliases[0].target_module==='visits','SOURCE_VISIT_LINK_UNVERIFIED');
    const binding=source.visitBinding;
    verify(aliases[0].target_record_id===binding.visitId&&aliases[0].import_run_id===binding.importRunId,'SOURCE_VISIT_BATCH_CHANGED');
    const visit=visible(actor,'visits',await tx.get('visits',binding.visitId));
    const archive=visible(actor,'legacy_visits',await tx.get('legacy_visits',binding.archiveId));
    verify(archive.visit_id===visit.recordID&&archive.branch_id===r.branchId&&archive.source_key===binding.sourceKey&&
      archive.source_file_sha256===binding.fileSha256&&archive.content_hash===binding.contentHash&&
      visit.source_key===binding.sourceKey&&visit.source_file_sha256===binding.fileSha256&&
      visit.source_content_hash===binding.contentHash,'SOURCE_ARCHIVE_PROVENANCE_CHANGED');
    const original=await tx.list('external_ids',{where:{source_system:'yclients',source_tenant:r.sourceTenant,
      entity_kind:'legacy_visits',external_id:binding.sourceKey},limit:2});
    verify(original.length===1&&original[0].target_module==='legacy_visits'&&original[0].target_record_id===archive.recordID,
      'SOURCE_ARCHIVE_ALIAS_CHANGED');
    const archiveRun=visible(actor,'import_runs',await tx.get('import_runs',original[0].import_run_id));
    verify(archiveRun.state==='succeeded'&&archiveRun.source_system==='yclients'&&archiveRun.mapping_version==='legacy-visit-archive-v1'&&
      Object.values(archiveRun.source_checksums_json??{}).includes(binding.fileSha256),'SOURCE_ARCHIVE_IMPORT_RUN_CHANGED');
    const run=visible(actor,'import_runs',await tx.get('import_runs',binding.importRunId));
    verify(run.state==='succeeded'&&run.mapping_version==='yclients-webhook-visits-v1'&&
      run.counts_json?.webhookRecords?.some(x=>x.externalId===source.selectedSourceVisitId&&x.visitId===visit.recordID&&x.payloadSha256===binding.payloadSha256),'SOURCE_VISIT_IMPORT_RUN_CHANGED');
    const operation=await tx.get('business_operations',binding.sourceOperationId);
    verify(operation.command_code==='WF-27'&&operation.state==='succeeded'&&operation.result_json?.runId===run.recordID,'SOURCE_VISIT_RECEIPT_CHANGED');
    const items=await tx.list('visit_items',{where:{visit_id:visit.recordID},limit:101});
    verify(visit.origin==='import'&&visit.branch_id===r.branchId&&visit.client_id===source.clientId&&
      visit.revision===binding.visitRevision&&visit.source_legacy_visit_id===binding.archiveId&&
      items.length>0&&items.length<=100&&items.every(x=>!x.sale_item_id&&!x.client_product_unit_id)&&!visit.payment_state&&
      !(await tx.list('sales',{where:{visit_id:visit.recordID},limit:1})).length&&
      !(await tx.list('payment_intents',{where:{visit_id:visit.recordID},limit:1})).length&&
      !(await tx.list('money_movements',{where:{visit_id:visit.recordID},limit:1})).length,'SOURCE_VISIT_HAS_PAYMENT_CONTEXT');
    if(!beforeCash.has(account.recordID))beforeCash.set(account.recordID,{account,balance:String(await cashBalance(tx,account)),delta:0n});
    beforeCash.get(account.recordID).delta+=BigInt(source.amountMinor);
    plans.push({source,data:{kind:'receipt',cash_account_id:account.recordID,cash_branch_id:branch.recordID,
      category_id:article.recordID,amount_minor:String(source.amountMinor),occurred_at:source.occurredAt,state:'posted',
      affects_client_balance:false,source_key:source.sourceKey,source_file_sha256:r.sourceFileSha256,
      source_snapshot_json:{workflow:'WF-38',sourceProfile:HISTORICAL_CASH_PROFILE,sourceTenant:r.sourceTenant,
        sourceFileId:r.sourceFileId,sourceId:source.sourceId,sourceVisitId:source.selectedSourceVisitId,sourceDocumentId:source.documentId,
        sourceReceiptId:source.receiptId,payloadSha256:source.captureSha256,sourceVersion:source.version}}});
  }
  await rejectExisting(tx,r,rows,plans,branch.timezone);
  const totals=[...beforeCash].map(([id,x])=>({cashAccountId:id,beforeMinor:x.balance,addedMinor:String(x.delta)}));
  const previewHash=digest({profile:HISTORICAL_CASH_PROFILE,networkId:r.networkId,sourceTenant:r.sourceTenant,
    sourceFileId:r.sourceFileId,sourceFileSha256:r.sourceFileSha256,plans,totals});
  if(r.mode==='preview')return{previewHash,count:plans.length,totals};
  verify(r.previewHash===previewHash,'PREVIEW_STALE');
  await verifyBackup(r.backupReference);
  // Backup validation happens outside PostgreSQL. Recheck the capture before creating facts.
  await verifyCapture(rows,branch.timezone,loadReceipts);
  const now=new Date().toISOString();
  const run=await tx.create('import_runs',{source_system:'yclients',source_files:[r.sourceFileId],source_checksums_json:{[r.sourceFileId]:r.sourceFileSha256},
    mapping_version:HISTORICAL_CASH_PROFILE,mode:'apply',state:'succeeded',counts_json:{movements:plans.length,totals},issues_json:[],
    backup_reference:r.backupReference,approved_by:actor.id,started_at:now,finished_at:now},{audit:true});
  const records=[];
  for(const p of plans){
    const record=await tx.create('money_movements',{...p.data,posted_at:now,operation_id:tx.operationId},{audit:true});
    await tx.create('external_ids',{source_system:'yclients',source_tenant:r.sourceTenant,entity_kind:'money_movements',
      external_id:p.source.sourceId,target_module:'money_movements',target_record_id:record.recordID,import_run_id:run.recordID},{audit:true});
    records.push({sourceId:p.source.sourceId,recordId:record.recordID});
  }
  for(const x of beforeCash.values())verify(await cashBalance(tx,x.account)===BigInt(x.balance)+x.delta,'CASH_RECONCILIATION_FAILED');
  return{previewHash,runId:run.recordID,count:plans.length,totals,records};
}
