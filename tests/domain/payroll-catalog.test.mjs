import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createPayrollCatalogImporter,importPayrollCatalog,PROFILE,FORMAT} from '../../modules/domain/payroll/payroll-catalog.mjs';

// Synthetic source identities only. No providers or production files are read.
const sha=v=>createHash('sha256').update(v).digest('hex');
const row=(recordID,data)=>({recordID,revision:1,network_id:'1',...structuredClone(data)});
const packet=()=>({format:FORMAT,sourceSystem:'yclients',capturedAt:'2026-10-30T10:00:00Z',sourceHash:sha('synthetic capture'),items:[
 {sourceTenant:'200',branchId:'20',kind:'service',sourceItemId:'300',sourceCategoryId:'400',targetRecordId:'30',aliasId:'42'},
 {sourceTenant:'200',branchId:'20',kind:'goods',sourceItemId:'301',sourceCategoryId:'401',targetRecordId:'31',aliasId:'43'},
]});
function fixture(){
 const database={branches:[row('20',{active:true})],services:[row('30',{active:true})],retail_items:[row('31',{active:true,branch_ids:['20']})],service_offers:[row('32',{service_id:'30',branch_id:'20',active:true})],import_runs:[],external_ids:[
  row('41',{source_system:'yclients',source_tenant:'epilaniya-catalog-20260925',entity_kind:'branches',external_id:'200',target_module:'branches',target_record_id:'20'}),
  row('42',{source_system:'yclients',source_tenant:'200',entity_kind:'services',external_id:'300',target_module:'services',target_record_id:'30'}),
  row('43',{source_system:'yclients',source_tenant:'200',entity_kind:'retail_items',external_id:'301',target_module:'retail_items',target_record_id:'31'}),
 ]};
 const writes=[],backups=[],files=[],locks=[];let sequence=1000;
 const actor={id:'10',networkId:'1',allowedActions:['WF-27'],branches:['20'],access:{allBranches:false},superuser:false};
 const request={networkId:'1',profile:PROFILE,sourceSystem:'yclients',mode:'preview',packet:packet(),sourceFileIds:['90'],checksums:{},backupReference:'synthetic-backup'};let storedBytes;
 const sync=()=>{storedBytes=JSON.stringify(request.packet);request.checksums['90']=sha(storedBytes);};sync();
 const tx={networkId:'1',operationId:'99',
  async list(handle,{where,limit}){assert.ok(database[handle],handle);return structuredClone(database[handle].filter(r=>Object.entries(where).every(([k,v])=>r[k]===v)).slice(0,limit));},
  async get(handle,id){assert.ok(database[handle],handle);return structuredClone(database[handle].find(r=>r.recordID===id)??null);},
  async lock(k){locks.push(k);},
  async create(handle,data,options){assert.ok(['external_ids','import_runs'].includes(handle),'metadata only');assert.equal(options.audit,true);const r=row(String(++sequence),data);database[handle].push(r);writes.push({handle,data:structuredClone(data)});return structuredClone(r);},
 };
 const deps={
  async verifyPacket(_tx,who,r,{packet:p,privateImportRequired}){assert.equal(privateImportRequired,true);assert.equal(who.id,actor.id);assert.equal(JSON.stringify(p),storedBytes,'exact attached packet');assert.equal(r.checksums['90'],sha(storedBytes),'original bytes');files.push(r.sourceFileIds);return{files:[{id:'90',sha256:sha(storedBytes)}]};},
  async verifyBackup(reference){assert.equal(reference,'synthetic-backup');backups.push(reference);},
  requireRecord(who,r){assert.equal(r.network_id,who.networkId);if(r.branch_id)assert.ok(who.branches.includes(r.branch_id),'branch ACL');},
  requireBranch(who,id){assert.ok(who.branches.includes(id),'branch ACL');},
 };
 const importer=createPayrollCatalogImporter(deps),preview=()=>importer(tx,actor,request);
 const apply=async(previewHash)=>(importer(tx,actor,{...request,mode:'apply',confirm:true,previewHash:previewHash??(await preview()).previewHash}));
 const change=fn=>{fn(request.packet);sync();};
 const globalService=()=>{
  database.external_ids[1].source_tenant='epilaniya-catalog-20260925';
  database.external_ids.push(row('44',{source_system:'yclients',source_tenant:'epilaniya-catalog-20260925',entity_kind:'service_offers',external_id:'200:300',target_module:'service_offers',target_record_id:'32'}));
 };
 return{database,writes,backups,files,locks,actor,request,tx,deps,importer,preview,apply,change,globalService};
}

test('exports the exact profile and a default importer; preview checks protected original files without writes',async()=>{
 assert.equal(PROFILE,'yclients-payroll-catalog-v1');assert.equal(FORMAT,'epilaniya.yclients-payroll-catalog.v1');assert.equal(typeof importPayrollCatalog,'function');
 const f=fixture(),r=await f.preview();assert.equal(r.ready,true);assert.equal(r.catalogEligible,true);assert.equal(r.applyReady,true);assert.deepEqual(r.counts,{items:2,services:1,goods:1,categories:2});assert.equal(r.run,null);assert.equal(f.writes.length,0);assert.equal(f.backups.length,0);assert.equal(f.files.length,1);
});

