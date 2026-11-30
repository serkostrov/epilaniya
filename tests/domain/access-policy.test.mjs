import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {definitions} from '../../modules/domain/config.mjs';
import {emptyAccess,validateAccess,decodeAccess,mergeAccess} from '../../modules/domain/access/access-policy.mjs';
import {readPolicy,authorizeEdit,authorizeRetailItemCreate,authorizeRetailItemPatch,filterRecords,requireRecord} from '../../modules/domain/access/auth.mjs';
import {operationPermission,requireOperationPermission} from '../../modules/domain/access/operation-permissions.mjs';

const access=(overrides={})=>({readableModules:[],editableModules:[],operations:[],allBranches:false,ownEmployeeOnly:false,allEmployees:false,...overrides});
const actor=(overrides={},extra={})=>({id:'7',networkId:'1',employeeId:'99',branches:['10'],roles:['arbitrary-business-role'],access:access(overrides),superuser:false,...extra});
const errorCode=code=>error=>error?.code===code;
const record=(overrides={})=>({recordID:'r-1',network_id:'1',branch_id:'10',...overrides});

test('validateAccess canonicalizes valid labels and rejects malformed policy combinations',()=>{
 const valid=validateAccess({readableModules:['sales_tasks','clients','clients'],editableModules:['clients'],operations:['manual_price'],allBranches:true,ownEmployeeOnly:false,allEmployees:false});
 assert.deepEqual(valid,{readableModules:['clients','sales_tasks'],editableModules:['clients'],operations:['manual_price'],allBranches:true,ownEmployeeOnly:false,allEmployees:false});
 for(const invalid of [
  {...valid,readableModules:['unknown-module']},
  {...valid,editableModules:['employees']},
  {...valid,operations:['unknown-operation']},
  {...valid,ownEmployeeOnly:true,allEmployees:true},
  {...valid,allBranches:'true'},
  {...valid,operations:null},
 ])assert.throws(()=>validateAccess(invalid),errorCode('INVALID_ACCESS'));
 assert.throws(()=>validateAccess({...valid,editableModules:['sales_tasks'],readableModules:['clients']}),errorCode('ACCESS_READ_REQUIRED'));
});

test('decodeAccess fails closed for malformed JSON and malformed policy fields',()=>{
 const valid={readableModules:['clients'],editableModules:['clients'],operations:['manual_price'],allBranches:false,ownEmployeeOnly:false,allEmployees:false};
 assert.deepEqual(decodeAccess(JSON.stringify(valid)),validateAccess(valid));
 for(const raw of [null,'not-json',[],JSON.stringify({...valid,editableModules:['employees']}),JSON.stringify({...valid,operations:['unknown']}),JSON.stringify({...valid,ownEmployeeOnly:true,allEmployees:true})])assert.deepEqual(decodeAccess(raw),emptyAccess());
});

test('mergeAccess is additive across roles and allEmployees overrides ownEmployeeOnly',()=>{
 const merged=mergeAccess([
  access({readableModules:['clients'],editableModules:['clients'],operations:['personal_discount'],ownEmployeeOnly:true}),
  access({readableModules:['sales_tasks'],editableModules:['sales_tasks'],operations:['manual_price'],allBranches:true,allEmployees:true}),
 ]);
 assert.deepEqual(merged,{readableModules:['clients','sales_tasks'],editableModules:['clients','sales_tasks'],operations:['manual_price','personal_discount'],allBranches:true,ownEmployeeOnly:true,allEmployees:true});
 const current=actor(merged);
 assert.equal(readPolicy(current,'clients').ownEmployeeOnly,false);
 assert.equal(readPolicy(current,'clients').unrestrictedBranches,true);
 assert.doesNotThrow(()=>authorizeEdit(current,'clients',{}));
 assert.equal(operationPermission(current,'manual_price'),true);
});

test('role names do not grant access without the corresponding access label',()=>{
 const named=actor({}, {roles:['owner','epilaniya-owner']});
 assert.throws(()=>readPolicy(named,'clients'),errorCode('ROLE_FORBIDDEN'));
 assert.throws(()=>authorizeEdit(named,'clients',{}),errorCode('ROLE_FORBIDDEN'));
 assert.equal(operationPermission(named,'manual_price'),false);
 assert.throws(()=>requireOperationPermission(named,'manual_price'),errorCode('ROLE_FORBIDDEN'));
});

test('employee read stays own-only with allBranches and expands only with allEmployees',()=>{
 const rows=[record({recordID:'99'}),record({recordID:'98',employee_id:'98'})];
 const branchWide=actor({readableModules:['employees'],allBranches:true,ownEmployeeOnly:true});
 assert.equal(readPolicy(branchWide,'employees').unrestrictedBranches,true);
 assert.equal(readPolicy(branchWide,'employees').ownEmployeeOnly,true);
 assert.deepEqual(filterRecords(branchWide,'employees',rows).map(row=>row.recordID),['99']);

 const allEmployees=actor({readableModules:['employees'],allBranches:false,ownEmployeeOnly:true,allEmployees:true});
 assert.equal(readPolicy(allEmployees,'employees').ownEmployeeOnly,false);
 assert.deepEqual(filterRecords(allEmployees,'employees',rows).map(row=>row.recordID),['99','98']);

 const implicitOwn=actor({readableModules:['employee_branches']});
 assert.equal(readPolicy(implicitOwn,'employee_branches').ownEmployeeOnly,true);
});

