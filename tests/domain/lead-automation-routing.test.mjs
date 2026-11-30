import test from 'node:test';
import assert from 'node:assert/strict';
import {dispatchLeadAutomation} from '../../modules/domain/crm/lead-automation.mjs';
import {executeScheduled} from '../../modules/domain/operations/operations.mjs';
import {integrationHandlers} from '../../modules/integrations/workflows.mjs';
import {createAdapterRegistry,createIntegrationQueue,integrationTransaction} from '../../modules/integrations/index.mjs';
import {configuredConnection} from '../integrations/fixtures.mjs';

class Tx {
 constructor(){this.networkId='10';this.operationId='700';this.rows=new Map();this.sequence=1000;this.audits=[];this.saves=new Map();this.locks=[];}
 async lock(key){this.locks.push(key);} async findAutomationSendJobs(eventId){return [...this.rows.values()].filter(r=>r.module==='scheduled_actions'&&r.network_id===this.networkId&&r.action_code==='lead_automation'&&r.payload_json?.send?.eventId===eventId).slice(0,2).map(r=>r.recordID);} async id(){return String(++this.sequence);}
 async query(sql){if(sql.startsWith('SAVEPOINT '))this.saves.set(sql.slice(10),structuredClone(this.rows));else if(sql.startsWith('ROLLBACK TO SAVEPOINT '))this.rows=structuredClone(this.saves.get(sql.slice(22)));else if(sql.startsWith('RELEASE SAVEPOINT '))this.saves.delete(sql.slice(18));return {rows:[]};}
 async get(m,id,o={}){const row=this.rows.get(`${m}/${id}`);if(!row&&!o.optional)throw Error(`Missing ${m}/${id}`);return structuredClone(row??null);}
 async list(m,{where={},limit=1000}={}){return [...this.rows.values()].filter(r=>r.module===m&&Object.entries(where).every(([k,v])=>String(r[k])===String(v))).slice(0,limit).map(r=>structuredClone(r));}
 async create(m,data,o={}){const row={recordID:o.id??await this.id(),network_id:'10',module:m,revision:1,...structuredClone(data)};this.rows.set(`${m}/${row.recordID}`,row);return structuredClone(row);}
 async update(m,id,patch,o={}){const row={...await this.get(m,id),...structuredClone(patch)};this.rows.set(`${m}/${id}`,row);if(o.audit)this.audits.push({module:m,id,patch});return structuredClone(row);}
 async audit(...args){this.audits.push(args);}
}
const actor={id:'11',networkId:'10',branches:['20'],superuser:true,allowedActions:['WF-13','WF-15','WF-18']};
const channel='11111111-1111-4111-8111-111111111111';
async function setup({execute=async()=>{throw Error('network must not be called');}}={}){
 const tx=new Tx(),{connection,env}=configuredConnection();connection.settings_json.external_channel_id=channel;
 const adapters=createAdapterRegistry({env,implementations:{wazzup:{execute,verifyWebhook:async()=>({verified:false}),reconcile:async()=>({outcome:'unknown'})}}});
 const store={transaction:fn=>{const q=integrationTransaction(tx);q.listEvents=async({direction,states,limit})=>(await tx.list('integration_events',{where:{direction},limit})).filter(e=>states.includes(e.state)).map(e=>({...e,id:e.recordID,attempts:Number(e.attempts)}));return fn(q);}};const queue=createIntegrationQueue({store,adapters,newId:q=>q.nextId()});
 await tx.create('providers',{adapter_key:'wazzup',active:true},{id:'900'});
 await tx.create('integration_connections',{...connection,provider_id:'900',branch_ids:['20']},{id:'100'});
 await tx.create('clients',{active:true},{id:'300'});
 await tx.create('client_contacts',{client_id:'300',kind:'phone',normalized_value:'+79990000000',active:true},{id:'301'});
 await tx.create('communication_threads',{client_id:'300',connection_id:'100',channel_code:'telegram',external_thread_id:`${channel}:synthetic-chat`},{id:'200'});
 await tx.create('message_templates',{active:true,text:'Synthetic',allowed_variables_json:[],channel_codes_json:['telegram']},{id:'500'});
 await tx.create('leads',{client_id:'300',branch_id:'20',stage_id:'51',communication_thread_ids:['200']},{id:'60'});
 const rule={id:'synthetic',name:'synthetic',event:'stage_entered',stageIds:['51'],enabled:true,enabledAt:'2020-01-01T00:00:00.000Z',version:1,delayMinutes:0,predicate:{},effects:[{code:'send_message',templateId:'500',connectionId:'100',channel:'telegram'}]};
 await tx.create('lifecycle_transitions',{entity_kind:'lead_automation',active:true,automation_config_json:rule});
 const context={engine:{handlers:integrationHandlers},queue,integrationAdapters:adapters};
 return {tx,context};
}
async function run(tx,context){const {jobs}=await dispatchLeadAutomation(tx,actor,await tx.get('leads','60'),'stage_entered',{eventId:'synthetic-entry'});assert.equal(jobs[0].state,'pending');return executeScheduled(tx,actor,{actionId:jobs[0].recordID},context);}

