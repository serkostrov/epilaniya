import {automationGuard} from '../crm/lead-automation.mjs';
import {actorContext,requireRecord} from '../access/auth.mjs';
import {wazzupThreadAddress} from '../../integrations/wazzup.mjs';
import {normalizeConnection} from '../../integrations/providers.mjs';
import {selectAutomationMessageTarget} from './automation-message-target.mjs';

// Hold the same client/pipeline/job locks as the owners until execute has
// settled. A transition committed before these locks is therefore observed;
// one that starts later waits until the provider attempt has begun and ended.
export async function guardAutomationOutbox(tx,event,execute,{actorId,resolveActor=actorContext}) {
 let jobId=event.result_json?.queue?.automation_job_id;
 const clientId=event.payload_json?.payload?.client_id;
 const skip=async reason=>{if(tx.audit)await tx.audit('integration_events',String(event.id??event.recordID),'automation_send_skipped',null,{reason});return {skip:true,reason};};
 if(!jobId){
  // A direct WF-18 command is manual; do not inspect automation history or
  // acquire its locks. Automation's nested WF-18 runs in a WF-15 operation.
  if(/^\d+$/.test(String(event.operation_id??''))){const operation=await tx.get('business_operations',String(event.operation_id),{optional:true});if(operation?.command_code==='WF-18')return {manual:true};}
  // Old outbox events have no marker. Identify them only by an exact persisted
  // job-to-event link; a manual operation key is not provenance.
  const matches=await tx.findAutomationSendJobs(String(event.id??event.recordID));
  if(matches.length===0)return {manual:true};
  if(matches.length!==1)return skip('AUTOMATION_ORIGIN_AMBIGUOUS');
  jobId=matches[0];
 }
 if(!/^\d+$/.test(String(jobId)))return skip('AUTOMATION_ORIGIN_INVALID');
 if(!/^\d+$/.test(String(clientId??'')))return skip('AUTOMATION_ORIGIN_INVALID');
 await tx.lock(`client:${tx.networkId}:${clientId}`);
 await tx.lock(`lead-pipeline:${tx.networkId}`);
 await tx.lock(`scheduled:${jobId}`);
 const job=await tx.get('scheduled_actions',String(jobId),{lock:true,optional:true});
 if(!job||job.action_code!=='lead_automation'||job.payload_json?.clientId!==String(clientId)||job.payload_json?.send?.eventId!==String(event.id??event.recordID)||job.payload_json?.send?.messageId!==event.payload_json?.payload?.message_id)return skip('AUTOMATION_ORIGIN_MISMATCH');
 const actor=await resolveActor(tx,actorId,tx.networkId);requireRecord(actor,job);
 const guard=await automationGuard(tx,actor,job);
 const cancel=async reason=>{await tx.update('scheduled_actions',job.recordID,{state:'cancelled',lease_until:null,last_error_code:null,result_json:{...job.result_json,outcome:'cancelled',reason}},{audit:true});return skip('AUTOMATION_CONTEXT_CHANGED');};
 if(!['pending','retry','claimed'].includes(job.state)||guard.reason){
  return cancel(guard.reason??'job_not_pending');
 }
 const threadId=event.payload_json?.payload?.thread_id;
 const thread=await tx.get('communication_threads',threadId,{optional:true});
 if(!thread||job.payload_json.send.threadId!==threadId||thread.client_id!==clientId||thread.connection_id!==event.connection_id||thread.channel_code!=='telegram'||thread.external_thread_id!==event.payload_json?.payload?.external_thread_id)return cancel('thread_identity_changed');
 requireRecord(actor,thread);
 const raw=await tx.get('integration_connections',event.connection_id,{optional:true});
 if(!raw)return cancel('provider_unavailable');
 requireRecord(actor,raw);const provider=await tx.get('providers',raw.provider_id,{optional:true});
 if(!provider||!provider.active||!raw.enabled||provider.adapter_key!=='wazzup')return cancel('provider_unavailable');
 requireRecord(actor,provider);const connection=normalizeConnection(raw);
 if(connection.branch_ids!=null&&(!Array.isArray(connection.branch_ids)||connection.branch_ids.length&&!connection.branch_ids.includes(guard.lead.branch_id)))return cancel('branch_mismatch');
 if(!connection.channel_codes_json.includes('telegram')||!wazzupThreadAddress(connection.settings_json,thread.external_thread_id))return cancel('thread_channel_unavailable');
 let selected;
 try{selected=await selectAutomationMessageTarget(tx,actor,guard.lead,connection);}catch(error){if(['AUTOMATION_THREAD_LINK_INVALID','AUTOMATION_THREAD_UNAVAILABLE'].includes(error.code))return cancel('thread_selection_changed');throw error;}
 if(selected.thread.recordID!==threadId||selected.origin!==(job.payload_json.send.recipientOrigin??'lead'))return cancel('thread_selection_changed');
 return execute();
}
