import test from 'node:test';
import assert from 'node:assert/strict';
import {definitions} from '../../modules/domain/config.mjs';
import {WORKFLOW_INPUT_SCHEMAS} from '../../modules/domain/contracts.mjs';
import {Database,Transaction,decode,encode} from '../../modules/domain/store.mjs';
import {authorizeCommand,authorizeEdit,authorizeReplay} from '../../modules/domain/access/auth.mjs';
import {testAccess} from './access-fixture.mjs';
import {normalizeLegacyCorrection,projectLegacyVisit} from '../../modules/domain/visits/legacy-correction.mjs';
import {correctLegacyVisit} from '../../modules/domain/visits/legacy-visit-command.mjs';
import {buildReadQuery,parseReadQuery,readRecord,readRecords} from '../../modules/domain/read-query.mjs';

const errorCode=code=>error=>error.code===code;
const actor=(extra={})=>({id:'7',networkId:'1',employeeId:'99',branches:['10'],roles:['administrator'],roleIds:[],superuser:false,access:{...testAccess(['administrator']),allBranches:false},...extra});
const source={network_id:'1',branch_id:'10',source_key:'a'.repeat(64),source_file_sha256:'b'.repeat(64),source_row_start:'3',source_row_end:'3',content_hash:'c'.repeat(64),logical_candidate_key:'d'.repeat(64),starts_at_local:'2026-09-25T12:00:00',visit_date_local:'2026-09-25',employee_name:'Исходный мастер',client_name:'Исходный клиент',status:'Исходный статус',services_json:[{excelRow:3,service_name:'Исходная услуга',price:'не платёж'}],source_visit_json:{comment:'source',raw:'internal-source'},review_state:'needs_review'};

test('WF-34 patch is a bounded override, null removes it and source projection remains separate',()=>{
 const corrected=normalizeLegacyCorrection({}, {startsAtLocal:'2026-10-01T09:30:00',clientName:'Другой клиент',serviceNames:['Услуга'],note:'',clientId:'42'});
 const row=projectLegacyVisit({...source,operator_correction_json:corrected},new Set(['42']));
 assert.equal(row.starts_at_local,source.starts_at_local);
 assert.deepEqual(row.services_json,source.services_json);
 assert.equal(row.effective_starts_at_local,'2026-10-01T09:30:00');
 assert.equal(row.effective_visit_date_local,'2026-10-01');
 assert.deepEqual(row.effective_service_names,['Услуга']);
 assert.equal(row.effective_client_id,'42');
 assert.equal(row.effective_note,'');
 const redacted=projectLegacyVisit({...source,operator_correction_json:corrected});
 assert.equal(redacted.effective_client_id,null);
 assert.ok(!Object.hasOwn(redacted.operator_correction_json,'clientId'));
 const removed=normalizeLegacyCorrection(corrected,{startsAtLocal:null,clientId:null});
 assert.ok(!Object.hasOwn(removed,'startsAtLocal'));
 assert.ok(!Object.hasOwn(removed,'clientId'));
 assert.equal(projectLegacyVisit({...source,operator_correction_json:removed}).effective_starts_at_local,source.starts_at_local);
 assert.equal(projectLegacyVisit({...source}).effective_note,null);
 const canonical=normalizeLegacyCorrection({}, {clientId:'00042'});
 assert.equal(canonical.clientId,'42');
 assert.equal(projectLegacyVisit({...source,operator_correction_json:canonical},new Set(['42'])).effective_client_id,'42');
});

test('WF-34 rejects unknown, invalid and no-op corrections; native action and direct PATCH remain gated',()=>{
 for(const patch of [{branch_id:'20'},{source_visit_json:{}},{startsAtLocal:'2026-02-30T10:00:00'},{startsAtLocal:'2026-09-25T12:00:00Z'},{clientId:'0'},{serviceNames:['']},{clientName:'   '},{note:'a'.repeat(4001)}])
  assert.throws(()=>normalizeLegacyCorrection({},patch));
 assert.throws(()=>normalizeLegacyCorrection({status:'Исправлен'}, {status:'Исправлен'}),errorCode('CORRECTION_UNCHANGED'));
 assert.throws(()=>authorizeCommand(actor(),'WF-34'),errorCode('ROLE_FORBIDDEN'));
 assert.doesNotThrow(()=>authorizeCommand(actor({allowedActions:['WF-34']}),'WF-34'));
 assert.throws(()=>authorizeEdit(actor(),'legacy_visits',{operator_correction_json:{}}),errorCode('COMMAND_REQUIRED'));
 assert.ok(definitions.legacy_visits.fields.find(field=>field.name==='operator_correction_json').read_only);
});