test('apply only creates audited category aliases and an import manifest; exact repeat skips aliases',async()=>{
 const f=fixture(),before=structuredClone(f.database),r=await f.apply();assert.equal(r.inserted,2);assert.equal(f.backups.length,1);
 const aliases=f.database.external_ids.slice(3);assert.deepEqual(aliases.map(a=>[a.source_tenant,a.entity_kind,a.external_id,a.target_module,a.target_record_id]),[
  ['200','payroll_service_categories','300:400','services','30'],['200','payroll_goods_categories','301:401','retail_items','31'],
 ]);assert.ok(aliases.every(a=>a.import_run_id===r.run.recordID));assert.equal(r.run.counts_json.sourcePacketHash,f.request.packet.sourceHash);
 for(const h of ['branches','services','service_offers','retail_items'])assert.deepEqual(f.database[h],before[h]);
 const repeat=await f.apply();assert.equal(repeat.inserted,0);assert.equal(repeat.skipped,2);assert.equal(f.database.external_ids.length,5);
});

test('known global catalog needs both exact branch offer and its branch:item alias',async()=>{
 const f=fixture();f.globalService();assert.equal((await f.preview()).ready,true);
 for(const mutate of [f=>f.database.external_ids.pop(),f=>{f.database.external_ids.at(-1).external_id='201:300';},f=>{f.database.external_ids.at(-1).target_record_id='999';},f=>{f.database.service_offers[0].branch_id='21';},f=>{f.database.external_ids[1].source_tenant='unproven-global';}]){
  const g=fixture();g.globalService();mutate(g);assert.equal((await g.preview()).ready,false);assert.equal(g.writes.length,0);
 }
});

test('global goods aliases have no established source contract and are rejected',async()=>{
 const f=fixture();f.database.external_ids[2].source_tenant='epilaniya-catalog-20260925';const r=await f.preview();assert.equal(r.ready,false);assert.ok(r.issues.some(i=>i.kind==='goods'&&i.code==='PAYROLL_CATALOG_ITEM_UNMAPPED'));await assert.rejects(f.apply(r.previewHash),e=>e.code==='IMPORT_HAS_ISSUES');assert.equal(f.writes.length,0);
});

test('captured numeric group requires its own exact branch offer alias',async()=>{
 const f=fixture();f.globalService();
 for(const a of f.database.external_ids.filter(a=>['42','44'].includes(a.recordID)))a.source_tenant='624783';
 assert.equal((await f.preview()).ready,true);
 f.database.external_ids.at(-1).source_tenant='epilaniya-catalog-20260925';
 assert.equal((await f.preview()).ready,false);
});

test('an explicit exact offer ID can add a missing alias without changing catalog records',async()=>{
 const f=fixture();f.database.external_ids[1].source_tenant='624783';
 f.change(p=>{p.items[0].offerRecordId='32';});
 const before=structuredClone(f.database.service_offers),p=await f.preview();assert.equal(p.ready,true);
 await f.apply(p.previewHash);
 assert.deepEqual(f.database.service_offers,before);
 const mappings=f.database.external_ids.filter(a=>a.entity_kind==='service_offers');
 assert.equal(mappings.length,1);assert.equal(mappings[0].source_tenant,'624783');assert.equal(mappings[0].external_id,'200:300');assert.equal(mappings[0].target_record_id,'32');
 await f.apply();assert.equal(f.database.external_ids.filter(a=>a.entity_kind==='service_offers').length,1);
 for(const mutate of [f=>f.change(p=>{p.items[0].offerRecordId='99';}),f=>{f.database.external_ids.push(row('44',{source_system:'yclients',source_tenant:'624783',entity_kind:'service_offers',external_id:'201:300',target_module:'service_offers',target_record_id:'32'}));}]){
  const g=fixture();g.database.external_ids[1].source_tenant='624783';g.change(p=>{p.items[0].offerRecordId='32';});mutate(g);assert.equal((await g.preview()).ready,false);assert.equal(g.writes.length,0);
 }
});

test('selected item alias must exactly match source item, tenant, kind and native target',async()=>{
 for(const mutate of [f=>{f.database.external_ids[1].source_system='other';},f=>{f.database.external_ids[1].source_tenant='201';},f=>{f.database.external_ids[1].external_id='999';},f=>{f.database.external_ids[1].entity_kind='retail_items';},f=>{f.database.external_ids[1].target_module='retail_items';},f=>{f.database.external_ids[1].target_record_id='999';},f=>{f.database.services=[];}]){
  const f=fixture();mutate(f);const r=await f.preview();assert.equal(r.ready,false);assert.ok(r.issues.some(i=>i.code==='PAYROLL_CATALOG_ITEM_UNMAPPED'));await assert.rejects(f.apply(r.previewHash),e=>e.code==='IMPORT_HAS_ISSUES');assert.equal(f.writes.length,0);
 }
});

