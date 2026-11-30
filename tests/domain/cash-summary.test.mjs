import test from 'node:test';
import assert from 'node:assert/strict';
import {definitions} from '../../modules/domain/config.mjs';
import {emptyAccess} from '../../modules/domain/access/access-policy.mjs';
import {readCashSummary} from '../../modules/domain/finance/cash-summary.mjs';

const actor=(overrides={})=>({networkId:'1',branches:['10'],superuser:false,roles:['owner'],access:{...emptyAccess(),readableModules:['cash_accounts']},...overrides});
function fakeTx(rows=[]){
 const calls=[];
 return {calls,networkId:'1',registry:{namespaceID:'4'},module(handle){return {definition:definitions[handle],moduleID:handle==='cash_accounts'?'7':'8',table:'compose_record'};},
  async get(handle,id){assert.equal(handle,'branches');assert.equal(id,'10');return {recordID:id,network_id:'1'};},
  async query(sql,args){calls.push({sql,args});return {rows};}};
}

test('cash summary totals are exact and include account kind and branch',async()=>{
 const tx=fakeTx([
  {account_id:'101',branch_id:'10',name:'Наличные',kind:'cash',currency:'RUB',balance_minor:'9007199254740993'},
  {account_id:'102',branch_id:'10',name:'Эквайринг',kind:'acquiring',currency:'RUB',balance_minor:'7'},
  {account_id:'103',branch_id:'11',name:'Расчётный счёт',kind:'bank',currency:'RUB',balance_minor:'-2'},
 ]);
 const result=await readCashSummary(tx,actor({branches:['10','11']}));
 assert.equal(result.total_minor,'9007199254740998');
 assert.deepEqual(result.branches,[{branchId:'10',balance_minor:'9007199254741000'},{branchId:'11',balance_minor:'-2'}]);
 assert.deepEqual(result.accounts.map(row=>row.kind),['cash','acquiring','bank']);
 const {sql,args}=tx.calls[0];
 assert.match(sql,/visible_accounts AS NOT MATERIALIZED/);
 assert.match(sql,/opening_balance_at/);
 assert.match(sql,/\(m\."values"->'occurred_at'->>0\)::timestamptz/);
 assert.match(sql,/state.*posted/);
 assert.match(sql,/destination_account_id/);
 assert.match(sql,/network_id/);
 assert.doesNotMatch(sql,/LIMIT|client_id/);
 assert.deepEqual(args.slice(-3),['8','4','1']);
});

test('cash summary enforces account read and branch scope',async()=>{
 const tx=fakeTx();
 await assert.rejects(readCashSummary(tx,actor({access:emptyAccess()})),{code:'ROLE_FORBIDDEN'});
 await assert.rejects(readCashSummary(tx,actor(),{branchId:'11'}),{code:'BRANCH_FORBIDDEN'});
 await assert.rejects(readCashSummary(tx,actor(),{branchId:'bad'}),{code:'INVALID_BRANCH'});
 assert.equal(tx.calls.length,0);
 const result=await readCashSummary(tx,actor(),{branchId:'10'});
 assert.equal(result.total_minor,'0');
 assert.ok(tx.calls[0].args.includes('10'));
});
