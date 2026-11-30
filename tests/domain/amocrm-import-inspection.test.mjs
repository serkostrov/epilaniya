import test from 'node:test';
import assert from 'node:assert/strict';
import {inspectImportRows} from '../../modules/domain/operations/operations.mjs';

const fileHash='a'.repeat(64),rowHash='b'.repeat(64);
const data=()=>({client_id:'11',branch_id:'12',stage_id:'13',source_id:'14',origin:'import',
 source_system:'amocrm',source_tenant:'epilaniya:amocrm:main',source_record_id:'500',
 source_pipeline:'База клиентов',source_stage:'Взят в работу',source_channel_raw:'',source_company_yclients_id:'710247',
 source_created_at_local:'2026-09-25T10:20:30',source_updated_at_local:'2026-09-25T11:20:30',
 source_file_sha256:fileHash,source_csv_record_ordinal:'2',source_row_sha256:rowHash});
const row=()=>({module:'leads',externalId:'500',data:data()});

function fixture(){
 const refs={
  'clients:11':{recordID:'11',network_id:'100',active:true},
  'branches:12':{recordID:'12',network_id:'100',active:true,code:'YC-710247'},
  'lifecycle_states:13':{recordID:'13',network_id:'100',active:true,entity_kind:'lead',name:'Взят в работу'},
  'channels:14':{recordID:'14',network_id:'100',active:true,code:'amocrm_import'},
 };
 const tx={networkId:'100',module:handle=>({uniqueKeys:handle==='leads'
  ?[['network_id','source_system','source_tenant','source_record_id']]:[]}),
  validate:async()=>{},get:async(handle,id)=>refs[`${handle}:${id}`],
  list:async()=>[]};
 const actor={networkId:'100',superuser:true,branches:[],access:{allBranches:true}};
 const request={sourceSystem:'amocrm',sourceTenant:'epilaniya:amocrm:main',checksums:{'77':fileHash},records:[row()]};
 return{tx,actor,request,refs};
}

test('amo lead preview accepts only exact source stage, branch and current references',async()=>{
 const f=fixture();
 assert.deepEqual((await inspectImportRows(f.tx,f.actor,f.request)).issues,[]);
 f.refs['lifecycle_states:13'].name='Новая';
 assert.equal((await inspectImportRows(f.tx,f.actor,f.request)).issues[0].code,'AMO_STAGE_MAPPING_MISMATCH');
 f.refs['lifecycle_states:13'].name='Взят в работу';
 f.refs['branches:12'].code='YC-641454';
 assert.equal((await inspectImportRows(f.tx,f.actor,f.request)).issues[0].code,'AMO_BRANCH_MAPPING_MISMATCH');
 f.refs['branches:12'].code='YC-710247';
  f.refs['clients:11'].active=false;
  assert.equal((await inspectImportRows(f.tx,f.actor,f.request)).issues[0].code,'AMO_CLIENT_NOT_ACTIVE');
  f.refs['clients:11'].active=true;
  f.refs['channels:14'].code='other';
  assert.equal((await inspectImportRows(f.tx,f.actor,f.request)).issues[0].code,'AMO_CHANNEL_INVALID');
});

test('amo lead preview binds exact external ID and source file/row provenance',async()=>{
 const f=fixture();
 f.request.records[0].data.source_record_id='501';
 assert.equal((await inspectImportRows(f.tx,f.actor,f.request)).issues[0].code,'AMO_LEAD_ID_MISMATCH');
 f.request.records[0].data.source_record_id='500';
 f.request.checksums={'77':'c'.repeat(64)};
 assert.equal((await inspectImportRows(f.tx,f.actor,f.request)).issues[0].code,'AMO_SOURCE_PROVENANCE_INVALID');
 f.request.checksums={'77':fileHash};
 f.request.records[0].data.source_csv_record_ordinal='1';
 assert.equal((await inspectImportRows(f.tx,f.actor,f.request)).issues[0].code,'AMO_CSV_RECORD_ORDINAL_INVALID');
 f.request.records[0].data.source_csv_record_ordinal='2';
 f.request.records[0].data.source_updated_at_local='2026-09-25T09:20:30';
 assert.equal((await inspectImportRows(f.tx,f.actor,f.request)).issues[0].code,'AMO_SOURCE_LOCAL_TIME_INVALID');
});

test('amo lead import is idempotent only for identical mapped fields',async()=>{
 const f=fixture();
 const saved={recordID:'80',network_id:'100',revision:3,...f.request.records[0].data};
 f.tx.get=async(handle,id)=>handle==='leads'&&id==='80'?saved:f.refs[`${handle}:${id}`];
 f.tx.list=async(handle)=>handle==='external_ids'
  ?[{source_system:'amocrm',source_tenant:'epilaniya:amocrm:main',entity_kind:'leads',external_id:'500',
     target_module:'leads',target_record_id:'80'}]:[];
 assert.deepEqual((await inspectImportRows(f.tx,f.actor,f.request)).state,
  [{kind:'mapped',id:'80',revision:3}]);
 delete saved.source_channel_raw; // Native encoding omits an empty optional field.
 assert.deepEqual((await inspectImportRows(f.tx,f.actor,f.request)).issues,[]);
 saved.source_stage='Неразобранное';
 assert.equal((await inspectImportRows(f.tx,f.actor,f.request)).issues[0].code,'EXTERNAL_ID_COLLISION');
});

test('lead packet under another source system is rejected',async()=>{
 const f=fixture();f.request.sourceSystem='yclients';
 assert.equal((await inspectImportRows(f.tx,f.actor,f.request)).issues[0].code,'AMO_SOURCE_CONTEXT_MISMATCH');
 f.request.sourceSystem='amocrm';f.request.sourceTenant='other-amo-account';
 f.request.records[0].data.source_tenant='other-amo-account';
 assert.equal((await inspectImportRows(f.tx,f.actor,f.request)).issues[0].code,'AMO_SOURCE_CONTEXT_MISMATCH');
});
