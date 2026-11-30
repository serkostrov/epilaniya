import fs from 'node:fs';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {Database} from '../../modules/domain/store.mjs';

assert.equal(process.env.EPILANIYA_LIVE_TESTS,'1','Explicit isolated live test flag required');
const fixture=JSON.parse(fs.readFileSync('.runtime/test-fixture.json','utf8'));
const token=JSON.parse(fs.readFileSync('.runtime/admin-token.json','utf8')).access_token;
const operator=JSON.parse(fs.readFileSync('.runtime/frontend-operator-token.json','utf8')).access_token;
const db=new Database(),run=randomUUID();
const url='http://127.0.0.1:18083';
async function api(path,{method='GET',body,bearer=token}={}){
 const response=await fetch(url+path,{method,headers:{authorization:`Bearer ${bearer}`,'content-type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});
 return {status:response.status,body:await response.json()};
}
const read=()=>api('/v1/lead-pipeline?networkId='+fixture.networkId);
const save=(snapshot,key)=>api('/v1/actions/WF-24',{method:'POST',body:{operationKey:key,request:{networkId:fixture.networkId,mode:'lead_pipeline',expectedVersion:snapshot.version,stages:snapshot.stages,transitions:snapshot.transitions}}});
let before,changed=false;
try{
 await db.transaction(async tx=>{const network=await tx.get('networks',fixture.networkId);assert.match(network.name,/^TEST/);},{networkId:fixture.networkId});
 const loaded=await read();assert.equal(loaded.status,200,JSON.stringify(loaded.body));before=loaded.body;
 fs.writeFileSync('.runtime/lead-pipeline-before.json',JSON.stringify(before,null,2),{mode:0o600});
 const denied=await api('/v1/lead-pipeline?networkId='+fixture.networkId,{bearer:operator});assert.equal(denied.status,403);
 const initial=before.stages.find(stage=>stage.isInitial),next=before.stages.find(stage=>stage.active&&!stage.isTerminal&&!stage.isInitial);assert.ok(initial&&next);
 const change={...before,stages:[...before.stages].reverse().map(stage=>({...stage,name:stage.recordID===next.recordID?stage.name+' · TEST':stage.name,isInitial:stage.recordID===next.recordID}))};
 changed=true;const saved=await save(change,'pipeline-save:'+run);assert.equal(saved.status,200,JSON.stringify(saved.body));assert.equal(saved.body.ok,true);
 const current=(await read()).body;assert.equal(current.stages[0].recordID,change.stages[0].recordID);assert.equal(current.stages.find(s=>s.isInitial).recordID,next.recordID);
 const replay=await save(change,'pipeline-save:'+run);assert.equal(replay.status,200);assert.equal(replay.body.operationId,saved.body.operationId);
 const stale=await save(change,'pipeline-stale:'+run);assert.equal(stale.status,409);assert.equal(stale.body.error.code,'PIPELINE_VERSION_CONFLICT');
 const invalid=await save({...current,stages:current.stages.map(s=>s.recordID===initial.recordID?{...s,isInitial:true}:s)},'pipeline-invalid:'+run);assert.equal(invalid.status,422);assert.equal(invalid.body.error.code,'INITIAL_STATE_REQUIRED');
 const intake=await api('/v1/actions/WF-02',{method:'POST',body:{operationKey:'pipeline-lead:'+run,request:{networkId:fixture.networkId,branchId:fixture.branchA,sourceId:fixture.channelId,fullName:'TEST — проверка начального этапа '+run}}});assert.equal(intake.status,200,JSON.stringify(intake.body));assert.equal(intake.body.result.lead.stage_id,next.recordID);
 const raw=await api(`/v1/records/lifecycle_states/${next.recordID}?networkId=${fixture.networkId}`,{method:'PATCH',body:{expectedRevision:1,values:{name:'MUST NOT APPLY'}}});assert.equal(raw.status,403);assert.equal(raw.body.error.code,'COMMAND_REQUIRED');
 console.log(JSON.stringify({ok:true,checks:['native save','order and initial readback','exact replay','stale version','two initial stages','new lead initial stage','raw write blocked','operator settings hidden'],leadId:intake.body.result.lead.recordID}));
}finally{
 if(changed){const current=(await read()).body;const restored=await save({...before,version:current.version},'pipeline-restore:'+run);assert.equal(restored.status,200,JSON.stringify(restored.body));const verified=(await read()).body;assert.deepEqual(verified.stages.map(({sortOrder,...s})=>s),before.stages.map(({sortOrder,...s})=>s));assert.deepEqual(verified.transitions,before.transitions);console.log('Original stage names, order, initial and transitions restored.');}
 await db.close();
}
