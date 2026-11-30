import {requireRecord} from '../access/auth.mjs';
import {requireThat} from '../errors.mjs';
import {wazzupThreadAddress} from '../../integrations/wazzup.mjs';

// No phone-based creation or provider/channel search. A client fallback is
// permitted only under the explicitly confirmed single-branch contract.
export async function selectAutomationMessageTarget(tx,actor,lead,connection){
 const links=lead.communication_thread_ids??[];
 requireThat(Array.isArray(links)&&links.length<=100&&links.every(id=>/^\d+$/.test(String(id))),'AUTOMATION_THREAD_LINK_INVALID','Некорректные связи диалогов');
 const valid=thread=>thread.client_id===lead.client_id&&thread.connection_id===connection.id&&thread.channel_code==='telegram'&&wazzupThreadAddress(connection.settings_json,thread.external_thread_id);
 if(links.length){
  const ids=[...new Set(links.map(String))];requireThat(ids.length===1,'AUTOMATION_THREAD_UNAVAILABLE','Нужен единственный связанный с заявкой диалог');
  const thread=await tx.get('communication_threads',ids[0],{optional:true});requireThat(thread,'AUTOMATION_THREAD_UNAVAILABLE','Связанный диалог отсутствует');requireRecord(actor,thread);
  requireThat(valid(thread),'AUTOMATION_THREAD_UNAVAILABLE','Связанный диалог не соответствует подключению');
  return {origin:'lead',thread};
 }
 requireThat(Array.isArray(connection.branch_ids)&&connection.branch_ids.length===1&&connection.branch_ids[0]===lead.branch_id,'AUTOMATION_THREAD_UNAVAILABLE','Для выбора диалога клиента нужен единственный филиал подключения');
 const rows=await tx.list('communication_threads',{where:{client_id:lead.client_id,connection_id:connection.id,channel_code:'telegram'},limit:101});
 requireThat(rows.length<=100,'AUTOMATION_THREAD_UNAVAILABLE','Слишком много диалогов клиента');
 const candidates=[];for(const thread of rows){requireRecord(actor,thread);if(valid(thread))candidates.push(thread);}
 requireThat(candidates.length===1,'AUTOMATION_THREAD_UNAVAILABLE','Нужен единственный подходящий диалог клиента');
 return {origin:'client',thread:candidates[0]};
}
