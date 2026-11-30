import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {Database} from '../../modules/domain/store.mjs';
import {Engine} from '../../modules/domain/engine.mjs';
import {ROOT,settings,definitions} from '../../modules/domain/config.mjs';
import {clientHandlers,balances} from '../../modules/domain/crm/clients.mjs';
import {financeHandlers} from '../../modules/domain/finance/finance.mjs';
import {operationHandlers} from '../../modules/domain/operations/operations.mjs';
import {seedTest} from '../../scripts/seed-test.mjs';

const enabled=process.env.EPILANIYA_LIVE_TESTS==='1';let db,f;
const handlers={...clientHandlers,...financeHandlers,...operationHandlers};
before(async()=>{if(enabled){db=new Database();f=await seedTest(db);}});
after(async()=>{if(db)await db.close();});
const check=(response,status=200)=>{assert.equal(response.status,status,JSON.stringify(response));return response.body.result;};
// Exercise the real Engine/savepoints/receipts on real PostgreSQL. The outer
// transaction rolls back every record written by each acceptance scenario.
async function rollbackScenario(fn){
 const marker=new Error('acceptance rollback');
 try{await db.transaction(async tx=>{
  const engine=new Engine({transaction:cb=>cb(tx)},handlers);
  const run=(code,request,key=randomUUID())=>engine.execute(code,f.adminId,{networkId:f.networkId,...request},key);
  await fn({tx,run});throw marker;
 },{actorId:f.adminId,networkId:f.networkId});}catch(error){if(error!==marker)throw error;}
}
const client=async run=>check(await run('WF-01',{fullName:'TEST operations '+randomUUID(),sourceId:f.channelId})).client;

test('rules deduplicate categories and tasks; scheduled action executes once and completed jobs stay completed',{skip:!enabled},()=>rollbackScenario(async({tx,run})=>{
 const c=await client(run),category=await tx.create('client_categories',{code:randomUUID(),name:'TEST category',active:true});
 const rule=await tx.create('automation_rules',{policy_key:randomUUID(),version:'1',publication_state:'published',effective_from:'2020-01-01T00:00:00.000Z',name:'TEST rule task',kind:'category',conditions_json:{field:'active',op:'eq',value:true},schedule_json:{},action_codes_json:['create_task'],category_id:category.recordID,cooldown_minutes:'1000000',assignment_json:{}});
 const first=check(await run('WF-13',{clientId:c.recordID}));assert.equal(first.categoriesAdded,1);assert.equal(first.tasksCreated,1);
 const again=check(await run('WF-13',{clientId:c.recordID}));assert.equal(again.categoriesAdded,0);assert.equal(again.tasksCreated,0);
 assert.equal((await tx.list('client_category_links',{where:{client_id:c.recordID,rule_id:rule.recordID}})).filter(x=>!x.revoked_at).length,1);
 const request={entityKind:'clients',recordId:c.recordID,actionCode:'create_task',dueAt:new Date(Date.now()+3600000).toISOString(),dedupeKey:'TEST schedule '+randomUUID(),payload:{title:'TEST scheduled once'}};
 const scheduled=check(await run('WF-14',request));const duplicate=check(await run('WF-14',request));assert.equal(duplicate.action.recordID,scheduled.action.recordID);assert.equal(duplicate.duplicate,true);
 await tx.update('scheduled_actions',scheduled.action.recordID,{due_at:new Date(Date.now()-1000).toISOString()});
 const executed=check(await run('WF-15',{actionId:scheduled.action.recordID}));assert.deepEqual(executed.processed,[{id:scheduled.action.recordID,state:'done'}]);
 assert.deepEqual(check(await run('WF-15',{actionId:scheduled.action.recordID})).processed,[]);
 assert.equal((await tx.list('sales_tasks',{where:{dedupe_key:request.dedupeKey}})).length,1);
 const job=await tx.get('scheduled_actions',scheduled.action.recordID);assert.equal(job.state,'done');assert.equal(job.attempts,'1');assert.ok(job.lease_until==null,'Completed action retains a lease');
 await tx.update('clients',c.recordID,{active:false});assert.equal(check(await run('WF-13',{clientId:c.recordID})).categoriesRevoked,1);
 assert.equal((await tx.list('client_category_links',{where:{client_id:c.recordID,rule_id:rule.recordID}})).filter(x=>!x.revoked_at).length,0);
}));

