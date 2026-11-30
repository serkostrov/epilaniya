import test from 'node:test';
import assert from 'node:assert/strict';
import {handleTildaForm, mapTildaLead, parseTildaForm} from '../../modules/tilda/webhook.mjs';

const config={enabled:true,token:'A'.repeat(48),networkId:'10',machineActorId:'20',forms:{form48844953:{sourceId:'30',branchId:'40',fields:{name:'Name',phone:'Phone',email:'Email',comment:'Comments'}}}};
const payload='tranid=467251%3A8442970&formid=form48844953&Name=%D0%90%D0%BD%D0%BD%D0%B0&Phone=%2B79990000000&utm_source=yandex';
function request(body=payload,token=config.token) {
  return {url:`/api/tilda/forms/${token}`,method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},async *[Symbol.asyncIterator](){yield Buffer.from(body);}};
}
function response(){return{status:null,body:null,writeHead(status){this.status=status;},end(body){this.body=body;}};}
function database(rows=[]){return{transaction:async callback=>callback({list:async()=>rows})};}

test('Tilda input is form-urlencoded and rejects duplicate keys',()=>{
  assert.equal(parseTildaForm(Buffer.from(payload),'application/x-www-form-urlencoded').tranid,'467251:8442970');
  assert.throws(()=>parseTildaForm(Buffer.from(`${payload}&Phone=8`),'application/x-www-form-urlencoded'),{code:'INVALID_TILDA_FORM'});
  assert.throws(()=>parseTildaForm(Buffer.from(payload),'application/json'),{code:'CONTENT_TYPE'});
});

test('source and branch come from trusted configuration, not form fields',()=>{
  const fields=parseTildaForm(Buffer.from(`${payload}&branchId=999&sourceId=999`),'application/x-www-form-urlencoded');
  const lead=mapTildaLead(fields,config);
  assert.equal(lead.branchId,'40');assert.equal(lead.sourceId,'30');
  assert.equal(lead.contacts[0].value,'+79990000000');
  assert.equal(lead.externalEventId,'form48844953:467251:8442970');
  assert.equal(lead.utmSource,'yandex');
});

test('new client uses WF-01 then WF-02 with stable keys',async()=>{
  const calls=[];
  const dispatch=async (_db,_config,code,input,key)=>{calls.push({code,input,key});return{status:200,body:{ok:true,result:code==='WF-01'?{client:{recordID:'50'}}:{lead:{recordID:'60'}}}};};
  for(let i=0;i<2;i++){
    const res=response();
    assert.equal(await handleTildaForm(request(),res,{db:database(),config,dispatch}),true);
    assert.equal(res.status,200);assert.equal(res.body,'ok');
  }
  assert.deepEqual(calls.map(x=>x.code),['WF-01','WF-02','WF-01','WF-02']);
  assert.equal(calls[0].key,calls[2].key);assert.equal(calls[1].key,calls[3].key);
  assert.deepEqual(calls[1].input,calls[3].input);
  assert.equal(calls[1].input.clientId,'50');
});

test('existing client is reused and ambiguous contacts are rejected',async()=>{
  const calls=[];
  const dispatch=async (_db,_config,code,input)=>{calls.push({code,input});return{status:200,body:{ok:true,result:{lead:{recordID:'60'}}}};};
  const res=response();
  await handleTildaForm(request(),res,{db:database([{client_id:'51'}]),config,dispatch});
  assert.deepEqual(calls.map(x=>x.code),['WF-02']);assert.equal(calls[0].input.clientId,'51');
  await assert.rejects(handleTildaForm(request(),response(),{db:database([{client_id:'51'},{client_id:'52'}]),config,dispatch}),{code:'CONTACT_REVIEW_REQUIRED'});
});

test('secret URL required and disabled route does not intercept other API calls',async()=>{
  assert.equal(await handleTildaForm({url:'/health'},response(),{db:database(),config}),false);
  await assert.rejects(handleTildaForm(request(payload,'B'.repeat(48)),response(),{db:database(),config}),{code:'NOT_FOUND'});
});

test('Tilda connection probe receives 200 without creating records',async()=>{
  const res=response();
  const db={transaction:async()=>{throw Error('unexpected database write');}};
  assert.equal(await handleTildaForm(request('test=test'),res,{db,config}),true);
  assert.equal(res.status,200);
  assert.equal(res.body,'ok');
  await assert.rejects(handleTildaForm(request('test=test&Name=unexpected'),response(),{db,config}),{code:'INVALID_TILDA_FORM'});
});
