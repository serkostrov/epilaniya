import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import {randomBytes} from 'node:crypto';
import {guardAutomationOutbox} from '../../modules/domain/operations/automation-outbox-guard.mjs';
const dsn=process.env.AUTOMATION_SYNTHETIC_PG;
const table=`automation_synthetic_${randomBytes(8).toString('hex')}`;
const actor={id:'11',networkId:'10',superuser:true,branches:['20']};
const channel='11111111-1111-4111-8111-111111111111';
const event={id:'90',connection_id:'100',payload_json:{payload:{client_id:'300',message_id:'91',thread_id:'200',external_thread_id:`${channel}:synthetic`}},result_json:{queue:{automation_job_id:'80'}}};
class Tx{
 constructor(client){this.client=client;this.networkId='10';}
 async lock(key){await this.client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[key]);}
 async get(module,id,{optional=false,lock=false}={}){const r=await this.client.query(`SELECT data FROM ${table} WHERE module=$1 AND id=$2 ${lock?'FOR UPDATE':''}`,[module,id]);if(!r.rows.length&&!optional)throw Error(`missing ${module}/${id}`);return r.rows[0]?.data??null;}
 async list(module,{where={}}={}){const r=await this.client.query(`SELECT data FROM ${table} WHERE module=$1`,[module]);return r.rows.map(x=>x.data).filter(row=>Object.entries(where).every(([k,v])=>String(row[k])===String(v)));}
 async update(module,id,patch){const row={...await this.get(module,id),...patch};await this.client.query(`UPDATE ${table} SET data=$3 WHERE module=$1 AND id=$2`,[module,id,row]);return row;}
}
const rec=(module,id,data)=>({module,recordID:id,network_id:'10',...data});
async function setup(pool){
 await pool.query(`TRUNCATE TABLE ${table}`);
 const rule={id:'test',enabled:true,version:1,stageIds:['51'],predicate:{},effects:[]};
 const rows=[rec('leads','60',{client_id:'300',branch_id:'20',stage_id:'51',automation_entry_key:'entry',communication_thread_ids:['200']}),rec('visits','70',{lead_id:'60',client_id:'300',branch_id:'20',state_id:'71',starts_at:'2030-01-01T10:00:00.000Z'}),rec('lifecycle_states','71',{is_terminal:false}),rec('lifecycle_states','72',{is_terminal:true}),rec('lifecycle_transitions','73',{entity_kind:'lead_automation',active:true,automation_config_json:rule}),rec('scheduled_actions','80',{action_code:'lead_automation',state:'pending',payload_json:{clientId:'300',leadId:'60',branchId:'20',networkId:'10',ruleId:'test',ruleVersion:1,entryKey:'entry',visitId:'70',visitAnchor:'2030-01-01T10:00:00.000Z',send:{eventId:'90',messageId:'91',threadId:'200'}}}),rec('communication_threads','200',{client_id:'300',connection_id:'100',channel_code:'telegram',external_thread_id:`${channel}:synthetic`}),rec('integration_connections','100',{provider_id:'101',enabled:true,branch_ids:['20'],channel_codes_json:['telegram'],settings_json:{external_channel_id:channel}}),rec('providers','101',{active:true,adapter_key:'wazzup'})];
 for(const row of rows)await pool.query(`INSERT INTO ${table} VALUES($1,$2,$3)`,[row.module,row.recordID,row]);
}
async function transaction(pool,fn){const client=await pool.connect();try{await client.query('BEGIN');const result=await fn(new Tx(client));await client.query('COMMIT');return result;}catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}}
async function change(tx,kind){await tx.lock('client:10:300');await tx.lock('lead-pipeline:10');if(kind==='stage')await tx.update('leads','60',{stage_id:'52'});else if(kind==='move')await tx.update('visits','70',{starts_at:'2030-01-01T11:00:00.000Z'});else await tx.update('visits','70',{state_id:'72'});}

test('PostgreSQL serializes automation dispatch with stage and visit changes',{skip:!dsn},async()=>{
 const target=new URL(dsn);assert.ok(['127.0.0.1','localhost','::1','[::1]'].includes(target.hostname)&&target.pathname==='/synthetic','Only a disposable local synthetic database is allowed');
 const pool=new pg.Pool({connectionString:dsn,max:4});try{
  await pool.query(`CREATE TABLE ${table} (module text, id text, data jsonb, PRIMARY KEY(module,id))`);
  for(const kind of ['stage','move','cancel']){
   await setup(pool);await transaction(pool,tx=>change(tx,kind));let calls=0;
   const result=await transaction(pool,tx=>guardAutomationOutbox(tx,event,async()=>{calls++;return {receipt:'test'};},{actorId:'11',resolveActor:async()=>actor}));
   assert.equal(result.skip,true);assert.equal(calls,0);
   await setup(pool);let release,started;const begun=new Promise(r=>started=r),gate=new Promise(r=>release=r);
   const dispatch=transaction(pool,tx=>guardAutomationOutbox(tx,event,async()=>{started();await gate;calls++;return {receipt:'test'};},{actorId:'11',resolveActor:async()=>actor}));
   await begun;let changed=false;const mutation=transaction(pool,async tx=>{await change(tx,kind);changed=true;});
   await new Promise(r=>setTimeout(r,100));assert.equal(changed,false);release();assert.equal((await dispatch).receipt,'test');await mutation;assert.equal(changed,true);
  }
 }finally{await pool.query(`DROP TABLE IF EXISTS ${table}`);await pool.end();}
});

test('exact legacy outbox lookup is network scoped and returns at most two IDs',{skip:!dsn},async()=>{
 const target=new URL(dsn);assert.ok(['127.0.0.1','localhost','::1','[::1]'].includes(target.hostname)&&target.pathname==='/synthetic');
 const pool=new pg.Pool({connectionString:dsn}),lookupTable=`automation_lookup_${randomBytes(8).toString('hex')}`;
 try{
  await pool.query(`CREATE TABLE ${lookupTable} (id bigint,rel_module bigint,rel_namespace bigint,deleted_at timestamptz,values jsonb)`);
  const insert=async(id,network,payload,action='lead_automation')=>pool.query(`INSERT INTO ${lookupTable} VALUES($1,2,3,NULL,$2)`,[id,{network_id:[network],action_code:[action],payload_json:[payload]}]);
  await insert(1,'10',JSON.stringify({send:{eventId:'90'}}));await insert(2,'11',JSON.stringify({send:{eventId:'90'}}));await insert(3,'10','not-json');await insert(4,'10',JSON.stringify({send:{eventId:'91'}}));await insert(5,'10',JSON.stringify({send:{eventId:'90'}}),'other');
  const {Transaction}=await import('../../modules/domain/store.mjs');
  const tx={networkId:'10',registry:{namespaceID:'3'},module:()=>({moduleID:'2',table:lookupTable}),query:(sql,args)=>pool.query(sql,args)};
  const find=id=>Transaction.prototype.findAutomationSendJobs.call(tx,id);
  assert.deepEqual(await find('90'),['1']);assert.deepEqual(await find('999'),[]);
  await insert(6,'10',JSON.stringify({send:{eventId:'90'}}));await insert(7,'10',JSON.stringify({send:{eventId:'90'}}));assert.deepEqual(await find('90'),['1','6']);
 }finally{await pool.query(`DROP TABLE IF EXISTS ${lookupTable}`);await pool.end();}
});