test('stage message without visit queues only the exact linked Wazzup chat through WF-15 and WF-18',async()=>{
 const {tx,context}=await setup();await run(tx,context);
 const [message]=await tx.list('messages'),[event]=await tx.list('integration_events'),[job]=await tx.list('scheduled_actions');
 assert.equal(message.thread_id,'200');assert.equal(event.payload_json.payload.external_thread_id,`${channel}:synthetic-chat`);assert.equal(job.payload_json.send.eventId,event.recordID);
 assert.equal((await tx.list('communication_threads')).length,1);assert.ok(tx.audits.some(a=>a.module==='scheduled_actions'));
});

test('missing or ambiguous links and branch mismatch are audited safe skips',async()=>{
 for(const scenario of ['missing','ambiguous','branch','provider']){
  const {tx,context}=await setup();
  if(scenario==='missing'){await tx.update('leads','60',{communication_thread_ids:[]});await tx.update('communication_threads','200',{external_thread_id:'invalid'});}
  if(scenario==='ambiguous'){await tx.create('communication_threads',{client_id:'300',connection_id:'100',channel_code:'telegram',external_thread_id:`${channel}:another-chat`},{id:'201'});await tx.update('leads','60',{communication_thread_ids:['200','201']});}
  if(scenario==='branch')await tx.update('integration_connections','100',{branch_ids:['21']});
  if(scenario==='provider')await tx.update('providers','900',{active:false});
  const result=await run(tx,context),[job]=await tx.list('scheduled_actions');
  assert.equal(result.processed[0].outcome,'skipped');assert.match(job.result_json.reason,/^AUTOMATION_(THREAD_UNAVAILABLE|BRANCH_MISMATCH|PROVIDER_UNAVAILABLE)$/);assert.equal((await tx.list('messages')).length,0);assert.equal((await tx.list('integration_events')).length,0);assert.ok(tx.audits.some(a=>a.patch?.result_json?.outcome==='skipped'));
 }
});

test('delayed task is assigned to the lead responsible, executes once, and a new stage entry gets a new job',async()=>{
 const {tx,context}=await setup();
 await tx.create('branches',{active:true,timezone:'UTC'},{id:'20'});
 await tx.create('employees',{status:'active',user_id:'11'},{id:'400'});
 await tx.create('employee_branches',{employee_id:'400',branch_id:'20',active:true,valid_from:'2020-01-01'},{id:'401'});
 await tx.update('leads','60',{responsible_employee_id:'400'});
 const [row]=await tx.list('lifecycle_transitions');const rule={...row.automation_config_json,delayMinutes:10,effects:[{code:'create_task',title:'Synthetic follow-up',dueInMinutes:30,assignment:'lead_responsible'}]};await tx.update('lifecycle_transitions',row.recordID,{automation_config_json:rule});
 const first=await dispatchLeadAutomation(tx,actor,await tx.get('leads','60'),'stage_entered',{eventId:'entry-1'});
 assert.deepEqual((await executeScheduled(tx,actor,{actionId:first.jobs[0].recordID},context)).processed,[]);
 await tx.update('scheduled_actions',first.jobs[0].recordID,{due_at:'2020-01-01T00:00:00.000Z'});
 await executeScheduled(tx,actor,{actionId:first.jobs[0].recordID},context);
 const [task]=await tx.list('sales_tasks');assert.equal(task.assigned_to,'11');assert.equal(task.lead_id,'60');assert.ok(Date.parse(task.due_at)>Date.now()+29*60000);
 await executeScheduled(tx,actor,{actionId:first.jobs[0].recordID},context);assert.equal((await tx.list('sales_tasks')).length,1);
 const second=await dispatchLeadAutomation(tx,actor,await tx.get('leads','60'),'stage_entered',{eventId:'entry-2'});assert.notEqual(second.jobs[0].recordID,first.jobs[0].recordID);
 await tx.update('leads','60',{stage_id:'52'});await tx.update('scheduled_actions',second.jobs[0].recordID,{due_at:'2020-01-01T00:00:00.000Z'});
 await executeScheduled(tx,actor,{actionId:second.jobs[0].recordID},context);assert.equal((await tx.get('scheduled_actions',second.jobs[0].recordID)).result_json.reason,'stage_entry_changed');assert.equal((await tx.list('sales_tasks')).length,1);
});

