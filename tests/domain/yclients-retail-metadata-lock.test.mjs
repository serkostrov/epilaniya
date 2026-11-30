import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import pg from 'pg';
import {settings} from '../../modules/domain/config.mjs';

test('WF-36 SHARE ROW EXCLUSIVE table lock serializes two writers before UPDATE',
 {skip:process.env.EPILANIYA_LOCK_TESTS!=='1'},async()=>{
  const dsn=settings().database;
  assert.ok(dsn,'Local test database is required');
  const name=`wf36_lock_test_${randomBytes(5).toString('hex')}`;
  const clients=[new pg.Client({connectionString:dsn}),new pg.Client({connectionString:dsn})];
  const admin=new pg.Client({connectionString:dsn});
  await Promise.all([...clients,admin].map(client=>client.connect()));
  try{
   await admin.query(`CREATE TABLE "${name}" (n integer NOT NULL)`);
   await admin.query(`INSERT INTO "${name}" (n) VALUES (0)`);
   await Promise.all(clients.map(client=>client.query('BEGIN')));
   await Promise.all(clients.map(client=>client.query("SET LOCAL lock_timeout = '4s'")));
   await clients[0].query(`LOCK TABLE "${name}" IN SHARE ROW EXCLUSIVE MODE`);
   const second=clients[1].query(`LOCK TABLE "${name}" IN SHARE ROW EXCLUSIVE MODE`);
   const early=await Promise.race([second.then(()=>true),
    new Promise(resolve=>setTimeout(()=>resolve(false),75))]);
   assert.equal(early,false,'A second writer must wait before reading mappings');
   await clients[0].query(`UPDATE "${name}" SET n=n+1`);
   await clients[0].query('COMMIT');
   await second;
   await clients[1].query(`UPDATE "${name}" SET n=n+1`);
   await clients[1].query('COMMIT');
   const readback=await admin.query(`SELECT n FROM "${name}"`);
   assert.equal(readback.rows[0].n,2);
  }finally{
   for(const client of clients)await client.query('ROLLBACK').catch(()=>{});
   await admin.query(`DROP TABLE IF EXISTS "${name}"`).catch(()=>{});
   await Promise.all([...clients,admin].map(client=>client.end().catch(()=>{})));
  }
 });