test('first source survives ordinary updates; explicit correction preserves evidence and correlated audit',{skip:!enabled},()=>rollbackScenario(async({tx,run})=>{
 const c=await client(run),first=await tx.get('clients',c.recordID);
 check(await run('WF-01',{clientId:c.recordID,fullName:'TEST renamed',sourceId:f.laterChannelId}));
 assert.equal((await tx.get('clients',c.recordID)).first_source_id,f.channelId);
 const raw='  Тестовый источник '+randomUUID()+'  ';
 const unresolved=await run('WF-16',{mode:'resolve',sourceSystem:'test',rawKey:raw});assert.equal(unresolved.body.error.code,'SOURCE_UNMAPPED');
 const noReason=await run('WF-16',{mode:'correct',sourceSystem:'test',rawKey:raw,channelId:f.laterChannelId,clientId:c.recordID});assert.equal(noReason.body.error.code,'REASON_REQUIRED');
 assert.equal((await tx.get('clients',c.recordID)).first_touchpoint_id,first.first_touchpoint_id);
 const reason='TEST explicit source evidence';const corrected=await run('WF-16',{mode:'correct',sourceSystem:'test',rawKey:raw,channelId:f.laterChannelId,clientId:c.recordID,reason});check(corrected);
 const current=await tx.get('clients',c.recordID);assert.equal(current.first_source_id,f.laterChannelId);assert.notEqual(current.first_touchpoint_id,first.first_touchpoint_id);
 const evidence=await tx.get('touchpoints',current.first_touchpoint_id);assert.equal(evidence.raw_source,raw);assert.equal(evidence.evidence_json.reason,reason);assert.equal(evidence.evidence_json.correctedBy,f.adminId);
 assert.equal(check(await run('WF-16',{mode:'resolve',sourceSystem:'test',rawKey:raw.trim().toLocaleUpperCase('ru')})).channelId,f.laterChannelId);
 const audit=await tx.list('audit_events',{where:{operation_id:corrected.body.operationId}});
 assert.ok(audit.some(x=>x.entity_kind==='clients'&&x.before_json.first_source_id===f.channelId&&x.after_json.first_source_id===f.laterChannelId));
 assert.ok(audit.some(x=>x.action_code==='WF-16'&&x.reason===reason));
}));

test('policy publication rejects incomplete and overlapping versions; valid adjacent versions produce releases',{skip:!enabled},()=>rollbackScenario(async({tx,run})=>{
 const key=randomUUID(),draft=await tx.create('sales_policies',{policy_key:key,version:'1',publication_state:'draft',name:'TEST policy'});
 const incomplete=await run('WF-24',{module:'sales_policies',recordId:draft.recordID,effectiveFrom:'2030-01-01T00:00:00.000Z'});assert.equal(incomplete.status,422);assert.equal(incomplete.body.error.code,'INCOMPLETE_POLICY');assert.equal((await tx.get('sales_policies',draft.recordID)).publication_state,'draft');
 const template=await tx.get('sales_policies',f.salesPolicyId);const details=Object.fromEntries(definitions.sales_policies.fields.filter(x=>x.required_on_publish&&!['effective_from'].includes(x.name)).map(x=>[x.name,template[x.name]]));
 await tx.update('sales_policies',draft.recordID,{...details,effective_from:'2030-01-01T00:00:00.000Z',effective_to:'2031-01-01T00:00:00.000Z'});
 const published=check(await run('WF-24',{module:'sales_policies',recordId:draft.recordID}));assert.equal(published.policy.publication_state,'published');assert.equal(published.policy.published_by,f.adminId);assert.match(published.policy.content_hash,/^[a-f0-9]{64}$/);assert.equal(published.release.checksums_json.content,published.policy.content_hash);
 const immutable=await run('WF-24',{module:'sales_policies',recordId:draft.recordID});assert.equal(immutable.body.error.code,'POLICY_IMMUTABLE');
 const next=await tx.create('sales_policies',{...details,policy_key:key,version:'2',publication_state:'draft',name:'TEST policy v2',effective_from:'2030-06-01T00:00:00.000Z'});
 const overlap=await run('WF-24',{module:'sales_policies',recordId:next.recordID});assert.equal(overlap.body.error.code,'POLICY_PERIOD_OVERLAP');assert.equal((await tx.get('sales_policies',next.recordID)).publication_state,'draft');
 const adjacent=check(await run('WF-24',{module:'sales_policies',recordId:next.recordID,effectiveFrom:'2031-01-01T00:00:00.000Z'}));assert.equal(adjacent.policy.version,'2');assert.equal(adjacent.policy.effective_from,published.policy.effective_to);
}));

