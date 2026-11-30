import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {Database} from '../../modules/domain/store.mjs';
import {integrationHandlers} from '../../modules/integrations/workflows.mjs';
import {integrationTransaction} from '../../modules/integrations/persistence.mjs';
import {createAdapterRegistry,createIntegrationQueue} from '../../modules/integrations/index.mjs';
import {configuredConnection,incoming} from '../../tests/integrations/fixtures.mjs';

// Guard before opening or mutating any database: only the GitHub disposable runtime.
const root=process.cwd(), temp=process.env.RUNNER_TEMP;
if(process.env.GITHUB_ACTIONS!=='true'||!temp||path.resolve(process.env.GITHUB_WORKSPACE??'')!==root||path.dirname(path.resolve(process.env.EPILANIYA_REGISTRY??''))!==path.resolve(temp))throw new Error('Disposable GitHub CI runtime required');
const config=JSON.parse(fs.readFileSync('.runtime/environment.json','utf8'));
const fixture=JSON.parse(fs.readFileSync('.runtime/ci-fixture.json','utf8'));
const db=new Database();
const marker=new Error('roll back synthetic native scenario');
try{
 const info=(await db.pool.query("SELECT current_setting('data_directory') AS data, current_database() AS name, host(inet_server_addr()) AS host, inet_server_port() AS port")).rows[0];
 assert.equal(fs.realpathSync(info.data),fs.realpathSync(path.join(root,'.runtime/postgres')));
 assert.equal(info.name,config.database);assert.equal(info.host,'127.0.0.1');assert.equal(Number(info.port),config.postgres_port);
 try{await db.transaction(async tx=>{
  const network=await tx.get('networks',fixture.networkId);assert.equal(network.code,'CI_NETWORK');
  const actor={id:fixture.adminId,networkId:fixture.networkId,branches:[fixture.branchA],roles:['owner'],roleIds:[],superuser:true};
  const provider=await tx.create('providers',{code:'CI_SIPOUT',name:'CI provider',kind:'telephony',adapter_key:'sipout',capabilities_json:{},active:true});
  const channel=await tx.create('channels',{code:'CI_CALL',name:'CI calls',is_direct:false,is_unknown:false,active:true});
  const baseState={entity_kind:'lead',pipeline_code:'primary',pipeline_name:'CI primary',active:true,is_terminal:false,occupies_slot:false,counts_as_attended:false};
  const target=await tx.create('lifecycle_states',{...baseState,code:'amo_primary_new',name:'CI new',sort_order:'1',is_initial:true});
  await tx.create('lifecycle_states',{...baseState,code:'amo_primary_assigned',name:'CI assigned',sort_order:'2',is_initial:false});
  const {connection,env}=configuredConnection('sipout');
  const settings={...connection.settings_json,business_defaults:{call_branch_id:fixture.branchA,call_source_id:channel.recordID}};
  const saved=await tx.create('integration_connections',{name:'CI connection',provider_id:provider.recordID,branch_ids:[fixture.branchA],external_account_id:'test-account',settings_json:settings,secret_ref:'env:CI_ONLY',enabled:true});
  const scopedConnection={...saved,id:saved.recordID,adapter_key:'sipout'};
  const implementation={execute:async()=>({status:'accepted',provider_reference:'ci'}),verifyWebhook:async({rawBody,headers})=>({verified:headers['x-ci-signature']==='synthetic',envelope:JSON.parse(rawBody.toString())}),reconcile:async()=>({outcome:'unknown'})};
  const adapters=createAdapterRegistry({implementations:{sipout:implementation},env});
  const queue=createIntegrationQueue({adapters,store:{transaction:fn=>fn(integrationTransaction(tx))},newId:qt=>qt.nextId()});
  const payload={external_call_id:'ci-call',direction:'in',phone_raw:'+79990001234',started_at:'2026-09-11T00:00:00Z',state:'missed'};
  const envelope=incoming({kind:'call.updated',event_id:'ci-event-1',payload});
  const receive=e=>queue.receiveInbox({connection:scopedConnection,request:{rawBody:Buffer.from(JSON.stringify(e)),headers:{'x-ci-signature':'synthetic'}}});
  const first=await receive(envelope);assert.equal(first.duplicate,false);
  const ctx={sipoutMissedCallLeadVerified:true};
  const result=await integrationHandlers['WF-20'](tx,actor,{eventId:first.event.id},ctx);
  assert.ok(result.call?.lead_id,JSON.stringify(result));
  const lead=await tx.get('leads',result.call.lead_id);assert.equal(lead.stage_id,target.recordID);assert.equal(lead.client_id,result.call.client_id);
  const replay=await receive(envelope);assert.equal(replay.duplicate,true);
  const second=await receive({...envelope,event_id:'ci-event-2'});
  const repeated=await integrationHandlers['WF-20'](tx,actor,{eventId:second.event.id},ctx);assert.equal(repeated.call.recordID,result.call.recordID);
  assert.equal((await tx.list('calls',{where:{connection_id:saved.recordID}})).length,1);
  assert.equal((await tx.list('leads',{where:{client_id:lead.client_id}})).length,1);
  assert.equal((await tx.list('client_contacts',{where:{client_id:lead.client_id}})).length,1);
  assert.equal((await tx.list('sales_tasks',{where:{client_id:lead.client_id}})).length,0);
  throw marker;
 },{actorId:fixture.adminId,networkId:fixture.networkId});}catch(error){if(error!==marker)throw error;}
 console.log('Synthetic authenticated inbox and native persistence passed; transaction rolled back');
}finally{await db.close();}
