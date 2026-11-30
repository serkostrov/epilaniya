import {createSipoutCdrWorker} from '../modules/integrations/sipout-cdr.mjs';
import {createSipOutRecordingWorker} from '../modules/integrations/sipout-recording.mjs';
import fs from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import {execFileSync} from 'node:child_process';
import {ROOT,settings} from '../modules/domain/config.mjs';
import {createPersistedIntegrationQueue} from '../modules/integrations/persistence.mjs';
import {createRuntimeAdapterRegistry} from '../modules/integrations/runtime-adapters.mjs';
import {applyProviderReceipt,loadIntegrationConnection} from '../modules/integrations/workflows.mjs';
import {Database} from '../modules/domain/store.mjs';
import {actorContext} from '../modules/domain/access/auth.mjs';
import {guardAutomationOutbox} from '../modules/domain/operations/automation-outbox-guard.mjs';
import {selectReadyRecords} from './worker-selection.mjs';
import {workerPaths,readWorkerCredentials} from './worker-paths.mjs';
const privatePaths=workerPaths(ROOT);const {identityFile,tokenFile}=privatePaths;
if(!fs.existsSync(identityFile)||!fs.existsSync(tokenFile))throw new Error('WORKER_PRIVATE_IDENTITY_OR_TOKEN_MISSING');
const {identity}=readWorkerCredentials(privatePaths);const db=new Database();
const base=`http://127.0.0.1:${settings().port}`;let stopping=false;for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>{stopping=true;});
async function api(route,{method='GET',data}={}){let {identity:currentIdentity,saved}=readWorkerCredentials(privatePaths);if(JSON.stringify(currentIdentity)!==JSON.stringify(identity))throw new Error('WORKER_IDENTITY_CHANGED');if(Date.now()/1000-Number(saved.issued_at)>23*3600){execFileSync('python3',['scripts/runtime/runtime.py','issue-token','--user',saved.user,'--output',tokenFile],{cwd:ROOT,stdio:'ignore'});saved=readWorkerCredentials(privatePaths).saved;}const token=saved.access_token;const response=await fetch(base+route,{method,headers:{authorization:'Bearer '+token,'content-type':'application/json',accept:'application/json'},body:data?JSON.stringify(data):undefined,signal:AbortSignal.timeout(125000)});const result=await response.json();if(!response.ok)throw Object.assign(new Error(result.error?.message??'Worker request failed'),{code:result.error?.code??'WORKER_API_ERROR'});return result;}
export async function runOnce(){
 const now=new Date().toISOString(),exclusiveNow=new Date(Date.parse(now)+1).toISOString();let processed=0,failed=0;
 const jobs=await selectReadyRecords(api,{handle:'scheduled_actions',networkId:identity.networkId,states:['pending','retry','claimed'],before:{field:'due_at',value:exclusiveNow},ready:j=>j.due_at<=now&&(!j.lease_until||j.lease_until<=now)&&(!j.result_json?.nextAttemptAt||j.result_json.nextAttemptAt<=now)});
 for(const job of jobs){
  const result=await api('/v1/actions/WF-15',{method:'POST',data:{operationKey:`worker:${job.recordID}:${Number(job.attempts)+1}`,request:{networkId:identity.networkId,actionId:job.recordID,limit:1}}});for(const x of result.result?.processed??[]){processed++;if(['failed','retry'].includes(x.state))failed++;}
 }
 const adapters=createRuntimeAdapterRegistry();const queue=createPersistedIntegrationQueue({database:db,adapters,actorId:identity.userId,networkId:identity.networkId});
 const recording=createSipOutRecordingWorker({database:db,actorId:identity.userId,networkId:identity.networkId});
 const out=await queue.runOutboxOnce({recording,workerId:`local:${identity.userId}`,getConnection:id=>db.transaction(async tx=>loadIntegrationConnection(tx,await actorContext(tx,identity.userId,identity.networkId),id),{actorId:identity.userId,networkId:identity.networkId}),onReceipt:applyProviderReceipt,guardAutomation:(tx,event,execute)=>guardAutomationOutbox(tx,event,execute,{actorId:identity.userId})});
 const cdr=await createSipoutCdrWorker({database:db,actorId:identity.userId,networkId:identity.networkId,adapters}).runOnce();
 const inbox=await selectReadyRecords(api,{handle:'integration_events',networkId:identity.networkId,states:['pending','retry'],filters:{direction:'in'},ready:e=>(!e.next_attempt_at||e.next_attempt_at<=now)&&(!e.lease_until||e.lease_until<=now)});
 for(const event of inbox){const response=await api('/v1/actions/WF-17',{method:'POST',data:{operationKey:`inbox-v2:${event.recordID}:${Number(event.attempts)+1}`,request:{networkId:identity.networkId,eventId:event.recordID}}});processed++;if(['failed','retry'].includes(response.result?.state))failed++;}
 return{processed,failed,sipoutCdr:cdr,outboxClaimed:out.claimed,testOnly:identity.testOnly,networkId:identity.networkId};
}
try{
 const network=await db.transaction(tx=>tx.get('networks',identity.networkId),{actorId:identity.userId,networkId:identity.networkId});if(identity.testOnly&&!network.code.startsWith('TEST_'))throw new Error('Test worker must stay in its test network');
 do{try{const result=await runOnce();if(process.argv.includes('--once')||result.processed||result.outboxClaimed||result.sipoutCdr?.some(item=>item.polled||item.errorCode))console.log(JSON.stringify({at:new Date().toISOString(),...result}));}catch(error){console.error(JSON.stringify({at:new Date().toISOString(),event:'worker_error',code:error.code??'WORKER_ERROR'}));if(process.argv.includes('--once'))process.exitCode=1;}if(process.argv.includes('--once'))break;await delay(5000);}while(!stopping);
}finally{await db.close();}
