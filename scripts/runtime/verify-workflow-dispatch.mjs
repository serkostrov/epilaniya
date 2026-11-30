/** Probe every native bridge without accepting a business operation. */
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {Database} from '../../modules/domain/store.mjs';
import {ROOT, settings} from '../../modules/domain/config.mjs';
const read=file=>JSON.parse(fs.readFileSync(new URL('../../'+file,import.meta.url)));
const token=read('.runtime/admin-token.json').access_token;
const fixture=read('.runtime/test-fixture.json');
const db=new Database(),checks=[];
// Nonempty for the native gateway, too short for Engine.execute. The engine
// rejects it before it opens a transaction or calls any business handler.
const key='bad';
try{
 assert.equal(settings().port,18083);
 const before=(await db.pool.query('SELECT count(*)::int AS count FROM epilaniya_command_receipts WHERE network_id=$1 AND operation_key=$2',[fixture.networkId,key])).rows[0].count;
 for(const code of Object.keys(db.registry.workflows).sort()){
  const response=await fetch('http://127.0.0.1:18083/v1/actions/'+code,{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({operationKey:key,request:{networkId:fixture.networkId}}),signal:AbortSignal.timeout(150000)});
  const body=await response.json();const reachedEngine=body.error?.message?.includes('OPERATION_KEY_REQUIRED')===true;
  checks.push({code,status:response.status,errorCode:body.error?.code,reachedEngine});
 }
 const after=(await db.pool.query('SELECT count(*)::int AS count FROM epilaniya_command_receipts WHERE network_id=$1 AND operation_key=$2',[fixture.networkId,key])).rows[0].count;
 assert.equal(after,before);assert.equal(checks.length,34);assert.ok(checks.some(x=>x.code==='WF-34'));
 const report={ok:checks.every(x=>x.status===422&&x.reachedEngine),checkedAt:new Date().toISOString(),actor:'local maintenance identity',scope:'Native dispatch and callback only; no business command accepted',newReceipts:after-before,checks};
 fs.mkdirSync(ROOT+'/docs/actions-audit',{recursive:true});fs.writeFileSync(ROOT+'/docs/actions-audit/native-dispatch.json',JSON.stringify(report,null,2)+'\n');
 console.log(JSON.stringify({ok:report.ok,workflows:checks.length,newReceipts:after-before,failures:checks.filter(x=>!x.reachedEngine)}));assert.equal(report.ok,true);
}finally{await db.close();}
