import test from 'node:test';
import assert from 'node:assert/strict';
import {definitions} from '../../modules/domain/config.mjs';
import {Transaction,encode,decode} from '../../modules/domain/store.mjs';
import {fieldsFor,filterRecords} from '../../modules/domain/access/auth.mjs';

const names=[
 'source_category_tenant','source_category_id','source_category_name',
 'receipt_name','sku','barcode','sale_unit','writeoff_unit',
 'writeoff_per_sale_unit','net_mass_g',
];
const actor=(allBranches=false)=>({
 id:'7',networkId:'1',employeeId:'99',branches:allBranches?[]:['10'],roles:[],
 access:{readableModules:['retail_items'],editableModules:['retail_items'],allBranches},
 superuser:false,
});

test('retail metadata is optional, read-only in domain schema, and never an ordinary PATCH value',async()=>{
 const retail=definitions.retail_items;
 const fields=retail.fields.filter(field=>names.includes(field.name));
 assert.deepEqual(fields.map(field=>field.name),names);
 assert.ok(fields.every(field=>field.read_only&&!field.required));
 assert.ok(fieldsFor(actor(),retail).filter(field=>names.includes(field.name)).every(field=>field.read_only));
 const tx=new Transaction(null,{namespaceID:'1',modules:{retail_items:{moduleID:'2',table:'compose_record'}}});
 for(const field of fields)await assert.rejects(
  tx.validate('retail_items',{[field.name]:field.logical_type==='N'?'25':field.logical_type==='Q'?'2':'synthetic'},{partial:true,system:false}),
  error=>error?.code==='READ_ONLY_FIELD',
 );
 await assert.doesNotReject(tx.validate('retail_items',{receipt_name:'Synthetic label',writeoff_per_sale_unit:'2',net_mass_g:'25'},{partial:true,system:true}));
});

test('encoded retail metadata round-trips without relaxing network and branch reads',()=>{
 const metadata={source_category_tenant:'641454',source_category_id:'42',receipt_name:'Synthetic label',writeoff_per_sale_unit:'2',net_mass_g:'25'};
 const row={id:'20',revision:1,values:encode('retail_items',{network_id:'1',branch_ids:['20'],...metadata}),meta:{epilaniyaBranchIds:[]}};
 const hidden=decode('retail_items',row);
 assert.equal(hidden.receipt_name,'Synthetic label');
 assert.equal(hidden.writeoff_per_sale_unit,'2');
 assert.deepEqual(filterRecords(actor(),'retail_items',[hidden]),[]);
 const visible=decode('retail_items',{...row,values:{...row.values,branch_ids:['10']}});
 assert.equal(filterRecords(actor(),'retail_items',[visible])[0].receipt_name,'Synthetic label');
 assert.equal(filterRecords(actor(true),'retail_items',[hidden])[0].source_category_id,'42');
 const otherNetwork={...visible,network_id:'2'};
 assert.deepEqual(filterRecords(actor(true),'retail_items',[otherNetwork]),[]);
});
