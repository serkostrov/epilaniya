import test from 'node:test';
import assert from 'node:assert/strict';
import { saveSalesTask, createTransitionTasks, validateTaskAssignee } from '../../modules/domain/crm/sales-tasks.mjs';
import { leadTransition } from '../../modules/domain/crm/clients.mjs';
import { readIncomingLeadRules, saveIncomingLeadRules, applyIncomingLeadRules } from '../../modules/domain/crm/lead-message-rules.mjs';

class Tx {
  constructor() { this.networkId='10'; this.rows=new Map(); this.sequence=100; this.locks=[]; }
  async lock(key) { this.locks.push(key); }
  async list(module,{where={},limit=1000}={}) { return [...this.rows.values()].filter(row=>row.module===module&&Object.entries(where).every(([key,value])=>String(row[key])===String(value))).slice(0,limit).map(row=>structuredClone(row)); }
  async get(module,id) { const row=this.rows.get(`${module}/${id}`); if(!row) throw new Error(`Missing ${module}/${id}`); return structuredClone(row); }
  async create(module,data,{id=String(++this.sequence)}={}) { const row={module,recordID:id,network_id:'10',revision:1,...structuredClone(data)};this.rows.set(`${module}/${id}`,row);return structuredClone(row); }
  async update(module,id,patch,options={}) { const row=await this.get(module,id);if(options.expectedRevision!=null)assert.equal(options.expectedRevision,row.revision);return this.create(module,{...row,...patch,revision:row.revision+1},{id}); }
}
const actor={id:'7',networkId:'10',branches:['20'],roleIds:['1'],allowedActions:['WF-03','WF-13','WF-24'],superuser:false};
const effect={code:'create_task',title:'Позвонить',dueInMinutes:30,assignment:'lead_responsible'};
async function setup() {
  const tx=new Tx();
  await tx.create('clients',{active:true},{id:'30'});
  await tx.create('branches',{active:true,timezone:'Europe/Volgograd'},{id:'20'});
  await tx.create('employees',{status:'active',user_id:'7'},{id:'40'});
  await tx.create('employee_branches',{employee_id:'40',branch_id:'20',active:true,valid_from:'2020-01-01'},{id:'41'});
  await tx.create('lifecycle_states',{entity_kind:'lead',code:'new',name:'Новая',active:true,is_terminal:false},{id:'50'});
  await tx.create('lifecycle_states',{entity_kind:'lead',code:'unread',name:'Непрочитанные',active:true,is_terminal:false},{id:'51'});
  await tx.create('lifecycle_states',{entity_kind:'lead',code:'closed',name:'Отказ',active:true,is_terminal:true},{id:'52'});
  await tx.create('decline_reasons',{active:true},{id:'70'});
  await tx.create('leads',{client_id:'30',branch_id:'20',stage_id:'50',responsible_employee_id:'40'},{id:'60'});
  await tx.create('lifecycle_transitions',{entity_kind:'lead',from_state_id:'50',to_state_id:'52',active:true,allowed_role_ids_json:['1'],action_code:'close',conditions_json:[{field:'refusal_reason_id',op:'required'}],effect_codes_json:[effect]},{id:'80'});
  return tx;
}

test('configured refusal requires its actual field; a generic reason cannot bypass it',async()=>{
 const tx=await setup();
 await assert.rejects(()=>leadTransition(tx,actor,{leadId:'60',stateId:'52',actionCode:'close',expectedRevision:1,reason:'not a configured refusal'}),{code:'TRANSITION_CONDITION'});
 assert.equal((await tx.get('leads','60')).stage_id,'50');assert.equal((await tx.list('sales_tasks')).length,0);
 await tx.update('leads','60',{refusal_reason_id:'70'});
 await assert.rejects(()=>leadTransition(tx,actor,{leadId:'60',stateId:'52',expectedRevision:2}),{code:'TRANSITION_CONDITION'});
 await tx.update('decline_reasons','70',{active:false});
 await assert.rejects(()=>leadTransition(tx,actor,{leadId:'60',stateId:'52',expectedRevision:2,declineReasonId:'70'}),{code:'DECLINE_REASON_INACTIVE'});
});

