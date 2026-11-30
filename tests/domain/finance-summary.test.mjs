import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {definitions} from '../../modules/domain/config.mjs';
import {ROOT} from '../../modules/domain/config.mjs';
import {emptyAccess} from '../../modules/domain/access/access-policy.mjs';
import {readFinanceSummary} from '../../modules/domain/finance/finance-summary.mjs';
import {Database} from '../../modules/domain/store.mjs';

const actor=(overrides={})=>({networkId:'1',branches:['10'],superuser:false,roles:['owner'],access:{...emptyAccess(),readableModules:['receivables']},...overrides});
function fakeTx(rows=[]){
 const calls=[];
 return{calls,registry:{namespaceID:'4'},networkId:'1',module(handle){return{definition:definitions[handle],moduleID:'7',table:'compose_record'};},
  async get(handle,id){assert.equal(handle,'branches');assert.equal(id,'10');return{recordID:id,network_id:'1'};},
  async query(sql,args){calls.push({sql,args});return{rows};}};
}

test('finance summary uses scoped receivables SQL and exact integer totals',async()=>{
 const tx=fakeTx([
  {branch_id:'10',sold_minor:'9007199254740993',allocated_minor:'3',certificate_covered_minor:'0',outstanding_minor:'9007199254740990',overdue_minor:'5'},
  {branch_id:'11',sold_minor:'20',allocated_minor:'5',certificate_covered_minor:'0',outstanding_minor:'15',overdue_minor:'7'},
 ]);
 const result=await readFinanceSummary(tx,actor({branches:['10','11']}),{asOf:'2026-09-24T00:00:00.000Z'});
 assert.deepEqual([result.sold_minor,result.allocated_minor,result.outstanding_minor,result.overdue_minor],['9007199254741013','8','9007199254741005','12']);
 assert.deepEqual(result.branches.map(row=>row.branchId),['10','11']);
 assert.equal(tx.calls.length,1);
 const {sql,args}=tx.calls[0];
 assert.match(sql,/rel_module=\$1/);assert.match(sql,/rel_namespace=\$2/);assert.match(sql,/network_id/);assert.match(sql,/epilaniyaBranchIds/);
 assert.match(sql,/GROUP BY branch_id/);assert.match(sql,/amount_minor/);assert.match(sql,/cancelled_minor/);assert.match(sql,/due_at/);
 assert.doesNotMatch(sql,/LIMIT|money_movements|cash_accounts|payment_allocations/);
 assert.ok(args.includes('1'));assert.deepEqual(args.at(-1),'2026-09-24T00:00:00.000Z');
});

test('finance summary checks module and branch access before aggregate',async()=>{
 const tx=fakeTx();
 await assert.rejects(readFinanceSummary(tx,actor({access:emptyAccess()})),{code:'ROLE_FORBIDDEN'});
 await assert.rejects(readFinanceSummary(tx,actor(),{branchId:'11'}),{code:'BRANCH_FORBIDDEN'});
 await assert.rejects(readFinanceSummary(tx,actor(),{branchId:'bad'}),{code:'INVALID_BRANCH'});
 assert.equal(tx.calls.length,0);
 const result=await readFinanceSummary(tx,actor(),{branchId:'10',asOf:'2026-09-24T00:00:00.000Z'});
 assert.equal(result.sold_minor,'0');assert.deepEqual(result.branches,[]);
 assert.ok(tx.calls[0].args.includes('10'));
 assert.match(tx.calls[0].sql,/origin_branch_id/);
});

test('finance summary refuses inconsistent obligation balances',async()=>{
 const tx=fakeTx([{branch_id:'10',sold_minor:'100',allocated_minor:'20',certificate_covered_minor:'0',outstanding_minor:'79',overdue_minor:'0'}]);
 await assert.rejects(readFinanceSummary(tx,actor()),{code:'FINANCE_BALANCE_MISMATCH'});
});

test('authenticated finance summary HTTP route validates query and returns the obligation identity',{skip:process.env.EPILANIYA_LIVE_TESTS!=='1'},async()=>{
 const fixture=JSON.parse(fs.readFileSync(path.join(ROOT,'.runtime/test-fixture.json')));
 const token=JSON.parse(fs.readFileSync(path.join(ROOT,'.runtime/admin-token.json'))).access_token;
 const db=new Database();let server;
 try{
  ({server}=await(await import('../../modules/domain/server.mjs')).createServer({db}));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base=`http://127.0.0.1:${server.address().port}/v1/finance/summary?networkId=${fixture.networkId}`;
  const request=async(url,authorization=`Bearer ${token}`)=>{const response=await fetch(url,{headers:{authorization}});return{status:response.status,body:await response.json()};};
  const all=await request(base);assert.equal(all.status,200,JSON.stringify(all.body));
  assert.equal(BigInt(all.body.sold_minor),BigInt(all.body.allocated_minor)+BigInt(all.body.outstanding_minor));
  const branch=await request(`${base}&branchId=${fixture.branchA}`);assert.equal(branch.status,200,JSON.stringify(branch.body));
  assert.ok(branch.body.branches.every(row=>row.branchId===fixture.branchA));
  const noToken=await request(base,'');assert.equal(noToken.status,401);
  const duplicate=await request(`${base}&branchId=${fixture.branchA}&branchId=${fixture.branchA}`);assert.equal(duplicate.status,422);
  const unknown=await request(`${base}&futureParameter=1`);assert.equal(unknown.status,422);
 }finally{if(server)await new Promise(resolve=>server.close(resolve));await db.close();}
});
