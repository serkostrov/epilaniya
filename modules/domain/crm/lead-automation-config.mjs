import {authorizeCommand,requireRecord,requireBranch} from '../access/auth.mjs';
import {requireThat} from '../errors.mjs';
import {digest} from '../store.mjs';

export const AUTOMATION_ENTITY='lead_automation';
export const AUTOMATION_ACTION='lead_automation';
export const AUTOMATION_EVENTS=['lead_created','stage_entered','created_or_entered','visit_changed','product_changed'];
const numeric=v=>typeof v==='string'&&/^[1-9]\d*$/.test(v);
const object=v=>v&&typeof v==='object'&&!Array.isArray(v);
const keys=(v,allowed)=>object(v)&&Object.keys(v).every(k=>allowed.includes(k));
const minutes=v=>Number.isInteger(v)&&v>=0&&v<=525600;
const requiredID=(v)=>requireThat(numeric(v),'AUTOMATION_MAPPING_REQUIRED','Сопоставьте сущность правила');
export function validateAutomationRule(input){
 requireThat(keys(input,['id','sourceRuleId','name','event','stageIds','predicate','delayMinutes','effects','enabled','version','exclusionReason','anchor','offsetMinutes','enabledAt','branchIds']),'INVALID_AUTOMATION_RULE','Неизвестный параметр правила');
 requireThat(typeof input.id==='string'&&/^[\w:-]{1,100}$/.test(input.id)&&typeof input.name==='string'&&input.name.trim()&&input.name.length<=200,'INVALID_AUTOMATION_RULE','Укажите идентификатор и название правила');
 requireThat(AUTOMATION_EVENTS.includes(input.event)&&Array.isArray(input.stageIds)&&input.stageIds.length>0&&input.stageIds.length<=100&&input.stageIds.every(numeric)&&new Set(input.stageIds).size===input.stageIds.length,'INVALID_AUTOMATION_EVENT','Укажите событие и уникальные этапы');
 requireThat(typeof input.enabled==='boolean'&&Number.isInteger(input.version)&&input.version>=1&&minutes(input.delayMinutes),'INVALID_AUTOMATION_RULE','Укажите версию, состояние и задержку');
 if(input.sourceRuleId!==undefined)requireThat(typeof input.sourceRuleId==='string'&&/^\d+$/.test(input.sourceRuleId),'INVALID_AUTOMATION_RULE','Некорректный ID источника');
 if(input.exclusionReason!==undefined)requireThat(typeof input.exclusionReason==='string'&&!input.enabled,'AUTOMATION_EXCLUDED','Исключённое правило нельзя включить');
 if(input.enabledAt!==undefined)requireThat(typeof input.enabledAt==='string'&&Number.isFinite(Date.parse(input.enabledAt)),'INVALID_AUTOMATION_BOUNDARY','Некорректная граница включения');
 if(input.anchor!==undefined)requireThat(['visit_start','product_expiry'].includes(input.anchor)&&Number.isInteger(input.offsetMinutes)&&Math.abs(input.offsetMinutes)<=525600,'INVALID_AUTOMATION_ANCHOR','Некорректный относительный триггер');
 const predicate=input.predicate??{};
 requireThat(keys(predicate,['branchIds','excludedBranchIds','refusalReasonIds','remainingUnits','responsibleEmployeeIds','responsibleRoleIds']),'INVALID_AUTOMATION_PREDICATE','Неизвестное условие');
 for(const field of ['branchIds','excludedBranchIds','refusalReasonIds','responsibleEmployeeIds','responsibleRoleIds'])if(predicate[field]!==undefined)requireThat(Array.isArray(predicate[field])&&predicate[field].every(numeric),'INVALID_AUTOMATION_PREDICATE','Условие должно содержать сопоставленные IDs');
 if(predicate.remainingUnits!==undefined)requireThat(/^\d+(\.\d{1,4})?$/.test(predicate.remainingUnits),'INVALID_AUTOMATION_PREDICATE','Некорректный остаток');
 if(input.branchIds!==undefined)requireThat(Array.isArray(input.branchIds)&&input.branchIds.length>0&&input.branchIds.every(numeric),'INVALID_AUTOMATION_SCOPE','Укажите филиалы правила');
 requireThat(Array.isArray(input.effects)&&input.effects.length<=20&&(input.effects.length>0||!input.enabled),'INVALID_AUTOMATION_EFFECT','Укажите действия');
 for(const effect of input.effects){
  const shapes={create_task:['title','dueInMinutes','assignment','employeeIds','roleIds','taskType'],send_message:['templateId','connectionId','channel'],confirmation:['templateId','thankYouTemplateId','connectionId','targetStageId'],set_fields:['target','fields'],assign_responsible:['employeeId','relatedClient'],transition:['targetStageId'],classify_product:['emptyStageId','presentStageId'],repeat_lead:['targetStageId','copyFields'],link_client:[]};
  requireThat(object(effect)&&shapes[effect.code]&&keys(effect,['code',...shapes[effect.code]]),'INVALID_AUTOMATION_EFFECT','Неизвестное действие');
  if(effect.code==='create_task'){
   requireThat(typeof effect.title==='string'&&effect.title.trim()&&effect.title.length<=500&&minutes(effect.dueInMinutes)&&['lead_responsible','actor','unassigned','explicit','group'].includes(effect.assignment),'INVALID_AUTOMATION_TASK','Некорректная задача');
   if(effect.taskType!==undefined)requireThat(['Связаться','Записать','УПР','РОП','ОКК','Выполнить'].includes(effect.taskType),'INVALID_AUTOMATION_TASK','Неизвестный тип задачи');
   if(effect.assignment==='explicit')requireThat(Array.isArray(effect.employeeIds)&&effect.employeeIds.length>0&&effect.employeeIds.every(numeric),'AUTOMATION_MAPPING_REQUIRED','Сопоставьте сотрудников');
   if(effect.assignment==='group')requireThat(Array.isArray(effect.roleIds)&&effect.roleIds.length>0&&effect.roleIds.every(numeric),'AUTOMATION_MAPPING_REQUIRED','Сопоставьте группу сотрудников');
  }
  for(const field of ['templateId','thankYouTemplateId','connectionId','targetStageId','emptyStageId','presentStageId','employeeId'])if(Object.hasOwn(effect,field))requiredID(effect[field]);
  if(['send_message','confirmation'].includes(effect.code)){
   requiredID(effect.templateId);requiredID(effect.connectionId);
   if(effect.code==='send_message')requireThat(effect.channel==='telegram','AUTOMATION_CHANNEL_UNSUPPORTED','Разрешён только Telegram');
   else {requiredID(effect.thankYouTemplateId);requiredID(effect.targetStageId);}
  }
  if(['transition','repeat_lead'].includes(effect.code))requiredID(effect.targetStageId);
  if(effect.code==='repeat_lead'&&effect.copyFields!==undefined)requireThat(Array.isArray(effect.copyFields)&&effect.copyFields.every(field=>['note','preferred_service_id'].includes(field))&&new Set(effect.copyFields).size===effect.copyFields.length,'AUTOMATION_COPY_FIELD_FORBIDDEN','Нельзя копировать финансовые факты или активную запись');
  if(effect.code==='classify_product'){requiredID(effect.emptyStageId);requiredID(effect.presentStageId);}
  if(effect.code==='assign_responsible'){requiredID(effect.employeeId);if(effect.relatedClient!==undefined)requireThat(typeof effect.relatedClient==='boolean','INVALID_AUTOMATION_EFFECT','Некорректное назначение');}
  if(effect.code==='set_fields'){
   const fields=effect.target==='lead'?['reminder_enabled','refusal_process','refusal_stage','stage_entered_at']:effect.target==='client'?['client_type']:[];
   requireThat(keys(effect.fields,fields)&&Object.keys(effect.fields).length>0,'AUTOMATION_FIELD_FORBIDDEN','Поле не допускает автоматическую запись');
   if(Object.hasOwn(effect.fields,'stage_entered_at'))requireThat(effect.fields.stage_entered_at==='event_time','AUTOMATION_FIELD_FORBIDDEN','Дата берётся из события');
   if(Object.hasOwn(effect.fields,'reminder_enabled'))requireThat(typeof effect.fields.reminder_enabled==='boolean','AUTOMATION_FIELD_FORBIDDEN','Нужен логический флаг');
   if(Object.hasOwn(effect.fields,'refusal_stage'))requireThat(typeof effect.fields.refusal_stage==='string'&&effect.fields.refusal_stage.length<=200,'AUTOMATION_FIELD_FORBIDDEN','Некорректная метка отказа');
   if(Object.hasOwn(effect.fields,'refusal_process'))requireThat(['not_started','started'].includes(effect.fields.refusal_process),'AUTOMATION_FIELD_FORBIDDEN','Некорректный процесс отказа');
   if(Object.hasOwn(effect.fields,'client_type'))requireThat(effect.fields.client_type==='repeat','AUTOMATION_FIELD_FORBIDDEN','Некорректный тип клиента');
  }
 }
 return structuredClone({...input,predicate});
}
export async function automationSnapshot(tx){
 const rows=await tx.list('lifecycle_transitions',{where:{entity_kind:AUTOMATION_ENTITY},limit:501});
 requireThat(rows.length<=500,'AUTOMATION_RULE_LIMIT','Не больше 500 правил автоматизации');
 const rules=rows.map(row=>({...row.automation_config_json,enabled:row.active===true})).sort((a,b)=>a.id.localeCompare(b.id));
 return{version:digest(rules),rules};
}
export function automationActivationAccepted(tx){return process.env.EPILANIYA_AUTOMATION_ACCEPTED_NETWORK===tx.networkId&&process.env.EPILANIYA_AUTOMATION_ACCEPTED_RELEASE==='automation-resumed-20261001';}
export async function readLeadAutomationRules(tx,actor){authorizeCommand(actor,'WF-24');return {...await automationSnapshot(tx),activationAllowed:automationActivationAccepted(tx)};}
export async function saveLeadAutomationRules(tx,actor,request){
 authorizeCommand(actor,'WF-24');requireThat(String(request.networkId)===tx.networkId,'NETWORK_FORBIDDEN','Неверная сеть',403);
 requireThat(keys(request,['networkId','mode','expectedVersion','rules'])&&Array.isArray(request.rules)&&request.rules.length<=500,'INVALID_AUTOMATION_RULES','Некорректный список правил');
 const pendingJobs=await tx.list('scheduled_actions',{where:{action_code:AUTOMATION_ACTION},limit:100000});
 for(const clientId of [...new Set(pendingJobs.filter(j=>['pending','retry','claimed'].includes(j.state)).map(j=>j.payload_json.clientId))].sort())await tx.lock(`client:${tx.networkId}:${clientId}`);
 await tx.lock(`lead-pipeline:${tx.networkId}`);
 const current=await automationSnapshot(tx);requireThat(request.expectedVersion===current.version,'AUTOMATION_VERSION_CONFLICT','Правила уже изменены; обновите данные',409);
 const oldRows=await tx.list('lifecycle_transitions',{where:{entity_kind:AUTOMATION_ENTITY},limit:500}),old=new Map(oldRows.map(x=>[x.automation_config_json.id,x]));
 const seen=new Set();
 for(const input of request.rules){
  const rule=validateAutomationRule(input);requireThat(!rule.enabled||automationActivationAccepted(tx),'AUTOMATION_ACTIVATION_NOT_ACCEPTED','Включение доступно после проверки release в native TEST',409);requireThat(!seen.has(rule.id),'DUPLICATE_AUTOMATION_RULE','Правило повторяется');seen.add(rule.id);
  const previous=old.get(rule.id),saved=previous?{...previous.automation_config_json,enabled:previous.active===true}:undefined;
  for(const stageId of [...rule.stageIds,...rule.effects.flatMap(e=>[e.targetStageId,e.emptyStageId,e.presentStageId].filter(Boolean))]){const stage=await tx.get('lifecycle_states',stageId);requireRecord(actor,stage);requireThat(stage.entity_kind==='lead'&&(!rule.enabled||stage.active),'INVALID_AUTOMATION_STAGE','Этап автоматизации недоступен');}
  for(const branchId of [...(rule.branchIds??[]),...(rule.predicate.branchIds??[]),...(rule.predicate.excludedBranchIds??[])]){requireBranch(actor,branchId);requireRecord(actor,await tx.get('branches',branchId));}
  for(const reasonId of rule.predicate.refusalReasonIds??[])requireRecord(actor,await tx.get('decline_reasons',reasonId));
  for(const effect of rule.effects)for(const [key,handle]of [['employeeId','employees'],['templateId','message_templates'],['thankYouTemplateId','message_templates'],['connectionId','integration_connections']])if(effect[key])requireRecord(actor,await tx.get(handle,effect[key]));
  if(saved){
   const content=r=>{const{version,enabledAt,...rest}=r;return rest;};
   if(digest(content(saved))!==digest(content(rule)))requireThat(rule.version===saved.version+1,'AUTOMATION_RULE_VERSION_REQUIRED','Изменённому правилу нужна следующая версия',409);
   else requireThat(rule.version===saved.version,'AUTOMATION_RULE_VERSION_REQUIRED','Версия неизменённого правила не меняется',409);
  }
  // The server owns the activation boundary; callers cannot backdate a rollout.
  rule.enabledAt=rule.enabled?(saved?.enabled&&saved.version===rule.version?saved.enabledAt:new Date().toISOString()):saved?.enabledAt;
  // Preserve the native row revision and audit history for unchanged rules.
  if(previous&&digest(saved)===digest(rule))continue;
  const fields={entity_kind:AUTOMATION_ENTITY,name:rule.name,from_state_id:rule.stageIds[0],to_state_id:rule.stageIds[0],action_code:rule.id,allowed_role_ids_json:[],conditions_json:[],effect_codes_json:[],automation_config_json:rule,active:rule.enabled};
  if(previous)await tx.update('lifecycle_transitions',previous.recordID,fields,{audit:true});else await tx.create('lifecycle_transitions',fields,{audit:true});
 }
 for(const previous of oldRows)if(!seen.has(previous.automation_config_json.id)&&previous.active)await tx.update('lifecycle_transitions',previous.recordID,{active:false,automation_config_json:{...previous.automation_config_json,enabled:false,version:previous.automation_config_json.version+1}},{audit:true});
 const next=await automationSnapshot(tx),versions=new Map(next.rules.map(x=>[x.id,x]));
 for(const job of await tx.list('scheduled_actions',{where:{action_code:AUTOMATION_ACTION},limit:100000})){
  const rule=versions.get(job.payload_json?.ruleId);
  if((!rule?.enabled||rule.version!==job.payload_json?.ruleVersion)&&['pending','retry','claimed'].includes(job.state)&&!job.payload_json?.send){await tx.lock(`scheduled:${job.recordID}`);await tx.update('scheduled_actions',job.recordID,{state:'cancelled',lease_until:null,result_json:{...job.result_json,outcome:'cancelled',reason:'rule_disabled_or_replaced'}},{audit:true});}
 }
 return{automationRules:{...next,activationAllowed:automationActivationAccepted(tx)}};
}
