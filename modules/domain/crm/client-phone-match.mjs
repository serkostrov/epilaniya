import {authorizeCommand,fieldsFor,filterRecords,readPolicy,requireRecord,requireRole} from '../access/auth.mjs';
import {definitions} from '../config.mjs';
import {requireThat} from '../errors.mjs';
import {normalizeContact} from './clients.mjs';
import {decode,digest,identifier} from '../store.mjs';
import {wazzupThreadAddress} from '../../integrations/wazzup.mjs';

const LIMIT=1001, MAX_THREADS=30;
const id=value=>typeof value==='string'&&/^[1-9]\d*$/.test(value);
const fail=(ok,code='CLIENT_RELINK_CONFLICT',message='Связи заявки изменились; обновите данные',status=409)=>requireThat(ok,code,message,status);
function input(tx,actor,value,keys){
 fail(value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).every(key=>keys.includes(key)),'INVALID_RELINK_INPUT','Некорректные параметры',422);
 fail(id(value.networkId)&&value.networkId===actor.networkId&&value.networkId===tx.networkId,'NETWORK_FORBIDDEN','Нет доступа к сети',403);
}
function permissions(actor){
 requireRole(actor,'administrator');authorizeCommand(actor,'WF-03');authorizeCommand(actor,'WF-18');
 for(const handle of ['clients','client_contacts','leads','communication_threads','messages','sales_tasks'])readPolicy(actor,handle);
}
function publicFields(actor,handle,fields){
 const allowed=new Set(fieldsFor(actor,definitions[handle]).map(field=>field.name));
 fail(fields.every(field=>allowed.has(field)),'READ_FORBIDDEN','Поле недоступно',403);
}
function visible(actor,handle,row,fields=[]){
 publicFields(actor,handle,fields);
 requireRecord(actor,row);
 const projected=filterRecords(actor,handle,[row])[0];
 fail(projected,'READ_FORBIDDEN','Запись недоступна',403);
 // Use the public projection, including any field masking, for every value
 // returned or selected by this endpoint. Never recover a masked value from row.
 for(const field of fields)fail(Object.hasOwn(projected,field),'READ_FORBIDDEN','Поле недоступно',403);
 return projected;
}
async function bounded(tx,handle,where){
 const rows=await tx.list(handle,{where,limit:LIMIT});
 fail(rows.length<LIMIT,'CLIENT_RELINK_LIMIT','Связи заявки превышают безопасный предел',409);
 return rows;
}
async function activeClient(tx,actor,clientId,lock=false){
 fail(id(clientId),'CLIENT_REQUIRED','Укажите клиента',422);
 const row=await tx.get('clients',clientId,{lock});visible(actor,'clients',row,['active']);
 fail(row.active===true&&!row.merged_into_id,'CLIENT_INACTIVE','Карточка клиента неактивна');
 return row;
}
function phone(value){fail(typeof value==='string'&&value.length<=64,'INVALID_PHONE','Укажите корректный телефон',422);return normalizeContact('phone',value);}
async function owner(tx,actor,normalized,lock=false){
 const contacts=await bounded(tx,'client_contacts',{kind:'phone',normalized_value:normalized,active:'true'});
 // Multiple exact active contacts are ambiguous even when their owner matches.
 fail(contacts.length<=1,'PHONE_MATCH_AMBIGUOUS','Телефон связан неоднозначно');
 if(!contacts.length)return null;
 const contact=lock?await tx.get('client_contacts',contacts[0].recordID,{lock:true}):contacts[0];
 const projection=visible(actor,'client_contacts',contact,['client_id','normalized_value','kind','active']);
 fail(projection.kind==='phone'&&projection.active===true&&projection.normalized_value===normalized);
 const client=await activeClient(tx,actor,projection.client_id,lock);
 const publicClient=visible(actor,'clients',client,['full_name']);
 return{client,contact,name:publicClient.full_name};
}
const leadLabel=row=>`Заявка №${row.recordID}`;
export async function readClientPhoneMatch(tx,actor,query){
 input(tx,actor,query,['networkId','clientId','phone','leadId']);
 for(const handle of ['clients','client_contacts','leads'])readPolicy(actor,handle);
 const source=await activeClient(tx,actor,query.clientId),normalizedPhone=phone(query.phone);
 const found=await owner(tx,actor,normalizedPhone);
 publicFields(actor,'leads',['client_id','branch_id']);
 const rows=await bounded(tx,'leads',{client_id:source.recordID});
 const deals=filterRecords(actor,'leads',rows).filter(row=>id(row.branch_id)).map(row=>{
  fail(Object.hasOwn(row,'client_id')&&row.client_id===source.recordID,'READ_FORBIDDEN','Поле недоступно',403);
  return{leadId:row.recordID,label:leadLabel(row),revision:row.revision,branchId:row.branch_id??null};
 });
 if(query.leadId)fail(id(query.leadId)&&deals.some(row=>row.leadId===query.leadId),'READ_FORBIDDEN','Заявка недоступна',403);
 return{normalizedPhone,match:found&&found.client.recordID!==source.recordID?{clientId:found.client.recordID,name:found.name,phone:normalizedPhone}:null,deals};
}
async function sharedThreads(tx,threadIds,lock){
 if(!threadIds.length)return[];
 const module=tx.module('leads');
 const result=await tx.query(`SELECT * FROM ${identifier(module.table)} WHERE rel_module=$1 AND rel_namespace=$2 AND deleted_at IS NULL AND "values"->'network_id'->>0=$3 AND ("values"->'communication_thread_ids') ?| $4::text[] ORDER BY id LIMIT ${LIMIT} ${lock?'FOR UPDATE':''}`,[String(module.moduleID),String(tx.registry.namespaceID),tx.networkId,threadIds]);
 fail(result.rows.length<LIMIT,'CLIENT_RELINK_LIMIT','Связи диалога превышают безопасный предел');
 return result.rows.map(row=>decode('leads',row));
}
async function lockedRows(tx,actor,handle,rows,lock,sourceId,leadId){
 const result=[];
 for(const before of rows.toSorted((a,b)=>a.recordID.localeCompare(b.recordID))){
  const row=lock?await tx.get(handle,before.recordID,{lock:true}):before;
  if(handle==='touchpoints'){
   // WF-03 authorizes only this selected lead's internal acquisition relation.
   // Neither a general touchpoint read grant nor its raw fields cross the API.
   requireRecord(actor,row);fail(id(leadId)&&row.lead_id===leadId);
  }else visible(actor,handle,row,['client_id']);
  fail(row.client_id===sourceId);
  result.push(row);
 }
 return result;
}
const stamp=row=>({module:row.module,id:row.recordID,revision:row.revision,values:row});
async function snapshot(tx,actor,query,{lock=false}={}){
 permissions(actor);
 for(const key of ['sourceClientId','targetClientId','leadId'])fail(id(query[key]),'INVALID_RELINK_INPUT','Укажите карточки и заявку',422);
 fail(query.sourceClientId!==query.targetClientId,'CLIENT_RELINK_SAME_CLIENT','Выберите другую карточку');
 const normalizedPhone=phone(query.phone);
 const source=await activeClient(tx,actor,query.sourceClientId,lock),target=await activeClient(tx,actor,query.targetClientId,lock);
 const found=await owner(tx,actor,normalizedPhone,lock);
 fail(found&&found.client.recordID===target.recordID,'PHONE_MATCH_CHANGED','Владелец телефона изменился');
 const lead=await tx.get('leads',query.leadId,{lock});visible(actor,'leads',lead,['client_id','stage_id','communication_thread_ids']);
 fail(lead.client_id===source.recordID);
 fail(lead.branch_id,'BRANCH_FORBIDDEN','Не определён филиал заявки',403);
 fail(!lead.closed_at&&!lead.selected_product_id,'CLIENT_RELINK_FULFILLED','Можно перенести только незавершённую заявку без финансовых связей');
 const stage=await tx.get('lifecycle_states',lead.stage_id,{lock:lock?'share':false});requireRecord(actor,stage);
 fail(stage.entity_kind==='lead'&&stage.active===true&&!stage.is_terminal,'CLIENT_RELINK_FULFILLED','Можно перенести только незавершённую заявку');
 const threadIds=lead.communication_thread_ids;
 fail(Array.isArray(threadIds)&&threadIds.length>0&&threadIds.length<=MAX_THREADS&&threadIds.every(id)&&new Set(threadIds).size===threadIds.length,'CLIENT_RELINK_THREADS_REQUIRED','Выберите заявку с однозначно связанным диалогом');
 const threads=[];
 for(const threadId of [...threadIds].sort()){
  const thread=await tx.get('communication_threads',threadId,{lock});visible(actor,'communication_threads',thread,['client_id','connection_id','channel_code','external_thread_id']);
  fail(thread.client_id===source.recordID);
  const exact=await bounded(tx,'communication_threads',{connection_id:thread.connection_id,external_thread_id:thread.external_thread_id});
  fail(exact.length===1&&exact[0].recordID===thread.recordID);
  threads.push(thread);
 }
 const linked=await sharedThreads(tx,threadIds,lock);
 fail(linked.length===1&&linked[0].recordID===lead.recordID,'CLIENT_RELINK_SHARED_THREAD','Диалог связан с другой заявкой');
 // Every typed lead dependency is examined, including inaccessible rows. New
 // dependency kinds fail closed rather than silently detaching business facts.
 for(const [handle,definition] of Object.entries(definitions))for(const field of definition.fields.filter(field=>field.reference==='leads')){
  if(['touchpoints','sales_tasks'].includes(handle)&&field.name==='lead_id')continue;
  fail(!field.multi,'CLIENT_RELINK_DEPENDENCY_UNSUPPORTED','Неизвестная связь заявки');
  const rows=await bounded(tx,handle,{[field.name]:lead.recordID});
  fail(!rows.length,'CLIENT_RELINK_FULFILLED','Заявка имеет связанные записи и требует отдельной проверки');
 }
 const touchpoints=await lockedRows(tx,actor,'touchpoints',await bounded(tx,'touchpoints',{lead_id:lead.recordID}),lock,source.recordID,lead.recordID);
 const salesTasks=await lockedRows(tx,actor,'sales_tasks',await bounded(tx,'sales_tasks',{lead_id:lead.recordID}),lock,source.recordID);
 if(lead.touchpoint_id)fail(touchpoints.some(row=>row.recordID===lead.touchpoint_id));
 for(const touchpoint of touchpoints){
  const dependents=await bounded(tx,'leads',{touchpoint_id:touchpoint.recordID});
  fail(dependents.every(row=>row.recordID===lead.recordID),'CLIENT_RELINK_SHARED_TOUCHPOINT','Касание связано с другой заявкой');
 }
 const messages=[],contacts=[],markers=[],connections=[],providers=[],addresses=[];
 for(const thread of threads){
  messages.push(...await lockedRows(tx,actor,'messages',await bounded(tx,'messages',{thread_id:thread.recordID}),lock,source.recordID));
  const connection=await tx.get('integration_connections',thread.connection_id,{lock:lock?'share':false});requireRecord(actor,connection);
  const provider=await tx.get('providers',connection.provider_id,{lock:lock?'share':false});requireRecord(actor,provider);
  fail(provider.adapter_key==='wazzup'&&thread.channel_code==='telegram','CLIENT_RELINK_PROVIDER_UNSUPPORTED','Диалог не поддерживает безопасный перенос');
  fail((connection.branch_ids==null||Array.isArray(connection.branch_ids))&&(!connection.branch_ids?.length||connection.branch_ids.includes(lead.branch_id)),'BRANCH_FORBIDDEN','Подключение недоступно в филиале заявки',403);
  fail(Array.isArray(connection.channel_codes_json)&&connection.channel_codes_json.includes(thread.channel_code));
  const address=wazzupThreadAddress(connection.settings_json??{},thread.external_thread_id);
  fail(address,'CLIENT_RELINK_ADDRESS_INVALID','Не удалось однозначно определить диалог');
  connections.push(connection);providers.push(provider);
  const exactAddress=`${address.channelId}:${address.chatId}`,contactValue=`wazzup:${exactAddress}`;
  addresses.push({connectionId:connection.recordID,externalId:exactAddress,contactValue});
  const exactContacts=await bounded(tx,'client_contacts',{kind:'messenger',normalized_value:contactValue});
  fail(exactContacts.length<=1);
  for(const row of exactContacts)fail(row.client_id===source.recordID&&(!row.provider_connection_id||row.provider_connection_id===connection.recordID));
  contacts.push(...await lockedRows(tx,actor,'client_contacts',exactContacts,lock,source.recordID));
  const exactMarkers=await bounded(tx,'external_ids',{source_system:'wazzup-manual',source_tenant:connection.recordID,entity_kind:'telegram_chat',external_id:exactAddress});
  fail(exactMarkers.length<=1);
  for(const before of exactMarkers){const row=lock?await tx.get('external_ids',before.recordID,{lock:true}):before;requireRecord(actor,row);fail(row.target_module==='clients'&&row.target_record_id===source.recordID);markers.push(row);}
 }
 const records=[source,target,found.contact,lead,stage,...threads,...messages,...touchpoints,...salesTasks,...contacts,...markers,...connections,...providers];
 const previewHash=digest({version:1,actor:actor.id,roles:actor.roleIds??[],branches:actor.branches??[],access:actor.access??{},actions:actor.allowedActions??[],networkId:actor.networkId,sourceClientId:source.recordID,targetClientId:target.recordID,leadId:lead.recordID,normalizedPhone,addresses,records:records.map(stamp)});
 return{source,target,lead,threads,messages,touchpoints,salesTasks,contacts,markers,addresses,normalizedPhone,previewHash,targetClientName:found.name};
}
function preview(state){
 const {source,target,lead}=state;
 return{previewHash:state.previewHash,sourceClientId:source.recordID,targetClientId:target.recordID,targetClientName:state.targetClientName,leadId:lead.recordID,leadLabel:leadLabel(lead),expectedRevision:lead.revision,branchId:lead.branch_id,normalizedPhone:state.normalizedPhone,threadIds:state.threads.map(row=>row.recordID),counts:{threads:state.threads.length,messages:state.messages.length,touchpoints:state.touchpoints.length,salesTasks:state.salesTasks.length,messengerContacts:state.contacts.length,manualMarkers:state.addresses.length}};
}
export async function readClientRelinkPreview(tx,actor,query){
 input(tx,actor,query,['networkId','sourceClientId','targetClientId','leadId','phone']);
 return preview(await snapshot(tx,actor,query));
}
export async function relinkLeadClient(tx,actor,request){
 input(tx,actor,request,['networkId','mode','expectedActorId','sourceClientId','targetClientId','leadId','phone','expectedRevision','previewHash','confirm']);
 fail(request.mode==='relink_client'&&request.confirm===true,'CLIENT_RELINK_CONFIRM_REQUIRED','Подтвердите перенос заявки',422);
 fail(request.expectedActorId===actor.id,'ACTOR_CHANGED','Пользователь изменился',409);
 fail(Number.isSafeInteger(request.expectedRevision)&&request.expectedRevision>0&&typeof request.previewHash==='string'&&/^[a-f0-9]{64}$/.test(request.previewHash),'CLIENT_RELINK_PREVIEW_REQUIRED','Сначала проверьте перенос заявки',422);
 const before=await snapshot(tx,actor,request);
 for(const thread of before.threads.toSorted((a,b)=>`${a.connection_id}:${a.external_thread_id}`.localeCompare(`${b.connection_id}:${b.external_thread_id}`)))await tx.lock(`incoming-thread:${thread.connection_id}:${thread.external_thread_id}`);
 for(const value of [...new Set([`phone:${before.normalizedPhone}`,...before.addresses.map(row=>`messenger:${row.contactValue}`)])].sort())await tx.lock(`contact:${tx.networkId}:${value}`);
 for(const clientId of [request.sourceClientId,request.targetClientId].sort())await tx.lock(`client:${tx.networkId}:${clientId}`);
 await tx.lock(`lead-pipeline:${tx.networkId}`);
 const state=await snapshot(tx,actor,request,{lock:true});
 fail(state.lead.revision===request.expectedRevision,'REVISION_CONFLICT','Заявка уже изменена; обновите данные');
 fail(state.previewHash===request.previewHash,'CLIENT_RELINK_PREVIEW_CHANGED','Предпросмотр устарел; проверьте перенос снова');
 for(const [handle,rows] of [['leads',[state.lead]],['communication_threads',state.threads],['messages',state.messages],['touchpoints',state.touchpoints],['sales_tasks',state.salesTasks],['client_contacts',state.contacts]])for(const row of rows)await tx.update(handle,row.recordID,{client_id:state.target.recordID},{expectedRevision:row.revision,audit:true});
 for(const address of state.addresses){
  const marker=state.markers.find(row=>row.source_tenant===address.connectionId&&row.external_id===address.externalId);
  if(marker)await tx.update('external_ids',marker.recordID,{target_record_id:state.target.recordID},{expectedRevision:marker.revision,audit:true});
  else await tx.create('external_ids',{source_system:'wazzup-manual',source_tenant:address.connectionId,entity_kind:'telegram_chat',external_id:address.externalId,target_module:'clients',target_record_id:state.target.recordID},{audit:true});
 }
 if(state.touchpoints.some(row=>row.recordID===state.source.first_touchpoint_id))await tx.update('clients',state.source.recordID,{first_touchpoint_id:null,first_source_id:null,first_source_known_at:null},{expectedRevision:state.source.revision,audit:true});
 return{mode:'relink_client',state:'linked',sourceClientId:state.source.recordID,targetClientId:state.target.recordID,clientId:state.target.recordID,leadId:state.lead.recordID,threadIds:state.threads.map(row=>row.recordID),branchId:state.lead.branch_id};
}
export async function authorizeClientRelinkReplay(tx,actor,value,{response=false}={}){
 if(value?.mode!=='relink_client')return;
 permissions(actor);
 fail(value.expectedActorId===undefined||value.expectedActorId===actor.id,'ACTOR_CHANGED','Пользователь изменился',409);
 if(value.networkId!==undefined)fail(value.networkId===actor.networkId,'NETWORK_FORBIDDEN','Нет доступа к сети',403);
 await activeClient(tx,actor,value.sourceClientId);await activeClient(tx,actor,value.targetClientId);
 const lead=await tx.get('leads',value.leadId);visible(actor,'leads',lead,['client_id','communication_thread_ids']);
 fail(lead.client_id===value.sourceClientId||lead.client_id===value.targetClientId);
 if(response||value.state==='linked')fail(lead.client_id===value.targetClientId);
 const ids=lead.communication_thread_ids??[];
 fail(Array.isArray(ids)&&ids.every(id)&&ids.length<=MAX_THREADS);
 if(value.threadIds)fail(Array.isArray(value.threadIds)&&JSON.stringify([...value.threadIds].sort())===JSON.stringify([...ids].sort()));
 for(const threadId of ids){const thread=await tx.get('communication_threads',threadId);visible(actor,'communication_threads',thread,['client_id']);fail(thread.client_id===lead.client_id);}
 const linked=await sharedThreads(tx,ids,false);fail(linked.length===1&&linked[0].recordID===lead.recordID);
}
