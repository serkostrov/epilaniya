import {authorizeCommand,requireRecord,requireBranch} from '../access/auth.mjs';
import {requireThat} from '../errors.mjs';
import {requireLeadProductReference} from './lead-product-reference.mjs';
import {safeLeadProductSelectionChanged} from './lead-automation-owners.mjs';

/** A reference for follow-up; never grants consumption, activation or money rights. */
export async function selectLeadProduct(tx,actor,r){
 authorizeCommand(actor,'WF-03');
 const keys=['networkId','mode','leadId','expectedRevision','clientProductId'];
 requireThat(Object.keys(r).every(k=>keys.includes(k))&&r.mode==='select_product'&&Object.hasOwn(r,'clientProductId'),'LEAD_PRODUCT_INPUT_CONFLICT','Для выбора абонемента укажите только заявку, версию и абонемент');
 requireThat(r.networkId===tx.networkId&&actor.networkId===tx.networkId,'NETWORK_FORBIDDEN','Нет доступа к сети',403);
 requireThat(typeof r.leadId==='string'&&/^[1-9]\d*$/.test(r.leadId)&&Number.isSafeInteger(r.expectedRevision)&&r.expectedRevision>0,'REVISION_REQUIRED','Передайте заявку и её версию');
 requireThat(r.clientProductId===null||typeof r.clientProductId==='string'&&/^[1-9]\d*$/.test(r.clientProductId),'LEAD_PRODUCT_REQUIRED','Выберите абонемент или снимите выбор');
 const before=await tx.get('leads',r.leadId);requireRecord(actor,before);requireBranch(actor,before.branch_id);
 // All competing owners lock the client first. Pipeline precedes the lead row.
 await tx.lock(`client:${tx.networkId}:${before.client_id}`);
 await tx.lock(`lead-pipeline:${tx.networkId}`);
 const lead=await tx.get('leads',r.leadId,{lock:true});requireRecord(actor,lead);requireBranch(actor,lead.branch_id);
 requireThat(lead.client_id===before.client_id&&lead.branch_id===before.branch_id,'LEAD_CONTEXT_CHANGED','Клиент или филиал заявки изменился; обновите данные',409);
 requireThat(lead.revision===r.expectedRevision,'REVISION_CONFLICT','Запись уже изменена; обновите данные',409);
 const client=await tx.get('clients',lead.client_id);requireRecord(actor,client);
 requireThat(client.active===true&&!client.merged_into_id,'CLIENT_INACTIVE','Карточка клиента неактивна');
 if(r.clientProductId!==null){
  // Reject foreign client before taking its row lock; never cross client locks.
  const observed=await tx.get('client_products',r.clientProductId);requireRecord(actor,observed);
  requireThat(observed.client_id===lead.client_id,'PRODUCT_CLIENT_MISMATCH','Абонемент принадлежит другому клиенту',409);
  const product=await tx.get('client_products',r.clientProductId,{lock:true});requireRecord(actor,product);
  await requireLeadProductReference(tx,actor,lead,product);
 }
 const selectionContext={leadId:lead.recordID,clientId:lead.client_id,branchId:lead.branch_id};
 if((lead.selected_product_id??null)===r.clientProductId)return{lead,selectionContext,duplicate:true};
 const updated=await tx.update('leads',lead.recordID,{selected_product_id:r.clientProductId},{expectedRevision:r.expectedRevision,audit:true});
 const automation=await safeLeadProductSelectionChanged(tx,actor,updated);
 return{lead:updated,selectionContext,automation};
}
