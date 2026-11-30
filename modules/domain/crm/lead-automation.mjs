import {requireLeadProductReference} from './lead-product-reference.mjs';
import {authorizeCommand,requireRecord,requireBranch} from '../access/auth.mjs';
import {requireThat} from '../errors.mjs';
import {digest} from '../store.mjs';
import {nonnegativeQuantity} from '../math.mjs';
import {automationSnapshot,AUTOMATION_ACTION} from './lead-automation-config.mjs';
import {saveSalesTask,validateTaskAssignee} from './sales-tasks.mjs';
import {selectAutomationMessageTarget} from '../operations/automation-message-target.mjs';
import {normalizeConnection} from '../../integrations/providers.mjs';

const now=()=>new Date().toISOString();
const after=(at,minutes)=>new Date(Date.parse(at)+minutes*60000).toISOString();
const productDependent=rule=>rule?.anchor==='product_expiry'||rule?.predicate?.remainingUnits!==undefined||rule?.effects?.some(effect=>effect.code==='classify_product');
const pending=['pending','retry','claimed'];
const terminalVisit=async(tx,visit)=>!visit||(await tx.get('lifecycle_states',visit.state_id)).is_terminal===true;
const finish=(tx,job,outcome,extra={})=>tx.update('scheduled_actions',job.recordID,{state:outcome==='cancelled'?'cancelled':outcome==='failed'?'failed':'done',lease_until:null,last_error_code:extra.errorCode??null,result_json:{...job.result_json,outcome,...extra}},{audit:true});
const advance=(tx,job,step,dueAt,patch={})=>{const{outcome,reason,errorCode,...progress}=job.result_json??{};return tx.update('scheduled_actions',job.recordID,{state:'pending',lease_until:null,due_at:dueAt,last_error_code:null,payload_json:{...job.payload_json,...patch,step},result_json:{...progress,step,dueAt,...(outcome?{previousOutcome:outcome}:{})}},{audit:true});};

