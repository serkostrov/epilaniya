import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {Database} from '../../modules/domain/store.mjs';
import {Engine} from '../../modules/domain/engine.mjs';
import {ROOT} from '../../modules/domain/config.mjs';
import {emptyAccess} from '../../modules/domain/access/access-policy.mjs';
import {enqueueAccessChange,processAccessChanges} from '../../modules/domain/access/access-management.mjs';
import {nativeAccessWriter} from '../../modules/domain/access/native-client.mjs';
const live=process.env.EPILANIYA_LIVE_TESTS==='1';
test('partial native role change resumes after a new processor without duplicate role or receipt',{skip:!live,timeout:30000},async()=>{
 const db=new Database(),f=JSON.parse(fs.readFileSync(path.join(ROOT,'.runtime/test-fixture.json'),'utf8'));
 let roleId,jobId;
 const engine=new Engine(db,{'WF-29':(tx,a,r,ctx)=>enqueueAccessChange(tx,a,r,{...ctx,afterCommit:[]})});
 try{
  const key=randomUUID(),request={mode:'access_role_save',networkId:f.networkId,name:'TEST recovery '+key,description:'',permissions:{...emptyAccess(),actions:{'WF-01':'allow'}}};
  const accepted=await engine.execute('WF-29',f.adminId,request,key);assert.equal(accepted.status,200);jobId=accepted.body.result.changeId;
  await processAccessChanges(db,{changeId:jobId,native:async(route,args)=>{if(route.startsWith('/automation/permissions/'))throw new Error('Injected native outage');return nativeAccessWriter(route,args);}});
  const pending=(await db.pool.query('SELECT * FROM epilaniya_access_changes WHERE id=$1',[jobId])).rows[0];assert.equal(pending.state,'applying');assert.equal(pending.attempts,1);
  const handle='epilaniya-role-'+db.registry.namespaceID+'-'+jobId;
  let rows=(await db.pool.query('SELECT id::text,archived_at FROM roles WHERE handle=$1',[handle])).rows;assert.equal(rows.length,1);roleId=rows[0].id;assert.ok(rows[0].archived_at,'incomplete role remains inactive');
  const replay=await engine.execute('WF-29',f.adminId,request,key);assert.equal(replay.replayed,true);assert.equal(replay.body.result.changeId,jobId);
  await db.pool.query('UPDATE epilaniya_access_changes SET next_attempt_at=now() WHERE id=$1',[jobId]);
  const resumed=new Database();try{await processAccessChanges(resumed,{changeId:jobId});}finally{await resumed.close();}
  const done=(await db.pool.query('SELECT state,result FROM epilaniya_access_changes WHERE id=$1',[jobId])).rows[0];assert.equal(done.state,'applied');assert.equal(done.result.roleId,roleId);
  rows=(await db.pool.query('SELECT id::text,archived_at FROM roles WHERE handle=$1',[handle])).rows;assert.equal(rows.length,1);assert.equal(rows[0].archived_at,null);
  const finalReplay=await engine.execute('WF-29',f.adminId,request,key);assert.equal(finalReplay.body.result.state,'applied');assert.equal(finalReplay.body.result.result.roleId,roleId);
  assert.equal((await db.pool.query('SELECT count(*)::int AS n FROM epilaniya_command_receipts WHERE operation_key=$1',[key])).rows[0].n,1);
 }finally{if(roleId)await nativeAccessWriter('/system/roles/'+roleId+'/archive',{method:'POST'});await db.close();}
});

test('scope recovery is durable across rollback and waits while employee transaction is active',{skip:!live,timeout:30000},async()=>{
 const {enqueueScopeSync}=await import('../../modules/domain/access/access-management.mjs');
 const db=new Database(),f=JSON.parse(fs.readFileSync(path.join(ROOT,'.runtime/test-fixture.json'),'utf8'));let jobId;const restored=[];
 const rollback=new Error('intentional employee transaction rollback');
 try{
  await assert.rejects(db.transaction(async tx=>{
   jobId=await tx.id();tx.operationId=jobId;
   await enqueueScopeSync(tx,[f.adminId],{engine:{db},afterCommit:[]});
   await processAccessChanges(db,{changeId:jobId,syncScopes:async uid=>restored.push(uid)});
   assert.deepEqual(restored,[],'scope must not be granted while old/new employee rows are uncommitted');
   throw rollback;
  },{actorId:f.adminId,networkId:f.networkId}),error=>error===rollback);
  assert.equal((await db.pool.query('SELECT state FROM epilaniya_access_changes WHERE id=$1',[jobId])).rows[0].state,'applying');
  await processAccessChanges(db,{changeId:jobId,syncScopes:async uid=>restored.push(uid)});
  assert.deepEqual(restored,[f.adminId]);
  assert.equal((await db.pool.query('SELECT state FROM epilaniya_access_changes WHERE id=$1',[jobId])).rows[0].state,'applied');
 }finally{await db.close();}
});
