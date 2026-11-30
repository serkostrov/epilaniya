import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import {definitions} from '../../modules/domain/config.mjs';
import {reportClientBatches} from '../../modules/domain/reporting/report-candidates.mjs';

// Opt-in only: run against a disposable PostgreSQL, never production.
test('PostgreSQL preserves candidate sets and scans the common UNION once', {skip:!process.env.EPILANIYA_SYNTHETIC_PG_URL}, async()=>{
 const url=new URL(process.env.EPILANIYA_SYNTHETIC_PG_URL);assert.ok(['127.0.0.1','localhost','::1'].includes(url.hostname)&&url.pathname==='/synthetic','requires a disposable local synthetic database');
 const client=new pg.Client({connectionString:url.toString()}),names=Object.keys(definitions),calls=[];await client.connect();
 try{
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');await client.query('CREATE TEMPORARY TABLE synthetic_payroll_records (id bigint, rel_module bigint, rel_namespace bigint, deleted_at timestamptz, "values" jsonb) ON COMMIT DROP');
  const tx={networkId:'1',registry:{namespaceID:'1'},module(handle){return{moduleID:String(names.indexOf(handle)+1),table:'synthetic_payroll_records'};},async query(sql,args){calls.push(sql);return client.query(sql,args);}};
  const add=async(handle,id,fields)=>{const values=Object.fromEntries(Object.entries({network_id:'1',...fields}).map(([key,value])=>[key,[typeof value==='object'?JSON.stringify(value):String(value)]]));await client.query('INSERT INTO synthetic_payroll_records (id,rel_module,rel_namespace,"values") VALUES ($1,$2,1,$3)',[id,names.indexOf(handle)+1,JSON.stringify(values)]);};
  for(const [id,employee,customer] of [['1','30','50'],['2','31','51']])await add('sales',id,{client_id:customer,seller_id:employee,sold_at:'2026-10-05T10:00:00Z'});
  await add('visits','3',{client_id:'52',employee_id:'30',starts_at:'2026-10-05T10:00:00Z'});
  await add('sales','4',{client_id:'53',seller_id:'30',sold_at:'2026-09-05T10:00:00Z'});await add('refunds','5',{client_id:'53',approved_at:'2026-10-05T10:00:00Z'});
  await add('client_products','6',{client_id:'54',configuration_snapshot_json:{externalPackageBalanceV1:{}}});await add('money_movements','7',{client_id:'54',occurred_at:'2026-10-05T10:00:00Z'});
  await add('client_products','10',{client_id:'55',configuration_snapshot_json:{certificate:{basis:{originalSellerId:'31'}}}});await add('client_product_units','11',{client_product_id:'10'});await add('certificate_allocations','12',{client_id:'55',unit_id:'11',allocated_at:'2026-10-05T10:00:00Z'});
  await add('sales','8',{client_id:'5',seller_id:'30',sold_at:'2026-09-05T10:00:00Z'});await add('money_movements','9',{client_id:'05',occurred_at:'2026-10-05T10:00:00Z'});
  for(const p of [{start:'2026-10-05T00:00:00Z',end:'2026-10-06T00:00:00Z'},{start:'2026-10-01T00:00:00Z',end:'2026-10-11T00:00:00Z'}]){
   calls.length=0;const collect=async employeeId=>{const ids=[];for await(const batch of reportClientBatches(tx,p,{employeeId}))ids.push(...batch);return ids;};
   const baseline=[await collect('30'),await collect('31')];assert.deepEqual(baseline,[['50','52','53','54'],['51','54','55']]);const before=calls.filter(sql=>/^INSERT INTO "epilaniya_report_clients_/i.test(sql)&&sql.includes('synthetic_payroll_records')).length;assert.equal(before,2);
   calls.length=0;const sharedCandidates={},optimized=[];for(const employeeId of ['30','31']){const ids=[];for await(const batch of reportClientBatches(tx,p,{employeeId,sharedCandidates}))ids.push(...batch);optimized.push(ids);}assert.deepEqual(optimized,baseline);
   assert.equal(calls.filter(sql=>/^INSERT INTO "epilaniya_report_base_/i.test(sql)).length,1);assert.equal(calls.filter(sql=>/^INSERT INTO "epilaniya_report_clients_/i.test(sql)).length,2);assert.ok(calls.filter(sql=>/^INSERT INTO "epilaniya_report_clients_/i.test(sql)).every(sql=>sql.includes('epilaniya_report_base_')));
  }

 }finally{await client.query('ROLLBACK');await client.end();}
});
