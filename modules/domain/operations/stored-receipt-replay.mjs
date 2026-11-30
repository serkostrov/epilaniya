import {isHistoricalCash} from '../imports/source-money-historical-profile.mjs';
import {authorizeHistoricalCashReplay} from '../imports/source-money-historical.mjs';
import {lockLegacyReceiptScope,projectLegacyReceipt} from './legacy-receipt-projection.mjs';
import {isMoneyRefresh} from '../imports/source-money-refresh-profile.mjs';
import {authorizeMoneyRefreshReplay} from '../imports/source-money-refresh.mjs';
import {authorizeReplay,authorizeCommand} from '../access/auth.mjs';
import {certificateReplayScope} from '../finance/certificate-private-receiver.mjs';
import {isCertificateSourceOpening} from '../finance/certificate-source-staging.mjs';
import {writeCertificateSourceOpening} from '../finance/certificate-source-writer.mjs';
import {authorizeGiftInvocation} from '../../gift-wheel/config.mjs';

export const requiresCertificateReplayAuthorization=(command,request)=>!!request.certificateIntentId||command==='WF-27'&&isCertificateSourceOpening(request);
export const requiresStoredReceiptReplayAuthorization=(command,request)=>requiresCertificateReplayAuthorization(command,request)||command==='WF-27'&&['amocrm-leads-v2','yclients-bonuses-v1'].includes(request.mappingVersion)||command==='WF-04'&&(request.initialStateId!==undefined||request.retailItems?.length>0)||command==='WF-05'&&['edit_retail','change_client'].includes(request.mode)||command==='WF-34'||command==='WF-03'&&request.mode==='relink_client'||command==='WF-18'&&request.mode==='wazzup_link_existing'||command==='WF-09'&&request.mode==='existing_credit'||command==='WF-06'&&['consume_products','complete_services'].includes(request.mode)||command==='WF-29'||command==='WF-38'&&(isMoneyRefresh(request)||isHistoricalCash(request))||command==='WF-01'&&['bonus_adjust','bonus_issue'].includes(request.mode)||command==='WF-41'&&request.action==='bonus_basis_publish'||['WF-08','WF-09'].includes(command)&&Boolean(request.bonus)||command==='WF-24'&&request.mode==='bonus_policy'||command==='WF-03'&&['set_note_pin','edit_note'].includes(request.mode)||command==='WF-03'&&request.mode==='gift_wheel_status'||command==='WF-02'&&request.mode==='public_gift_wheel'||command==='WF-24'&&request.mode==='gift_wheel_settings';

// The native error fallback has already matched the immutable receipt key,
// actor, command and request hash. Recheck the same current scopes as Engine.
export async function authorizeStoredReceiptReplay(tx,actor,command,request,response,{certificateRuntime,certificateSourceStaging}={}){
 authorizeGiftInvocation(actor,command,request);
 if(requiresStoredReceiptReplayAuthorization(command,request))authorizeCommand(actor,command);
 await lockLegacyReceiptScope(tx,command,request,response);
 await authorizeReplay(tx,actor,request,command);
 const projected=await projectLegacyReceipt(tx,command,response,actor);
 await authorizeReplay(tx,actor,projected);
 if(command==='WF-38'&&isMoneyRefresh(request))await authorizeMoneyRefreshReplay(tx,actor,request,response);
 if(command==='WF-38'&&isHistoricalCash(request))await authorizeHistoricalCashReplay(tx,actor,request,response);
 if(request.certificateIntentId)
  await certificateReplayScope(tx,actor,command,request,await certificateRuntime?.());
 if(command==='WF-27'&&isCertificateSourceOpening(request)){
  tx.certificateRuntime=await certificateRuntime?.();
  await writeCertificateSourceOpening(tx,actor,request,{staging:certificateSourceStaging,validateOnly:true});
 }
 return projected;
}
