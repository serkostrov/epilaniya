import test from 'node:test';
import assert from 'node:assert/strict';
import {importRefreshedSourceMoney,moneyRefreshOperationKey,verifyMoneyRefreshSource,authorizeMoneyRefreshReplay} from '../../modules/domain/imports/source-money-refresh.mjs';
import {importSourceMoney,FINANCE_SOURCE_ALLOWED} from '../../modules/domain/imports/source-money-import.mjs';
import {MONEY_REFRESH_PROFILE,MONEY_REFRESH_BATCH,isMoneyRefresh} from '../../modules/domain/imports/source-money-refresh-profile.mjs';
import {digest,Database,encode} from '../../modules/domain/store.mjs';
import {databaseError} from '../../modules/domain/errors.mjs';
import {authorizeStoredReceiptReplay,requiresStoredReceiptReplayAuthorization} from '../../modules/domain/operations/stored-receipt-replay.mjs';
import {definitions} from '../../modules/domain/config.mjs';
import {Engine} from '../../modules/domain/engine.mjs';

const actor={id:'10',networkId:'1',branches:['2'],superuser:true,allowedActions:['WF-38']};
const oldSha='a'.repeat(64),freshSha='b'.repeat(64);
const record=(handle,id,fields={})=>({module:handle,recordID:String(id),network_id:'1',revision:1,...fields});
const rub=n=>`${n<0?'-':''}${Math.floor(Math.abs(n)/100)}.${String(Math.abs(n)%100).padStart(2,'0')}`;
function source(sha,excelRow,amount,balance,at,extra={}){
 const fields={occurred_at_local:at,document_number:null,counterparty:'Синтетическое лицо',purpose:amount>0?'Доход':'Расход',cashbox:'Касса',comment:'Приватная заметка',author:null,amount_rub:rub(amount),cash_balance_rub:rub(balance),service_or_product:null,...extra};
 return{sourceKind:'yclients_finance_report',sourceIdKind:'synthetic_file_row',sourceKey:digest(['yclients-xls-v1','finance',null,sha,excelRow]),sourceFileSha256:sha,sourceBranchYclientsId:null,excelRow,amountMinor:amount,fields,contentHash:digest(fields)};
}
class MemoryTx{
 constructor(){this.networkId='1';this.operationId='90';this.registry={namespaceID:'70'};this.counter=1000;this.writes=[];this.events=[];this.deleted=[];this.isolation='repeatable read';this.data=Object.fromEntries(Object.keys(definitions).map(h=>[h,[]]));}
 module(handle){return{moduleID:String(Object.keys(definitions).indexOf(handle)+1),table:`test_${handle}`,fields:definitions[handle].fields.map((f,i)=>({...f,fieldID:String(i+1)}))};}
 async query(sql,args){this.events.push({sql,args});return{rows:sql.startsWith('SHOW')?[{transaction_isolation:this.isolation}]:sql.startsWith('SELECT id FROM')?this.deleted:[]};}
 async lock(key){this.events.push({lock:key});}
 async get(handle,id,options){this.events.push({get:handle,id,options});const r=this.data[handle].find(r=>r.recordID===String(id));assert.ok(r,`Missing ${handle}/${id}`);return structuredClone(r);}
 async list(handle,{where={}}={}){return structuredClone(this.data[handle].filter(r=>Object.entries(where).every(([k,v])=>r[k]===v)));}
 async create(handle,fields,options){const r=record(handle,++this.counter,structuredClone(fields));this.data[handle].push(r);this.writes.push({handle,fields:structuredClone(fields),options});return r;}
}
function setup(indices=[0,1]){
 const tx=new MemoryTx();
 const baseline=[source(oldSha,2,10000,10000,'2026-01-01 10:00:00'),source(oldSha,3,-2000,8000,'2026-01-01 10:00:01')];
 const fresh=[source(freshSha,2,10000,10000,'2026-01-01 10:00:00'),source(freshSha,3,-2000,8000,'2026-01-01 10:00:01'),source(freshSha,4,3000,11000,'2026-01-02 10:00:00'),source(freshSha,5,-500,10500,'2026-01-02 10:00:01')],candidates=fresh.slice(2);
 const pins={...MONEY_REFRESH_BATCH,networkId:'1',candidateCount:2,candidateSignedMinor:'2500',sources:{'710247':{baselineSha:oldSha,freshSha,baselineRows:2,freshRows:4,baselineTotalMinor:'8000',baselineLastLocal:'2026-01-01 10:00:01',candidateCount:2,candidateSignedMinor:'2500'}}};
 tx.data.networks=[record('networks','1',{active:true,base_currency:'RUB'})];tx.data.branches=[record('branches','2',{active:true,code:'YC-710247',timezone:'Europe/Moscow'})];
 tx.data.cash_accounts=[record('cash_accounts','20',{branch_id:'2',currency:'RUB',active:true,opening_balance_minor:'0',opening_balance_at:'2026-01-01T07:00:00.000Z'})];
 tx.data.finance_categories=[record('finance_categories','30',{kind:'income',active:true}),record('finance_categories','31',{kind:'expense',active:true})];
 tx.data.business_operations=[record('business_operations','90',{command_code:'WF-38',state:'succeeded'})];
 tx.data.import_runs=[record('import_runs','70',{state:'succeeded',mapping_version:'ordinary-money-v3',source_files:['80'],source_checksums_json:{'80':oldSha}})];
 tx.data.external_ids=[record('external_ids','40',{source_system:'yclients',entity_kind:'branches',external_id:'710247',target_module:'branches',target_record_id:'2'})];
 for(const[i,row]of baseline.entries()){
  const id=String(100+i);tx.data.money_movements.push(record('money_movements',id,{kind:row.amountMinor>0?'receipt':'expense',cash_account_id:'20',cash_branch_id:'2',category_id:row.amountMinor>0?'30':'31',amount_minor:String(Math.abs(row.amountMinor)),occurred_at:`2026-01-01T07:00:0${i}.000Z`,state:'posted',affects_client_balance:false,source_key:row.sourceKey,source_file_sha256:oldSha,source_snapshot_json:{workflow:'WF-38',sourceTenant:'710247',sourceFileId:'80',source:row},operation_id:'90'}));
  tx.data.external_ids.push(record('external_ids',200+i,{source_system:'yclients',source_tenant:'710247',entity_kind:'money_movements',external_id:row.sourceKey,target_module:'money_movements',target_record_id:id,import_run_id:'70'}));
 }
 const request={networkId:'1',mode:'preview',sourceProfile:MONEY_REFRESH_PROFILE,batchId:pins.id,branchId:'2',sourceTenant:'710247',sourceFileId:'81',sourceFileSha256:freshSha,baselineFileId:'80',baselineFileSha256:oldSha,manifestFileId:'82',manifestSha256:pins.manifestSha256,rows:indices.map(i=>({sourceKey:candidates[i].sourceKey})),accounts:[{sourceName:'Касса',cashAccountId:'20',expectedRevision:1}],categories:[...new Set(indices.map(i=>candidates[i].fields.purpose))].map(name=>({sourceName:name,categoryId:name==='Доход'?'30':'31',expectedRevision:1}))};
 const proof=()=>({ok:true,sourceTenant:'710247',manifestSha256:pins.manifestSha256,candidateDigest:pins.candidateDigest,parentPlanDigest:pins.parentPlanDigest,baselineRows:baseline,baselineLedger:baseline,freshLedger:fresh,candidateKeys:candidates.map(x=>x.sourceKey),candidateSignedMinor:'2500',verified:request.rows.map(x=>candidates.find(c=>c.sourceKey===x.sourceKey))});
 const hooks={refreshPolicy:pins,verifyRefreshSource:async()=>proof(),verifyBackup:()=>{}};
 const preview=()=>importRefreshedSourceMoney(tx,actor,request,hooks);
 const apply=async p=>{const r={...request,mode:'apply',previewHash:(p??await preview()).previewHash,confirm:true,backupReference:'synthetic-backup'};return importRefreshedSourceMoney(tx,actor,r,{...hooks,key:moneyRefreshOperationKey(r)});};
 return{tx,baseline,fresh,candidates,pins,request,proof,hooks,preview,apply};
}
const rejects=(fn,code)=>assert.rejects(fn,{code:`FINANCE_REFRESH_${code}`});

