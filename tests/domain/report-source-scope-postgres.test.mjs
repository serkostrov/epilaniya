import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import {definitions} from '../../modules/domain/config.mjs';
import {encode} from '../../modules/domain/store.mjs';
import {loadClientReportBatch} from '../../modules/domain/reporting/report-source.mjs';

test('PostgreSQL client relation OR cannot bypass network, namespace, deletion or cursor',{skip:!process.env.EPILANIYA_SYNTHETIC_PG_URL,timeout:120000},async()=>{
 const url=new URL(process.env.EPILANIYA_SYNTHETIC_PG_URL);
 assert.ok(['127.0.0.1','localhost','[::1]'].includes(url.hostname)&&url.pathname==='/synthetic','requires disposable local synthetic database');
 const client=new pg.Client({connectionString:url.href});await client.connect();
 try{
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
  await client.query('CREATE TEMP TABLE synthetic_scope (id bigint,rel_module bigint,rel_namespace bigint,deleted_at timestamptz, "values" jsonb) ON COMMIT DROP');
  const names=Object.keys(definitions),moduleId=handle=>String(names.indexOf(handle)+1);
  const tx={networkId:'1',registry:{namespaceID:'1'},module(handle){return {moduleID:moduleId(handle),table:'synthetic_scope',definition:definitions[handle]};},query:(sql,args)=>client.query(sql,args)};
  const add=async(handle,id,network,namespace,deleted,values)=>client.query('INSERT INTO synthetic_scope(id,rel_module,rel_namespace,deleted_at,"values") VALUES($1,$2,$3,$4,$5)',[id,moduleId(handle),namespace,deleted,JSON.stringify(encode(handle,{network_id:network,...values}))]);
  // Only the second payment-allocation relation (via money movement) matches.
  await add('money_movements','1000','1','1',null,{client_id:'50'});
  const allocation={money_movement_id:'1000'};
  await add('payment_allocations','101','1','1',null,allocation);
  await add('payment_allocations','102','1','1','2026-11-01T00:00:00Z',allocation);
  await add('payment_allocations','103','2','1',null,allocation);
  await add('payment_allocations','104','1','2',null,allocation);
  const initial=await loadClientReportBatch(tx,['payment_allocations'],['50']);
  assert.deepEqual(initial.payment_allocations.map(row=>row.recordID),['101']);
  // At 501 valid records the cursor requires a second SQL page: the first
  // record must not recur through the second OR branch.
  const payload=JSON.stringify(encode('payment_allocations',{network_id:'1',...allocation}));
  await client.query('INSERT INTO synthetic_scope(id,rel_module,rel_namespace,"values") SELECT n,$1,1,$2::jsonb FROM generate_series(2000,2499) n',[moduleId('payment_allocations'),payload]);
  const paged=await loadClientReportBatch(tx,['payment_allocations'],['50']);
  assert.equal(paged.payment_allocations.length,501);assert.equal(paged.payment_allocations[0].recordID,'101');assert.equal(paged.payment_allocations.at(-1).recordID,'2499');
 }finally{await client.query('ROLLBACK');await client.end();}
});
