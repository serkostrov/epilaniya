import {requireRecord} from '../access/auth.mjs';
import {requireThat} from '../errors.mjs';
import {selectedAutomationProduct,safeReplanLeadAutomation} from './lead-automation.mjs';

// Use the accepted command timestamp, rather than a new wall-clock on retry.
async function acceptedEvent(tx,record,kind,occurredAt){
 const operation=tx.operationId?await tx.get('business_operations',tx.operationId):null;
 const at=operation?.accepted_at??occurredAt??record.updatedAt??record.createdAt;
 requireThat(typeof at==='string'&&Number.isFinite(Date.parse(at)),'AUTOMATION_EVENT_TIME_REQUIRED','Не определено время принятого события');
 return{eventId:`${kind}:${record.recordID}:${tx.operationId??record.revision}`,occurredAt:new Date(at).toISOString()};
}
async function attention(tx,module,recordId,event,error){
 let auditFailed=false;
 if(tx.audit){
  if(tx.query)await tx.query('SAVEPOINT automation_owner_audit');
  try{await tx.audit(module,recordId,'automation_needs_attention',null,{event,code:error.code??'AUTOMATION_FAILED'});if(tx.query)await tx.query('RELEASE SAVEPOINT automation_owner_audit');}
  catch{auditFailed=true;if(tx.query){await tx.query('ROLLBACK TO SAVEPOINT automation_owner_audit');await tx.query('RELEASE SAVEPOINT automation_owner_audit');}}
 }
 return{jobs:[],requiresAttention:true,code:error.code??'AUTOMATION_FAILED',...(auditFailed?{auditFailed:true}:{})};
}
async function safeOwner(tx,module,recordId,event,work){
 if(tx.query)await tx.query('SAVEPOINT automation_owner');
 try{const result=await work();if(tx.query)await tx.query('RELEASE SAVEPOINT automation_owner');return result;}
 catch(error){if(tx.query){await tx.query('ROLLBACK TO SAVEPOINT automation_owner');await tx.query('RELEASE SAVEPOINT automation_owner');}return attention(tx,module,recordId,event,error);}
}

/** Called only after the booking owner has accepted its real mutation. */
export async function safeVisitAutomationChanged(tx,actor,visit,kind,{before,occurredAt,bookingCreated=false}={}){
 // Source archive/materialization is historical, not a new booking event.
 if(!visit?.lead_id||visit.source_legacy_visit_id)return{jobs:[],skipped:'historical_or_unlinked_visit'};
 if(before&&!['lead_id','client_id','branch_id','starts_at','ends_at','employee_id','state_id'].some(key=>before[key]!==visit[key]))return{jobs:[],skipped:'visit_anchor_unchanged'};
 return safeOwner(tx,'visits',visit.recordID,'visit_changed',async()=>{
  const event=await acceptedEvent(tx,visit,`visit:${kind}`,occurredAt);
  // A changed lead link first invalidates the old owner's reminder.
  if(before?.lead_id&&before.lead_id!==visit.lead_id)await safeReplanLeadAutomation(tx,actor,{leadId:before.lead_id,visitId:visit.recordID,event:'visit_changed',...event});
  return safeReplanLeadAutomation(tx,actor,{leadId:visit.lead_id,visitId:visit.recordID,event:'visit_changed',bookingCreated,...event});
 });
}

/** Product changes never select an arbitrary open lead or manufacture a product. */
export async function safeProductAutomationChanged(tx,actor,product,kind,{leadId,occurredAt}={}){
 if(product?.kind!=='package')return{jobs:[],skipped:'not_package'};
 return safeOwner(tx,'client_products',product.recordID,'product_changed',async()=>{
  requireRecord(actor,product);
  await tx.lock(`client:${tx.networkId}:${product.client_id}`);
  await tx.lock(`lead-pipeline:${tx.networkId}`);
  const leads=leadId?[await tx.get('leads',leadId)]:await tx.list('leads',{where:{client_id:product.client_id},limit:101});
  requireThat(leads.length<=100,'AUTOMATION_LEAD_AMBIGUOUS','Связь абонемента с заявкой требует выбора',409);
  const anchored=(await tx.list('scheduled_actions',{where:{action_code:'lead_automation'},limit:100000})).filter(job=>['pending','retry','claimed'].includes(job.state)&&job.payload_json?.clientId===product.client_id&&job.payload_json?.productId===product.recordID);
  let candidates=leads.filter(lead=>lead.selected_product_id===product.recordID||anchored.some(job=>job.payload_json.leadId===lead.recordID));
  if(!candidates.length){
   candidates=[];
   for(const lead of leads){
    if(lead.client_id!==product.client_id)continue;
    const state=await tx.get('lifecycle_states',lead.stage_id);if(state.is_terminal)continue;
    const selected=await selectedAutomationProduct(tx,actor,lead);
    if(selected?.recordID===product.recordID)candidates.push(lead);
   }
  }
  requireThat(candidates.length<=1,'AUTOMATION_LEAD_AMBIGUOUS','Абонемент связан с несколькими заявками',409);
  if(!candidates.length)return{jobs:[],skipped:'product_lead_unlinked'};
  const lead=candidates[0];requireRecord(actor,lead);requireThat(lead.client_id===product.client_id,'AUTOMATION_PRODUCT_CLIENT_MISMATCH','Абонемент принадлежит другому клиенту',409);
  return safeReplanLeadAutomation(tx,actor,{leadId:lead.recordID,productId:product.recordID,event:'product_changed',...await acceptedEvent(tx,product,`product:${kind}`,occurredAt)});
 });
}

/** The selected reference changed, including clear: invalidate old product context. */
export async function safeLeadProductSelectionChanged(tx,actor,lead){
 return safeOwner(tx,'leads',lead.recordID,'product_changed',async()=>{
  requireRecord(actor,lead);
  return safeReplanLeadAutomation(tx,actor,{leadId:lead.recordID,event:'product_changed',selectionChanged:true,...await acceptedEvent(tx,lead,'lead:product_selection')});
 });
}
