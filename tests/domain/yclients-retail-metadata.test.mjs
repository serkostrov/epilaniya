import test from 'node:test';
import assert from 'node:assert/strict';
import {definitions,ROOT} from '../../modules/domain/config.mjs';
import {decode,encode} from '../../modules/domain/store.mjs';
import {WORKFLOW_INPUT_SCHEMAS} from '../../modules/domain/contracts.mjs';
import {operationHandlers} from '../../modules/domain/operations/operations.mjs';
import {authorizeCommand,authorizeReplay} from '../../modules/domain/access/auth.mjs';
import {RETAIL_METADATA_FIELDS,supplementYclientsRetailMetadata}
 from '../../modules/domain/imports/yclients-retail-metadata.mjs';
import path from 'node:path';

const tenant='710247',networkId='1',branchId='10',itemId='20',sourceId='123';
const sourceSha='81d1228322826c1939d53c332e06a9d37cc57ab91923e3d027e54c3c008e2e19';
const metadata={source_category_tenant:tenant,source_category_id:'42',
 source_category_name:'Категория',receipt_name:'Чек',sale_unit:'шт',
 writeoff_unit:'уп',writeoff_per_sale_unit:'2',net_mass_g:'25'};
const proof={sourceProductId:sourceId,sourceExcelRow:2,metadataSha256:'a'.repeat(64),
 metadata,code:`YC-${tenant}-PRODUCT-${sourceId}`,name:'Товар',priceMinor:'12500'};
const request={networkId,mode:'preview',sourceTenant:tenant,sourceFileId:'100',
 sourceFileSha256:sourceSha,packetFileId:'101',packetFileSha256:'b'.repeat(64),
 metadataUpdates:[{retailItemId:itemId,branchId,sourceProductId:sourceId,
  sourceExcelRow:2,metadataSha256:proof.metadataSha256,expectedRevision:1}]};
const actor=(extra={})=>({id:'7',networkId,branches:[branchId],
 superuser:false,access:{readableModules:['retail_items'],editableModules:['retail_items'],
  allBranches:false},allowedActions:['WF-36'],...extra});
const errorCode=code=>error=>error.code===code;

function fixture({values={},branchCode=`YC-${tenant}`,mappingId=itemId,mappingRace=false,
 fieldIds=true,revision=1}={}){
 const baseline={network_id:networkId,code:proof.code,name:proof.name,
  price_minor:proof.priceMinor,branch_ids:[branchId],active:false,...values};
 const item={id:itemId,revision,values:encode('retail_items',baseline),
  meta:{epilaniyaBranchIds:[]},owned_by:'7'};
 const registry={namespaceID:'1',modules:{retail_items:{moduleID:'2',table:'compose_record',
  fields:fieldIds?RETAIL_METADATA_FIELDS.map((name,index)=>({name,fieldID:String(90+index),read_only:true})):[]},
  external_ids:{moduleID:'3',table:'compose_record'},
  networks:{moduleID:'4',table:'compose_record'},branches:{moduleID:'5',table:'compose_record'}}};
 const branchLink={id:'40',revision:1,values:encode('external_ids',{network_id:networkId,
  source_system:'yclients',source_tenant:tenant,entity_kind:'branches',external_id:tenant,
  target_module:'branches',target_record_id:branchId})};
 const productLink={id:'41',revision:1,values:encode('external_ids',{network_id:networkId,
  source_system:'yclients',source_tenant:tenant,entity_kind:'retail_items',external_id:sourceId,
  target_module:'retail_items',target_record_id:mappingId})};
 const calls={updated:0,audits:[],runs:[],locks:[],sql:[]};
 const tx={networkId,registry,
  module(handle){assert.ok(registry.modules[handle]);return registry.modules[handle];},
  async lock(key){calls.locks.push(key);},
  async get(handle,id){
   if(handle==='networks')return{recordID:networkId,code:'EPILANIYA_MIGRATION_20260925',active:true};
   if(handle==='branches')return{recordID:branchId,network_id:networkId,code:branchCode,active:true};
   assert.equal(handle,'retail_items');assert.equal(id,itemId);
   return decode('retail_items',item);
  },
  async list(handle,options){
   if(handle==='branches')return[{recordID:branchId}];
   assert.equal(handle,'external_ids');
   if(options.where.entity_kind==='branches')return[decode('external_ids',branchLink)];
   return[decode('external_ids',productLink)];
  },
  async validate(handle,patch,options){
   assert.equal(handle,'retail_items');assert.equal(options.system,true);
   assert.ok(Object.keys(patch).every(key=>RETAIL_METADATA_FIELDS.includes(key)));
  },
  async query(sql,args){
   calls.sql.push(sql);
   if(sql.startsWith('LOCK TABLE '))return{rows:[],rowCount:0};
   if(sql.startsWith('SELECT * FROM "compose_record"')&&sql.endsWith('FOR SHARE')){
    assert.ok(calls.sql.some(statement=>statement.startsWith('LOCK TABLE ')));
    if(args[0]===branchLink.id)return{rows:[branchLink],rowCount:1};
    if(args[0]===productLink.id)return{rows:[mappingRace?
     {...productLink,revision:productLink.revision+1}:productLink],rowCount:1};
    assert.fail('Unexpected external-ID mapping');
   }
   assert.match(sql,/^UPDATE "compose_record" SET "values"="values" \|\| \$1::jsonb/);
   assert.doesNotMatch(sql,/price_minor|active|branch_ids|stock|cost/i);
   assert.equal(Number(args[5]),item.revision);
   Object.assign(item.values,JSON.parse(args[0]));item.revision++;calls.updated++;
   return{rowCount:1,rows:[{revision:item.revision}]};
  },
  async create(handle,data){assert.equal(handle,'import_runs');calls.runs.push(data);return{recordID:'300'};},
  async audit(...args){calls.audits.push(args);},
 };
 return{tx,item,calls};
}

