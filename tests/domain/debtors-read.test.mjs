import test from 'node:test';
import assert from 'node:assert/strict';
import {definitions} from '../../modules/domain/config.mjs';
import {emptyAccess} from '../../modules/domain/access/access-policy.mjs';
import {readDebtors} from '../../modules/domain/finance/debtors-read.mjs';

const handles=['receivables','clients','sale_items','sales','visits','lifecycle_states'];
const actor=(overrides={})=>({networkId:'1',branches:['10'],superuser:false,roles:['owner'],access:{...emptyAccess(),readableModules:handles},...overrides});
function fakeTx(rows=[]){
 const calls=[];
 return{calls,registry:{namespaceID:'4'},networkId:'1',module(handle){return{definition:definitions[handle],moduleID:String(700+handles.indexOf(handle)),table:'compose_record'};},
  async query(sql,args){calls.push({sql,args});return{rows};}};
}
const row=(outstanding,overdue,sourceId='999',obligationsCount='1',total='1')=>({total,client_id:'42',client_name:'Sample client',branch_id:'10',source_id:sourceId,obligations_count:obligationsCount,outstanding_minor:outstanding,overdue_minor:overdue,last_visit_at:'2026-09-20T12:00:00.000Z',total_outstanding_minor:outstanding,total_overdue_minor:overdue,source_totals:[{source_id:sourceId,outstanding_minor:outstanding,overdue_minor:overdue}]});

function cteParameterRanges(sql){
 const labels=['receivables','clients','sale_items','sales','visits','lifecycle_states'];
 return labels.map((label,index)=>{
  const start=sql.indexOf(`${label} AS NOT MATERIALIZED (`)+`${label} AS NOT MATERIALIZED (`.length;
  const next=index+1<labels.length?sql.indexOf(`,\n ${labels[index+1]} AS NOT MATERIALIZED (`,start):sql.indexOf('\n SELECT',start);
  const section=sql.slice(start,next),indices=[...section.matchAll(/\$(\d+)\b/g)].map(match=>Number(match[1]));
  return{label,min:Math.min(...indices),max:Math.max(...indices),indices};
 });
}

