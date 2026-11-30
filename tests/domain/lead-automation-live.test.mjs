import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { Database } from '../../modules/domain/store.mjs';
import { ROOT } from '../../modules/domain/config.mjs';
import { actorContext } from '../../modules/domain/access/auth.mjs';
import { readIncomingLeadRules, saveIncomingLeadRules, applyIncomingLeadRules } from '../../modules/domain/crm/lead-message-rules.mjs';
import { saveSalesTask } from '../../modules/domain/crm/sales-tasks.mjs';
import { createAdapterRegistry, createIntegrationQueue, integrationTransaction } from '../../modules/integrations/index.mjs';
import { configuredConnection } from '../integrations/fixtures.mjs';
import { integrationHandlers } from '../../modules/integrations/workflows.mjs';
const live=process.env.EPILANIYA_LIVE_TESTS==='1';
test('native DAL incoming configuration, task relation and completion persist in a rollback-isolated transaction',{skip:!live},async()=>{
 const fixture=JSON.parse(fs.readFileSync(ROOT+'/.runtime/test-fixture.json'));
 const operator=JSON.parse(fs.readFileSync(ROOT+'/.runtime/frontend-operator.json'));
 assert.equal(operator.testOnly,true);
 const db=new Database();const rollback=new Error('intentional rollback');let checked=false;
 try{
  await assert.rejects(()=>db.transaction(async tx=>{
   const actor=await actorContext(tx,String(operator.userId??operator.userID??operator.id),fixture.networkId);actor.allowedActions=['WF-13','WF-24'];
   const stages=await tx.list('lifecycle_states',{where:{entity_kind:'lead',active:'true'},limit:100});const from=stages.find(s=>s.is_initial),to=stages.find(s=>!s.is_terminal&&s.recordID!==from.recordID);
   const client=await tx.create('clients',{full_name:'TEST isolated task automation',active:true});
   const lead=await tx.create('leads',{client_id:client.recordID,branch_id:fixture.branchA,stage_id:from.recordID,source_id:fixture.channelId,origin:'admin'});
   const snapshot=await readIncomingLeadRules(tx,actor);
   const samePair=snapshot.rules.find(r=>r.fromStateId===from.recordID&&r.toStateId===to.recordID);
   const rules=snapshot.rules.map(r=>r.fromStateId===from.recordID?(r.recordID===samePair?.recordID?{...r,toStateId:to.recordID,active:true,effectCodes:[{code:'create_task',title:'TEST isolated incoming follow-up',dueInMinutes:15,assignment:'unassigned'}]}:{...r,active:false}):r);
   if(!samePair)rules.push({fromStateId:from.recordID,toStateId:to.recordID,active:true,effectCodes:[{code:'create_task',title:'TEST isolated incoming follow-up',dueInMinutes:15,assignment:'unassigned'}]});
   await saveIncomingLeadRules(tx,actor,{networkId:fixture.networkId,mode:'lead_incoming_rules',expectedVersion:snapshot.version,rules});
   const thread=await tx.list('communication_threads',{limit:1});
   // Only primitive DAL facts are needed; no provider is enabled or called.
   const message={recordID:'999999',network_id:fixture.networkId,client_id:client.recordID,direction:'in'};
   const result=await applyIncomingLeadRules(tx,actor,lead,message);
   assert.equal(result.lead.stage_id,to.recordID);assert.equal(result.tasks.length,1);
   const task=await tx.get('sales_tasks',result.tasks[0].recordID);assert.equal(task.lead_id,lead.recordID);assert.equal(task.branch_id,fixture.branchA);
   const done=await saveSalesTask(tx,actor,{mode:'task_save',taskId:task.recordID,expectedRevision:task.revision,done:true});assert.ok(done.task.done_at);
   assert.equal((await tx.get('sales_tasks',task.recordID)).done_at,done.task.done_at);checked=true;throw rollback;
  },{networkId:fixture.networkId,actorId:String(operator.userId??operator.userID??operator.id)}),error=>error===rollback);
  assert.equal(checked,true);
 }finally{await db.close();}
});