test('outbox guard prevents a queued automation after stage exit, visit move or visit cancellation',async()=>{
 const {guardAutomationOutbox}=await import('../../modules/domain/operations/automation-outbox-guard.mjs');
 for(const change of ['stage','move','cancel']){
  const {tx,context}=await setup();
  await tx.create('lifecycle_states',{is_terminal:false},{id:'700'});await tx.create('lifecycle_states',{is_terminal:true},{id:'701'});
  await tx.create('visits',{lead_id:'60',client_id:'300',branch_id:'20',state_id:'700',starts_at:'2030-01-01T10:00:00.000Z',revision:1},{id:'800'});
  const {jobs}=await dispatchLeadAutomation(tx,actor,await tx.get('leads','60'),'stage_entered',{eventId:'entry',visitId:'800'});
  await executeScheduled(tx,actor,{actionId:jobs[0].recordID},context);
  const [event]=await tx.list('integration_events');
  if(change==='stage')await tx.update('leads','60',{stage_id:'52'});
  if(change==='move')await tx.update('visits','800',{starts_at:'2030-01-01T11:00:00.000Z'});
  if(change==='cancel')await tx.update('visits','800',{state_id:'701'});
  let sends=0;const result=await guardAutomationOutbox(tx,event,async()=>{sends++;return {receipt:{}};},{actorId:'11',resolveActor:async()=>actor});
  assert.equal(result.skip,true);assert.equal(sends,0);assert.equal((await tx.get('scheduled_actions',jobs[0].recordID)).result_json.outcome,'cancelled');
 }
});

test('outbox guard accepts only the still-current originating job and thread',async()=>{
 const {guardAutomationOutbox}=await import('../../modules/domain/operations/automation-outbox-guard.mjs');
 const {tx,context}=await setup();await run(tx,context);const [event]=await tx.list('integration_events');let sends=0;
 const invoke=()=>guardAutomationOutbox(tx,event,async()=>{sends++;return {receipt:'synthetic'};},{actorId:'11',resolveActor:async()=>actor});
 assert.equal((await invoke()).receipt,'synthetic');assert.equal(sends,1);
 await tx.update('leads','60',{communication_thread_ids:[]});assert.equal((await invoke()).reason,'AUTOMATION_CONTEXT_CHANGED');assert.equal(sends,1);
});

test('confirmed source task texts and deadlines are handled on synthetic stage entry',async()=>{
 for(const source of [
  {id:'28946235',title:'Необходимо проквалифицировать клиента.',minutes:360},
  {id:'28946239',title:'Необходимо назначить пробную процедуру клиенту',minutes:4320},
 ]){
  const {tx,context}=await setup();await tx.create('branches',{active:true,timezone:'UTC'},{id:'20'});await tx.create('employees',{status:'active',user_id:'11'},{id:'400'});await tx.create('employee_branches',{employee_id:'400',branch_id:'20',active:true,valid_from:'2020-01-01'},{id:'401'});await tx.update('leads','60',{responsible_employee_id:'400'});
  const [row]=await tx.list('lifecycle_transitions');await tx.update('lifecycle_transitions',row.recordID,{automation_config_json:{...row.automation_config_json,sourceRuleId:source.id,effects:[{code:'create_task',title:source.title,dueInMinutes:source.minutes,assignment:'lead_responsible'}]}});
  const before=Date.now();await run(tx,context);const [task]=await tx.list('sales_tasks');assert.equal(task.title,source.title);assert.equal(task.assigned_to,'11');assert.ok(Date.parse(task.due_at)>=before+source.minutes*60000);assert.ok(Date.parse(task.due_at)<=Date.now()+source.minutes*60000);
 }
});