export async function selectedAutomationProduct(tx,actor,lead){
 if(lead.selected_product_id)return requireLeadProductReference(tx,actor,lead,await tx.get('client_products',lead.selected_product_id));
 let products=await tx.list('client_products',{where:{client_id:lead.client_id,kind:'package'},limit:101});
 requireThat(products.length<=100,'AUTOMATION_PRODUCT_AMBIGUOUS','Каталог абонементов требует явного выбора',409);
 products=products.filter(p=>p.client_id===lead.client_id&&p.kind==='package'&&['active','exhausted','expired'].includes(p.state)&&(!p.allowed_branch_ids?.length||p.allowed_branch_ids.includes(lead.branch_id)));
 requireThat(products.length<=1,'AUTOMATION_PRODUCT_AMBIGUOUS','Выберите однозначный авторитетный абонемент',409);
 for(const product of products)await requireLeadProductReference(tx,actor,lead,product);
 return products[0]??null;
}
async function selectedVisit(tx,actor,lead,visitId){
 const rows=visitId?[await tx.get('visits',visitId)]:await tx.list('visits',{where:{lead_id:lead.recordID},limit:101});const active=[];
 for(const visit of rows)if(visit.lead_id===lead.recordID&&visit.client_id===lead.client_id&&visit.branch_id===lead.branch_id&&!await terminalVisit(tx,visit))active.push(visit);
 requireThat(active.length<=1,'AUTOMATION_VISIT_AMBIGUOUS','Нельзя выбрать единственную запись заявки',409);
 for(const visit of active)requireRecord(actor,visit);return active[0]??null;
}
export async function automationPredicate(tx,actor,lead,predicate){
 if(predicate.branchIds?.length&&!predicate.branchIds.includes(lead.branch_id))return false;
 if(predicate.excludedBranchIds?.includes(lead.branch_id))return false;
 if(predicate.refusalReasonIds?.length&&!predicate.refusalReasonIds.includes(lead.refusal_reason_id))return false;
 if(predicate.responsibleEmployeeIds?.length&&!predicate.responsibleEmployeeIds.includes(lead.responsible_employee_id))return false;
 if(predicate.responsibleRoleIds?.length){if(!lead.responsible_employee_id)return false;const employee=await tx.get('employees',lead.responsible_employee_id);requireRecord(actor,employee);const membership=await tx.query("SELECT 1 FROM role_members rm JOIN roles r ON r.id=rm.rel_role WHERE rm.rel_resource=$1 AND rm.rel_role::text=ANY($2::text[]) AND r.deleted_at IS NULL AND r.archived_at IS NULL LIMIT 1",['corteza::system:user/'+employee.user_id,predicate.responsibleRoleIds]);if(!membership.rows.length)return false;}
 if(predicate.remainingUnits!==undefined){const product=await selectedAutomationProduct(tx,actor,lead);if(!product)return false;const units=await tx.list('client_product_units',{where:{client_product_id:product.recordID},limit:1000});const count=units.filter(u=>u.unit_kind==='procedure').reduce((n,u)=>n+nonnegativeQuantity(u.remaining_quantity),0n);if(count!==nonnegativeQuantity(predicate.remainingUnits))return false;}
 return true;
}
export async function dispatchLeadAutomation(tx,actor,lead,event,{eventId,occurredAt=now(),visitId,productId,selectionChanged=false,bookingCreated=false,excludeSourceRuleIds=[],onlySourceRuleIds,excludeAnchors=false}={}){
 requireRecord(actor,lead);await tx.lock(`client:${tx.networkId}:${lead.client_id}`);await tx.lock(`lead-pipeline:${tx.networkId}`);
 const rules=(await automationSnapshot(tx)).rules;
 if(!rules.length)return{jobs:[]};
 let current=await tx.get('leads',lead.recordID,{lock:true});
 if(['lead_created','stage_entered'].includes(event)){
  const entry=eventId??`${event}:${lead.recordID}:${lead.revision}`;
  if(current.automation_entry_key!==entry)current=await tx.update('leads',lead.recordID,{automation_entry_key:entry,stage_entered_at:occurredAt});
 }
 const jobs=[];
 for(const rule of rules){
  if(excludeAnchors&&rule.anchor||onlySourceRuleIds&&!onlySourceRuleIds.includes(rule.sourceRuleId)||excludeSourceRuleIds.includes(rule.sourceRuleId)||!rule.enabled||!rule.enabledAt||occurredAt<rule.enabledAt||!rule.stageIds.includes(current.stage_id)||rule.branchIds?.length&&!rule.branchIds.includes(current.branch_id))continue;
  const stageEvent=['lead_created','stage_entered'].includes(event),eligible=!!rule.anchor&&stageEvent||rule.event===event||rule.event==='created_or_entered'&&stageEvent||rule.anchor==='visit_start'&&event==='visit_changed'||rule.anchor==='product_expiry'&&event==='product_changed'||selectionChanged&&productDependent(rule)||bookingCreated&&rule.sourceRuleId==='31830507';
  if(!eligible)continue;
  const key=`automation:${rule.id}:v${rule.version}:${current.recordID}:${digest({event,eventId:eventId??current.automation_entry_key,visitId,productId}).slice(0,32)}`;
  await tx.lock(`automation:${tx.networkId}:${key}`);const prior=await tx.list('scheduled_actions',{where:{dedupe_key:key},limit:1});if(prior.length){jobs.push(prior[0]);continue;}
  const context={ruleId:rule.id,ruleVersion:rule.version,ruleSnapshot:rule,eventId:eventId??current.automation_entry_key,entryKey:current.automation_entry_key,leadId:current.recordID,clientId:current.client_id,branchId:current.branch_id,networkId:tx.networkId,actorId:actor.id,occurredAt,triggerEvent:event,responsibleEmployeeId:current.responsible_employee_id,repeatSnapshot:{source_id:current.source_id,touchpoint_id:current.touchpoint_id,preferred_service_id:current.preferred_service_id,note:current.note,communication_thread_ids:current.communication_thread_ids??[],selected_product_id:current.selected_product_id},step:'effects',effectIndex:0};
  const baseAt=selectionChanged&&!rule.anchor&&['stage_entered','created_or_entered','lead_created'].includes(rule.event)&&current.stage_entered_at?current.stage_entered_at:occurredAt;
  let due=after(baseAt,rule.delayMinutes),reason;
  context.templatePins={};
  try{
   for(const templateId of [...new Set(rule.effects.flatMap(e=>[e.templateId,e.thankYouTemplateId].filter(Boolean)))]){const template=await tx.get('message_templates',templateId);requireRecord(actor,template);context.templatePins[templateId]=templateDigest(template);}
   if(!await automationPredicate(tx,actor,current,rule.predicate??{}))reason='predicate_not_matched';
   if(rule.anchor==='visit_start'||rule.effects.some(e=>e.code==='confirmation')||visitId&&rule.effects.some(e=>e.code==='send_message')){const visit=await selectedVisit(tx,actor,current,visitId);if(!visit)reason='active_visit_required';else{context.visitId=visit.recordID;context.visitAnchor=visit.starts_at;context.visitRevision=visit.revision;}}
   if(rule.anchor==='product_expiry'){const product=await selectedAutomationProduct(tx,actor,current);if(!product||!product.expires_at)reason='product_expiry_required';else{context.productId=product.recordID;context.productAnchor=product.expires_at;}}
   if(rule.anchor){const anchor=rule.anchor==='visit_start'?context.visitAnchor:context.productAnchor;if(anchor){const trigger=after(anchor,rule.offsetMinutes);if(trigger<occurredAt)reason='anchor_trigger_already_passed';due=after(trigger,rule.delayMinutes);}}
  }catch(error){reason=error.code??'AUTOMATION_CONFIGURATION_REQUIRED';}
  jobs.push(await tx.create('scheduled_actions',{action_code:AUTOMATION_ACTION,entity_kind:'leads',record_id:current.recordID,branch_id:current.branch_id,due_at:due,payload_json:context,state:reason?'done':'pending',dedupe_key:key,attempts:'0',result_json:reason?{outcome:'skipped',reason}:{}},{audit:true}));
 }
 // Cancels earlier entries, including a move between two stages covered by one rule.
 for(const job of await tx.list('scheduled_actions',{where:{action_code:AUTOMATION_ACTION,record_id:current.recordID},limit:100000}))if(pending.includes(job.state)&&job.payload_json.entryKey!==current.automation_entry_key&&!job.payload_json.send){await tx.lock(`scheduled:${job.recordID}`);await finish(tx,job,'cancelled',{reason:'stage_entry_changed'});}
 return{jobs,lead:current};
}