test('duplicate preview and merge retain payments and one metric row; stale preview leaves source records unchanged',{skip:!enabled},()=>rollbackScenario(async({tx,run})=>{
 const a=await client(run),b=await client(run),contact='test-'+randomUUID()+'@epilaniya.local';
 for(const c of [a,b])await tx.create('client_contacts',{client_id:c.recordID,kind:'email',raw_value:contact,normalized_value:contact,is_primary:true,active:true});
 const first=check(await run('WF-09',{clientId:a.recordID,cashAccountId:f.accountA,categoryId:f.incomeCategoryId,amountMinor:'10000'}));
 const second=check(await run('WF-09',{clientId:b.recordID,cashAccountId:f.accountB,categoryId:f.incomeCategoryId,amountMinor:'7000'}));
 const candidates=check(await run('WF-26',{mode:'scan'})).candidates;const candidate=candidates.find(x=>x.client_ids.includes(a.recordID)&&x.client_ids.includes(b.recordID));assert.ok(candidate);
 const input={caseId:candidate.recordID,canonicalClientId:a.recordID};const preview=check(await run('WF-26',{mode:'preview',...input}));assert.equal(preview.paidBeforeMinor,'17000');assert.equal((await tx.get('money_movements',second.movement.recordID)).client_id,b.recordID);
 const stale=await run('WF-26',{mode:'merge',...input,previewHash:'invalid',confirm:true,reason:'TEST stale preview'});assert.equal(stale.status,409);assert.equal(stale.body.error.code,'MERGE_PREVIEW_CHANGED');assert.equal((await tx.get('money_movements',second.movement.recordID)).client_id,b.recordID);
 const merged=check(await run('WF-26',{mode:'merge',...input,previewHash:preview.previewHash,confirm:true,reason:'TEST confirmed duplicate merge'}));assert.equal(merged.case.state,'merged');
 for(const payment of [first,second])assert.equal((await tx.get('money_movements',payment.movement.recordID)).client_id,a.recordID);
 const before=10000n+7000n,after=await balances(tx,a.recordID);assert.equal(after.paid,before);assert.equal(after.credit,before);assert.equal(after.outstanding,0n);
 assert.equal((await tx.get('clients',b.recordID)).active,false);assert.equal((await tx.get('clients',b.recordID)).merged_into_id,a.recordID);
 const metrics=await tx.list('client_metrics',{where:{client_id:a.recordID}});assert.equal(metrics.length,1);assert.equal(metrics[0].paid_minor,'17000');assert.equal((await tx.list('client_metrics',{where:{client_id:b.recordID}})).length,0);
 assert.equal((await tx.list('external_ids',{where:{source_system:'epilaniya-merge',external_id:b.recordID}})).length,1);
}));