test('legacy outbox uses exact job linkage and leaves an unrelated manual message alone',async()=>{
 const {guardAutomationOutbox}=await import('../../modules/domain/operations/automation-outbox-guard.mjs');const {tx,context}=await setup();await run(tx,context);const [event]=await tx.list('integration_events');delete event.result_json.queue.automation_job_id;
 let calls=0;const invoke=e=>guardAutomationOutbox(tx,e,async()=>{calls++;return {receipt:'test'};},{actorId:'11',resolveActor:async()=>actor});
 assert.equal((await invoke(event)).receipt,'test');assert.equal(calls,1);
 assert.deepEqual(await invoke({...event,recordID:'999',id:'999'}),{manual:true});assert.equal(calls,1);
});

test('WF-15 to guarded outbox uses the synthetic sink and refuses an obsolete queued message',async()=>{
 const {guardAutomationOutbox}=await import('../../modules/domain/operations/automation-outbox-guard.mjs');
 for(const changed of [false,true]){
  const calls=[];const {tx,context}=await setup({execute:async({envelope})=>{calls.push(envelope);return {status:'accepted',provider_reference:'synthetic-only'};}});
  await run(tx,context);if(changed)await tx.update('leads','60',{stage_id:'52'});
  const result=await context.queue.runOutboxOnce({workerId:'synthetic',getConnection:async()=>({...await tx.get('integration_connections','100'),adapter_key:'wazzup'}),guardAutomation:(q,event,execute)=>guardAutomationOutbox(q,event,execute,{actorId:'11',resolveActor:async()=>actor})});
  assert.equal(calls.length,changed?0:1);assert.equal(result.event.state,changed?'failed':'done');
  if(!changed)assert.equal(calls[0].payload.external_thread_id,`${channel}:synthetic-chat`);
  else assert.equal(result.event.result_json.automation.outcome,'skipped');
 }
});

test('client fallback requires no explicit link, one matching branch and one eligible chat',async()=>{
 for(const scenario of ['allowed','multibranch','global','wrong-branch','ambiguous','conflicting','wrong-client','wrong-connection','invalid-address']){
  const calls=[],{tx,context}=await setup({execute:async({envelope})=>{calls.push(envelope);return {status:'accepted',provider_reference:'synthetic'};}});
  await tx.update('leads','60',{communication_thread_ids:scenario==='conflicting'?['201']:[]});
  if(scenario==='multibranch')await tx.update('integration_connections','100',{branch_ids:['20','21']});
  if(scenario==='global')await tx.update('integration_connections','100',{branch_ids:[]});
  if(scenario==='wrong-branch')await tx.update('integration_connections','100',{branch_ids:['21']});
  if(scenario==='ambiguous')await tx.create('communication_threads',{client_id:'300',connection_id:'100',channel_code:'telegram',external_thread_id:`${channel}:second`},{id:'201'});
  if(scenario==='conflicting')await tx.create('communication_threads',{client_id:'300',connection_id:'999',channel_code:'telegram',external_thread_id:`${channel}:other`},{id:'201'});
  if(scenario==='wrong-client')await tx.update('communication_threads','200',{client_id:'999'});
  if(scenario==='wrong-connection')await tx.update('communication_threads','200',{connection_id:'999'});
  if(scenario==='invalid-address')await tx.update('communication_threads','200',{external_thread_id:'contact:301:telegram'});
  const result=await run(tx,context),[job]=await tx.list('scheduled_actions');
  if(scenario!=='allowed'){assert.equal(result.processed[0].outcome,'skipped',scenario);assert.equal((await tx.list('messages')).length,0);continue;}
  assert.equal(job.payload_json.send.recipientOrigin,'client');assert.deepEqual((await tx.get('leads','60')).communication_thread_ids,[]);
  const {guardAutomationOutbox}=await import('../../modules/domain/operations/automation-outbox-guard.mjs');
  const output=await context.queue.runOutboxOnce({workerId:'synthetic',getConnection:async()=>({...await tx.get('integration_connections','100'),adapter_key:'wazzup'}),guardAutomation:(q,e,execute)=>guardAutomationOutbox(q,e,execute,{actorId:'11',resolveActor:async()=>actor})});
  assert.equal(output.event.state,'done');assert.equal(calls.length,1);assert.equal(calls[0].payload.external_thread_id,`${channel}:synthetic-chat`);
 }
});

