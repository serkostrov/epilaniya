import {requireRecord} from '../access/auth.mjs';
import {requireThat} from '../errors.mjs';
export async function lockVisitClient(tx,actor,visitId,{clientId,mismatchCode='VISIT_CLIENT_MISMATCH'}={}){
 const observed=await tx.get('visits',visitId);requireRecord(actor,observed);
 const observedClient=observed.client_id;
 if(clientId!==undefined)requireThat(observedClient===clientId,mismatchCode,'Визит относится к другому клиенту');
 requireThat(observedClient,'VISIT_DETAILS_REQUIRED','Заполните клиента визита',409);
 await tx.lock(`client:${tx.networkId}:${observedClient}`);
 const visit=await tx.get('visits',visitId,{lock:true});requireRecord(actor,visit);
 requireThat(visit.client_id===observedClient,'CONCURRENT_UPDATE','Клиент визита изменился. Повторите операцию с тем же ключом',409);
 return visit;
}
