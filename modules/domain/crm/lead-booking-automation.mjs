import {initialLeadStage,pipelineCode} from './lead-pipeline-scope.mjs';
import {authorizeCommand,requireRecord,filterRecords} from '../access/auth.mjs';
import {requireThat} from '../errors.mjs';
import {automationSnapshot} from './lead-automation-config.mjs';
import {automationPredicate,dispatchLeadAutomation} from './lead-automation.mjs';
import {transition,leadTransition} from './clients.mjs';

// B2 is the approved booking confirmation; no new/43rd source rule is created.
export const BOOKING_SOURCE_RULE='31830507';
export async function prepareBookingLeadAutomation(tx,actor,r){
 if(r.origin==='widget'||r.seriesId)return null;
 const configured=(await automationSnapshot(tx)).rules.filter(rule=>rule.enabled&&rule.sourceRuleId===BOOKING_SOURCE_RULE&&(!rule.branchIds?.length||rule.branchIds.includes(r.branchId)));
 if(!configured.length)return null;
 const operation=tx.operationId?await tx.get('business_operations',tx.operationId):null;
 const acceptedAt=operation?.accepted_at;
 const rules=configured.filter(rule=>rule.enabledAt&&(!acceptedAt||acceptedAt>=rule.enabledAt));
 if(!rules.length)return null;
 requireThat(rules.length===1,'AUTOMATION_BOOKING_AMBIGUOUS','Подтверждение записи настроено неоднозначно',409);
 authorizeCommand(actor,'WF-04');
 const rule=rules[0];
 // Client lock is already held by WF04; pipeline precedes lead row everywhere.
 await tx.lock(`lead-pipeline:${tx.networkId}`);
 let lead;
 if(r.leadId){
  lead=await tx.get('leads',r.leadId,{lock:true});requireRecord(actor,lead);
  requireThat(filterRecords(actor,'leads',[lead]).length===1,'ROLE_FORBIDDEN','Нет доступа к заявке',403);
  requireThat(lead.client_id===r.clientId,'VISIT_LEAD_MISMATCH','Заявка должна принадлежать клиенту записи',409);
  // The booking is allowed across branches. The existing confirmation route
  // still belongs to the lead's branch and must not send for a different one.
  if(lead.branch_id!==r.branchId)return null;
  requireThat(Number.isSafeInteger(r.expectedLeadRevision)&&r.expectedLeadRevision===lead.revision,'LEAD_REVISION_CONFLICT','Обновите версию заявки перед записью',409);
 }else{
  const initial=[await initialLeadStage(tx)];
  lead={client_id:r.clientId,branch_id:r.branchId,source_id:r.sourceId,stage_id:initial[0].recordID};
 }
 if(!await automationPredicate(tx,actor,lead,rule.predicate??{}))return null;
 const states=await tx.list('lifecycle_states',{where:{entity_kind:'lead',code:'amo_booked',active:'true'},limit:2});
 requireThat(states.length===1&&rule.stageIds.includes(states[0].recordID),'AUTOMATION_BOOKING_STAGE_REQUIRED','Сопоставьте этап «Записан на процедуру»');
 const current=await tx.get('lifecycle_states',lead.stage_id);if(pipelineCode(current)!==pipelineCode(states[0]))return null;requireThat(current.active&&!current.is_terminal&&!lead.closed_at,'LEAD_CLOSED','Заявка закрыта',409);
 let actionCode;
 if(lead.stage_id!==states[0].recordID){authorizeCommand(actor,'WF-03');actionCode=(await transition(tx,actor,'lead',lead,states[0].recordID)).rule.action_code;}
 const effects=rule.effects.filter(effect=>effect.code==='send_message');
 requireThat(effects.length===1&&effects[0].channel==='telegram','AUTOMATION_BOOKING_TEMPLATE_REQUIRED','Сопоставьте единственное Telegram-подтверждение');
 const template=await tx.get('message_templates',effects[0].templateId);requireRecord(actor,template);
 requireThat(template.active===true,'AUTOMATION_TEMPLATE_DISABLED','Шаблон подтверждения отключён');
 return {ruleId:rule.id,targetStageId:states[0].recordID,actionCode,leadId:lead.recordID,leadRevision:lead.revision};
}

/** Inside WF04 business savepoint: visit + registered transition + durable job commit together. */
export async function completeBookingLeadAutomation(tx,actor,visit,plan){
 if(!plan)return {jobs:[],skipped:'booking_automation_disabled_or_outside_scope'};
 let lead=await tx.get('leads',visit.lead_id,{lock:true});requireRecord(actor,lead);
 requireThat(lead.client_id===visit.client_id&&lead.branch_id===visit.branch_id,'VISIT_LEAD_MISMATCH','Контекст заявки изменён',409);
 if(plan.leadId)requireThat(lead.recordID===plan.leadId&&lead.revision===plan.leadRevision,'LEAD_REVISION_CONFLICT','Версия заявки изменена',409);
 if(lead.stage_id!==plan.targetStageId){
  lead=(await leadTransition(tx,actor,{networkId:tx.networkId,leadId:lead.recordID,stateId:plan.targetStageId,actionCode:plan.actionCode,expectedRevision:lead.revision},{automationVisitId:visit.recordID,automationExcludeSourceRuleIds:[BOOKING_SOURCE_RULE],automationExcludeAnchors:true})).lead;
 }
 const operation=tx.operationId?await tx.get('business_operations',tx.operationId):null;
 const occurredAt=operation?.accepted_at??visit.createdAt;
 requireThat(typeof occurredAt==='string'&&Number.isFinite(Date.parse(occurredAt)),'AUTOMATION_EVENT_TIME_REQUIRED','Не определено время принятой записи');
 const automation=await dispatchLeadAutomation(tx,actor,lead,'visit_changed',{eventId:`visit:create:${visit.recordID}:${tx.operationId??visit.revision}`,visitId:visit.recordID,occurredAt,bookingCreated:true});
 const jobs=automation.jobs.filter(job=>job.payload_json.ruleId===plan.ruleId);
 requireThat(jobs.length===1&&['pending','retry','claimed'].includes(jobs[0].state),'AUTOMATION_BOOKING_QUEUE_REQUIRED','Подтверждение не поставлено в очередь',409);
 return automation;
}