test('client fallback never retargets after queueing when branch, links, address or candidates change',async()=>{
 for(const change of ['branch','new-link','address','second-chat','removed']){
  const {tx,context}=await setup();await tx.update('leads','60',{communication_thread_ids:[]});await run(tx,context);
  const [event]=await tx.list('integration_events');
  if(change==='branch')await tx.update('integration_connections','100',{branch_ids:['20','21']});
  if(change==='new-link')await tx.update('leads','60',{communication_thread_ids:['200']});
  if(change==='address')await tx.update('communication_threads','200',{external_thread_id:`${channel}:changed`});
  if(change==='second-chat')await tx.create('communication_threads',{client_id:'300',connection_id:'100',channel_code:'telegram',external_thread_id:`${channel}:second`},{id:'201'});
  if(change==='removed')tx.rows.delete('communication_threads/200');
  const {guardAutomationOutbox}=await import('../../modules/domain/operations/automation-outbox-guard.mjs');let calls=0;
  const result=await guardAutomationOutbox(tx,event,async()=>{calls++;return {receipt:'test'};},{actorId:'11',resolveActor:async()=>actor});
  assert.equal(result.skip,true,change);assert.equal(calls,0);assert.ok(tx.audits.some(a=>Array.isArray(a)&&a[2]==='automation_send_skipped'));
 }
});

test('manual messages take no automation locks or historical job listing',async()=>{
 const {tx}=await setup();await tx.create('business_operations',{command_code:'WF-18'},{id:'700'});tx.list=async()=>{throw Error('manual path must not list jobs');};tx.findAutomationSendJobs=async()=>{throw Error('manual path must not search jobs');};
 const {guardAutomationOutbox}=await import('../../modules/domain/operations/automation-outbox-guard.mjs');
 assert.deepEqual(await guardAutomationOutbox(tx,{id:'999',operation_id:'700',payload_json:{payload:{client_id:'300'}},result_json:{}},()=>{throw Error('unexpected call');},{actorId:'11'}),{manual:true});
 assert.deepEqual(tx.locks,[]);
});

test('legacy match is rechecked after locking and ambiguous provenance is rejected',async()=>{
 const {guardAutomationOutbox}=await import('../../modules/domain/operations/automation-outbox-guard.mjs');
 const {tx,context}=await setup();await run(tx,context);const [event]=await tx.list('integration_events');delete event.result_json.queue.automation_job_id;
 const job=(await tx.list('scheduled_actions'))[0];tx.findAutomationSendJobs=async()=>[job.recordID];await tx.update('scheduled_actions',job.recordID,{payload_json:{...job.payload_json,send:{...job.payload_json.send,eventId:'999'}}});tx.locks=[];
 let calls=0;const result=await guardAutomationOutbox(tx,event,async()=>{calls++;},{actorId:'11',resolveActor:async()=>actor});
 assert.equal(result.reason,'AUTOMATION_ORIGIN_MISMATCH');assert.equal(calls,0);assert.ok(tx.locks.includes(`scheduled:${job.recordID}`));
 tx.findAutomationSendJobs=async()=>['1','2'];tx.locks=[];assert.equal((await guardAutomationOutbox(tx,event,()=>{}, {actorId:'11'})).reason,'AUTOMATION_ORIGIN_AMBIGUOUS');assert.deepEqual(tx.locks,[]);
});