test('a transition records the supplied refusal and creates exactly one linked task for that revision',async()=>{
 const tx=await setup();const result=await leadTransition(tx,actor,{leadId:'60',stateId:'52',expectedRevision:1,declineReasonId:'70'});
 assert.equal(result.lead.refusal_reason_id,'70');assert.ok(result.lead.closed_at);
 assert.equal(result.tasks[0].lead_id,'60');assert.equal(result.tasks[0].client_id,'30');assert.equal(result.tasks[0].branch_id,'20');assert.equal(result.tasks[0].assigned_to,'7');
 await createTransitionTasks(tx,actor,result.lead,await tx.get('lifecycle_transitions','80'));
 assert.equal((await tx.list('sales_tasks')).length,1);
 await assert.rejects(()=>leadTransition(tx,actor,{leadId:'60',stateId:'52',expectedRevision:1,declineReasonId:'70'}),{code:'REVISION_CONFLICT'});
});

test('task commands derive lead context, enforce workflow permission and reject stale or foreign edits',async()=>{
 const tx=await setup();
 await assert.rejects(()=>saveSalesTask(tx,{...actor,allowedActions:[]},{mode:'task_save',leadId:'60',title:'Новая'}),{code:'ROLE_FORBIDDEN'});
 await assert.rejects(()=>saveSalesTask(tx,actor,{mode:'task_save',leadId:'60',clientId:'999',title:'Новая'}),{code:'TASK_CLIENT_MISMATCH'});
 const created=await saveSalesTask(tx,actor,{mode:'task_save',leadId:'60',title:'Новая',assignedTo:'7'});
 assert.equal(created.task.client_id,'30');assert.equal(created.task.branch_id,'20');
 const completed=await saveSalesTask(tx,actor,{mode:'task_save',taskId:created.task.recordID,expectedRevision:1,done:true});assert.ok(completed.task.done_at);
 await assert.rejects(()=>saveSalesTask(tx,actor,{mode:'task_save',taskId:created.task.recordID,expectedRevision:1,done:false}),{code:'REVISION_CONFLICT'});
 const reopened=await saveSalesTask(tx,actor,{mode:'task_save',taskId:created.task.recordID,expectedRevision:2,done:false});assert.equal(reopened.task.done_at,null);
 await tx.update('leads','60',{branch_id:'99'});
 await assert.rejects(()=>saveSalesTask(tx,actor,{mode:'task_save',leadId:'60',title:'Чужая'}),{code:'BRANCH_FORBIDDEN'});
});

test('task assignee is eligible by branch civil day across UTC midnight',async t=>{
 const tx=await setup();
 await tx.update('employee_branches','41',{valid_from:'2026-09-28',valid_to:'2026-09-28'});
 t.mock.timers.enable({apis:['Date'],now:new Date('2026-09-27T20:30:00Z')});
 await assert.rejects(()=>validateTaskAssignee(tx,actor,'7','20'),{code:'TASK_ASSIGNEE_INVALID'});
 t.mock.timers.setTime(Date.parse('2026-09-27T21:30:00Z'));
 assert.equal(await validateTaskAssignee(tx,actor,'7','20'),'7');
});

test('incoming rules are versioned, reject ambiguous routing and cannot auto-close a lead',async()=>{
 const tx=await setup();const before=await readIncomingLeadRules(tx,actor);
 const rule={fromStateId:'50',toStateId:'51',effectCodes:[effect],active:true};
 const result=await saveIncomingLeadRules(tx,actor,{mode:'lead_incoming_rules',networkId:'10',expectedVersion:before.version,rules:[rule]});assert.equal(result.incomingRules.rules.length,1);
 await assert.rejects(()=>saveIncomingLeadRules(tx,actor,{networkId:'10',expectedVersion:before.version,rules:[]}),{code:'PIPELINE_VERSION_CONFLICT'});
 const current=result.incomingRules;
 await assert.rejects(()=>saveIncomingLeadRules(tx,actor,{networkId:'10',expectedVersion:current.version,rules:[...current.rules,{...rule,toStateId:'50'}]}),{code:'AMBIGUOUS_INCOMING_RULE'});
 await assert.rejects(()=>saveIncomingLeadRules(tx,actor,{networkId:'10',expectedVersion:current.version,rules:[{...current.rules[0],toStateId:'52'}]}),{code:'INVALID_INCOMING_STAGE'});
});

