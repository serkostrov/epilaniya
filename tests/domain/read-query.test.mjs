import {testAccess} from './access-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {definitions} from '../../modules/domain/config.mjs';
import {Database,Transaction,decode,encode} from '../../modules/domain/store.mjs';
import {actorContext,userContext,authorizeCommand,authorizeEdit,filterRecords,permissionsFor,fieldsFor} from '../../modules/domain/access/auth.mjs';
import {buildReadQuery,parseReadQuery,readRecord,readRecords} from '../../modules/domain/read-query.mjs';
import {projectLegacyVisit} from '../../modules/domain/visits/legacy-correction.mjs';

const actor=(roles=['administrator'],extra={})=>({id:'7',networkId:'1',employeeId:'99',branches:['10'],roles,access:testAccess(roles),roleIds:[],superuser:false,...extra});
const params=value=>new URLSearchParams(value);
const registry={namespaceID:'1',modules:Object.fromEntries(Object.keys(definitions).map((handle,index)=>[handle,{moduleID:String(index+1000),table:'epilaniya_read_test'}]))};
const moduleId=handle=>registry.modules[handle].moduleID;
const errorCode=code=>error=>error.code===code;

test('read query rejects ambiguous, unsafe, hidden and invalid parameters',()=>{
 assert.deepEqual(parseReadQuery('clients').limit,100);
 for(const query of ['limit=0','limit=501','limit=-1','offset=1.5','offset=9007199254740992','limit='])assert.throws(()=>parseReadQuery('clients',params(query)),errorCode('INVALID_PAGINATION'));
 assert.throws(()=>parseReadQuery('clients',params('offset=0&offset=1')),errorCode('DUPLICATE_QUERY_PARAMETER'));
 assert.throws(()=>parseReadQuery('clients',params('direction=DROP TABLE')),errorCode('INVALID_SORT'));
 assert.throws(()=>parseReadQuery('clients',params('srot=full_name')),errorCode('UNKNOWN_QUERY_PARAMETER'));
 for(const name of ['secret_ref','settings_json'])for(const prefix of ['filter.','sort'])assert.throws(()=>parseReadQuery('integration_connections',params(prefix==='sort'?{sort:name}:{[prefix+name]:'secret'})),errorCode('INVALID_QUERY_FIELD'));
 assert.throws(()=>parseReadQuery('clients',params({'filter.files':'1'})),errorCode('INVALID_QUERY_FIELD'));
 assert.throws(()=>parseReadQuery('clients',params({'filter.scope_json.purpose':'reconciliation'})),errorCode('INVALID_QUERY_FIELD'));
 for(const value of ['','1 OR TRUE','-1','9223372036854775808'])assert.throws(()=>parseReadQuery('calculation_runs',params({'filter.scope_json.branchId':value})),errorCode('INVALID_FILTER'));
 assert.throws(()=>parseReadQuery('clients',params({q:'x'.repeat(201)})),errorCode('INVALID_SEARCH'));
 for(const ids of ['',',1','1,','1,abc','1,-2','9223372036854775808',Array.from({length:101},(_,i)=>String(i+1)).join(',')])assert.throws(()=>parseReadQuery('clients',params({ids})),errorCode('INVALID_IDS'));
 assert.deepEqual(parseReadQuery('clients',params({ids:'1,01,2'})).ids,['1','2']);
 for(const value of ['2026-02-30T10:00:00Z','2026-09-11T10:00:00','invalid'])assert.throws(()=>parseReadQuery('visits',params({'from.starts_at':value})),errorCode('INVALID_DATE_RANGE'));
 assert.throws(()=>parseReadQuery('clients',params({'from.full_name':'2026-09-11'})),errorCode('INVALID_DATE_RANGE'));
 assert.throws(()=>parseReadQuery('visits',params({'from.starts_at':'2026-09-12T00:00:00Z','to.starts_at':'2026-09-11T00:00:00Z'})),errorCode('INVALID_DATE_RANGE'));
 for(const query of ['cursor=abc','pagination=cursor&offset=0','pagination=cursor&cursor=','pagination=cursor&cursor=***','pagination=other'])assert.throws(()=>parseReadQuery('clients',params(query)));
 const range=parseReadQuery('visits',params({'from.starts_at':'2026-09-11T03:00:00+03:00','to.starts_at':'2026-09-12T03:00:00+03:00'}));assert.equal(range.ranges[0].value,'2026-09-11T00:00:00.000Z');
});