test('frozen profile totals and selection authority are fixed and contain no customer fields',()=>{
 assert.ok(Object.isFrozen(MONEY_REFRESH_BATCH.sources));assert.equal(Object.values(MONEY_REFRESH_BATCH.sources).reduce((n,x)=>n+x.candidateCount,0),277);assert.equal(Object.values(MONEY_REFRESH_BATCH.sources).reduce((n,x)=>n+BigInt(x.candidateSignedMinor),0n).toString(),'69001850');assert.equal(MONEY_REFRESH_BATCH.heldCount,105);assert.equal(MONEY_REFRESH_BATCH.unresolvedNetMinor,'380000');assert.equal(isMoneyRefresh({sourceProfile:'other'}),false);
});
test('preview is aggregate-only and leaves baseline, account openings and all facts unchanged',async()=>{
 const s=setup(),before=structuredClone(s.tx.data),p=await s.preview();assert.equal(p.newCount,2);assert.equal(p.newSignedTotalMinor,'2500');assert.equal(p.heldCount,105);assert.equal(p.unresolvedNetMinor,'380000');assert.equal(p.openingBalancesChanged,false);assert.deepEqual(s.tx.data,before);assert.deepEqual(s.tx.writes,[]);for(const value of ['Синтетическое лицо','Приватная заметка'])assert.ok(!JSON.stringify(p).includes(value));
});
test('apply preserves expense sign/category and writes only immutable money, aliases and audited run',async()=>{
 const s=setup(),baseline=structuredClone(s.tx.data.money_movements),account=structuredClone(s.tx.data.cash_accounts);await s.apply();assert.deepEqual(s.tx.data.money_movements.slice(0,2),baseline);assert.deepEqual(s.tx.data.cash_accounts,account);assert.deepEqual([...new Set(s.tx.writes.map(x=>x.handle))].sort(),['external_ids','import_runs','money_movements']);assert.ok(s.tx.writes.every(x=>x.options.audit));const added=s.tx.data.money_movements.slice(2);assert.deepEqual(added.map(x=>[x.kind,x.category_id,x.amount_minor]),[['receipt','30','3000'],['expense','31','500']]);assert.ok(added.every(m=>m.affects_client_balance===false&&!m.client_id&&!m.sale_id&&!m.visit_id&&!m.expense_id));assert.equal(s.tx.data.import_runs.at(-1).issues_json[0].netMinor,'380000');
});
test('partial batches continue from approved aliases and replay creates no additional money',async()=>{
 const s=setup([0]);await s.apply();s.request.rows=[{sourceKey:s.candidates[1].sourceKey}];s.request.categories=[{sourceName:'Расход',categoryId:'31',expectedRevision:1}];await s.apply();const p=await s.preview();assert.equal(p.newCount,0);assert.equal(p.existingCount,1);const count=s.tx.data.money_movements.length;await s.apply(p);assert.equal(s.tx.data.money_movements.length,count);assert.equal(s.tx.data.cash_accounts[0].revision,1);
});
test('canonical key binds source package and complete selection, independent of row order',()=>{
 const s=setup(),key=moneyRefreshOperationKey(s.request);assert.equal(moneyRefreshOperationKey({...s.request,rows:[...s.request.rows].reverse()}),key);assert.notEqual(moneyRefreshOperationKey({...s.request,rows:s.request.rows.slice(1)}),key);assert.notEqual(moneyRefreshOperationKey({...s.request,manifestSha256:'0'.repeat(64)}),key);
});
test('request pins, unknown flags, unapproved keys and non-repeatable snapshots fail before writes',async()=>{
 for(const changes of [{sourceProfile:'other'},{batchId:'other'},{sourceFileSha256:'0'.repeat(64)},{baselineFileSha256:'0'.repeat(64)},{manifestSha256:'0'.repeat(64)},{manifestFileId:'80'},{refreshPolicy:{}},{rows:[{sourceKey:'c'.repeat(64)}]}]){const s=setup();Object.assign(s.request,changes);await assert.rejects(s.preview);assert.deepEqual(s.tx.writes,[]);}
 const s=setup();s.tx.isolation='read committed';await rejects(s.preview,'ISOLATION_REQUIRED');
});
test('proof tamper, exact baseline receipt/alias changes and current account/category revisions are held',async()=>{
 for(const mutate of [s=>s.baseline[0].fields.counterparty='changed',s=>s.tx.data.money_movements[0].amount_minor='1',s=>s.tx.data.external_ids[1].target_record_id='101',s=>s.tx.data.import_runs[0].source_files=['99'],s=>s.tx.data.business_operations[0].state='failed',s=>s.tx.data.cash_accounts[0].opening_balance_minor='1',s=>s.tx.data.cash_accounts[0].revision=2,s=>s.tx.data.finance_categories[0].kind='expense']){const s=setup();mutate(s);await assert.rejects(s.preview);assert.deepEqual(s.tx.writes,[]);}
 const s=setup();s.hooks.verifyRefreshSource=async()=>({...s.proof(),candidateDigest:'0'.repeat(64)});await rejects(s.preview,'SOURCE_INVALID');
});
test('live native fact collision including destination cash and deleted overlap prevents posting',async()=>{
 for(const field of ['cash_account_id','destination_account_id']){const s=setup();s.tx.data.money_movements.push(record('money_movements','500',{[field]:'20',occurred_at:'2026-01-02T07:00:00.000Z',amount_minor:'3000',state:'posted',kind:'refund'}));await rejects(s.preview,'NATIVE_OVERLAP');assert.deepEqual(s.tx.writes,[]);}
 const s=setup();s.tx.deleted=[{id:'500'}];await rejects(s.preview,'DELETED_SOURCE_CONFLICT');assert.deepEqual(s.tx.writes,[]);
});
test('unrelated native facts are preserved, while any unapproved source alias is held',async()=>{
 const s=setup();s.tx.data.money_movements.push(record('money_movements','500',{cash_account_id:'20',occurred_at:'2026-01-03T07:00:00.000Z',amount_minor:'3000',state:'posted',kind:'receipt'}));await s.apply();assert.equal(s.tx.data.money_movements.find(x=>x.recordID==='500').amount_minor,'3000');
 const t=setup();t.tx.data.external_ids.push(record('external_ids','600',{source_system:'yclients',source_tenant:'710247',entity_kind:'money_movements',external_id:'c'.repeat(64)}));await rejects(t.preview,'UNAPPROVED_SOURCE_ALIAS');
});
test('execute, current branch and module read scope are mandatory',async()=>{
 const s=setup();await assert.rejects(()=>importRefreshedSourceMoney(s.tx,{...actor,allowedActions:[]},s.request,s.hooks),{code:'ROLE_FORBIDDEN'});await assert.rejects(()=>importRefreshedSourceMoney(s.tx,{...actor,superuser:false,branches:[]},s.request,s.hooks),{code:'BRANCH_FORBIDDEN'});const restricted={...actor,superuser:false,access:{readableModules:['branches'],allBranches:false}};await assert.rejects(()=>importRefreshedSourceMoney(s.tx,restricted,s.request,s.hooks),{code:'ROLE_FORBIDDEN'});assert.deepEqual(s.tx.writes,[]);
});
test('backup, stale preview, wrong canonical operation key and NOWAIT conflicts are atomic',async()=>{
 const s=setup(),p=await s.preview();s.hooks.verifyBackup=()=>{throw Object.assign(new Error('backup'),{code:'MIGRATION_BACKUP_INVALID'});};await assert.rejects(()=>s.apply(p),{code:'MIGRATION_BACKUP_INVALID'});assert.deepEqual(s.tx.writes,[]);
 const t=setup(),q=await t.preview();t.tx.data.finance_categories[0].name='changed';await rejects(()=>t.apply(q),'PREVIEW_STALE');assert.deepEqual(t.tx.writes,[]);
 const u=setup(),v=await u.preview();await rejects(()=>importRefreshedSourceMoney(u.tx,actor,{...u.request,mode:'apply',confirm:true,backupReference:'synthetic-backup',previewHash:v.previewHash},{...u.hooks,key:'noncanonical'}),'OPERATION_KEY_INVALID');
 const w=setup(),query=w.tx.query.bind(w.tx);w.tx.query=async(sql,args)=>{if(sql.startsWith('LOCK TABLE'))throw Object.assign(new Error('busy'),{code:'55P03'});return query(sql,args);};await assert.rejects(w.preview,{code:'55P03'});assert.deepEqual(w.tx.writes,[]);
});
test('native attachment reads require namespace, record kind and actor ownership before touching disk',async()=>{
 for(const file of [null,{kind:'avatar',rel_owner:'10'},{kind:'record',rel_owner:'11'}]){const s=setup();s.tx.query=async(sql,args)=>{assert.match(sql,/compose_attachment.*rel_namespace=\$2.*FOR SHARE/);assert.deepEqual(args,['80','70']);return{rows:file?[file]:[]};};await rejects(()=>verifyMoneyRefreshSource(s.tx,{...actor,superuser:false},s.request,s.pins),'ATTACHMENT_FORBIDDEN');}
});
test('ordinary WF38 retains original classifier; tagged invalid profiles never fall through',async()=>{
 const s=setup();await assert.rejects(()=>importSourceMoney(s.tx,actor,{...s.request,sourceProfile:'other'},s.hooks),{code:'FINANCE_REFRESH_PACKAGE_INVALID'});const r={...s.request};for(const k of ['sourceProfile','batchId','baselineFileId','baselineFileSha256','manifestFileId','manifestSha256'])delete r[k];r.sourceFileSha256=FINANCE_SOURCE_ALLOWED['710247'];await assert.rejects(()=>importSourceMoney(s.tx,{...actor,allowedActions:[]},r,s.hooks),{code:'ROLE_FORBIDDEN'});
});