test('debt rows preserve exact minor units and scoped SQL ACL for every source',async()=>{
 const tx=fakeTx([row('9007199254740993','9007199254740993')]);
 const result=await readDebtors(tx,actor(),{asOf:'2026-09-24T00:00:00Z'});
 assert.equal(result.debtors[0].outstandingMinor,'9007199254740993');
 assert.equal(result.debtors[0].overdueMinor,'9007199254740993');
 assert.equal(result.debtors[0].sourceId,'999');
 assert.equal(result.periodFilterSupported,false);
 const {sql,args}=tx.calls[0];
 assert.match(sql,/outstanding_minor/);assert.match(sql,/due_at/);assert.match(sql,/counts_as_attended/);
 assert.match(sql,/GROUP BY[\s\S]*source_id/);assert.match(sql,/SUM\(/);assert.match(sql,/ORDER BY[\s\S]*DESC/);assert.doesNotMatch(sql,/LIMIT\s+100000/i);
 assert.ok(args.includes('1'));assert.ok(args.some(value=>Array.isArray(value)&&value.includes('10')));
 for(let index=0;index<6;index++)assert.ok(args.includes(String(700+index)),`missing ACL module ${700+index}`);
 assert.match(sql,/rel_module=/);assert.match(sql,/rel_namespace=/);assert.match(sql,/epilaniyaBranchIds/);
 const ranges=cteParameterRanges(sql);
 for(let index=0;index<ranges.length;index++){
  const range=ranges[index];
  assert.deepEqual([...new Set(range.indices)].sort((a,b)=>a-b),Array.from({length:range.max-range.min+1},(_,offset)=>range.min+offset),`${range.label} must use only its own contiguous placeholder range`);
  assert.equal(args[range.min-1],String(700+index),`${range.label} must receive its own module ID at the start of its parameter range`);
  if(index>0)assert.equal(range.min,ranges[index-1].max+1,`${range.label} must follow the previous CTE parameter range`);
 }
 assert.equal(ranges.at(-1).max,args.length-3,'asOf must follow every scoped CTE parameter');
 assert.equal(args.at(-3),'2026-09-24T00:00:00.000Z');
 assert.equal(args.at(-2),100);assert.equal(args.at(-1),0);
 assert.match(sql,/COUNT\(\*\)::text AS total/);
 assert.match(sql,/source_totals AS/);
 assert.match(sql,/LIMIT \$\d+ OFFSET \$\d+/);
 assert.ok(definitions.visits.fields.some(field=>field.name==='starts_at'));
 assert.ok(definitions.visits.fields.some(field=>field.name==='state_id'));
 assert.ok(definitions.visits.fields.some(field=>field.name==='branch_id'));
 assert.ok(definitions.lifecycle_states.fields.some(field=>field.name==='counts_as_attended'));
 assert.ok(definitions.lifecycle_states.fields.some(field=>field.name==='entity_kind'));
});

test('all obligations aggregate by client, origin branch and source with exact sorted totals',async()=>{
 const first=row('9007199254740994','21','44','2','2');
 const second=row('153','0','45','3','2');
 const sourceTotals=[{source_id:'44',outstanding_minor:first.outstanding_minor,overdue_minor:first.overdue_minor},{source_id:'45',outstanding_minor:second.outstanding_minor,overdue_minor:second.overdue_minor}];
 for(const entry of [first,second]){entry.total_outstanding_minor=(BigInt(first.outstanding_minor)+BigInt(second.outstanding_minor)).toString();entry.total_overdue_minor='21';entry.source_totals=sourceTotals;}
 const tx=fakeTx([first,second]);
 const result=await readDebtors(tx,actor(),{clientId:'42',branchId:'10',asOf:'2026-09-24T00:00:00Z'});
 assert.equal(result.debtors.length,2);
 assert.deepEqual(result.debtors.map(debt=>debt.outstandingMinor),['9007199254740994','153']);
 assert.deepEqual(result.debtors.map(debt=>debt.clientId),['42','42']);
 assert.deepEqual(result.debtors.map(debt=>debt.obligationsCount),['2','3']);
 assert.deepEqual(result.debtors.map(debt=>debt.sourceId),['44','45']);
 assert.equal(result.debtors[0].overdueMinor,'21');
 assert.equal(result.debtors[0].lastVisitAt,'2026-09-20T12:00:00.000Z');
 assert.equal(result.clientId,'42');assert.equal(result.branchId,'10');assert.equal(result.sourceId,null);
 assert.equal(result.total,2);assert.equal(result.limit,100);assert.equal(result.offset,0);
 assert.equal(result.outstandingMinor,'9007199254741147');
 assert.deepEqual(result.sourceTotals.map(source=>source.outstandingMinor),['9007199254740994','153']);
 assert.ok(tx.calls[0].args.includes('42'));assert.ok(tx.calls[0].args.includes('10'));
 const filtered=fakeTx();
 const filteredResult=await readDebtors(filtered,actor(),{clientId:'42',branchId:'10',sourceId:'44'});
 assert.equal(filteredResult.sourceId,'44');assert.ok(filtered.calls[0].args.includes('44'));
});

test('debtors pagination is bounded and validates integer parameters',async()=>{
 const tx=fakeTx([row('9007199254740993','0','999','1','51')]);
 const page=await readDebtors(tx,actor(),{limit:50,offset:50});
 assert.equal(page.limit,50);assert.equal(page.offset,50);assert.equal(page.total,51);assert.equal(page.debtors.length,1);
 assert.equal(tx.calls[0].args.at(-2),50);assert.equal(tx.calls[0].args.at(-1),50);
 for(const options of [{limit:0},{limit:501},{limit:1.5},{limit:'100'},{offset:-1},{offset:1.5},{offset:'2'}])
  await assert.rejects(readDebtors(tx,actor(),options),{code:'INVALID_PAGINATION'});
});

test('branch rights and joined-module read ACL are enforced before query',async()=>{
 const tx=fakeTx();
 await assert.rejects(readDebtors(tx,actor(),{branchId:'11'}),{code:'BRANCH_FORBIDDEN'});
 await assert.rejects(readDebtors(tx,actor({access:{...emptyAccess(),readableModules:['receivables']}})),{code:'ROLE_FORBIDDEN'});
 assert.equal(tx.calls.length,0);
});

test('an unknown sale source ID is returned unchanged',async()=>{
 const tx=fakeTx([row('123','0','987654321')]);
 const result=await readDebtors(tx,actor());
 assert.equal(result.debtors[0].sourceId,'987654321');
 assert.equal(tx.calls[0].sql.includes('channels'),false);
});

test('source totals must reconcile with the full debt before pagination',async()=>{
 const inconsistent=row('100','10');
 inconsistent.total_outstanding_minor='101';
 await assert.rejects(readDebtors(fakeTx([inconsistent]),actor()),{code:'DEBT_SOURCE_TOTAL_MISMATCH'});
});