test('UI permissions match command, edit and module read checks for every role',()=>{
 for(const roles of [['owner'],['configurator'],['manager'],['administrator'],['master'],['financier'],['call-center'],['integration'],['system'],['online-booking'],['master','manager']]){
  const current=actor(roles,{allowedActions:['WF-01','WF-06','WF-33']}),permissions=permissionsFor(current);
  for(let index=1;index<=34;index++){const code=`WF-${String(index).padStart(2,'0')}`;let allowed=true;try{authorizeCommand(current,code);}catch{allowed=false;}assert.equal(permissions.actions.includes(code),allowed,`${roles} ${code}`);}
  for(const handle of Object.keys(definitions))for(const [key,check]of [['editableModules',()=>authorizeEdit(current,handle,{})],['readableModules',()=>filterRecords(current,handle,[])]]){let allowed=true;try{check();}catch{allowed=false;}assert.equal(permissions[key].includes(handle),allowed,`${roles} ${handle} ${key}`);}
 }
 assert.ok(!permissionsFor(actor()).editableModules.includes('employees'));
 assert.ok(!permissionsFor(actor(['call-center'])).readableModules.includes('sales'));
});

test('calendar range retains unknown ends; unassigned visits remain outside own-employee access',()=>{
 const tx=new Transaction(null,registry);
 const query=parseReadQuery('visits',params({'from.calendar_end':'2026-10-01T00:00:00Z','to.starts_at':'2026-10-02T00:00:00Z',pagination:'cursor',sort:'starts_at'}));
 const ownActor=actor(['master'],{access:{...testAccess(['master']),readableModules:['visits'],ownEmployeeOnly:true,allEmployees:false}});
 const sql=buildReadQuery(tx,ownActor,'visits',query).sql;
 assert.match(sql,/COALESCE\(/);assert.match(sql,/ends_at/);assert.match(sql,/starts_at/);
 assert.ok(!sql.includes("NULLIF(r.\"values\"->'employee_id'->>0,'') IS NULL"));
 const unknown={module:'visits',recordID:'70',network_id:'1',branch_id:'10',starts_at:'2026-10-01T12:00:00Z'};
 assert.deepEqual(filterRecords(ownActor,'visits',[unknown]),[]);
 assert.equal(filterRecords(actor(['administrator']),'visits',[unknown]).length,1);
 assert.throws(()=>parseReadQuery('clients',params({'from.calendar_end':'2026-10-01T00:00:00Z'})),errorCode('INVALID_QUERY_FIELD'));
 assert.throws(()=>parseReadQuery('visits',params({'to.calendar_end':'2026-10-01T00:00:00Z'})),errorCode('INVALID_QUERY_FIELD'));
});

test('workflow permission comes only from resolved native access, including elevated roles',()=>{
 for(const role of ['owner','configurator','manager','system','administrator']){
  assert.throws(()=>authorizeCommand(actor([role]),'WF-01'),errorCode('ROLE_FORBIDDEN'));
  assert.doesNotThrow(()=>authorizeCommand(actor([role],{allowedActions:['WF-01']}),'WF-01'));
 }
 assert.throws(()=>authorizeCommand(actor([],{superuser:true}),'WF-01'),errorCode('ROLE_FORBIDDEN'));
 assert.throws(()=>authorizeCommand(actor([],{allowedActions:['WF-99']}),'WF-99'),errorCode('UNKNOWN_COMMAND'));
 assert.deepEqual(permissionsFor(actor(['owner'],{allowedActions:['WF-33','WF-01','WF-99']})).actions,['WF-01','WF-33']);
});

test('record editor fields use the same field guards as direct CRUD',()=>{
 const client=definitions.clients;
 const field=roles=>fieldsFor(actor(roles),client).find(field=>field.name==='personal_discount_bps');
 assert.equal(field(['administrator']).read_only,true);
 assert.equal(field(['call-center']).read_only,true);
 assert.ok(!field(['manager']).read_only);
 assert.ok(!client.fields.find(field=>field.name==='personal_discount_bps').read_only);
 assert.equal(fieldsFor(actor(['administrator']),client).find(field=>field.name==='note').read_only,false);
 assert.ok(fieldsFor(actor(['administrator']),definitions.sales).every(field=>field.read_only));
});

test('SQL values remain parameters, counts are uncapped and page is bounded in SQL',()=>{
 const tx=new Transaction(null,registry),q="O'Brien%_\\";
 const built=buildReadQuery(tx,actor(),'clients',parseReadQuery('clients',params({q,limit:'25',offset:'100025'})));
 assert.ok(!built.sql.includes(q));assert.ok(built.args.includes("%o'brien\\%\\_\\\\%"));
 assert.match(built.sql,/count\(\*\)/);assert.match(built.sql,/LIMIT \$\d+ OFFSET \$\d+/);assert.ok(!built.sql.includes('100000'));
});

test('retail reads scope nonempty branch references, but retain network-wide empty references',()=>{
 const retailAccess={...testAccess(['administrator']),readableModules:['retail_items'],allBranches:false};
 const scoped=actor(['administrator'],{branches:['10'],access:retailAccess}),noBranches=actor(['administrator'],{branches:[],access:retailAccess});
 const wide=actor(['administrator'],{branches:[],access:{...retailAccess,allBranches:true}});
 const rows=[
  {recordID:'1',network_id:'1',branch_ids:['10'],_branchIds:[]},
  {recordID:'2',network_id:'1',branch_ids:['20'],_branchIds:[]},
  {recordID:'3',network_id:'1',branch_ids:['10','20'],_branchIds:[]},
  {recordID:'4',network_id:'1',branch_ids:[],_branchIds:[]},
  {recordID:'5',network_id:'1',_branchIds:[]},
  {recordID:'6',network_id:'2',branch_ids:['10'],_branchIds:[]},
 ];
 const visible=current=>filterRecords(current,'retail_items',rows).map(row=>row.recordID);
 assert.deepEqual(visible(scoped),['1','3','4','5']);
 assert.deepEqual(visible(noBranches),['4','5']);
 assert.deepEqual(visible(wide),['1','2','3','4','5']);
 assert.deepEqual(visible(actor([],{superuser:true,branches:[]})),['1','2','3','4','5']);
 const tx=new Transaction(null,registry),query=parseReadQuery('retail_items');
 const limited=buildReadQuery(tx,scoped,'retail_items',query);
 assert.match(limited.sql,/"values"->'network_id'/);
 assert.match(limited.sql,/"values"->'branch_ids'/);
 assert.match(limited.sql,/jsonb_typeof\([^)]*branch_ids/);
 assert.match(limited.sql,/\?\| \$\d+::text\[\]/);
 assert.ok(limited.args.includes('1'));
 assert.ok(limited.args.some(value=>Array.isArray(value)&&value.length===1&&value[0]==='10'));
 const unrestricted=buildReadQuery(tx,wide,'retail_items',query);
 assert.match(unrestricted.sql,/"values"->'network_id'/);
 assert.doesNotMatch(unrestricted.sql,/"values"->'branch_ids'/);
});

test('cursor SQL keeps the ACL source and stable sort without a full count or OFFSET',()=>{
 const tx=new Transaction(null,registry),query=parseReadQuery('clients',params({pagination:'cursor',sort:'full_name',direction:'desc',limit:'2','filter.full_name':'A'}));
 const built=buildReadQuery(tx,actor(),'clients',query);
 assert.match(built.sql,/WITH visible AS NOT MATERIALIZED/);
 assert.match(built.sql,/ORDER BY .* DESC NULLS LAST, r\.id DESC LIMIT \$\d+/);
 assert.ok(!/count\(\*\)|OFFSET/i.test(built.sql));
 assert.equal(built.args.at(-1),3);
 assert.ok(built.args.includes('A'));
});

test('reconciliation run filters use decoded scope JSON and parameterized branch containment',()=>{
 const tx=new Transaction(null,registry);
 const query=parseReadQuery('calculation_runs',params({'filter.scope_json.purpose':'reconciliation','filter.scope_json.branchId':'10',sort:'finished_at',direction:'desc'}));
 const built=buildReadQuery(tx,actor(['owner'],{access:{...testAccess(['owner']),allBranches:false}}),'calculation_runs',query);
 assert.deepEqual(query.filters,[{field:'scope_json.purpose',value:'reconciliation'},{field:'scope_json.branchId',value:'10'}]);
 assert.ok(built.args.includes('reconciliation')&&built.args.includes('10'));
 assert.match(built.sql,/->>'purpose'=\$\d+/);
 assert.match(built.sql,/->'branchIds'\) \? \$\d+/);
 assert.ok(!built.sql.includes('=reconciliation'));
});

