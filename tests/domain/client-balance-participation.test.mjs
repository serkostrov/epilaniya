import test from 'node:test';
import assert from 'node:assert/strict';
import {balances,refreshMetrics} from '../../modules/domain/crm/clients.mjs';
import {allocateExistingCredit,postPayment,refundSale} from '../../modules/domain/finance/finance.mjs';
import {cashBalance} from '../../modules/domain/finance/cash-balance.mjs';
import {buildAccountingPlan,buildAttributionPlan,buildPayrollPlan,reconcileFacts} from '../../modules/domain/reporting/reporting.mjs';
import {definitions} from '../../modules/domain/config.mjs';
import {digest} from '../../modules/domain/store.mjs';
import {motivationSchemeLegacyContent} from '../../modules/domain/operations/policies.mjs';

const at='2026-09-02T10:00:00Z';
const p={from:'2026-09-01',to:'2026-09-30',start:'2026-09-01T00:00:00Z',end:'2026-10-01T00:00:00Z'};
const actor={id:'10',networkId:'1',branches:['2'],superuser:true};
const row=(recordID,fields={})=>({recordID:String(recordID),network_id:'1',revision:1,...fields});
const movement=(id,kind,amount,flag)=>row(id,{kind,state:'posted',amount_minor:String(amount),client_id:'5',cash_account_id:'20',cash_branch_id:'2',occurred_at:at,operation_id:`op-${id}`,...(flag===undefined?{}:{affects_client_balance:flag})});
const due=(amount='1000')=>row('50',{client_id:'5',sale_item_id:'41',origin_branch_id:'2',amount_minor:amount,allocated_minor:'0',cancelled_minor:'0',outstanding_minor:amount,due_at:'2020-01-01T00:00:00Z',state:'open'});
const allocation=(id,payment,amount,extra={})=>row(id,{money_movement_id:String(payment),receivable_id:'50',amount_minor:String(amount),allocated_at:at,operation_id:'op-allocation',...extra});
const allocationPolicy={allocation_order_json:['due_at'],repayment_branch_mode:'network'};
const accountingPolicy=extra=>row('40',{recognition_basis:'payment_received',package_allocation:'fixed_weights',rounding_json:{mode:'half_up'},refund_rules_json:{method:'original',allowUnconsumed:true},expense_recognition_json:{basis:'incurred'},branch_recognition_json:{revenue:'sale',expense:'expense'},expiry_treatment:'no_auto_income',closed_period_rules_json:{mode:'forbid'},...extra});
const attributionPolicy=method=>row('60',{method,direct_treatment:'keep_direct',eligible_touchpoints_json:{purposes:['acquisition']},unknown_treatment_json:{channel_id:'62'},refund_treatment_json:{method:'original'}});
function data(){
 const result=Object.fromEntries(Object.keys(definitions).map(handle=>[handle,[]]));
 result.networks=[row('1',{base_currency:'RUB'})];result.clients=[row('5',{active:true,first_source_id:'61'})];
 result.branches=[row('2',{timezone:'Europe/Moscow'})];
 result.channels=[row('61',{is_unknown:false}),row('62',{is_unknown:true})];
 result.cash_accounts=[row('20',{active:true,branch_id:'2',currency:'RUB',opening_balance_minor:'0'})];
 result.finance_categories=[row('30',{active:true,kind:'income'})];
 result.sales_policies=[row('70',{publication_state:'published',effective_from:'2000-01-01T00:00:00Z',...allocationPolicy,allow_new_advance_with_debt:true})];
 result.accounting_policies=[accountingPolicy()];
 result.sales=[row('31',{state:'posted',client_id:'5',branch_id:'2',seller_id:'7',source_id:'61',sold_at:at,total_minor:'1000',accounting_policy_id:'40'})];
 result.sale_items=[row('41',{sale_id:'31',kind:'retail',quantity:'1',final_amount_minor:'1000'})];
 return result;
}
class MemoryTx{
 constructor(records=data()){this.data=structuredClone(records);this.networkId='1';this.operationId='90';this.writes=[];this.counter=1000;}
 async get(handle,id){const found=this.data[handle]?.find(record=>record.recordID===String(id));if(!found)throw new Error(`Missing ${handle}/${id}`);return found;}
 async list(handle,{where={}}={}){return(this.data[handle]??[]).filter(record=>Object.entries(where).every(([key,value])=>String(record[key])===String(value)));}
 async lock(){}
 async create(handle,fields){const record=row(++this.counter,fields);this.data[handle].push(record);this.writes.push({handle,record});return record;}
 async update(handle,id,fields){const record=await this.get(handle,id);Object.assign(record,fields);this.writes.push({handle,record});return record;}
}

