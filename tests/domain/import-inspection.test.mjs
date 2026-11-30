import test from 'node:test';
import assert from 'node:assert/strict';
import {inspectImportRows} from '../../modules/domain/operations/operations.mjs';

function fixture({mappings=[],targets={},natural=[]}={}){
 const tx={
  networkId:'100',
  module:handle=>({uniqueKeys:handle==='branches'?[['network_id','code']]:handle==='service_offers'?[['service_id','branch_id']]:handle==='legacy_visits'?[['network_id','source_key'],['network_id','branch_id','logical_candidate_key']]:[]}),
  validate:async()=>{},
  get:async(_handle,id)=>targets[id]??null,
  list:async(handle,{where})=>handle==='external_ids'
   ?mappings.filter(row=>Object.entries(where).every(([key,value])=>row[key]===value))
   :natural.filter(row=>row.module===handle&&Object.entries(where).every(([key,value])=>row[key]===value)),
 };
 const actor={superuser:true,branches:[],access:{allBranches:true}};
 const request={sourceSystem:'test',sourceTenant:'tenant-a',records:[]};
 return{tx,actor,request};
}

const branch=(externalId,code='source-branch')=>({module:'branches',externalId,data:{code,name:'TEST branch',city_id:'9',address:'TEST address',timezone:'UTC',opening_hours_json:{},active:false}});

test('import preview rejects repeated external and natural keys within a batch',async()=>{
 const {tx,actor,request}=fixture();
 request.records=[branch('1'),branch('1'),branch('2')];
 const result=await inspectImportRows(tx,actor,request);
 assert.deepEqual(result.issues.map(issue=>issue.code),['DUPLICATE_EXTERNAL_ID','DUPLICATE_NATURAL_KEY']);
 assert.equal(result.state[0].kind,'new');
});

test('existing external ID is skipped only when target fields still match',async()=>{
 const row=branch('1');
 const link={source_system:'test',source_tenant:'tenant-a',entity_kind:'branches',external_id:'1',target_module:'branches',target_record_id:'50'};
 const matching=fixture({mappings:[link],targets:{50:{recordID:'50',revision:3,...row.data}}});
 matching.request.records=[row];
 const okay=await inspectImportRows(matching.tx,matching.actor,matching.request);
 assert.deepEqual(okay.issues,[]);
 assert.deepEqual(okay.state,[{kind:'mapped',id:'50',revision:3}]);
 matching.tx.get=async()=>({recordID:'50',revision:4,...row.data,name:'changed'});
 const changed=await inspectImportRows(matching.tx,matching.actor,matching.request);
 assert.equal(changed.issues[0].code,'EXTERNAL_ID_COLLISION');
 assert.equal(changed.state[0].revision,4);
});

test('unmapped natural-key collision and forbidden branch offer fail closed',async()=>{
 const existing=fixture({natural:[{module:'branches',recordID:'60',revision:2,code:'source-branch'}]});
 existing.request.records=[branch('1')];
 assert.equal((await inspectImportRows(existing.tx,existing.actor,existing.request)).issues[0].code,'NATURAL_KEY_COLLISION');
 const scoped=fixture();scoped.actor={superuser:false,branches:['7'],access:{allBranches:false}};
 scoped.request.records=[{module:'service_offers',externalId:'1',data:{service_id:'8',branch_id:'9',active:false,online_available:false}}];
 assert.equal((await inspectImportRows(scoped.tx,scoped.actor,scoped.request)).issues[0].code,'BRANCH_FORBIDDEN');
});

const legacyVisit=(sourceKey='a'.repeat(64),candidate='b'.repeat(64))=>({module:'legacy_visits',externalId:sourceKey,data:{
 branch_id:'7',source_key:sourceKey,source_file_sha256:'c'.repeat(64),source_row_start:'3',source_row_end:'4',
 content_hash:'d'.repeat(64),logical_candidate_key:candidate,starts_at_local:'2026-09-25T12:00:00',visit_date_local:'2026-09-25',
 employee_name:'TEST мастер',client_name:'TEST клиент',status:'Ожидание',services_json:[],source_visit_json:{},
 client_source_key:'e'.repeat(64),review_state:'client_candidate',
}});

test('legacy visit preview checks source file, branch mapping and cross-export candidate collisions',async()=>{
 const f=fixture();f.request.records=[legacyVisit()];f.request.checksums={'100':'c'.repeat(64)};
 assert.deepEqual((await inspectImportRows(f.tx,f.actor,f.request)).issues,[]);
 f.request.checksums={'100':'f'.repeat(64)};
 assert.equal((await inspectImportRows(f.tx,f.actor,f.request)).issues[0].code,'LEGACY_FILE_NOT_ATTACHED');
 f.request.checksums={'100':'c'.repeat(64)};
 f.request.sourceSystem='yclients';f.request.sourceTenant='710247';
 assert.equal((await inspectImportRows(f.tx,f.actor,f.request)).issues[0].code,'LEGACY_BRANCH_MAPPING_MISMATCH');
 f.tx.list=async(handle,{where})=>handle==='external_ids'&&where.entity_kind==='branches'
  ?[{target_record_id:'7'}]:[];
 assert.deepEqual((await inspectImportRows(f.tx,f.actor,f.request)).issues,[]);
 f.request.sourceSystem='test';f.request.records=[legacyVisit(),legacyVisit('f'.repeat(64))];
 assert.equal((await inspectImportRows(f.tx,f.actor,f.request)).issues[0].code,'DUPLICATE_NATURAL_KEY');
});