test('WF17 live incoming event creates a lead after a closed thread lead, applies rule once and rolls back',{skip:!live},async()=>{
 const fixture=JSON.parse(fs.readFileSync(ROOT+'/.runtime/test-fixture.json'));
 const operator=JSON.parse(fs.readFileSync(ROOT+'/.runtime/frontend-operator.json'));
 assert.equal(operator.testOnly,true);
 const db=new Database(),unique=`lead-automation-${randomUUID()}`,rollback=new Error('intentional rollback');
 const {connection:template,env}=configuredConnection();
 const providerName=`TEST local Wazzup adapter ${unique}`,connectionName=`TEST local Wazzup ${unique}`,clientName=`TEST live incoming ${unique}`;
 let providerCalls=0;
 const adapters=createAdapterRegistry({env,implementations:{wazzup:{
  execute:async()=>{providerCalls++;throw new Error('provider must not be called in live DAL test');},
  verifyWebhook:async({rawBody,headers})=>({verified:headers['x-test-signature']==='fixture-signature',envelope:JSON.parse(rawBody.toString())}),
  reconcile:async()=>{providerCalls++;throw new Error('provider must not be called in live DAL test');},
 }}});
 let checked=false;
 try{
  await assert.rejects(()=>db.transaction(async tx=>{
   const actor=await actorContext(tx,String(operator.userId??operator.userID??operator.id),fixture.networkId);
   actor.allowedActions=['WF-13','WF-17','WF-24'];
   const stages=await tx.list('lifecycle_states',{where:{entity_kind:'lead',active:'true'},limit:100});
   const from=stages.find(s=>s.is_initial&&!s.is_terminal);
   const to=stages.find(s=>!s.is_terminal&&s.recordID!==from?.recordID);
   const closed=stages.find(s=>s.is_terminal);
   assert.ok(from&&to&&closed,'TEST fixture must contain active open and terminal lead stages');

   const provider=await tx.create('providers',{code:`${unique}-provider`,name:providerName,kind:'messaging',adapter_key:'wazzup',capabilities_json:{mocked:true},active:true});
   const connection=await tx.create('integration_connections',{name:connectionName,provider_id:provider.recordID,branch_ids:[fixture.branchA],external_account_id:unique,channel_codes_json:['telegram'],secret_ref:'test-only-local-adapter',settings_json:{...template.settings_json,external_account_id:unique,business_defaults:{...template.settings_json.business_defaults,message_branch_id:fixture.branchA,message_source_id:fixture.channelId}},enabled:true});
   const client=await tx.create('clients',{full_name:clientName,active:true});
   const thread=await tx.create('communication_threads',{client_id:client.recordID,connection_id:connection.recordID,channel_code:'telegram',external_thread_id:`${unique}-thread`});
   const closedLead=await tx.create('leads',{client_id:client.recordID,branch_id:fixture.branchA,stage_id:closed.recordID,source_id:fixture.channelId,origin:'admin',closed_at:'2026-09-12T00:00:00.000Z',communication_thread_ids:[thread.recordID]});

   const snapshot=await readIncomingLeadRules(tx,actor);
   const effectCodes=[{code:'create_task',title:`TEST incoming follow-up ${unique}`,dueInMinutes:15,assignment:'unassigned'}];
   const samePair=snapshot.rules.find(r=>r.fromStateId===from.recordID&&r.toStateId===to.recordID);
   const rules=snapshot.rules.map(rule=>{
    if(rule.fromStateId!==from.recordID)return rule;
    return rule.recordID===samePair?.recordID?{...rule,toStateId:to.recordID,active:true,effectCodes}:{...rule,active:false};
   });
   if(!samePair)rules.push({fromStateId:from.recordID,toStateId:to.recordID,active:true,effectCodes});
   await saveIncomingLeadRules(tx,actor,{networkId:fixture.networkId,mode:'lead_incoming_rules',expectedVersion:snapshot.version,rules});

   const queue=createIntegrationQueue({store:{transaction:fn=>fn(integrationTransaction(tx))},adapters,newId:queueTx=>queueTx.nextId()});
   const queueConnection={...connection,adapter_key:'wazzup'};
   const payload={provider_message_id:`${unique}-message`,external_thread_id:thread.external_thread_id,channel_code:'telegram',sender:'+79990000000',text:'TEST incoming message'};
   const receive=async eventId=>queue.receiveInbox({connection:queueConnection,request:{rawBody:Buffer.from(JSON.stringify({version:1,event_id:eventId,kind:'message.received',occurred_at:'2026-09-13T10:00:00.000Z',payload})),headers:{'x-test-signature':'fixture-signature'}}});
   const context={integrationAdapters:adapters};
   const firstEvent=await receive(`${unique}-event-1`);
   const first=await integrationHandlers['WF-17'](tx,actor,{eventId:firstEvent.event.id},context);
   assert.ok(first.message?.recordID);
   assert.notEqual(first.leadId,closedLead.recordID);
   assert.equal(first.message.thread_id,thread.recordID);
   assert.equal(first.message.client_id,client.recordID);
   assert.equal(first.leadId,(await tx.list('leads',{where:{client_id:client.recordID}})).find(lead=>lead.recordID!==closedLead.recordID).recordID);
   const newLead=await tx.get('leads',first.leadId);
   assert.equal(newLead.stage_id,to.recordID);
   assert.deepEqual(newLead.communication_thread_ids,[thread.recordID]);
   const tasks=await tx.list('sales_tasks',{where:{lead_id:first.leadId}});
   assert.equal(tasks.length,1);
   assert.equal(tasks[0].title,`TEST incoming follow-up ${unique}`);
   assert.equal(providerCalls,0);

   const secondEvent=await receive(`${unique}-event-2`);
   const second=await integrationHandlers['WF-17'](tx,actor,{eventId:secondEvent.event.id},context);
   assert.equal(second.duplicate,true);
   assert.equal(second.message.recordID,first.message.recordID);
   assert.equal((await tx.list('messages',{where:{thread_id:thread.recordID}})).length,1);
   assert.equal((await tx.list('leads',{where:{client_id:client.recordID}})).length,2);
   assert.equal((await tx.list('sales_tasks',{where:{lead_id:first.leadId}})).length,1);
   assert.equal(providerCalls,0);
   checked=true;
   throw rollback;
  },{networkId:fixture.networkId,actorId:String(operator.userId??operator.userID??operator.id)}),error=>error===rollback);
  assert.equal(checked,true);
  const scope={networkId:fixture.networkId,actorId:String(operator.userId??operator.userID??operator.id)};
  assert.equal((await db.transaction(tx=>tx.list('providers',{where:{name:providerName}}),scope)).length,0);
  assert.equal((await db.transaction(tx=>tx.list('integration_connections',{where:{name:connectionName}}),scope)).length,0);
  assert.equal((await db.transaction(tx=>tx.list('clients',{where:{full_name:clientName}}),scope)).length,0);
 }finally{await db.close();}
});
