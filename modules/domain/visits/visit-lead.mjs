import {filterRecords,requireBranch,requireRecord} from '../access/auth.mjs';
import {requireThat} from '../errors.mjs';

/** Validate the current relationship without exposing the lead in a receipt. */
export async function requireVisitLead(tx,actor,visit,{requireRead=false,expectedRevision}={}){
 if(!visit.lead_id)return;
 requireBranch(actor,visit.branch_id);
 const lead=await tx.get('leads',String(visit.lead_id),{lock:'share'});
 requireRecord(actor,lead);
 if(expectedRevision!==undefined)requireThat(Number.isSafeInteger(expectedRevision)&&expectedRevision>0&&expectedRevision===lead.revision,'LEAD_REVISION_CONFLICT','Обновите версию заявки перед записью',409);
 if(requireRead)requireThat(filterRecords(actor,'leads',[lead]).length===1,'ROLE_FORBIDDEN','Нет доступа к заявке',403);
 requireThat(visit.client_id&&lead.client_id===visit.client_id,
  'VISIT_LEAD_MISMATCH','Заявка должна принадлежать клиенту записи',409);
}

/** Generic identity edits serialize with booking/linking and the WF-26 merge. */
export async function guardLeadIdentityPatch(tx,actor,leadId,patch){
 await tx.lock(`visit-day-integrity:${tx.networkId}`);
 const lead=await tx.get('leads',leadId,{lock:true});
 requireRecord(actor,lead);
 const next={...lead,...patch};
 if(next.client_id!==lead.client_id){
  const visits=await tx.list('visits',{where:{lead_id:leadId},limit:100000});
  requireThat(visits.length<100000,'LEAD_VISITS_LIMIT','Связи заявки требуют проверки',409);
  requireThat(visits.every(visit=>visit.client_id===next.client_id),
   'VISIT_LEAD_MISMATCH','Связанные записи должны принадлежать клиенту заявки',409);
 }
 return lead;
}
