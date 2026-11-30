import {setLeadNotePin} from './lead-note-pins.mjs';
import {editLeadNote} from './lead-note-edits.mjs';
import {initialLeadStage,requireSameLeadPipeline} from './lead-pipeline-scope.mjs';
import {structuredNameFields,classifyClientName} from './client-names.mjs';
import {saveClientPhone} from './client-phone.mjs';
import {safeDispatchLeadAutomation} from './lead-automation.mjs';
import {selectLeadProduct} from './lead-product-selection.mjs';
import {saveClientCategory} from './client-categories.mjs';
import {activeBonusCardPolicies,adjustClientBonus,insertNativeBonusCard,issueClientBonusCard} from '../finance/client-bonuses.mjs';
import {createTransitionTasks} from './sales-tasks.mjs';
import {requireThat} from '../errors.mjs';
import {localDateInZone,requireBranch,requireRecord} from '../access/auth.mjs';
import {requireOperationPermission} from '../access/operation-permissions.mjs';
import {integer,sumMoney} from '../math.mjs';
import {affectsClientBalance} from '../finance/client-balance.mjs';
import {digest} from '../store.mjs';
export const timestamp=()=>new Date().toISOString();
export function normalizeContact(kind,raw){
 let value=String(raw??'').trim();requireThat(value,'CONTACT_EMPTY','Пустой контакт');
 if(kind==='phone'){value=value.replace(/[^\d+]/g,'');if(/^8\d{10}$/.test(value))value='+7'+value.slice(1);else if(/^7\d{10}$/.test(value))value='+'+value;requireThat(/^\+[1-9]\d{7,14}$/.test(value),'INVALID_PHONE','Телефон должен содержать код страны');}
 else if(kind==='email'){value=value.toLowerCase();requireThat(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value),'INVALID_EMAIL','Некорректная почта');}
 else requireThat(kind==='messenger','INVALID_CONTACT','Неизвестный тип контакта');return value;
}
const AMO_IMPORT_TENANT='epilaniya:amocrm:main';
const amoNameTokens=value=>(String(value??'').toLowerCase().replaceAll('ё','е').match(/[а-яa-z]+/g)??[]).sort();
async function importAmoClient(tx,actor,r){
 const allowed=new Set(['networkId','mode','sourceSystem','sourceTenant','sourceYclientsClientId',
                        'sourceFileSha256','fullName','contacts']);
 requireThat(actor.superuser===true,'ROLE_FORBIDDEN','Импорт клиентов доступен только администратору',403);
 requireThat(Object.keys(r).every(key=>allowed.has(key))&&r.mode==='amocrm_import_client'&&
             r.sourceSystem==='amocrm'&&r.sourceTenant===AMO_IMPORT_TENANT&&
             /^\d+$/.test(r.sourceYclientsClientId??'')&&
             /^[a-f0-9]{64}$/.test(r.sourceFileSha256??''),
             'AMO_CLIENT_IMPORT_CONTEXT_INVALID','Контекст импорта клиента не подтверждён');
 const name=r.fullName;
 const tokens=amoNameTokens(name);
 requireThat(typeof name==='string'&&name===name.trim()&&tokens.length>=2&&tokens.length<=3&&
             !/[0-9@]/.test(name),'AMO_CLIENT_NAME_REVIEW_REQUIRED','ФИО клиента требует проверки');
 requireThat(Array.isArray(r.contacts)&&r.contacts.length===1&&
             Object.keys(r.contacts[0]??{}).every(key=>['kind','value','primary'].includes(key))&&
             r.contacts[0].kind==='phone'&&r.contacts[0].primary===true,
             'AMO_CLIENT_CONTACT_REVIEW_REQUIRED','Для нового клиента нужен один подтверждённый телефон');
 const number=normalizeContact('phone',r.contacts[0].value);
 const externalId=`yc-client-id-from-amo:${r.sourceYclientsClientId}`;
 await tx.lock(`external:${tx.networkId}:amocrm:${AMO_IMPORT_TENANT}:clients:${externalId}`);
 await tx.lock(`amocrm-client-name:${tx.networkId}:${tokens.join(' ')}`);
 const links=await tx.list('external_ids',{where:{source_system:'amocrm',source_tenant:AMO_IMPORT_TENANT,
                                                 entity_kind:'clients',external_id:externalId},limit:2});
 requireThat(links.length<=1,'AMO_CLIENT_MAPPING_CONFLICT','Внешний ID клиента сопоставлен неоднозначно',409);
 const phoneOwners=await tx.list('client_contacts',{where:{kind:'phone',normalized_value:number,
                                                          active:'true'},limit:3});
 if(links.length){
  const link=links[0];
  const client=link.target_module==='clients'?await tx.get('clients',link.target_record_id,{optional:true}):null;
  if(client)requireRecord(actor,client);
  requireThat(client?.active&&!client.merged_into_id&&client.full_name===name&&
              phoneOwners.length===1&&phoneOwners[0].client_id===client.recordID,
              'AMO_CLIENT_MAPPING_CONFLICT','Ранее сопоставленный клиент изменился; нужна проверка',409);
  return{client,sourceMapping:link,alreadyImported:true};
 }
 requireThat(phoneOwners.length===0,'AMO_CLIENT_CONTACT_COLLISION','Телефон уже есть в CRM; нужна проверка',409);
 const existing=await tx.list('clients',{where:{active:'true'},limit:100000});
 requireThat(!existing.some(client=>!client.merged_into_id&&
             JSON.stringify(amoNameTokens(client.full_name))===JSON.stringify(tokens)),
             'AMO_CLIENT_NAME_COLLISION','ФИО уже есть в CRM; нужна проверка',409);
 const {client}=await clientSave(tx,actor,{fullName:name,contacts:[{kind:'phone',value:number,primary:true}]});
 const sourceMapping=await tx.create('external_ids',{source_system:'amocrm',
   source_tenant:AMO_IMPORT_TENANT,entity_kind:'clients',external_id:externalId,
   target_module:'clients',target_record_id:client.recordID},{audit:true});
 return{client,sourceMapping,alreadyImported:false};
}
export async function clientSave(tx,actor,r){
 if(r.mode==='bonus_adjust')return adjustClientBonus(tx,actor,r);
 if(r.mode==='bonus_issue')return issueClientBonusCard(tx,actor,r);
 if(r.mode==='name_classification')return classifyClientName(tx,actor,r);
 if(Object.hasOwn(r,'phoneChange')){
  const profileKeys=['fullName','firstName','lastName','middleName','birthDate','note','personalDiscountBps','responsibleEmployeeId'];
  if(!r.phoneChange?.contactId&&profileKeys.some(key=>Object.hasOwn(r,key))){
   requireThat(Object.keys(r).every(key=>['networkId','branchId','clientId','expectedRevision','phoneChange','reason',...profileKeys].includes(key)),'PHONE_CHANGE_INPUT_CONFLICT','Добавление телефона выполняется только с данными выбранного клиента');
   const phoneRequest=Object.fromEntries(Object.entries(r).filter(([key])=>!profileKeys.includes(key)));
   const saved=await saveClientPhone(tx,actor,phoneRequest,normalizeContact);
   const profile=Object.fromEntries(Object.entries(r).filter(([key])=>profileKeys.includes(key)));
   const updated=await clientSave(tx,actor,{networkId:r.networkId,clientId:r.clientId,expectedRevision:saved.client.revision,...profile});
   return{...saved,client:updated.client};
  }
  return saveClientPhone(tx,actor,r,normalizeContact);
 }
 if(r.mode==='category_add'||r.mode==='category_revoke')return saveClientCategory(tx,actor,r);
 if(r.mode==='amocrm_import_client')return importAmoClient(tx,actor,r);
 requireThat(r.mode===undefined,'INVALID_MODE','Неизвестный режим сохранения клиента');
 requireThat(!['categoryId','linkId','expectedLinkRevision'].some(key=>Object.hasOwn(r,key)),
  'CLIENT_CATEGORY_REQUEST_INVALID','Для категории нужен отдельный режим');
 const contacts=(r.contacts??[]).map(c=>({...c,normalized:normalizeContact(c.kind,c.value)}));
 requireThat(r.clientId||r.fullName||r.firstName||r.lastName||r.middleName||contacts.length,'CLIENT_IDENTITY_REQUIRED','Укажите имя или контакт');
 for(const c of [...contacts].sort((a,b)=>a.normalized.localeCompare(b.normalized)))await tx.lock(`contact:${tx.networkId}:${c.kind}:${c.normalized}`);
 for(const c of contacts){const found=await tx.list('client_contacts',{where:{kind:c.kind,normalized_value:c.normalized,active:'true'}});requireThat(!found.some(x=>x.client_id!==String(r.clientId??'')),'DUPLICATE_CONTACT','Контакт уже связан с клиентом; выберите существующую карточку',409,{clientIds:found.map(x=>x.client_id)});}
 if(r.clientId)await tx.lock(`client:${tx.networkId}:${r.clientId}`);
 const fields={};for(const [input,field]of Object.entries({fullName:'full_name',birthDate:'birth_date',note:'note',personalDiscountBps:'personal_discount_bps',responsibleEmployeeId:'responsible_employee_id'}))if(Object.hasOwn(r,input))fields[field]=r[input];
 Object.assign(fields,structuredNameFields(r,r.clientId?await tx.get('clients',r.clientId):{}));
 if(r.personalDiscountBps!==undefined)requireOperationPermission(actor,'personal_discount');
 let client=r.clientId?await tx.update('clients',r.clientId,fields,{expectedRevision:r.expectedRevision??null,audit:true}):await tx.create('clients',{...fields,active:true},{audit:true});
 for(const c of contacts){const found=await tx.list('client_contacts',{where:{client_id:client.recordID,kind:c.kind,normalized_value:c.normalized}});if(!found.length)await tx.create('client_contacts',{client_id:client.recordID,kind:c.kind,raw_value:c.value,normalized_value:c.normalized,is_primary:c.primary??false,active:true});}
 if(r.sourceId&&!r.skipSourceTouchpoint){const touch=await tx.create('touchpoints',{client_id:client.recordID,channel_id:r.sourceId,occurred_at:r.occurredAt??timestamp(),purpose:'acquisition',source_system:r.sourceSystem??'admin',external_event_id:r.externalEventId,utm_source:r.utmSource,utm_medium:r.utmMedium,utm_campaign:r.utmCampaign,utm_content:r.utmContent,utm_term:r.utmTerm,raw_source:r.rawSource,evidence_json:r.evidence??{enteredBy:actor.id}});if(!client.first_source_id)client=await tx.update('clients',client.recordID,{first_source_id:r.sourceId,first_touchpoint_id:touch.recordID,first_source_known_at:timestamp()},{audit:true});}
 return{client};
}
function leadIntent(r,clientId){
 const contacts=(r.contacts??[]).map(c=>({kind:c.kind,value:normalizeContact(c.kind,c.value),primary:Boolean(c.primary)})).sort((a,b)=>`${a.kind}:${a.value}:${a.primary}`.localeCompare(`${b.kind}:${b.value}:${b.primary}`));
 return{...(r.pipelineCode===undefined?{}:{pipelineCode:r.pipelineCode}),clientId:String(clientId),fullName:r.fullName??null,...(Object.keys(r).some(key=>['firstName','lastName','middleName'].includes(key))?{firstName:r.firstName??null,lastName:r.lastName??null,middleName:r.middleName??null}:{}),branchId:r.branchId==null?null:String(r.branchId),responsibleEmployeeId:r.responsibleEmployeeId==null?null:String(r.responsibleEmployeeId),sourceId:String(r.sourceId),origin:r.origin??'admin',serviceId:r.serviceId==null?null:String(r.serviceId),preferredAt:r.preferredAt??null,nextContactAt:r.nextContactAt??null,note:r.note??null,contacts,occurredAt:r.occurredAt??null,sourceSystem:r.sourceSystem??'admin',rawSource:r.rawSource??null,utmSource:r.utmSource??null,utmMedium:r.utmMedium??null,utmCampaign:r.utmCampaign??null,utmContent:r.utmContent??null,utmTerm:r.utmTerm??null};
}
function eventEvidence(r,clientId){const evidence=r.evidence&&typeof r.evidence==='object'&&!Array.isArray(r.evidence)?{...r.evidence}:{};evidence.lead_intent_digest=digest(leadIntent(r,clientId));return evidence;}
async function priorExternalLead(tx,actor,r,sourceSystem,eventId){
 if(!eventId)return null;
 await tx.lock(`lead-external:${tx.networkId}:${sourceSystem}:${eventId}`);
 const prior=await tx.list('touchpoints',{where:{source_system:sourceSystem,external_event_id:eventId},limit:2});
 requireThat(prior.length<=1,'EXTERNAL_EVENT_CONFLICT','Внешнее событие уже связано с несколькими касаниями',409);
 if(!prior.length)return null;
 requireThat(prior[0].lead_id,'EXTERNAL_EVENT_CONFLICT','Внешнее событие уже использовано без заявки',409);
 const lead=await tx.get('leads',prior[0].lead_id);requireRecord(actor,lead);
 const savedClientId=String(prior[0].client_id??lead.client_id);requireThat(savedClientId===String(lead.client_id),'EXTERNAL_EVENT_CONFLICT','Внешнее событие связано с повреждённой заявкой',409);if(r.clientId!=null)requireThat(String(r.clientId)===savedClientId,'EXTERNAL_EVENT_CONFLICT','Внешнее событие повторено для другого клиента',409);const client=await tx.get('clients',savedClientId);requireRecord(actor,client);requireThat(client.active&&!client.merged_into_id,'CLIENT_INACTIVE','Карточка клиента неактивна');
 const savedDigest=prior[0].evidence_json?.lead_intent_digest;
 requireThat(typeof savedDigest==='string'&&savedDigest.length===64,'EXTERNAL_EVENT_CONFLICT','Нельзя безопасно повторить старое внешнее событие',409);
 requireThat(savedDigest===digest(leadIntent(r,savedClientId)),'EXTERNAL_EVENT_CONFLICT','Внешнее событие повторено с изменённым намерением',409,{leadId:lead.recordID});
 return{lead,touchpoint:prior[0],duplicate:true};
}
async function validateLeadReferences(tx,actor,r){
 const source=await tx.get('channels',r.sourceId);requireThat(source.active,'SOURCE_INACTIVE','Источник заявки отключён',422);
 let branch=null;
 if(r.branchId){requireBranch(actor,r.branchId);branch=await tx.get('branches',r.branchId);requireThat(branch.active!==false,'BRANCH_INACTIVE','Филиал отключён',422);}
 if(r.responsibleEmployeeId){const employee=await tx.get('employees',r.responsibleEmployeeId);requireRecord(actor,employee);requireThat(employee.status==='active','EMPLOYEE_INACTIVE','Ответственный сотрудник отключён',422);if(branch){const day=localDateInZone(branch.timezone,new Date(r.occurredAt??timestamp())),assignments=await tx.list('employee_branches',{where:{employee_id:employee.recordID,branch_id:String(r.branchId),active:'true'},limit:100});requireThat(assignments.some(a=>a.valid_from<=day&&(!a.valid_to||a.valid_to>=day)),'EMPLOYEE_BRANCH_FORBIDDEN','Ответственный не назначен в филиал',403);}}
 return source;
}
export async function leadCreate(tx,actor,r,{skipAutomation=false,initialStageId,skipClientSourceUpdate=false}={}){
 return createLead(tx,actor,r,{skipAutomation,initialStageId,skipClientSourceUpdate});
}

