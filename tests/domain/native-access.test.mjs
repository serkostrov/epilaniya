import test from 'node:test';
import assert from 'node:assert/strict';
import {createNativeAccess, requireCurrentTokenRoles} from '../../modules/domain/access/native-access.mjs';

const actor = {id:'9',roleIds:['20','21'],roles:['manager']};
const bearer = claims => 'Bearer x.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.x';
const resource = id => `corteza::automation:workflow/${id}`;
const tx = {registry:{workflows:{'WF-01':{workflowID:'101'},'WF-02':{workflowID:'102'},'WF-03':{workflowID:'103'}}},query:async()=>({rows:[{id:'101'},{id:'102'}]})};
const json = (body,status=200) => new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json'}});
function setup({trace,token,credentials}={}) {
 const calls=[];
 const resolve=createNativeAccess({baseUrl:()=> 'http://native.test',credentials:credentials??(()=>({clientID:'8',clientSecret:'SERVER-ONLY'})),fetcher:async(url,options)=>{
  calls.push({url,options});
  if(url.endsWith('/token'))return token?token():json({access_token:'PRIVATE-MACHINE-TOKEN',expires_in:3600});
  return trace?trace(url,options):json({response:[{resource:resource('101'),operation:'execute',access:'allow'},{resource:resource('102'),operation:'execute',access:'deny'},{resource:resource('101'),operation:'read',access:'deny'}]});
 }});
 return {resolve,calls};
}

test('capabilities use native execute decisions, exclude disabled workflows, and expose no trace or credential',async()=>{
 const {resolve,calls}=setup();
 assert.deepEqual(await resolve(tx,actor),['WF-01']);
 assert.equal(calls.length,2);
 const query=new URL(calls[1].url).searchParams;
 assert.equal(query.get('userID'),'9');
 assert.deepEqual(query.getAll('resource[]'),[resource('101'),resource('102')]);
 assert.equal(query.has('roleID'),false);
 assert.equal(calls[1].options.headers.authorization,'Bearer PRIVATE-MACHINE-TOKEN');
});

test('changed native permissions are re-evaluated on every call; only machine tokens are cached',async()=>{
 let allow=true;
 const {resolve,calls}=setup({trace:()=>json({response:['101','102'].map(id=>({resource:resource(id),operation:'execute',access:allow?'allow':'deny'}))})});
 assert.deepEqual(await resolve(tx,actor),['WF-01','WF-02']);
 allow=false;assert.deepEqual(await resolve(tx,actor),[]);
 assert.equal(calls.filter(call=>call.url.endsWith('/token')).length,1);
 assert.equal(calls.filter(call=>call.url.includes('/trace')).length,2);
});

test('missing configuration, OAuth failure, denied trace, incomplete and duplicate native answers fail closed',async()=>{
 for(const options of [
  {credentials:()=>{throw new Error('SERVER-ONLY');}},
  {token:()=>json({error:'invalid_client'},401)},
  {trace:()=>json({error:{message:'SERVER-ONLY'}},200)},
  {trace:()=>json({response:[]})},
  {trace:()=>json({response:[{resource:resource('101'),operation:'execute',access:'allow'}]})},
  {trace:()=>json({response:['101','101','102'].map(id=>({resource:resource(id),operation:'execute',access:'allow'}))})},
  {trace:()=>{throw new Error('SERVER-ONLY');}},
 ]){
  const {resolve}=setup(options);
  await assert.rejects(()=>resolve(tx,actor),error=>error.status===503&&error.code==='PERMISSIONS_UNAVAILABLE'&&!error.message.includes('SERVER-ONLY'));
 }
});

test('concurrent requests share token refresh and expired native machine token is retried once',async()=>{
 let fail=true;
 const {resolve,calls}=setup({trace:()=>{if(fail){fail=false;return json({},401);}return json({response:['101','102'].map(id=>({resource:resource(id),operation:'execute',access:'allow'}))});}});
 await resolve(tx,actor);
 assert.equal(calls.filter(call=>call.url.endsWith('/token')).length,2);
 const fresh=setup();await Promise.all([fresh.resolve(tx,actor),fresh.resolve(tx,actor)]);
 assert.equal(fresh.calls.filter(call=>call.url.endsWith('/token')).length,1);
});

test('validated session must use current role membership before capabilities or dispatch',async()=>{
 assert.doesNotThrow(()=>requireCurrentTokenRoles(bearer({sub:'9',roles:['21','20']}),actor));
 for(const roles of [['20'],['20','21','99'],[]])assert.throws(()=>requireCurrentTokenRoles(bearer({sub:'9',roles}),actor),{code:'SESSION_ROLES_CHANGED',status:401});
 for(const token of ['Bearer invalid',bearer({sub:'8',roles:['20','21']}),bearer({sub:'9',roles:[20,21]})])assert.throws(()=>requireCurrentTokenRoles(token,actor),{code:'UNAUTHENTICATED',status:401});
 const {resolve,calls}=setup();
 await assert.rejects(()=>resolve(tx,actor,{bearer:bearer({sub:'9',roles:['20']})}),{code:'SESSION_ROLES_CHANGED'});
 assert.equal(calls.length,0);
});
