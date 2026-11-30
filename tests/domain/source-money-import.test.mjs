import test from 'node:test';
import assert from 'node:assert/strict';
import {importSourceMoney,verifyFinanceSource,FINANCE_SOURCE_ALLOWED} from '../../modules/domain/imports/source-money-import.mjs';
import {digest,encode} from '../../modules/domain/store.mjs';
import {definitions} from '../../modules/domain/config.mjs';

const sha=FINANCE_SOURCE_ALLOWED['710247'];
const actor={id:'10',networkId:'1',branches:['2'],superuser:true,allowedActions:['WF-38']};
const row=(recordID,fields={})=>({recordID:String(recordID),network_id:'1',revision:1,...fields});
const rub=value=>`${value<0?'-':''}${Math.floor(Math.abs(value)/100)}.${String(Math.abs(value)%100).padStart(2,'0')}`;
function source(excelRow,amount,balance,extra={}){
 const fields={occurred_at_local:excelRow<4?'2020-01-02 10:00:00':'2020-01-02 10:00:01',document_number:null,counterparty:'Пётр Тестов',purpose:amount>0?'Оплата':'Расход',cashbox:'Касса',comment:'Исходный комментарий',author:'Автор Другой',amount_rub:rub(amount),cash_balance_rub:rub(balance),service_or_product:null,...extra};
 return{sourceKind:'yclients_finance_report',sourceIdKind:'synthetic_file_row',sourceKey:digest(['yclients-xls-v1','finance',null,sha,excelRow]),sourceFileSha256:sha,sourceBranchYclientsId:null,excelRow,amountMinor:amount,fields,contentHash:digest(fields),overlapCandidateHash:'b'.repeat(64)};
}
const sources=()=>[source(2,10000,9800),source(3,-5000,-5200,{counterparty:'Поставщик'}),source(4,3000,7800)];
function proof(rows,request){return{ok:true,sourceTenant:'710247',sourceFileSha256:sha,rowCount:rows.length,signedTotalMinor:rows.reduce((s,r)=>s+BigInt(r.amountMinor),0n).toString(),verified:request.rows.map(r=>rows.find(s=>s.sourceKey===r.sourceKey)),ledgerRows:rows.map(r=>({sourceKey:r.sourceKey,excelRow:r.excelRow,amountMinor:r.amountMinor,contentHash:r.contentHash,fields:Object.fromEntries(['occurred_at_local','cashbox','purpose','amount_rub','cash_balance_rub'].map(key=>[key,r.fields[key]]))}))};}
class MemoryTx{
 constructor(){
  this.networkId='1';this.operationId='90';this.registry={namespaceID:'70'};this.counter=1000;this.writes=[];this.locks=[];this.queries=[];this.deleted=[];
  this.data=Object.fromEntries(Object.keys(definitions).map(h=>[h,[]]));
  this.data.networks=[row('1',{active:true,base_currency:'RUB'})];this.data.branches=[row('2',{active:true,code:'YC-710247',timezone:'Europe/Moscow'})];
  this.data.clients=[row('50',{full_name:'Тестов Петр',active:true}),row('51',{full_name:'Автор Другой',active:true})];
  this.data.cash_accounts=[row('20',{branch_id:'2',currency:'RUB',active:false})];
  this.data.finance_categories=[row('30',{kind:'income',active:true}),row('31',{kind:'expense',active:true})];
  this.data.external_ids=[row('40',{source_system:'yclients',source_tenant:'710247',entity_kind:'branches',external_id:'710247',target_module:'branches',target_record_id:'2'})];
  this.data.business_operations=[row('90',{command_code:'WF-38',state:'succeeded'})];
 }
 module(handle){return{moduleID:String(Object.keys(definitions).indexOf(handle)+1),table:`test_${handle}`,fields:definitions[handle].fields.map((f,i)=>({...f,fieldID:String(i+1)}))};}
 async query(sql,args){this.queries.push({sql,args});if(sql.startsWith('SELECT id FROM'))return{rows:this.deleted};
  if(sql.startsWith('SELECT m.*')){const accounts=args[3],keys=args[4],related=new Set(this.data.money_movements.filter(m=>accounts.includes(m.cash_account_id)||accounts.includes(m.destination_account_id)).map(m=>m.source_key));
   const rows=this.data.money_movements.filter(m=>accounts.includes(m.cash_account_id)||accounts.includes(m.destination_account_id)||keys.includes(m.source_key)||related.has(m.source_key)).map(m=>({id:m.recordID,revision:m.revision,meta:{},values:encode('money_movements',m)}));return{rows};}
  return{rows:[]};}
 async lock(key){this.locks.push(key);}
 async get(handle,id){const r=this.data[handle].find(r=>r.recordID===String(id));assert.ok(r,`Missing ${handle}/${id}`);return structuredClone(r);}
 async list(handle,{where={}}={}){return structuredClone(this.data[handle].filter(r=>Object.entries(where).every(([key,value])=>r[key]===value)));}
 async create(handle,fields,options){const record=row(++this.counter,structuredClone(fields));this.data[handle].push(record);this.writes.push({handle,fields:structuredClone(fields),options});return record;}
 async update(handle,id,fields,options){const record=this.data[handle].find(r=>r.recordID===id);assert.equal(record.revision,options.expectedRevision);Object.assign(record,fields,{revision:record.revision+1});this.writes.push({handle,fields,options});return record;}
}
function setup(indices=[0,1,2]){
 const tx=new MemoryTx(),rows=sources();
 const request={mode:'preview',networkId:'1',branchId:'2',sourceTenant:'710247',sourceFileId:'80',sourceFileSha256:sha,rows:indices.map(i=>({sourceKey:rows[i].sourceKey})),accounts:[{sourceName:'Касса',cashAccountId:'20',expectedRevision:1}],categories:[...new Set(indices.map(i=>rows[i].fields.purpose))].map(name=>({sourceName:name,categoryId:name==='Оплата'?'30':'31',expectedRevision:1}))};
 const hooks={verifySource:async(_tx,_actor,r)=>proof(rows,r),verifyBackup:()=>{}};
 const preview=()=>importSourceMoney(tx,actor,request,hooks);
 const apply=async p=>importSourceMoney(tx,actor,{...request,mode:'apply',previewHash:(p??await preview()).previewHash,confirm:true,backupReference:'synthetic-backup'},hooks);
 return{tx,rows,request,hooks,preview,apply};
}
const rejects=(fn,code)=>assert.rejects(fn,{code:`FINANCE_IMPORT_${code}`});

