import test from 'node:test';
import assert from 'node:assert/strict';
import {Engine} from '../../modules/domain/engine.mjs';
function engine(){
 const events=[];const tx={networkId:'1',registry:{namespaceID:'2',roles:{}},module:h=>({moduleID:'3',table:'synthetic_'+h}),get:async(h,id)=>({module:h,recordID:String(id),network_id:'1',timezone:'Europe/Moscow'}),lock:async key=>events.push(key),query:async sql=>{
  if(sql.startsWith('SELECT id,name FROM users'))return{rows:[{id:'10',name:'Test'}]};
  if(sql.includes('JOIN role_members'))return{rows:[{id:'4',handle:'super-admin'},{id:'5',handle:'epilaniya-gift-wheel-test'}]};
  if(sql.includes(' FROM roles r')||sql.startsWith('SELECT * FROM "synthetic_'))return{rows:[]};
  throw Error('unexpected database write or receipt access');
 }};
 const handlers={'WF-02':async()=>assert.fail('staff mode called'),'WF-04':async()=>assert.fail('other workflow called')};return{events,engine:new Engine({transaction:fn=>fn(tx)},handlers,{resolveActions:async()=>['WF-02','WF-04']})};
}
test('gift machine cannot run staff lead mode or another workflow even with grants',async()=>{
 for(const [code,request] of [['WF-02',{networkId:'1',clientId:'11',sourceId:'12'}],['WF-04',{networkId:'1',mode:'public_booking'}]]){
  const f=engine();await assert.rejects(f.engine.execute(code,'10',request,'operation-key'),{code:'PUBLIC_MODE_REQUIRED'});assert.deepEqual(f.events,[]);
 }
});
