import assert from 'node:assert/strict';
import test from 'node:test';
import {postSale} from '../../modules/domain/finance/finance.mjs';
import {staffAccess} from '../../modules/domain/operations/operations.mjs';

function saleState(){
 const records={
  clients:[{recordID:'5',active:true}],
  branches:[{recordID:'2',network_id:'1',timezone:'Europe/Volgograd'}],
  employees:[{recordID:'7',status:'active'}],
  employee_branches:[{employee_id:'7',branch_id:'2',active:true,valid_from:'2026-09-28',valid_to:'2026-09-28'}],
  sales_policies:[{recordID:'10',publication_state:'published',effective_from:'2020-01-01T00:00:00Z',block_new_sale_on_network_debt:false}],
  accounting_policies:[{recordID:'11',publication_state:'published',effective_from:'2020-01-01T00:00:00Z'}],
 };
 return{
  networkId:'1',writes:[],
  async lock(){},
  async get(handle,id){
   const row=records[handle]?.find(item=>item.recordID===String(id));
   if(!row)throw new Error(`Unexpected get ${handle}/${id}`);
   return row;
  },
  async list(handle,{where={}}={}){
   return(records[handle]??[]).filter(row=>Object.entries(where).every(([key,value])=>String(row[key])===String(value)));
  },
  async create(handle){this.writes.push(handle);throw new Error('Sale must not be posted by this guard test');},
 };
}

test('WF-08 checks seller assignment on the sale branch civil date',async t=>{
 t.mock.timers.enable({apis:['Date'],now:new Date('2026-09-28T12:00:00Z')});
 const actor={superuser:true,branches:['2']};
 const request={clientId:'5',branchId:'2',sellerId:'7',sourceId:'9',items:[]};
 const before=saleState();
 await assert.rejects(()=>postSale(before,actor,{...request,soldAt:'2026-09-27T20:30:00Z'}),{code:'SELLER_BRANCH_FORBIDDEN'});
 const after=saleState();
 await assert.rejects(()=>postSale(after,actor,{...request,soldAt:'2026-09-27T21:30:00Z'}),{code:'ITEMS_REQUIRED'});
 assert.deepEqual(before.writes,[]);
 assert.deepEqual(after.writes,[]);
});

test('WF-29 defaults each branch assignment to its own civil date',async t=>{
 t.mock.timers.enable({apis:['Date'],now:new Date('2026-09-27T22:10:00Z')});
 const branches={
  '2':{timezone:'Europe/Volgograd'},
  '3':{timezone:'America/Los_Angeles'},
  '4':{timezone:'Pacific/Kiritimati'},
 };
 const created=[];
 const tx={
  networkId:'1',
  async get(handle,id){
   if(handle==='branches'&&branches[id])return branches[id];
   throw new Error(`Unexpected get ${handle}/${id}`);
  },
  async list(handle){if(handle==='employee_branches')return[];throw new Error(`Unexpected list ${handle}`);},
  async create(handle,data){
   if(handle==='employees')return{recordID:'20',...data};
   if(handle==='employee_branches'){created.push(data);return{recordID:String(created.length+20),...data};}
   throw new Error(`Unexpected create ${handle}`);
  },
 };
 await staffAccess(tx,{superuser:true},{
  employee:{full_name:'Test employee',position_id:'30',status:'active'},
  branches:[{branchId:'2'},{branchId:'3'},{branchId:'4',validFrom:'2026-09-01'}],
 },{});
 assert.deepEqual(created.map(row=>[row.branch_id,row.valid_from]),[
  ['2','2026-09-28'],['3','2026-09-27'],['4','2026-09-01'],
 ]);
 assert.ok(created.every(row=>row.can_receive_visits===false&&row.active===true));
});
