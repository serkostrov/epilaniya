import test from 'node:test';
import assert from 'node:assert/strict';
import {Engine} from '../../modules/domain/engine.mjs';
import {Database} from '../../modules/domain/store.mjs';
import {MONEY_REFRESH_PROFILE} from '../../modules/domain/imports/source-money-refresh-profile.mjs';
import {DomainError} from '../../modules/domain/errors.mjs';
import {randomUUID} from 'node:crypto';
import {guardPostingDate} from '../../modules/domain/finance/financial-posting-date.mjs';

// Real Engine/auth/receipt sequencing; native identities and handlers are synthetic.
function harness(transaction){
 const receipts=new Map(),events=[];let next=100,calls=0;
 const wrap=real=>({networkId:'1',registry:{namespaceID:'2',roles:{}},
  module:handle=>({moduleID:'3',table:'synthetic_'+handle}),
  get:async(handle,id)=>({module:handle,recordID:String(id),network_id:'1',timezone:'Europe/Moscow',revision:1}),
  list:async()=>[],lock:async key=>{events.push('lock:'+key);if(real)await real.lock(key);},
  create:async(handle,fields)=>{events.push('create:'+handle);return{recordID:String(++next),...fields};},update:async()=>{},audit:async()=>{},
  query:async(sql,args=[])=>{
   if(sql.startsWith('SELECT id,name FROM users'))return{rows:[{id:'10',name:'Synthetic actor'}]};
   if(sql.includes('JOIN role_members'))return{rows:[{id:'4',handle:'super-admin'}]};
   if(sql.startsWith('SELECT * FROM epilaniya_command_receipts'))return{rows:receipts.has(args[1])?[receipts.get(args[1])]:[]};
   if(sql.startsWith('INSERT INTO epilaniya_command_receipts')){events.push('receipt');receipts.set(args[1],{actor_id:String(args[2]),command:args[3],request_hash:args[4],operation_id:args[5]});return{rows:[]};}
   if(sql.startsWith('UPDATE epilaniya_command_receipts')){Object.assign(receipts.get(args[3]),{status:args[0],response:JSON.parse(args[1])});return{rows:[]};}
   if(sql.includes(' FROM roles r')||sql.startsWith('SELECT * FROM "synthetic_'))return{rows:[]};
   if(real&&/^(SELECT|INSERT INTO financial_race)/.test(sql))return real.query(sql,args);
   return{rows:[]};
  }
 });
 const options=[];
 const db={transaction:async(fn,opts)=>{options.push(opts);return transaction?transaction(real=>fn(wrap(real)),opts):fn(wrap());}};
 const handlers=Object.fromEntries(['WF-08','WF-09','WF-12','WF-17','WF-30','WF-38','WF-22','WF-23'].map(code=>[code,async()=>{calls++;return{count:calls};}]));
 const engine=new Engine(db,handlers,{resolveActions:async()=>Object.keys(handlers)});
 return{engine,handlers,events,options,receipts,calls:()=>calls};
}
const request={networkId:'1'};
test('all ordinary financial writer commands acquire network gate before receipt and effects',async()=>{
 for(const code of ['WF-08','WF-09','WF-12','WF-17','WF-30']){const h=harness();const response=await h.engine.execute(code,'10',request,'ordinary-key');assert.equal(response.status,200);const gate=h.events.indexOf('lock:visit-day-integrity:1');assert.ok(gate>=0&&gate<h.events.indexOf('create:business_operations')&&gate<h.events.indexOf('receipt'));assert.equal(h.options[0].isolation,undefined);assert.equal(h.options[0].serializeKey,undefined);}
});
test('trusted refresh discriminator uses session lock before MVCC; legacy/request flags cannot select it',async()=>{
 const h=harness();await h.engine.execute('WF-38','10',{...request,sourceProfile:MONEY_REFRESH_PROFILE},'refresh-key');assert.deepEqual(h.options[0],{actorId:'10',networkId:'1',isolation:'repeatable read',serializeKey:'visit-day-integrity:1'});
 for(const r of [request,{...request,sourceProfile:'other'},{...request,isolation:'repeatable read',serializeKey:'arbitrary'},{...request,refresh:true}]){const t=harness();await t.engine.execute('WF-38','10',r,'legacy-key');assert.equal(t.options[0].serializeKey,undefined);}
 for(const code of ['WF-22','WF-23']){const t=harness();await t.engine.execute(code,'10',request,'report-key');assert.deepEqual(t.options[0].serializeKey,code==='WF-23'?['visit-day-integrity:1','reporting:1']:'reporting:1');assert.equal(t.options[0].isolation,'repeatable read');}
});
test('unknown response retry returns committed receipt without repeating effects and rejects body reuse',async()=>{
 const h=harness(),r={...request,sourceProfile:MONEY_REFRESH_PROFILE,branchId:'2',accounts:[],categories:[]};const committed=await h.engine.execute('WF-38','10',r,'unknown-response-key');const retried=await h.engine.execute('WF-38','10',r,'unknown-response-key');assert.equal(retried.replayed,true);assert.deepEqual(retried.body,committed.body);assert.equal(h.calls(),1);await assert.rejects(()=>h.engine.execute('WF-38','10',{...r,batchId:'different'},'unknown-response-key'),{code:'IDEMPOTENCY_CONFLICT'});assert.equal(h.calls(),1);
});
test('ordinary payment before refresh snapshot commits under the shared gate; refresh then detects overlap',{skip:process.env.EPILANIYA_FINANCE_ISOLATED_PG!=='1',timeout:15000},async()=>{
 // Explicitly opted-in isolated DB only: no native/customer tables or provider calls.
 const target=new URL(process.env.DB_DSN);assert.equal(target.hostname,'127.0.0.1');assert.equal(target.port,'19162');
 const db=new Database({registry:{namespaceID:'2',modules:{}},dsn:process.env.DB_DSN});
 const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return{promise,resolve};};
 try{
  await db.pool.query('CREATE TABLE financial_race_facts(id text PRIMARY KEY)');
  for(const code of ['WF-08','WF-09','WF-12','WF-17','WF-30']){
   await db.pool.query('TRUNCATE financial_race_facts');const entered=deferred(),release=deferred(),h=harness((fn,opts)=>db.transaction(fn,opts));let refreshEntered=false;
   h.handlers[code]=async tx=>{await tx.query('INSERT INTO financial_race_facts(id) VALUES($1)',[randomUUID()]);entered.resolve();await release.promise;return{posted:true};};
   h.handlers['WF-38']=async tx=>{refreshEntered=true;const {rows}=await tx.query('SELECT count(*)::int AS count FROM financial_race_facts');assert.equal(rows[0].count,1);throw new DomainError('FINANCE_REFRESH_NATIVE_OVERLAP','Synthetic overlap',409);};
   const payment=h.engine.execute(code,'10',request,'payment-'+randomUUID());await entered.promise;
   const refresh=h.engine.execute('WF-38','10',{...request,sourceProfile:MONEY_REFRESH_PROFILE},'refresh-'+randomUUID());
   try{let waiting=false;for(let i=0;i<100;i++){const {rows}=await db.pool.query("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND application_name='epilaniya-domain' AND wait_event='advisory') AS waiting");if(rows[0].waiting){waiting=true;break;}await new Promise(r=>setTimeout(r,10));}assert.equal(waiting,true);assert.equal(refreshEntered,false);}finally{release.resolve();}
   assert.equal((await payment).status,200);const result=await refresh;assert.equal(result.status,409);assert.equal(result.body.error.code,'FINANCE_REFRESH_NATIVE_OVERLAP');assert.equal(refreshEntered,true);
  }
 }finally{await db.pool.query('DROP TABLE IF EXISTS financial_race_facts');await db.close();}
});

