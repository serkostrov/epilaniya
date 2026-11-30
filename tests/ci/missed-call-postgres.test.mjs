import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import {Transaction} from '../../modules/domain/store.mjs';
import {integrationHandlers} from '../../modules/integrations/workflows.mjs';
import {configuredConnection, incoming} from '../integrations/fixtures.mjs';

const {Pool}=pg;
const dsn=process.env.EPILANIYA_MISSED_CALL_CI_DSN;
test('PostgreSQL reentrant contact lock and racing missed events', {skip: !dsn, timeout:15000}, async () => {
  const url=new URL(dsn);
  assert.equal(url.hostname,'127.0.0.1');
  assert.equal(url.pathname,'/ep013_ci');
  const pool=new Pool({connectionString:dsn,max:4});
  let releaseDistinct, distinctLocks=0;
  const distinctBarrier=new Promise(resolve=>{releaseDistinct=resolve;});
  class FixtureTx extends Transaction {
    constructor(client){super(client,{}, {actorId:'11',networkId:'10'});this.operationId='700';}
    async lock(key){
      await super.lock(key);
      if(key.startsWith('call:100:distinct-call-')){
        distinctLocks++;if(distinctLocks===2)releaseDistinct();
        await distinctBarrier;
      }
    }
    async get(module,id,{optional=false}={}){const q=await this.query('SELECT value FROM ep013_rows WHERE module=$1 AND id=$2',[module,String(id)]);if(!q.rows.length&&!optional)throw new Error(`missing ${module}/${id}`);return q.rows[0]?.value??null;}
    async list(module,{where={},limit=1000}={}){const q=await this.query('SELECT value FROM ep013_rows WHERE module=$1 ORDER BY id',[module]);return q.rows.map(r=>r.value).filter(r=>Object.entries(where).every(([k,v])=>String(r[k])===String(v))).slice(0,limit);}
    async create(module,data,{id}={}){id??=(await this.query("SELECT nextval('ep013_seq')::text AS id")).rows[0].id;const row={recordID:String(id),network_id:'10',module,...data};await this.query('INSERT INTO ep013_rows(module,id,value) VALUES ($1,$2,$3)',[module,String(id),row]);return row;}
    async update(module,id,patch){const row={...await this.get(module,id),...patch};await this.query('UPDATE ep013_rows SET value=$3 WHERE module=$1 AND id=$2',[module,String(id),row]);return row;}
    async audit(){}
  }
  const transact=async fn=>{const c=await pool.connect();try{await c.query('BEGIN');await c.query("SET LOCAL statement_timeout='5s'");const result=await fn(new FixtureTx(c));await c.query('COMMIT');return result;}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}};
  try {
    await pool.query('CREATE TABLE ep013_rows (module text NOT NULL,id text NOT NULL,value jsonb NOT NULL,PRIMARY KEY(module,id))');
    await pool.query('CREATE SEQUENCE ep013_seq START 1000');
    const {connection}=configuredConnection('sipout');
    const actor={id:'11',networkId:'10',employeeId:'400',branches:['20'],roles:['owner'],roleIds:[],superuser:true};
    const ctx={sipoutMissedCallLeadVerified:true};
    const payload={external_call_id:'same-call',direction:'in',phone_raw:'+79991112233',started_at:'2026-09-11T00:00:00Z',state:'missed'};
    await transact(async tx=>{
      await tx.create('providers',{adapter_key:'sipout',active:true},{id:'900'});
      await tx.create('integration_connections',{...connection,provider_id:'900',branch_ids:['20'],settings_json:{...connection.settings_json,business_defaults:{call_branch_id:'20',call_source_id:'500'}}},{id:'100'});
      await tx.create('branches',{active:true},{id:'20'});
      await tx.create('channels',{active:true},{id:'500'});
      await tx.create('lifecycle_states',{entity_kind:'lead',pipeline_code:'primary',code:'amo_primary_new',active:true,is_initial:true,is_terminal:false,sort_order:'13'},{id:'501'});
      await tx.create('lifecycle_states',{entity_kind:'lead',pipeline_code:'primary',code:'amo_primary_assigned',active:true,is_initial:false,is_terminal:false,sort_order:'14'},{id:'502'});
      for(const [id,eventId] of [['601','event-1'],['602','event-2']])await tx.create('integration_events',{connection_id:'100',direction:'in',event_kind:'call.updated',payload_json:incoming({kind:'call.updated',event_id:eventId,payload}),state:'pending',attempts:'0',result_json:{queue:{authenticated:true}}},{id});
      // Verify the actual Transaction.lock can acquire the same xact lock twice.
      await tx.lock('contact:10:phone:+79991112233');await tx.lock('contact:10:phone:+79991112233');
    });
    const results=await Promise.all(['601','602'].map(eventId=>transact(tx=>integrationHandlers['WF-20'](tx,actor,{eventId},ctx))));
    assert.equal(results[0].call.recordID,results[1].call.recordID);
    await transact(async tx=>{
      const calls=await tx.list('calls'),leads=await tx.list('leads'),clients=await tx.list('clients'),contacts=await tx.list('client_contacts');
      assert.equal(calls.length,1);assert.equal(leads.length,1);assert.equal(clients.length,1);assert.equal(contacts.length,1);
      assert.equal(calls[0].lead_id,leads[0].recordID);assert.equal(leads[0].client_id,clients[0].recordID);assert.equal(leads[0].stage_id,'501');
    });
    const sharedPhone='+79991114455';
    await transact(async tx=>{
      for(const [id,callId] of [['603','distinct-call-1'],['604','distinct-call-2']]) {
        const eventPayload={...payload,external_call_id:callId,phone_raw:sharedPhone};
        await tx.create('integration_events',{connection_id:'100',direction:'in',event_kind:'call.updated',payload_json:incoming({kind:'call.updated',event_id:`event-${id}`,payload:eventPayload}),state:'pending',attempts:'0',result_json:{queue:{authenticated:true}}},{id});
      }
    });
    const distinct=await Promise.all(['603','604'].map(eventId=>transact(tx=>integrationHandlers['WF-20'](tx,actor,{eventId},ctx))));
    assert.equal(distinctLocks,2);
    assert.notEqual(distinct[0].call.recordID,distinct[1].call.recordID);
    await transact(async tx=>{
      const calls=(await tx.list('calls')).filter(c=>c.phone_normalized===sharedPhone);
      const contacts=(await tx.list('client_contacts')).filter(c=>c.normalized_value===sharedPhone);
      assert.equal(calls.length,2);assert.equal(contacts.length,1);
      const clientId=contacts[0].client_id;
      assert.equal((await tx.list('clients')).filter(c=>c.recordID===clientId).length,1);
      const leads=(await tx.list('leads')).filter(l=>l.client_id===clientId);
      assert.equal(leads.length,1);assert.equal(leads[0].stage_id,'501');
      assert.ok(calls.every(c=>c.client_id===clientId));
      assert.deepEqual(calls.map(c=>c.lead_id??null).filter(Boolean),[leads[0].recordID]);
    });
  } finally {await pool.end();}
});