test('known stale approval gets a new canonical attempt; unknown outcome reuses original committed receipt',async()=>{
 const s=setup([0]),receipts=new Map(),query=s.tx.query.bind(s.tx);let handlerCalls=0;
 s.tx.data.networks[0].timezone='Europe/Moscow';
 s.tx.query=async(sql,args=[])=>{
  if(sql.startsWith('SELECT id,name FROM users'))return{rows:[{id:'10',name:'Synthetic actor'}]};
  if(sql.includes('JOIN role_members'))return{rows:[{id:'4',handle:'super-admin'}]};
  if(sql.includes(' FROM roles r'))return{rows:[]};
  if(sql.startsWith('SELECT * FROM epilaniya_command_receipts'))return{rows:receipts.has(args[1])?[receipts.get(args[1])]:[]};
  if(sql.startsWith('INSERT INTO epilaniya_command_receipts')){receipts.set(args[1],{actor_id:String(args[2]),command:args[3],request_hash:args[4],operation_id:args[5]});return{rows:[]};}
  if(sql.startsWith('UPDATE epilaniya_command_receipts')){Object.assign(receipts.get(args[3]),{status:args[0],response:JSON.parse(args[1])});return{rows:[]};}
  return query(sql,args);
 };
 s.tx.update=async(handle,id,fields)=>{const row=s.tx.data[handle].find(r=>r.recordID===id);assert.ok(row);Object.assign(row,structuredClone(fields));return structuredClone(row);};s.tx.audit=async()=>{};
 const db={transaction:async(fn,options)=>{assert.equal(options.isolation,'repeatable read');assert.equal(options.serializeKey,'visit-day-integrity:1');return fn(s.tx);}};
 const engine=new Engine(db,{'WF-38':async(tx,a,r,options)=>{handlerCalls++;return importRefreshedSourceMoney(tx,a,r,{...s.hooks,...options});}},{resolveActions:async()=>['WF-38']});
 const approval=preview=>({...s.request,mode:'apply',confirm:true,backupReference:'synthetic-backup',previewHash:preview.previewHash});
 const first=approval(await s.preview()),firstKey=moneyRefreshOperationKey(first);s.tx.data.finance_categories[0].name='Changed after approval';
 const rejected=await engine.execute('WF-38','10',first,firstKey);assert.equal(rejected.status,409);assert.equal(rejected.body.error.code,'FINANCE_REFRESH_PREVIEW_STALE');assert.equal(s.tx.data.money_movements.length,2);
 const second=approval(await s.preview()),secondKey=moneyRefreshOperationKey(second);assert.notEqual(secondKey,firstKey);
 const committed=await engine.execute('WF-38','10',second,secondKey);assert.equal(committed.status,200);assert.equal(s.tx.data.money_movements.length,3);
 const retry=await engine.execute('WF-38','10',second,secondKey);assert.equal(retry.replayed,true);assert.deepEqual(retry.body,committed.body);assert.equal(handlerCalls,2);assert.equal(s.tx.data.money_movements.length,3);
 await assert.rejects(()=>engine.execute('WF-38','10',second,firstKey),{code:'IDEMPOTENCY_CONFLICT'});assert.equal(s.tx.data.money_movements.length,3);
});

