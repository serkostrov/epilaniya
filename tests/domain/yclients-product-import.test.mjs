import test from 'node:test';
import assert from 'node:assert/strict';
import {verifyYclientsRetailBranch} from '../../modules/domain/imports/yclients-product-import.mjs';

const networkId='515236727552475137';
const actor={superuser:true,branches:[]};
const confirmedBranches=[
 {tenant:'641454',branchId:'1001'},
 {tenant:'705004',branchId:'1002'},
 {tenant:'710247',branchId:'1003'},
 {tenant:'1039752',branchId:'1004'}
];
const requestFor=(tenant,branchId)=>({sourceSystem:'yclients',sourceTenant:tenant,records:[
 {module:'retail_items',externalId:'123',data:{branch_ids:[branchId]}}
]});

function fixture({tenant='710247',branchId='1003',networkActive=true,
 branchCode=`YC-${tenant}`,branchNetworkId=networkId,branchActive=true,
 mappings=null,listedBranches=null}={}){
 const calls=[],listQueries=[];
 const tx={networkId,calls,listQueries,
  module(handle){return{table:handle==='external_ids'?'epilaniya_external_ids':'compose_record'};},
  async query(sql){calls.push(`lock:${sql}`);return{rows:[]};},
  async get(handle,id){calls.push(`get:${handle}:${id}`);return handle==='networks'
   ?{recordID:networkId,code:'EPILANIYA_MIGRATION_20260925',active:networkActive}
   :{recordID:branchId,network_id:branchNetworkId,code:branchCode,active:branchActive};},
  async list(handle,options){calls.push(`list:${handle}`);listQueries.push({handle,...options});return handle==='branches'
   ?listedBranches??[{recordID:branchId}]
   :mappings??[{target_module:'branches',target_record_id:branchId}];}
 };
 return tx;
}

test('WF-27 YCLIENTS product proof checks each confirmed tenant under the same sorted lock',async()=>{
 for(const {tenant,branchId} of confirmedBranches){
  const tx=fixture({tenant,branchId});
  await verifyYclientsRetailBranch(tx,actor,requestFor(tenant,branchId));
  assert.deepEqual(tx.calls,[
   'lock:LOCK TABLE "compose_record", "epilaniya_external_ids" IN SHARE MODE',
   `get:networks:${networkId}`,`get:branches:${branchId}`,
   'list:branches','list:external_ids'
  ]);
  assert.deepEqual(tx.listQueries,[
   {handle:'branches',where:{code:`YC-${tenant}`},limit:2},
   {handle:'external_ids',where:{source_system:'yclients',entity_kind:'branches',external_id:tenant},limit:2}
  ]);
 }
});

test('WF-27 YCLIENTS product proof rejects network, branch and mapping drift',async()=>{
 const request=requestFor('705004','1002');
 for(const options of [
  {networkActive:false},
  {branchActive:false},
  {branchNetworkId:'999'},
  {branchCode:'YC-710247'},
  {listedBranches:[{recordID:'999'}]},
  {mappings:[{target_module:'branches',target_record_id:'999'}]},
  {mappings:[
   {target_module:'branches',target_record_id:'1002'},
   {target_module:'branches',target_record_id:'999'}
  ]}
 ])await assert.rejects(
  verifyYclientsRetailBranch(fixture({tenant:'705004',branchId:'1002',...options}),actor,request),
  {code:'PRODUCT_BRANCH_IDENTITY_DRIFT'});
});

test('WF-27 YCLIENTS product proof rejects mixed branches in each tenant packet',async()=>{
 for(const {tenant,branchId} of confirmedBranches){
  const tx=fixture({tenant,branchId}),request=requestFor(tenant,branchId);
  await assert.rejects(verifyYclientsRetailBranch(tx,actor,{...request,records:[
   ...request.records,{module:'retail_items',externalId:'124',data:{branch_ids:['999']}}
  ]}),{code:'PRODUCT_BRANCH_INVALID'});
  assert.equal(tx.calls.length,1);
 }
});

test('WF-27 YCLIENTS product proof rejects unknown tenant before taking table locks',async()=>{
 const tx=fixture();
 await assert.rejects(verifyYclientsRetailBranch(tx,actor,requestFor('999999','1003')),
  {code:'PRODUCT_SOURCE_TENANT_INVALID'});
 assert.deepEqual(tx.calls,[]);
});

test('WF-27 YCLIENTS product proof requires actor access to packet branch',async()=>{
 const tx=fixture({tenant:'641454',branchId:'1001'});
 await assert.rejects(verifyYclientsRetailBranch(tx,{superuser:false,branches:['1002']},
  requestFor('641454','1001')),{code:'BRANCH_FORBIDDEN'});
 assert.deepEqual(tx.calls,[
  'lock:LOCK TABLE "compose_record", "epilaniya_external_ids" IN SHARE MODE'
 ]);
});