function fixture(){
 const registry={namespaceID:'1',modules:{legacy_visits:{moduleID:'10',table:'archive_rows'},clients:{moduleID:'11',table:'client_rows'},external_ids:{moduleID:'12',table:'mapping_rows'}}};
 const archive={id:'100',revision:1,meta:{epilaniyaBranchIds:['10']},owned_by:'7',values:encode('legacy_visits',source)};
 const client={id:'42',revision:1,meta:{epilaniyaBranchIds:[]},owned_by:'7',values:encode('clients',{network_id:'1',full_name:'Подтверждённый клиент'})};
 const audit=[];let updates=0;
 const tx={networkId:'1',registry,module(handle){return {...registry.modules[handle],definition:definitions[handle]};},
  async list(handle){assert.ok(['employees','employee_branches','branches','external_ids'].includes(handle));return [];},
  async get(handle,id){const row=handle==='legacy_visits'&&id==='100'?archive:handle==='clients'&&id==='42'?client:null;if(!row)throw Object.assign(new Error('missing'),{code:'NOT_FOUND'});return decode(handle,row);},
  async query(sql,args){
   if(sql.startsWith('UPDATE "archive_rows"')){
    assert.match(sql,/jsonb_set\("values",'\{operator_correction_json\}'/);
    assert.match(sql,/revision=revision\+1/);
    assert.ok(!sql.includes('source_visit_json'));
    archive.values.operator_correction_json=JSON.parse(args[0]);archive.revision++;updates++;return{rowCount:1,rows:[{revision:archive.revision}]};
   }
   if(sql.includes('FROM "archive_rows"'))return{rows:[archive]};
   if(sql.includes('FROM "client_rows"'))return{rows:[client]};
   if(sql.includes('FROM "mapping_rows"'))return{rows:[]};
   throw new Error(`Unexpected query: ${sql}`);
  },
  async audit(...args){audit.push(args);},
 };
 return{tx,archive,client,audit,updates:()=>updates};
}

test('WF-34 changes only correction JSON and revision, writes reasoned audit, checks revision and linked-client read',async()=>{
 const f=fixture(),original=structuredClone(f.archive.values);
 const request={networkId:'1',legacyVisitId:'100',expectedRevision:1,reason:'Исправление по сверке с клиентом',patch:{startsAtLocal:'2026-10-02T13:00:00',clientId:'42'}};
 const result=await correctLegacyVisit(f.tx,actor(),request);
 assert.equal(f.updates(),1);
 assert.deepEqual(Object.fromEntries(Object.entries(f.archive.values).filter(([key])=>key!=='operator_correction_json')),original);
 assert.equal(result.legacyVisit.revision,2);
 assert.equal(result.legacyVisit.effective_client_id,'42');
 assert.equal(result.legacyVisit.effective_visit_date_local,'2026-10-02');
 assert.equal(result.legacyVisit.source_visit_json.comment,'source');
 assert.equal(result.legacyVisit.source_visit_json.raw,undefined);
 assert.equal(f.audit[0][2],'operator_correct');
 assert.equal(f.audit[0][5],request.reason);
 await authorizeReplay(f.tx,actor(),request);
 await authorizeReplay(f.tx,actor(),{result});
 await assert.rejects(()=>correctLegacyVisit(f.tx,actor(),request),errorCode('REVISION_CONFLICT'));
 await assert.rejects(()=>correctLegacyVisit(f.tx,actor(),{...request,legacyVisitId:'000100'}),errorCode('INVALID_ID'));
 assert.equal(f.updates(),1);
 const other=fixture();
 await assert.rejects(()=>correctLegacyVisit(other.tx,actor({branches:['20']}),request),errorCode('BRANCH_FORBIDDEN'));
 assert.equal(other.updates(),0);
 const denied=fixture(),access=testAccess(['administrator']);access.readableModules=access.readableModules.filter(handle=>handle!=='clients');
 await assert.rejects(()=>correctLegacyVisit(denied.tx,actor({access}),request),errorCode('ROLE_FORBIDDEN'));
 assert.equal(denied.updates(),0);
 const archiveOnly=await readRecord(f.tx,actor({access}),'legacy_visits','100');
 assert.equal(archiveOnly.starts_at_local,source.starts_at_local);
 assert.equal(archiveOnly.effective_starts_at_local,'2026-10-02T13:00:00');
 assert.equal(archiveOnly.effective_client_id,null);
 assert.ok(!Object.hasOwn(archiveOnly.operator_correction_json,'clientId'));
 await assert.rejects(()=>authorizeReplay(f.tx,actor({access}),request),errorCode('ROLE_FORBIDDEN'));
 await assert.rejects(()=>authorizeReplay(f.tx,actor({access}),{result}),errorCode('ROLE_FORBIDDEN'));
});

const sourceTenants=['641454','705004','710247','1039752'];
const linkRequestFor=(tenant='710247')=>({networkId:'1',legacyVisitId:'100',expectedRevision:1,
 reason:'Проверенная связь YCLIENTS',patch:{clientId:'42'},
 matchEvidence:{sourceKey:'a'.repeat(64),clientSourceKey:'d'.repeat(64),
  sourceTenant:tenant,expectedPhone:'79991112233',evidence:'UNIQUE_PHONE',
  matchNameTokens:[],expectedBranchCode:`YC-${tenant}`}});
const linkRequest=linkRequestFor();

function proofFixture(tenant='710247'){
 const f=fixture(),steps=[];
 f.tx.registry.modules.networks={moduleID:'15',table:'network_rows'};
 f.tx.registry.modules.branches={moduleID:'13',table:'client_rows'};
 f.tx.registry.modules.client_contacts={moduleID:'14',table:'contact_rows'};
 f.archive.values=encode('legacy_visits',{...source,client_name:'Иван Иванов',client_source_key:'d'.repeat(64),review_state:'client_candidate',
  source_visit_json:{phone:89991112233,client_name:'Иван Иванов'}});
 f.client.values=encode('clients',{network_id:'1',full_name:'Иван Иванов',active:true});
 const branch={id:'10',revision:1,meta:{epilaniyaBranchIds:['10']},owned_by:'7',
  values:encode('branches',{network_id:'1',code:`YC-${tenant}`,active:true})};
 const state={network:{recordID:'1',active:true},branch,branchIds:['10'],mappings:[{kind:'branches',tenant:'source-branch-map',externalId:tenant,targetId:'10'},
  {kind:'clients',tenant,externalId:'d'.repeat(64),targetId:'42'},
  {kind:'legacy_visits',tenant,externalId:'a'.repeat(64),targetId:'100'}],
  contacts:[{clientId:'42',normalizedValue:'+79991112233'}],onLock:null};
 const originalGet=f.tx.get,originalQuery=f.tx.query;
 f.tx.get=async(handle,id,options)=>{
  steps.push(`get:${handle}`);
  if(handle==='networks')return id==='1'?state.network:null;
  if(handle==='branches')return id==='10'?decode('branches',state.branch):null;
  return originalGet(handle,id,options);
 };
 f.tx.query=async(sql,args=[])=>{
  if(sql.startsWith('LOCK TABLE ')){
   steps.push('lock');
   assert.equal(sql,'LOCK TABLE "client_rows", "contact_rows", "mapping_rows", "network_rows" IN SHARE MODE');
   state.onLock?.();
   return {rows:[]};
  }
  if(sql.includes(' AS branch_id FROM "client_rows"')){
   steps.push('branch-code');
   return {rows:state.branchIds.map(branch_id=>({branch_id}))};
  }
  if(sql.includes(' AS target_id FROM "mapping_rows"')){
   steps.push('mapping');
   const [, , ,kind,externalId,tenant]=args;
   return {rows:state.mappings.filter(row=>row.kind===kind&&row.externalId===externalId&&
    (tenant===undefined||row.tenant===tenant)).map(row=>({target_id:row.targetId}))};
  }
  if(sql.includes(' AS normalized_value FROM "contact_rows"')){
   steps.push('contacts');
   assert.match(sql,/regexp_replace/);
   return {rows:state.contacts.map(row=>({client_id:row.clientId,normalized_value:row.normalizedValue}))};
  }
  if(sql.startsWith('UPDATE "archive_rows"'))steps.push('update');
  return originalQuery(sql,args);
 };
 return {...f,state,steps};
}

test('WF-34 opt-in proof locks identity tables before reads and accepts unique phone variants',async()=>{
 const schema=WORKFLOW_INPUT_SCHEMAS['WF-34'];
 assert.ok(schema.properties.matchEvidence);
 assert.deepEqual(schema.properties.matchEvidence.required,
  ['sourceKey','clientSourceKey','sourceTenant','expectedPhone','evidence','expectedBranchCode']);
 assert.deepEqual(schema.properties.matchEvidence.properties.sourceTenant.enum,sourceTenants);
 assert.deepEqual(schema.properties.matchEvidence.allOf[0].oneOf.map(row=>[
  row.properties.sourceTenant.const,row.properties.expectedBranchCode.const]),
  sourceTenants.map(tenant=>[tenant,`YC-${tenant}`]));
 for(const tenant of sourceTenants)for(const evidence of ['UNIQUE_PHONE','VISIT_ONLY_UNIQUE_PHONE']){
  const f=proofFixture(tenant),base=linkRequestFor(tenant),request={...base,matchEvidence:{...base.matchEvidence,evidence}};
  const result=await correctLegacyVisit(f.tx,actor(),request);
  assert.equal(result.legacyVisit.effective_client_id,'42');
  assert.equal(f.updates(),1);
  assert.equal(f.audit.length,1);
  assert.ok(f.steps.indexOf('lock')<f.steps.indexOf('get:clients'));
  assert.ok(f.steps.indexOf('lock')<f.steps.indexOf('get:networks'));
  assert.ok(f.steps.indexOf('lock')<f.steps.indexOf('mapping'));
  assert.ok(f.steps.indexOf('lock')<f.steps.indexOf('contacts'));
  assert.ok(f.steps.indexOf('contacts')<f.steps.indexOf('update'));
 }
});

test('WF-34 opt-in rejects invalid shape before reads and requires a clientId patch',async()=>{
 for(const request of [
  {...linkRequest,patch:{status:'Исправлен'}},
  {...linkRequest,patch:{clientId:'42',status:'Исправлен'}},
  {...linkRequest,matchEvidence:{...linkRequest.matchEvidence,sourceTenant:'other'}},
  {...linkRequest,matchEvidence:{...linkRequest.matchEvidence,sourceTenant:'705004'}},
  {...linkRequest,matchEvidence:{...linkRequest.matchEvidence,expectedBranchCode:'YC-705004'}},
  {...linkRequest,matchEvidence:{...linkRequest.matchEvidence,expectedPhone:'70000000000'}},
  {...linkRequest,matchEvidence:{...linkRequest.matchEvidence,extra:'unexpected'}},
  {...linkRequest,matchEvidence:{...linkRequest.matchEvidence,evidence:'EXACT_PHONE_AND_NAME'}},
 ]){
  const f=proofFixture();
  await assert.rejects(()=>correctLegacyVisit(f.tx,actor(),request),errorCode('MATCH_EVIDENCE_INVALID'));
  assert.deepEqual(f.steps,[]);
  assert.equal(f.updates(),0);
 }
});

test('WF-34 rejects cross-tenant branch and client mappings for every confirmed source',async()=>{
 for(const tenant of sourceTenants){
  const other=sourceTenants.find(value=>value!==tenant),request=linkRequestFor(tenant);
  for(const mutate of [
   f=>{f.state.branch.values.code=[`YC-${other}`];},
   f=>{f.state.mappings[0].externalId=other;},
   f=>{f.state.mappings[1].tenant=other;},
   f=>{f.state.mappings[1].targetId='43';},
   f=>{f.state.mappings[2].tenant=other;},
   f=>{f.state.mappings[2].targetId='101';},
   f=>{f.state.mappings.push({...f.state.mappings[2]});},
  ]){
   const f=proofFixture(tenant);mutate(f);
   await assert.rejects(()=>correctLegacyVisit(f.tx,actor(),request),errorCode('MATCH_IDENTITY_DRIFT'));
   assert.equal(f.updates(),0);
   assert.equal(f.audit.length,0);
  }
  const wrongBranch=proofFixture(tenant);
  wrongBranch.archive.values.branch_id=['20'];
  await assert.rejects(()=>correctLegacyVisit(wrongBranch.tx,actor({branches:['10','20']}),request),
   errorCode('MATCH_IDENTITY_DRIFT'));
  assert.equal(wrongBranch.updates(),0);
 }
});

test('WF-34 opt-in fails closed on live identity drift or ambiguity, without correction or audit',async()=>{
 const cases=[
  f=>{f.archive.values.source_key=['e'.repeat(64)];},
  f=>{f.archive.values.client_source_key=['e'.repeat(64)];},
  f=>{f.archive.values.review_state=['needs_review'];},
  f=>{f.archive.values.source_visit_json=[JSON.stringify({phone:'8 (999) 111-22-34',client_name:'Иван Иванов'})];},
  f=>{f.archive.values.source_visit_json=[JSON.stringify({phone:'',email:'test@example.invalid',client_name:'Иван Иванов'})];},
  f=>{f.client.values.active=[false];},
  f=>{f.client.values.merged_into_id=['99'];},
  f=>{f.state.network.active=false;},
  f=>{f.state.network.recordID='2';},
  f=>{f.state.branch.values.code=['YC-705004'];},
  f=>{f.state.branch.values.active=[false];},
  f=>{f.state.branchIds.push('20');},
  f=>{f.state.mappings.push({...f.state.mappings[1],targetId:'43'});},
  f=>{f.state.mappings.push({...f.state.mappings[0],targetId:'20'});},
  f=>{f.state.contacts.push({clientId:'43',normalizedValue:'+79991112233'});},
  f=>{f.state.contacts=[{clientId:'43',normalizedValue:'+79991112233'}];},
 ];
 for(const mutate of cases){
  const f=proofFixture();mutate(f);
  await assert.rejects(()=>correctLegacyVisit(f.tx,actor(),linkRequest),errorCode('MATCH_IDENTITY_DRIFT'));
  assert.equal(f.updates(),0);
  assert.equal(f.audit.length,0);
 }
});

test('WF-34 opt-in reads identity after waiting for the SHARE locks',async()=>{
 const f=proofFixture();
 f.state.onLock=()=>{f.state.contacts.push({clientId:'43',normalizedValue:'+79991112233'});};
 await assert.rejects(()=>correctLegacyVisit(f.tx,actor(),linkRequest),errorCode('MATCH_IDENTITY_DRIFT'));
 assert.equal(f.updates(),0);
 assert.equal(f.audit.length,0);
});

test('WF-34 shared-phone proof matches normalized source and target names without requiring a CRM contact',async()=>{
 for(const tenant of sourceTenants){
  const base=linkRequestFor(tenant),request={...base,matchEvidence:{...base.matchEvidence,
   evidence:'EXACT_PHONE_AND_NAME',matchNameTokens:['иван','иванов']}};
  const valid=proofFixture(tenant);valid.state.contacts=[];
  valid.archive.values.source_visit_json=[JSON.stringify({phone:'8 (999) 111-22-33',client_name:'Иван Иванов'})];
  assert.equal((await correctLegacyVisit(valid.tx,actor(),request)).legacyVisit.effective_client_id,'42');
  assert.ok(!valid.steps.includes('contacts'));
  for(const mutate of [
   f=>{f.client.values.full_name=['Другой Иванов'];},
   f=>{f.archive.values.source_visit_json=[JSON.stringify({phone:'8 (999) 111-22-33',client_name:'Иван Петров'})];},
   f=>{f.archive.values.client_name=['Иван Петров'];},
  ]){
   const f=proofFixture(tenant);f.state.contacts=[];mutate(f);
   await assert.rejects(()=>correctLegacyVisit(f.tx,actor(),request),errorCode('MATCH_IDENTITY_DRIFT'));
   assert.equal(f.updates(),0);
   assert.equal(f.audit.length,0);
  }
 }
});

test('archive date range, sort and confirmed client filter are all in SQL before cursor pagination',()=>{
 const tx={registry:{namespaceID:'1'},module:handle=>({moduleID:handle==='legacy_visits'?'10':'11',table:'archive_rows',definition:definitions[handle]})};
 const query=parseReadQuery('legacy_visits',new URLSearchParams({pagination:'cursor',sort:'starts_at_local',limit:'1','from.visit_date_local':'2026-10-01','to.visit_date_local':'2026-10-03'}));
 const built=buildReadQuery(tx,actor(),'legacy_visits',query);
 assert.match(built.sql,/operator_correction_json/);
 assert.match(built.sql,/startsAtLocal/);
 assert.match(built.sql,/ORDER BY .*startsAtLocal/);
 assert.ok(!/OFFSET|count\(\*\)/i.test(built.sql));
 const filter=buildReadQuery(tx,actor(),'legacy_visits',{...query,clientSourceKeys:[],confirmedClientId:'42'});
 assert.match(filter.sql,/client_source_key.* OR .*clientId/s);
 assert.ok(filter.args.includes('42'));
 const status=buildReadQuery(tx,actor(),'legacy_visits',parseReadQuery('legacy_visits',new URLSearchParams({'filter.status':'Клиент пришёл',sort:'status',pagination:'cursor',limit:'1'})));
 assert.match(status.sql,/operator_correction_json.*'status'/s);
 assert.ok(status.args.includes('Клиент пришёл'));
});

test('PostgreSQL effective archive date and confirmed link paginate without losing rows',{skip:process.env.EPILANIYA_LIVE_TESTS!=='1'},async()=>{
 const db=new Database(),client=await db.pool.connect();
 try{
  await client.query('BEGIN');
  await client.query('CREATE TEMP TABLE legacy_correction_test (id bigint,rel_module bigint,rel_namespace bigint,revision integer,meta jsonb,owned_by bigint,updated_by bigint,created_at timestamptz,updated_at timestamptz,deleted_at timestamptz,"values" jsonb) ON COMMIT DROP');
  const registry={namespaceID:'1',modules:Object.fromEntries(['legacy_visits','clients','external_ids'].map((handle,index)=>[handle,{moduleID:String(index+10),table:'legacy_correction_test'}]))};
  const tx=new Transaction(client,registry,{actorId:'7',networkId:'1'});
  const insert=async(handle,id,data,branches=['10'])=>tx.query('INSERT INTO legacy_correction_test(id,rel_module,rel_namespace,revision,meta,owned_by,created_at,"values") VALUES ($1,$2,1,1,$3,7,now(),$4)',[id,registry.modules[handle].moduleID,JSON.stringify({epilaniyaBranchIds:branches}),JSON.stringify(encode(handle,data))]);
  await insert('clients','42',{network_id:'1',full_name:'TEST клиент'},[]);
  await insert('clients','43',{network_id:'1',full_name:'TEST другой клиент'},[]);
  const rows=[
   ['100','2026-09-25T12:00:00','2026-10-02T12:00:00',null],
   ['101','2026-10-01T09:00:00',null,'a'.repeat(64)],
   ['102','2026-09-26T12:00:00','2026-10-01T09:00:00',null],
   ['103','2026-10-03T12:00:00','2026-09-27T12:00:00',null],
   ['104','2026-10-02T08:00:00',null,null],
   ['105','2026-10-04T12:00:00','2026-10-04T12:00:00','a'.repeat(64)],
  ];
  for(const [id,raw,override,key] of rows)await insert('legacy_visits',id,{...source,source_key:id.padStart(64,'0'),starts_at_local:raw,visit_date_local:raw.slice(0,10),client_source_key:key,review_state:key?'client_candidate':'needs_review',operator_correction_json:override?{startsAtLocal:override,...(id==='102'?{clientId:'42',status:'Клиент пришёл'}:id==='105'?{clientId:'43'}:{})}:undefined});
  await insert('external_ids','500',{network_id:'1',source_system:'test',source_tenant:'test',entity_kind:'clients',external_id:'a'.repeat(64),target_module:'clients',target_record_id:'42'},[]);
  const range={'from.visit_date_local':'2026-10-01','to.visit_date_local':'2026-10-03',sort:'starts_at_local',pagination:'cursor',limit:'1'};
  let cursor=null;const seen=[];
  do{
   const page=await readRecords(tx,actor(),'legacy_visits',new URLSearchParams({...range,...(cursor?{cursor}:{})}));
   seen.push(...page.records.map(row=>[row.recordID,row.effective_visit_date_local]));
   cursor=page.nextCursor;
  }while(cursor);
  assert.deepEqual(seen,[['101','2026-10-01'],['102','2026-10-01'],['104','2026-10-02'],['100','2026-10-02']]);
  const effectiveStatus=await readRecords(tx,actor(),'legacy_visits',new URLSearchParams({'filter.status':'Клиент пришёл',limit:'1'}));
  assert.equal(effectiveStatus.total,1);
  assert.equal(effectiveStatus.records[0].recordID,'102');
  assert.equal(effectiveStatus.records[0].status,'Исходный статус');
  assert.equal(effectiveStatus.records[0].effective_status,'Клиент пришёл');
  const sourceStatus=await readRecords(tx,actor(),'legacy_visits',new URLSearchParams({'filter.status':'Исходный статус',limit:'1'}));
  assert.equal(sourceStatus.total,5);
  const linked=await readRecords(tx,actor(),'legacy_visits',new URLSearchParams({'filter.client_candidate_id':'42',pagination:'cursor',limit:'1'}));
  assert.equal(linked.records[0].recordID,'101');
  assert.ok(linked.nextCursor);
  const next=await readRecords(tx,actor(),'legacy_visits',new URLSearchParams({'filter.client_candidate_id':'42',pagination:'cursor',limit:'1',cursor:linked.nextCursor}));
  assert.equal(next.records[0].recordID,'102');
  assert.equal(next.records[0].effective_client_id,'42');
  assert.equal(next.nextCursor,null);
  const reassigned=await readRecords(tx,actor(),'legacy_visits',new URLSearchParams({'filter.client_candidate_id':'43',pagination:'cursor',limit:'1'}));
  assert.deepEqual(reassigned.records.map(row=>row.recordID),['105']);
  assert.equal(reassigned.records[0].effective_client_id,'43');
  assert.equal(reassigned.nextCursor,null);
  await insert('external_ids','501',{network_id:'1',source_system:'test',source_tenant:'test',entity_kind:'clients',external_id:'a'.repeat(64),target_module:'clients',target_record_id:'43'},[]);
  const ambiguous=await readRecords(tx,actor(),'legacy_visits',new URLSearchParams({'filter.client_candidate_id':'42',pagination:'cursor',limit:'10'}));
  assert.deepEqual(ambiguous.records.map(row=>row.recordID),['102']);
  await tx.query('UPDATE legacy_correction_test SET meta=$1::jsonb WHERE id=42',[JSON.stringify({epilaniyaBranchIds:['20']})]);
  const hidden=await readRecords(tx,actor(),'legacy_visits',new URLSearchParams({ids:'102'}));
  assert.equal(hidden.records[0].effective_client_id,null);
  assert.ok(!Object.hasOwn(hidden.records[0].operator_correction_json,'clientId'));
  const before=(await tx.query('SELECT "values",revision FROM legacy_correction_test WHERE id=100')).rows[0];
  const audit=[];tx.audit=async(...args)=>audit.push(args);
  const corrected=await correctLegacyVisit(tx,actor(),{networkId:'1',legacyVisitId:'100',expectedRevision:1,reason:'TEST сверка статуса',patch:{status:'Исправлен'}});
  const after=(await tx.query('SELECT "values",revision FROM legacy_correction_test WHERE id=100')).rows[0];
  assert.deepEqual(Object.fromEntries(Object.entries(after.values).filter(([name])=>name!=='operator_correction_json')),Object.fromEntries(Object.entries(before.values).filter(([name])=>name!=='operator_correction_json')));
  assert.equal(after.revision,2);
  assert.equal(corrected.legacyVisit.status,'Исходный статус');
  assert.equal(corrected.legacyVisit.effective_status,'Исправлен');
  assert.equal(audit.length,1);
  await assert.rejects(()=>correctLegacyVisit(tx,actor(),{networkId:'1',legacyVisitId:'100',expectedRevision:1,reason:'TEST повтор',patch:{status:'Иной'}}),errorCode('REVISION_CONFLICT'));
 }finally{await client.query('ROLLBACK');client.release();await db.close();}
});