// Internal integration path: the target is validated inside the pipeline lock.
export async function createMissedCallLead(tx,actor,r){
 return createLead(tx,actor,r,{missedCall:true});
}

async function createLead(tx,actor,r,options={}){
 const sourceSystem=r.sourceSystem??'admin',externalEventId=r.externalEventId;
 requireThat(r.sourceId,'SOURCE_REQUIRED','Укажите источник заявки');
 await validateLeadReferences(tx,actor,r);
 const prior=await priorExternalLead(tx,actor,r,sourceSystem,externalEventId);if(prior)return{lead:prior.lead,touchpoint:prior.touchpoint,duplicate:true};
 const clientId=r.clientId??(await clientSave(tx,actor,{...r,sourceId:undefined,skipSourceTouchpoint:true})).client.recordID;await tx.lock(`client:${tx.networkId}:${clientId}`);const client=await tx.get('clients',clientId);requireRecord(actor,client);requireThat(client.active&&!client.merged_into_id,'CLIENT_INACTIVE','Карточка клиента неактивна');
 await tx.lock(`lead-pipeline:${tx.networkId}`);
 let stage;
 if(options.initialStageId){stage=await tx.get('lifecycle_states',options.initialStageId,{lock:'share'});requireRecord(actor,stage);requireThat(stage.entity_kind==='lead'&&stage.active&&!stage.is_terminal&&(stage.pipeline_code||'default')===(r.pipelineCode||'default'),'INVALID_STATE','Этап недоступен',409);}
 else stage=await initialLeadStage(tx,r.pipelineCode);
 if(options.missedCall){
  requireThat(r.pipelineCode==='primary','MISSED_CALL_PIPELINE_INVALID','Не настроена воронка пропущенных звонков',409);
  requireThat(stage.code==='amo_primary_new'&&stage.is_terminal===false,
   'MISSED_CALL_STAGE_INVALID','Начальный этап первичной продажи должен быть «Новая заявка»',409);
 }
 const lead=await tx.create('leads',{client_id:clientId,branch_id:r.branchId,stage_id:stage.recordID,source_id:r.sourceId,origin:r.origin??'admin',responsible_employee_id:r.responsibleEmployeeId,preferred_service_id:r.serviceId,preferred_at:r.preferredAt,next_contact_at:r.nextContactAt,note:r.note});
 const touch=await tx.create('touchpoints',{client_id:clientId,lead_id:lead.recordID,channel_id:r.sourceId,occurred_at:r.occurredAt??timestamp(),purpose:'acquisition',source_system:sourceSystem,external_event_id:externalEventId,utm_source:r.utmSource,utm_medium:r.utmMedium,utm_campaign:r.utmCampaign,utm_content:r.utmContent,utm_term:r.utmTerm,raw_source:r.rawSource,evidence_json:eventEvidence(r,clientId)});
 let result=await tx.update('leads',lead.recordID,{touchpoint_id:touch.recordID});
 if(!options.skipClientSourceUpdate&&!client.first_source_id)await tx.update('clients',client.recordID,{first_source_id:r.sourceId,first_touchpoint_id:touch.recordID,first_source_known_at:timestamp()},{audit:true});
 if(options.missedCall||options.skipAutomation)return{lead:result,touchpoint:touch};
 const automation=await safeDispatchLeadAutomation(tx,actor,result,'lead_created',{eventId:`created:${result.recordID}:${result.revision}`,occurredAt:r.occurredAt??result.createdAt??timestamp()});
 return{lead:automation.lead??result,touchpoint:touch,automation};
}
export async function transition(tx,actor,entity,record,toStateId,{actionCode,reason}={}){
 const from=record[entity==='lead'?'stage_id':'state_id'];const target=await tx.get('lifecycle_states',toStateId);
 requireThat(target.active&&target.entity_kind===entity,'INVALID_STATE','Состояние не относится к сущности');
 if(entity==='lead')await requireSameLeadPipeline(tx,record,target);
 const options=await tx.list('lifecycle_transitions',{where:{entity_kind:entity,from_state_id:from,to_state_id:toStateId,active:'true'}});
 const rule=options.find(t=>!actionCode||t.action_code===actionCode);requireThat(rule,'TRANSITION_FORBIDDEN','Переход не настроен',409);
 requireThat(actor.superuser||rule.allowed_role_ids_json.some(x=>actor.roleIds.includes(String(x))),'TRANSITION_ROLE_FORBIDDEN','Роль не допускает этот переход',403);
 for(const condition of rule.conditions_json??[]){requireThat(condition.field&&['required','equals'].includes(condition.op),'INVALID_CONDITION','Неизвестное условие перехода');const value=condition.field==='reason'?reason:record[condition.field];if(condition.op==='required')requireThat(typeof value==='string'?Boolean(value.trim()):value!==null&&value!==undefined,'TRANSITION_CONDITION','Не выполнено условие перехода',422,{field:condition.field});else requireThat(value===condition.value,'TRANSITION_CONDITION','Не выполнено условие перехода',422,{field:condition.field});}
 return{target,rule};
}
export async function leadTransition(tx,actor,r,ctx={}){
 if(r.mode==='set_note_pin')return setLeadNotePin(tx,actor,r);
 if(r.mode==='edit_note')return editLeadNote(tx,actor,r);
 if(r.mode==='select_product')return selectLeadProduct(tx,actor,r);
 const before=await tx.get('leads',r.leadId);requireRecord(actor,before);
 if(r.mode==='add_note'){
  requireThat(typeof r.text==='string'&&Boolean(r.text.trim())&&r.text.trim().length<=10000,'INVALID_NOTE','Примечание: от 1 до 10000 символов');
  requireThat(!['stateId','actionCode','declineReasonId','threadId','note','nextContactAt'].some(key=>Object.hasOwn(r,key)),'NOTE_INPUT_CONFLICT','Примечание не должно изменять этап или другие поля заявки');
  const note=await tx.audit('leads',before.recordID,'add_note',null,null,r.text.trim());
  return{note:{recordID:note.recordID,body:note.reason,authorId:note.actor_id,createdAt:note.occurred_at}};
 }
 await tx.lock(`client:${tx.networkId}:${before.client_id}`);
 await tx.lock(`lead-pipeline:${tx.networkId}`);
 const lead=await tx.get('leads',r.leadId,{lock:true});requireRecord(actor,lead);
 if(r.mode==='link_thread'){requireThat(r.threadId&&!r.stateId&&!r.actionCode&&!r.declineReasonId,'LINK_THREAD_INPUT_CONFLICT','Для привязки укажите только диалог и версию заявки');requireThat(r.expectedRevision!==undefined&&r.expectedRevision!==null,'REVISION_REQUIRED','Передайте версию заявки');requireThat(Number(r.expectedRevision)===lead.revision,'REVISION_CONFLICT','Запись уже изменена; обновите данные',409,{expected:r.expectedRevision,actual:lead.revision});const thread=await tx.get('communication_threads',r.threadId);requireRecord(actor,thread);requireThat(thread.client_id===lead.client_id,'THREAD_CLIENT_MISMATCH','Диалог принадлежит другому клиенту',409);const links=Array.isArray(lead.communication_thread_ids)?lead.communication_thread_ids.map(String):[];if(links.includes(String(thread.recordID)))return{lead,thread,duplicate:true};return{lead:await tx.update('leads',lead.recordID,{communication_thread_ids:[...links,String(thread.recordID)]},{expectedRevision:r.expectedRevision,audit:true}),thread};}
 requireThat(!r.mode,'INVALID_LEAD_ACTION','Неизвестный режим заявки');
 requireThat(Number.isInteger(r.expectedRevision)&&r.expectedRevision>0,'REVISION_REQUIRED','Передайте версию заявки');
 requireThat(r.expectedRevision===lead.revision,'REVISION_CONFLICT','Запись уже изменена; обновите данные',409);
 const patch={};
 if(Object.hasOwn(r,'note')){requireThat(typeof r.note==='string'&&r.note.length<=10000,'INVALID_NOTE','Комментарий: не больше 10000 символов');patch.note=r.note;}
 if(Object.hasOwn(r,'nextContactAt')){requireThat(typeof r.nextContactAt==='string'&&!Number.isNaN(Date.parse(r.nextContactAt)),'INVALID_NEXT_CONTACT','Укажите дату следующего контакта');patch.next_contact_at=new Date(r.nextContactAt).toISOString();}
 if(r.declineReasonId){const reason=await tx.get('decline_reasons',r.declineReasonId);requireRecord(actor,reason);requireThat(reason.active===true,'DECLINE_REASON_INACTIVE','Причина отказа отключена');patch.refusal_reason_id=reason.recordID;}
 const{target,rule}=await transition(tx,actor,'lead',{...lead,...patch,refusal_reason_id:patch.refusal_reason_id??null},r.stateId,r);
 const updated=await tx.update('leads',lead.recordID,{...patch,stage_id:target.recordID,refusal_reason_id:patch.refusal_reason_id??null,closed_at:target.is_terminal?timestamp():null},{expectedRevision:r.expectedRevision,audit:true});
 const tasks=await createTransitionTasks(tx,actor,updated,rule);
 const automation=await safeDispatchLeadAutomation(tx,actor,updated,'stage_entered',{eventId:`entered:${updated.recordID}:${updated.revision}`,visitId:ctx.automationVisitId,excludeSourceRuleIds:ctx.automationExcludeSourceRuleIds??[],excludeAnchors:ctx.automationExcludeAnchors===true});
 return{lead:automation.lead??updated,tasks,automation};
}
export async function balances(tx,clientId,asOf=timestamp()){
 await tx.get('clients',clientId);const obligations=await tx.list('receivables',{where:{client_id:clientId},limit:100000});
 const outstanding=sumMoney(obligations,'outstanding_minor'),overdue=sumMoney(obligations.filter(x=>x.due_at<asOf),'outstanding_minor');
 const money=await tx.list('money_movements',{where:{client_id:clientId,state:'posted'},limit:100000});
 const receipts=sumMoney(money.filter(x=>x.kind==='receipt'),'amount_minor'),refunds=sumMoney(money.filter(x=>x.kind==='refund'),'amount_minor');
 const eligible=money.filter(affectsClientBalance),creditReceipts=sumMoney(eligible.filter(x=>x.kind==='receipt'),'amount_minor'),creditRefunds=sumMoney(eligible.filter(x=>x.kind==='refund'),'amount_minor');
 const allocations=await tx.list('payment_allocations',{limit:100000});const ids=new Set(eligible.map(x=>x.recordID));const allocated=allocations.filter(x=>ids.has(x.money_movement_id)).reduce((a,x)=>a+(x.reverses_id?-1n:1n)*integer(x.amount_minor),0n);
 return{outstanding,overdue,paid:receipts-refunds,credit:creditReceipts-creditRefunds-allocated,obligations,money};
}
export async function refreshMetrics(tx,actor,r){
 const clientId=String(r.clientId),b=await balances(tx,clientId);const sales=await tx.list('sales',{where:{client_id:clientId,state:'posted'},limit:100000}),visits=await tx.list('visits',{where:{client_id:clientId},limit:100000}),states=await tx.list('lifecycle_states',{where:{entity_kind:'visit'}});
 const attended=new Set(states.filter(s=>s.counts_as_attended).map(s=>s.recordID));const arrived=visits.filter(v=>attended.has(v.state_id)).sort((a,b)=>a.starts_at.localeCompare(b.starts_at));
 const noShows=new Set(states.filter(s=>s.code==='no_show').map(s=>s.recordID));
 const data={client_id:clientId,visits_count:String(arrived.length),no_show_count:String(visits.filter(v=>noShows.has(v.state_id)).length),first_visit_at:arrived[0]?.starts_at,last_visit_at:arrived.at(-1)?.starts_at,sold_minor:sumMoney(sales,'total_minor').toString(),paid_minor:b.paid.toString(),balance_minor:(b.credit-b.outstanding).toString(),outstanding_minor:b.outstanding.toString(),overdue_minor:b.overdue.toString(),unallocated_credit_minor:b.credit.toString(),data_as_of:timestamp()};
 const old=await tx.list('client_metrics',{where:{client_id:clientId}});const metrics=old.length?await tx.update('client_metrics',old[0].recordID,data):await tx.create('client_metrics',data);
 const branches=[...new Set([...sales.map(s=>s.branch_id),...visits.map(v=>v.branch_id),...b.money.map(m=>m.cash_branch_id),...b.obligations.map(o=>o.origin_branch_id)].filter(Boolean))];
 for(const branch of branches){const rr=b.obligations.filter(x=>x.origin_branch_id===branch);const value={client_id:clientId,branch_id:branch,sold_minor:sumMoney(sales.filter(s=>s.branch_id===branch),'total_minor').toString(),allocated_payments_minor:sumMoney(rr,'allocated_minor').toString(),outstanding_minor:sumMoney(rr,'outstanding_minor').toString(),overdue_minor:sumMoney(rr.filter(x=>x.due_at<timestamp()),'outstanding_minor').toString(),last_visit_at:arrived.filter(x=>x.branch_id===branch).at(-1)?.starts_at,data_as_of:timestamp()};const prev=await tx.list('client_branch_metrics',{where:{client_id:clientId,branch_id:branch}});if(prev.length)await tx.update('client_branch_metrics',prev[0].recordID,value);else await tx.create('client_branch_metrics',value);}
 return{metrics};
}
export async function saveClientWithAutoBonusCard(tx,actor,request){
 if(request.mode!==undefined||request.clientId||!request.branchId)return clientSave(tx,actor,request);
 requireBranch(actor,request.branchId);
 const branch=await tx.get('branches',request.branchId);
 requireRecord(actor,branch);
 const policies=branch.active===true?
  await activeBonusCardPolicies(tx,{branchIds:[branch.recordID],autoIssue:true}):[];
 const result=await clientSave(tx,actor,request);
 if(!policies.length)return result;
 const clientId=result.client.recordID;
 await tx.lock(`client:${tx.networkId}:${clientId}`);
 for(const policy of policies)await insertNativeBonusCard(tx,actor,{
  clientId,branchId:branch.recordID,reason:'Выдача карты при создании клиента',
 },policy,'auto_issue');
 return result;
}
export const clientHandlers={'WF-01':saveClientWithAutoBonusCard,'WF-02':leadCreate,'WF-03':leadTransition,'WF-12':refreshMetrics};