const options={verifySource:async()=>[proof],verifyBackup:()=>{}};
const applyRequest=(preview,revision=1)=>({...request,mode:'apply',confirm:true,
 previewHash:preview.previewHash,
 backupReference:path.join(ROOT,'.runtime/backups/20260926T161429Z'),
 metadataUpdates:request.metadataUpdates.map(row=>({...row,expectedRevision:revision}))});

test('WF-36 command supplements only metadata, audits and readbacks one source-proven item',async()=>{
 const f=fixture(),before=structuredClone(f.item.values);
 const preview=await supplementYclientsRetailMetadata(f.tx,actor(),request,options);
 assert.deepEqual([preview.verified,preview.planned,preview.applied],[1,1,0]);
 assert.equal(f.calls.updated,0);
 assert.match(f.calls.sql[0],/^LOCK TABLE "compose_record" IN SHARE ROW EXCLUSIVE MODE$/);
 assert.equal(f.calls.sql.filter(sql=>sql.endsWith('FOR SHARE')).length,2);
 const applied=await supplementYclientsRetailMetadata(f.tx,actor(),applyRequest(preview),options);
 assert.equal(applied.applied,1);assert.equal(applied.runId,'300');
 assert.equal(f.calls.updated,1);assert.equal(f.item.revision,2);
 for(const [key,value]of Object.entries(before))assert.deepEqual(f.item.values[key],value);
 assert.deepEqual(Object.keys(f.item.values).filter(key=>!Object.hasOwn(before,key)).sort(),
  Object.keys(metadata).sort());
 assert.equal(f.calls.runs.length,1);assert.equal(f.calls.audits.length,1);
 assert.equal(f.calls.audits[0][2],'source_metadata_supplement');
 assert.equal(f.calls.audits[0][4].source_file_sha256,sourceSha);
 assert.equal(f.calls.runs[0].source_checksums_json['101'],request.packetFileSha256);
 const already={...request,metadataUpdates:[{...request.metadataUpdates[0],expectedRevision:2}]};
 const repeated=await supplementYclientsRetailMetadata(f.tx,actor(),already,options);
 assert.equal(repeated.planned,0);assert.equal(repeated.skipped,1);
});