test('archive candidate filter requires client access and stays scoped to source and target network',()=>{
 const tx=new Transaction(null,registry);
 const query=parseReadQuery('legacy_visits',params({'filter.client_candidate_id':'123'}));
 assert.throws(()=>buildReadQuery(tx,actor(),'legacy_visits',query),errorCode('UNRESOLVED_CLIENT_FILTER'));
 const built=buildReadQuery(tx,actor(),'legacy_visits',
  {...query,filters:[],clientSourceKeys:['a'.repeat(64)]});
 assert.ok(built.args.some(value=>Array.isArray(value)&&value.includes('a'.repeat(64))));
 assert.match(built.sql,/client_source_key/);
 assert.match(built.sql,/client_candidate/);
 assert.throws(()=>parseReadQuery('visits',params({'filter.client_candidate_id':'123'})),errorCode('INVALID_QUERY_FIELD'));
 assert.throws(()=>parseReadQuery('legacy_visits',params({'filter.client_candidate_id':'123 OR TRUE'})),errorCode('INVALID_FILTER'));
});

const live=process.env.EPILANIYA_LIVE_TESTS==='1';
test('PostgreSQL read ACL is equivalent across all modules; search, ranges, 64-bit IDs and pagination remain scoped',{skip:!live},async t=>{
 const db=new Database(),client=await db.pool.connect();
 try{
  await client.query('BEGIN');
  await client.query('CREATE TEMP TABLE epilaniya_read_test (id bigint, rel_module bigint, rel_namespace bigint, revision integer, meta jsonb, owned_by bigint, created_at timestamptz, updated_at timestamptz, deleted_at timestamptz, "values" jsonb) ON COMMIT DROP');
  const tx=new Transaction(client,registry,{actorId:'7',networkId:'1'});
  let nextId=100;
  const insert=async(handle,data,options={})=>{
   const id=options.id??String(++nextId);
   await tx.query('INSERT INTO epilaniya_read_test (id,rel_module,rel_namespace,revision,meta,owned_by,created_at,updated_at,deleted_at,"values") VALUES ($1,$2,1,1,$3,7,$4,$4,$5,$6)',[id,moduleId(handle),JSON.stringify({epilaniyaBranchIds:options.branches??['10']}),options.createdAt??'2026-09-11T10:00:00Z',options.deleted?'2026-09-11T11:00:00Z':null,JSON.stringify(encode(handle,data))]);return id;
  };
  await t.test('all module/role combinations and branch scope variants agree with filterRecords',async()=>{
   for(const handle of Object.keys(definitions)){
    const base={network_id:'1',branch_id:'10',origin_branch_id:'10',cash_branch_id:'10',employee_id:'99',scope_json:{branchIds:['10']},policy_versions_json:{scope:{branchIds:['10']}},name:'TEST',secret_ref:'PRIVATE',settings_json:{token:'PRIVATE'}};
    const variants=[{}, {network_id:'2'}, {branch_id:'20'}, {origin_branch_id:'20'}, {cash_branch_id:'20'}, {employee_id:'98'}, {scope_json:{branchIds:['10','20']},policy_versions_json:{scope:{branchIds:['10','20']}}}, {scope_json:null,policy_versions_json:{scope:{branch_ids:[10]}}}, {scope_json:{branchIds:[]},policy_versions_json:{}}, {scope_json:'malformed',policy_versions_json:'malformed'}, {scope_json:{branchIds:null,branch_ids:['10']},policy_versions_json:{scope:{branchIds:null,branch_ids:['10']}}}];
    for(const patch of variants)await insert(handle,{...base,...patch});
    await insert(handle,base,{branches:['20']});await insert(handle,base,{branches:[]});await insert(handle,base,{branches:['10','20']});await insert(handle,base,{deleted:true});
    if(handle==='networks')await insert(handle,base,{id:'1'});
    if(handle==='branches'){await insert(handle,base,{id:'10'});await insert(handle,base,{id:'20'});}
   }
   const actors=[actor(['owner']),actor(['configurator']),actor(),actor(['manager']),actor(['master']),actor(['financier']),actor(['call-center']),actor(['integration']),actor(['system']),actor(['master','manager']),actor(['master'],{branches:[]}),actor([],{superuser:true})];
   for(const handle of Object.keys(definitions)){
    const rows=(await tx.query('SELECT * FROM epilaniya_read_test WHERE rel_module=$1 AND deleted_at IS NULL ORDER BY id',[moduleId(handle)])).rows.map(row=>decode(handle,row));
    for(const current of actors){
     let expected;try{expected=filterRecords(current,handle,rows);}catch(error){assert.equal(error.code,'ROLE_FORBIDDEN');await assert.rejects(()=>readRecords(tx,current,handle,params()),errorCode('ROLE_FORBIDDEN'));continue;}
     const actual=await readRecords(tx,current,handle,params());assert.deepEqual(actual.records,handle==='legacy_visits'?expected.map(row=>projectLegacyVisit(row)):expected,`${handle} ${current.roles} branches ${current.branches}`);assert.equal(actual.total,expected.length);
    }
   }
  });
  await tx.query('TRUNCATE epilaniya_read_test');
  await t.test('retail branch arrays scope lists, totals, cursors and direct reads in PostgreSQL',async()=>{
   const values=branch_ids=>({network_id:'1',code:'TEST',name:'TEST',price_minor:'100',branch_ids,active:false});
   const own=await insert('retail_items',values(['10']),{branches:[]});
   const other=await insert('retail_items',values(['20']),{branches:[]});
   const shared=await insert('retail_items',values(['10','20']),{branches:[]});
   const general=await insert('retail_items',values([]),{branches:[]});
   await insert('retail_items',{...values(['10']),network_id:'2'},{branches:[]});
   const scopedAccess={...testAccess(['administrator']),allBranches:false};
   const limited=actor(['administrator'],{access:scopedAccess,branches:['10']});
   const listing=await readRecords(tx,limited,'retail_items',params());
   assert.deepEqual(listing.records.map(row=>row.recordID),[own,shared,general]);
   assert.equal(listing.total,3);
   const first=await readRecords(tx,limited,'retail_items',params({pagination:'cursor',limit:'2'}));
   const second=await readRecords(tx,limited,'retail_items',params({pagination:'cursor',limit:'2',cursor:first.nextCursor}));
   assert.deepEqual([...first.records,...second.records].map(row=>row.recordID),[own,shared,general]);
   assert.equal(second.nextCursor,null);
   await assert.rejects(()=>readRecord(tx,limited,'retail_items',other),errorCode('NOT_FOUND'));
   assert.equal((await readRecords(tx,actor(['administrator'],{access:scopedAccess,branches:[]}),'retail_items',params())).total,1);
   assert.equal((await readRecords(tx,actor(['administrator'],{access:{...testAccess(['administrator']),allBranches:true},branches:[]}),'retail_items',params())).total,4);
  });
  await tx.query('TRUNCATE epilaniya_read_test');
  await t.test('literal search, active phone lookup, network isolation and exact pagination',async()=>{
   const first=await insert('clients',{network_id:'1',full_name:'Алёна Иванова'}),second=await insert('clients',{network_id:'1',full_name:'алёна Петрова'}),special=await insert('clients',{network_id:'1',full_name:'100%_\\ O\'Brien'});
   const foreignClient=await insert('clients',{network_id:'2',full_name:'Алёна чужая'});
   await insert('client_contacts',{network_id:'1',client_id:first,kind:'phone',normalized_value:'+79991112233',raw_value:'+7 (999) 111-22-33',active:true});
   await insert('client_contacts',{network_id:'1',client_id:second,kind:'phone',normalized_value:'+79995556677',active:false});
   await insert('client_contacts',{network_id:'2',client_id:second,kind:'phone',normalized_value:'+79998889900',active:true});
   const found=await readRecords(tx,actor(),'clients',params({q:'АЛЁНА',limit:'1',offset:'1',sort:'full_name'}));assert.equal(found.total,2);assert.deepEqual(found.records.map(row=>row.recordID),[second]);
   const phone=await readRecords(tx,actor(),'clients',params({q:'999 111-22'}));assert.deepEqual(phone.records.map(row=>row.recordID),[first]);
   for(const q of ['999555','999888'])assert.equal((await readRecords(tx,actor(),'clients',params({q}))).total,0);
   assert.deepEqual((await readRecords(tx,actor(),'clients',params({q:"%_\\ O'Brien"}))).records.map(row=>row.recordID),[special]);
   const beyond=await readRecords(tx,actor(),'clients',params({offset:'99'}));assert.equal(beyond.total,3);assert.deepEqual(beyond.records,[]);
   const batch=await readRecords(tx,actor(),'clients',params({ids:[first,second,foreignClient,'999999'].join(','),limit:'1',offset:'1'}));assert.equal(batch.total,2);assert.deepEqual(batch.records.map(row=>row.recordID),[second]);
   const foreign=await insert('visits',{network_id:'2',branch_id:'10'}),otherBranch=await insert('visits',{network_id:'1',branch_id:'20'});
   for(const id of [foreign,otherBranch,'999999'])await assert.rejects(()=>readRecord(tx,actor(),'visits',id),errorCode('NOT_FOUND'));
  });
  await t.test('time ranges compare instants with exclusive until and numeric sorts preserve money precision',async()=>{
   const ids=[];for(const starts_at of ['2026-09-11T02:59:59+03:00','2026-09-11T03:00:00+03:00','2026-09-11T20:00:00Z','2026-09-12T00:00:00Z'])ids.push(await insert('visits',{network_id:'1',branch_id:'10',starts_at}));
   const page=await readRecords(tx,actor(),'visits',params({'from.starts_at':'2026-09-11T00:00:00Z','to.starts_at':'2026-09-12T00:00:00Z',sort:'starts_at'}));assert.deepEqual(page.records.map(row=>row.recordID),[ids[1],ids[2]]);
   const prices=['100','20','9007199254740993','9007199254740992'];for(const [index,price]of prices.entries())await insert('services',{network_id:'1',name:'TEST',base_price_minor:price},{id:String(9007199254740992n+BigInt(index))});
   const sorted=await readRecords(tx,actor(),'services',params({sort:'base_price_minor'}));assert.deepEqual(sorted.records.map(row=>row.base_price_minor),['20','100','9007199254740992','9007199254740993']);assert.equal(new Set(sorted.records.map(row=>row.recordID)).size,4);
   let priceCursor,pricesByCursor=[];for(let index=0;index<prices.length;index++){const page=await readRecords(tx,actor(),'services',params({pagination:'cursor',sort:'base_price_minor',limit:'1',...(priceCursor?{cursor:priceCursor}:{})}));pricesByCursor.push(page.records[0].base_price_minor);priceCursor=page.nextCursor;}
   assert.deepEqual(pricesByCursor,sorted.records.map(row=>row.base_price_minor));assert.equal(priceCursor,null);
  });
  await t.test('keyset handles nulls, duplicate sort values, filter and actor scope changes',async()=>{
   await tx.query('DELETE FROM epilaniya_read_test WHERE rel_module=$1',[moduleId('clients')]);
   const first=await insert('clients',{network_id:'1',full_name:'A'}),second=await insert('clients',{network_id:'1',full_name:'A'}),third=await insert('clients',{network_id:'1',full_name:'B'}),nullFirst=await insert('clients',{network_id:'1'}),nullSecond=await insert('clients',{network_id:'1'});
   await insert('clients',{network_id:'2',full_name:'A'});
   for(const [direction,expected]of [['asc',[first,second,third,nullFirst,nullSecond]],['desc',[third,second,first,nullSecond,nullFirst]]]){
    const base={pagination:'cursor',sort:'full_name',direction,limit:'1'};
    let cursor,seen=[];
    for(let index=0;index<expected.length;index++){
     const page=await readRecords(tx,actor(),'clients',params({...base,...(cursor?{cursor}:{})}));
     assert.equal(page.records.length,1);assert.equal(Object.hasOwn(page,'total'),false);
     seen.push(page.records[0].recordID);cursor=page.nextCursor;
     assert.equal(page.hasMore,index<expected.length-1);
     if(index===0){
      await assert.rejects(()=>readRecords(tx,actor(),'clients',params({...base,cursor,q:'A'})),errorCode('INVALID_CURSOR'));
      await assert.rejects(()=>readRecords(tx,actor(),'clients',params({...base,cursor,'filter.full_name':'A'})),errorCode('INVALID_CURSOR'));
      await assert.rejects(()=>readRecords(tx,actor(['administrator'],{branches:['20']}),'clients',params({...base,cursor})),errorCode('INVALID_CURSOR'));
      await assert.rejects(()=>readRecords(tx,actor(['administrator'],{networkId:'2'}),'clients',params({...base,cursor})),errorCode('INVALID_CURSOR'));
     }
    }
    assert.deepEqual(seen,expected);
   }
   const newest=await readRecords(tx,actor(),'clients',params({pagination:'cursor',sort:'createdAt',direction:'desc',limit:'2'}));
   assert.deepEqual(newest.records.map(row=>row.recordID),[nullSecond,nullFirst]);
   const next=await readRecords(tx,actor(),'clients',params({pagination:'cursor',sort:'createdAt',direction:'desc',limit:'2',cursor:newest.nextCursor}));
   assert.deepEqual(next.records.map(row=>row.recordID),[third,second]);
  });
  await t.test('a page beyond 100000 still returns data and a complete total after ACL',{skip:process.env.EPILANIYA_LARGE_TESTS!=='1'},async()=>{
   await tx.query('DELETE FROM epilaniya_read_test WHERE rel_module=$1',[moduleId('clients')]);
   await tx.query(`INSERT INTO epilaniya_read_test (id,rel_module,rel_namespace,revision,meta,owned_by,created_at,"values") SELECT 1000000+n,$1,1,1,'{}',7,now(),jsonb_build_object('network_id',jsonb_build_array(CASE WHEN n % 2=0 THEN '1' ELSE '2' END),'full_name',jsonb_build_array('TEST '||n)) FROM generate_series(1,200006) n`,[moduleId('clients')]);
   const page=await readRecords(tx,actor(),'clients',params({offset:'100000',limit:'2'}));assert.equal(page.total,100003);assert.equal(page.records.length,2);assert.deepEqual(page.records.map(row=>row.recordID),['1200002','1200004']);
  });
  await t.test('identity names and networks use current roles, employee status and all active assignments',async()=>{
   await tx.query('CREATE TEMP TABLE users (id bigint, name text, deleted_at timestamptz, suspended_at timestamptz) ON COMMIT DROP');
   await tx.query('CREATE TEMP TABLE roles (id bigint, handle text, name text, meta jsonb, created_at timestamptz, updated_at timestamptz, deleted_at timestamptz, archived_at timestamptz) ON COMMIT DROP');
   await tx.query('CREATE TEMP TABLE labels(kind text,rel_resource bigint,name text,value jsonb) ON COMMIT DROP');
   await tx.query("INSERT INTO labels VALUES ('role',200,'epilaniya-namespace','{\"value\":\"1\"}')");
   await tx.query("INSERT INTO labels VALUES ('role',200,'epilaniya-access',$1)",[{value:JSON.stringify(testAccess(['administrator']))}]);
   await tx.query('CREATE TEMP TABLE role_members (rel_role bigint, rel_resource text) ON COMMIT DROP');
   await tx.query("INSERT INTO users (id,name) VALUES (7,'TEST Ирина')");
   await tx.query("INSERT INTO roles (id,handle) VALUES (200,'epilaniya-administrator'),(201,'super-admin')");
   await tx.query("INSERT INTO role_members VALUES (200,'corteza::system:user/7')");
   await insert('networks',{name:'TEST своя сеть'},{id:'1'});await insert('networks',{name:'TEST другая сеть'},{id:'2'});
   const employee=await insert('employees',{network_id:'1',user_id:'7',status:'active',full_name:'TEST сотрудник'});
   await insert('employees',{network_id:'2',user_id:'7',status:'inactive',full_name:'TEST неактивный'});
   const branchCount=process.env.EPILANIYA_LARGE_TESTS==='1'?1001:3;
   await tx.query(`INSERT INTO epilaniya_read_test (id,rel_module,rel_namespace,revision,meta,owned_by,created_at,"values") SELECT 3000000+n,$1,1,1,'{}',7,now(),jsonb_build_object('network_id',jsonb_build_array('1'),'employee_id',jsonb_build_array($2::text),'branch_id',jsonb_build_array(n::text),'active',jsonb_build_array(true),'valid_from',jsonb_build_array('2000-01-01')) FROM generate_series(1,$3::integer) n`,[moduleId('employee_branches'),employee,branchCount]);
   await insert('employee_branches',{network_id:'1',employee_id:employee,branch_id:'9999',active:true,valid_from:'2000-01-01',valid_to:'2001-01-01'});
   const identityTx=new Transaction(client,{...registry,roles:{administrator:'200'}});
   const context=await actorContext(identityTx,'7','1');assert.equal(context.name,'TEST Ирина');assert.equal(context.branches.length,branchCount);assert.ok(context.branches.includes(String(branchCount)));assert.ok(!context.branches.includes('9999'));
   assert.deepEqual(await userContext(identityTx,'7'),{userId:'7',name:'TEST Ирина',networks:['1'],networkOptions:[{recordID:'1',name:'TEST своя сеть'}]});
   await assert.rejects(()=>actorContext(identityTx,'7','2'),errorCode('NETWORK_FORBIDDEN'));
   await tx.query("DELETE FROM role_members WHERE rel_resource='corteza::system:user/7'");
   await assert.rejects(()=>userContext(identityTx,'7'),errorCode('ROLE_FORBIDDEN'));
   await tx.query("INSERT INTO role_members VALUES (201,'corteza::system:user/7')");
   assert.deepEqual((await userContext(identityTx,'7')).networks,['1','2']);
   await tx.query('UPDATE users SET suspended_at=now() WHERE id=7');
   await assert.rejects(()=>userContext(identityTx,'7'),errorCode('ACTOR_DISABLED'));
  });
 }finally{await client.query('ROLLBACK');client.release();await db.close();}
});
