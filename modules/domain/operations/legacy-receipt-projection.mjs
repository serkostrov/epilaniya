import {DomainError,requireThat} from '../errors.mjs';
import {readRecord} from '../read-query.mjs';
import {projectLegacySource} from '../imports/legacy-source-projection.mjs';

/** Hold the source row stable through authorization and receipt projection. */
export async function lockLegacyReceiptScope(tx,code,request,response){
 if(code!=='WF-34')return;
 const id=request?.legacyVisitId, returned=response?.result?.legacyVisit?.recordID;
 requireThat(typeof id==='string'&&/^[1-9]\d{0,18}$/.test(id),'INVALID_ID','Укажите запись',422);
 requireThat(returned===undefined||returned===id,'VISIT_CARD_CHANGED','Квитанция относится к другой записи',409);
 await tx.get('legacy_visits',id,{lock:'share'});
}

/** Preserve immutable receipt facts but recheck derived person links live. */
export async function projectLegacyReceipt(tx,code,response,actor,{read=readRecord}={}){
 if(code!=='WF-34'||!response?.result?.legacyVisit)return response;
 const stored=response.result.legacyVisit;
 if(!stored||typeof stored!=='object'||Array.isArray(stored))return {...response,result:{...response.result,legacyVisit:null}};
 if(stored.module!=='legacy_visits'){const safe={...stored};delete safe.source_visit_json;delete safe.services_json;delete safe.employee_candidate_id;delete safe.effective_client_id;delete safe.client_candidate_id;delete safe.operator_correction_json;return {...response,result:{...response.result,legacyVisit:safe}};}
 const visit=projectLegacySource(stored,actor);
 // Candidate mappings depend on mutable crosswalks, not the locked source row.
 // A fresh ordinary read can resolve them again; immutable receipts omit them.
 delete visit.client_candidate_id;
 delete visit.employee_candidate_id;
 const hasClient=Boolean(visit.effective_client_id||visit.operator_correction_json?.clientId);
 let current=null;
 if(hasClient){
  try{current=await read(tx,actor,'legacy_visits',visit.recordID);}catch(error){if(!(error instanceof DomainError&&[403,404].includes(error.status)))throw error;}
 }
 const oldClient=typeof visit.effective_client_id==='string'?visit.effective_client_id:'',liveClient=typeof current?.effective_client_id==='string'?current.effective_client_id:'';
 if(hasClient&&(!current||current.visit_id||oldClient!==liveClient||!oldClient&&Boolean(visit.operator_correction_json?.clientId))){
  visit.effective_client_id=null;delete visit.client_candidate_id;
  if(visit.operator_correction_json&&typeof visit.operator_correction_json==='object'&&!Array.isArray(visit.operator_correction_json)){
   visit.operator_correction_json={...visit.operator_correction_json};delete visit.operator_correction_json.clientId;
  }
 }
 return {...response,result:{...response.result,legacyVisit:visit}};
}
