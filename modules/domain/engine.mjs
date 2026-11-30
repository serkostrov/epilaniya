import {authorizeGiftInvocation} from '../gift-wheel/config.mjs';
import {lockLegacyReceiptScope,projectLegacyReceipt} from './operations/legacy-receipt-projection.mjs';
import {authorizeMoneyRefreshReplay} from './imports/source-money-refresh.mjs';
import {isMoneyRefresh} from './imports/source-money-refresh-profile.mjs';
import {isHistoricalCash} from './imports/source-money-historical-profile.mjs';
import {authorizeHistoricalCashReplay} from './imports/source-money-historical.mjs';
import {isCertificateSourceOpening} from './finance/certificate-source-staging.mjs';
import {writeCertificateSourceOpening} from './finance/certificate-source-writer.mjs';
import {receiveCertificateIntent,certificateReplayScope,prelockCertificateGraph,certificatePublicProjection,rejectRawCertificateWire} from './finance/certificate-private-receiver.mjs';
import {resolveNativeActions} from './access/native-access.mjs';
import {commandDigest} from './store.mjs';
import {actorContext,authorizeCommand,authorizeReplay} from './access/auth.mjs';
import {requireThat,databaseError,failure} from './errors.mjs';
export class Engine {
 constructor(db,handlers,{resolveActions=resolveNativeActions,certificateRuntime,certificateSourceStaging}={}){this.db=db;this.handlers=handlers;this.resolveActions=resolveActions;this.certificateRuntime=certificateRuntime;this.certificateSourceStaging=certificateSourceStaging;}
 async execute(code,actorId,request,key){
  requireThat(request&&typeof request==='object'&&!Array.isArray(request),'INVALID_REQUEST','Ожидается объект запроса');
  requireThat(/^\d+$/.test(String(request.networkId??'')),'NETWORK_REQUIRED','Укажите сеть');
  requireThat(typeof key==='string'&&key.length>=8&&key.length<=200,'OPERATION_KEY_REQUIRED','Укажите уникальный ключ операции длиной 8–200 символов');
  requireThat(this.handlers[code],'UNKNOWN_COMMAND','Действие не настроено',404);
  rejectRawCertificateWire(request);
  const networkId=String(request.networkId),hash=commandDigest(code,request);
  const afterCommit=[];
  const response=await this.db.transaction(async tx=>{
   const actor=await actorContext(tx,actorId,networkId);actor.allowedActions=await this.resolveActions(tx,actor);authorizeCommand(actor,code);
   authorizeGiftInvocation(actor,code,request);
   // Booking/import/edit share a network gate before operation rows or slots.
   // In particular WF-37's source-table lock must not wait for a booking that
   // has already written its operation receipt and is itself waiting on this gate.
   if(['WF-04','WF-05','WF-06','WF-07','WF-08','WF-09','WF-10','WF-11','WF-12','WF-17','WF-26','WF-30','WF-37','WF-38'].includes(code)||code==='WF-03'&&request.mode==='relink_client'||request.certificateIntentId||code==='WF-27'&&isCertificateSourceOpening(request)||code==='WF-08'&&request.items?.some(i=>i.kind==='certificate'))await tx.lock(`visit-day-integrity:${networkId}`);
   if(code==='WF-18'&&['message','wazzup_link_existing'].includes(request.mode)||code==='WF-03'&&request.mode==='relink_client')await tx.lock(`client-conversation-integrity:${networkId}`);
   await tx.lock(`operation:${networkId}:${key}`);
   const prior=(await tx.query('SELECT * FROM epilaniya_command_receipts WHERE network_id=$1 AND operation_key=$2',[networkId,key])).rows[0];
   if(prior){requireThat(prior.actor_id===String(actorId)&&prior.command===code&&prior.request_hash===hash,'IDEMPOTENCY_CONFLICT','Ключ уже использован для другого запроса',409);await lockLegacyReceiptScope(tx,code,request,prior.response);await authorizeReplay(tx,actor,request,code);const replayResponse=await projectLegacyReceipt(tx,code,prior.response,actor);await authorizeReplay(tx,actor,replayResponse);if(code==='WF-38'&&isMoneyRefresh(request))await authorizeMoneyRefreshReplay(tx,actor,request,prior.response);if(code==='WF-38'&&isHistoricalCash(request))await authorizeHistoricalCashReplay(tx,actor,request,prior.response);if(code==='WF-27'&&isCertificateSourceOpening(request)){tx.certificateRuntime=await this.certificateRuntime?.();await writeCertificateSourceOpening(tx,actor,request,{staging:this.certificateSourceStaging,validateOnly:true});}if(request.certificateIntentId)await certificateReplayScope(tx,actor,code,request,await this.certificateRuntime?.());if(prior.response?.error?.code!=='CONCURRENT_UPDATE')return{status:prior.status,body:replayResponse,replayed:true};}
   const operation=prior?await tx.update('business_operations',prior.operation_id,{state:'running',error_code:null,result_json:{},finished_at:null}):await tx.create('business_operations',{command_code:code,idempotency_key:key,request_hash:hash,actor_id:actorId,branch_scope_json:actor.branches,state:'running',policy_versions_json:{},accepted_at:new Date().toISOString(),correlation_id:key});
   tx.operationId=operation.recordID;
   if(!prior)await tx.query('INSERT INTO epilaniya_command_receipts(network_id,operation_key,actor_id,command,request_hash,operation_id) VALUES($1,$2,$3,$4,$5,$6)',[networkId,key,actorId,code,hash,operation.recordID]);
   await tx.query('SAVEPOINT business_effects');
   let status=200,body;
   try{
    let needsPrivate=code==='WF-27'&&isCertificateSourceOpening(request)||!!request.certificateIntentId||code==='WF-08'&&request.items?.some(i=>i.kind==='certificate');
    tx.certificateRuntime=needsPrivate?await this.certificateRuntime?.():undefined;
    await receiveCertificateIntent(tx,actor,code,request,key,tx.certificateRuntime);
    if(['WF-06','WF-08','WF-09','WF-10','WF-11'].includes(code)){const containsCertificate=await prelockCertificateGraph(tx,request,code);if(containsCertificate&&!needsPrivate){needsPrivate=true;tx.certificateRuntime=await this.certificateRuntime?.();}}
    const rawResult=await this.handlers[code](tx,actor,request,{engine:this,key,afterCommit});
    const result=certificatePublicProjection(rawResult);
    body={ok:true,operationId:operation.recordID,result};
    await tx.update('business_operations',operation.recordID,{state:result?.state==='pending'?'running':'succeeded',finished_at:result?.state==='pending'?null:new Date().toISOString(),result_json:result??{}});
    await tx.audit('business_operations',operation.recordID,code,null,{completed:true},needsPrivate?'certificate action':request.reason??'');
    await tx.query('RELEASE SAVEPOINT business_effects');
   }catch(original){
    await tx.query('ROLLBACK TO SAVEPOINT business_effects');
    const error=databaseError(original),failed=failure(error);status=failed.status;body={ok:false,operationId:operation.recordID,...failed};delete body.status;
    if(status===500)console.error(JSON.stringify({event:'command_failed',code,operationId:operation.recordID,error:original.code??original.name,message:'Command failed'}));
    await tx.update('business_operations',operation.recordID,{state:status<500?'rejected':'failed',finished_at:new Date().toISOString(),error_code:body.error.code,result_json:{error:body.error}});
   }
   await tx.query('UPDATE epilaniya_command_receipts SET status=$1,response=$2::jsonb WHERE network_id=$3 AND operation_key=$4',[status,JSON.stringify(body,(_,v)=>typeof v==='bigint'?v.toString():v),networkId,key]);
   return{status,body,replayed:false};
  },{actorId,networkId,...(code==='WF-38'&&(isMoneyRefresh(request)||isHistoricalCash(request))?{isolation:'repeatable read',serializeKey:`visit-day-integrity:${networkId}`}:code==='WF-23'?{isolation:'repeatable read',serializeKey:[`visit-day-integrity:${networkId}`,`reporting:${networkId}`]}:['WF-22','WF-25','WF-28','WF-31','WF-32','WF-33'].includes(code)?{isolation:'repeatable read',serializeKey:`reporting:${networkId}`}:{})});
  for(const followup of afterCommit)try{await followup();}catch(error){console.error(JSON.stringify({event:'post_commit_failed',code,message:error.message}));response.body.followup={state:'pending',code:'ACCESS_SCOPE_SYNC_PENDING'};}
  return response;
 }
}
