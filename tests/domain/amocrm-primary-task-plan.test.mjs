import test from 'node:test';
import assert from 'node:assert/strict';
import {planAmocrmPrimaryTasks} from '../../modules/domain/crm/amocrm-primary-task-plan.mjs';
import {digest} from '../../modules/domain/store.mjs';
import {validateAutomationRule} from '../../modules/domain/crm/lead-automation-config.mjs';

const existing = {id:'other',sourceRuleId:'123',name:'Existing',event:'stage_entered',stageIds:['90'],predicate:{},delayMinutes:15,effects:[{code:'create_task',title:'Existing task',dueInMinutes:45,assignment:'unassigned'}],enabled:true,enabledAt:'2026-01-01T00:00:00.000Z',version:7};
const input = () => ({networkId:'10',snapshot:{rules:[structuredClone(existing)],version:digest([existing])},stages:['new','assigned','qualified','trial_booked','confirmed'].map((code,i)=>({code:`amo_primary_${code}`,recordID:String(i+20),active:true,isTerminal:false,pipelineCode:'primary'}))});
const expected = [
 ['28946235','21',0,360,'Необходимо проквалифицировать клиента.','Связаться'],
 ['28946239','22',0,4320,'Необходимо назначить пробную процедуру клиенту','Записать'],
 ['32329283','22',5760,120,'Сделка зависла! Проконтролируй ответственного менеджера.','ОКК'],
 ['32329289','24',4320,120,'Сделка зависла! Необходимо проконтролировать ответственного менеджера.','ОКК'],
 ['32329279','20',1440,60,'Сделка зависла! Проконтролируй ответственного менеджера.','ОКК'],
 ['32329281','21',1440,120,'Получена новая заявка! Ответственный не квалифицировал еще','ОКК'],
 ['32329285','22',7200,120,'Сделка зависла в квалифицированном ! Необходимо проконтролировать ответственного менеджера','ОКК'],
 ['32329291','24',5760,120,'Сделка зависла! Необходимо проконтролировать ответственного менеджера.','ОКК'],
];

test('offline proposal preserves the complete snapshot and builds eight disabled WF-24 task rules', () => {
 const source=input(), before=structuredClone(source), result=planAmocrmPrimaryTasks(source);
 assert.deepEqual(source,before);
 assert.deepEqual(result,planAmocrmPrimaryTasks(source));
 assert.deepEqual(result.request.rules[0],existing);
 assert.equal(result.request.expectedVersion,source.snapshot.version);
 assert.equal(result.request.networkId,'10');assert.equal(result.request.mode,'lead_automation_rules');
 assert.equal(result.plan.existingCount,1);assert.equal(result.plan.additions.length,8);
 const additions=result.request.rules.slice(1);
 assert.deepEqual(additions.map(r=>[r.sourceRuleId,r.stageIds[0],r.delayMinutes,r.effects[0].dueInMinutes,r.effects[0].title,r.effects[0].taskType]),expected);
 for(const r of additions){assert.equal(r.enabled,false);assert.equal(r.version,1);assert.equal(r.event,'created_or_entered');assert.equal(r.effects[0].assignment,'lead_responsible');assert.doesNotThrow(()=>validateAutomationRule(r));}
 result.request.rules[0].name='changed';assert.equal(source.snapshot.rules[0].name,'Existing');
});

test('conflicting IDs and stale snapshot versions fail closed', () => {
 for(const update of [
  x=>{x.snapshot.rules[0].sourceRuleId='28946235';},
  x=>{x.snapshot.rules[0].id='amo-primary-task:28946235';},
  x=>{x.snapshot.rules.push({...x.snapshot.rules[0],id:'another'});},
 ]) {const x=input();update(x);x.snapshot.version=digest(x.snapshot.rules);assert.throws(()=>planAmocrmPrimaryTasks(x),/DUPLICATE/);}
 const x=input();x.snapshot.rules[0].version++;assert.throws(()=>planAmocrmPrimaryTasks(x),/INVALID_SNAPSHOT_VERSION/);
});

test('missing, ambiguous, inactive, terminal or reused stage mappings fail closed', () => {
 for(const change of [
  x=>{x.stages=x.stages.filter(s=>s.code!=='amo_primary_new');},
  x=>{x.stages.push({...x.stages[0]});},
  x=>{x.stages[0].active=false;},
  x=>{x.stages[0].isTerminal=true;},
  x=>{x.stages[0].pipelineCode='client_base';},
  x=>{x.stages[0].sourcePipelineId='5041372';},
  x=>{x.stages[1].recordID=x.stages[0].recordID;},
  x=>{x.stages[0].recordID='0';},
 ]) {const x=input();change(x);assert.throws(()=>planAmocrmPrimaryTasks(x),/STAGE/);}
});

test('WF-24 accepts the planned disabled rules and preserves existing disabled configuration',async()=>{
 const {saveLeadAutomationRules,automationSnapshot}=await import('../../modules/domain/crm/lead-automation-config.mjs');
 const rows=new Map();let sequence=100;const updated=[];
 const tx={networkId:'10',async lock(){},async list(module,{where={},limit=1000}={}){return [...rows.values()].filter(r=>r.module===module&&Object.entries(where).every(([k,v])=>String(r[k])===String(v))).slice(0,limit).map(r=>structuredClone(r));},async get(module,id){const r=rows.get(`${module}/${id}`);if(!r)throw Error('missing fixture');return structuredClone(r);},async create(module,data){const row={module,recordID:String(++sequence),network_id:'10',...structuredClone(data)};rows.set(`${module}/${row.recordID}`,row);return structuredClone(row);},async update(module,id,patch){updated.push(`${module}/${id}`);const row={...await this.get(module,id),...structuredClone(patch)};rows.set(`${module}/${id}`,row);return structuredClone(row);}};
 const stages=input().stages;for(const stage of stages)rows.set(`lifecycle_states/${stage.recordID}`,{module:'lifecycle_states',network_id:'10',...stage,entity_kind:'lead'});
 rows.set('lifecycle_states/90',{module:'lifecycle_states',recordID:'90',network_id:'10',entity_kind:'lead',active:true});
 const old={...existing,enabled:false};delete old.enabledAt;
 rows.set('lifecycle_transitions/100',{module:'lifecycle_transitions',recordID:'100',network_id:'10',entity_kind:'lead_automation',active:false,automation_config_json:old});
 const snapshot=await automationSnapshot(tx),proposal=planAmocrmPrimaryTasks({networkId:'10',snapshot,stages});
 const actor={id:'11',networkId:'10',branches:[],superuser:true,allowedActions:['WF-24']};
 const saved=await saveLeadAutomationRules(tx,actor,proposal.request);
 assert.equal(saved.automationRules.rules.length,9);assert.ok(!updated.includes('lifecycle_transitions/100'));assert.deepEqual(JSON.parse(JSON.stringify(saved.automationRules.rules.find(r=>r.id==='other'))),old);
 for(const rule of saved.automationRules.rules.filter(r=>r.id!=='other')){assert.equal(rule.enabled,false);assert.equal(rule.enabledAt,undefined);}
});
