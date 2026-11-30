import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const code=fs.readFileSync(new URL('../../../public/embed/v1/loader.js',import.meta.url),'utf8');
const api='http://127.0.0.1:18183',frameOrigin='http://127.0.0.1:18086',parentOrigin='http://127.0.0.1:18087',widgetId='test-widget';
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return{promise,resolve};};
const settle=()=>new Promise(resolve=>setImmediate(resolve));
function setup(){
 const posted=[],calls=[],frames=[],events={};
 const launch={focus(){}},close={},loading={};
 const dialog={open:false,showModal(){this.open=true;},close(){this.open=false;},addEventListener(){},insertBefore(frame){frames.push(frame);}};
 const elements={'.launch':launch,'.close':close,'.loading':loading,dialog};
 const document={
  currentScript:{src:`${frameOrigin}/book/embed/v1/loader.js`,dataset:{widget:widgetId,api}},
  querySelector(){return null;},body:{append(){}},
  createElement(tag){
   if(tag==='div')return{dataset:{},attachShadow(){return{set innerHTML(value){},querySelector(selector){return elements[selector];}};}};
   assert.equal(tag,'iframe');return{contentWindow:{postMessage(value,origin){posted.push({value,origin});}},setAttribute(){},focus(){}};
  },
 };
 vm.runInNewContext(code,{
  document,location:{origin:parentOrigin,search:''},URL,URLSearchParams,AbortController,
  window:{addEventListener(name,callback){events[name]=callback;}},
  fetch(url,options){const pending=deferred();calls.push({url,options,...pending});return pending.promise;},
 });
 const answer=(index,session='fresh',config={id:widgetId,frameOrigin})=>calls[index].resolve({ok:true,json:async()=>({session,config})});
 const message=(patch={},event={})=>events.message({source:frames[0]?.contentWindow,origin:frameOrigin,data:{type:'epilaniya:ready',refreshSession:true,widgetId,api,parentOrigin,...patch},...event});
 return{launch,close,dialog,frames,posted,calls,answer,message};
}

test('iframe session refresh keeps the mounted frame and deduplicates parallel ready messages',async()=>{
 const app=setup(),opening=app.launch.onclick();app.answer(0,'initial');await opening;
 assert.equal(app.frames.length,1);const frame=app.frames[0];
 app.message();app.message();
 assert.equal(app.calls.length,2);assert.equal(app.calls[1].url,`${api}/public/booking/${widgetId}/bootstrap`);
 app.answer(1,'refreshed');await settle();
 assert.equal(app.frames.length,1);assert.equal(app.frames[0],frame);
 assert.equal(app.posted.length,1);assert.equal(app.posted[0].value.session,'refreshed');
 assert.equal(app.posted[0].value.widgetId,widgetId);assert.equal(app.posted[0].value.api,api);assert.equal(app.posted[0].origin,frameOrigin);
});

test('another source, frame origin or widget context cannot request a token refresh',async()=>{
 const app=setup(),opening=app.launch.onclick();app.answer(0);await opening;
 app.message({}, {source:{}});app.message({}, {origin:'https://foreign.example'});
 app.message({widgetId:'other-widget'});app.message({api:'http://127.0.0.1:18083'});app.message({parentOrigin:'https://foreign.example'});
 assert.equal(app.calls.length,1);assert.equal(app.posted.length,0);
});

test('late bootstrap after close/reopen cannot replace the current token or frame',async()=>{
 const app=setup(),opening=app.launch.onclick();app.answer(0);await opening;
 app.message();app.close.onclick();
 assert.equal(app.calls[1].options.signal.aborted,true);
 app.message();assert.equal(app.calls.length,2);
 const reopening=app.launch.onclick();app.answer(2,'new-current');await reopening;
 app.answer(1,'late-old');await settle();
 assert.equal(app.frames.length,1);assert.equal(app.posted.length,1);
 assert.equal(app.posted[0].value.session,'new-current');
});

test('bootstrap for a different published widget cannot be adopted',async()=>{
 const app=setup(),opening=app.launch.onclick();app.answer(0);await opening;
 app.message();app.answer(1,'wrong-context',{id:'other-widget',frameOrigin});await settle();
 assert.equal(app.posted.length,0);assert.equal(app.frames.length,1);
});