test('undefined and true movements preserve paid, credit and allocation reversal semantics',async()=>{
 const d=data();d.money_movements=[movement('100','receipt',1000),movement('101','refund',100),movement('102','receipt',500,true),movement('103','refund',50,true)];
 d.payment_allocations=[allocation('110','100',200),allocation('111','100',50,{reverses_id:'110'})];
 const result=await balances(new MemoryTx(d),'5');assert.equal(result.paid,1350n);assert.equal(result.credit,1200n);
});
test('mixed cash-only receipts, refunds and invalid allocations cannot inflate or consume real credit',async()=>{
 const d=data();d.money_movements=[movement('100','receipt',1000),movement('101','refund',100),movement('102','receipt',500,true),movement('103','refund',50,true),movement('104','receipt',10000,false),movement('105','refund',2000,false)];
 d.payment_allocations=[allocation('110','100',200),allocation('111','100',50,{reverses_id:'110'}),allocation('112','104',300),allocation('113','104',100,{reverses_id:'112'})];
 d.receivables=[due('400')];const tx=new MemoryTx(d),result=await balances(tx,'5');
 assert.equal(result.paid,9350n);assert.equal(result.credit,1200n);assert.equal(result.outstanding,400n);
 const refreshed=await refreshMetrics(tx,actor,{clientId:'5'});
 assert.equal(refreshed.metrics.paid_minor,'9350');assert.equal(refreshed.metrics.unallocated_credit_minor,'1200');
 assert.equal(refreshed.metrics.balance_minor,'800');assert.equal(await cashBalance(tx,d.cash_accounts[0]),9350n);
});
test('a source receipt alone provides no allocatable advance; adding an ordinary receipt unlocks only its amount',async()=>{
 const d=data();d.money_movements=[movement('100','receipt',10000,false),movement('101','refund',2000,false)];d.receivables=[due()];
 const tx=new MemoryTx(d);const first=await allocateExistingCredit(tx,'5',tx.data.receivables,allocationPolicy);
 assert.deepEqual(first.allocations,[]);assert.deepEqual(tx.writes,[]);assert.equal((await balances(tx,'5')).credit,0n);
 tx.data.money_movements.push(movement('102','receipt',300));
 const second=await allocateExistingCredit(tx,'5',tx.data.receivables,allocationPolicy);
 assert.equal(second.allocations.length,1);assert.equal(second.allocations[0].money_movement_id,'102');
 assert.equal(second.allocations[0].amount_minor,'300');assert.equal(second.receivables[0].outstanding_minor,'700');assert.equal((await balances(tx,'5')).credit,0n);
});
test('only balance-participating refunds reserve already returned receipt funds',async()=>{
 for(const [flag,expected]of [[undefined,'200'],[true,'200'],[false,'400']]){
  const d=data(),returned=movement('101','refund',200,flag);returned.operation_id='return-op';
  d.money_movements=[movement('100','receipt',1000),returned];d.receivables=[due()];
  d.payment_allocations=[allocation('110','100',800),allocation('111','100',200,{reverses_id:'110',operation_id:'return-op'})];
  const tx=new MemoryTx(d),result=await allocateExistingCredit(tx,'5',tx.data.receivables,allocationPolicy);assert.equal(result.allocations[0].amount_minor,expected);
 }
});
test('allocation linked to a cash-only movement blocks new allocation before writes',async()=>{
 const d=data();d.money_movements=[movement('100','receipt',10000,false),movement('101','receipt',300)];d.payment_allocations=[allocation('110','100',200)];d.receivables=[due()];const tx=new MemoryTx(d);
 await assert.rejects(allocateExistingCredit(tx,'5',tx.data.receivables,allocationPolicy),{code:'ALLOCATION_WITHOUT_CLIENT_BALANCE'});assert.deepEqual(tx.writes,[]);
});
test('ordinary postPayment still allocates its own receipt beside source cash history',async()=>{
 const d=data();d.money_movements=[movement('100','receipt',10000,false)];d.receivables=[due()];const tx=new MemoryTx(d);
 const result=await postPayment(tx,actor,{clientId:'5',cashAccountId:'20',categoryId:'30',amountMinor:'300'});
 assert.equal(result.movement.affects_client_balance,undefined);assert.equal(result.allocations[0].amount_minor,'300');assert.equal(result.unallocatedMinor,'0');
 const b=await balances(tx,'5');assert.equal(b.paid,10300n);assert.equal(b.credit,0n);
});
test('refundSale refuses an allocation from cash-only money before posting a refund',async()=>{
 const d=data();d.money_movements=[movement('100','receipt',1000,false)];d.payment_allocations=[allocation('110','100',1000)];d.receivables=[{...due(),allocated_minor:'1000',outstanding_minor:'0',state:'settled'}];const tx=new MemoryTx(d);
 await assert.rejects(refundSale(tx,actor,{saleId:'31',reason:'Synthetic test',cashAccountId:'20',categoryId:'30',items:[{saleItemId:'41',quantity:'1'}]}),{code:'ALLOCATION_WITHOUT_CLIENT_BALANCE'});assert.deepEqual(tx.writes,[]);
});
test('ordinary refundSale still reverses the paid allocation and leaves no phantom advance',async()=>{
 const d=data();d.money_movements=[movement('100','receipt',1000)];d.payment_allocations=[allocation('110','100',1000)];d.receivables=[{...due(),allocated_minor:'1000',outstanding_minor:'0',state:'settled'}];const tx=new MemoryTx(d);
 const result=await refundSale(tx,actor,{saleId:'31',reason:'Synthetic test',cashAccountId:'20',categoryId:'30',items:[{saleItemId:'41',quantity:'1'}]});
 assert.equal(result.movement.kind,'refund');assert.equal(result.movement.amount_minor,'1000');const b=await balances(tx,'5');assert.equal(b.credit,0n);assert.equal(b.paid,0n);
 const extra=due('100');extra.recordID='51';tx.data.receivables.push(extra);assert.deepEqual((await allocateExistingCredit(tx,'5',[extra],allocationPolicy)).allocations,[]);
});
test('cash-only receipts and refunds remain full signed cash attribution without sales or recognized revenue',()=>{
 const d=data();d.money_movements=[movement('100','receipt',10000,false),movement('101','refund',2000,false)];d.money_movements[1].sale_id='31';
 const plan=buildAttributionPlan(d,[attributionPolicy('first_client_source'),{...attributionPolicy('sale_source'),recordID:'63'}],{basis:'cash'},p,null);
 assert.deepEqual(plan.totals,{'60':'8000','63':'8000'});assert.equal(plan.entries.find(entry=>entry.policy_id==='60'&&entry.source_record_id==='101').amount_minor,'-2000');
 assert.ok(plan.trace.every(trace=>trace.source_sales.length===0));assert.ok(plan.entries.filter(entry=>entry.policy_id==='63').every(entry=>entry.channel_id==='62'));
 assert.equal(buildAccountingPlan(d,accountingPolicy(),p,null).totals.revenue_minor,'0');assert.equal(reconcileFacts(d,p,null).cash_balances[0].balance_minor,'8000');
});
test('ordinary refund without its sale remains an error in cash attribution',()=>{
 const d=data();d.money_movements=[movement('101','refund',2000)];assert.throws(()=>buildAttributionPlan(d,[attributionPolicy('first_client_source')],{basis:'cash'},p,null),{code:'REFUND_SOURCE_MISSING'});
});
test('payment recognition and cash/debt attribution fail closed on a cash-only allocation',()=>{
 const d=data();d.money_movements=[movement('100','receipt',1000,false)];d.receivables=[due()];d.payment_allocations=[allocation('110','100',200)];
 assert.throws(()=>buildAccountingPlan(d,accountingPolicy(),p,null),{code:'ALLOCATION_WITHOUT_CLIENT_BALANCE'});
 for(const basis of ['cash','debt'])assert.throws(()=>buildAttributionPlan(d,[attributionPolicy('first_client_source')],{basis},p,null),{code:'ALLOCATION_WITHOUT_CLIENT_BALANCE'});
 assert.ok(reconcileFacts(d,p,null).issues.some(issue=>issue.code==='ALLOCATION_WITHOUT_CLIENT_BALANCE'&&issue.id==='110'));
});
test('cash-only payment history cannot generate seller commission',()=>{
 const d=data();d.money_movements=[movement('100','receipt',10000,false),movement('101','refund',2000,false)];d.money_movements.forEach(m=>{m.sale_id='31';});
 d.employees=[row('7',{status:'active',hired_on:'2020-01-01'})];d.branches=[row('2',{timezone:'Europe/Moscow'})];
 d.motivation_schemes=[row('70',{policy_key:'pay',version:'1',publication_state:'published',effective_from:'2020-01-01T00:00:00Z',currency:'RUB',rounding_json:{mode:'half_up'},refund_adjustment_json:{method:'original_period'}})];
 d.motivation_schemes[0].content_hash=digest(motivationSchemeLegacyContent(d.motivation_schemes[0]));
 d.employee_motivation=[row('71',{employee_id:'7',scheme_id:'70',branch_id:'2',valid_from:'2020-01-01',individual_parameters_json:{variables:{}}})];
 d.motivation_components=[row('72',{scheme_id:'70',code:'paid',basis:'paid_sales',calculation:'percentage',rate_bps:'1000',credit_employee_rule_json:{role:'seller'},eligibility_json:{proration:'none'},sort_order:'1'})];
 assert.equal(buildPayrollPlan(d,row('80',{period_from:p.from,period_to:p.to,state:'open'}),{},null).total_minor,'0');
});