test('branch mapping, service offer and goods membership are required',async()=>{
 for(const mutate of [f=>{f.database.external_ids[0].external_id='201';},f=>{f.database.external_ids[0].target_record_id='21';},f=>{f.database.branches[0].active=false;},f=>{f.database.service_offers=[];},f=>{f.database.retail_items[0].branch_ids=[];}]){
  const f=fixture();mutate(f);assert.equal((await f.preview()).ready,false);assert.equal(f.writes.length,0);
 }
});

test('duplicate aliases, duplicate offers and multiple packet categories for one item fail closed',async()=>{
 for(const mutate of [f=>{f.database.external_ids.push({...f.database.external_ids[1],recordID:'80'});},f=>{f.database.external_ids.push({...f.database.external_ids[0],recordID:'80'});},f=>{f.database.service_offers.push({...f.database.service_offers[0],recordID:'80'});},f=>f.change(p=>p.items.push({...p.items[0],sourceCategoryId:'999'})),f=>f.change(p=>p.items.push({...p.items[0]}))]){
  const f=fixture();mutate(f);const r=await f.preview();assert.equal(r.ready,false);await assert.rejects(f.apply(r.previewHash),e=>e.code==='IMPORT_HAS_ISSUES');assert.equal(f.writes.length,0);
 }
});

test('existing category conflicts never reassign or overwrite the mapping',async()=>{
 for(const mutate of [f=>{f.database.external_ids.at(-2).external_id='300:999';},f=>{f.database.external_ids.at(-2).target_record_id='999';},f=>{f.database.external_ids.push({...f.database.external_ids.at(-2),recordID:'80'});}]){
  const f=fixture();await f.apply();mutate(f);const before=structuredClone(f.database),r=await f.preview();assert.equal(r.ready,false);assert.ok(r.conflicts.some(i=>i.code==='PAYROLL_CATALOG_CATEGORY_CONFLICT'));await assert.rejects(f.apply(r.previewHash),e=>e.code==='IMPORT_HAS_ISSUES');assert.deepEqual(f.database,before);
 }
});

test('preview binds source bytes, actor, permissions, branch, target, alias and offer revisions',async()=>{
 for(const mutate of [f=>{f.actor.id='11';},f=>{f.actor.access.allBranches=true;},f=>{f.actor.superuser=true;},f=>{f.database.branches[0].revision++;},f=>{f.database.services[0].revision++;},f=>{f.database.external_ids[1].revision++;},f=>{f.database.service_offers[0].revision++;},f=>f.change(p=>{p.items[0].sourceCategoryId='999';})]){
  const f=fixture(),old=(await f.preview()).previewHash;mutate(f);await assert.rejects(f.apply(old),e=>e.code==='IMPORT_PREVIEW_CHANGED');assert.equal(f.writes.length,0);assert.equal(f.backups.length,0);
 }
});

test('network and branch ACL, workflow permission, original packet ownership and verified backup are mandatory',async()=>{
 for(const mutate of [f=>{f.actor.networkId='2';},f=>{f.actor.allowedActions=[];},f=>{f.actor.branches=[];},f=>{f.database.services[0].network_id='2';},f=>{f.deps.verifyPacket=async()=>{throw Error('wrong attachment owner');};},f=>{f.deps.requireBranch=undefined;}]){
  const f=fixture();mutate(f);await assert.rejects(f.preview());assert.equal(f.writes.length,0);
 }
 const f=fixture();f.deps.verifyBackup=async()=>{throw Error('invalid backup');};await assert.rejects(f.apply());assert.equal(f.writes.length,0);
 const g=fixture();g.tx.operationId=null;await assert.rejects(g.apply(),e=>e.code==='OPERATION_REQUIRED');assert.equal(g.writes.length,0);
});

test('strict numeric string identities, ISO timestamps, checksums and confirmation are validated',async()=>{
 for(const change of [p=>{p.items[0].sourceCategoryId=400;},p=>{p.items[0].sourceTenant='624783-group';},p=>{p.items[0].sourceItemId='0300';},p=>{p.items[0].aliasId='0';},p=>{p.capturedAt='2026-02-30T00:00:00Z';},p=>{p.sourceHash='not-a-hash';},p=>{p.items=[];}]){
  const f=fixture();f.change(change);await assert.rejects(f.preview(),e=>e.code?.startsWith('PAYROLL_CATALOG_'));assert.equal(f.writes.length,0);
 }
 const f=fixture();f.request.checksums={};await assert.rejects(f.preview(),e=>e.code==='IMPORT_CHECKSUM_REQUIRED');
 const g=fixture(),previewHash=(await g.preview()).previewHash;await assert.rejects(g.importer(g.tx,g.actor,{...g.request,mode:'apply',previewHash}),e=>e.code==='IMPORT_APPROVAL_REQUIRED');
});

test('backup-free inventory needs a fresh preview after selecting a backup',async()=>{
 const f=fixture();delete f.request.backupReference;const r=await f.preview();assert.equal(r.ready,true);assert.equal(r.applyReady,false);
 f.request.backupReference='synthetic-backup';await assert.rejects(f.apply(r.previewHash),e=>e.code==='IMPORT_PREVIEW_CHANGED');assert.equal(f.writes.length,0);await f.apply();
});