test('authenticated incoming automation moves the existing lead and records a linked task',async()=>{
 const tx=await setup();const before=await readIncomingLeadRules(tx,actor);
 await saveIncomingLeadRules(tx,actor,{networkId:'10',expectedVersion:before.version,rules:[{fromStateId:'50',toStateId:'51',effectCodes:[effect],active:true}]});
 const message=await tx.create('messages',{direction:'in',client_id:'30'},{id:'90'});
 const result=await applyIncomingLeadRules(tx,actor,await tx.get('leads','60'),message);
 assert.equal(result.lead.stage_id,'51');assert.equal(result.tasks.length,1);assert.equal(result.tasks[0].lead_id,'60');
 const again=await applyIncomingLeadRules(tx,actor,result.lead,message);assert.equal(again.tasks.length,0);assert.equal((await tx.list('sales_tasks')).length,1);
});

test('incoming stage change refreshes stage context and schedules its automation once',async()=>{
 const tx=await setup();const before=await readIncomingLeadRules(tx,actor);
 await saveIncomingLeadRules(tx,actor,{networkId:'10',expectedVersion:before.version,rules:[{fromStateId:'50',toStateId:'51',effectCodes:[effect],active:true}]});
 await tx.create('lifecycle_transitions',{entity_kind:'lead_automation',active:true,automation_config_json:{id:'stage-rule',name:'Stage',event:'stage_entered',stageIds:['51'],enabledAt:'2020-01-01T00:00:00.000Z',version:1,delayMinutes:0,predicate:{},effects:[{code:'create_task',title:'Follow up',dueInMinutes:0,assignment:'unassigned'}]}});
 const message=await tx.create('messages',{direction:'in',client_id:'30'},{id:'90'});
 const result=await applyIncomingLeadRules(tx,actor,await tx.get('leads','60'),message);
 const lead=await tx.get('leads','60');const jobs=await tx.list('scheduled_actions');
 assert.equal(lead.stage_id,'51');assert.ok(lead.automation_entry_key);assert.ok(lead.stage_entered_at);
 assert.equal(jobs.length,1);assert.equal(jobs[0].payload_json.entryKey,lead.automation_entry_key);
 await applyIncomingLeadRules(tx,actor,result.lead,message);
 assert.equal((await tx.list('scheduled_actions')).length,1);assert.equal((await tx.list('sales_tasks')).length,1);
});

test('incoming message keeps the transition task and reports failed stage automation',async()=>{
 const tx=await setup();const before=await readIncomingLeadRules(tx,actor);
 await saveIncomingLeadRules(tx,actor,{networkId:'10',expectedVersion:before.version,rules:[{fromStateId:'50',toStateId:'51',effectCodes:[effect],active:true}]});
 await tx.create('lifecycle_transitions',{entity_kind:'lead_automation',active:true,automation_config_json:{id:'broken',enabledAt:'2020-01-01T00:00:00.000Z',stageIds:null}});
 const message=await tx.create('messages',{direction:'in',client_id:'30'},{id:'90'});
 const result=await applyIncomingLeadRules(tx,actor,await tx.get('leads','60'),message);
 assert.equal(result.lead.stage_id,'51');assert.equal(result.tasks.length,1);assert.equal(result.requiresAttention,true);
});


test('inactive incoming rules keep their identity and cannot be duplicated by a new form',async()=>{
 const tx=await setup(),before=await readIncomingLeadRules(tx,actor);
 const rule={fromStateId:'50',toStateId:'51',effectCodes:[],active:false};
 const saved=await saveIncomingLeadRules(tx,actor,{networkId:'10',expectedVersion:before.version,rules:[rule]});
 await assert.rejects(()=>saveIncomingLeadRules(tx,actor,{networkId:'10',expectedVersion:saved.incomingRules.version,rules:[{...rule,active:true}]}),{code:'DUPLICATE_INCOMING_RULE'});
 assert.equal((await tx.list('lifecycle_transitions',{where:{entity_kind:'lead_message'}})).length,1);
 const reactivated=await saveIncomingLeadRules(tx,actor,{networkId:'10',expectedVersion:saved.incomingRules.version,rules:[{...saved.incomingRules.rules[0],active:true}]});
 assert.equal(reactivated.incomingRules.rules[0].recordID,saved.incomingRules.rules[0].recordID);
 assert.equal(reactivated.incomingRules.rules[0].active,true);
});