async function nativeAttachment(records){
 const bearer=JSON.parse(fs.readFileSync(path.join(ROOT,'.runtime/admin-token.json'),'utf8')).access_token;
 const content=JSON.stringify(records),form=new FormData();form.set('fieldName','source_files');form.set('upload',new Blob([content],{type:'application/json'}),'test-operations-import.json');
 const response=await fetch(settings().corteza+`/api/compose/namespace/${db.registry.namespaceID}/module/${db.registry.modules.import_runs.moduleID}/record/attachment`,{method:'POST',headers:{authorization:'Bearer '+bearer,accept:'application/json'},body:form});
 const body=await response.json();assert.ok(!body.error,JSON.stringify(body));const attachment=body.response;
 return{id:attachment.attachmentID,checksum:createHash('sha256').update(content).digest('hex'),remove:async()=>{const response=await fetch(settings().corteza+`/api/compose/namespace/${db.registry.namespaceID}/attachment/record/${attachment.attachmentID}`,{method:'DELETE',headers:{authorization:'Bearer '+bearer,accept:'application/json'}});assert.ok(!(await response.json()).error,'Could not delete isolated native import fixture');}};
}
test('import preview is non-destructive, confirmed apply imports once, and retry recognizes external IDs',{skip:!enabled},async()=>{
 const records=[{module:'clients',externalId:randomUUID(),data:{full_name:'TEST import client',active:true}},{module:'channels',externalId:randomUUID(),data:{code:randomUUID(),name:'TEST import channel',is_direct:false,is_unknown:false,active:true}}];
 const attachment=await nativeAttachment(records);
 try{await rollbackScenario(async({tx,run})=>{
  const input={sourceSystem:'test',sourceTenant:randomUUID(),records,sourceFileIds:[attachment.id],checksums:{[attachment.id]:attachment.checksum},mappingVersion:'test/v1'};
  const badChecksum=await run('WF-27',{...input,mode:'preview',checksums:{[attachment.id]:'0'.repeat(64)}});assert.equal(badChecksum.status,409);assert.equal(badChecksum.body.error.code,'IMPORT_CHECKSUM_MISMATCH');
  const preview=check(await run('WF-27',{mode:'preview',...input}));assert.deepEqual(preview.issues,[]);assert.equal(preview.inserted,0);assert.equal((await tx.list('external_ids',{where:{source_tenant:input.sourceTenant}})).length,0);
  const rejected=await run('WF-27',{mode:'apply',...input,previewHash:preview.previewHash,confirm:true});assert.equal(rejected.body.error.code,'IMPORT_APPROVAL_REQUIRED');
  const apply={mode:'apply',...input,previewHash:preview.previewHash,confirm:true,backupReference:'TEST rollback transaction; no persistent business changes'};const key=randomUUID();const one=await run('WF-27',apply,key);assert.equal(check(one).inserted,2);
  const replay=await run('WF-27',apply,key);assert.equal(replay.replayed,true);assert.equal(replay.body.operationId,one.body.operationId);
  const stale=await run('WF-27',apply);assert.equal(stale.status,409);assert.equal(stale.body.error.code,'IMPORT_PREVIEW_CHANGED');
  const refreshed=check(await run('WF-27',{mode:'preview',...input}));assert.equal(refreshed.skipped,2);
  const again=check(await run('WF-27',{...apply,previewHash:refreshed.previewHash}));assert.equal(again.inserted,0);assert.equal(again.skipped,2);
  const external=await tx.list('external_ids',{where:{source_tenant:input.sourceTenant}});assert.equal(external.length,2);for(const link of external)assert.ok(await tx.get(link.target_module,link.target_record_id));
  const persisted=await tx.get('import_runs',one.body.result.run.recordID);assert.deepEqual(persisted.source_files,[attachment.id]);assert.equal(persisted.source_checksums_json[attachment.id],attachment.checksum);
 });}finally{await attachment.remove();}
});