test('preview derives full-file opening and signed total without writes or public source PII',async()=>{
 const{tx,preview}=setup();const p=await preview();
 assert.equal(p.newCount,3);assert.equal(p.matchedClientCount,0);assert.equal(p.signedTotalMinor,'8000');assert.equal(p.sourceTotals.rowCount,3);
 assert.equal(p.accounts[0].openingMinor,'-200');assert.equal(p.accounts[0].openingAt,'2020-01-02T07:00:00.000Z');assert.equal(p.sourceTotals.accounts[0].closingMinor,'7800');assert.deepEqual(tx.writes,[]);
 for(const value of ['Пётр Тестов','Автор Другой','Исходный комментарий'])assert.ok(!JSON.stringify(p).includes(value));
 assert.deepEqual(tx.locks,['import:1:yclients-finance','cash:20']);assert.ok(tx.queries[0].sql.includes('SHARE ROW EXCLUSIVE'));
});
test('apply posts only immutable money, mappings and derived opening; no invented sale or advance',async()=>{
 const{tx,apply}=setup();const p=await apply();assert.equal(p.records.length,3);
 assert.deepEqual([...new Set(tx.writes.map(w=>w.handle))].sort(),['cash_accounts','external_ids','import_runs','money_movements']);
 assert.ok(tx.writes.every(w=>w.options.audit===true));
 const[money,expense]=tx.data.money_movements;assert.equal(money.kind,'receipt');assert.equal(expense.kind,'expense');assert.equal(expense.amount_minor,'5000');
 assert.equal(money.client_id,undefined);assert.equal(expense.client_id,undefined);assert.equal(money.counterparty_name,'Пётр Тестов');assert.equal(money.note,'Исходный комментарий');
 assert.ok(tx.data.money_movements.every(m=>m.affects_client_balance===false&&m.state==='posted'&&m.operation_id==='90'&&!m.sale_id&&!m.expense_id));
 assert.equal(tx.data.cash_accounts[0].opening_balance_minor,'-200');assert.equal(tx.data.cash_accounts[0].active,true);
 const run=tx.data.import_runs[0];assert.equal(p.runId,run.recordID);assert.equal(run.mapping_version,'ordinary-money-v3');assert.equal(run.state,'succeeded');assert.deepEqual(run.source_files,['80']);assert.deepEqual(run.source_checksums_json,{'80':sha});assert.equal(run.counts_json.movements,3);assert.equal(run.approved_by,'10');assert.equal(run.backup_reference,'synthetic-backup');assert.ok(tx.data.external_ids.filter(x=>x.entity_kind==='money_movements').every(x=>x.import_run_id===run.recordID));
});
test('batches continue from the exact same source and fresh revisions; repeated selection creates no money',async()=>{
 const s=setup([0]);await s.apply();s.request.accounts[0].expectedRevision=2;
 s.request.rows=[{sourceKey:s.rows[2].sourceKey}];let p=await s.preview();assert.equal(p.newCount,1);assert.equal(p.accounts[0].initialize,false);await s.apply(p);
 p=await s.preview();assert.equal(p.newCount,0);assert.equal(p.existingCount,1);assert.equal(p.newSignedTotalMinor,'0');const before=s.tx.writes.length;await s.apply(p);assert.equal(s.tx.writes.length,before+1);assert.equal(s.tx.writes.at(-1).handle,'import_runs');assert.equal(s.tx.data.import_runs.at(-1).counts_json.movements,0);
});
test('source money never assigns a client from a name or author',async()=>{
 for(const [name,extra]of [['ТЕСТОВ ПЕТР',[]],['Петр',[row('52',{full_name:'Петр',active:true})]],['Петр Тестов',[row('52',{full_name:'Тестов Пётр',active:true})]],['Никто Здесь',[]]]){
  const s=setup();for(const index of [0,2])s.rows[index]=source(index+2,index?3000:10000,index?7800:9800,{counterparty:name});s.tx.data.clients.push(...extra);
  assert.equal((await s.preview()).matchedClientCount,0);
 }
});
test('numeric counterparty and zero comments preserve source scalars without name matching',async()=>{
 const s=setup([0]);s.rows[0]=source(2,10000,9800,{counterparty:12345,comment:0,author:'Петр Тестов'});
 await s.apply();const record=s.tx.data.money_movements[0];assert.equal(record.counterparty_name,'12345');assert.equal(record.note,'0');assert.equal(record.client_id,undefined);assert.equal(record.source_snapshot_json.source.fields.comment,0);
});
test('all source rows must reconcile, including a corrupt unselected row or duplicate key',async()=>{
 for(const mutate of [s=>{s.rows[1].fields.cash_balance_rub='-51.00';s.rows[1].contentHash=digest(s.rows[1].fields);},s=>s.rows.push(structuredClone(s.rows[0])),s=>{s.rows[1].amountMinor=Number.MAX_SAFE_INTEGER+1;}]){
  const s=setup([0]);mutate(s);await assert.rejects(s.preview);assert.deepEqual(s.tx.writes,[]);
 }
});
test('source changes, wrong file/tenant, nonexact keys and cohort size fail closed',async()=>{
 for(const change of [{sourceTenant:'641454'},{sourceFileSha256:'0'.repeat(64)},{rows:[]},{rows:Array(101).fill({sourceKey:'a'.repeat(64)})},{rows:[{sourceKey:'a'.repeat(64),amountMinor:1}]}]){
  const s=setup();Object.assign(s.request,change);await assert.rejects(s.preview);assert.deepEqual(s.tx.writes,[]);
 }
 const s=setup();s.hooks.verifySource=async()=>({...proof(s.rows,s.request),sourceFileSha256:'0'.repeat(64)});await rejects(s.preview,'SOURCE_INVALID');
});
test('mapping enforces exact purpose, sign, account branch, RUB, revisions and source branch',async()=>{
 for(const mutate of [s=>s.request.categories[0].sourceName='другое',s=>s.tx.data.finance_categories[0].kind='expense',s=>s.tx.data.cash_accounts[0].currency='USD',s=>s.tx.data.cash_accounts[0].branch_id='3',s=>s.tx.data.cash_accounts[0].revision=2,s=>s.tx.data.branches[0].code='YC-other',s=>s.tx.data.branches[0].timezone='']){
  const s=setup();mutate(s);await assert.rejects(s.preview);assert.deepEqual(s.tx.writes,[]);
 }
});
test('preview hash binds account and category lookups',async()=>{
 for(const mutate of [s=>s.tx.data.finance_categories[0].name='Изменённая статья',s=>s.tx.data.branches[0].timezone='UTC']){
  const s=setup(),p=await s.preview();mutate(s);await rejects(()=>s.apply(p),'PREVIEW_STALE');assert.deepEqual(s.tx.writes,[]);
 }
});
test('client names never determine a cash movement or preview identity',async()=>{
 const s=setup(),before=await s.preview();
 s.tx.data.clients.push(row('52',{full_name:'Пётр Тестов',active:true}));
 s.tx.data.clients[0].full_name='Другое Имя';
 const after=await s.preview();
 assert.equal(after.previewHash,before.previewHash);
 assert.equal(after.matchedClientCount,0);
 await s.apply(after);
 assert.ok(s.tx.data.money_movements.every(m=>m.client_id===undefined&&m.affects_client_balance===false));
});