test('allBranches does not expand requireRecord beyond the current network',()=>{
 const branchWide=actor({allBranches:true,readableModules:['clients']});
 assert.doesNotThrow(()=>requireRecord(branchWide,record({branch_id:'outside-current-branch'})));
 assert.throws(()=>requireRecord(branchWide,record({network_id:'2',branch_id:'10'})),errorCode('NETWORK_FORBIDDEN'));
});

test('network configuration record is editable only in the selected network',()=>{
 const owner=actor({allBranches:true});
 assert.doesNotThrow(()=>requireRecord(owner,{recordID:'1',module:'networks',active:false}));
 assert.throws(()=>requireRecord(owner,{recordID:'2',module:'networks',active:false}),errorCode('NETWORK_FORBIDDEN'));
});

for(const role of ['manager','administrator'])test(`${role} provisioning template covers every branch in the active network, not another network`,()=>{
 const defaults=JSON.parse(fs.readFileSync(new URL('../../config/design/access-defaults.json',import.meta.url),'utf8'));
 const policy=validateAccess(defaults[`epilaniya-${role}`]);
 assert.equal(policy.allBranches,true);
 const manager=actor(policy);
 assert.deepEqual(manager.branches,['10']);
 assert.equal(readPolicy(manager,'visits').unrestrictedBranches,true);
 const rows=['10','20','30','40'].map(branch_id=>record({recordID:`visit-${branch_id}`,branch_id}));
 rows.push(record({recordID:'other-network',network_id:'2',branch_id:'10'}));
 assert.deepEqual(filterRecords(manager,'visits',rows).map(row=>row.recordID),['visit-10','visit-20','visit-30','visit-40']);
 assert.doesNotThrow(()=>requireRecord(manager,rows[3]));
 assert.throws(()=>requireRecord(manager,rows[4]),errorCode('NETWORK_FORBIDDEN'));
});

test('authorizeEdit keeps the access label editable/readable contract and finer operations',()=>{
 const manager=actor({readableModules:['clients'],editableModules:['clients'],operations:['personal_discount']});
 assert.equal(definitions.clients.write_mode,'crud');
 assert.doesNotThrow(()=>authorizeEdit(manager,'clients',{}));
 assert.doesNotThrow(()=>authorizeEdit(manager,'clients',{personal_discount_bps:'1000'}));
 assert.equal(operationPermission(manager,'personal_discount'),true);
 const withoutOperation=actor({readableModules:['clients'],editableModules:['clients']});
 assert.throws(()=>authorizeEdit(withoutOperation,'clients',{personal_discount_bps:'1000'}),errorCode('ROLE_FORBIDDEN'));
});

test('retail PATCH needs every current branch and cannot broaden visibility',()=>{
 const scoped=actor({readableModules:['retail_items'],editableModules:['retail_items']},{branches:['10','11']});
 const item=(branch_ids,network_id='1')=>({recordID:'500',module:'retail_items',network_id,branch_ids,_branchIds:[]});
 assert.doesNotThrow(()=>authorizeEdit(scoped,'retail_items',{name:'Updated'}));
 assert.doesNotThrow(()=>authorizeRetailItemPatch(scoped,item(['10']),{name:'Updated'}));
 assert.doesNotThrow(()=>authorizeRetailItemPatch(scoped,item(['10','11']),{branch_ids:['10']}));
 for(const current of [item(['20']),item(['10','20']),item([]),item(undefined)])
  assert.throws(()=>authorizeRetailItemPatch(scoped,current,{name:'Updated'}),errorCode('BRANCH_FORBIDDEN'));
 for(const branch_ids of [[],null,['20'],['10','20'],['10','11']])
  assert.throws(()=>authorizeRetailItemPatch(scoped,item(['10']),{branch_ids}),errorCode('BRANCH_FORBIDDEN'));
 assert.throws(()=>authorizeRetailItemPatch(scoped,item(['10'],'2'),{name:'Updated'}),errorCode('NETWORK_FORBIDDEN'));
 const networkWide=actor({readableModules:['retail_items'],editableModules:['retail_items'],allBranches:true},{branches:[]});
 assert.doesNotThrow(()=>authorizeRetailItemPatch(networkWide,item(['20']),{branch_ids:['10','20']}));
 assert.doesNotThrow(()=>authorizeRetailItemPatch(networkWide,item([]),{name:'Updated'}));
 assert.throws(()=>authorizeRetailItemPatch(networkWide,item(['20'],'2'),{name:'Updated'}),errorCode('NETWORK_FORBIDDEN'));
});

test('retail create requires branch-limited editors to choose only assigned branches',()=>{
 const scoped=actor({readableModules:['retail_items'],editableModules:['retail_items']},{branches:['10','11']});
 for(const branch_ids of [['10'],['10','11']])
  assert.doesNotThrow(()=>authorizeRetailItemCreate(scoped,{branch_ids}));
 for(const branch_ids of [undefined,null,[],['20'],['10','20']])
  assert.throws(()=>authorizeRetailItemCreate(scoped,{branch_ids}),errorCode('BRANCH_FORBIDDEN'));
 const networkWide=actor({readableModules:['retail_items'],editableModules:['retail_items'],allBranches:true},{branches:[]});
 assert.doesNotThrow(()=>authorizeRetailItemCreate(networkWide,{branch_ids:[]}));
 assert.doesNotThrow(()=>authorizeRetailItemCreate(networkWide,{branch_ids:['20']}));
});