test('WF-27 imports isolated branch, service and offer links and refuses an unbound packet',{skip:!enabled},async()=>{
 const branchSource=await db.transaction(tx=>tx.get('branches',f.branchA),{actorId:f.adminId,networkId:f.networkId});
 const tenant=randomUUID();
 const branchRows=[{module:'branches',externalId:randomUUID(),data:{code:'TEST_YC_'+randomUUID(),name:'TEST imported branch',city_id:branchSource.city_id,address:'TEST address',timezone:'UTC',opening_hours_json:{},active:false}}];
 const serviceRows=[{module:'services',externalId:randomUUID(),data:{code:'TEST_YC_'+randomUUID(),name:'TEST imported service',base_price_minor:'100',duration_minutes:'30',requires_resource:false,is_promotion:false,for_new_clients:false,active:false}}];
 const files=[await nativeAttachment(branchRows),await nativeAttachment(serviceRows)];
 try{await rollbackScenario(async({tx,run})=>{
  const apply=async(rows,file)=>{
   const request={sourceSystem:'test',sourceTenant:tenant,records:rows,sourceFileIds:[file.id],checksums:{[file.id]:file.checksum},mappingVersion:'test/catalog-v1'};
   const preview=check(await run('WF-27',{...request,mode:'preview'}));assert.deepEqual(preview.issues,[]);
   return check(await run('WF-27',{...request,mode:'apply',previewHash:preview.previewHash,confirm:true,backupReference:'TEST rollback transaction'}));
  };
  const unbound=await run('WF-27',{sourceSystem:'test',sourceTenant:tenant,records:serviceRows,sourceFileIds:[files[0].id],checksums:{[files[0].id]:files[0].checksum},mappingVersion:'test/catalog-v1',mode:'preview'});
  assert.equal(unbound.body.error.code,'IMPORT_PACKET_NOT_ATTACHED');
  const branchResult=await apply(branchRows,files[0]);
  const serviceResult=await apply(serviceRows,files[1]);
  const branchId=(await tx.list('external_ids',{where:{source_tenant:tenant,entity_kind:'branches'}}))[0].target_record_id;
  const serviceId=(await tx.list('external_ids',{where:{source_tenant:tenant,entity_kind:'services'}}))[0].target_record_id;
  assert.equal(branchResult.inserted,1);assert.equal(serviceResult.inserted,1);
  const offerRows=[{module:'service_offers',externalId:`${branchRows[0].externalId}:${serviceRows[0].externalId}`,data:{service_id:serviceId,branch_id:branchId,price_minor:'100',duration_minutes:'30',online_available:false,active:false}}];
  const offerFile=await nativeAttachment(offerRows);files.push(offerFile);
  assert.equal((await apply(offerRows,offerFile)).inserted,1);
  const offer=(await tx.list('service_offers',{where:{service_id:serviceId,branch_id:branchId}}))[0];
  assert.equal(offer.price_minor,'100');assert.equal(offer.active,false);assert.equal(offer.online_available,false);
 });}finally{for(const file of files)await file.remove();}
});

test('reapplying employee branch assignments is safe, preserves one active assignment, and stale revision is rejected',{skip:!enabled},()=>rollbackScenario(async({tx,run})=>{
 const source=await tx.get('employees',f.employeeId),branch={branchId:f.branchA,validFrom:'2020-01-01',canReceiveVisits:false};
 // No linked Corteza user: this tests assignment transactions without mutating
 // real memberships/contextual roles outside the rolled-back transaction.
 const created=check(await run('WF-29',{employee:{full_name:'TEST assignment '+randomUUID(),position_id:source.position_id,status:'active'},branches:[branch]}));
 const input={employeeId:created.employee.recordID,expectedRevision:created.employee.revision,branches:[branch]};const key=randomUUID();
 const repeated=check(await run('WF-29',input,key));assert.equal(repeated.employee.recordID,created.employee.recordID);assert.equal((await run('WF-29',input,key)).replayed,true);
 const assignments=await tx.list('employee_branches',{where:{employee_id:created.employee.recordID,active:'true'}});assert.equal(assignments.length,1);assert.equal(assignments[0].branch_id,f.branchA);assert.equal(assignments[0].can_receive_visits,false);
 const stale=await run('WF-29',{...input,branches:[]});assert.equal(stale.body.error.code,'REVISION_CONFLICT');assert.equal((await tx.list('employee_branches',{where:{employee_id:created.employee.recordID,active:'true'}})).length,1);
 check(await run('WF-29',{employeeId:created.employee.recordID,expectedRevision:repeated.employee.revision,branches:[]}));assert.equal((await tx.list('employee_branches',{where:{employee_id:created.employee.recordID,active:'true'}})).length,0);
}));