/** Domain lifecycle bridge for booking/product owners. Call inside their transaction. */
export async function replanLeadAutomation(tx,actor,{leadId,visitId,productId,event,eventId,occurredAt=now(),selectionChanged=false,bookingCreated=false}){
 requireThat(['visit_changed','product_changed'].includes(event),'INVALID_AUTOMATION_EVENT','Некорректный lifecycle hook');
 requireThat(typeof eventId==='string'&&eventId.length>0,'AUTOMATION_EVENT_ID_REQUIRED','Lifecycle hook требует устойчивый ID события');
 const lead=await tx.get('leads',leadId);requireRecord(actor,lead);await tx.lock(`client:${tx.networkId}:${lead.client_id}`);await tx.lock(`lead-pipeline:${tx.networkId}`);
 const eventJobs=(await tx.list('scheduled_actions',{where:{action_code:AUTOMATION_ACTION,record_id:lead.recordID},limit:100000})).filter(j=>j.payload_json.triggerEvent===event&&j.payload_json.eventId===eventId);
 if(eventJobs.length){for(const job of eventJobs){const p=job.payload_json;if(event==='visit_changed'&&p.visitId){const current=await tx.get('visits',p.visitId);requireThat(current.starts_at===p.visitAnchor,'AUTOMATION_EVENT_CONFLICT','Событие повторено с изменённой датой',409);}if(event==='product_changed'&&p.productId){const current=await tx.get('client_products',p.productId);requireThat(current.expires_at===p.productAnchor,'AUTOMATION_EVENT_CONFLICT','Событие повторено с изменённым окончанием',409);}}return{jobs:eventJobs,duplicate:true};}
 for(const job of await tx.list('scheduled_actions',{where:{action_code:AUTOMATION_ACTION,record_id:lead.recordID},limit:100000})){
  const payload=job.payload_json;if(!pending.includes(job.state))continue;
  const affected=selectionChanged&&productDependent(payload.ruleSnapshot)||event==='visit_changed'&&payload.visitId&&(visitId?payload.visitId===String(visitId):true)||event==='product_changed'&&payload.productId&&(productId?payload.productId===String(productId):true);
  if(affected){await tx.lock(`scheduled:${job.recordID}`);if(payload.send)await tx.update('scheduled_actions',job.recordID,{payload_json:{...payload,cancelRequested:'anchor_changed'}},{audit:true});else await finish(tx,job,'cancelled',{reason:'anchor_changed'});}
 }
 return dispatchLeadAutomation(tx,actor,lead,event,{eventId,occurredAt,visitId,productId,selectionChanged,bookingCreated});
}
async function auditAutomationAttention(tx,leadId,data){
 if(!tx.audit)return{};
 if(tx.query)await tx.query('SAVEPOINT automation_attention_audit');
 try{await tx.audit('leads',leadId,'automation_needs_attention',null,data);if(tx.query)await tx.query('RELEASE SAVEPOINT automation_attention_audit');return{};}
 catch{if(tx.query){await tx.query('ROLLBACK TO SAVEPOINT automation_attention_audit');await tx.query('RELEASE SAVEPOINT automation_attention_audit');}return{auditFailed:true};}
}
export async function safeDispatchLeadAutomation(tx,actor,lead,event,options){
 if(tx.query)await tx.query('SAVEPOINT lead_automation_dispatch');
 try{const result=await dispatchLeadAutomation(tx,actor,lead,event,options);if(tx.query)await tx.query('RELEASE SAVEPOINT lead_automation_dispatch');return result;}
 catch(error){if(tx.query){await tx.query('ROLLBACK TO SAVEPOINT lead_automation_dispatch');await tx.query('RELEASE SAVEPOINT lead_automation_dispatch');}const audit=await auditAutomationAttention(tx,lead.recordID,{event,code:error.code??'AUTOMATION_FAILED'});return{jobs:[],requiresAttention:true,code:error.code??'AUTOMATION_FAILED',...audit};}
}
/** Booking/product owners can keep an automation error outside the manual action. */
export async function safeReplanLeadAutomation(tx,actor,options){
 if(tx.query)await tx.query('SAVEPOINT lead_automation_replan');
 try{const result=await replanLeadAutomation(tx,actor,options);if(tx.query)await tx.query('RELEASE SAVEPOINT lead_automation_replan');return result;}
 catch(error){if(tx.query){await tx.query('ROLLBACK TO SAVEPOINT lead_automation_replan');await tx.query('RELEASE SAVEPOINT lead_automation_replan');}const audit=await auditAutomationAttention(tx,options.leadId,{event:options.event,eventId:options.eventId,code:error.code??'AUTOMATION_FAILED'});return{jobs:[],requiresAttention:true,code:error.code??'AUTOMATION_FAILED',...audit};}
}
export async function automationGuard(tx,actor,job){
 const p=job.payload_json,lead=await tx.get('leads',p.leadId);requireRecord(actor,lead);
 if(p.networkId!==tx.networkId||lead.client_id!==p.clientId||lead.branch_id!==p.branchId)return{reason:'context_changed',lead};
 const rule=(await automationSnapshot(tx)).rules.find(r=>r.id===p.ruleId);
 if(!rule?.enabled||rule.version!==p.ruleVersion)return{reason:'rule_disabled_or_replaced',lead};
 if(lead.automation_entry_key!==p.entryKey||!rule.stageIds.includes(lead.stage_id))return{reason:'stage_entry_changed',lead};
 if(p.cancelRequested)return{reason:p.cancelRequested,lead};
 if(productDependent(rule)&&(p.repeatSnapshot?.selected_product_id??null)!==(lead.selected_product_id??null))return{reason:'product_selection_changed',lead};
 if(p.visitId){const visit=await tx.get('visits',p.visitId,{optional:true});if(!visit||visit.client_id!==p.clientId||visit.lead_id!==p.leadId||visit.branch_id!==p.branchId||visit.starts_at!==p.visitAnchor||await terminalVisit(tx,visit))return{reason:'visit_anchor_changed_or_terminal',lead};}
 if(p.productId){const product=await selectedAutomationProduct(tx,actor,lead);if(product?.recordID!==p.productId||product.expires_at!==p.productAnchor)return{reason:'product_anchor_changed',lead};}
 return{lead,rule};
}
async function assignees(tx,actor,lead,effect,eventActorId=actor.id){
 if(effect.assignment==='unassigned')return[null];if(effect.assignment==='actor')return[await validateTaskAssignee(tx,actor,eventActorId,lead.branch_id)];
 let employees=[];
 if(effect.assignment==='lead_responsible'){requireThat(lead.responsible_employee_id,'AUTOMATION_ASSIGNEE_REQUIRED','У заявки нет ответственного');employees=[await tx.get('employees',lead.responsible_employee_id)];}
 if(effect.assignment==='explicit')employees=await Promise.all(effect.employeeIds.map(id=>tx.get('employees',id)));
 if(effect.assignment==='group'){
  const members=(await tx.query('SELECT DISTINCT rm.rel_resource FROM role_members rm JOIN roles r ON r.id=rm.rel_role WHERE rm.rel_role::text=ANY($1::text[]) AND r.deleted_at IS NULL AND r.archived_at IS NULL',[effect.roleIds])).rows.map(x=>String(x.rel_resource).replace('corteza::system:user/',''));
  employees=(await tx.list('employees',{where:{status:'active'},limit:10000})).filter(e=>members.includes(e.user_id));
 }
 const users=[];for(const employee of employees){requireRecord(actor,employee);requireThat(employee.status==='active'&&employee.user_id,'AUTOMATION_ASSIGNEE_REQUIRED','Сотрудник отключён или не связан с пользователем');try{users.push(await validateTaskAssignee(tx,actor,employee.user_id,lead.branch_id));}catch(error){if(effect.assignment!=='group')throw error;}}
 requireThat(users.length>0,'AUTOMATION_GROUP_UNMAPPED','Нет доступного исполнителя в группе');return[...new Set(users)].sort();
}
export async function createAutomationTasks(tx,actor,lead,effect,key,{eventActorId=actor.id}={}){
 const tasks=[];for(const user of await assignees(tx,actor,lead,effect,eventActorId)){const dedupe=`${key}:assignee:${user??'none'}`;await tx.lock(`task:${tx.networkId}:${dedupe}`);const prior=await tx.list('sales_tasks',{where:{dedupe_key:dedupe},limit:1});if(prior.length){tasks.push(prior[0]);continue;}const{task}=await saveSalesTask(tx,actor,{mode:'task_save',leadId:lead.recordID,title:effect.title,dueAt:after(now(),effect.dueInMinutes),assignedTo:user});tasks.push(await tx.update('sales_tasks',task.recordID,{dedupe_key:dedupe,...(effect.taskType?{task_type:effect.taskType}:{})},{audit:true}));}return tasks;
}
async function changeStage(tx,actor,lead,targetStageId,ctx){
 if(lead.stage_id===targetStageId)return lead;authorizeCommand(actor,'WF-03');
 const result=await ctx.engine.handlers['WF-03'](tx,actor,{leadId:lead.recordID,stateId:targetStageId,expectedRevision:lead.revision},{...ctx,key:`automation:${ctx.jobId}:stage`});return result.lead;
}
async function repeatLead(tx,actor,lead,effect,job){
 authorizeCommand(actor,'WF-02');const target=await tx.get('lifecycle_states',effect.targetStageId);requireRecord(actor,target);requireThat(target.active&&target.entity_kind==='lead'&&!target.is_terminal,'AUTOMATION_REPEAT_STAGE_INVALID','Новая заявка требует открытого активного этапа');
 const key=`repeat:${job.dedupe_key}`;await tx.lock(`automation:${tx.networkId}:${key}`);const prior=await tx.list('leads',{where:{automation_origin_key:key},limit:1});if(prior.length)return prior[0];
 const client=await tx.get('clients',lead.client_id);requireRecord(actor,client);requireThat(client.active&&!client.merged_into_id,'CLIENT_INACTIVE','Клиент неактивен');requireBranch(actor,lead.branch_id);
 const snapshot=job.payload_json.repeatSnapshot??lead,responsibleEmployeeId=job.payload_json.responsibleEmployeeId;
 const source=await tx.get('channels',snapshot.source_id);requireThat(source.active,'SOURCE_INACTIVE','Источник отключён');
 if(responsibleEmployeeId)await assignees(tx,actor,{...lead,responsible_employee_id:responsibleEmployeeId},{assignment:'lead_responsible'});
 const repeated=await tx.create('leads',{client_id:lead.client_id,branch_id:lead.branch_id,stage_id:target.recordID,responsible_employee_id:responsibleEmployeeId,source_id:snapshot.source_id,touchpoint_id:snapshot.touchpoint_id,communication_thread_ids:snapshot.communication_thread_ids??[],origin:'integration',...Object.fromEntries((effect.copyFields??[]).map(field=>[field,snapshot[field]])),source_lead_id:lead.recordID,selected_product_id:snapshot.selected_product_id,automation_origin_key:key},{audit:true});
 // No acquisition touchpoint, copied appointment, sale, product or financial fact.
 const result=await safeDispatchLeadAutomation(tx,actor,repeated,'lead_created',{eventId:`repeat:${repeated.recordID}:1`});return result.lead??repeated;
}
const templateDigest=template=>digest({text:template.text,allowed_variables_json:template.allowed_variables_json,channel_codes_json:template.channel_codes_json});
async function messageVariables(tx,actor,lead,p,template){
 const allowed=template.allowed_variables_json;
 requireThat(Array.isArray(allowed),'INVALID_TEMPLATE_CONFIGURATION','Не настроены переменные шаблона');
 const required=[...new Set([...template.text.matchAll(/{{\s*([\w.]+)\s*}}/g)].map(match=>match[1]))];
 requireThat(required.every(key=>allowed.includes(key)),'INVALID_TEMPLATE_CONFIGURATION','Переменная шаблона не разрешена');
 const values={};
 if(required.includes('first_name')){const client=await tx.get('clients',lead.client_id);requireRecord(actor,client);requireThat(client.full_name?.trim(),'AUTOMATION_TEMPLATE_VARIABLE_REQUIRED','Не задано имя клиента');values.first_name=client.full_name.trim().split(/\s+/)[0];}
 if(required.some(key=>['services','employee','starts_at'].includes(key))){
  requireThat(p.visitId,'AUTOMATION_VISIT_REQUIRED','Нужна активная запись');const visit=await tx.get('visits',p.visitId);requireRecord(actor,visit);
  if(required.includes('employee')){const employee=await tx.get('employees',visit.employee_id);requireRecord(actor,employee);requireThat(employee.full_name,'AUTOMATION_TEMPLATE_VARIABLE_REQUIRED','Не задано имя сотрудника');values.employee=employee.full_name;}
  if(required.includes('starts_at')){const branch=await tx.get('branches',lead.branch_id);requireRecord(actor,branch);requireThat(branch.timezone,'AUTOMATION_TEMPLATE_VARIABLE_REQUIRED','Не задан часовой пояс филиала');values.starts_at=new Intl.DateTimeFormat('ru-RU',{timeZone:branch.timezone,dateStyle:'short',timeStyle:'short'}).format(new Date(visit.starts_at));}
  if(required.includes('services')){const services=[];for(const item of await tx.list('visit_items',{where:{visit_id:visit.recordID},limit:100})){const service=await tx.get('services',item.service_id);requireRecord(actor,service);services.push(service.name);}requireThat(services.length>0&&services.every(Boolean),'AUTOMATION_TEMPLATE_VARIABLE_REQUIRED','Не заданы услуги визита');values.services=services.join(', ');}
 }
 if(required.includes('branch')){const branch=await tx.get('branches',lead.branch_id);requireRecord(actor,branch);values.branch=branch.name;}
 requireThat(required.every(key=>typeof values[key]==='string'),'AUTOMATION_TEMPLATE_VARIABLE_REQUIRED','Переменные шаблона не сопоставлены');
 return values;
}
async function send(tx,actor,lead,effect,job,ctx,templateId){
 authorizeCommand(actor,'WF-18');const template=await tx.get('message_templates',templateId);requireRecord(actor,template);requireThat(job.payload_json.templatePins?.[templateId]===templateDigest(template),'AUTOMATION_TEMPLATE_CHANGED','Шаблон изменён после принятия события; нужна новая версия правила',409);
 const rawConnection=await tx.get('integration_connections',effect.connectionId,{optional:true});requireThat(rawConnection,'AUTOMATION_PROVIDER_UNAVAILABLE','Подключение недоступно');requireRecord(actor,rawConnection);const provider=await tx.get('providers',rawConnection.provider_id,{optional:true});requireThat(provider,'AUTOMATION_PROVIDER_UNAVAILABLE','Провайдер недоступен');requireRecord(actor,provider);const connection=normalizeConnection(rawConnection);
 requireThat(connection.enabled===true&&provider.active===true&&provider.adapter_key==='wazzup','AUTOMATION_PROVIDER_UNAVAILABLE','Подключение недоступно');
 requireThat(connection.branch_ids==null||Array.isArray(connection.branch_ids)&&(!connection.branch_ids.length||connection.branch_ids.includes(lead.branch_id)),'AUTOMATION_BRANCH_MISMATCH','Подключение не относится к филиалу заявки');
 const target=await selectAutomationMessageTarget(tx,actor,lead,connection);
 const contacts=(await tx.list('client_contacts',{where:{client_id:lead.client_id,kind:'phone',active:'true'},limit:101})).filter(c=>!c.provider_connection_id||c.provider_connection_id===effect.connectionId);requireThat(contacts.length<=100,'AUTOMATION_RECIPIENT_AMBIGUOUS','Слишком много контактов клиента');const primary=contacts.filter(c=>c.is_primary);const choices=primary.length?primary:contacts;
 requireThat(choices.length===1,'AUTOMATION_RECIPIENT_AMBIGUOUS','Нужен однозначный телефон клиента');
 const sent=await ctx.engine.handlers['WF-18'](tx,actor,{mode:'message',clientId:lead.client_id,leadId:lead.recordID,branchId:lead.branch_id,connectionId:effect.connectionId,contactId:choices[0].recordID,threadId:target.thread.recordID,templateId,variables:await messageVariables(tx,actor,lead,job.payload_json,template)},{...ctx,automationJobId:job.recordID,automationRecipientOrigin:target.origin,key:`${job.dedupe_key}:effect:${job.payload_json.effectIndex}:${job.payload_json.step}`});
 return {...sent,recipientOrigin:target.origin};
}
async function sendState(tx,send){
 const event=await tx.get('integration_events',send.eventId),message=send.messageId?await tx.get('messages',send.messageId):null;
 if(event.state==='unknown_effect'||event.state==='needs_attention')return'unknown';
 if(['sent','delivered','read'].includes(message?.state))return message.state;
 if(['accepted','delivered'].includes(event.state))return event.state;
 if(event.state==='done'&&event.result_json?.reconciliation?.outcome==='applied')return'accepted';
 if(event.state==='done'){const state=event.result_json?.receipt?.status??event.result_json?.receipt?.state??event.result_json?.state;if(['accepted','sent','delivered','read'].includes(state))return state;}
 if(event.state==='failed'||message?.state==='failed')return'failed';
 return'queued';
}