test('WF-36 rejects unprovisioned native fields, unauthorized scope, stale revision and changed source identity',async()=>{
 await assert.rejects(()=>supplementYclientsRetailMetadata(fixture({fieldIds:false}).tx,actor(),request,options),
  errorCode('RETAIL_METADATA_NOT_PROVISIONED'));
 await assert.rejects(()=>supplementYclientsRetailMetadata(fixture().tx,actor({allowedActions:[]}),request,options),
  errorCode('ROLE_FORBIDDEN'));
 await assert.rejects(()=>supplementYclientsRetailMetadata(fixture().tx,actor({branches:['11']}),request,options),
  errorCode('BRANCH_FORBIDDEN'));
 await assert.rejects(()=>supplementYclientsRetailMetadata(fixture({revision:2}).tx,actor(),request,options),
  errorCode('REVISION_CONFLICT'));
 await assert.rejects(()=>supplementYclientsRetailMetadata(fixture({branchCode:'YC-641454'}).tx,actor(),request,options),
  errorCode('RETAIL_METADATA_BRANCH_DRIFT'));
 await assert.rejects(()=>supplementYclientsRetailMetadata(fixture({mappingId:'21'}).tx,actor(),request,options),
  errorCode('RETAIL_METADATA_MAPPING_DRIFT'));
 await assert.rejects(()=>supplementYclientsRetailMetadata(fixture({mappingRace:true}).tx,actor(),request,options),
  errorCode('RETAIL_METADATA_MAPPING_DRIFT'));
 await assert.rejects(()=>supplementYclientsRetailMetadata(fixture({values:{name:'Другой'}}).tx,actor(),request,options),
  errorCode('RETAIL_METADATA_TARGET_DRIFT'));
 await assert.rejects(()=>supplementYclientsRetailMetadata(fixture({values:{source_category_id:'99'}}).tx,actor(),request,options),
  errorCode('RETAIL_METADATA_ALREADY_DIFFERS'));
 await assert.rejects(()=>supplementYclientsRetailMetadata(fixture().tx,actor(),
  {...request,metadataUpdates:[{...request.metadataUpdates[0],sourceExcelRow:3}]},options),
  errorCode('RETAIL_METADATA_SOURCE_MISMATCH'));
});

test('WF-36 stale preview cannot write; contract contains only source pointers, not cost or stock',async()=>{
 const f=fixture(),preview=await supplementYclientsRetailMetadata(f.tx,actor(),request,options);
 const bad=applyRequest({...preview,previewHash:'0'.repeat(64)});
 await assert.rejects(()=>supplementYclientsRetailMetadata(f.tx,actor(),bad,options),
  errorCode('RETAIL_METADATA_PREVIEW_CHANGED'));
 assert.equal(f.calls.updated,0);assert.equal(f.calls.runs.length,0);
 assert.equal(operationHandlers['WF-36'],supplementYclientsRetailMetadata);
 assert.doesNotThrow(()=>authorizeCommand(actor(),'WF-36'));
 assert.throws(()=>authorizeCommand(actor({allowedActions:[]}), 'WF-36'),errorCode('ROLE_FORBIDDEN'));
 const schema=WORKFLOW_INPUT_SCHEMAS['WF-36'];
 const publicFields=JSON.stringify(schema.properties.metadataUpdates);
 for(const word of ['cost','stock','priceMinor','active','metadata:'])assert.ok(!publicFields.includes(word));
 assert.equal(schema.properties.metadataUpdates.maxItems,100);
 assert.deepEqual(definitions.retail_items.fields.filter(field=>RETAIL_METADATA_FIELDS.includes(field.name))
  .map(field=>field.name),RETAIL_METADATA_FIELDS);
});

test('WF-36 receipt replay rechecks live product read/write and original branch scope',async()=>{
 const f=fixture();
 await assert.doesNotReject(authorizeReplay(f.tx,actor(),request));
 await assert.rejects(()=>authorizeReplay(f.tx,actor({branches:['11']}),request),
  errorCode('ROLE_FORBIDDEN'));
 await assert.rejects(()=>authorizeReplay(f.tx,actor({access:{readableModules:[],
  editableModules:['retail_items'],allBranches:false}}),request),errorCode('ROLE_FORBIDDEN'));
 const other=fixture({values:{branch_ids:['11']}});
 await assert.rejects(()=>authorizeReplay(other.tx,actor(),request),
  errorCode('ROLE_FORBIDDEN'));
});
