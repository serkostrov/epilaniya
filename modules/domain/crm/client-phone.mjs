import {requireThat} from '../errors.mjs';
import {requireBranch,requireRecord} from '../access/auth.mjs';

// A phone correction updates the existing identity; it never resolves or merges clients.
export async function saveClientPhone(tx,actor,r,normalizeContact){
 const change=r.phoneChange;
 requireThat(change&&typeof change==='object'&&!Array.isArray(change),'INVALID_PHONE_CHANGE','Укажите изменение телефона');
 requireThat(Object.keys(r).every(key=>['networkId','branchId','clientId','expectedRevision','phoneChange','reason'].includes(key)),'PHONE_CHANGE_INPUT_CONFLICT','Изменение телефона выполняется отдельно от других полей');
 requireThat(Object.keys(change).every(key=>['contactId','expectedRevision','value'].includes(key)),'INVALID_PHONE_CHANGE','Некорректное изменение телефона');
 requireThat(/^\d+$/.test(String(r.clientId??'')),'CLIENT_REQUIRED','Укажите клиента');
 requireThat(Number.isInteger(r.expectedRevision)&&r.expectedRevision>0,'REVISION_REQUIRED','Обновите карточку клиента');
 if(r.branchId)requireBranch(actor,r.branchId);
 const before=await tx.get('clients',r.clientId);requireRecord(actor,before);
 requireThat(before.active&&!before.merged_into_id,'CLIENT_INACTIVE','Карточка клиента неактивна');
 requireThat(typeof change.value==='string'&&change.value.length<=64,'INVALID_PHONE','Укажите корректный телефон');
 const normalized=normalizeContact('phone',change.value);
 let old=null;
 if(change.contactId){
  requireThat(/^\d+$/.test(String(change.contactId))&&Number.isInteger(change.expectedRevision)&&change.expectedRevision>0,'CONTACT_REVISION_REQUIRED','Обновите контакт клиента');
  old=await tx.get('client_contacts',change.contactId);requireRecord(actor,old);
  requireThat(old.client_id===String(r.clientId)&&old.kind==='phone'&&old.active,'PHONE_CONTACT_MISMATCH','Телефон не относится к выбранной карточке',409);
 }else requireThat(change.expectedRevision===undefined,'INVALID_PHONE_CHANGE','Версия контакта требует выбранного телефона');
 for(const value of [...new Set([normalized,old?.normalized_value].filter(Boolean))].sort())await tx.lock(`contact:${tx.networkId}:phone:${value}`);
 await tx.lock(`client:${tx.networkId}:${r.clientId}`);
 const current=await tx.get('clients',r.clientId,{lock:true});requireRecord(actor,current);
 requireThat(current.active&&!current.merged_into_id,'CLIENT_INACTIVE','Карточка клиента неактивна');
 requireThat(current.revision===r.expectedRevision,'REVISION_CONFLICT','Карточка уже изменена; обновите данные',409);
 if(old){
  old=await tx.get('client_contacts',old.recordID,{lock:true});requireRecord(actor,old);
  requireThat(old.client_id===String(r.clientId)&&old.kind==='phone'&&old.active,'PHONE_CONTACT_MISMATCH','Телефон не относится к выбранной карточке',409);
  requireThat(old.revision===change.expectedRevision,'REVISION_CONFLICT','Телефон уже изменён; обновите данные',409);
 }else{
  const phones=await tx.list('client_contacts',{where:{client_id:String(r.clientId),kind:'phone',active:'true'},limit:1});
  requireThat(!phones.length,'PHONE_CONTACT_REQUIRED','Выберите существующий телефон для изменения',409);
 }
 const occupied=await tx.list('client_contacts',{where:{kind:'phone',normalized_value:normalized,active:'true'},limit:2});
 requireThat(!occupied.some(contact=>contact.recordID!==old?.recordID),'DUPLICATE_CONTACT','Телефон уже указан в карточке клиента; проверьте существующий контакт',409);
 const raw=String(change.value).trim();
 const contact=old
  ?await tx.update('client_contacts',old.recordID,{raw_value:raw,normalized_value:normalized,...(normalized!==old.normalized_value?{verified_at:null}:{})},{expectedRevision:change.expectedRevision,audit:true})
  :await tx.create('client_contacts',{client_id:String(r.clientId),kind:'phone',raw_value:raw,normalized_value:normalized,is_primary:true,active:true},{audit:true});
 const client=await tx.update('clients',r.clientId,{},{expectedRevision:r.expectedRevision,audit:true});
 return{client,contact};
}
