import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {Database} from '../../modules/domain/store.mjs';

const live=process.env.EPILANIYA_LIVE_TESTS==='1';
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return{promise,resolve};};

test('report pages retain one MVCC snapshot across concurrent committed transactions',{skip:!live},async()=>{
 const db=new Database();
 try{
  await db.transaction(async tx=>{
   const before=(await tx.query('SELECT pg_current_snapshot()::text AS snapshot')).rows[0].snapshot;
   // Allocating and committing an xid changes the global snapshot without
   // creating any application rows or touching shared TEST fixtures.
   await db.transaction(other=>other.query('SELECT pg_current_xact_id()'));
   const after=(await tx.query('SELECT pg_current_snapshot()::text AS snapshot')).rows[0].snapshot;
   assert.equal(after,before);
   const fresh=await db.transaction(async other=>(await other.query('SELECT pg_current_snapshot()::text AS snapshot')).rows[0].snapshot);
   assert.notEqual(fresh,before);
  },{isolation:'repeatable read'});
 }finally{await db.close();}
});

test('report mutex waits before the next snapshot and releases after rollback',{skip:!live,timeout:10000},async()=>{
 const db=new Database(),key=`report-transaction-test:${randomUUID()}`,ready=deferred(),release=deferred();
 let firstSnapshot,secondEntered=false,firstFinished=false;
 const failed=db.transaction(async tx=>{
  firstSnapshot=(await tx.query('SELECT pg_current_snapshot()::text AS snapshot')).rows[0].snapshot;
  ready.resolve();await release.promise;firstFinished=true;
  throw new Error('EXPECTED_REPORT_ROLLBACK');
 },{isolation:'repeatable read',serializeKey:key});
 const checked=assert.rejects(failed,/EXPECTED_REPORT_ROLLBACK/);
 try{
  await ready.promise;
  const waiting=db.transaction(async tx=>{
   secondEntered=true;
   assert.equal(firstFinished,true);
   const snapshot=(await tx.query('SELECT pg_current_snapshot()::text AS snapshot')).rows[0].snapshot;
   assert.notEqual(snapshot,firstSnapshot);
   return 'acquired';
  },{isolation:'repeatable read',serializeKey:key});
  // Prove the second command is actually waiting on the advisory mutex.
  let observed=false;
  for(let i=0;i<100;i++){
   const result=await db.pool.query("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE application_name='epilaniya-domain' AND wait_event='advisory') AS waiting");
   if(result.rows[0].waiting){observed=true;break;}
   await new Promise(resolve=>setTimeout(resolve,10));
  }
  assert.equal(observed,true);
  assert.equal(secondEntered,false);
  await db.transaction(tx=>tx.query('SELECT pg_current_xact_id()'));
  release.resolve();
  await checked;
  assert.equal(await waiting,'acquired');
 }finally{release.resolve();await checked;await db.close();}
});

test('transaction exposes its selected isolation to snapshot-scoped readers',async()=>{
 const db=new Database({dsn:'postgres://synthetic/synthetic',registry:{}}),queries=[];
 const pool=db.pool;db.pool={async connect(){return{async query(sql){queries.push(sql);return {rows:[]};},release(){}};}};
 try{
  assert.equal(await db.transaction(tx=>tx.isolation,{isolation:'repeatable read'}),'repeatable read');
  assert.equal(await db.transaction(tx=>tx.isolation),'read committed');
  assert.deepEqual(queries,['BEGIN ISOLATION LEVEL REPEATABLE READ','COMMIT','BEGIN ISOLATION LEVEL READ COMMITTED','COMMIT']);
 }finally{await pool.end();}
});