test('payroll closing and posting share the gate before the closing snapshot in both orders',{skip:process.env.EPILANIYA_FINANCE_ISOLATED_PG!=='1',timeout:15000},async()=>{
 const target=new URL(process.env.DB_DSN);assert.equal(target.hostname,'127.0.0.1');assert.equal(target.port,'19162');
 const db=new Database({registry:{namespaceID:'2',modules:{}},dsn:process.env.DB_DSN});
 const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return{promise,resolve};};
 const waiting=async()=>{for(let i=0;i<100;i++){const {rows}=await db.pool.query("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND application_name='epilaniya-domain' AND wait_event='advisory') AS waiting");if(rows[0].waiting)return;await new Promise(r=>setTimeout(r,10));}assert.fail('Expected a real PostgreSQL advisory wait');};
 try{
  await db.pool.query('CREATE TABLE financial_race_closing(id text PRIMARY KEY)');
  for(const closingFirst of [true,false]){
   await db.pool.query('TRUNCATE financial_race_closing');
   const entered=deferred(),release=deferred(),h=harness((fn,opts)=>db.transaction(fn,opts));let secondEntered=false;
   h.handlers['WF-23']=async tx=>{
    if(!closingFirst)secondEntered=true;
    const {rows}=await tx.query("SELECT id FROM financial_race_closing WHERE id='fact'");
    if(rows.length)throw new DomainError('PAYROLL_SOURCE_CHANGED','Recalculate after the committed fact',409);
    await tx.query("INSERT INTO financial_race_closing VALUES('closed')");
    if(closingFirst){entered.resolve();await release.promise;}
    return{closed:true};
   };
   h.handlers['WF-09']=async tx=>{
    if(closingFirst)secondEntered=true;
    await guardPostingDate({...tx,list:async handle=>{assert.equal(handle,'payroll_periods');const {rows}=await tx.query("SELECT id FROM financial_race_closing WHERE id='closed'");return rows.map(()=>({state:'closed',period_from:'2026-10-01',period_to:'2026-10-31'}));}},'2026-10-01T10:00:00Z','2');
    await tx.query("INSERT INTO financial_race_closing VALUES('fact')");
    if(!closingFirst){entered.resolve();await release.promise;}
    return{posted:true};
   };
   const first=h.engine.execute(closingFirst?'WF-23':'WF-09','10',request,'first-'+randomUUID());await entered.promise;
   const second=h.engine.execute(closingFirst?'WF-09':'WF-23','10',request,'second-'+randomUUID());
   try{await waiting();assert.equal(secondEntered,false);}finally{release.resolve();}
   assert.equal((await first).status,200);
   const result=await second;assert.equal(result.status,409);assert.equal(result.body.error.code,closingFirst?'PERIOD_CLOSED':'PAYROLL_SOURCE_CHANGED');
   const {rows}=await db.pool.query('SELECT id FROM financial_race_closing ORDER BY id');assert.deepEqual(rows.map(row=>row.id),[closingFirst?'closed':'fact']);
  }
 }finally{await db.pool.query('DROP TABLE IF EXISTS financial_race_closing');await db.close();}
});