test('backup validation runs before writes and stale or unconfirmed application is refused',async()=>{
 const s=setup(),p=await s.preview();s.hooks.verifyBackup=()=>{throw Object.assign(new Error('backup'),{code:'MIGRATION_BACKUP_INVALID'});};await assert.rejects(()=>s.apply(p),{code:'MIGRATION_BACKUP_INVALID'});assert.deepEqual(s.tx.writes,[]);
 await rejects(()=>importSourceMoney(s.tx,actor,{...s.request,mode:'apply',previewHash:p.previewHash},s.hooks),'APPROVAL_REQUIRED');
});
test('any unrelated, incoming, deleted, other-file or altered existing account fact blocks import',async()=>{
 for(const mutate of [s=>s.tx.data.money_movements.push(row('100',{kind:'receipt',cash_account_id:'20'})),s=>s.tx.data.money_movements.push(row('100',{kind:'transfer',cash_account_id:'21',destination_account_id:'20'})),s=>s.tx.deleted.push({id:'100'}),s=>{s.tx.data.cash_accounts[0].opening_balance_minor='0';}]){
  const s=setup();mutate(s);await assert.rejects(s.preview);assert.deepEqual(s.tx.writes,[]);
 }
 for(const mutate of [s=>s.tx.data.money_movements[0].amount_minor='1',s=>s.tx.data.money_movements[0].source_file_sha256='a'.repeat(64),s=>s.tx.data.money_movements[0].client_id='51',s=>s.tx.data.business_operations[0].command_code='WF-09']){
  const s=setup([0]);await s.apply();s.request.accounts[0].expectedRevision=2;mutate(s);const before=s.tx.writes.length;await rejects(s.preview,'EXISTING_FACT_CONFLICT');assert.equal(s.tx.writes.length,before);
 }
});
test('duplicate movement keys and external mappings cannot be treated as an already imported row',async()=>{
 for(const duplicate of ['money','mapping']){
  const s=setup([0]);await s.apply();s.request.accounts[0].expectedRevision=2;
  if(duplicate==='money')s.tx.data.money_movements.push({...s.tx.data.money_movements[0],recordID:'999'});
  else s.tx.data.external_ids.push({...s.tx.data.external_ids.at(-1),recordID:'999'});
  await rejects(s.preview,'DUPLICATE_SOURCE');
 }
});
test('continuation requires the prior successful import run and exact source checksum',async()=>{
 for(const mutate of [s=>s.tx.data.import_runs[0].state='failed',s=>s.tx.data.import_runs[0].mapping_version='other',s=>s.tx.data.import_runs[0].source_checksums_json['80']='f'.repeat(64),s=>s.tx.data.import_runs[0].source_files=['81'],s=>delete s.tx.data.external_ids.at(-1).import_run_id]){
  const s=setup([0]);await s.apply();s.request.accounts[0].expectedRevision=2;mutate(s);const before=s.tx.writes.length;await rejects(s.preview,'EXISTING_FACT_CONFLICT');assert.equal(s.tx.writes.length,before);
 }
});
test('workflow execute, branch, native reads and provisioned fields are mandatory',async()=>{
 const s=setup();await assert.rejects(()=>importSourceMoney(s.tx,{...actor,allowedActions:[]},s.request,s.hooks),{code:'ROLE_FORBIDDEN'});
 const restricted={...actor,superuser:false,branches:['2'],access:{readableModules:['branches','cash_accounts','finance_categories'],allBranches:false,allEmployees:false}};
 await assert.rejects(()=>importSourceMoney(s.tx,restricted,s.request,s.hooks),{code:'ROLE_FORBIDDEN'});
 await assert.rejects(()=>importSourceMoney(s.tx,{...restricted,branches:[]},s.request,s.hooks),{code:'BRANCH_FORBIDDEN'});
 s.tx.module=()=>({table:'test_records',fields:[]});await rejects(s.preview,'NOT_PROVISIONED');assert.deepEqual(s.tx.writes,[]);
});
test('native attachment verifier binds namespace and rejects non-record or other-owner files before filesystem access',async()=>{
 for(const attachment of [null,{kind:'avatar',rel_owner:'10'},{kind:'record',rel_owner:'11'}]){
  const s=setup();s.tx.query=async(sql,args)=>{assert.match(sql,/compose_attachment.*rel_namespace=\$2.*deleted_at IS NULL FOR SHARE/);assert.deepEqual(args,['80','70']);return{rows:attachment?[attachment]:[]};};
  await rejects(()=>verifyFinanceSource(s.tx,{...actor,superuser:false},s.request),'ATTACHMENT_FORBIDDEN');
 }
});
test('all cash mutexes and sorted NOWAIT account rows precede the NOWAIT table freeze',async()=>{
 const s=setup(),events=[],get=s.tx.get.bind(s.tx),query=s.tx.query.bind(s.tx);
 s.tx.data.cash_accounts.push(row('21',{branch_id:'2',currency:'RUB',active:false}));
 s.rows[2].fields.cashbox='Другая касса';s.rows[2].contentHash=digest(s.rows[2].fields);
 s.request.accounts.unshift({sourceName:'Другая касса',cashAccountId:'21',expectedRevision:1});
 s.tx.lock=async key=>{events.push(key);};
 s.tx.get=async(handle,id,options)=>{if(options?.lock==='nowait'){assert.equal(handle,'cash_accounts');events.push(`row:${id}`);}return get(handle,id);};
 s.tx.query=async(sql,args)=>{if(sql.startsWith('LOCK TABLE')){assert.match(sql,/IN SHARE ROW EXCLUSIVE MODE NOWAIT$/);events.push('freeze');}return query(sql,args);};
 await s.preview();
 assert.deepEqual(events,['import:1:yclients-finance','cash:20','cash:21','row:20','row:21','freeze']);
});
test('NOWAIT account or table conflict escapes before import writes',async()=>{
 for(const target of ['account','table']){
  const s=setup(),get=s.tx.get.bind(s.tx),query=s.tx.query.bind(s.tx);
  s.tx.get=async(handle,id,options)=>{if(target==='account'&&options?.lock==='nowait')throw Object.assign(new Error('busy'),{code:'55P03'});return get(handle,id);};
  s.tx.query=async(sql,args)=>{if(target==='table'&&sql.startsWith('LOCK TABLE'))throw Object.assign(new Error('busy'),{code:'55P03'});return query(sql,args);};
  await assert.rejects(s.preview,{code:'55P03'});assert.deepEqual(s.tx.writes,[]);
 }
});
test('same-second source times are not moved through a daylight-saving gap',async()=>{
 const s=setup();s.tx.data.branches[0].timezone='Europe/Berlin';
 for(const source of s.rows){source.fields.occurred_at_local=source.excelRow<4?'2026-03-29 02:30:00':'2026-03-29 02:30:01';source.contentHash=digest(source.fields);}
 await assert.rejects(s.preview,{code:'SOURCE_TIME_AMBIGUOUS'});assert.deepEqual(s.tx.writes,[]);
});