test('stored refresh receipt requires live module reads and branch scope; restoring grant returns same receipt with zero writes',async()=>{
 const s=setup([0]),p=await s.apply(),response={ok:true,result:p},before=structuredClone(s.tx.data),count=s.tx.writes.length;
 const handles=['networks','branches','cash_accounts','finance_categories','money_movements','external_ids','import_runs','business_operations'];
 const a={...actor,superuser:false,access:{readableModules:handles,allBranches:false}};
 for(const handle of handles){const revoked={...a,access:{...a.access,readableModules:handles.filter(x=>x!==handle)}};await assert.rejects(()=>authorizeMoneyRefreshReplay(s.tx,revoked,s.request,response),{code:'ROLE_FORBIDDEN'});assert.equal(s.tx.writes.length,count);}
 await assert.rejects(()=>authorizeMoneyRefreshReplay(s.tx,{...a,branches:[]},s.request,response),{code:'BRANCH_FORBIDDEN'});
 const receipt=structuredClone(response);await authorizeMoneyRefreshReplay(s.tx,a,s.request,response);assert.deepEqual(response,receipt);assert.deepEqual(s.tx.data,before);assert.equal(s.tx.writes.length,count);
 s.tx.data.money_movements.at(-1).cash_branch_id='3';await assert.rejects(()=>authorizeMoneyRefreshReplay(s.tx,a,s.request,response),{code:'BRANCH_FORBIDDEN'});assert.equal(s.tx.writes.length,count);
});