/** WF-15 calls this after job+client locks; all state/effects share its transaction. */
export async function reconcileLeadAutomation(tx,actor,job){
 authorizeCommand(actor,'WF-15');requireRecord(actor,job);requireThat(job.action_code===AUTOMATION_ACTION&&job.result_json?.outcome==='needs_attention'&&job.payload_json?.send,'AUTOMATION_RECONCILIATION_NOT_REQUIRED','Запуск не ожидает сверки отправки');
 await tx.lock(`client:${tx.networkId}:${job.payload_json.clientId}`);await tx.lock(`scheduled:${job.recordID}`);const current=await tx.get('scheduled_actions',job.recordID,{lock:true});
 const state=await sendState(tx,current.payload_json.send);requireThat(!['unknown','queued'].includes(state),'AUTOMATION_SEND_UNRESOLVED','Внешний эффект ещё не подтверждён',409);
 return advance(tx,current,current.payload_json.step,now());
}
export async function executeLeadAutomation(tx,actor,job,ctx){
 const p=job.payload_json;const guard=await automationGuard(tx,actor,job);let lead=guard.lead;
 // Inspect a committed outbox attempt before cancellation; never enqueue it again.
 if(p.send){const state=await sendState(tx,p.send);if(state==='unknown')return finish(tx,job,'needs_attention',{reason:'unknown_send',sendState:state,messageId:p.send.messageId});if(state==='queued'){if(Date.parse(now())-Date.parse(p.requestSentAt??p.send.enqueuedAt??p.occurredAt)>86400000)return finish(tx,job,'needs_attention',{reason:'send_receipt_overdue',sendState:state});return advance(tx,job,p.step,after(now(),1));}}
 if(guard.reason)return finish(tx,job,'cancelled',{reason:guard.reason,messageId:p.send?.messageId});
 const effect=p.ruleSnapshot.effects[p.effectIndex];requireThat(effect,'INVALID_AUTOMATION_STEP','Действие не найдено');
 ctx={...ctx,jobId:job.recordID};
 if(effect.code==='confirmation')return confirmationStep(tx,actor,job,lead,effect,ctx);
 if(p.step==='send_receipt'){
  const state=await sendState(tx,p.send);if(state==='failed')return finish(tx,job,'failed',{reason:'send_failed',messageId:p.send.messageId});
  return nextEffect(tx,job,{sendState:state,messageId:p.send.messageId});
 }
 if(!await automationPredicate(tx,actor,lead,p.ruleSnapshot.predicate??{}))return finish(tx,job,'skipped',{reason:'predicate_not_matched'});
 let result;
 switch(effect.code){
  case 'create_task':result={taskIds:(await createAutomationTasks(tx,actor,lead,effect,`${job.dedupe_key}:${p.effectIndex}`,{eventActorId:p.actorId})).map(t=>t.recordID)};break;
  case 'set_fields':{if(effect.target==='client')requireRecord(actor,await tx.get('clients',lead.client_id));const fields=Object.fromEntries(Object.entries(effect.fields).map(([key,value])=>[key,value==='event_time'?p.occurredAt:value]));result=await tx.update(effect.target==='client'?'clients':'leads',effect.target==='client'?lead.client_id:lead.recordID,fields,{audit:true});break;}
  case 'assign_responsible':{const employee=await tx.get('employees',effect.employeeId);requireRecord(actor,employee);await validateTaskAssignee(tx,actor,employee.user_id,lead.branch_id);requireThat(employee.status==='active','EMPLOYEE_INACTIVE','Сотрудник отключён');if(effect.relatedClient)requireRecord(actor,await tx.get('clients',lead.client_id));result=await tx.update('leads',lead.recordID,{responsible_employee_id:employee.recordID},{audit:true});if(effect.relatedClient)await tx.update('clients',lead.client_id,{responsible_employee_id:employee.recordID},{audit:true});break;}
  case 'transition':result=await changeStage(tx,actor,lead,effect.targetStageId,ctx);break;
  case 'classify_product':{const product=await selectedAutomationProduct(tx,actor,lead);result=await changeStage(tx,actor,lead,product?.issued_at||product?.expires_at?effect.presentStageId:effect.emptyStageId,ctx);break;}
  case 'repeat_lead':result={leadId:(await repeatLead(tx,actor,lead,effect,job)).recordID};break;
  case 'link_client':{const client=await tx.get('clients',lead.client_id);requireRecord(actor,client);requireThat(client.active&&!client.merged_into_id,'CLIENT_INACTIVE','Клиент неактивен');if(tx.audit)await tx.audit('leads',lead.recordID,'automation_link_existing_client',null,{clientId:client.recordID,sourceRuleId:p.ruleSnapshot.sourceRuleId,ruleVersion:p.ruleVersion,eventId:p.eventId});result={clientId:client.recordID};break;}
  case 'send_message':{const sent=await send(tx,actor,lead,effect,job,ctx,effect.templateId);requireThat(sent.eventId&&sent.message?.recordID,'AUTOMATION_SEND_RECEIPT_REQUIRED','Отправка не вернула очередь');return advance(tx,job,'send_receipt',after(now(),1),{send:{eventId:sent.eventId,messageId:sent.message.recordID,threadId:sent.message.thread_id,recipientOrigin:sent.recipientOrigin,enqueuedAt:now()}});}
  default:requireThat(false,'INVALID_AUTOMATION_EFFECT','Неизвестное действие');
 }
 return nextEffect(tx,job,result);
}
async function nextEffect(tx,job,result){
 const p=job.payload_json,index=p.effectIndex+1,completed=[...(p.completed??[]),{index:p.effectIndex,result}];
 if(index>=p.ruleSnapshot.effects.length)return finish(tx,job,'completed',{effects:completed,...(result?.taskIds?{taskIds:result.taskIds,taskId:result.taskIds[0]}:{})});
 return advance(tx,job,'effects',now(),{effectIndex:index,completed,send:null});
}
async function confirmationStep(tx,actor,job,lead,effect,ctx){
 const p=job.payload_json;
 if(p.step==='effects'){
  const sent=await send(tx,actor,lead,effect,job,ctx,effect.templateId);requireThat(sent.eventId&&sent.message?.recordID,'AUTOMATION_SEND_RECEIPT_REQUIRED','Отправка не вернула очередь');
  return advance(tx,job,'request_receipt',after(now(),1),{send:{eventId:sent.eventId,messageId:sent.message.recordID,threadId:sent.message.thread_id,recipientOrigin:sent.recipientOrigin,enqueuedAt:now()},requestSentAt:now()});
 }
 if(p.step==='request_receipt'){
  const state=await sendState(tx,p.send);if(state==='failed')return finish(tx,job,'failed',{reason:'request_send_failed'});
  const event=await tx.get('integration_events',p.send.eventId),acceptedAt=event.result_json?.queue?.finished_at??now(),deadline=after(acceptedAt,720);
  const patch={requestSend:p.send,send:null,replyDeadline:deadline,requestSendState:state};
  if(p.bufferedReply&&p.bufferedReply.occurredAt<=deadline)return advance(tx,job,'reply_check',after(p.bufferedReply.receivedAt,3),{...patch,replyText:p.bufferedReply.text,replyMessageId:p.bufferedReply.messageId,replyOccurredAt:p.bufferedReply.occurredAt});
  return advance(tx,job,'await_reply',deadline,patch);
 }
 if(p.step==='await_reply'){
  const tasks=await createAutomationTasks(tx,actor,lead,{title:'Позвонить клиенту, не подтвердил запись',taskType:'Выполнить',dueInMinutes:30,assignment:'lead_responsible'},`${job.dedupe_key}:timeout`);
  return finish(tx,job,'timeout_task_created',{taskIds:tasks.map(t=>t.recordID),taskId:tasks[0].recordID});
 }
 if(p.step==='reply_check'){
  if(!p.replyText.includes('+'))return finish(tx,job,'other_reply',{messageId:p.replyMessageId});
  return advance(tx,job,'thank_you_send',after(now(),5));
 }
 if(p.step==='thank_you_send'){
  // A definite local rejection is also an error branch in the source bot.
  if(tx.query)await tx.query('SAVEPOINT automation_thank_you');
  try{const sent=await send(tx,actor,lead,effect,job,ctx,effect.thankYouTemplateId);requireThat(sent.eventId&&sent.message?.recordID,'AUTOMATION_SEND_RECEIPT_REQUIRED','Отправка не вернула очередь');if(tx.query)await tx.query('RELEASE SAVEPOINT automation_thank_you');return advance(tx,job,'thank_you_receipt',after(now(),1),{send:{eventId:sent.eventId,messageId:sent.message.recordID,threadId:sent.message.thread_id,recipientOrigin:sent.recipientOrigin,enqueuedAt:now()}});}
  catch(error){if(tx.query){await tx.query('ROLLBACK TO SAVEPOINT automation_thank_you');await tx.query('RELEASE SAVEPOINT automation_thank_you');}if(['AUTOMATION_PROVIDER_UNAVAILABLE','AUTOMATION_BRANCH_MISMATCH','AUTOMATION_THREAD_LINK_INVALID','AUTOMATION_THREAD_UNAVAILABLE','AUTOMATION_RECIPIENT_AMBIGUOUS','INTEGRATION_NOT_CONFIGURED','INTEGRATION_CAPABILITY_UNAVAILABLE','INTEGRATION_CHANNEL_UNAVAILABLE','INTEGRATION_BRANCH_FORBIDDEN'].includes(error.code))throw error;return advance(tx,job,'confirm_stage',after(now(),3),{thankYouState:'failed',thankYouError:error.code??'SEND_FAILED'});}
 }
 if(p.step==='thank_you_receipt'){const state=await sendState(tx,p.send);const event=await tx.get('integration_events',p.send.eventId);return advance(tx,job,'confirm_stage',after(event.result_json?.queue?.finished_at??now(),3),{thankYouState:state,thankYouSend:p.send,send:null});}
 if(p.step==='confirm_stage'){const updated=await changeStage(tx,actor,lead,effect.targetStageId,ctx);return finish(tx,job,'confirmed',{leadId:updated.recordID,messageId:p.thankYouSend?.messageId,thankYouState:p.thankYouState});}
 requireThat(false,'INVALID_AUTOMATION_STEP','Неизвестный шаг подтверждения');
}

