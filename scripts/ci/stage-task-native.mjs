import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {Database, identifier} from '../../modules/domain/store.mjs';
import {Engine} from '../../modules/domain/engine.mjs';
import {loadHandlers} from '../../modules/domain/handlers.mjs';

// Never use an existing runtime or a non-loopback service for this fixture.
const root=process.cwd(), temp=process.env.RUNNER_TEMP;
if(process.env.GITHUB_ACTIONS!=='true'||!temp||path.resolve(process.env.GITHUB_WORKSPACE??'')!==root||path.dirname(path.resolve(process.env.EPILANIYA_REGISTRY??''))!==path.resolve(temp))throw new Error('Disposable GitHub CI runtime required');
const config=JSON.parse(fs.readFileSync('.runtime/environment.json','utf8'));
const fixture=JSON.parse(fs.readFileSync('.runtime/ci-fixture.json','utf8'));
const identity=JSON.parse(fs.readFileSync('.runtime/ci-role.json','utf8'));
const dsn=new URL(process.env.DB_DSN);
if(path.resolve(config.project_root)!==root||dsn.hostname!=='127.0.0.1'||Number(dsn.port)!==config.postgres_port||dsn.pathname!=='/'+config.database||process.env.CORTEZA_BASE_URL!=='http://127.0.0.1:18082')throw new Error('Disposable loopback configuration required');
const db=new Database(), marker=new Error('rollback synthetic scenario');
try {
 const info=(await db.pool.query("SELECT current_setting('data_directory') AS data, current_setting('unix_socket_directories') AS socket, current_setting('listen_addresses') AS listen, current_database() AS name, host(inet_server_addr()) AS host, inet_server_port() AS port")).rows[0];
 assert.equal(fs.realpathSync(info.data),fs.realpathSync(path.join(root,'.runtime/postgres')));
 assert.equal(fs.realpathSync(info.socket),fs.realpathSync(path.join(root,'.runtime/socket')));
 assert.equal(info.listen,'127.0.0.1');assert.equal(info.host,'127.0.0.1');assert.equal(info.name,config.database);assert.equal(Number(info.port),config.postgres_port);
 let checked=false, leadId;
 try {
  await db.transaction(async tx=>{
   assert.equal((await tx.get('networks',fixture.networkId)).code,'CI_NETWORK');
   const employee=(await tx.list('employees',{where:{user_id:identity.userId,status:'active'}}));
   assert.equal(employee.length,1);
   const client=await tx.create('clients',{full_name:'CI synthetic stage client',active:true});
   const channel=await tx.create('channels',{code:'CI_STAGE_TASK',name:'CI stage source',is_direct:false,is_unknown:false,active:true});
   const base={entity_kind:'lead',pipeline_code:'ci_task',pipeline_name:'CI task',active:true,is_terminal:false,occupies_slot:false,counts_as_attended:false};
   const from=await tx.create('lifecycle_states',{...base,code:'ci_task_from',name:'CI from',sort_order:'1',is_initial:true});
   const to=await tx.create('lifecycle_states',{...base,code:'ci_task_to',name:'CI to',sort_order:'2',is_initial:false});
   await tx.create('lifecycle_transitions',{entity_kind:'lead',from_state_id:from.recordID,to_state_id:to.recordID,active:true,allowed_role_ids_json:[],action_code:'ci_task',conditions_json:[],effect_codes_json:[{code:'create_task',title:'CI internal follow-up',dueInMinutes:30,assignment:'lead_responsible'}]});
   const lead=await tx.create('leads',{client_id:client.recordID,branch_id:fixture.branchA,stage_id:from.recordID,source_id:channel.recordID,origin:'admin',responsible_employee_id:employee[0].recordID});leadId=lead.recordID;
   const beforeEvents=await tx.list('integration_events',{where:{direction:'out'},limit:10000});
   // Preserve the production command engine and native permission resolver, but
   // bind its transaction to the enclosing rollback-only disposable fixture.
   const engine=new Engine({transaction:fn=>fn(tx)},await loadHandlers());
   const request={networkId:fixture.networkId,leadId:lead.recordID,stateId:to.recordID,expectedRevision:lead.revision};
   const start=Date.now(), first=await engine.execute('WF-03',fixture.adminId,request,'ci-stage-task-operation');
   assert.equal(first.status,200,JSON.stringify(first.body));
   const end=Date.now();
   const replay=await engine.execute('WF-03',fixture.adminId,request,'ci-stage-task-operation');
   assert.equal(replay.status,200);assert.equal(replay.replayed,true);
   const stale=await engine.execute('WF-03',fixture.adminId,request,'ci-stage-task-stale');
   assert.equal(stale.status,409);assert.equal(stale.body.error.code,'REVISION_CONFLICT');
   // Read underlying native Compose rows independently of the command response.
   async function raw(handle,id){const m=tx.module(handle);return (await tx.query(`SELECT "values" FROM ${identifier(m.table)} WHERE id=$1 AND rel_module=$2 AND rel_namespace=$3 AND deleted_at IS NULL`,[id,String(m.moduleID),String(tx.registry.namespaceID)])).rows[0]?.values;}
   const storedLead=await raw('leads',lead.recordID);assert.equal(storedLead.stage_id[0],to.recordID);
   const tasks=await tx.list('sales_tasks',{where:{lead_id:lead.recordID}});assert.equal(tasks.length,1);
   const task=await raw('sales_tasks',tasks[0].recordID);
   assert.equal(task.client_id[0],client.recordID);assert.equal(task.branch_id[0],fixture.branchA);assert.equal(task.assigned_to[0],identity.userId);assert.equal(task.title[0],'CI internal follow-up');
   const due=Date.parse(task.due_at[0]);assert.ok(due>=start+30*60000&&due<=end+30*60000,'task due time must match its configured delay');
   assert.equal((await tx.list('integration_events',{where:{direction:'out'},limit:10000})).length,beforeEvents.length);
   checked=true;throw marker;
  },{actorId:fixture.adminId,networkId:fixture.networkId});
 } catch(error){if(error!==marker)throw error;}
 assert.equal(checked,true);
 await db.transaction(async tx=>{assert.equal(await tx.get('leads',leadId,{optional:true}),null);},{actorId:fixture.adminId,networkId:fixture.networkId});
 console.log('Synthetic WF-03 transition, task, replay and stale revision verified; transaction rolled back');
} finally {await db.close();}