test('each initial read grant is required before verifier, SQL, list/get or any financial write',async()=>{
 const handles=['networks','branches','cash_accounts','finance_categories','money_movements','external_ids','import_runs','business_operations'];
 for(const mode of ['preview','apply'])for(const missing of handles){
  const s=setup([0]);let verified=0;s.hooks.verifyRefreshSource=async()=>{verified++;return s.proof();};
  const a={...actor,superuser:false,roles:['owner'],access:{readableModules:handles.filter(x=>x!==missing),allBranches:false}};
  const r={...s.request,mode,...(mode==='apply'?{confirm:true,previewHash:'a'.repeat(64),backupReference:'synthetic-backup'}:{})};
  await assert.rejects(()=>importRefreshedSourceMoney(s.tx,a,r,{...s.hooks,key:moneyRefreshOperationKey(r)}),{code:'ROLE_FORBIDDEN'});assert.equal(verified,0);assert.deepEqual(s.tx.events,[]);assert.deepEqual(s.tx.writes,[]);
 }
});
test('native stored-receipt fallback refreshes current execute grant and identical live read/branch scope',async()=>{
 const s=setup([0]),posted=await s.apply(),response={ok:true,result:posted},writes=s.tx.writes.length,original=structuredClone(response);
 const handles=['networks','branches','cash_accounts','finance_categories','money_movements','external_ids','import_runs','business_operations'];
 const a={...actor,superuser:false,roles:['owner'],access:{readableModules:handles,allBranches:false}};
 assert.equal(requiresStoredReceiptReplayAuthorization('WF-38',s.request),true);assert.equal(requiresStoredReceiptReplayAuthorization('WF-38',{networkId:'1'}),false);assert.equal(requiresStoredReceiptReplayAuthorization('WF-09',s.request),false);
 await assert.rejects(()=>authorizeStoredReceiptReplay(s.tx,{...a,allowedActions:[]},'WF-38',s.request,response),{code:'ROLE_FORBIDDEN'});
 for(const missing of handles){const revoked={...a,access:{...a.access,readableModules:handles.filter(x=>x!==missing)}};await assert.rejects(()=>authorizeStoredReceiptReplay(s.tx,revoked,'WF-38',s.request,response),{code:'ROLE_FORBIDDEN'});assert.equal(s.tx.writes.length,writes);}
 await assert.rejects(()=>authorizeStoredReceiptReplay(s.tx,{...a,branches:[]},'WF-38',s.request,response),{code:'BRANCH_FORBIDDEN'});
 await authorizeStoredReceiptReplay(s.tx,a,'WF-38',s.request,response);assert.deepEqual(response,original);assert.equal(s.tx.writes.length,writes);
});
test('category mapping requests NOWAIT row lock and propagates snapshot-drift conflict before writes',async()=>{
 const s=setup([0]),get=s.tx.get.bind(s.tx);let locked=false;
 s.tx.get=async(handle,id,options)=>{if(handle==='finance_categories'){assert.equal(options?.lock,'nowait');locked=true;throw Object.assign(new Error('stale category'),{code:'40001'});}return get(handle,id,options);};
 await assert.rejects(s.preview,{code:'40001'});assert.equal(locked,true);assert.deepEqual(s.tx.writes,[]);
});
test('real PostgreSQL category PATCH committed during verifier cannot pass an old RR revision',{skip:process.env.EPILANIYA_FINANCE_ISOLATED_PG!=='1',timeout:10000},async()=>{
 const target=new URL(process.env.DB_DSN);assert.equal(target.hostname,'127.0.0.1');assert.equal(target.port,'19162');
 const registry={namespaceID:'70',modules:{finance_categories:{moduleID:'71',table:'financial_category_race_records'}}},db=new Database({dsn:process.env.DB_DSN,registry});
 let signal,release;const entered=new Promise(r=>{signal=r;}),allowVerifier=new Promise(r=>{release=r;});
 try{
  await db.pool.query('CREATE TABLE financial_category_race_records(id bigint PRIMARY KEY,rel_module bigint,rel_namespace bigint,revision integer,"values" jsonb,meta jsonb,owned_by bigint,created_at timestamptz,updated_at timestamptz,deleted_at timestamptz)');
  await db.pool.query(`INSERT INTO financial_category_race_records(id,rel_module,rel_namespace,revision,"values",meta,owned_by) VALUES(30,71,70,1,$1::jsonb,'{}'::jsonb,10)`,[JSON.stringify(encode('finance_categories',{network_id:'1',kind:'income',active:true}))]);
  const s=setup([0]),get=s.tx.get.bind(s.tx),query=s.tx.query.bind(s.tx);let categoryLocked=false;
  s.hooks.verifyRefreshSource=async()=>{signal();await allowVerifier;return s.proof();};
  const pending=db.transaction(async real=>{
   // Engine actorContext has already established this RR snapshot before verifier.
   await real.query('SELECT pg_current_snapshot()::text');
   s.tx.query=(sql,args)=>sql.startsWith('SHOW')?real.query(sql,args):sql.startsWith('LOCK TABLE')?real.query('LOCK TABLE financial_category_race_records IN SHARE ROW EXCLUSIVE MODE NOWAIT'):query(sql,args);
   s.tx.get=(handle,id,options)=>{if(handle==='finance_categories'){assert.equal(options?.lock,'nowait');categoryLocked=true;return real.get(handle,id,options);}return get(handle,id,options);};
   return importRefreshedSourceMoney(s.tx,actor,s.request,s.hooks);
  },{actorId:'10',networkId:'1',isolation:'repeatable read'});
  const rejected=assert.rejects(pending,error=>{assert.equal(error.code,'40001');assert.equal(databaseError(error).code,'CONCURRENT_UPDATE');return true;});
  await entered;
  await db.pool.query(`UPDATE financial_category_race_records SET revision=revision+1,"values"=jsonb_set("values",'{active}','[false]'::jsonb) WHERE id=30`);release();await rejected;
  assert.equal(categoryLocked,true);assert.deepEqual(s.tx.writes,[]);
  const fresh=await db.transaction(tx=>tx.get('finance_categories','30'),{networkId:'1'});assert.equal(fresh.revision,2);assert.equal(fresh.active,false);
 }finally{release?.();await db.pool.query('DROP TABLE IF EXISTS financial_category_race_records');await db.close();}
});