/** Correlate before generic inbound rules, even when more than one lead is open. */
export async function correlateAutomationReply(tx,actor,message,thread){
 if(message.direction!=='in'||message.client_id!==thread.client_id)return{handled:false};
 await tx.lock(`client:${tx.networkId}:${message.client_id}`);
 const candidates=(await tx.list('scheduled_actions',{where:{action_code:AUTOMATION_ACTION},limit:100000})).filter(j=>j.payload_json.clientId===message.client_id&&(j.payload_json.requestSend?.threadId===thread.recordID||j.payload_json.step==='request_receipt'&&j.payload_json.send?.threadId===thread.recordID));
 const active=[],buffers=[];let stale=false,consumed;
 for(const candidate of candidates){
  await tx.lock(`scheduled:${candidate.recordID}`);const job=await tx.get('scheduled_actions',candidate.recordID,{lock:true});requireRecord(actor,job);const p=job.payload_json;
  if(message.occurred_at<p.requestSentAt)continue;
  if(!pending.includes(job.state)){
   if(job.result_json?.outcome==='needs_attention'&&p.step==='request_receipt'){buffers.push(job);continue;}
   // Definite completed conversations release normal incoming routing. A cancelled
   // outstanding request cannot safely confirm a replacement visit: only its
   // original window or a confirmation-looking late reply requires review.
   if((job.state==='cancelled'||['cancelled','timeout_task_created'].includes(job.result_json?.outcome))&&(message.occurred_at<=(p.replyDeadline??after(p.requestSentAt,720))||String(message.text??'').includes('+')))stale=true;
   continue;
  }
  const guard=await automationGuard(tx,actor,job);
  if(guard.reason){await finish(tx,job,'cancelled',{reason:guard.reason});stale=true;continue;}
  if(p.step==='request_receipt')buffers.push(job);
  else if(p.step==='await_reply')active.push(job);
  else consumed=p.leadId;
 }
 if(stale||active.length+buffers.length>1)return{handled:true,requiresAttention:true,routingState:active.length+buffers.length>1||stale&&active.length+buffers.length?'ambiguous_confirmation':'stale_confirmation'};
 if(consumed)return{handled:true,leadId:consumed,routingState:'confirmation_reply_already_consumed'};
 if(buffers.length===1){
  const job=buffers[0],p=job.payload_json;
  if(!p.bufferedReply)await tx.update('scheduled_actions',job.recordID,{payload_json:{...p,bufferedReply:{text:message.text??'',messageId:message.recordID,occurredAt:message.occurred_at,receivedAt:now()}}},{audit:true});
  return{handled:true,leadId:p.leadId,requiresAttention:job.result_json?.outcome==='needs_attention',routingState:'confirmation_reply_buffered'};
 }
 if(!active.length)return{handled:false};
 const job=active[0],p=job.payload_json;
 if(message.occurred_at>p.replyDeadline||now()>=p.replyDeadline)return{handled:true,leadId:p.leadId,requiresAttention:true,routingState:'confirmation_reply_late'};
 await advance(tx,job,'reply_check',after(now(),3),{replyText:message.text??'',replyMessageId:message.recordID,replyOccurredAt:message.occurred_at});
 return{handled:true,leadId:p.leadId,routingState:'confirmation_reply_received'};
}
